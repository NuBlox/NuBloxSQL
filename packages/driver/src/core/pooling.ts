import {mysqlTextStream,type MysqlTextStreamSession,type MysqlTextStreamVisitor} from '../vendors/mysql/text-stream.js';
import {mysqlDescribePrepared,type MysqlPreparedDescriptionSession} from '../vendors/mysql/prepared.js';
import {mysqlReadDiagnostics,type MysqlDiagnosticsSession} from '../vendors/mysql/diagnostics.js';
import {AsyncLocalStorage} from 'node:async_hooks';
import {addAbortListener} from 'node:events';
import {performance} from 'node:perf_hooks';
import {fail} from './errors.js';
import {validDeadline,type OperationOptions} from './resources.js';
import type {RelationalSession,RelationalTransaction,RelationalPreparedStatement,RelationalCursor,CursorOptions,RelationalRowStream,RowStreamOptions,TransactionOptions} from '../models/relational.js';
import type {BindValue,QueryResult,SessionInfo} from './contracts.js';

const MAX_PENDING_ACQUISITIONS=1024;

export interface PoolOptions {
  /** Maximum open or connecting sessions, from 1 to 32. */
  readonly maxConnections:number;
  /** Maximum queued checkouts, from 1 to 1024 (default: 1024). */
  readonly maxPendingAcquisitions?:number;
  /** Deadline for queuing and establishing a connection, 100–120000 ms. */
  readonly acquireTimeoutMs?:number;
  /** Close unused native sessions after 100–3600000 ms (default: 60000). */
  readonly idleTimeoutMs?:number;
  /** Retire native sessions aged 100–86400000 ms between leases. Omit for no age limit. */
  readonly maxConnectionLifetimeMs?:number;
  /** Native protocol health probe deadline, 100–120000 ms (default: 1500). */
  readonly healthCheckTimeoutMs?:number;
}
export interface PooledRelationalSession {
  readonly info:Readonly<SessionInfo>;
  readonly closed:boolean;
  query(sql:string,parameters?:readonly BindValue[],options?:OperationOptions):Promise<QueryResult>;
  queryResults(sql:string,parameters?:readonly BindValue[],options?:OperationOptions):Promise<QueryResult[]>;
  queryText(sql:string,options?:OperationOptions):Promise<QueryResult>;
  queryTextResults(sql:string,options?:OperationOptions):Promise<QueryResult[]>;
  prepare(sql:string,options?:OperationOptions):Promise<RelationalPreparedStatement>;
  withCursor<T>(
    sql:string,parameters:readonly BindValue[],
    work:(cursor:RelationalCursor)=>Promise<T>,
    options?:CursorOptions
  ):Promise<T>;
  withRowStream<T>(
    sql:string,parameters:readonly BindValue[],
    work:(rows:RelationalRowStream)=>Promise<T>,
    options?:RowStreamOptions
  ):Promise<T>;
  transaction<T>(work:(transaction:RelationalTransaction)=>Promise<T>,options?:TransactionOptions):Promise<T>;
}
export interface PoolStats {
  /** Open or connecting slots, never exceeding maxConnections. */
  readonly size:number;
  readonly idle:number;
  readonly active:number;
  readonly connecting:number;
  readonly pending:number;
  /** Monotonic diagnostic counters since pool creation. */
  readonly created:number;
  readonly discarded:number;
  /** Native sessions retired because their idle timeout or maximum lifetime elapsed. */
  readonly expired:number;
  readonly healthChecks:number;
  readonly healthFailures:number;
  readonly acquireTimeouts:number;
}
export interface PoolAcquisitionOptions {
  /** Cancels checkout before the lease callback begins. */
  readonly signal?:AbortSignal;
}
export interface DatabasePool {
  readonly closed:boolean;
  readonly stats:Readonly<PoolStats>;
  withConnection<T>(work:(session:PooledRelationalSession)=>Promise<T>,options?:PoolAcquisitionOptions):Promise<T>;
  close():Promise<void>;
}
export interface PoolSession extends RelationalSession, Partial<MysqlTextStreamSession>,
  Partial<MysqlPreparedDescriptionSession>, Partial<MysqlDiagnosticsSession> {
  /** Vendor-owned non-destructive health check, e.g. MySQL COM_PING. */
  healthCheckForPool(timeoutMs:number,signal?:AbortSignal):Promise<void>;
  /** Vendor-owned reset of transactions, variables and prepared statements. */
  resetForPool():Promise<void>;
}
type Waiter<S>={
  resolve:(session:S)=>void;
  reject:(reason:unknown)=>void;
  timer:NodeJS.Timeout;
  state:'queued'|'connecting'|'settled';
  controller?:AbortController;
  abortListener?:ReturnType<typeof addAbortListener>;
};
type IdleEntry<S>={session:S;expiresAt:number;timer:NodeJS.Timeout};

