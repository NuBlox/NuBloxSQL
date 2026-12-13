import {setImmediate as yieldToEventLoop} from 'node:timers/promises';
import {boundMysqlLongData,validateMysqlLongText} from './long-data.js';
import {maxMysqlGrantRoles,mysqlGrantRead} from './grants.js';
import {mysqlDefinitionRead} from './definition.js';
import {diagnosticPage,mysqlReadDiagnostics,type MysqlDiagnosticPage} from './diagnostics.js';
import net, {type Socket} from 'node:net';
import {AsyncLocalStorage} from 'node:async_hooks';
import tls from 'node:tls';
import {PacketStream} from './protocol/framing.js';
import {F,cstr,LIMIT,u32,wellFormedUtf16} from './protocol/primitives.js';
import {greeting,flags,login,sslRequest,authSwitchRequest,cachingSha2AuthMore,authenticationOk,type MysqlGreeting} from './protocol/handshake.js';
import {assertSupportedAuthPlugin,token} from './auth/plugins.js';
import {execute,fetchRows,longDataPacket,LONG_DATA_CHUNK_BYTES,LONG_DATA_HEADER_BYTES,validateExecuteParameters} from './protocol/commands.js';
import {MysqlCursor} from './cursor.js';
import {cursorRowStream} from '../../core/row-stream.js';
import {MysqlMaterializationBudget,getMysqlBatchBudget} from './materialization.js';
import {MysqlPreparedStatement,mysqlDescribePrepared,type MysqlPreparedStatementDescription} from './prepared.js';
import {MysqlStatementCache,cacheableMysqlSql,type CachedMysqlStatement} from './statement-cache.js';
import {ok,parseTrackedOk,prepareOk,eofStatus,assertSingleResult,binaryResultColumnCount,isReplacementEof,parseReplacementEof} from './protocol/results.js';
import {binaryValues,columnKeys,objectRow} from './types.js';
import {hasOnlyUtf8mb4TextColumns,planTextFields,textValues} from './text-results.js';
import {mysqlTextStream,type MysqlTextStreamEvent,type MysqlTextStreamSession,type MysqlTextStreamSummary,type MysqlTextStreamVisitor} from './text-stream.js';
import {serverPacket,eof,isOk} from './errors.js';
import {validate} from './configuration.js';
import {negotiatedMysqlCapabilities} from './capabilities.js';
import {readMetadata,readMetadataWithStatus,readColumnDefinitions,readReplacementCursorMetadata} from './metadata.js';
import {DriverError,fail} from '../../core/errors.js';
import {MAX_RESULT_ROWS,MAX_RESULT_CELLS,MAX_RESULT_SETS,MAX_PARAMETERS,MAX_COLUMNS,MAX_PREPARED_STATEMENTS,operationOptions,OperationGuard,OperationQueueTimeoutError,type OperationOptions} from '../../core/resources.js';
import type {BindValue,MysqlColumn,MysqlTarget,MysqlTlsInfo,QueryResult,SessionInfo} from '../../core/contracts.js';
import type {RelationalSession,RelationalTransaction,RelationalCursorRow,CursorOptions,RelationalRowStream,RowStreamOptions,TransactionIsolationLevel,TransactionOptions} from '../../models/relational.js';

type ValidMysqlTarget=MysqlTarget&{timeoutMs:number};
type TransactionOutcome<T>={success:true;value:T}|{success:false;error:unknown};
type QueuedJob={start:()=>void;reject:(error:DriverError)=>void};
const MAX_PENDING_COMMANDS=1024;
/** MySQL Classic SERVER_STATUS_IN_TRANS, set while the server owns a transaction. */
const SERVER_STATUS_IN_TRANS=0x0001;
const SERVER_MORE_RESULTS_EXISTS=0x0008;

class TextVisitorFailure extends DriverError {
  constructor(readonly original:unknown){super('INVALID_INPUT','MySQL text stream visitor failed');}
}
type PreparedReference={id:number;parameterCount:number};
type DescribedPreparation=PreparedReference&{description:MysqlPreparedStatementDescription};
function throwTextStreamError(error:unknown):never{
  throw error instanceof TextVisitorFailure?error.original:error;
}

const TRANSACTION_ISOLATION: ReadonlyMap<TransactionIsolationLevel, string> = new Map([
  ['read-uncommitted', 'READ UNCOMMITTED'],
  ['read-committed', 'READ COMMITTED'],
  ['repeatable-read', 'REPEATABLE READ'],
  ['serializable', 'SERIALIZABLE']
]);

function verifiedTlsInfo(socket:Socket):MysqlTlsInfo|undefined{
  if(!(socket instanceof tls.TLSSocket)||!socket.authorized)return undefined;
  const protocol=socket.getProtocol();
  const cipherSuite=socket.getCipher()?.standardName;
  if(!protocol||protocol==='unknown'||!cipherSuite?.startsWith('TLS_'))return undefined;
  return Object.freeze({protocol,cipherSuite});
}

export class MysqlSession implements RelationalSession {
  readonly info:Readonly<SessionInfo>;
  closed=false;
  private readonly queue:QueuedJob[]=[];
  private busy=false;
  private activeGuard:OperationGuard|null=null;
  /** Explicit error that revoked the session, for cursor cleanup races. */
  private terminalCause:unknown;
  private readonly statements=new Set<MysqlPreparedStatement>();
  /** Cache belongs only to this authenticated physical session. */
  private readonly statementCache:MysqlStatementCache;
  /** The active server cursor is revoked on any fatal transport loss. */
  private readonly cursors=new Set<MysqlCursor>();
  private preparing=0;
  /** undefined until the first checkout probe, null when no schema is selected. */
  private poolSchema:Buffer|null|undefined;
  /** These commands may have taken effect before their acknowledgement was lost. */
  private commitAwaitingAck=false;
  private rollbackAwaitingAck=false;
  /** Distinguishes a nested call in an exclusive callback from independent
   * concurrent callers, which must continue to queue normally. */
  private readonly scope=new AsyncLocalStorage<{active:boolean;kind:'transaction'|'cursor'|'text stream'}>();

  constructor(
    private readonly stream:PacketStream,
    private readonly socket:Socket,
    private readonly target:ValidMysqlTarget,
    hello:MysqlGreeting,
    private readonly negotiatedFlags=0,
    private readonly verifyPoolSchema=false
  ){
    this.statementCache=new MysqlStatementCache(target.statementCacheSize??0);
    const negotiatedTls=target.security==='verified-tls'?verifiedTlsInfo(socket):undefined;
    this.info=Object.freeze({
      engine:'mysql',model:'relational',version:hello.version,
      transport:target.security,authPlugin:hello.plugin,capabilities:negotiatedMysqlCapabilities(negotiatedFlags),
      ...(negotiatedTls&&{tls:negotiatedTls})
    });
    // Remote closes can happen between operations when no read is pending.
    // Immediately revoke prepared handles and remove the stale pool session.
    this.stream.onFatal(error=>this.destroy(error instanceof DriverError?error:undefined));
  }

  private destroy(cause?:unknown):void {
    if(this.closed)return;
    this.terminalCause=cause;
    this.closed=true;
    // A transport failure can occur while an exclusive transaction/cursor
    // callback is awaiting application work rather than a packet read.
    // Interrupt its guard immediately instead of waiting for the callback
    // or the operation deadline. The closed flag makes re-entrant destroy
    // from OperationGuard's interruption callback safe.
    this.activeGuard?.interrupt(cause??
      fail('CONNECTION_CLOSED','Native MySQL connection terminated during operation')
    );
    for(const statement of this.statements)statement.invalidate();
    this.statements.clear();
    this.statementCache.clear();
    for(const cursor of this.cursors)cursor.invalidate();
    this.cursors.clear();
    const queued=this.queue.splice(0);
    for(const job of queued)
      job.reject(fail('CONNECTION_CLOSED','Database connection is closed'));
    this.stream.destroy();
    this.socket.destroy();
  }

  /** Validate the actual negotiated command acknowledgement layout.
   * Notifications are consumed, not retained or treated as complete state.
   * Legacy EOF has no state payload; tracker configuration is mutable.
   */
  private commandOk(packet:Buffer,allowMultiple=false):QueryResult{
    if(this.negotiatedFlags&F.SESSION_TRACK)
      return parseTrackedOk(packet,allowMultiple).result;
    return ok(packet,allowMultiple);
  }

  private assertOpen():void {
    if(this.closed)throw fail('CONNECTION_CLOSED','Database connection is closed');
  }

  private drain():void {
    if(this.closed||this.busy)return;
    this.queue.shift()?.start();
  }

  /** Reject re-entrant parent-session I/O instead of queuing it behind the
   * transaction/cursor callback which is waiting for that very I/O. */
  private assertNotInsideExclusiveCallback():void {
    const context=this.scope.getStore();
    if(context?.active)
      throw fail('INVALID_INPUT',
        'Parent session commands are not allowed in an active '+context.kind+' callback');
  }

