import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {BoundedMemoryTimeline,BoundedProgressTimeline,
  qualificationTimelineCapacity,validateMemoryTimeline,validateProgressTimeline} from './soak-observations.mjs';
import {persistentWriteSoakDuration,requestedWriteSoakDuration,selectWriteSoakReport,
  validatePersistentWriteSoakEvidence,validateWriteSoakEvidence}
  from './write-soak-evidence.mjs';
const revision='a'.repeat(40),runId='12345';
const tlsChecks={trustedIdentity:true,unrelatedCaRejected:true,
  wrongHostnameRejected:true,invalidPasswordRejected:true,
  serverRequiresTls:true,restrictedDdlRejected:true};
function sample(event='push',hours='0',transport='isolated-local'){
  const ms=requestedWriteSoakDuration(event,hours,transport);
  const capacity=qualificationTimelineCapacity(ms);
  const extended=ms>7200000;
  const perWorker=extended?11*Math.ceil(ms/30000):33;
  const completed=4*perWorker,rolledBackEach=perWorker/11,committedEach=perWorker-rolledBackEach;
  const timer=new BoundedMemoryTimeline({capacity}),progress=new BoundedProgressTimeline({capacity});
  const snapshot={heapUsed:25000000,rss:95000000,external:1000000,arrayBuffers:100000};
  for(let stamp=0;stamp<=ms;stamp+=30000){
    timer.record(stamp,snapshot);
    progress.record(stamp,Math.floor(completed*stamp/ms));
  }
  if(ms%30000!==0){
    timer.record(ms,snapshot);
    progress.record(ms,completed);
  }
  const memoryTimeline=timer.summary();
  const memoryTrend=validateMemoryTimeline(memoryTimeline,{minDurationMs:ms});
  const progressTimeline=progress.summary();
  const progressEvidence=validateProgressTimeline(progressTimeline,{
    minDurationMs:ms,expectedCompleted:completed,memoryTimeline
  });
  const workers=Array.from({length:4},(_,worker)=>({
    worker,committed:committedEach,rolledBack:rolledBackEach,verified:perWorker,finalCounter:committedEach
  }));
  return {
    schemaVersion:1,kind:'mysql-write-soak',status:'passed',
    environment:{revision,runId,event,ci:true,node:'v22.16.0',
      platform:'linux',arch:'x64',transport,serverVersion:'8.4.13',
      ...(transport==='verified-tls'?{clientPrincipal:'nublox_write_test',tlsChecks:{...tlsChecks}}:{})},
    options:{durationMs:ms,concurrency:4,maxTransactions:extended?1000000000:100000000},
    errors:{unexpected:0,codes:[]},
    workload:{serverVersion:'8.4.13',requestedDurationMs:ms,observedDurationMs:ms,
      attemptedTransactions:completed,completedTransactions:completed,
      committedTransactions:4*committedEach,rolledBackTransactions:4*rolledBackEach,verifiedReads:completed,
      finalCounterSum:4*committedEach,workers,tableDropped:true,
      latency:{count:completed,latencySamples:Math.min(4096,completed),latencySampleCapacity:4096},
      resources:{poolBeforeClose:{size:4,pending:0,active:0},
        poolAfterClose:{size:0,idle:0,active:0,pending:0,connecting:0},
        memoryTimeline,memoryTrend,progressTimeline,progressEvidence}}
  };
}
const ctx={revision,runId,event:'push',hours:'0'};
test('same-run smoke and full-duration scheduled/manual evidence is independently valid',()=>{
  for(const [event,hours] of [['push','0'],['pull_request','0'],
    ['schedule','0'],['workflow_dispatch','1'],['workflow_dispatch','2']]){
    const verified=validateWriteSoakEvidence(sample(event,hours),{
      ...ctx,event,hours});
    assert.equal(verified.status,'passed');
    assert.equal(verified.tableDropped,true);
    assert.ok(verified.progressSamples>=2);
    assert.ok(verified.maxUnverifiedProgressMs<=90_000);
  }
  assert.equal(selectWriteSoakReport(['mysql-write-soak-12345.json'],runId),
    'mysql-write-soak-12345.json');
});
test('reject stale, shortened, duplicate, secret-bearing or forged release evidence',()=>{
  const mutations=[
    x=>{x.status='running';},
    x=>{x.environment.revision='b'.repeat(40);},
    x=>{x.environment.runId='54321';},
    x=>{x.environment.serverVersion='8.4.11';},
    x=>{x.environment.transport='verified-tls';},
    x=>{x.options.durationMs=1;},
    x=>{x.workload.observedDurationMs=9999;},
    x=>{x.workload.attemptedTransactions=200;},
    x=>{x.workload.committedTransactions=200;},
    x=>{x.workload.rolledBackTransactions=0;},
    x=>{x.workload.verifiedReads=0;},
    x=>{x.workload.workers[0].finalCounter=99;},
    x=>{x.workload.workers[3].verified=0;},
    x=>{x.workload.tableDropped=false;},
    x=>{x.workload.finalCounterSum=119;},
    x=>{x.workload.resources.poolAfterClose.size=1;},
    x=>{x.workload.resources.memoryTimeline.trend.heapUsedGrowthBytes=99999;},
    x=>{delete x.workload.resources.progressTimeline;},
    x=>{x.workload.resources.progressTimeline.progress.endCompleted=99;},
    x=>{x.workload.resources.progressTimeline.samples.at(-1).completed=131;},
    x=>{x.workload.resources.progressTimeline.samples[1].elapsedMs+=1000;},
    x=>{x.errors.unexpected=1;},
    x=>{x.workload.latency.count=1;}
  ];
  for(const change of mutations){
    const report=structuredClone(sample());change(report);
    assert.throws(()=>validateWriteSoakEvidence(report,ctx));
  }
  for(const files of [[],['other.json'],['mysql-write-soak-1.json'],
    ['mysql-write-soak-12345.json','other.json']])
    assert.throws(()=>selectWriteSoakReport(files,runId));
  for(const invalid of [['workflow_dispatch','0'],['unexpected','1']])
    assert.throws(()=>requestedWriteSoakDuration(...invalid));
});