/**
 * Bounded FIFO pooling that never replays SQL. Connection replacement is
 * allowed ONLY before application work starts, and at most once per lease.
 */
export class ConnectionPool<S extends PoolSession> implements DatabasePool {
  private readonly idle:IdleEntry<S>[]=[];
  private readonly leaseContext=new AsyncLocalStorage<{active:boolean}>();
  /** Owned native sessions and their monotonic lifetime deadlines. */
  private readonly sessions=new Map<S,number>();
  /** Discarded sessions still consume physical capacity until close completes. */
  private readonly disposing=new Set<Promise<void>>();
  private readonly pending:Waiter<S>[]=[];
  /** In-flight dials retain a slot until their eventual outcome is cleaned up. */
  private readonly dialing=new Set<Waiter<S>>();
  private sizeCount=0;
  private connectingCount=0;
  private stopped=false;
  /** All shutdown callers join the same native disposal barrier. */
  private closePromise:Promise<void>|null=null;
  private readonly max:number;
  private readonly maxPending:number;
  private readonly acquireMs:number;
  private readonly idleMs:number;
  private readonly lifetimeMs:number;
  private readonly healthMs:number;
  private created=0;
  private discarded=0;
  private expired=0;
  private healthChecks=0;
  private healthFailures=0;
  private acquireTimeouts=0;

  constructor(private readonly connect:(signal:AbortSignal)=>Promise<S>,options:PoolOptions) {
    if(!options||typeof options!=='object'||!Number.isInteger(options.maxConnections)||
      options.maxConnections<1||options.maxConnections>32)
      throw fail('INVALID_INPUT','Pool maxConnections must be an integer from 1 to 32');
    const {maxPendingAcquisitions=MAX_PENDING_ACQUISITIONS}=options;
    if(!Number.isSafeInteger(maxPendingAcquisitions)||
      maxPendingAcquisitions<1||maxPendingAcquisitions>MAX_PENDING_ACQUISITIONS)
      throw fail('INVALID_INPUT','Pool maxPendingAcquisitions must be an integer from 1 to 1024');
    const acquireMs=options.acquireTimeoutMs??15000;
    const idleMs=options.idleTimeoutMs??60000;
    const {maxConnectionLifetimeMs}=options;
    if(maxConnectionLifetimeMs!==undefined&&
      (!Number.isSafeInteger(maxConnectionLifetimeMs)||maxConnectionLifetimeMs<100||maxConnectionLifetimeMs>86_400_000))
      throw fail('INVALID_INPUT','Pool maxConnectionLifetimeMs must be an integer from 100 to 86400000');
    const healthMs=options.healthCheckTimeoutMs??1500;
    if(!validDeadline(acquireMs))
      throw fail('INVALID_INPUT','Invalid pool acquisition timeout');
    if(!Number.isSafeInteger(idleMs)||idleMs<100||idleMs>3_600_000)
      throw fail('INVALID_INPUT','Invalid pool idle timeout');
    if(!validDeadline(healthMs))
      throw fail('INVALID_INPUT','Invalid pool health-check timeout');
    this.max=options.maxConnections;
    this.maxPending=maxPendingAcquisitions;
    this.acquireMs=acquireMs;
    this.idleMs=idleMs;
    this.lifetimeMs=maxConnectionLifetimeMs??Infinity;
    this.healthMs=healthMs;
  }
  get closed():boolean{return this.stopped;}
  get stats():Readonly<PoolStats>{
    return Object.freeze({
      size:this.sizeCount,idle:this.idle.length,
      active:this.sessions.size-this.idle.length,
      connecting:this.connectingCount,pending:this.pending.length,
      created:this.created,discarded:this.discarded,expired:this.expired,
      healthChecks:this.healthChecks,healthFailures:this.healthFailures,
      acquireTimeouts:this.acquireTimeouts
    });
  }