  /** One active command per native connection; pending aborts never damage it. */
  private serial<T>(fn:()=>Promise<T>,options:OperationOptions={}):Promise<T>{
    this.assertNotInsideExclusiveCallback();
    const {signal,timeoutMs}=operationOptions(options,this.target.timeoutMs);
    if(this.closed)return Promise.reject(fail('CONNECTION_CLOSED','Session is closed'));
    if(signal?.aborted)return Promise.reject(fail('CANCELLED','Database operation cancelled'));
    if(this.queue.length>=MAX_PENDING_COMMANDS)
      return Promise.reject(fail('RESOURCE_LIMIT','Too many pending MySQL commands'));
    return new Promise<T>((resolve,reject)=>{
      let state:'queued'|'active'|'done'='queued';
      let queueTimer:NodeJS.Timeout|undefined;
      let queueDeadline:number|undefined;
      const stopWaiting=():void=>{
        clearTimeout(queueTimer);
        signal?.removeEventListener('abort',cancelQueued);
      };
      const removeQueued=(error:DriverError):void=>{
        if(state!=='queued')return;
        const i=this.queue.indexOf(job);
        if(i>=0)this.queue.splice(i,1);
        job.reject(error);
      };
      const cancelQueued=():void=>
        removeQueued(fail('CANCELLED','Queued database operation cancelled'));
      const job:QueuedJob={
        reject:(error)=>{
          if(state!=='queued')return;
          state='done';
          stopWaiting();
          reject(error);
        },
        start:()=>{
          if(this.closed){job.reject(fail('CONNECTION_CLOSED','Session is closed'));return;}
          if(signal?.aborted){job.reject(fail('CANCELLED','Queued database operation cancelled'));this.drain();return;}
          // Promise continuations can drain the queue before a due timer runs.
          if(queueDeadline!==undefined&&performance.now()>=queueDeadline){
            job.reject(new OperationQueueTimeoutError());
            this.drain();
            return;
          }
          stopWaiting();
          state='active';
          this.busy=true;
          const guard=new OperationGuard(timeoutMs,signal,()=>this.destroy());
          this.activeGuard=guard;
          Promise.race([Promise.resolve().then(()=>{
            this.assertOpen();
            return fn();
          }),guard.interrupted]).then(
            value=>resolve(value),
            error=>{
              // A COMMIT may already be durable even if its acknowledgement
              // never arrives. Never transform this into a definite rollback
              // or retry the command on another socket.
              const ambiguousCommit=this.commitAwaitingAck;
              const ambiguousRollback=this.rollbackAwaitingAck;
              const mapped=ambiguousCommit
                ?fail('TRANSACTION_OUTCOME_UNKNOWN',
                  'COMMIT acknowledgement was not confirmed; transaction outcome is unknown')
                :ambiguousRollback
                  ?fail('TRANSACTION_OUTCOME_UNKNOWN',
                    'ROLLBACK acknowledgement was not confirmed; transaction outcome is unknown')
                :error instanceof DriverError
                  ?error // preserve RESOURCE_LIMIT, CANCELLED, TIMEOUT, server codes
                  :this.closed&&error!==this.terminalCause
                    ?fail('CONNECTION_CLOSED','Native MySQL connection terminated during operation')
                    :error;
              if(ambiguousCommit||ambiguousRollback||!(mapped instanceof DriverError&&
                (mapped.code==='DATABASE_ERROR'||mapped.code==='INVALID_INPUT'||
                 mapped.code==='CANCELLED'||mapped.code==='TIMEOUT'||
                 mapped.code==='CONNECTION_CLOSED')))
                this.destroy();
              reject(mapped);
            }
          ).finally(()=>{
            guard.dispose();
            this.activeGuard=null;
            state='done';
            this.busy=false;
            this.drain();
          });
        }
      };
      // An idle session has no scheduling contention: start directly instead
      // of allocating an array slot and immediately shifting it away.
      // Contending callers still use the same bounded FIFO queue.
      const uncontended=!this.busy&&this.queue.length===0;
      if(!uncontended){
        this.queue.push(job);
        const timeout=this.target.queueTimeoutMs;
        if(timeout!==undefined){
          queueDeadline=performance.now()+timeout;
          queueTimer=setTimeout(()=>removeQueued(new OperationQueueTimeoutError()),timeout);
        }
      }
      signal?.addEventListener('abort',cancelQueued,{once:true});
      // Recheck after subscription: a signal can abort during registration.
      if(signal?.aborted)cancelQueued();
      else if(state==='queued'){
        if(uncontended)job.start();
        else if(!this.busy)this.drain();
        // An active command's completion will drain the queued jobs.
        // Avoid calling drain() for each contender while busy.
      }
    });
  }

  private async send(body:Buffer):Promise<void>{this.assertOpen();await this.stream.send(body);}
  private async get():Promise<Buffer>{return serverPacket(await this.stream.read());}
  private get replacementEof():boolean{return !!(this.negotiatedFlags&F.DEPRECATE_EOF);}
  private get tracksSession():boolean{return !!(this.negotiatedFlags&F.SESSION_TRACK);}
  private async metadata(count:number){
    return this.replacementEof
      ?readColumnDefinitions(()=>this.get(),count)
      :readMetadata(()=>this.get(),count);
  }

  private async resultMetadata(getPacket:()=>Promise<Buffer>,count:number){
    return this.replacementEof
      ?{columns:await readColumnDefinitions(getPacket,count),status:0,warnings:0}
      :readMetadataWithStatus(getPacket,count,true);
  }

  private isResultEnd(packet:Buffer):boolean{
    return this.replacementEof?isReplacementEof(packet):eof(packet);
  }

  private resultEnd(packet:Buffer):{status:number;warnings:number}{
    if(!this.replacementEof)return eofStatus(packet);
    const {result}=parseReplacementEof(packet,this.tracksSession,true);
    return {status:result.status!,warnings:result.warnings!};
  }

  private outParameterStatus(metadataStatus:number,endStatus:number):boolean{
    // With replacement EOF, OUT identity moves to the row terminator.
    // The legacy profile carries it on the intermediate metadata EOF.
    return !!((this.replacementEof?endStatus:metadataStatus)&0x1000);
  }

  /** Validate before changing server-side cache ownership. A failed local
   * SQL check must not evict a previously usable prepared statement. */
  private validatePreparedSql(sql:string):void{
    if(typeof sql!=='string'||!sql.trim()||sql.includes('\0')||
       !wellFormedUtf16(sql)||Buffer.byteLength(sql,'utf8')+1>LIMIT)
      throw fail('INVALID_INPUT','Invalid SQL statement');
  }

  /** Preflight native binding types and full wire size before evicting an
   * existing implicit cache handle. All errors remain the same typed
   * INVALID_INPUT errors used by the encoder before any command is sent. */
  private validateBoundValues(params:readonly BindValue[]):void{
    try{validateExecuteParameters(params,true);}
    catch(error){
      if(error instanceof TypeError||error instanceof RangeError)
        throw fail('INVALID_INPUT','Invalid prepared statement bound parameter');
      throw error;
    }
  }

  /** COM_STMT_PREPARE assigns one server statement ID; metadata is consumed
   * completely before the next command can enter the MySQL packet stream. */
  private async prepareNative(sql:string):Promise<PreparedReference>;
  private async prepareNative(sql:string,describe:true):Promise<DescribedPreparation>;
  private async prepareNative(sql:string,describe=false):Promise<PreparedReference|DescribedPreparation>{
    this.assertOpen();
    this.validatePreparedSql(sql);
    this.stream.reset();
    await this.send(Buffer.concat([Buffer.from([0x16]),Buffer.from(sql,'utf8')]));
    const {id,columnCount,parameterCount,warnings}=prepareOk(await this.get());
    // The server has allocated an ID and may still be streaming metadata.
    // If any metadata packet fails validation (including a typed server
    // DATABASE_ERROR), no protocol boundary can be trusted for reuse.
    // COM_STMT_CLOSE would itself be unsafe while unread metadata remains.
    try{
      if(parameterCount>MAX_PARAMETERS||columnCount>MAX_COLUMNS)
        throw fail('RESOURCE_LIMIT','Prepared statement metadata exceeds supported limits');
      let parameters:MysqlColumn[]|undefined,columns:MysqlColumn[]|undefined;
      if(parameterCount){
        const definitions=await this.metadata(parameterCount);
        if(describe)parameters=definitions;
      }
      if(columnCount){
        const definitions=await this.metadata(columnCount);
        if(describe)columns=definitions;
      }
      if(!describe)return {id,parameterCount};
      return {id,parameterCount,description:Object.freeze({
        parameters:Object.freeze(parameters?.map(column=>Object.freeze(column))??[]),
        columns:Object.freeze(columns?.map(column=>Object.freeze(column))??[]),
        warnings
      })};
    }catch(error){
      this.destroy(error instanceof DriverError?error:undefined);
      throw error;
    }
  }

  private async uploadLongParameters(id:number,params:readonly BindValue[]):Promise<boolean>{
    const guard=this.activeGuard;
    let sent=false;
    try{
      for(let index=0;index<params.length;index++){
        const input=boundMysqlLongData(params[index]);
        if(!input)continue;
        if(!guard)throw fail('PROTOCOL_ERROR','MySQL long-data upload has no operation guard');
        const decoder=input.encoding==='utf8'?new TextDecoder('utf-8',{fatal:true}):undefined;
        const controller=new AbortController();
        let interruptRead:((error:unknown)=>void)|undefined;
        void guard.interrupted.catch(error=>interruptRead?.(error));
        let iterator:AsyncIterator<Uint8Array>|undefined;
        let finished=false;
        try{
          try{iterator=input.source(controller.signal)[Symbol.asyncIterator]();}
          catch{throw fail('INVALID_INPUT','MySQL long-data source could not start');}
          let remaining=input.byteLength;
          let chunks=0;
          for(;;){
            this.assertOpen();
            const next=Promise.resolve().then(async()=>{
              try{
                const item=await iterator!.next();
                return item.done?{done:true}:{done:false,chunk:item.value};
              }catch{
                throw fail('INVALID_INPUT','MySQL long-data source could not read its next chunk');
              }
            });
            const result=await new Promise<Awaited<typeof next>>((resolve,reject)=>{
              interruptRead=reject;
              void next.then(resolve,reject);
            }).finally(()=>{interruptRead=undefined;});
            const {done,chunk}=result;
            if(done){finished=true;break;}
            if(!(chunk instanceof Uint8Array)||chunk.byteLength===0||chunk.byteLength>remaining)
              throw fail('INVALID_INPUT','MySQL long-data chunk violates its declared byte length');
            if(++chunks>65_536)
              throw fail('RESOURCE_LIMIT','MySQL long-data chunk count exceeds the limit');
            remaining-=chunk.byteLength;
            for(let start=0;start<chunk.byteLength;start+=LONG_DATA_CHUNK_BYTES){
              const part=chunk.subarray(start,start+LONG_DATA_CHUNK_BYTES);
              const packet=longDataPacket(id,index,part);
              if(decoder)validateMysqlLongText(decoder,packet.subarray(LONG_DATA_HEADER_BYTES));
              this.stream.reset();
              sent=true;
              await this.send(packet);
            }
          }
          if(remaining!==0)
            throw fail('INVALID_INPUT','MySQL long-data source ended before its declared byte length');
          if(decoder)validateMysqlLongText(decoder);
        }finally{
          if(!finished){
            controller.abort();
            try{void Promise.resolve(iterator?.return?.()).catch(()=>{});}
            catch{/* Preserve the failure already being processed. */}
          }
        }
      }
      return sent;
    }catch(error){
      if(sent)this.destroy(error);
      throw error;
    }
  }

