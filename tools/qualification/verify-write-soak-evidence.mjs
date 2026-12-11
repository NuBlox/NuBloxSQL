#!/usr/bin/env node
import assert from 'node:assert/strict';
import {closeSync,constants,fstatSync,mkdirSync,openSync,readdirSync,readSync,writeFileSync}
  from 'node:fs';
import {resolve,join} from 'node:path';
import {requestedWriteSoakDuration,selectWriteSoakReport,validateWriteSoakEvidence}
  from './write-soak-evidence.mjs';
import {longSoakDurationsMs,qualificationTimelineCapacity} from './soak-observations.mjs';

const shortReportLimit=256*1024;
// Allow for the pretty-printed memory and progress entries at each timestamp.
// The base allowance covers report metadata, counters and the latency summary.
const extendedSampleBytes=384;

function readReport(filename,durationMs){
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

try{
  assert.equal(process.argv.length,3,'Artifact directory required');
  const directory=resolve(process.argv[2]),runId=process.env.GITHUB_RUN_ID;
  const transport=process.env.NUBLOX_WRITE_SOAK_PROFILE??'isolated-local';
  const filename=join(directory,selectWriteSoakReport(readdirSync(directory),runId,transport));
  const context={
    revision:process.env.GITHUB_SHA,runId,event:process.env.GITHUB_EVENT_NAME,
    hours:process.env.NUBLOX_ENDURANCE_HOURS,transport
  };
  const durationMs=requestedWriteSoakDuration(context.event,context.hours,transport);
  const decision=validateWriteSoakEvidence(readReport(filename,durationMs),context);
  const dir=resolve('artifacts/qualification-matrix');
  mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,'mysql-write-soak-'+(transport==='verified-tls'?'tls-':'')+'decision-'+runId+'.json'),
    JSON.stringify(decision,null,2)+'\n',{mode:0o600});
  console.log(JSON.stringify(decision));
}catch{
  console.error('Independent MySQL write-soak evidence verification failed');
  process.exitCode=1;
}
