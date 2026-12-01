/**
 * Four native workloads exercised in bounded concurrent, timed phases.
 * All SQL is read-only. Explicit transaction rollbacks are deliberate and
 * checked; there is never automatic replay of user/application SQL.
 */
import {performance} from 'node:perf_hooks';
import assert from 'node:assert/strict';
import {integerOption} from './metrics.mjs';
import {BoundedLatencySamples,BoundedMemoryTimeline,BoundedProgressTimeline,
  validateMemoryTimeline,validateProgressTimeline,longSoakDurationsMs,qualificationTimelineCapacity}
  from './soak-observations.mjs';

export const mixedPhases=Object.freeze(['query','prepared','cursor','transaction']);
const failure=(code,message)=>Object.assign(new Error(message),{code});
const fail=(message,code='MIXED_INVALID_INPUT')=>{throw failure(code,message);};
const requireValue=(result,value)=>{
  if(result?.rows?.length!==1||BigInt(result.rows[0].value)!==BigInt(value))
    fail('Mixed workload returned incorrect result','MIXED_RESULT_MISMATCH');
};
const memorySnapshot=usage=>Object.freeze({
  heapUsedBytes:usage.heapUsed,rssBytes:usage.rss,
  externalBytes:usage.external,arrayBuffersBytes:usage.arrayBuffers
});
export function parseMixedOptions(args){
  const names=new Set(['durationMs','concurrency','maxOperations']);
  const values={};
  for(const arg of args){
    const match=/^--([A-Za-z]+)=([0-9]+)$/.exec(arg);
    if(!match||!names.has(match[1])||Object.hasOwn(values,match[1]))
      fail('Unknown or repeated mixed qualification option');
    values[match[1]]=match[2];
  }
  const durationMs=integerOption(values.durationMs??8000,
    {name:'durationMs',min:400,max:longSoakDurationsMs.at(-1)});
  const extended=longSoakDurationsMs.includes(durationMs);
  if(durationMs>7_200_000&&!extended)fail('Unsupported extended mixed qualification duration');
  return Object.freeze({
    durationMs,
    concurrency:integerOption(values.concurrency??4,
      {name:'concurrency',min:1,max:16}),
    maxOperations:integerOption(values.maxOperations??1_000_000,
      {name:'maxOperations',min:100,max:extended?5_000_000_000:100_000_000})
  });
}
async function oneOperation(lease,kind,index,rollback){
  if(kind==='query'){
    requireValue(await lease.query('SELECT ? AS value',[index]),index);
  }else if(kind==='prepared'){
    const stmt=await lease.prepare('SELECT ? AS value');
    try{requireValue(await stmt.execute([index]),index);}
    finally{await stmt.close();}
  }else if(kind==='cursor'){
    await lease.withCursor(
      'SELECT ? AS value UNION ALL SELECT ?',[index,index+1],
      async cursor=>{
        let count=0;
        for await(const {row} of cursor){
          if(BigInt(row.value)!==BigInt(index+count))fail('Cursor order mismatch','MIXED_CURSOR_ORDER');
          count++;
        }
        if(count!==2||!cursor.closed)fail('Cursor not fully consumed','MIXED_CURSOR_INCOMPLETE');
      },{fetchSize:1}
    );
  }else if(kind==='transaction'){
    const deliberate=new Error('Expected qualification rollback');
    try{
      await lease.transaction(async tx=>{
        requireValue(await tx.query('SELECT ? AS value',[index]),index);
        if(rollback)throw deliberate;
      });
      if(rollback)fail('Expected transaction rollback was not executed','MIXED_ROLLBACK_MISSING');
    }catch(error){
      if(!rollback||error!==deliberate)throw error;
      requireValue(await lease.query('SELECT ? AS value',[index]),index);
    }
  }else fail('Unsupported mixed workload phase','MIXED_INVALID_PHASE');
}
/**
 * Capture every operation count but only bounded latency and memory samples.
 * Phase boundaries provide evidence of each API workload's process context.
 */
