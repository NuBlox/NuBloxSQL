#!/usr/bin/env node
/** Owner-approved persistent executor with a disposable, loopback TLS fixture. */
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomInt} from 'node:crypto';
import {mkdtempSync,readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {arch,availableParallelism,platform,totalmem} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {safeError} from './metrics.mjs';
import {persistentWriteSoakDuration} from './write-soak-evidence.mjs';
import {parseWriteSoakOptions,runWriteSoak,verifyTlsWriteFixture} from './write-soak.mjs';

function replaceReport(path,report){
  const temporary=mkdtempSync(join(dirname(path),'.nublox-write-soak-'));
  try{
    const file=join(temporary,'report.json');
    writeFileSync(file,JSON.stringify(report,null,2)+'\n',{mode:0o600,flag:'wx'});
    renameSync(file,path);
  }finally{rmSync(temporary,{recursive:true,force:true});}
}

async function run(){
  const [profile,revision,reportPath]=process.argv.slice(2);
  assert.equal(process.argv.length,5,'Usage: run-persistent-write-soak.mjs PROFILE SHA REPORT');
  const durationMs=persistentWriteSoakDuration(profile);
  assert.match(revision??'',/^[a-f0-9]{40}$/);
  assert.match(process.version,/^v(22|24)\.\d+\.\d+$/);
  assert.ok(process.env.NUBLOX_ALLOW_WRITE_MYSQL_FIXTURE==='1'&&
    process.env.MYSQL_DATABASE==='nublox_test','Explicit disposable write fixture required');
  const {MYSQL_PASSWORD,MYSQL_WRITE_PASSWORD,NUBLOX_TLS_CA_FILE,NUBLOX_TLS_OTHER_CA_FILE}=process.env;
  assert.ok(MYSQL_PASSWORD?.length>=8&&MYSQL_WRITE_PASSWORD?.length>=8&&
    MYSQL_PASSWORD!==MYSQL_WRITE_PASSWORD,'Distinct disposable fixture passwords required');

  const root=fileURLToPath(new URL('../../',import.meta.url));
  const git=(...args)=>execFileSync('git',['-C',root,...args],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();
  assert.equal(git('rev-parse','HEAD'),revision,'Checkout revision mismatch');
  assert.equal(git('status','--porcelain'),'','Clean source checkout required');
  const ca=readFileSync(NUBLOX_TLS_CA_FILE,'utf8');
  const unrelatedCa=readFileSync(NUBLOX_TLS_OTHER_CA_FILE,'utf8');
  assert.ok(ca.length&&unrelatedCa.length&&ca!==unrelatedCa,'Two distinct fixture CAs required');
  const base={engine:'mysql',host:'127.0.0.1',port:3307,database:'nublox_test',
    security:'verified-tls',serverName:'localhost',ca,timeoutMs:30000};
  const target={...base,user:'nublox_write_test',password:MYSQL_WRITE_PASSWORD};
  const administratorTarget={...base,user:'root',password:MYSQL_PASSWORD};
  const table='nublox_write_soak_'+randomInt(100_000_000_000_000,200_000_000_000_000);
  const options=parseWriteSoakOptions(['--durationMs='+durationMs,'--concurrency=4',
    '--streamedCursor=1']);
  const output=resolve(reportPath);
  const report={schemaVersion:1,kind:'mysql-persistent-write-soak',status:'running',profile,
    startedAt:new Date().toISOString(),finishedAt:null,
    environment:{revision,node:process.version,platform:platform(),arch:arch(),
      logicalCpus:availableParallelism(),memoryBytes:totalmem(),
      transport:base.security,serverVersion:null,clientPrincipal:target.user,tlsChecks:null},
    options,progress:null,workload:null,errors:{unexpected:0,codes:[]}};
  writeFileSync(output,JSON.stringify(report,null,2)+'\n',{mode:0o600,flag:'wx'});
  try{
    const tsc=join(root,'node_modules','typescript','bin','tsc');
    execFileSync(process.execPath,[tsc,'-p','packages/driver/tsconfig.json'],{cwd:root,stdio:'ignore'});
    const {connectDatabase,createDatabasePool,MysqlLongData}=
      await import('../../packages/driver/dist/index.js');
    report.environment.tlsChecks=await verifyTlsWriteFixture({
      connect:connectDatabase,target,table,unrelatedCa
    });
    report.workload=await runWriteSoak({
      connect:connectDatabase,createPool:createDatabasePool,MysqlLongData,
      target,administratorTarget,table,options,
      onProgress:sample=>{
        const progress={sampledAt:new Date().toISOString(),...sample};
        replaceReport(output,{...report,progress});
        report.progress=progress;
      }
    });
    report.environment.serverVersion=report.workload.serverVersion;
    delete report.progress;
    report.status='passed';
  }catch(error){
    process.exitCode=1;
    report.status='failed';
    report.errors={unexpected:1,codes:[safeError(error)]};
  }finally{
    report.finishedAt=new Date().toISOString();
    replaceReport(output,report);
  }
  console.log(JSON.stringify({kind:report.kind,status:report.status,profile,revision,errors:report.errors}));
}

try{await run();}
catch(error){
  console.error('Persistent write-soak setup or report write failed',safeError(error));
  process.exitCode=1;
}