  private takeIdle():S|undefined {
    while(this.idle.length){
      const entry=this.idle.pop()!;
      clearTimeout(entry.timer);
      const expired=entry.expiresAt<=performance.now();
      if(entry.session.closed||expired){
        if(expired)this.expired++;
        // A failed cleanup cannot be delivered to a checkout caller, but the
        // capacity reservation is still removed by discardSession's finally.
        void this.discardSession(entry.session).catch(()=>{});
        continue;
      }
      return entry.session;
    }
    return undefined;
  }
  private park(session:S):void {
    const now=performance.now();
    const expiresAt=Math.min(now+this.idleMs,this.sessions.get(session)!);
    const entry:IdleEntry<S>={
      session,expiresAt,
      timer:setTimeout(()=>{
        const index=this.idle.indexOf(entry);
        if(index<0)return;
        this.idle.splice(index,1);
        this.expired++;
        void this.discardSession(session).catch(()=>{});
      },Math.max(1,Math.ceil(expiresAt-now)))
    };
    entry.timer.unref();
    this.idle.push(entry);
  }
  private dispatch():void {
    if(this.stopped)return;
    while(this.pending.length){
      const idle=this.takeIdle();
      if(idle){
        const waiter=this.pending.shift()!;
        this.settleWaiter(waiter);
        waiter.resolve(idle);
        continue;
      }
      if(this.sizeCount>=this.max)break;
      const waiter=this.pending.shift()!;
      waiter.state='connecting';
      // One controller belongs to exactly one physical dial. Aborting a
      // checkout must never cancel unrelated sessions or application SQL.
      const controller=new AbortController();
      waiter.controller=controller;
      this.dialing.add(waiter);
      this.sizeCount++;
      this.connectingCount++;
      void Promise.resolve().then(()=>{
        if(this.stopped||waiter.state==='settled')
          throw fail('CONNECTION_CLOSED','Pool acquisition is no longer active');
        return this.connect(controller.signal);
      }).then(session=>{
        this.dialing.delete(waiter);
        this.connectingCount--;
        if(this.stopped||waiter.state==='settled'){
          // An abandoned dial may still succeed. Keep its slot reserved until
          // the late native connection has been closed, so max remains strict.
          void Promise.resolve().then(()=>session.close()).catch(()=>{}).finally(()=>{
            this.sizeCount--;
            this.discarded++;
            this.dispatch();
          });
          return;
        }
        this.settleWaiter(waiter);
        const expiresAt=this.lifetimeMs===Infinity?Infinity:performance.now()+this.lifetimeMs;
        this.sessions.set(session,expiresAt);
        this.created++;
        waiter.resolve(session);
      },error=>{
        this.dialing.delete(waiter);
        this.connectingCount--;
        this.sizeCount--;
        if(waiter.state!=='settled'){
          this.settleWaiter(waiter);
          waiter.reject(error);
        }
        this.dispatch();
      });
    }
  }
  private settleWaiter(waiter:Waiter<S>):void{
    waiter.state='settled';
    clearTimeout(waiter.timer);
    waiter.abortListener?.[Symbol.dispose]();
    waiter.abortListener=undefined;
  }
  private cancelAcquire(waiter:Waiter<S>,code:'CANCELLED'|'TIMEOUT'):void{
    if(waiter.state==='settled')return;
    if(waiter.state==='queued'){
      const index=this.pending.indexOf(waiter);
      if(index<0)return;
      this.pending.splice(index,1);
    }
    this.settleWaiter(waiter);
    if(code==='TIMEOUT')this.acquireTimeouts++;
    waiter.reject(fail(code,code==='TIMEOUT'?'Pool acquisition timed out':'Pool acquisition cancelled'));
    // A dial keeps its slot until it settles and any late socket closes.
    waiter.controller?.abort();
    this.dispatch();
  }
  private acquire(signal:AbortSignal|undefined):Promise<S>{
    if(this.stopped)return Promise.reject(fail('CONNECTION_CLOSED','Pool is closed'));
    if(signal?.aborted)return Promise.reject(fail('CANCELLED','Pool acquisition cancelled'));
    if(this.pending.length>=this.maxPending)
      return Promise.reject(fail('RESOURCE_LIMIT','Too many pending pool acquisitions'));
    return new Promise<S>((resolve,reject)=>{
      const waiter:Waiter<S>={
        resolve,reject,state:'queued',
        timer:setTimeout(()=>this.cancelAcquire(waiter,'TIMEOUT'),this.acquireMs)
      };
      if(signal)waiter.abortListener=addAbortListener(signal,()=>this.cancelAcquire(waiter,'CANCELLED'));
      this.pending.push(waiter);
      this.dispatch();
    });
  }
  private discardSession(session:S):Promise<void>{
    if(!this.sessions.delete(session))return Promise.resolve();
    // Remove the session from circulation immediately, but keep its native
    // slot reserved until close completes. A replacement must never start
    // while the previous transport is still physically open.
    const disposal=Promise.resolve().then(()=>session.close()).finally(()=>{
      this.disposing.delete(disposal);
      this.sizeCount--;
      this.discarded++;
      this.dispatch();
    });
    this.disposing.add(disposal);
    return disposal;
  }
  private retireAgedSession(session:S):Promise<void>|undefined {
    const expiresAt=this.sessions.get(session);
    if(expiresAt===undefined||expiresAt===Infinity||expiresAt>performance.now())return;
    this.expired++;
    return this.discardSession(session);
  }
  private async release(session:S,reusable:boolean):Promise<void>{
    if(!this.sessions.has(session))return;
    if(this.stopped){
      await this.close();
      return;
    }
    if(!reusable||session.closed){
      await this.discardSession(session);
      return;
    }
    const retiring=this.retireAgedSession(session);
    if(retiring)return retiring;
    try{
      await session.resetForPool();
      if(this.stopped){
        await this.close();
        return;
      }
      if(session.closed){
        await this.discardSession(session);
        return;
      }
      const retiring=this.retireAgedSession(session);
      if(retiring)return retiring;
      this.park(session);
      this.dispatch();
    }catch{
      // A concurrent pool shutdown owns disposal; it must not turn a
      // completed application callback into a spurious reset failure.
      if(this.stopped){
        await this.close();
        return;
      }
      await this.discardSession(session);
      throw fail('CONNECTION_FAILED','Pooled connection reset failed; connection discarded');
    }
  }

