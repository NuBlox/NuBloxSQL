import assert from 'node:assert/strict';
import {test} from 'node:test';
import {connectDatabase,createDatabasePool,readMysqlSessionState} from '../dist/index.js';

const live=process.env.NUBLOX_LIVE_MYSQL==='1'?test:test.skip;
const target={engine:'mysql',host:'127.0.0.1',port:Number(process.env.MYSQL_PORT||3306),
  user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
  database:'nublox_test',security:'isolated-local',timeoutMs:15000};

test('session state validates the prepared snapshot and preserves raw defaults and nullable fields',async()=>{
  const valid=[null,1n,'REPEATABLE-READ',0,'SYSTEM','','utf8mb4','utf8mb4',null,'utf8mb4_0900_ai_ci']
    .map(value=>typeof value==='string'?Buffer.from(value):value);
  const signal=new AbortController().signal;
  const options={signal,timeoutMs:50};
  const session={info:{engine:'mysql'},query:async(sql,parameters,operation)=>{
    assert.match(sql,/SELECT CAST\(CONVERT\(DATABASE\(\) USING utf8mb4\) AS BINARY\), @@session\.autocommit/);
    assert.deepEqual(parameters,[]);
    assert.equal(operation,options);
    return {rowValues:[valid],status:3};
  }};
  const state=await readMysqlSessionState(session,options);
  assert.deepEqual(state,{schema:null,autocommit:true,inTransaction:true,defaultTransactionIsolation:'REPEATABLE-READ',
    defaultTransactionReadOnly:false,timeZone:'SYSTEM',sqlMode:'',characterSetClient:'utf8mb4',
    characterSetConnection:'utf8mb4',characterSetResults:null,collationConnection:'utf8mb4_0900_ai_ci'});
  assert.ok(Object.isFrozen(state));
  await assert.rejects(readMysqlSessionState({info:{engine:'other'}}),e=>e.code==='UNSUPPORTED_ENGINE');
  for(const result of [{rowValues:[valid],status:undefined},{rowValues:[valid,valid],status:2},
    {rowValues:[[null,2,...valid.slice(2)]],status:2}]){
    await assert.rejects(readMysqlSessionState({...session,query:async()=>result}),e=>e.code==='PROTOCOL_ERROR');
  }
});

live('session state observes direct SQL changes even with trackers disabled',async()=>{
  const db=await connectDatabase(target);
  try{
    await db.queryText("SET SESSION session_track_system_variables='', session_track_schema=OFF");
    await db.queryText("SET SESSION time_zone='+05:30', sql_mode='', character_set_results=NULL");
    const state=await readMysqlSessionState(db);
    assert.equal(state.schema,'nublox_test');
    assert.equal(state.timeZone,'+05:30');
    assert.equal(state.sqlMode,'');
    assert.equal(state.characterSetResults,null);
    await db.queryText('START TRANSACTION');
    assert.equal((await readMysqlSessionState(db)).inTransaction,true);
    await db.queryText('ROLLBACK AND NO CHAIN NO RELEASE');
    assert.equal((await readMysqlSessionState(db)).inTransaction,false);
  }finally{await db.close();}
});

live('session state retains Unicode schema names under alternate result encodings',async()=>{
  const db=await connectDatabase(target);
  try{
    await db.queryText('CREATE DATABASE `nublox_state_会話`');
    try{
      await db.queryText('USE `nublox_state_会話`');
      for(const encoding of ['binary','latin1']){
        await db.queryText(`SET SESSION character_set_results='${encoding}'`);
        const state=await readMysqlSessionState(db);
        assert.equal(state.schema,'nublox_state_会話');
        assert.equal(state.characterSetResults,encoding);
      }
    }finally{
      await db.queryText('DROP DATABASE `nublox_state_会話`');
    }
  }finally{await db.close();}
});

live('session state follows server reset on the same pooled connection',async()=>{
  const pool=createDatabasePool(target,{maxConnections:1});
  try{
    let original;
    let originalId;
    await pool.withConnection(async db=>{
      original=await readMysqlSessionState(db);
      originalId=(await db.query('SELECT CONNECTION_ID()')).rowValues[0][0];
      const alteredZone=original.timeZone==='+05:30'?'-03:00':'+05:30';
      await db.query('SET SESSION time_zone=?',[alteredZone]);
      assert.equal((await readMysqlSessionState(db)).timeZone,alteredZone);
    });
    await pool.withConnection(async db=>{
      assert.equal((await db.query('SELECT CONNECTION_ID()')).rowValues[0][0],originalId);
      const reset=await readMysqlSessionState(db);
      assert.equal(reset.timeZone,original.timeZone);
      assert.equal(reset.inTransaction,false);
    });
  }finally{await pool.close();}
});