  /** One COM_STMT_EXECUTE can return multiple binary result sets and a final
   * stored-procedure OK. Always drain each result to preserve packet framing. */
  private async executeNativeResults(
    id:number,expected:number,params:readonly BindValue[],budget?:MysqlMaterializationBudget
  ):Promise<QueryResult[]>{
    this.assertOpen();
    if(!Array.isArray(params)||params.length!==expected)
      throw fail('INVALID_INPUT','Prepared statement parameter count mismatch');
    const hasLongData=params.some(value=>boundMysqlLongData(value)!==undefined);
    // Source callbacks can suspend and update the caller's array. Upload the
    // same parameter positions that were encoded and checked for this command.
    const parameters=hasLongData?params.slice():params;
    let command:Buffer;
    try{command=execute(id,parameters,false,hasLongData);}
    catch(error){
      if(error instanceof TypeError||error instanceof RangeError)
        throw fail('INVALID_INPUT','Invalid prepared statement bound parameter');
      throw error;
    }
    const streamed=hasLongData&&await this.uploadLongParameters(id,parameters);
    this.stream.reset();
    await this.send(command);
    const results:QueryResult[]=[];
    const materialization=budget??new MysqlMaterializationBudget();
    let totalRows=0,totalCells=0,responseBytes=0;
    let responseStarted=false;
    // An ERR as the *first* response is a normal recoverable SQL failure.
    // Once metadata/rows/results have begun, any server ERR leaves the
    // remainder of the exchange uncertain. Never put that socket back in
    // circulation or transmit COM_STMT_CLOSE into its unread response.
    const onReadFailure=(error:unknown):never=>{
      if(responseStarted||streamed)this.destroy(error instanceof DriverError?error:undefined);
      throw error;
    };
    const accountPacket=(packet:Buffer):Buffer=>{
      responseStarted=true;
      responseBytes+=packet.length;
      if(responseBytes>LIMIT)
        throw fail('RESOURCE_LIMIT','Combined MySQL result response exceeds byte limit');
      return packet;
    };
    const readResultPacket=async():Promise<Buffer>=>{
      try{return accountPacket(await this.get());}
      catch(error){return onReadFailure(error);}
    };
    let next=await readResultPacket();
    for(;;){
      if(results.length>=MAX_RESULT_SETS)
        throw fail('RESOURCE_LIMIT','Stored procedure exceeded the result-set limit');
      if(isOk(next)){
        const result=this.commandOk(next,true);
        results.push(result);
        if(!((result.status??0)&0x0008))return results;
        next=await readResultPacket();
        continue;
      }
      const count=binaryResultColumnCount(next);
      const {columns,status:metadataStatus}=await this.resultMetadata(
        ()=>readResultPacket(),count
      );
      const keys=columnKeys(columns);
      materialization.columns(columns,keys);
      const rows:Array<Record<string,unknown>>=[];
      const rowValues:unknown[][]=[];
      let yieldAfter=0;
      for(;;){
        // Microtask checkpoints service promise continuations. Yield to the
        // event loop when buffered processing exhausts its time slice.
        if(rows.length>1&&totalRows%64===0&&this.stream.hasBufferedPackets){
          const now=performance.now();
          if(yieldAfter===0)yieldAfter=now+8;
          else if(now>=yieldAfter){
            await yieldToEventLoop();
            yieldAfter=performance.now()+8;
          }
        }
        let packet:Buffer|undefined;
        if(rows.length>1&&totalRows%64!==0){
          try{
            const body=this.stream.tryRead();
            if(body!==undefined)packet=accountPacket(serverPacket(body));
          }catch(error){onReadFailure(error);}
        }
        if(packet===undefined){
          // Waiting for a delivery gives timers and socket callbacks a turn.
          if(yieldAfter!==0&&!this.stream.hasBufferedPackets)yieldAfter=0;
          packet=await readResultPacket();
        }
        if(this.isResultEnd(packet)){
          const last=this.resultEnd(packet);
          const result:QueryResult={
            rows,columns,columnKeys:keys,rowValues,affectedRows:0,insertId:0,
            status:last.status,warnings:last.warnings
          };
          const out=this.outParameterStatus(metadataStatus,last.status);
          if(out)result.outParameters=true;
          results.push(result);
          if(!(last.status&0x0008)&&!out)return results;
          // MySQL's prepared OUT-parameter EOF can omit MORE_RESULTS even
          // though the trailing CALL status packet is still on the wire.
          next=await readResultPacket();
          break;
        }
        if(++totalRows>MAX_RESULT_ROWS)
          throw fail('RESOURCE_LIMIT','Combined result sets exceed row limit');
        // Every decoded value is retained twice: in positional rowValues
        // and the object-row index. Even all-NULL results can expand far
        // beyond their compact wire bitmap; bound materialized cardinality
        // across every result set before allocating another row.
        totalCells+=columns.length;
        if(totalCells>MAX_RESULT_CELLS)
          throw fail('RESOURCE_LIMIT','Combined result sets exceed materialized cell limit');
        // Estimate retained arrays/objects before allocating another row.
        // Decoded strings and binary views add cost beyond cell cardinality.
        materialization.beforeRow(columns.length);
        let values:unknown[];
        try{values=binaryValues(packet,columns);}
        catch(error){
          const failure=error instanceof DriverError?error:
            fail('PROTOCOL_ERROR','Malformed MySQL binary-protocol result row');
          this.destroy(failure);
          throw failure;
        }
        materialization.decoded(values);
        rowValues.push(values);
        rows.push(objectRow(values,keys));
      }
    }
  }

  /** Existing single-result API stays strict, but drains server results first,
   * so an unsupported multi-result call cannot desynchronise the connection. */
  private async executeNative(
    id:number,expected:number,params:readonly BindValue[]
  ):Promise<QueryResult>{
    const results=await this.executeNativeResults(id,expected,params);
    if(results.length!==1)
      throw fail('UNSUPPORTED_FEATURE',
        'Statement returned multiple results; use queryResults or executeResults');
    return results[0];
  }

  /** COM_STMT_CLOSE has no response packet; the ID is invalid thereafter. */
  private async closeNative(id:number):Promise<void>{
    this.assertOpen();
    this.stream.reset();
    await this.send(Buffer.concat([Buffer.from([0x19]),u32(id)]));
  }

  /**
   * Only implicit query(sql,params) participates in this opt-in cache.
   * Every operation is already inside the session's serial FIFO, so an LRU
   * entry can never execute simultaneously on two database commands.
   */
  private async closeCachedOldest():Promise<void>{
    const oldest=this.statementCache.removeOldest();
    if(!oldest)return;
    try{
      await this.closeNative(oldest.id);
    }catch(error){
      // COM_STMT_CLOSE is unacknowledged. Failure during an eviction means
      // the server's handle state is uncertain; never reuse this session.
      this.destroy(error instanceof DriverError?error:undefined);
      throw error;
    }
  }

  /** Reserve server handle capacity for direct or implicit prepares.
   * Other callers may have reserved explicit handles while queued. */
  private async reservePreparedCapacity(extra:number):Promise<void>{
    while(this.statementCache.size&&
      this.statements.size+this.preparing+this.statementCache.size+extra>
        MAX_PREPARED_STATEMENTS)
      await this.closeCachedOldest();
    if(this.statements.size+this.preparing+this.statementCache.size+extra>
       MAX_PREPARED_STATEMENTS)
      throw fail('RESOURCE_LIMIT','Too many open native MySQL statements');
  }

  private async executeCachedResults(
    sql:string,params:readonly BindValue[],cached?:CachedMysqlStatement,budget?:MysqlMaterializationBudget
  ):Promise<QueryResult[]>{
    let prepared=cached;
    if(!prepared){
      // Check SQL before evicting: malformed local input must leave the
      // existing cache usable. Server max_prepared_stmt_count is global, so
      // a full local cache must release an old handle BEFORE COM_STMT_PREPARE
      // rather than briefly using capacity+1 prepared statements.
      this.validatePreparedSql(sql);
      this.validateBoundValues(params);
      if(this.statementCache.size>=this.statementCache.capacity)
        await this.closeCachedOldest();
      await this.reservePreparedCapacity(1);
      prepared=await this.prepareNative(sql);
    }
    let executionFailed=false,executionError:unknown,successful=false;
    try{
      const result=await this.executeNativeResults(
        prepared.id,prepared.parameterCount,params,budget);
      successful=true;
      return result;
    }catch(error){
      executionFailed=true;
      executionError=error;
      // Retire any session with a partially consumed response, but retain
      // a socket after recoverable server/bind errors. No SQL auto-replay.
      if(!(error instanceof DriverError&&
           (error.code==='DATABASE_ERROR'||error.code==='INVALID_INPUT')))
        this.destroy(error instanceof DriverError?error:undefined);
      throw error;
    }finally{
      if(!this.closed){
        try{
          if(successful){
            if(cached){
              this.statementCache.promoteHit(sql,cached);
            }else if(this.statements.size+this.preparing+
                 this.statementCache.size>=MAX_PREPARED_STATEMENTS){
              // A queued explicit prepare reserved the final slot while
              // this query executed. Close rather than consuming its slot.
              await this.closeNative(prepared.id);
            }else{
              const removed=this.statementCache.remember(sql,prepared);
              if(removed){
                try{await this.closeNative(removed.id);}
                catch(error){
                  this.destroy(error instanceof DriverError?error:undefined);
                  throw error;
                }
              }
            }
          }else if(!(cached&&executionError instanceof DriverError&&
              executionError.code==='INVALID_INPUT')){
            // INVALID_INPUT from executeNativeResults is raised by local
            // parameter count/encoding checks before any SQL packet is
            // transmitted. Such a rejected cache hit must not retire its
            // still-valid server-side statement handle.
            this.statementCache.drop(sql);
            await this.closeNative(prepared.id);
          }
        }catch(error){
          const cause=executionFailed&&executionError instanceof DriverError
            ?executionError:error instanceof DriverError?error:undefined;
          this.destroy(cause);
          if(!executionFailed)throw error;
        }
      }
    }
  }

