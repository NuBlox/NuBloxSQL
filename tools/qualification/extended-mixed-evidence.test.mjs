import {test} from 'node:test';
import assert from 'node:assert/strict';
import {validateExtendedMixedReport} from './extended-mixed-evidence.mjs';
import {BoundedMemoryTimeline,BoundedProgressTimeline,qualificationTimelineCapacity}
  from './soak-observations.mjs';

const revision='a'.repeat(40);
function fixture(hours){
  // Synthetic unit-test inputs. No real-server qualification is implied.
  const duration=Number(hours)*3600000;
  const capacity=qualificationTimelineCapacity(duration);
  const memory=new BoundedMemoryTimeline({capacity,intervalMs:30000});
  const progress=new BoundedProgressTimeline({capacity,intervalMs:30000});
  const completed=duration/30000;
  for(let i=0;i<=completed;i++){
    memory.record(i*30000,{heapUsed:20_000_000,rss:80_000_000,external:1000,arrayBuffers:100});
    progress.record(i*30000,i);
  }
  return {
    schemaVersion:1,kind:'mysql-mixed-workload',status:'passed',failure:null,
    environment:{revision,node:'v22.22.0',transport:'verified-tls',platform:'darwin',arch:'arm64',serverVersion:'8.4.13'},
    options:{durationMs:duration,concurrency:4,maxOperations:5000000000},
    errors:{unexpected:0,codes:[]},
    workloads:{serverVersion:'8.4.13',requestedDurationMs:duration,observedDurationMs:duration,
      completedOperations:completed,expectedRollbacks:4,
      phases:['query','prepared','cursor','transaction'].map(kind=>({kind,count:completed/4})),
      resources:{poolAfterClose:{size:0,idle:0,active:0,pending:0,connecting:0},
        memoryTimeline:memory.summary(),progressTimeline:progress.summary()}
    }
  };
}

test('independent mixed report validator accepts both full duration profiles',()=>{
  for(const hours of ['24','72']){
    const report=fixture(hours);
    const result=validateExtendedMixedReport(report,{revision,hours});
    assert.equal(result.requestedDurationMs,Number(hours)*3600000);
    assert.equal(result.completedOperations,report.workloads.completedOperations);
    assert.equal(result.poolSlotsAfterClose,0);
  }
});

test('mixed report rejects the wrong build, short runs, missing samples and leaks',()=>{
  const validate=report=>validateExtendedMixedReport(report,{revision,hours:'24'});
  for(const change of [
    report=>{report.environment.revision='b'.repeat(40);},
    report=>{report.environment.transport='isolated-local';},
    report=>{report.workloads.observedDurationMs--;},
    report=>{report.workloads.resources.poolAfterClose.pending=1;},
    report=>{report.workloads.resources.progressTimeline={
      ...report.workloads.resources.progressTimeline,samples:[]
    };},
    report=>{report.workloads.phases[0].count--;}
  ]){
    const report=fixture('24');
    change(report);
    assert.throws(()=>validate(report));
  }
  assert.throws(()=>validate(fixture('72')));
});