  async withConnection<T>(
    work:(session:PooledRelationalSession)=>Promise<T>,options:PoolAcquisitionOptions={}
  ):Promise<T>{
    if(this.leaseContext.getStore()?.active)
      throw fail('INVALID_INPUT','Nested connection checkout from this pool callback is not supported');
    if(typeof work!=='function')throw fail('INVALID_INPUT','Pool callback must be a function');
    if(!options||typeof options!=='object'||Array.isArray(options))
      throw fail('INVALID_INPUT','Invalid pool acquisition options');
    const {signal}=options;
    if(signal!==undefined&&!(signal instanceof AbortSignal))
      throw fail('INVALID_INPUT','Invalid pool acquisition signal');
    let session:S|undefined;
    // A health check is never an application query. Retry only checkout once;
    // never retry application SQL or an ambiguous transaction automatically.
    for(let attempt=0;attempt<2;attempt++){
      const candidate=await this.acquire(signal);
      try{
        if(signal?.aborted)throw fail('CANCELLED','Pool acquisition cancelled');
        this.healthChecks++;
        // A private dependent signal cannot have listeners installed by callers.
        await candidate.healthCheckForPool(this.healthMs,signal&&AbortSignal.any([signal]));
        if(signal?.aborted)throw fail('CANCELLED','Pool acquisition cancelled');
        if(this.stopped||candidate.closed)
          throw fail('CONNECTION_CLOSED','Pooled connection closed during health check');
      }catch(error){
        if(!signal?.aborted)this.healthFailures++;
        await this.discardSession(candidate);
        if(this.stopped)throw fail('CONNECTION_CLOSED','Pool is closed');
        if(signal?.aborted)throw fail('CANCELLED','Pool acquisition cancelled');
        if(attempt===1)throw fail('CONNECTION_FAILED','Database connection failed pool health checks');
        continue;
      }
      // A probe may finish after the lifetime deadline. Retire the native
      // session before running application SQL and use the existing retry.
      const retiring=this.retireAgedSession(candidate);
      if(retiring){
        await retiring;
        continue;
      }
      session=candidate;
      break;
    }
    if(!session){
      if(this.stopped)throw fail('CONNECTION_CLOSED','Pool is closed');
      if(signal?.aborted)throw fail('CANCELLED','Pool acquisition cancelled');
      throw fail('CONNECTION_FAILED','Database pool cannot provide a healthy connection');
    }
    const activeSession=session;
    let valid=true;
    const pending=new Set<Promise<unknown>>();
    // A shutdown revokes the lease synchronously, before native socket
    // disposal can complete on a later microtask.
    const revoked=():boolean=>!valid||this.stopped||activeSession.closed;
    const guard=():void=>{
      if(revoked())
        throw fail('CONNECTION_CLOSED','Pooled session lease is no longer valid');
    };
    const track=<R>(operation:()=>Promise<R>):Promise<R>=>{
      try{guard();}catch(error){return Promise.reject(error);}
      const promise=Promise.resolve().then(()=>{guard();return operation();});
      pending.add(promise);
      void promise.then(()=>{pending.delete(promise);},()=>{pending.delete(promise);});
      return promise;
    };
    const nativeTextStream=activeSession[mysqlTextStream];
    const nativeDescribePrepared=activeSession[mysqlDescribePrepared];
    const nativeReadDiagnostics=activeSession[mysqlReadDiagnostics];
    const lease:PooledRelationalSession=Object.freeze({
      ...(nativeTextStream && {
        [mysqlTextStream]:(sql:string,visit:MysqlTextStreamVisitor,options?:OperationOptions)=>
          track(()=>nativeTextStream.call(activeSession,sql,visit,options))
      }),
      ...(nativeDescribePrepared && {
        [mysqlDescribePrepared]:(sql:string,options?:OperationOptions)=>
          track(()=>nativeDescribePrepared.call(activeSession,sql,options))
      }),
      ...(nativeReadDiagnostics && {
        [mysqlReadDiagnostics]:(limit:number,offset:number,options:OperationOptions)=>
          track(()=>nativeReadDiagnostics.call(activeSession,limit,offset,options))
      }),
      get info(){return activeSession.info;},
      get closed(){return revoked();},
      query:(sql:string,parameters:readonly BindValue[]=[],options:OperationOptions={})=>
        track(()=>activeSession.query(sql,parameters,options)),
      queryResults:(sql:string,parameters:readonly BindValue[]=[],options:OperationOptions={})=>
        track(()=>activeSession.queryResults(sql,parameters,options)),
      queryText:(sql:string,options:OperationOptions={})=>
        track(()=>activeSession.queryText(sql,options)),
      queryTextResults:(sql:string,options:OperationOptions={})=>
        track(()=>activeSession.queryTextResults(sql,options)),
      prepare:(sql:string,options:OperationOptions={})=>track(async()=>{
        const raw=await activeSession.prepare(sql,options);
        const handle:RelationalPreparedStatement=Object.freeze({
          get parameterCount(){return raw.parameterCount;},
          get closed(){return !valid||raw.closed;},
          execute:(params:readonly BindValue[]=[],opts:OperationOptions={})=>
            track(()=>raw.execute(params,opts)),
          executeResults:(params:readonly BindValue[]=[],opts:OperationOptions={})=>
            track(()=>raw.executeResults(params,opts)),
          close:()=>track(()=>raw.close())
        });
        return handle;
      }),
      withCursor:<R>(
        sql:string,params:readonly BindValue[],
        callback:(cursor:RelationalCursor)=>Promise<R>,options:CursorOptions={}
      )=>track(()=>activeSession.withCursor(sql,params,callback,options)),
      withRowStream:<R>(
        sql:string,params:readonly BindValue[],
        callback:(rows:RelationalRowStream)=>Promise<R>,options:RowStreamOptions={}
      )=>track(()=>activeSession.withRowStream(sql,params,callback,options)),
      transaction:<R>(callback:(transaction:RelationalTransaction)=>Promise<R>,options:TransactionOptions={})=>
        track(()=>activeSession.transaction<R>(callback,options))
    });
    let succeeded=false;
    let callbackFailed=false;
    const scope={active:true};
    try{
      const result=await this.leaseContext.run(scope,()=>work(lease));
      // A callback result is NOT proof that its unawaited I/O completed.
      // The connection will be discarded, but reporting callback success
      // would conceal an uncertain write or a command that never ran.
      if(pending.size)
        throw fail('CONNECTION_CLOSED',
          'Pool callback returned with unfinished database operations; SQL outcome may be unknown');
      // close() may have revoked the leased socket while the callback was
      // awaiting unrelated application work. A returned value must not be
      // represented as success after that ownership boundary was lost.
      // A callback can handle a native query failure and report its own
      // recovery result; release() still discards the poisoned connection.
      // Pool-wide shutdown, however, revokes the callback's ownership.
      if(this.stopped)
        throw fail('CONNECTION_CLOSED',
          'Pool closed before callback completion; SQL outcome may be unknown');
      succeeded=true;
      return result;
    }catch(error){
      callbackFailed=true;
      throw error;
    }finally{
      scope.active=false;
      valid=false;
      const reusable=succeeded&&pending.size===0&&!activeSession.closed;
      try{
        await this.release(activeSession,reusable);
      }catch(error){
        // Preserve the application's original failure if disposal also fails.
        // Otherwise a transport close error would overwrite the error that
        // caused this lease to be discarded in the first place.
        if(!callbackFailed)throw error;
      }
    }
  }

