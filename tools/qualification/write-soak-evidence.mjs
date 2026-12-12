/** Same-run independent validation of disposable InnoDB write-endurance evidence. */
import assert from 'node:assert/strict';
import {closeSync,constants,fstatSync,openSync,readSync} from 'node:fs';
import {validateMemoryTimeline,validateProgressTimeline,longSoakDurationsMs,qualificationTimelineCapacity}
  from './soak-observations.mjs';
import {parseWriteSoakOptions,streamedWriteCursor,writeSoakRollbackEvery} from './write-soak.mjs';

const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const whole=x=>Number.isSafeInteger(x)&&x>=0;
export function requestedWriteSoakDuration(event,hours,transport='isolated-local'){
  if(event==='push'||event==='pull_request')return 10000;
  if(event==='schedule')return 1800000;
  if(event==='workflow_dispatch'&&(hours==='1'||hours==='2'||
    (transport==='verified-tls'&&(hours==='24'||hours==='72'))))
    return Number(hours)*3600000;
  throw Error('Invalid endurance event or manual duration');
}
export function selectWriteSoakReport(files,runId,transport='isolated-local'){
  assert.ok(transport==='isolated-local'||transport==='verified-tls');
  assert.match(runId??'',/^\d{1,15}$/);
  assert.ok(Array.isArray(files));
  const matches=files.filter(x=>typeof x==='string'&&x.endsWith('.json'));
  const prefix=transport==='verified-tls'?'mysql-write-soak-tls-':'mysql-write-soak-';
  assert.deepEqual(matches,[prefix+runId+'.json'],
    'Exactly one same-run native report is required');
  return matches[0];
}
function assertTlsWriteChecks(env){
  assert.equal(env.clientPrincipal,'nublox_write_test','Require restricted TLS write identity');
  assert.deepEqual(env.tlsChecks,{
    trustedIdentity:true,unrelatedCaRejected:true,
    wrongHostnameRejected:true,invalidPasswordRejected:true,
    serverRequiresTls:true,restrictedDdlRejected:true
  },'TLS identity, authentication and least-privilege checks required');
}

export function validateWriteSoakEvidence(report,{
  revision,runId,event,hours,transport='isolated-local',requireStreamedCursor=false
}){
  assert.ok(transport==='isolated-local'||transport==='verified-tls');
  assert.match(revision??'',/^[a-f0-9]{40}$/);
  assert.match(runId??'',/^\d{1,15}$/);
  const duration=requestedWriteSoakDuration(event,hours,transport);
  assert.ok(object(report)&&report.schemaVersion===1&&
    report.kind==='mysql-write-soak'&&report.status==='passed');
  const env=report.environment;
  assert.ok(object(env)&&env.revision===revision&&env.runId===runId&&
    env.event===event&&env.ci===true&&env.platform==='linux'&&env.arch==='x64'&&
    /^v22\./.test(env.node??'')&&env.transport===transport&&
    /^8\.4\.13(?:[-+].*)?$/.test(env.serverVersion??''),
    'Pinned same-run version and runtime required');
  if(transport==='verified-tls'){
    assertTlsWriteChecks(env);
  }else{
    assert.ok(env.clientPrincipal===undefined||env.clientPrincipal===null);
    assert.ok(env.tlsChecks===undefined||env.tlsChecks===null);
  }
  return Object.freeze({
    schemaVersion:1,kind:'mysql-write-soak-evidence',status:'passed',
    revision,runId,event,mysqlVersion:'8.4.13',transport,
    ...validateWorkload(report,duration,env.serverVersion,transport,requireStreamedCursor)
  });
}

