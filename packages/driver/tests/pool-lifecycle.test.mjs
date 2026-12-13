import {test} from 'node:test';
import assert from 'node:assert/strict';
import {performance} from 'node:perf_hooks';
import {ConnectionPool} from '../dist/core/pooling.js';

function fake(id,{probeFails=false}={}){
  return {
    id,closed:false,probes:0,resets:0,
    info:{engine:'mysql',model:'relational',version:'test',capabilities:[]},
    async healthCheckForPool(){
      this.probes++;
      if(this.closed||probeFails)throw Error('stale connection');
    },
    async resetForPool(){this.resets++;if(this.closed)throw Error('closed');},
    async query(){if(this.closed)throw Error('closed');return {rows:[{id}],columns:[],affectedRows:0,insertId:0};},
    async prepare(){throw Error('unused');},
    async transaction(cb){return cb(this);},
    async close(){this.closed=true;}
  };
}
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

test('pool queue ceiling validates the public options range',async()=>{
  for(const maxPendingAcquisitions of [0,-1,1.5,1025,Infinity,NaN,null,'2']){
    assert.throws(()=>new ConnectionPool(async()=>assert.fail('invalid pool dial'),{
      maxConnections:1,maxPendingAcquisitions
    }),{code:'INVALID_INPUT'});
  }
  for(const maxPendingAcquisitions of [1,1024,undefined]){
    const pool=new ConnectionPool(async()=>assert.fail('unused pool dial'),{
      maxConnections:1,maxPendingAcquisitions
    });
    await pool.close();
  }
});

test('pool queue admission rejects overload and cancellation frees one FIFO place',async()=>{
  let dials=0;
  const pool=new ConnectionPool(async()=>fake(++dials),{maxConnections:1,maxPendingAcquisitions:2});
  const gate=Promise.withResolvers();
  const entered=Promise.withResolvers();
  const controller=new AbortController();
  controller.signal.addEventListener('abort',event=>event.stopImmediatePropagation());
  try{
    await assert.rejects(pool.withConnection(async()=>assert.fail('pre-aborted lease'),{
      signal:AbortSignal.abort()
    }),{code:'CANCELLED'});
    assert.equal(dials,0);
    const held=pool.withConnection(async()=>{entered.resolve();await gate.promise;});
    try{
      await entered.promise;
      const cancelled=pool.withConnection(async()=>assert.fail('aborted lease'),{signal:controller.signal});
      const order=[];
      const next=pool.withConnection(async lease=>{
        order.push('first');
        return (await lease.query('id')).rows[0].id;
      });
      await assert.rejects(pool.withConnection(async()=>assert.fail('overloaded lease')),{
        code:'RESOURCE_LIMIT'
      });
      assert.equal(pool.stats.pending,2);
      assert.equal(dials,1);
      controller.abort();
      await assert.rejects(cancelled,{code:'CANCELLED'});
      assert.equal(pool.stats.pending,1);
      const replacement=pool.withConnection(async lease=>{
        order.push('second');
        return (await lease.query('id')).rows[0].id;
      });
      assert.equal(pool.stats.pending,2);
      assert.equal(pool.stats.acquireTimeouts,0);
      gate.resolve();
      assert.deepEqual(await Promise.all([next,replacement]),[1,1]);
      assert.deepEqual(order,['first','second']);
    }finally{
      gate.resolve();
      await held;
    }
  }finally{await pool.close();}
});

test('cancelled pool dial holds physical capacity until its late socket is closed',async()=>{
  const dial=Promise.withResolvers();
  const started=Promise.withResolvers();
  const first=fake(1);
  let dials=0;
  const pool=new ConnectionPool(signal=>{
    if(++dials===1){started.resolve(signal);return dial.promise;}
    return Promise.resolve(fake(dials));
  },{maxConnections:1});
  const controller=new AbortController();
  try{
    const request=pool.withConnection(async()=>assert.fail('aborted dial lease'),{signal:controller.signal});
    const dialSignal=await started.promise;
    controller.abort();
    await assert.rejects(request,{code:'CANCELLED'});
    const next=pool.withConnection(async lease=>(await lease.query('id')).rows[0].id);
    assert.equal(dialSignal.aborted,true);
    assert.equal(pool.stats.size,1);
    assert.equal(pool.stats.pending,1);
    assert.equal(dials,1);
    dial.resolve(first);
    assert.equal(await next,2);
    assert.equal(first.closed,true);
  }finally{
    dial.resolve(first);
    await pool.close();
  }
});