  private async executeResults(
    sql:string,params:readonly BindValue[],budget?:MysqlMaterializationBudget
  ):Promise<QueryResult[]>{
    if(this.statementCache.capacity>0){
      // Exact cache hits were already validated and sized on admission.
      // Keep the lookup inside the serialized command and leave failed
      // hits unpromoted until executeCachedResults confirms success.
      const cached=this.statementCache.get(sql);
      if(cached||cacheableMysqlSql(sql))
        return this.executeCachedResults(sql,params,cached,budget);
    }
    const prepared=await this.prepareNative(sql);
    let executionFailed=false;
    let executionError:unknown;
    try{
      return await this.executeNativeResults(prepared.id,prepared.parameterCount,params,budget);
    }catch(error){
      executionFailed=true;
      executionError=error;
      // A partially consumed result can never be returned to the pool.
      // Preserve the original RESOURCE_LIMIT / protocol error instead of
      // replacing it with a later COM_STMT_CLOSE stream-reset failure.
      if(!(error instanceof DriverError&&
           (error.code==='DATABASE_ERROR'||error.code==='INVALID_INPUT')))
        this.destroy(error instanceof DriverError?error:undefined);
      throw error;
    }finally{
      if(!this.closed){
        try{
          await this.closeNative(prepared.id);
        }catch(error){
          // COM_STMT_CLOSE has no acknowledgement. A failure while sending
          // it cannot be classified as a recoverable SQL error: the session's
          // statement lifetime and wire state are no longer trustworthy.
          // Never lend this connection again, even when the failure itself
          // has a normally recoverable DriverError code.
          // An active operation is also raced against its interruption guard.
          // Give that guard the original SQL diagnostic when there was one;
          // otherwise it could surface the later cleanup failure first.
          const cause=executionFailed&&executionError instanceof DriverError
            ?executionError
            :error instanceof DriverError?error:undefined;
          this.destroy(cause);
          if(!executionFailed)throw error;
        }
      }
    }
  }

  private async execute(sql:string,params:readonly BindValue[]):Promise<QueryResult>{
    const results=await this.executeResults(sql,params);
    if(results.length!==1)
      throw fail('UNSUPPORTED_FEATURE',
        'Statement returned multiple results; use queryResults or executeResults');
    return results[0];
  }

  async query(sql:string,parameters:readonly BindValue[]=[],options:OperationOptions={}):Promise<QueryResult>{
    // Check cardinality AFTER leaving the serial command boundary.
    // The completed protocol exchange is safe to reuse.
    const sets=await this.serial(()=>this.executeResults(sql,parameters),options);
    if(sets.length!==1)
      throw fail('UNSUPPORTED_FEATURE','Statement returned multiple results; use queryResults');
    return sets[0];
  }

  async queryResults(
    sql:string,parameters:readonly BindValue[]=[],options:OperationOptions={}
  ):Promise<QueryResult[]>{
    return this.serial(()=>this.executeResults(sql,parameters),options);
  }

  /**
   * COM_QUERY intentionally sends literal SQL with NO value substitution.
   * Use prepared query(sql, parameters) for every untrusted value. Handle
   * complete Text Protocol result sets and return their native metadata.
   */
  private textCommand(sql:string):Buffer {
    if(typeof sql!=='string'||!sql.trim()||sql.includes('\0')||
       !wellFormedUtf16(sql)||Buffer.byteLength(sql,'utf8')+1>LIMIT)
      throw fail('INVALID_INPUT','Invalid MySQL text-protocol SQL statement');
    return Buffer.concat([Buffer.from([0x03]),Buffer.from(sql,'utf8')]);
  }

  private async executeTextResults(sql:string):Promise<QueryResult[]>{
    this.assertOpen();
    const command=this.textCommand(sql);
    this.stream.reset();
    await this.send(command);
    const results:QueryResult[]=[];
    const materialization=new MysqlMaterializationBudget();
    let totalRows=0,totalCells=0,totalBytes=0,responseStarted=false;
    // The first server ERR is a normal recoverable SQL error. Later ERR
    // packets, malformed rows or uncertain result boundaries retire the
    // socket, never returning partially consumed traffic to a pool.
    const onReadFailure=(error:unknown):never=>{
      if(responseStarted)this.destroy(error instanceof DriverError?error:undefined);
      throw error;
    };
    const accountPacket=(packet:Buffer):Buffer=>{
      responseStarted=true;
      totalBytes+=packet.length;
      if(totalBytes>LIMIT)
        throw fail('RESOURCE_LIMIT','Combined MySQL text result response exceeds byte limit');
      return packet;
    };
    const readPacket=async():Promise<Buffer>=>{
      try{return accountPacket(await this.get());}
      catch(error){return onReadFailure(error);}
    };
    try{
      let next=await readPacket();
      for(;;){
        if(results.length>=MAX_RESULT_SETS)
          throw fail('RESOURCE_LIMIT','MySQL text query exceeded result-set limit');
        if(isOk(next)){
          const result=this.commandOk(next,true);
          results.push(result);
          if(!((result.status??0)&0x0008))return results;
          next=await readPacket();
          continue;
        }
        // A LOCAL INFILE request must never trigger client file reading or
        // upload, even if a misconfigured server sends one without the flag.
        if(next[0]===0xfb)
          throw fail('UNSUPPORTED_FEATURE','MySQL LOCAL INFILE is disabled');
        // Classic Text and Binary result headers have the same length-
        // encoded count when optional result metadata was not negotiated.
        const count=binaryResultColumnCount(next);
        const {columns,status:metadataStatus}=await this.resultMetadata(
          ()=>readPacket(),count
        );
        const utf8mb4Only=hasOnlyUtf8mb4TextColumns(columns);
        const fieldPlan=utf8mb4Only?undefined:planTextFields(columns);
        const keys=columnKeys(columns);
        materialization.columns(columns,keys);
        const rows:Array<Record<string,unknown>>=[];
        const rowValues:unknown[][]=[];
        let yieldAfter=0;
        for(;;){
          // Microtask checkpoints service promise continuations. Yield to the
          // event loop when buffered processing exhausts its time slice.
          if(rows.length>1&&totalRows%64===0&&this.stream.hasBufferedPackets){
            const now=performance.now();
            if(yieldAfter===0)yieldAfter=now+8;
            else if(now>=yieldAfter){
              await yieldToEventLoop();
              yieldAfter=performance.now()+8;
            }
          }
          let packet:Buffer|undefined;
          if(rows.length>1&&totalRows%64!==0){
            try{
              const body=this.stream.tryRead();
              if(body!==undefined)packet=accountPacket(serverPacket(body));
            }catch(error){onReadFailure(error);}
          }
          if(packet===undefined){
            // Waiting for a delivery gives timers and socket callbacks a turn.
            if(yieldAfter!==0&&!this.stream.hasBufferedPackets)yieldAfter=0;
            packet=await readPacket();
          }
          if(this.isResultEnd(packet)){
            const end=this.resultEnd(packet);
            const result:QueryResult={
              rows,columns,columnKeys:keys,rowValues,affectedRows:0,insertId:0,
              status:end.status,warnings:end.warnings
            };
            const out=this.outParameterStatus(metadataStatus,end.status);
            if(out)result.outParameters=true;
            results.push(result);
            if(!(end.status&0x0008)&&!out)return results;
            next=await readPacket();
            break;
          }
          if(++totalRows>MAX_RESULT_ROWS)
            throw fail('RESOURCE_LIMIT','Combined MySQL text results exceed row limit');
          totalCells+=columns.length;
          if(totalCells>MAX_RESULT_CELLS)
            throw fail('RESOURCE_LIMIT','Combined MySQL text results exceed cell limit');
          materialization.beforeRow(columns.length);
          const values=textValues(packet,columns,utf8mb4Only,fieldPlan);
          materialization.decoded(values);
          rowValues.push(values);
          rows.push(objectRow(values,keys));
        }
      }
    }catch(error){
      // Pre-OK server errors have no partially consumed response and can
      // remain recoverable. Every other failure is unsafe to reuse.
      if(responseStarted)
        this.destroy(error instanceof DriverError?error:undefined);
      throw error;
    }
  }

  private async withCatalogueUtf8(run:()=>Promise<QueryResult[]>):Promise<QueryResult[]>{
    const [settings]=await this.executeTextResults(
      'SELECT CAST(@@session.character_set_client AS BINARY), ' +
      'CAST(@@session.collation_connection AS BINARY), ' +
      'CAST(@@session.character_set_results AS BINARY)');
    const row=settings?.rowValues?.[0];
    if(settings?.rowValues?.length!==1||row?.length!==3||
       !Buffer.isBuffer(row[0])||!Buffer.isBuffer(row[1])||
       (row[2]!==null&&!Buffer.isBuffer(row[2])))
      throw fail('PROTOCOL_ERROR','Invalid MySQL catalogue charset settings');
    const client=row[0].toString('latin1'),collation=row[1].toString('latin1');
    const results=row[2]===null?null:row[2].toString('latin1');
    if(!client||!collation||[client,collation,results].some(value=>
      value!==null&&(value.length===0||value.length>64||/[^a-zA-Z0-9_]/.test(value))))
      throw fail('PROTOCOL_ERROR','Invalid MySQL catalogue character set or collation');
    const unicodeRequest=client==='utf8mb4'&&collation.startsWith('utf8mb4_');
    if(unicodeRequest&&results==='utf8mb4')return run();

    const restoreResults='SESSION character_set_results='+(results??'NULL');
    const restore=unicodeRequest?'SET '+restoreResults:
      'SET SESSION character_set_client='+client+', SESSION collation_connection='+collation+', '+restoreResults;
    await this.executeTextResults(unicodeRequest?'SET SESSION character_set_results=utf8mb4':'SET NAMES utf8mb4');
    try{
      return await run();
    }finally{
      if(!this.closed){
        try{
          await this.executeTextResults(restore);
        }catch(error){
          this.destroy(error instanceof DriverError?error:undefined);
          throw error;
        }
      }
    }
  }

  private async executeEffectiveGrants(sql:string):Promise<QueryResult[]>{
    const [result]=await this.executeTextResults(
      'SELECT ROLE_NAME, ROLE_HOST FROM INFORMATION_SCHEMA.ENABLED_ROLES '+
      'ORDER BY CAST(ROLE_NAME AS BINARY), CAST(ROLE_HOST AS BINARY) LIMIT '+(maxMysqlGrantRoles+1));
    const rows=result?.rowValues;
    if(!Array.isArray(rows)||result.columns.length!==2)
      throw fail('PROTOCOL_ERROR','Invalid MySQL enabled-role result');
    if(rows.length>maxMysqlGrantRoles)
      throw fail('RESOURCE_LIMIT','MySQL enabled roles exceed the grant discovery limit');
    const quote=(value:unknown,limit:number):string=>{
      if(typeof value!=='string'||value.length>limit*2||
         [...value].length>limit||value.includes('\0')||!wellFormedUtf16(value))
        throw fail('PROTOCOL_ERROR','Invalid MySQL enabled role account name');
      return '`'+value.replaceAll('`','``')+'`';
    };
    const roles=rows.map(row=>{
      if(!Array.isArray(row)||row.length!==2)
        throw fail('PROTOCOL_ERROR','Invalid MySQL enabled role row');
      return quote(row[0],32)+'@'+quote(row[1],255);
    });
    return this.executeTextResults(sql+(roles.length?' USING '+roles.join(', '):''));
  }

