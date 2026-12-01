import assert from 'node:assert/strict';
import {test} from 'node:test';
import {BoundedMemoryTimeline,BoundedProgressTimeline,longSoakDurationsMs,qualificationTimelineCapacity,
 validateMemoryTimeline,validateProgressTimeline} from './soak-observations.mjs';
import {parseMixedOptions} from './mixed-workloads.mjs';
import {parseWriteSoakOptions} from './write-soak.mjs';
import {requestedWriteSoakDuration} from './write-soak-evidence.mjs';

const usage={heapUsed:1000000,rss:2000000,external:1000,arrayBuffers:1000};
for(const durationMs of longSoakDurationsMs){
 const hours=durationMs/3600000;
 test(hours+'-hour profile keeps the 30-second sample window and validates exact evidence',()=>{
  const capacity=qualificationTimelineCapacity(durationMs);
  assert.ok(capacity>1024);
  assert.equal(parseMixedOptions(['--durationMs='+durationMs,'--maxOperations=5000000000']).durationMs,durationMs);
  const memory=new BoundedMemoryTimeline({capacity});
  const progress=new BoundedProgressTimeline({capacity});
  const gapped=new BoundedMemoryTimeline({capacity});
  for(let elapsed=0;elapsed<=durationMs;elapsed+=30000){
   memory.record(elapsed,usage);
   progress.record(elapsed,elapsed/30);
   if(elapsed<durationMs/2||elapsed>durationMs/2+90000)gapped.record(elapsed,usage);
  }
  const memoryTimeline=memory.summary();
  const evidence=validateMemoryTimeline(memoryTimeline,{minDurationMs:durationMs});
  assert.equal(evidence.maxSampleGapMs,30000);
  assert.equal(evidence.observationElapsedMs,durationMs);
  assert.doesNotThrow(()=>validateProgressTimeline(progress.summary(),{
   minDurationMs:durationMs,expectedCompleted:durationMs/30,memoryTimeline
  }));
  assert.throws(()=>validateMemoryTimeline(gapped.summary(),{minDurationMs:durationMs}),/missing observation window/);
 });
}
test('profiles do not widen existing shorter duration limits or accept arbitrary extended runs',()=>{
 assert.equal(qualificationTimelineCapacity(7200000),256);
 assert.throws(()=>parseMixedOptions(['--durationMs=7200001']),/extended/);
 assert.throws(()=>parseMixedOptions(['--durationMs=86000000']),/extended/);
 assert.throws(()=>parseMixedOptions(['--durationMs=7200000','--maxOperations=100000001']));
});

test('write evidence accepts extended windows only for explicit verified TLS dispatches',()=>{
 for(const hours of ['24','72']){
  const duration=Number(hours)*3600000;
  assert.equal(parseWriteSoakOptions(['--durationMs='+duration]).maxTransactions,1000000000);
  assert.equal(requestedWriteSoakDuration('workflow_dispatch',hours,'verified-tls'),duration);
  assert.throws(()=>requestedWriteSoakDuration('workflow_dispatch',hours,'isolated-local'));
 }
 assert.throws(()=>parseWriteSoakOptions(['--durationMs=7200001']),/extended/);
 assert.throws(()=>parseWriteSoakOptions(['--durationMs=7200000','--maxTransactions=100000001']));
});