test('cancelling a pool health probe retires the candidate without a retry',async()=>{
  const probing=Promise.withResolvers();
  const first=fake(1);
  first.healthCheckForPool=(_timeout,signal)=>new Promise((_resolve,reject)=>{
    signal.addEventListener('abort',()=>reject(Error('probe cancelled')),{once:true});
    probing.resolve();
  });
  let dials=0;
  const pool=new ConnectionPool(async()=>++dials===1?first:fake(dials),{maxConnections:1});
  const controller=new AbortController();
  try{
    const request=pool.withConnection(async()=>assert.fail('aborted probe lease'),{signal:controller.signal});
    await probing.promise;
    controller.abort();
    await assert.rejects(request,{code:'CANCELLED'});
    assert.equal(first.closed,true);
    assert.equal(dials,1);
    assert.equal(pool.stats.healthFailures,0);
    assert.equal(pool.stats.size,0);
  }finally{
    controller.abort();
    await pool.close();
  }
});

test('idle expiration retires a connection and reserves no slots',async()=>{
  let count=0;
  const sessions=[];
  const pool=new ConnectionPool(async()=>{
    const item=fake(++count);sessions.push(item);return item;
  },{maxConnections:1,idleTimeoutMs:110});
  try{
    const first=await pool.withConnection(async session=>(await session.query('id')).rows[0].id);
    assert.equal(first,1);
    assert.equal(pool.stats.idle,1);
    await sleep(240);
    assert.equal(pool.stats.expired,1);
    assert.equal(pool.stats.discarded,1);
    assert.equal(pool.stats.size,0);
    assert.equal(pool.stats.idle,0);
    assert.equal(sessions[0].closed,true);
    const second=await pool.withConnection(async session=>(await session.query('id')).rows[0].id);
    assert.equal(second,2);
    assert.equal(pool.stats.created,2);
  }finally{await pool.close();}
});

test('maximum connection lifetime retires an idle session before its idle timeout',async()=>{
  for(const maxConnectionLifetimeMs of [0,99,101.5,86400001,Infinity,null,'100']){
    assert.throws(()=>new ConnectionPool(async()=>fake(1),{maxConnections:1,maxConnectionLifetimeMs}),
      {code:'INVALID_INPUT'});
  }
  const native=fake(1);
  const pool=new ConnectionPool(async()=>native,{
    maxConnections:1,idleTimeoutMs:60000,maxConnectionLifetimeMs:100
  });
  try{
    await pool.withConnection(async()=>{});
    assert.equal(pool.stats.idle,1);
    await sleep(240);
    assert.equal(native.closed,true);
    assert.equal(pool.stats.expired,1);
    assert.equal(pool.stats.size,0);
  }finally{await pool.close();}
});

test('maximum connection lifetime preserves an active lease and counts its closing slot',async t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  const entered=Promise.withResolvers();
  const releaseWork=Promise.withResolvers();
  const closeStarted=Promise.withResolvers();
  const closeGate=Promise.withResolvers();
  const native=fake(1);
  native.close=async()=>{
    closeStarted.resolve();
    await closeGate.promise;
    native.closed=true;
  };
  let dials=0;
  const pool=new ConnectionPool(async()=>++dials===1?native:fake(dials),{
    maxConnections:1,maxConnectionLifetimeMs:100
  });
  const active=pool.withConnection(async lease=>{
    entered.resolve();
    await releaseWork.promise;
    assert.equal(lease.closed,false);
    return (await lease.query('id')).rows[0].id;
  });
  void active.catch(entered.reject);
  try{
    await entered.promise;
    now=100;
    const queued=pool.withConnection(async lease=>(await lease.query('id')).rows[0].id);
    releaseWork.resolve();
    await closeStarted.promise;
    assert.equal(pool.stats.pending,1);
    assert.equal(pool.stats.size,1);
    assert.equal(dials,1);
    assert.equal(native.resets,0);
    closeGate.resolve();
    assert.deepEqual(await Promise.all([active,queued]),[1,2]);
    assert.equal(pool.stats.expired,1);
  }finally{
    releaseWork.resolve();
    closeGate.resolve();
    try{await active;}finally{await pool.close();}
  }
});