test('verified TLS write evidence cannot be replaced by local or forged TLS checks',()=>{
  const tlsSample=()=>sample('push','0','verified-tls');
  assert.equal(validateWriteSoakEvidence(tlsSample(),
    {...ctx,transport:'verified-tls'}).transport,'verified-tls');
  assert.equal(selectWriteSoakReport(['mysql-write-soak-tls-12345.json'],runId,
    'verified-tls'),'mysql-write-soak-tls-12345.json');
  assert.throws(()=>validateWriteSoakEvidence(tlsSample(),ctx));
  assert.throws(()=>validateWriteSoakEvidence(sample(),
    {...ctx,transport:'verified-tls'}));
  for(const key of Object.keys(tlsChecks)){
    const modified=tlsSample();
    modified.environment.tlsChecks[key]=false;
    assert.throws(()=>validateWriteSoakEvidence(modified,
      {...ctx,transport:'verified-tls'}));
  }
  for(const field of ['clientPrincipal','tlsChecks']){
    const modified=tlsSample();
    delete modified.environment[field];
    assert.throws(()=>validateWriteSoakEvidence(modified,
      {...ctx,transport:'verified-tls'}));
  }
  assert.throws(()=>selectWriteSoakReport(['mysql-write-soak-12345.json'],
    runId,'verified-tls'));
});

