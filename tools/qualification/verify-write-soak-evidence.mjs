#!/usr/bin/env node
import assert from 'node:assert/strict';
import {mkdirSync,readdirSync,writeFileSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {requestedWriteSoakDuration,selectWriteSoakReport,validateWriteSoakEvidence,
  persistentWriteSoakDuration,readWriteSoakReport,validatePersistentWriteSoakEvidence}
  from './write-soak-evidence.mjs';

const args=process.argv.slice(2);
const requireStreamedCursor=args.at(-1)==='--require-streamed-cursor';
if(requireStreamedCursor)args.pop();

function verifyHosted(){
  assert.equal(args.length,1,'Artifact directory required');
  const directory=resolve(args[0]),runId=process.env.GITHUB_RUN_ID;
  const transport=process.env.NUBLOX_WRITE_SOAK_PROFILE??'isolated-local';
  const filename=join(directory,selectWriteSoakReport(readdirSync(directory),runId,transport));
  const context={
    revision:process.env.GITHUB_SHA,runId,event:process.env.GITHUB_EVENT_NAME,
    hours:process.env.NUBLOX_ENDURANCE_HOURS,transport,requireStreamedCursor
  };
  const durationMs=requestedWriteSoakDuration(context.event,context.hours,transport);
  const decision=validateWriteSoakEvidence(readWriteSoakReport(filename,durationMs),context);
  const dir=resolve('artifacts/qualification-matrix');
  mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,'mysql-write-soak-'+(transport==='verified-tls'?'tls-':'')+'decision-'+runId+'.json'),
    JSON.stringify(decision,null,2)+'\n',{mode:0o600});
  return decision;
}

function verifyPersistent(){
  assert.equal(args.length,4,'Persistent report, exact SHA and profile required');
  const [,filename,revision,profile]=args;
  const durationMs=persistentWriteSoakDuration(profile);
  return validatePersistentWriteSoakEvidence(readWriteSoakReport(resolve(filename),durationMs),
    {revision,profile,requireStreamedCursor});
}

try{
  const result=args[0]==='--persistent'?verifyPersistent():verifyHosted();
  console.log(JSON.stringify(result));
}catch{
  console.error('Independent MySQL write-soak evidence verification failed');
  process.exitCode=1;
}