test('a native session that reaches its maximum lifetime during a probe is never leased',async t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  const native=fake(1);
  native.healthCheckForPool=async()=>{now=100;};
  let dials=0;
  const pool=new ConnectionPool(async()=>++dials===1?native:fake(dials),{
    maxConnections:1,maxConnectionLifetimeMs:100
  });
  try{
    const id=await pool.withConnection(async lease=>(await lease.query('id')).rows[0].id);
    assert.equal(id,2);
    assert.equal(native.closed,true);
    assert.equal(pool.stats.created,2);
    assert.equal(pool.stats.expired,1);
    assert.equal(pool.stats.healthFailures,0);
  }finally{await pool.close();}
});

test('stale socket is probed, discarded and replaced once before application SQL',async()=>{
  const made=[];
  const pool=new ConnectionPool(async()=>{
    const item=fake(made.length+1);made.push(item);return item;
  },{maxConnections:1});
  try{
    await pool.withConnection(async session=>assert.equal((await session.query('id')).rows[0].id,1));
    const original=made[0];
    original.healthCheckForPool=async()=>{throw Error('server disconnected');};
    await pool.withConnection(async session=>assert.equal((await session.query('id')).rows[0].id,2));
    assert.equal(original.closed,true);
    assert.equal(pool.stats.healthFailures,1);
    assert.equal(pool.stats.created,2);
    assert.equal(pool.stats.discarded,1);
    assert.equal(pool.stats.size,1);
  }finally{await pool.close();}
});

test('checkout retries stale health only once and never enters callback with bad connection',async()=>{
  let count=0,entered=false;
  const pool=new ConnectionPool(async()=>fake(++count,{probeFails:true}),{maxConnections:1});
  try{
    await assert.rejects(pool.withConnection(async()=>{entered=true;}),e=>e.code==='CONNECTION_FAILED');
    assert.equal(entered,false);
    assert.equal(count,2);
    assert.equal(pool.stats.healthFailures,2);
    assert.equal(pool.stats.discarded,2);
    assert.equal(pool.stats.size,0);
  }finally{await pool.close();}
});

test('bounded FIFO pool reports waiting, timeout and active state',async()=>{
  const pool=new ConnectionPool(async()=>fake(1),{maxConnections:1,acquireTimeoutMs:120});
  let release;
  const gate=new Promise(resolve=>{release=resolve;});
  let entered;
  const start=new Promise(resolve=>{entered=resolve;});
  const held=pool.withConnection(async()=>{
    entered();
    await gate;
  });
  try{
    await start;
    assert.equal(pool.stats.active,1);
    await assert.rejects(pool.withConnection(async()=>0),e=>e.code==='TIMEOUT');
    assert.equal(pool.stats.acquireTimeouts,1);
    assert.equal(pool.stats.size,1);
    assert.equal(pool.stats.connecting,0);
    const snapshot=pool.stats;
    assert.ok(Object.isFrozen(snapshot));
  }finally{
    release();
    await held;
    await pool.close();
  }
  assert.equal(pool.stats.size,0);
});

test('acquisition deadline includes in-flight connection establishment',{timeout:3000},async()=>{
  let accept,attempts=0,entered=false;
  const dial=new Promise(resolve=>{accept=resolve;});
  const pool=new ConnectionPool(()=>{
    attempts++;
    return attempts===1?dial:Promise.resolve(fake(attempts));
  },{maxConnections:1,acquireTimeoutMs:120});
  try{
    const request=pool.withConnection(async()=>{entered=true;});
    await sleep(10);
    assert.equal(pool.stats.connecting,1);
    await assert.rejects(request,e=>e.code==='TIMEOUT');
    assert.equal(entered,false);
    assert.equal(pool.stats.acquireTimeouts,1);
    assert.equal(pool.stats.size,1,'unresolved physical dial still reserves capacity');
    assert.equal(pool.stats.connecting,1);
    assert.equal(pool.stats.pending,0);
    const late=fake(1);
    accept(late);
    await sleep(15);
    assert.equal(late.closed,true,'late session must never be leased');
    assert.equal(pool.stats.size,0);
    assert.equal(pool.stats.connecting,0);
    assert.equal(pool.stats.discarded,1);
    const id=await pool.withConnection(async session=>(await session.query('id')).rows[0].id);
    assert.equal(id,2);
    assert.equal(pool.stats.created,1);
  }finally{await pool.close();}
});