test('verified TLS streaming evidence reconciles every scheduled cursor read',t=>{
  const context={...ctx,transport:'verified-tls',requireStreamedCursor:true};
  const report=sample('push','0','verified-tls');
  const directory=mkdtempSync(join(tmpdir(),'nublox-required-write-cursor-'));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  mkdirSync(join(directory,'reports'));
  const filename=join(directory,'reports','mysql-write-soak-tls-'+runId+'.json');
  writeFileSync(filename,JSON.stringify(report));
  assert.throws(()=>validateWriteSoakEvidence(report,context),/Streamed cursor evidence/);
  assert.equal(runVerifier(directory,context).status,1);
  report.options.streamedCursor=1;
  assert.throws(()=>validateWriteSoakEvidence(report,context),/cursor latency/);
  // Each of four workers uses a cursor at transaction indices 0, 16 and 32.
  report.workload.streamedCursor={
    every:16,payloadBytes:32768,chunkBytes:8192,rows:2,consumerPauseMs:5,
    committedReads:8,rolledBackReads:4,uploadedBytes:393216,verifiedRows:24,
    latency:{count:12,elapsedMs:10000,operationsPerSecond:1.2,
      minMs:5,p50Ms:6,p95Ms:7,p99Ms:8,maxMs:8,percentileMethod:'bounded-reservoir-nearest-rank',
      latencySamples:12,latencySampleCapacity:4096}
  };
  const verified=validateWriteSoakEvidence(report,context);
  assert.deepEqual(verified.streamedCursor,report.workload.streamedCursor);
  writeFileSync(filename,JSON.stringify(report));
  const result=runVerifier(directory,context);
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout),verified);
  for(const field of ['committedReads','rolledBackReads','uploadedBytes','verifiedRows']){
    const forged=structuredClone(report);
    forged.workload.streamedCursor[field]++;
    assert.throws(()=>validateWriteSoakEvidence(forged,context),/Inconsistent streamed cursor totals/);
  }
  for(const [field,value] of [['latencySamples',4097],['operationsPerSecond',0],
    ['unexpectedField','untrusted evidence']]){
    const forged=structuredClone(report);
    forged.workload.streamedCursor.latency[field]=value;
    assert.throws(()=>validateWriteSoakEvidence(forged,context),/Inconsistent streamed cursor latency/);
  }
});

test('write-soak evidence rejects long-duration SQL stagnation',()=>{
  const report=structuredClone(sample('schedule'));
  const timeline=new BoundedProgressTimeline();
  for(const observation of report.workload.resources.memoryTimeline.samples){
    const t=observation.elapsedMs;
    const completed=t<240_000?Math.floor(132*t/1_800_000):
      t<=390_000?17:Math.floor(132*t/1_800_000);
    timeline.record(t,completed);
  }
  report.workload.resources.progressTimeline=timeline.summary();
  const resources=report.workload.resources;
  // Recompute an honest derived summary before exercising the long-duration
  // stall check: never let a mismatched fixture summary mask the real error.
  resources.progressEvidence=validateProgressTimeline(resources.progressTimeline,{
    minDurationMs:0,expectedCompleted:132,memoryTimeline:resources.memoryTimeline
  });
  assert.throws(()=>validateWriteSoakEvidence(report,{
    ...ctx,event:'schedule'
  }),/gap without confirmed progress/);
});

function runVerifier(directory,{event='workflow_dispatch',hours,transport,requireStreamedCursor}){
  return spawnSync(process.execPath,[
    fileURLToPath(new URL('./verify-write-soak-evidence.mjs',import.meta.url)),join(directory,'reports'),
    ...(requireStreamedCursor?['--require-streamed-cursor']:[])
  ],{
    cwd:directory,encoding:'utf8',
    env:{...process.env,GITHUB_EVENT_NAME:event,GITHUB_SHA:revision,GITHUB_RUN_ID:runId,
      NUBLOX_ENDURANCE_HOURS:hours,NUBLOX_WRITE_SOAK_PROFILE:transport}
  });
}

test('CLI reads complete 24-hour and 72-hour TLS evidence above the smoke file limit',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'nublox-write-soak-size-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const reports=join(dir,'reports');
  mkdirSync(reports);
  for(const hours of ['24','72']){
    await t.test(hours+'-hour retained report',subtest=>{
      const expected={event:'workflow_dispatch',hours,transport:'verified-tls'};
      const report=sample(expected.event,hours,expected.transport);
      const verified=validateWriteSoakEvidence(report,{revision,runId,...expected});
      const serialized=JSON.stringify(report,null,2)+'\n';
      const size=Buffer.byteLength(serialized);
      assert.ok(size>256*1024);
      writeFileSync(join(reports,'mysql-write-soak-tls-'+runId+'.json'),serialized);
      const result=runVerifier(dir,expected);
      subtest.diagnostic('Synthetic report: '+size+' bytes');
      assert.equal(result.status,0,result.stderr);
      assert.deepEqual(JSON.parse(result.stdout),verified);
    });
  }
});

