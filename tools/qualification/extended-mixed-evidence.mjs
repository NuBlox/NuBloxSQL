import assert from 'node:assert/strict';
import {mixedPhases,parseMixedOptions} from './mixed-workloads.mjs';
import {validateMemoryTimeline,validateProgressTimeline} from './soak-observations.mjs';

export function validateExtendedMixedReport(report,{revision,hours}){
  assert.match(revision??'',/^[a-f0-9]{40}$/,'Exact revision required');
  assert.ok(hours==='24'||hours==='72','Choose the 24- or 72-hour profile');
  const durationMs=Number(hours)*3600000;
  assert.ok(report?.schemaVersion===1&&report.kind==='mysql-mixed-workload'&&
    report.status==='passed'&&report.failure===null,'A completed mixed-workload report is required');
  const environment=report.environment;
  assert.ok(environment?.revision===revision&&environment.transport==='verified-tls'&&
    /^v(22|24)\.\d+\.\d+$/.test(environment.node??'')&&typeof environment.platform==='string'&&
    typeof environment.arch==='string'&&['8.4.13','9.7.4'].includes(environment.serverVersion),
    'Exact source, runtime and verified-TLS profile required');
  assert.deepEqual(report.options,parseMixedOptions([
    '--durationMs='+durationMs,'--concurrency=4','--maxOperations=5000000000'
  ]));
  assert.deepEqual(report.errors,{unexpected:0,codes:[]});
  const run=report.workloads;
  assert.ok(run?.serverVersion===environment.serverVersion&&run.requestedDurationMs===durationMs&&
    Number.isFinite(run.observedDurationMs)&&run.observedDurationMs>=durationMs&&
    Number.isSafeInteger(run.completedOperations)&&run.completedOperations>0&&
    run.completedOperations<report.options.maxOperations&&
    Number.isSafeInteger(run.expectedRollbacks)&&run.expectedRollbacks>0&&
    run.expectedRollbacks<=run.completedOperations,
    'Incomplete uninterrupted operation counts');
  assert.deepEqual(run.phases.map(phase=>phase.kind),mixedPhases);
  assert.ok(run.phases.every(phase=>Number.isSafeInteger(phase.count)&&phase.count>0));
  assert.equal(run.phases.reduce((total,phase)=>total+phase.count,0),run.completedOperations);
  const resources=run.resources;
  for(const key of ['size','idle','active','pending','connecting'])
    assert.equal(resources.poolAfterClose[key],0,'Retained pool slots after close: '+key);
  const memoryTrend=validateMemoryTimeline(resources.memoryTimeline,{minDurationMs:durationMs});
  const progress=validateProgressTimeline(resources.progressTimeline,{
    minDurationMs:durationMs,expectedCompleted:run.completedOperations,
    memoryTimeline:resources.memoryTimeline
  });
  return Object.freeze({
    schemaVersion:1,kind:'mysql-extended-mixed-evidence',status:'passed',
    revision,node:environment.node,serverVersion:environment.serverVersion,
    transport:environment.transport,requestedDurationMs:durationMs,observedDurationMs:run.observedDurationMs,
    completedOperations:run.completedOperations,expectedRollbacks:run.expectedRollbacks,
    poolSlotsAfterClose:resources.poolAfterClose.size,memoryTrend,progress
  });
}