test('a late failed dial after deadline settles only once',{timeout:3000},async()=>{
  let rejectDial,attempts=0;
  const dial=new Promise((_,reject)=>{rejectDial=reject;});
  const pool=new ConnectionPool(()=>{
    attempts++;
    return attempts===1?dial:Promise.resolve(fake(attempts));
  },{maxConnections:1,acquireTimeoutMs:110});
  try{
    await assert.rejects(pool.withConnection(async()=> 'never'),e=>e.code==='TIMEOUT');
    assert.equal(pool.stats.size,1);
    rejectDial(Error('delayed connection failure'));
    await sleep(15);
    assert.equal(pool.stats.size,0);
    assert.equal(pool.stats.connecting,0);
    assert.equal(pool.stats.acquireTimeouts,1);
    assert.equal(await pool.withConnection(async s=>(await s.query('id')).rows[0].id),2);
  }finally{await pool.close();}
});

test('closing during an in-progress dial disposes late session without leaked slot',async()=>{
  let accept;
  const dial=new Promise(resolve=>{accept=resolve;});
  const pool=new ConnectionPool(()=>dial,{maxConnections:1});
  const request=pool.withConnection(async()=>{throw Error('must not run');});
  // Dispatch schedules connect in the next microtask.
  await sleep(10);
  assert.equal(pool.stats.connecting,1);
  await pool.close();
  assert.equal(pool.closed,true);
  await assert.rejects(request,e=>e.code==='CONNECTION_CLOSED');
  assert.equal(pool.stats.connecting,1,'in-flight dial remains accounted for');
  const late=fake(99);
  accept(late);
  await assert.rejects(request,e=>e.code==='CONNECTION_CLOSED');
  await sleep(10);
  assert.equal(late.closed,true);
  assert.equal(pool.stats.connecting,0);
  assert.equal(pool.stats.size,0);
  assert.equal(pool.stats.active,0);
});


test('nested callback acquire rejects before waiting; escaped child async scope is inactive',async()=>{
 let connections=0,late;
 const pool=new ConnectionPool(async()=>fake(++connections),{
  maxConnections:1,acquireTimeoutMs:150
 });
 try{
  const id=await pool.withConnection(async lease=>{
   await assert.rejects(pool.withConnection(async()=> 'never'),error=>
     error.code==='INVALID_INPUT');
   late=new Promise((resolve,reject)=>setTimeout(()=>{
     pool.withConnection(async next=>(await next.query('after')).rows[0].id)
       .then(resolve,reject);
   },20));
   return (await lease.query('before')).rows[0].id;
  });
  assert.equal(await late,id);
  assert.equal(pool.stats.created,1);
  assert.equal(pool.stats.acquireTimeouts,0);
 }finally{await pool.close();}
});

test('cooperative dial is aborted on acquire timeout and frees its slot',{timeout:3000},async()=>{
  let attempts=0,abortCount=0,entered=false;
  const pool=new ConnectionPool(signal=>{
    attempts++;
    if(attempts>1)return Promise.resolve(fake(attempts));
    return new Promise((_,reject)=>{
      const aborted=()=>{abortCount++;reject(Error('dial aborted'));};
      signal.addEventListener('abort',aborted,{once:true});
      if(signal.aborted)aborted();
    });
  },{maxConnections:1,acquireTimeoutMs:110});
  try{
    await assert.rejects(pool.withConnection(async()=>{entered=true;}),e=>e.code==='TIMEOUT');
    await sleep(10);
    assert.equal(entered,false);
    assert.equal(abortCount,1,'the in-progress connector must receive one abort');
    assert.equal(pool.stats.connecting,0);
    assert.equal(pool.stats.size,0);
    assert.equal(pool.stats.acquireTimeouts,1);
    assert.equal(await pool.withConnection(async s=>(await s.query('id')).rows[0].id),2);
    assert.equal(pool.stats.created,1);
  }finally{await pool.close();}
});

test('shutdown aborts an active cooperative dial and rejects checkout promptly',{timeout:3000},async()=>{
  let aborted=0,entered=false;
  const pool=new ConnectionPool(signal=>new Promise((_,reject)=>{
    const cancel=()=>{aborted++;reject(Error('dial aborted'));};
    signal.addEventListener('abort',cancel,{once:true});
    if(signal.aborted)cancel();
  }),{maxConnections:1,acquireTimeoutMs:2000});
  const request=pool.withConnection(async()=>{entered=true;});
  await sleep(10);
  assert.equal(pool.stats.connecting,1);
  await pool.close();
  await assert.rejects(request,e=>e.code==='CONNECTION_CLOSED');
  await sleep(10);
  assert.equal(entered,false);
  assert.equal(aborted,1);
  assert.equal(pool.stats.size,0);
  assert.equal(pool.stats.connecting,0);
  assert.equal(pool.closed,true);
});