  /** Literal SQL Text Protocol; no interpolated or bound parameters. */
  async queryText(sql:string,options:OperationOptions={}):Promise<QueryResult>{
    this.validateLiteralOptions(options);
    const internal=options as {[mysqlDefinitionRead]?:boolean;[mysqlGrantRead]?:boolean};
    const run=internal[mysqlGrantRead]?()=>this.executeEffectiveGrants(sql):()=>this.executeTextResults(sql);
    const normalize=internal[mysqlDefinitionRead]||internal[mysqlGrantRead];
    const sets=await this.serial(()=>normalize?this.withCatalogueUtf8(run):run(),options);
    if(sets.length!==1)
      throw fail('UNSUPPORTED_FEATURE','Text query returned multiple results; use queryTextResults');
    return sets[0];
  }

  /** Literal SQL Text Protocol including stored-procedure multi-results. */
  async queryTextResults(sql:string,options:OperationOptions={}):Promise<QueryResult[]>{
    this.validateLiteralOptions(options);
    return this.serial(()=>this.executeTextResults(sql),options);
  }

  async [mysqlReadDiagnostics](
    limit:number,offset:number,options:OperationOptions
  ):Promise<MysqlDiagnosticPage>{
    return this.serial(async()=>{
      const counts=await this.executeTextResults('SHOW COUNT(*) WARNINGS');
      const messages=await this.executeTextResults('SHOW WARNINGS LIMIT '+offset+', '+(limit+1));
      return diagnosticPage(counts,messages,limit,offset);
    },options);
  }

  async [mysqlTextStream](
    sql:string,visit:MysqlTextStreamVisitor,options:OperationOptions={}
  ):Promise<MysqlTextStreamSummary>{
    this.validateLiteralOptions(options);
    if(typeof visit!=='function')throw fail('INVALID_INPUT','MySQL text stream visitor must be a function');
    const context={active:true,kind:'text stream' as const};
    try{
      return await this.serial(()=>this.scope.run(context,()=>this.visitTextResults(sql,visit)),options);
    }catch(error){
      throwTextStreamError(error);
    }finally{
      context.active=false;
    }
  }

  private async visitTextResults(
    sql:string,visit:MysqlTextStreamVisitor,checkCompletion?:(status:number)=>void
  ):Promise<MysqlTextStreamSummary>{
    const command=this.textCommand(sql);
    const finish=(status:number):void=>{
      this.stream.endDemandReads();
      checkCompletion?.(status);
    };
    const deliver=async(event:MysqlTextStreamEvent):Promise<void>=>{
      // A packet continuation can run after the active guard closes.
      this.assertOpen();
      try{await visit(event);}
      catch(error){throw new TextVisitorFailure(error);}
      this.assertOpen();
    };
    let responseStarted=false,complete=false,rows=0;
    this.stream.beginDemandReads();
    try{
      await this.send(command);
      let next=await this.get();
      responseStarted=true;
      for(let index=0;index<MAX_RESULT_SETS;index++){
        if(isOk(next)){
          const ack=this.commandOk(next,true);
          const status=ack.status??0;
          complete=!(status&SERVER_MORE_RESULTS_EXISTS);
          if(complete)finish(status);
          await deliver({kind:'ack',index,complete,status,warnings:ack.warnings??0,
            affectedRows:ack.affectedRows,insertId:ack.insertId});
        }else{
          if(next[0]===0xfb)throw fail('UNSUPPORTED_FEATURE','MySQL LOCAL INFILE is disabled');
          const count=binaryResultColumnCount(next);
          const {columns,status:metadataStatus}=await this.resultMetadata(()=>this.get(),count);
          const utf8mb4Only=hasOnlyUtf8mb4TextColumns(columns);
          const fieldPlan=utf8mb4Only?undefined:planTextFields(columns);
          const keys=columnKeys(columns);
          const metadata=new MysqlMaterializationBudget();
          metadata.columns(columns,keys);
          await deliver({kind:'metadata',index,columns:columns.map(column=>({...column})),
            columnKeys:[...keys]});

          for(;;){
            const packet=await this.get();
            if(this.isResultEnd(packet)){
              const {status,warnings}=this.resultEnd(packet);
              const outParameters=this.outParameterStatus(metadataStatus,status);
              complete=!(status&SERVER_MORE_RESULTS_EXISTS)&&!outParameters;
              if(complete)finish(status);
              await deliver({kind:'end',index,complete,status,warnings,outParameters});
              break;
            }
            const budget=new MysqlMaterializationBudget(metadata.estimatedBytes);
            budget.beforeRow(columns.length);
            const values=textValues(packet,columns,utf8mb4Only,fieldPlan);
            budget.decoded(values);
            await deliver({kind:'row',index,values,row:objectRow(values,keys)});
            if(++rows%64===0)await yieldToEventLoop();
          }
        }
        if(complete)return {resultSets:index+1,rows};
        if(index===MAX_RESULT_SETS-1)break;
        next=await this.get();
      }
      throw fail('RESOURCE_LIMIT','MySQL text query exceeded result-set limit');
    }catch(error){
      if(!this.closed&&!complete){
        // A first ERR packet is a complete server response. Once a result
        // begins, a visitor or parser failure leaves an uncertain boundary.
        if(!responseStarted&&error instanceof DriverError&&error.code==='DATABASE_ERROR')
          this.stream.endDemandReads();
        else
          this.destroy(error);
      }
      throw error;
    }
  }

  /** Unlike prepared SQL, COM_QUERY cannot accept a values array.
   * Reject JS callers trying to pass bindings in the options position. */
  private validateLiteralOptions(options:OperationOptions):void{
    if(!options||typeof options!=='object'||Array.isArray(options)||
       Object.keys(options).some(key=>key!=='signal'&&key!=='timeoutMs'))
      throw fail('INVALID_INPUT','Text-protocol SQL accepts operation options, not bound values');
  }

  /** Native, forward-only server cursor. Keeps the session's exclusive command
   * lock for the entire callback so no other SQL can corrupt fetch state. */
  async withCursor<T>(
    sql:string,params:readonly BindValue[],
    work:(cursor:MysqlCursor)=>Promise<T>,
    options:CursorOptions={}
  ):Promise<T>{
    if(typeof work!=='function')throw fail('INVALID_INPUT','Cursor callback is required');
    if(!options||typeof options!=='object')
      throw fail('INVALID_INPUT','Invalid cursor options');
    const {fetchSize=64,...operation}=options;
    if(!Number.isSafeInteger(fetchSize)||fetchSize<1||fetchSize>256)
      throw fail('INVALID_INPUT','Cursor fetchSize must be 1–256');
    return this.serial(async()=>{
      const {id,parameterCount}=await this.prepareNative(sql);
      let cursor:MysqlCursor|undefined;
      let operationFailed=false;
      let operationError:unknown;
      try{
        if(!Array.isArray(params)||params.length!==parameterCount)
          throw fail('INVALID_INPUT','Cursor prepared statement parameter count mismatch');
        const hasLongData=params.some(value=>boundMysqlLongData(value)!==undefined);
        // A source can suspend or mutate the caller's array during upload.
        // Encode the cursor command and upload from the same parameter list.
        const parameters=hasLongData?params.slice():params;
        let command:Buffer;
        try{command=execute(id,parameters,true,hasLongData);}
        catch(error){
          if(error instanceof TypeError||error instanceof RangeError)
            throw fail('INVALID_INPUT','Invalid cursor bound parameter');
          throw error;
        }
        const streamed=hasLongData&&await this.uploadLongParameters(id,parameters);
        this.stream.reset();
        let first:Buffer;
        try{
          await this.send(command);
          first=await this.get();
        }catch(error){
          // A streamed EXECUTE error can leave uploaded parameter state.
          if(streamed)this.destroy(error);
          throw error;
        }
        if(isOk(first)){
          // A single complete OK is a known command boundary. An invalid OK
          // or one advertising further results is not: do not send CLOSE
          // into a potentially unfinished response in the finally block.
          try{this.commandOk(first);}
          catch(error){
            this.destroy(error instanceof DriverError?error:undefined);
            throw error;
          }
          throw fail('UNSUPPORTED_FEATURE','Cursor requires a row-producing SELECT statement');
        }
        let count:number;
        try{count=binaryResultColumnCount(first);}
        catch(error){
          // The server may already be sending column metadata after this
          // malformed header. Revoke the socket before cleanup could send
          // COM_STMT_CLOSE into unread response traffic.
          this.destroy(error instanceof DriverError?error:undefined);
          throw error;
        }
        // After the result-set header, a server ERR during metadata cannot
        // establish that the remainder of COM_STMT_EXECUTE was consumed.
        // Never send COM_STMT_CLOSE into that uncertain response.
        const cursorMetadata=async():Promise<Buffer>=>{
          try{return await this.get();}
          catch(error){
            this.destroy(error instanceof DriverError?error:undefined);
            throw error;
          }
        };
        let metadata:Awaited<ReturnType<typeof readMetadataWithStatus>>;
        try{
          metadata=this.replacementEof
            ?await readReplacementCursorMetadata(cursorMetadata,count,this.tracksSession)
            :await readMetadataWithStatus(cursorMetadata,count);
        }catch(error){
          // A malformed column definition, EOF boundary or cumulative
          // metadata limit can leave later packets in flight. The cursor
          // must never send COM_STMT_CLOSE or return this socket to a pool.
          const failure=error instanceof DriverError?error:
            fail('PROTOCOL_ERROR','Malformed MySQL cursor metadata');
          this.destroy(failure);
          throw failure;
        }
        const {columns,status}=metadata;
        if(!(status&0x40)){
          // Metadata EOF is not the end of an ordinary result set. If the
          // server declined the cursor, ordinary rows may still be arriving,
          // even when the local packet queue is temporarily empty. Retire
          // the connection before finally can send COM_STMT_CLOSE.
          const failure=fail('UNSUPPORTED_FEATURE','MySQL did not open a native server-side cursor');
          this.destroy(failure);
          throw failure;
        }
        if(status&0x80){
          // LAST_ROW_SENT is a FETCH exhaustion signal, not a valid
          // confirmation that EXECUTE opened a cursor.
          const failure=fail('PROTOCOL_ERROR','Contradictory MySQL cursor opening status');
          this.destroy(failure);
          throw failure;
        }
        const keys=columnKeys(columns);
        // Include retained metadata in every batch's independent estimate.
        // Preflight before exposing the iterator or transmitting FETCH.
        const metadataBudget=new MysqlMaterializationBudget();
        try{metadataBudget.columns(columns,keys);}
        catch(error){
          this.destroy(error);
          throw error;
        }
        cursor=new MysqlCursor(columns,keys,async()=>{
          this.assertOpen();
          const budget=new MysqlMaterializationBudget(metadataBudget.estimatedBytes);
          this.stream.reset();
          await this.send(fetchRows(id,fetchSize));
          const rows:RelationalCursorRow[]=[];
          let bytes=0;
          let cells=0;
          for(;;){
            let packet:Buffer;
            try{packet=await this.get();}
            catch(error){
              // An ERR as the first fetch response can be a complete SQL
              // failure. After any binary row, the fetch response is only
              // partially consumed; fail closed instead of issuing a native
              // statement close against unread data or reusing the socket.
              // Only a fully validated first-packet SQL ERR establishes
              // a recoverable boundary. A malformed ERR or transport failure
              // must retire the session even if the callback catches next().
              if(!rows.length&&error instanceof DriverError&&error.code==='DATABASE_ERROR')
                throw error;
              const failure=error instanceof DriverError?error:
                fail('PROTOCOL_ERROR','Incomplete MySQL cursor fetch response');
              this.destroy(failure);
              throw failure;
            }
            if(this.isResultEnd(packet)){
              try{
                const end=this.resultEnd(packet);
                assertSingleResult(end.status);
                const opened=!!(end.status&0x40);
                const done=!!(end.status&0x80);
                // Exactly one state must hold. Empty exhausted batches are
                // valid (including an extra fetch at an exact boundary),
                // but an empty still-open batch would falsely end iteration.
                if(opened===done||(!done&&rows.length===0))
                  throw fail('PROTOCOL_ERROR','Invalid MySQL cursor fetch terminal state');
                return {rows,done};
              }catch(error){
                const failure=error instanceof DriverError?error:
                  fail('PROTOCOL_ERROR','Malformed MySQL cursor fetch EOF');
                this.destroy(failure);
                throw failure;
              }
            }
            try{
              bytes+=packet.length;
              if(rows.length>=fetchSize||bytes>LIMIT)
                throw fail('RESOURCE_LIMIT','Cursor fetch batch exceeded safety limit');
              cells+=columns.length;
              if(cells>MAX_RESULT_CELLS)
                throw fail('RESOURCE_LIMIT','Cursor fetch batch exceeds materialized cell limit');
              // Charge structural storage before decoding, then the decoded
              // payload before constructing the named row object.
              budget.beforeRow(columns.length);
              const values=binaryValues(packet,columns);
              budget.decoded(values);
              rows.push({row:objectRow(values,keys),values});
            }catch(error){
              // A consumer may catch next() errors inside the callback.
              // Revoke now, not merely when the outer serial operation fails.
              // Unread fetch packets make CLOSE/reset unsafe.
              const failure=error instanceof DriverError?error:
                fail('PROTOCOL_ERROR','Malformed MySQL cursor result row');
              this.destroy(failure);
              throw failure;
            }
          }
        });
        this.cursors.add(cursor);
        const context={active:true,kind:'cursor' as const};
        try {
          const value=await this.scope.run(context,()=>work(cursor!));
          // Unawaited fetches cannot continue after the connection is reused.
          if(cursor.inFlight){
            this.destroy();
            throw fail('CONNECTION_CLOSED','Cursor callback returned with an unfinished fetch');
          }
          return value;
        }finally {
          // A detached task inherits context but must not retain the lock.
          context.active=false;
        }
      }catch(error){
        operationFailed=true;
        operationError=error;
        throw error;
      }finally{
        if(cursor){
          // An application callback may THROW while an unawaited next() is
          // still sending or reading COM_STMT_FETCH. The normal-return path
          // checks this above, but failure must enforce the same invariant:
          // never race COM_STMT_CLOSE with an active fetch or reuse its socket.
          const unfinished=cursor.inFlight;
          cursor.invalidate();
          this.cursors.delete(cursor);
          if(unfinished)this.destroy();
        }
        // COM_STMT_CLOSE has no server acknowledgement. If sending it fails
        // for any reason, even a typed DATABASE_ERROR, native cleanup has not
        // been confirmed. Never let the generic recoverable-SQL error rule
        // return that connection to a pool or another application command.
        if(!this.closed){
          try{await this.closeNative(id);}
          catch(error){
            // Failed COM_STMT_CLOSE revokes the session, but it must not
            // replace the original cursor/application diagnostic. The
            // original error also wins the active guard-interruption race.
            const cause=operationFailed?operationError:
              error instanceof DriverError?error:undefined;
            this.destroy(cause);
            if(!operationFailed)throw error;
          }
        }
      }
    },operation);
  }