export async function runMixedWorkloads({
  createPool,target,options,expectedServerVersion=null,
  now=()=>performance.now(),memoryUsage=()=>process.memoryUsage(),
  onFailure=()=>{}
}){
  assert.ok(typeof createPool==='function'&&typeof now==='function');
  const pool=createPool(target,{
    maxConnections:options.concurrency,acquireTimeoutMs:12000,
    idleTimeoutMs:60000,healthCheckTimeoutMs:2000
  });
  let sampler=null;
  const phases=[];
  let issued=0,completed=0,rollbacks=0,serverVersion=null;
  let beforeClose;
  let stage='setup',phaseIssued=0,phaseCompleted=0;
  const began=now();
  let failedRun=false;
  try{
    await pool.withConnection(async lease=>{
      serverVersion=lease.info.version;
      if(expectedServerVersion&&serverVersion!==expectedServerVersion&&
        !serverVersion.startsWith(expectedServerVersion+'-'))
        fail('Unexpected MySQL server version','MIXED_VERSION_MISMATCH');
      requireValue(await lease.query('SELECT ? AS value',[0]),0);
    });
    const start=now();
    const capacity=qualificationTimelineCapacity(options.durationMs);
    sampler=new BoundedMemoryTimeline({capacity});
    const progress=longSoakDurationsMs.includes(options.durationMs)
      ?new BoundedProgressTimeline({capacity}):null;
    const record=elapsed=>{
      sampler.record(elapsed,memoryUsage());
      progress?.record(elapsed,completed);
    };
    record(0);
    const timer=setInterval(()=>record(now()-start),30000);
    timer.unref();
    try{
      for(let phaseIndex=0;phaseIndex<mixedPhases.length;phaseIndex++){
        const kind=mixedPhases[phaseIndex];
        stage=kind;
        phaseIssued=0;
        phaseCompleted=0;
        const deadline=start+(options.durationMs*(phaseIndex+1))/mixedPhases.length;
        const stats=new BoundedLatencySamples(1024);
        let phaseRollbacks=0,failed=null;
        const phaseStarted=now(),phaseMemoryBefore=memorySnapshot(memoryUsage());
        const workers=Array.from({length:options.concurrency},()=> (async()=>{
          while(!failed&&now()<deadline){
            if(issued>=options.maxOperations){
              failed=failure('MIXED_OPERATION_CAP','Mixed qualification hit operation cap early');
              break;
            }
            const index=issued++;
            const rollback=kind==='transaction'&&phaseIssued%17===0;
            phaseIssued++;
            const launched=now();
            try{
              await pool.withConnection(lease=>oneOperation(lease,kind,index,rollback));
              if(rollback){phaseRollbacks++;rollbacks++;}
              stats.record(now()-launched);
              completed++;
              phaseCompleted++;
            }catch(error){if(!failed)failed=error;}
          }
        })());
        await Promise.all(workers);
        if(failed)throw failed;
        const elapsed=now()-phaseStarted;
        if(stats.count<options.concurrency||now()<deadline)
          fail('Mixed qualification exited before phase completed','MIXED_PHASE_INCOMPLETE');
        const memoryAfter=memorySnapshot(memoryUsage());
        phases.push(Object.freeze({
          kind,...stats.summarize(elapsed),expectedRollbacks:phaseRollbacks,
          memoryBefore:phaseMemoryBefore,memoryAfter
        }));
        record(now()-start);
      }
    }finally{clearInterval(timer);}
    stage='duration';
    const durationObservedMs=now()-start;
    if(durationObservedMs<options.durationMs)
      fail('Mixed qualification missed requested elapsed duration','MIXED_DURATION_INCOMPLETE');
    stage='pool-before-close';
    beforeClose=pool.stats;
    if(beforeClose.size>options.concurrency||beforeClose.pending!==0)
      fail('Mixed qualification retained pending pool checkouts','MIXED_PENDING_CHECKOUTS');
    stage='memory-validation';
    const memoryTimeline=sampler.summary();
    const memoryTrend=validateMemoryTimeline(memoryTimeline,
      {minDurationMs:options.durationMs});
    const progressTimeline=progress?.summary();
    if(progressTimeline){
      stage='progress-validation';
      validateProgressTimeline(progressTimeline,{minDurationMs:options.durationMs,
        expectedCompleted:completed,memoryTimeline});
    }
    stage='pool-close';
    await pool.close();
    const afterClose=pool.stats;
    if(afterClose.size!==0||afterClose.pending!==0||
      afterClose.active!==0||afterClose.connecting!==0)
      fail('Mixed qualification left physical pool resources','MIXED_POOL_LEAK');
    return Object.freeze({
      serverVersion,requestedDurationMs:options.durationMs,
      observedDurationMs:durationObservedMs,completedOperations:completed,
      expectedRollbacks:rollbacks,phases,
      resources:{poolBeforeClose:beforeClose,poolAfterClose:afterClose,
        memoryTimeline,memoryTrend,...(progressTimeline?{progressTimeline}:{})}
    });
  }catch(error){
    failedRun=true;
    // Only controlled phase names and numeric counters: no SQL, result
    // values, messages or stacks. Failed work is never counted as verified.
    const diagnostic=Object.freeze({
      stage,serverVersion,elapsedMs:Math.max(0,now()-began),
      issuedOperations:issued,completedOperations:completed,
      phaseIssued,phaseCompleted,expectedRollbacks:rollbacks,
      completedPhases:Object.freeze(phases.map(p=>Object.freeze({kind:p.kind,count:p.count})))
    });
    // A diagnostic sink cannot hide the original qualification failure.
    try{onFailure(diagnostic);}catch{}
    throw error;
  }finally{
    try{await pool.close();}
    catch(error){if(!failedRun)throw error;}
  }
}