test('concurrent shutdown callers join one native close and await its completion',{timeout:3000},async()=>{
  const session=fake(1);
  let closeCalls=0,notifyClose,finishClose;
  const closeStarted=new Promise(resolve=>{notifyClose=resolve;});
  const closeGate=new Promise(resolve=>{finishClose=resolve;});
  session.close=async()=>{
    closeCalls++;
    notifyClose();
    await closeGate;
    session.closed=true;
  };
  const pool=new ConnectionPool(async()=>session,{maxConnections:1});
  try{
    await pool.withConnection(async lease=>lease.query('SELECT 1'));
    const first=pool.close();
    await closeStarted;
    const second=pool.close();
    assert.strictEqual(first,second,'every shutdown caller must receive one shared promise');
    let settled=false;
    void second.then(()=>{settled=true;});
    await sleep(10);
    assert.equal(settled,false,'shutdown promise cannot resolve before transport closes');
    assert.equal(closeCalls,1);
    finishClose();
    await Promise.all([first,second]);
    assert.equal(session.closed,true);
    assert.equal(closeCalls,1);
    assert.equal(pool.stats.size,0);
    assert.equal(pool.closed,true);
  }finally{
    finishClose?.();
    await pool.close();
  }
});

test('pool shutdown during session reset preserves completed callback result',{timeout:3000},async()=>{
  const session=fake(1);
  let resetStarted,rejectReset;
  const enteredReset=new Promise(resolve=>{resetStarted=resolve;});
  let closes=0;
  session.resetForPool=()=>{
    resetStarted();
    return new Promise((_,reject)=>{rejectReset=reject;});
  };
  session.close=async()=>{
    closes++;
    session.closed=true;
    rejectReset?.(Error('reset interrupted by shutdown'));
  };
  const pool=new ConnectionPool(async()=>session,{maxConnections:1});
  try{
    const work=pool.withConnection(async lease=>{
      await lease.query('SELECT 1');
      return 'application-success';
    });
    await enteredReset;
    const closing=pool.close();
    assert.equal(await work,'application-success');
    await closing;
    assert.equal(closes,1,'pool shutdown owns disposal and must not double-close');
    assert.equal(pool.stats.size,0);
    assert.equal(pool.closed,true);
  }finally{
    rejectReset?.(Error('test cleanup'));
    await pool.close();
  }
});

test('reset failure outside shutdown still discards an unhealthy session',{timeout:3000},async()=>{
  const session=fake(1);
  session.resetForPool=async()=>{throw Error('reset failed');};
  const pool=new ConnectionPool(async()=>session,{maxConnections:1});
  try{
    await assert.rejects(pool.withConnection(async lease=>{
      await lease.query('SELECT 1');
      return 'callback-finished';
    }),error=>error.code==='CONNECTION_FAILED');
    assert.equal(session.closed,true);
    assert.equal(pool.stats.size,0);
    assert.equal(pool.stats.discarded,1);
  }finally{await pool.close();}
});

test('FIFO borrowers retain arrival order across sustained single-slot contention',{timeout:5000},async()=>{
  const pool=new ConnectionPool(async()=>fake(1),{
    maxConnections:1,acquireTimeoutMs:4000
  });
  let release,started;
  const gate=new Promise(resolve=>{release=resolve;});
  const entered=new Promise(resolve=>{started=resolve;});
  const held=pool.withConnection(async()=>{
    started();
    await gate;
  });
  try{
    await entered;
    const order=[];
    const jobs=Array.from({length:128},(_,i)=>pool.withConnection(async lease=>{
      order.push(i);
      await lease.query('SELECT ordinal');
      return i;
    }));
    assert.equal(pool.stats.pending,128);
    release();
    await held;
    assert.deepEqual(await Promise.all(jobs),Array.from({length:128},(_,i)=>i));
    assert.deepEqual(order,Array.from({length:128},(_,i)=>i));
    assert.equal(pool.stats.pending,0);
    assert.equal(pool.stats.created,1);
    assert.equal(pool.stats.size,1);
  }finally{
    release?.();
    await pool.close();
  }
});

