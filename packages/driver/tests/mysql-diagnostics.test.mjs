import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {connectDatabase,createDatabasePool,readMysqlDiagnostics} from '../dist/index.js';
import {diagnosticPage,mysqlReadDiagnostics} from '../dist/vendors/mysql/diagnostics.js';

test('native diagnostic pages validate bounds and carry the caller operation options',async()=>{
  const calls=[];
  const session={[mysqlReadDiagnostics]:async(...args)=>{calls.push(args);return {conditions:[]};}};
  const signal=new AbortController().signal;
  await readMysqlDiagnostics(session,{limit:256,offset:1_000_000,signal,timeoutMs:500});
  assert.deepEqual(calls,[[256,1_000_000,{signal,timeoutMs:500}]]);
  for(const options of [null,[],{limit:0},{limit:257},{limit:'2'},{offset:1_000_001},{offset:0.5}]){
    await assert.rejects(readMysqlDiagnostics(session,options),{code:'INVALID_INPUT'});
  }
  assert.equal(calls.length,1);
  await assert.rejects(readMysqlDiagnostics({}),{code:'UNSUPPORTED_ENGINE'});
});

test('native diagnostic page preserves count and ordered codes without retaining messages',()=>{
  const result=(...rowValues)=>[{rowValues}];
  const counts=result([5n]);
  const messages=result([Buffer.from('Note'),1051,'local note'],['Warning',1292n,'local warning']);
  const page=diagnosticPage(counts,messages,1,0);
  assert.deepEqual(page,{totalConditions:5n,conditions:[{level:'Note',code:1051}],nextOffset:1});
  assert.ok(Object.isFrozen(page)&&Object.isFrozen(page.conditions)&&Object.isFrozen(page.conditions[0]));
  assert.deepEqual(diagnosticPage(result([2n**63n]),result(),2,0),
    {totalConditions:2n**63n,conditions:[],nextOffset:null});
  assert.throws(()=>diagnosticPage(result([0]),messages,3,0),{code:'PROTOCOL_ERROR'});
  assert.throws(()=>diagnosticPage(counts,result(['Warning',65536,'local warning']),2,0),
    {code:'PROTOCOL_ERROR'});
});

const tls=process.env.NUBLOX_LIVE_MYSQL_TLS==='1';
const live=tls||process.env.NUBLOX_LIVE_MYSQL==='1'?test:test.skip;
function target(){
  const local={engine:'mysql',host:'127.0.0.1',port:Number(process.env.MYSQL_PORT||3306),
    user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
    database:'nublox_test',security:'isolated-local'};
  return tls?{...local,port:Number(process.env.MYSQL_TLS_PORT||3307),security:'verified-tls',
    serverName:'localhost',ca:readFileSync(process.env.NUBLOX_TLS_CA_FILE,'utf8')}:local;
}

live('native session diagnostic pages preserve the retained rows and total condition count',async()=>{
  const db=await connectDatabase(target());
  try{
    await db.queryText('SET SESSION max_error_count=64, sql_notes=1');
    await db.queryText('DROP TEMPORARY TABLE IF EXISTS nbx_diagnostics_missing');
    const note=await readMysqlDiagnostics(db);
    assert.deepEqual(note.conditions,[{level:'Note',code:1051}]);
    assert.equal(Number(note.totalConditions),1);

    const warnings="SELECT CAST('one' AS SIGNED), CAST('two' AS SIGNED), CAST('three' AS SIGNED)";
    await db.queryText("SET SESSION character_set_results='binary'");
    const result=await db.queryText(warnings);
    assert.equal(result.warnings,3);
    const first=await readMysqlDiagnostics(db,{limit:2});
    const last=await readMysqlDiagnostics(db,{limit:2,offset:first.nextOffset});
    const native=(await db.queryText('SHOW WARNINGS')).rowValues;
    assert.equal(Number(first.totalConditions),3);
    assert.equal(first.nextOffset,2);
    assert.equal(last.nextOffset,null);
    assert.deepEqual([...first.conditions,...last.conditions],native.map(([level,code])=>
      ({level:String(level),code:Number(code)})));

    await db.queryText('SET SESSION max_error_count=1');
    await db.queryText(warnings);
    const limited=await readMysqlDiagnostics(db);
    assert.equal(Number(limited.totalConditions),3);
    assert.deepEqual(limited.conditions,[{level:'Warning',code:1292}]);
    assert.equal(limited.nextOffset,null);

    await assert.rejects(db.queryText('SELECT id FROM nbx_diagnostics_missing'),
      {code:'DATABASE_ERROR',vendorCode:1146});
    const error=await readMysqlDiagnostics(db);
    assert.deepEqual(error.conditions,[{level:'Error',code:1146}]);
    assert.equal(Number(error.totalConditions),1);
  }finally{await db.close();}
});

live('native session diagnostics stay scoped to the active pooled lease',async()=>{
  const pool=createDatabasePool(target(),{maxConnections:1});
  let expired;
  try{
    await pool.withConnection(async lease=>{
      expired=lease;
      await lease.queryText("SELECT CAST('scope' AS SIGNED)");
      assert.deepEqual((await readMysqlDiagnostics(lease)).conditions,[{level:'Warning',code:1292}]);
    });
    await assert.rejects(readMysqlDiagnostics(expired),{code:'CONNECTION_CLOSED'});
    await pool.withConnection(async lease=>{
      const page=await readMysqlDiagnostics(lease);
      assert.equal(Number(page.totalConditions),0);
      assert.deepEqual(page.conditions,[]);
    });
  }finally{await pool.close();}
});