  /** A Node.js Readable with bounded, demand-driven native COM_STMT_FETCH.
   * The scope owns the stream: after callback completion no borrowed row
   * iterator may continue issuing protocol commands on this connection. */
  async withRowStream<T>(
    sql:string,params:readonly BindValue[],
    work:(rows:RelationalRowStream)=>Promise<T>,
    options:RowStreamOptions={}
  ):Promise<T>{
    if(typeof work!=='function')
      throw fail('INVALID_INPUT','Row stream callback is required');
    if(!options||typeof options!=='object'||Array.isArray(options))
      throw fail('INVALID_INPUT','Invalid row stream options');
    const {highWaterMark=8,...cursorOptions}=options;
    if(!Number.isSafeInteger(highWaterMark)||highWaterMark<1||highWaterMark>32)
      throw fail('INVALID_INPUT','Row stream highWaterMark must be 1–32 rows');
    return this.withCursor(sql,params,async cursor=>{
      const rows=cursorRowStream(cursor,highWaterMark);
      // Node Readable emits asynchronous errors. Keep an internal listener
      // through final destruction to avoid unhandled errors from a detached
      // reader, but never silently report a successful callback after one.
      let sourceError:unknown;
      rows.on('error',error=>{sourceError??=error;});
      try{
        const result=await work(rows);
        if(sourceError!==undefined)throw sourceError;
        return result;
      }finally{
        rows.destroy();
      }
    },cursorOptions);
  }

  /** Prepare and release within the same serialized command scope. */
  async [mysqlDescribePrepared](
    sql:string,options:OperationOptions={}
  ):Promise<MysqlPreparedStatementDescription>{
    return this.serial(async()=>{
      this.validatePreparedSql(sql);
      await this.reservePreparedCapacity(1);
      const {id,description}=await this.prepareNative(sql,true);
      try{
        await this.closeNative(id);
      }catch(error){
        this.destroy(error instanceof DriverError?error:undefined);
        throw error;
      }
      return description;
    },options);
  }

  /** Create an explicitly owned reusable statement for this session alone. */
  async prepare(sql:string,options:OperationOptions={}):Promise<MysqlPreparedStatement>{
    if(this.closed)throw fail('CONNECTION_CLOSED','Session is closed');
    if(this.statements.size+this.preparing>=MAX_PREPARED_STATEMENTS)
      throw fail('RESOURCE_LIMIT','Too many open prepared statements');
    this.preparing++;
    try{
      return await this.serial(async()=>{
        // Explicit prepare can evict implicit entries under the shared
        // connection-wide handle ceiling. Validate SQL before doing so.
        this.validatePreparedSql(sql);
        await this.reservePreparedCapacity(0);
        const {id,parameterCount}=await this.prepareNative(sql);
        let statement!:MysqlPreparedStatement;
        statement=new MysqlPreparedStatement(
          parameterCount,
          async(params,opts)=>{
            const sets=await this.serial(()=>{
              statement.assertSessionOwned();
              return this.executeNativeResults(id,parameterCount,params);
            },opts);
            if(sets.length!==1)
              throw fail('UNSUPPORTED_FEATURE','Statement returned multiple results; use executeResults');
            return sets[0];
          },
          async()=>{
            let released=false;
            try{
              if(!this.closed)await this.serial(async()=>{
                // A preceding COM_RESET_CONNECTION already released this ID.
                // Sending a stale COM_STMT_CLOSE must not target the next
                // generation of prepared statements on the same socket.
                if(statement.sessionRevoked)return;
                try{
                  await this.closeNative(id);
                }catch(error){
                  // The native close has started but was not confirmed.
                  // Even an error typed DATABASE_ERROR, CANCELLED or TIMEOUT
                  // cannot be treated as recoverable cleanup. Unlike a
                  // RESOURCE_LIMIT before FIFO enqueue, the statement ID
                  // may have been released and the wire state is uncertain.
                  this.destroy(error instanceof DriverError?error:undefined);
                  throw error;
                }
              });
              released=true;
            }catch(error){
              // If the transport dies while COM_STMT_CLOSE is queued, the
              // server-owned statement is already gone with that session.
              // Explicit close is cleanup, not application SQL: treat that
              // specific race as an idempotent close, without concealing
              // unrelated protocol or cancellation failures.
              if(this.closed&&error instanceof DriverError&&
                 error.code==='CONNECTION_CLOSED')released=true;
              else throw error;
            }finally{
              // Queue saturation or expiry did not transmit the close.
              // Keep the native ID counted until a later close can succeed.
              if(released||this.closed)this.statements.delete(statement);
            }
          },
          ()=>this.assertNotInsideExclusiveCallback(),
          (params,opts)=>{
            const budget=getMysqlBatchBudget(opts);
            return this.serial(()=>{
              statement.assertSessionOwned();
              return this.executeNativeResults(id,parameterCount,params,budget);
            },opts);
          }
        );
        this.statements.add(statement);
        return statement;
      },options);
    }finally{this.preparing--;}
  }

  private async control(command:'START TRANSACTION'|'COMMIT'|'ROLLBACK',accessModeSql=''):Promise<QueryResult>{
    this.assertOpen();
    this.stream.reset();
    if(command==='COMMIT')this.commitAwaitingAck=true;
    if(command==='ROLLBACK')this.rollbackAwaitingAck=true;
    // The server's completion_type setting can silently transform COMMIT or
    // ROLLBACK into AND CHAIN (new transaction) or RELEASE (disconnect).
    // Explicit clauses override that ambient session setting, preserving
    // the driver's ownership of the transaction and physical connection.
    const sql=command==='START TRANSACTION'
      ?command+accessModeSql
      :command+' AND NO CHAIN NO RELEASE';
    await this.send(Buffer.concat([Buffer.from([3]),Buffer.from(sql,'ascii')]));
    // Only a complete Protocol 4.1 OK with the expected server-side
    // transaction state confirms a managed transaction boundary.
    const result=this.commandOk(await this.get());
    const active=!!((result.status??0)&SERVER_STATUS_IN_TRANS);
    const expectedActive=command==='START TRANSACTION';
    if(active!==expectedActive){
      const error=expectedActive
        ?fail('PROTOCOL_ERROR',
          'MySQL did not confirm the start of a managed transaction')
        :fail('TRANSACTION_OUTCOME_UNKNOWN',
          command+' acknowledgement did not confirm transaction completion');
      this.destroy(error);
      throw error;
    }
    if(command==='COMMIT')this.commitAwaitingAck=false;
    if(command==='ROLLBACK')this.rollbackAwaitingAck=false;
    return result;
  }