test('discarded native transport retains capacity until its close completes',{timeout:5000},async()=>{
  let open=0,peak=0,created=0,finishClose,startedClose;
  const closeGate=new Promise(resolve=>{finishClose=resolve;});
  const closing=new Promise(resolve=>{startedClose=resolve;});
  const pool=new ConnectionPool(async()=>{
    created++;
    open++;
    peak=Math.max(peak,open);
    const session=fake(created);
    session.close=async()=>{
      if(session.id===1){
        startedClose();
        await closeGate;
      }
      session.closed=true;
      open--;
    };
    return session;
  },{maxConnections:1,acquireTimeoutMs:1000});
  const original=pool.withConnection(async lease=>{
    await lease.query('SELECT first');
    throw Error('intentional callback error');
  });
  void original.catch(()=>{});
  try{
    await closing;
    const next=pool.withConnection(async lease=>
      (await lease.query('SELECT next')).rows[0].id);
    await sleep(20);
    assert.equal(created,1,'replacement cannot start during native close');
    assert.equal(open,1);
    assert.equal(pool.stats.size,1);
    assert.equal(pool.stats.pending,1);
    assert.equal(pool.stats.active,0);
    finishClose();
    await assert.rejects(original,/intentional callback error/);
    assert.equal(await next,2);
    assert.equal(peak,1,'at most one physical transport may exist');
    assert.equal(pool.stats.discarded,1);
    assert.equal(pool.stats.created,2);
  }finally{
    finishClose?.();
    await pool.close();
  }
  assert.equal(open,0);
  assert.equal(pool.stats.size,0);
});

test('shutdown waits for a discarded native session still closing',{timeout:4000},async()=>{
  let startedClose,finishClose;
  const closing=new Promise(resolve=>{startedClose=resolve;});
  const closeGate=new Promise(resolve=>{finishClose=resolve;});
  const session=fake(1);
  session.close=async()=>{
    startedClose();
    await closeGate;
    session.closed=true;
  };
  const pool=new ConnectionPool(async()=>session,{maxConnections:1});
  const original=pool.withConnection(async()=>{
    throw Error('expected callback rejection');
  });
  void original.catch(()=>{});
  try{
    await closing;
    const shutdown=pool.close();
    let finished=false;
    void shutdown.then(()=>{finished=true;});
    await sleep(15);
    assert.equal(finished,false,'shutdown must join active disposal');
    assert.equal(pool.stats.size,1);
    finishClose();
    await assert.rejects(original,/expected callback rejection/);
    await shutdown;
    assert.equal(session.closed,true);
    assert.equal(pool.stats.size,0);
    assert.equal(pool.stats.discarded,1);
  }finally{
    finishClose?.();
    await pool.close();
  }
});


test('shutdown waits for every native close even after another close rejects',{timeout:4000},async()=>{
  let created=0,releaseWork,workEntered=0,readyWork;
  const bothEntered=new Promise(resolve=>{readyWork=resolve;});
  const workGate=new Promise(resolve=>{releaseWork=resolve;});
  const sessions=[];
  const pool=new ConnectionPool(async()=>{
    const session=fake(++created);
    sessions.push(session);
    return session;
  },{maxConnections:2,acquireTimeoutMs:1500});
  const users=Array.from({length:2},()=>pool.withConnection(async lease=>{
    await lease.query('SELECT 1');
    if(++workEntered===2)readyWork();
    await workGate;
  }));
  try{
    await bothEntered;
    releaseWork();
    await Promise.all(users);
    assert.equal(pool.stats.idle,2);
    assert.equal(pool.stats.size,2);
    let releaseSlow,slowStarted;
    const slowGate=new Promise(resolve=>{releaseSlow=resolve;});
    const enteredClose=new Promise(resolve=>{slowStarted=resolve;});
    const original=new Error('native close failed');
    let firstCloses=0,secondCloses=0;
    sessions[0].close=async()=>{
      firstCloses++;
      sessions[0].closed=true;
      throw original;
    };
    sessions[1].close=async()=>{
      secondCloses++;
      slowStarted();
      await slowGate;
      sessions[1].closed=true;
    };
    const closing=pool.close();
    await enteredClose;
    const repeated=pool.close();
    assert.strictEqual(closing,repeated);
    let settled=false;
    void closing.then(()=>{settled=true;},()=>{settled=true;});
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(settled,false,'one close failure cannot end the shutdown barrier early');
    assert.equal(pool.stats.size,1,'slow physical transport still occupies capacity');
    assert.equal(pool.stats.idle,0);
    await assert.rejects(pool.withConnection(async()=>{}),
      error=>error.code==='CONNECTION_CLOSED');
    releaseSlow();
    await assert.rejects(closing,error=>error===original);
    await assert.rejects(repeated,error=>error===original);
    assert.equal(pool.stats.size,0);
    assert.equal(pool.stats.active,0);
    assert.equal(firstCloses,1);
    assert.equal(secondCloses,1);
    assert.equal(sessions[1].closed,true);
  }finally{
    releaseWork?.();
    await Promise.allSettled(users);
    await pool.close().catch(()=>{});
  }
});