function validateWorkload(report,duration,serverVersion,transport,requireStreamedCursor){
  const streamed=report.options?.streamedCursor===1;
  assert.ok(!requireStreamedCursor||streamed,'Streamed cursor evidence is required');
  assert.ok(!streamed||transport==='verified-tls','Streamed cursor requires verified TLS');
  const args=['--durationMs='+duration,'--concurrency=4'];
  if(streamed)args.push('--streamedCursor=1');
  const options=parseWriteSoakOptions(args);
  assert.deepEqual(report.options,options,'Write soak options differ from the approved profile');
  assert.deepEqual(report.errors,{unexpected:0,codes:[]});
  const w=report.workload;
  assert.ok(object(w)&&w.serverVersion===serverVersion&&w.tableDropped===true&&
    w.requestedDurationMs===duration&&
    Number.isFinite(w.observedDurationMs)&&w.observedDurationMs>=duration&&
    whole(w.attemptedTransactions)&&w.attemptedTransactions<options.maxTransactions&&
    w.attemptedTransactions===w.completedTransactions&&
    whole(w.committedTransactions)&&w.committedTransactions>=4&&
    whole(w.rolledBackTransactions)&&w.rolledBackTransactions>=4&&
    w.committedTransactions+w.rolledBackTransactions===w.completedTransactions&&
    w.verifiedReads===w.completedTransactions&&
    w.finalCounterSum===w.committedTransactions,
    'Durable commit/rollback totals are incomplete or inconsistent');
  assert.ok(Array.isArray(w.workers)&&w.workers.length===4);
  let committed=0,rolledBack=0,verified=0;
  for(let i=0;i<4;i++){
    const row=w.workers[i];
    assert.ok(object(row)&&row.worker===i&&whole(row.committed)&&
      whole(row.rolledBack)&&whole(row.verified)&&
      row.verified===row.committed+row.rolledBack&&
      row.finalCounter===row.committed,'Per-worker durability mismatch');
    committed+=row.committed;rolledBack+=row.rolledBack;verified+=row.verified;
  }
  assert.equal(committed,w.committedTransactions);
  assert.equal(rolledBack,w.rolledBackTransactions);
  assert.equal(verified,w.verifiedReads);
  assert.ok(object(w.latency)&&w.latency.count===w.completedTransactions&&
    w.latency.latencySamples>0&&w.latency.latencySamples<=4096&&
    w.latency.latencySampleCapacity===4096,'Unbounded/missing latency evidence');
  const r=w.resources,before=r?.poolBeforeClose,after=r?.poolAfterClose;
  assert.ok(object(before)&&whole(before.size)&&before.size<=4&&
    before.pending===0&&before.active===0&&
    object(after)&&after.size===0&&after.idle===0&&after.active===0&&
    after.pending===0&&after.connecting===0,'Pooled native resources remain open');
  const memory=validateMemoryTimeline(r.memoryTimeline,{minDurationMs:duration});
  assert.deepEqual(r.memoryTrend,memory,'Inconsistent process memory growth summary');
  const progress=validateProgressTimeline(r.progressTimeline,{
    minDurationMs:duration,expectedCompleted:w.completedTransactions,
    memoryTimeline:r.memoryTimeline
  });
  assert.deepEqual(r.progressEvidence,progress,'Inconsistent SQL work progress summary');
  const cursor=streamed?validateStreamedCursor(w):undefined;
  if(!streamed)assert.equal(w.streamedCursor,undefined);
  return {
    requestedDurationMs:duration,observedDurationMs:w.observedDurationMs,
    committedTransactions:committed,rolledBackTransactions:rolledBack,
    verifiedReads:verified,finalCounterSum:w.finalCounterSum,
    memorySamples:memory.samples,
    progressSamples:progress.samples,
    maxUnverifiedProgressMs:progress.maxUnverifiedProgressMs,
    poolSlotsAfterClose:0,tableDropped:true,
    ...(cursor?{streamedCursor:cursor}:{})
  };
}