  async transaction<T>(work:(transaction:RelationalTransaction)=>Promise<T>,options:TransactionOptions={}):Promise<T>{
    if(typeof work!=='function')throw fail('INVALID_INPUT','Transaction callback is required');
    if(!options||typeof options!=='object'||Array.isArray(options))
      throw fail('INVALID_INPUT','Invalid MySQL transaction options');
    const {isolationLevel,accessMode}=options;
    const batchBudget=getMysqlBatchBudget(options);
    const isolationSql=isolationLevel===undefined?undefined:TRANSACTION_ISOLATION.get(isolationLevel);
    if(isolationLevel!==undefined&&isolationSql===undefined)
      throw fail('INVALID_INPUT','Invalid MySQL transaction isolation level');
    if(accessMode!==undefined&&accessMode!=='read-only'&&accessMode!=='read-write')
      throw fail('INVALID_INPUT','Invalid MySQL transaction access mode');
    const accessModeSql=accessMode==='read-only'?' READ ONLY':accessMode==='read-write'?' READ WRITE':'';
    const outcome=await this.serial(async():Promise<TransactionOutcome<T>>=>{
      if(isolationSql!==undefined){
        // An explicit server ERR means SET did not change session state.
        // Preserve the connection and any transaction owned by the caller.
        this.stream.reset();
        await this.send(Buffer.from('\x03SET TRANSACTION ISOLATION LEVEL '+isolationSql,'ascii'));
        const result=this.commandOk(await this.get());
        if(((result.status??0)&SERVER_STATUS_IN_TRANS)!==0)
          throw fail('PROTOCOL_ERROR','MySQL reported an active transaction after setting next-transaction isolation');
        try{
          await this.control('START TRANSACTION',accessModeSql);
        }catch(error){
          // A failed start may leave a next-transaction override on this socket.
          this.destroy(error instanceof DriverError?error:undefined);
          throw error;
        }
      }else{
        await this.control('START TRANSACTION',accessModeSql);
      }
      let finished=false;
      try {
        let transactionActive=true;
        const context={active:true,kind:'transaction' as const};
        const visitorContext={get active(){return context.active;},kind:'text stream' as const};
        const pending=new Set<Promise<unknown>>();
        // Commands issued concurrently through tx.query must execute in order
        // on the same MySQL socket. They cannot enter the parent serial queue,
        // which is exclusively held by the transaction callback.
        let transactionTail:Promise<void>=Promise.resolve();
        const schedule=<R>(run:()=>Promise<R>):Promise<R>=>{
          const currentScope=this.scope.getStore();
          if(transactionActive&&!this.closed&&currentScope===visitorContext)
            return Promise.reject(fail('INVALID_INPUT','Transaction commands are not allowed in a MySQL text stream visitor'));
          if(!transactionActive||this.closed||currentScope!==context)
            return Promise.reject(fail('CONNECTION_CLOSED','Transaction scope is not active'));
          // Transaction commands bypass the parent serial queue while holding
          // its exclusive lock. Bound this separate backlog by the same
          // per-session limit to prevent unbounded memory growth.
          if(pending.size>=MAX_PENDING_COMMANDS)
            return Promise.reject(fail('RESOURCE_LIMIT','Too many pending MySQL transaction commands'));
          const request=transactionTail.then(async()=>{
            if(!transactionActive||this.closed)
              throw fail('CONNECTION_CLOSED','Transaction scope has ended');
            let result:R;
            try{
              result=await run();
            }catch(error){
              // A detached command may finish only after its callback exited
              // and the owning socket was revoked. Its original server error
              // is no longer proof of a safely managed transaction outcome.
              if(!transactionActive)
                throw fail('TRANSACTION_OUTCOME_UNKNOWN',
                  'Transaction command settled after scope exit; SQL outcome may be unknown');
              throw error;
            }
            if(!transactionActive)
              throw fail('TRANSACTION_OUTCOME_UNKNOWN',
                'Transaction command completed after scope exit; SQL outcome may be unknown');
            return result;
          });
          transactionTail=request.then(()=>{},()=>{});
          pending.add(request);
          void request.then(()=>{pending.delete(request);},()=>{pending.delete(request);});
          return request;
        };
        // A server may implicitly commit on DDL, administrative SQL or an
        // explicit COMMIT executed by the application. A syntactically valid
        // reply is not proof that this managed transaction is still open.
        // Inspect the final server-reported status of every scoped result.
        const assertStillInTransaction=(status:number|undefined):void=>{
          if(typeof status!=='number'||(status&SERVER_STATUS_IN_TRANS)===0){
            const error=fail('TRANSACTION_OUTCOME_UNKNOWN',
              'MySQL ended the managed transaction before driver COMMIT; previous writes may already be durable');
            // The active operation is raced against its interruption guard.
            // Give both paths the same precise outcome instead of allowing a
            // generic CONNECTION_CLOSED to win when the socket is revoked.
            this.destroy(error);
            throw error;
          }
        };
        // ERR packets have no transaction-status flags. A failed DDL
        // statement can have committed earlier InnoDB work *before* returning
        // DATABASE_ERROR. Verify the actual server state on this same socket
        // before allowing the normal callback-error ROLLBACK path.
        const checkScopedSqlError=async<R>(run:()=>Promise<R>):Promise<R>=>{
          try{
            return await run();
          }catch(error){
            if(!(error instanceof DriverError&&error.code==='DATABASE_ERROR')||this.closed)
              throw error;
            try{
              this.stream.reset();
              await this.send(Buffer.from([0x0e])); // Native COM_PING
              assertStillInTransaction(this.commandOk(await this.get()).status);
            }catch(probeError){
              if(probeError instanceof DriverError&&
                 probeError.code==='TRANSACTION_OUTCOME_UNKNOWN')
                throw probeError;
              const uncertain=fail('TRANSACTION_OUTCOME_UNKNOWN',
                'MySQL transaction state could not be verified after SQL error; previous writes may already be durable');
              this.destroy(uncertain);
              throw uncertain;
            }
            // The native transaction remained open. The application may
            // handle the original SQL error or allow normal ROLLBACK.
            throw error;
          }
        };
        const executeScoped=async(
          sql:string,values:readonly BindValue[],textProtocol=false
        ):Promise<QueryResult[]>=>{
          const results=await checkScopedSqlError(()=>textProtocol
            ?this.executeTextResults(sql)
            :this.executeResults(sql,values,batchBudget));
          assertStillInTransaction(results.at(-1)?.status);
          return results;
        };
        const transaction:RelationalTransaction&MysqlTextStreamSession=Object.freeze({
          query:(sql:string,values:readonly BindValue[]=[])=>schedule(async()=>{
            const results=await executeScoped(sql,values);
            if(results.length!==1)
              throw fail('UNSUPPORTED_FEATURE',
                'Statement returned multiple results; use queryResults or executeResults');
            return results[0];
          }),
          queryResults:(sql:string,values:readonly BindValue[]=[])=>schedule(
            ()=>executeScoped(sql,values)),
          queryText:(sql:string)=>schedule(async()=>{
            const results=await executeScoped(sql,[],true);
            if(results.length!==1)
              throw fail('UNSUPPORTED_FEATURE',
                'Text SQL returned multiple results; use queryTextResults');
            return results[0];
          }),
          queryTextResults:(sql:string)=>schedule(()=>executeScoped(sql,[],true)),
          [mysqlTextStream]:(sql:string,visit:MysqlTextStreamVisitor,streamOptions?:OperationOptions)=>{
            if(streamOptions!==undefined)
              return Promise.reject(fail('INVALID_INPUT','Set text stream options on the enclosing MySQL transaction'));
            if(typeof visit!=='function')
              return Promise.reject(fail('INVALID_INPUT','MySQL text stream visitor must be a function'));
            return schedule(()=>checkScopedSqlError(()=>this.scope.run(visitorContext,
              ()=>this.visitTextResults(sql,visit,assertStillInTransaction)))).catch(throwTextStreamError);
          }
        });
        let value:T;
        try {
          value=await this.scope.run(context,()=>work(transaction));
          transactionActive=false;
          context.active=false;
          if(pending.size){
            const uncertain=fail('TRANSACTION_OUTCOME_UNKNOWN',
              'Transaction callback returned with unfinished operations; SQL outcome may be unknown');
            this.destroy(uncertain);
            throw uncertain;
          }
        }catch(error){
          transactionActive=false;
          context.active=false;
          if(pending.size){
            // Preserve the precise cause across the active-guard interruption
            // race; do not let a second catch replace it with CONNECTION_CLOSED.
            const uncertain=error instanceof DriverError&&
                error.code==='TRANSACTION_OUTCOME_UNKNOWN'?error:
              fail('TRANSACTION_OUTCOME_UNKNOWN',
                'Transaction callback failed with unfinished operations; SQL outcome may be unknown');
            this.destroy(uncertain);
            throw uncertain;
          }
          if(this.closed)throw error;
          try{
            await this.control('ROLLBACK');
          }catch{
            // Mark cleanup as attempted before propagating failure so finally
            // never issues a second rollback. The outer serial handler
            // discards the connection after surfacing the unknown outcome.
            finished=true;
            throw fail('TRANSACTION_OUTCOME_UNKNOWN',
              'ROLLBACK acknowledgement was not confirmed; transaction outcome is unknown');
          }
          finished=true;
          return {success:false,error};
        }
        try {
          await this.control('COMMIT');
          finished=true;
          return {success:true,value};
        }catch{
          // Once COMMIT was issued, even an active server-side disconnect
          // cannot establish whether the transaction became durable.
          this.destroy();
          throw fail('TRANSACTION_OUTCOME_UNKNOWN',
            'COMMIT acknowledgement was not confirmed; transaction outcome is unknown');
        }
      }finally{
        if(!finished&&!this.closed){
          try {await this.control('ROLLBACK');}catch{this.destroy();}
        }
      }
    },options).catch(throwTextStreamError);
    if(!outcome.success)throw outcome.error;
    return outcome.value;
  }