test('shutdown also awaits a previously discarded socket after an owned close fails',{timeout:4000},async()=>{
  let created=0,discardStarted,releaseDiscard;
  const discardEntered=new Promise(resolve=>{discardStarted=resolve;});
  const discardGate=new Promise(resolve=>{releaseDiscard=resolve;});
  const original=new Error('owned native close failed');
  const pool=new ConnectionPool(async()=>{
    const session=fake(++created);
    if(session.id===1){
      session.close=async()=>{
        discardStarted();
        await discardGate;
        session.closed=true;
      };
    }else{
      session.close=async()=>{
        session.closed=true;
        throw original;
      };
    }
    return session;
  },{maxConnections:2,acquireTimeoutMs:1000});
  // Hold both slots concurrently so shutdown sees one already-discarding
  // transport and one idle, independently owned native socket.
  let firstRelease,secondReady;
  const firstGate=new Promise(resolve=>{firstRelease=resolve;});
  const first=pool.withConnection(async lease=>{
    secondReady?.();
    await firstGate;
    throw new Error('discard this session');
  });
  void first.catch(()=>{});
  try{
    while(pool.stats.active===0)
      await new Promise(resolve=>setImmediate(resolve));
    const second=await pool.withConnection(async lease=>lease.query('SELECT 2'));
    assert.ok(second.rows.length===1);
    firstRelease();
    await discardEntered;
    const closing=pool.close();
    let finished=false;
    void closing.then(()=>{finished=true;},()=>{finished=true;});
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(finished,false,'an earlier disposal must still join shutdown');
    releaseDiscard();
    await assert.rejects(first,/discard this session/);
    await assert.rejects(closing,error=>error===original);
    assert.equal(pool.stats.size,0);
    assert.equal(pool.stats.discarded,2);
  }finally{
    firstRelease?.();
    releaseDiscard?.();
    await first.catch(()=>{});
    await pool.close().catch(()=>{});
  }
});

test('premature pool callback completion rejects instead of reporting phantom success',
  {timeout:4000},async()=>{
  let created=0,started,released,unblock;
  const operationStarted=new Promise(resolve=>{started=resolve;});
  const operationGate=new Promise(resolve=>{unblock=resolve;});
  const sessions=[];
  const pool=new ConnectionPool(async()=>{
    const session=fake(++created);
    sessions.push(session);
    if(session.id===1){
      session.query=async()=>{
        started();
        await operationGate;
        if(session.closed)throw Error('write connection closed before completion');
        return {rows:[],columns:[],affectedRows:1,insertId:0};
      };
    }
    return session;
  },{maxConnections:1,acquireTimeoutMs:1000});
  let detached;
  try{
    await assert.rejects(pool.withConnection(async lease=>{
      detached=lease.query('INSERT INTO business_table VALUES (1)');
      void detached.catch(()=>{});
      await operationStarted;
      return 'false success';
    }),error=>error.code==='CONNECTION_CLOSED'&&/unfinished database operations/.test(error.message));
    assert.equal(sessions[0].closed,true);
    assert.equal(pool.stats.discarded,1);
    assert.equal(pool.stats.size,0);
    assert.equal(pool.stats.idle,0);
    unblock();
    await assert.rejects(detached,/write connection closed/);
    const id=await pool.withConnection(async lease=>
      (await lease.query('SELECT id')).rows[0].id);
    assert.equal(id,2,'the unfinished operation is never replayed on a replacement socket');
    assert.equal(created,2);
    assert.equal(pool.stats.healthFailures,0);
  }finally{
    unblock?.();
    await detached?.catch(()=>{});
    await pool.close();
  }
});