test('CLI rejects oversized input for smoke and extended write-soak profiles',t=>{
  const dir=mkdtempSync(join(tmpdir(),'nublox-write-soak-limit-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const reports=join(dir,'reports');
  mkdirSync(reports);
  const filename=join(reports,'mysql-write-soak-tls-'+runId+'.json');
  const transport='verified-tls';
  for(const [event,hours,size] of [['push','0',256*1024+1],
    ['workflow_dispatch','72',4*1024*1024+1]]){
    const json=JSON.stringify(sample(event,hours,transport));
    assert.ok(Buffer.byteLength(json)<size);
    writeFileSync(filename,json+' '.repeat(size-Buffer.byteLength(json)));
    const result=runVerifier(dir,{event,hours,transport});
    assert.equal(result.status,1);
    assert.match(result.stderr,/Independent MySQL write-soak evidence verification failed/);
    assert.equal(result.stdout,'');
  }
});

function persistentSample(profile){
  const report=profile==='smoke'?sample('push','0','verified-tls'):
    sample('workflow_dispatch',profile.slice(0,-1),'verified-tls');
  const {ci,event,runId,...observations}=report.environment;
  return {...report,kind:'mysql-persistent-write-soak',profile,
    startedAt:'2026-12-11T00:00:00.000Z',
    finishedAt:new Date(Date.UTC(2026,11,11)+persistentWriteSoakDuration(profile)).toISOString(),
    environment:{...observations,logicalCpus:4,memoryBytes:8*1024**3}};
}

test('persistent verifier accepts bounded full profiles without hosted provenance',t=>{
  const dir=mkdtempSync(join(tmpdir(),'nublox-persistent-write-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const filename=join(dir,'report.json');
  for(const profile of ['smoke','24h','72h']){
    const report=persistentSample(profile);
    const expected=validatePersistentWriteSoakEvidence(report,{revision,profile});
    writeFileSync(filename,JSON.stringify(report,null,2));
    const result=spawnSync(process.execPath,[
      fileURLToPath(new URL('./verify-write-soak-evidence.mjs',import.meta.url)),
      '--persistent',filename,revision,profile
    ],{cwd:dir,encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);
    assert.deepEqual(JSON.parse(result.stdout),expected);
    assert.equal(expected.requestedDurationMs,persistentWriteSoakDuration(profile));
    assert.throws(()=>validateWriteSoakEvidence(report,{
      revision,runId,transport:'verified-tls',event:profile==='smoke'?'push':'workflow_dispatch',
      hours:profile==='smoke'?'0':profile.slice(0,-1)
    }));
  }
});

test('persistent evidence rejects incomplete, mismatched and unverified reports',()=>{
  const context={revision,profile:'smoke'};
  const changes=[
    report=>{report.status='running';},
    report=>{report.environment.revision='b'.repeat(40);},
    report=>{report.environment.transport='isolated-local';},
    report=>{report.environment.serverVersion='8.4.11';},
    report=>{report.environment.tlsChecks.restrictedDdlRejected=false;},
    report=>{report.environment.logicalCpus=0;},
    report=>{report.finishedAt='2026-12-11T00:00:09.999Z';},
    report=>{report.workload.workers[0].finalCounter++;},
    report=>{report.workload.resources.poolAfterClose.size=1;}
  ];
  for(const change of changes){
    const report=persistentSample('smoke');
    change(report);
    assert.throws(()=>validatePersistentWriteSoakEvidence(report,context));
  }
  assert.throws(()=>validatePersistentWriteSoakEvidence(persistentSample('smoke'),{
    ...context,profile:'24h'
  }));
  assert.throws(()=>validatePersistentWriteSoakEvidence(sample('push','0','verified-tls'),context));
  assert.throws(()=>persistentWriteSoakDuration('2h'));
});