  /** A valid OK response does not make a pooled socket safe if the server
   * still reports an active transaction. Never hand it to another borrower. */
  private confirmPoolTransactionClosed(
    result:QueryResult,operation:'health check'|'reset'|'schema probe'
  ):void{
    if(typeof result.status!=='number'||(result.status&SERVER_STATUS_IN_TRANS)!==0){
      const error=fail('PROTOCOL_ERROR',
        'MySQL pool '+operation+' did not confirm an inactive transaction');
      this.destroy(error);
      throw error;
    }
  }

  private async readPoolSchema():Promise<Buffer|null>{
    const results=await this.executeTextResults('SELECT CAST(DATABASE() AS BINARY)');
    const result=results[0];
    const row=result?.rowValues?.[0];
    const schema=row?.[0];
    if(results.length!==1||result.rowValues?.length!==1||row?.length!==1||
      (schema!==null&&(!Buffer.isBuffer(schema)||schema.length===0||schema.length>192)))
      throw fail('PROTOCOL_ERROR','Invalid MySQL pool schema probe result');
    this.confirmPoolTransactionClosed(result,'schema probe');
    // Retain only the identifier, not the original packet backing memory.
    return schema===null?null:Buffer.from(schema);
  }

  /** Native COM_PING checks protocol synchronization on the exact borrowed socket.
   * No application statement is replayed if the probe fails. */
  async healthCheckForPool(timeoutMs:number,signal?:AbortSignal):Promise<void>{
    await this.serial(async()=>{
      this.stream.reset();
      await this.send(Buffer.from([0x0e])); // COM_PING
      this.confirmPoolTransactionClosed(this.commandOk(await this.get()),'health check');
      if(this.verifyPoolSchema&&this.poolSchema===undefined)
        this.poolSchema=await this.readPoolSchema();
    },{timeoutMs,signal});
  }

  /** Native MySQL COM_RESET_CONNECTION: discard transaction, variables and
   * server-side statements before an exclusive lease returns to the pool. */
  async resetForPool():Promise<void>{
    const reusable=await this.serial(async()=>{
      this.stream.reset();
      await this.send(Buffer.from([0x1f])); // COM_RESET_CONNECTION
      this.confirmPoolTransactionClosed(this.commandOk(await this.get()),'reset');
      for(const statement of this.statements)statement.invalidate();
      this.statements.clear();
      // COM_RESET_CONNECTION revoked every session-owned server statement
      // ID, including implicit cache entries. Never reuse them across leases.
      this.statementCache.clear();
      if(!this.verifyPoolSchema)return true;
      if(this.poolSchema===undefined)
        throw fail('PROTOCOL_ERROR','MySQL pool did not establish a baseline schema');
      const schema=await this.readPoolSchema();
      return this.poolSchema===null
        ?schema===null
        :schema!==null&&this.poolSchema.equals(schema);
    });
    // COM_RESET_CONNECTION retains a changed default schema. Retire the
    // connection without replaying work or reporting a reset failure for a
    // completed callback. A fresh login establishes the configured default.
    if(!reusable)await this.close();
  }

  async close():Promise<void>{
    if(this.closed)return;
    // Closing never waits for a blocked server request or application callback.
    // In-flight operations receive CONNECTION_CLOSED and the socket is discarded.
    this.activeGuard?.interrupt(fail('CONNECTION_CLOSED','Session closed during an operation'));
    this.destroy();
  }
}

/** Real MySQL 8.4 Classic protocol transport; no external database-client driver. */
/** AbortSignal is used internally by the pool to terminate an in-flight dial.
 * It does not cancel commands after authentication has completed. */
// Prefer replacement EOF when advertised, including the public connection
// and pool routes. Keep an internal explicit legacy profile for conformance
// tests; servers without the capability always use legacy EOF.
export async function connectMysql(
  input:MysqlTarget,signal?:AbortSignal,replaceEof=true,verifyPoolSchema=false
):Promise<MysqlSession>{
  const target=validate(input);
  if(signal?.aborted)throw fail('CANCELLED','MySQL connection attempt cancelled');
  const socket=net.createConnection({host:target.host,port:target.port});
  socket.setNoDelay(true);
  const stream=new PacketStream(socket);
  // Retain the TLS wrapper so failed handshakes cannot leak sockets.
  let active:Socket=socket;
  let negotiatingTls=false;
  let cancelled=false;
  let timedOut=false;
  const onAbort=():void=>{
    cancelled=true;
    // Abort the pending protocol read even if no bytes have arrived, then
    // destroy both transport layers (STARTTLS can detach the raw socket).
    stream.destroy();
    active.destroy();
    socket.destroy();
  };
  signal?.addEventListener('abort',onAbort,{once:true});
  if(signal?.aborted)onAbort();
  const timer=setTimeout(()=>{
    timedOut=true;
    // Cover TCP connect, the plaintext greeting, STARTTLS, and authentication.
    // Destroy the transport currently owning the handshake, not just the
    // original TCP socket. Reject outstanding packet reads immediately.
    stream.abort(fail('TIMEOUT','MySQL connection timeout'));
    active.destroy();
    socket.destroy();
  },target.timeoutMs);
  try{
    await new Promise<void>((resolve,reject)=>{
      const cleanup=():void=>{
        socket.off('connect',connected);
        socket.off('error',failed);
        socket.off('close',closed);
      };
      const connected=():void=>{cleanup();resolve();};
      const failed=(error:Error):void=>{cleanup();reject(error);};
      const closed=():void=>{
        cleanup();
        reject(fail('CONNECTION_FAILED','MySQL transport closed during connection'));
      };
      socket.once('connect',connected);
      socket.once('error',failed);
      socket.once('close',closed);
      if(cancelled)closed();
    });
    const hello=greeting(await stream.read());
    // Reject unsupported plugins before sending login credentials, including
    // when an account's password is empty and would yield an empty token.
    assertSupportedAuthPlugin(hello.plugin);
    const secure=target.security==='verified-tls';
    const selectedFlags=flags(hello.flags,secure,target.database,true,replaceEof);
    if(secure){
      // The server expects an unencrypted SSLRequest before TLS negotiation.
      await stream.send(sslRequest(selectedFlags));
      stream.detach();
      negotiatingTls=true;
      // RFC 6066 allows DNS names in SNI. IP identities still require certificate verification.
      const expectedIdentity=target.serverName??target.host;
      const secureSocket=tls.connect({
        socket,servername:net.isIP(expectedIdentity)?undefined:expectedIdentity,
        checkServerIdentity:(_host,certificate)=>tls.checkServerIdentity(expectedIdentity,certificate),
        ca:target.ca,minVersion:target.minTlsVersion??'TLSv1.2',rejectUnauthorized:true
      });
      active=secureSocket;
      await new Promise<void>((resolve,reject)=>{
        const cleanup=():void=>{
          secureSocket.off('secureConnect',onSecure);
          secureSocket.off('error',onError);
          secureSocket.off('close',onClose);
        };
        const onError=():void=>{
          cleanup();
          reject(fail('TLS_FAILED','Database TLS negotiation or identity verification failed'));
        };
        const onClose=():void=>{
          cleanup();
          reject(fail('TLS_FAILED','Database TLS socket closed during negotiation'));
        };
        const onSecure=():void=>{
          cleanup();
          if(secureSocket.authorized)resolve();
          else reject(fail('TLS_FAILED','Database identity verification failed'));
        };
        secureSocket.once('secureConnect',onSecure);
        secureSocket.once('error',onError);
        secureSocket.once('close',onClose);
        if(cancelled)onClose();
      });
      negotiatingTls=false;
      stream.attach(active);
    }
    await stream.send(login({
      f:selectedFlags,user:target.user,password:target.password,
      database:target.database,seed:hello.seed,plugin:hello.plugin
    }));
    let plugin=hello.plugin;
    let authStage:'challenge'|'final-ok'='challenge';
    let switched=false;
    for(let i=0;i<6;i++){
      const packet=serverPacket(await stream.read());
      if(packet[0]===0){
        authenticationOk(packet,!!(selectedFlags&F.SESSION_TRACK));
        if(cancelled)throw fail('CANCELLED','MySQL connection attempt cancelled');
        return new MysqlSession(stream,active,target,{...hello,plugin},selectedFlags,verifyPoolSchema);
      }
      if(packet[0]===254){
        if(switched||authStage!=='challenge')
          throw fail('PROTOCOL_ERROR','Unexpected MySQL authentication plugin switch');
        const switchRequest=authSwitchRequest(packet);
        switched=true;
        plugin=switchRequest.plugin;
        await stream.send(token(target.password,switchRequest.seed,plugin));
        continue;
      }
      if(packet[0]===1&&plugin==='caching_sha2_password'){
        if(authStage!=='challenge')
          throw fail('PROTOCOL_ERROR','Repeated MySQL authentication continuation');
        const status=cachingSha2AuthMore(packet);
        authStage='final-ok';
        if(status===3)continue;
        if(!secure)throw fail('AUTH_UNSUPPORTED','Full authentication requires verified TLS');
        await stream.send(cstr(target.password));
        continue;
      }
      throw fail('AUTH_UNSUPPORTED','Unsupported authentication exchange');
    }
    throw fail('AUTH_UNSUPPORTED','Authentication negotiation exceeded step limit');
  }catch(error){
    stream.destroy();
    active.destroy();
    socket.destroy();
    if(cancelled)throw fail('CANCELLED','MySQL connection attempt cancelled');
    if(timedOut)throw fail('TIMEOUT','MySQL connection timeout');
    if(error instanceof DriverError){
      if(error.code==='DATABASE_ERROR'){
        // Before authentication completes, the peer controls the text of
        // ERR packets. Never echo it: an untrusted server could embed the
        // supplied password or other credentials in its error message.
        // Preserve numeric MySQL diagnostics for clients instead.
        throw new DriverError('DATABASE_ERROR','MySQL server rejected the connection',{
          vendorCode:error.vendorCode??undefined,
          sqlState:error.sqlState??undefined
        });
      }
      throw error;
    }
    if(negotiatingTls)throw fail('TLS_FAILED','Database TLS negotiation or identity verification failed');
    // Transport exception text is not a trusted source of client-visible
    // connection diagnostics; avoid echoing host or credential material.
    throw fail('CONNECTION_FAILED','MySQL connection failed');
  }finally{
    clearTimeout(timer);
    signal?.removeEventListener('abort',onAbort);
  }
}

/** A pooled socket must prove its default schema before reuse. */
export function connectMysqlForPool(input:MysqlTarget,signal?:AbortSignal):Promise<MysqlSession>{
  return connectMysql(input,signal,true,true);
}