function validateStreamedCursor(workload){
  const {every,payloadBytes,rows}=streamedWriteCursor;
  const total=workload.workers.reduce((sum,w)=>sum+Math.ceil(w.verified/every),0);
  // The two schedules start at zero and their intervals are relatively prime.
  const rolledBack=workload.workers.reduce(
    (sum,w)=>sum+Math.ceil(w.verified/(every*writeSoakRollbackEvery)),0);
  assert.ok(rolledBack>0&&total>rolledBack,'Cursor must verify both durable outcomes');
  const reported=workload.streamedCursor?.latency;
  assert.ok(object(reported),'Missing streamed cursor latency evidence');
  const {minMs,p50Ms,p95Ms,p99Ms,maxMs}=reported;
  const durations=[minMs,p50Ms,p95Ms,p99Ms,maxMs];
  assert.ok(durations.every((value,i)=>Number.isFinite(value)&&value>=0&&
    (i===0||value>=durations[i-1])),'Invalid streamed cursor latency evidence');
  const elapsed=workload.observedDurationMs;
  const operationsPerSecond=total*1000/elapsed;
  const latency={count:total,elapsedMs:Math.round(elapsed*1000)/1000,
    operationsPerSecond:Math.round(operationsPerSecond*1000)/1000,
    minMs,p50Ms,p95Ms,p99Ms,maxMs,percentileMethod:'bounded-reservoir-nearest-rank',
    latencySamples:Math.min(total,4096),latencySampleCapacity:4096};
  assert.deepEqual(reported,latency,'Inconsistent streamed cursor latency evidence');
  const checked={...streamedWriteCursor,committedReads:total-rolledBack,
    rolledBackReads:rolledBack,uploadedBytes:total*payloadBytes,verifiedRows:total*rows,latency};
  assert.deepEqual(workload.streamedCursor,checked,'Inconsistent streamed cursor totals');
  return checked;
}

export function persistentWriteSoakDuration(profile){
  if(profile==='smoke')return 10000;
  if(profile==='24h'||profile==='72h')
    return Number(profile.slice(0,-1))*3600000;
  throw Error('Choose the smoke, 24h or 72h persistent write profile');
}

export function validatePersistentWriteSoakEvidence(report,{revision,profile,requireStreamedCursor=false}){
  assert.match(revision??'',/^[a-f0-9]{40}$/);
  const duration=persistentWriteSoakDuration(profile);
  assert.ok(object(report)&&report.schemaVersion===1&&
    report.kind==='mysql-persistent-write-soak'&&report.status==='passed'&&report.profile===profile,
    'Completed persistent write-soak report required');
  const env=report.environment;
  assert.ok(object(env)&&env.revision===revision&&env.transport==='verified-tls'&&
    /^v(22|24)\.\d+\.\d+$/.test(env.node??'')&&
    /^8\.4\.13(?:[-+].*)?$/.test(env.serverVersion??'')&&
    typeof env.platform==='string'&&env.platform.length>0&&
    typeof env.arch==='string'&&env.arch.length>0&&
    whole(env.logicalCpus)&&env.logicalCpus>0&&whole(env.memoryBytes)&&env.memoryBytes>0,
    'Persistent executor profile and exact revision required');
  assertTlsWriteChecks(env);
  const start=Date.parse(report.startedAt),finish=Date.parse(report.finishedAt);
  assert.ok(Number.isFinite(start)&&Number.isFinite(finish)&&finish-start>=duration,
    'Incomplete persistent elapsed-time window');
  return Object.freeze({
    schemaVersion:1,kind:'mysql-persistent-write-soak-evidence',status:'passed',
    revision,profile,node:env.node,mysqlVersion:'8.4.13',transport:env.transport,
    ...validateWorkload(report,duration,env.serverVersion,env.transport,requireStreamedCursor)
  });
}

const shortReportLimit=256*1024;
// Allow for the pretty-printed memory and progress entries at each timestamp.
// The base allowance covers report metadata, counters and the latency summary.
const extendedSampleBytes=384;

export function readWriteSoakReport(filename,durationMs){
  const maxBytes=longSoakDurationsMs.includes(durationMs)
    ?shortReportLimit+qualificationTimelineCapacity(durationMs)*extendedSampleBytes
    :shortReportLimit;
  const file=openSync(filename,constants.O_RDONLY|(constants.O_NONBLOCK??0));
  try{
    const stats=fstatSync(file);
    assert.ok(stats.isFile()&&stats.size<=maxBytes,'Invalid write-soak evidence file');
    const size=stats.size;
    // Read at most the checked size plus one byte so a changing file cannot
    // exceed the allocation or pass with only its initial prefix checked.
    const data=Buffer.allocUnsafe(size+1);
    let offset=0;
    while(offset<data.length){
      const read=readSync(file,data,offset,data.length-offset,null);
      if(read===0)break;
      offset+=read;
    }
    assert.equal(offset,size,'Write-soak evidence file changed size');
    return JSON.parse(data.toString('utf8',0,offset));
  }finally{closeSync(file);}
}