test('completed awaited work remains successful and a leased connection stays reusable',async()=>{
  let created=0;
  const pool=new ConnectionPool(async()=>fake(++created),{maxConnections:1});
  try{
    const first=await pool.withConnection(async lease=>
      (await lease.query('SELECT id')).rows[0].id);
    const second=await pool.withConnection(async lease=>
      (await lease.query('SELECT id')).rows[0].id);
    assert.equal(first,1);
    assert.equal(second,first);
    assert.equal(created,1);
    assert.equal(pool.stats.discarded,0);
    assert.equal(pool.stats.idle,1);
  }finally{await pool.close();}
});
 
test('shutdown immediately marks an active lease closed and cannot return callback success',
  {timeout:4000},async()=>{
  const session=fake(1);
  let entered,releaseWork,closeStarted,releaseClose;
  const callbackStarted=new Promise(resolve=>{entered=resolve;});
  const workGate=new Promise(resolve=>{releaseWork=resolve;});
  const nativeClosing=new Promise(resolve=>{closeStarted=resolve;});
  const closeGate=new Promise(resolve=>{releaseClose=resolve;});
  let closes=0,lease;
  session.close=async()=>{
    closes++;
    closeStarted();
    await closeGate;
    session.closed=true;
  };
  const pool=new ConnectionPool(async()=>session,{maxConnections:1});
  const active=pool.withConnection(async borrowed=>{
    lease=borrowed;
    assert.equal((await borrowed.query('SELECT 1')).rows[0].id,1);
    entered();
    await workGate;
    return 'must-not-succeed-after-shutdown';
  });
  void active.catch(()=>{});
  try{
    await callbackStarted;
    assert.equal(lease.closed,false);
    const shuttingDown=pool.close();
    await nativeClosing;
    assert.equal(session.closed,false,'native close is deliberately blocked');
    assert.equal(lease.closed,true,'lease reflects synchronous shutdown, not late native close');
    await assert.rejects(lease.query('SELECT 1'),e=>e.code==='CONNECTION_CLOSED');
    releaseWork();
    await assert.rejects(active,e=>e.code==='CONNECTION_CLOSED'&&
      /Pool closed before callback completion/.test(e.message));
    assert.equal(pool.stats.size,1,'slot remains reserved until native close settles');
    releaseClose();
    await shuttingDown;
    assert.equal(closes,1,'shutdown owns exactly one native disposal');
    assert.equal(pool.stats.size,0);
    assert.equal(pool.stats.active,0);
    assert.equal(pool.stats.pending,0);
  }finally{
    releaseWork?.();
    releaseClose?.();
    await active.catch(()=>{});
    await pool.close();
  }
});

test('callback can report handled native loss without reusing the session',async()=>{
  const session=fake(2);
  let entered,release;
  const ready=new Promise(resolve=>{entered=resolve;});
  const gate=new Promise(resolve=>{release=resolve;});
  const pool=new ConnectionPool(async()=>session,{maxConnections:1});
  const active=pool.withConnection(async lease=>{
    assert.equal((await lease.query('SELECT 1')).rows[0].id,2);
    entered();
    await gate;
    return {nativeClosed:lease.closed,action:'reconcile separately'};
  });
  void active.catch(()=>{});
  try{
    await ready;
    session.closed=true; // native fatal event while callback waits on JavaScript
    release();
    assert.deepEqual(await active,{nativeClosed:true,action:'reconcile separately'});
    assert.equal(pool.stats.size,0);
    assert.equal(pool.stats.discarded,1);
  }finally{
    release?.();
    await active.catch(()=>{});
    await pool.close();
  }
});

test('original callback failure survives a simultaneous pool shutdown',async()=>{
  const session=fake(3);
  const original=new Error('specific application failure');
  let entered,release;
  const ready=new Promise(resolve=>{entered=resolve;});
  const gate=new Promise(resolve=>{release=resolve;});
  const pool=new ConnectionPool(async()=>session,{maxConnections:1});
  const active=pool.withConnection(async()=>{
    entered();
    await gate;
    throw original;
  });
  void active.catch(()=>{});
  try{
    await ready;
    await pool.close();
    release();
    await assert.rejects(active,error=>error===original);
    assert.equal(pool.stats.size,0);
  }finally{
    release?.();
    await active.catch(()=>{});
    await pool.close();
  }
});