  close():Promise<void>{
    if(this.closePromise)return this.closePromise;
    this.stopped=true;
    for(const waiter of this.pending.splice(0)){
      this.settleWaiter(waiter);
      waiter.reject(fail('CONNECTION_CLOSED','Pool is closed'));
    }
    // Callers must not hang on a slow dial after shutdown. Physical dial
    // cleanup remains owned by its completion handler.
    for(const waiter of this.dialing){
      if(waiter.state!=='settled'){
        this.settleWaiter(waiter);
        waiter.reject(fail('CONNECTION_CLOSED','Pool is closed'));
        waiter.controller?.abort();
      }
    }
    for(const entry of this.idle)clearTimeout(entry.timer);
    this.idle.length=0;
    const live=[...this.sessions.keys()];
    this.sessions.clear();
    this.discarded+=live.length;
    // Keep native capacity reserved until each physical close has settled,
    // even when another close fails. A rejected Promise.all would otherwise
    // end the shared shutdown barrier while other sockets are still open.
    const ownedCloses=live.map(session=>
      Promise.resolve().then(()=>session.close()).finally(()=>{
        this.sizeCount--;
      })
    );
    this.closePromise=Promise.allSettled([
      ...this.disposing,...ownedCloses
    ]).then(results=>{
      // Observe every disposal before surfacing the first cleanup failure.
      // No retry: a failed native close cannot be assumed idempotent.
      const rejected=results.find(result=>result.status==='rejected');
      if(rejected)throw rejected.reason;
    });
    return this.closePromise;
  }
}
