import assert from 'node:assert/strict';
import {test} from 'node:test';
import {connectDatabase,createDatabasePool,getMysqlObjectDefinition,readMysqlSessionState} from '../dist/index.js';

test('object definitions validate kind, identifiers and result shape before returning SQL',async()=>{
 const calls=[];
 const result={columns:[{name:'Table'},{name:'Create Table'}],rowValues:[['t','CREATE TABLE definition']]};
 const session={info:{engine:'mysql'},queryText:async(...args)=>{calls.push(args);return result;}};
 const expected={kind:'table',schema:'a`b',name:'t`name'};
 const definition=await getMysqlObjectDefinition(session,expected,{timeoutMs:500});
 assert.equal(calls[0][0],'SHOW CREATE TABLE `a``b`.`t``name`');
 assert.equal(calls[0][1].timeoutMs,500);
 assert.deepEqual(definition,{object:expected,definition:'CREATE TABLE definition'});
 assert.ok(Object.isFrozen(definition.object));
 for(const input of [{...expected,kind:'USER'}, {...expected,name:'bad\0name'},{...expected,name:'😺'},
  {...expected,name:'x'.repeat(65)},{...expected,schema:''}]){
  await assert.rejects(getMysqlObjectDefinition(session,input),e=>e.code==='INVALID_INPUT');
 }
 assert.equal(calls.length,1);
 result.columns[1].name='Create View';
 await assert.rejects(getMysqlObjectDefinition(session,expected),e=>e.code==='INVALID_INPUT');
});

const live=process.env.NUBLOX_LIVE_MYSQL==='1'?test:test.skip;
const target={engine:'mysql',host:'127.0.0.1',port:Number(process.env.MYSQL_PORT||3306),
 user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
 database:'nublox_test',security:'isolated-local'};

live('all native SHOW CREATE forms preserve definition text and restore result encoding',async()=>{
 const db=await connectDatabase(target);
 const schema='nbx_object_definitions';
 let created=false;
 try{
  await db.queryText('CREATE DATABASE nbx_object_definitions');
  created=true;
  await db.queryText("SET SESSION sql_mode='ANSI_QUOTES,NO_BACKSLASH_ESCAPES'");
  await db.queryText("CREATE TABLE nbx_object_definitions.`会``話` (id INT PRIMARY KEY COMMENT '会話')");
  await db.queryText('CREATE VIEW nbx_object_definitions.v AS SELECT id FROM nbx_object_definitions.`会``話`');
  await db.queryText("CREATE PROCEDURE nbx_object_definitions.p() SELECT '会話'");
  await db.queryText('CREATE FUNCTION nbx_object_definitions.f() RETURNS INT DETERMINISTIC NO SQL RETURN 1');
  await db.queryText('CREATE TRIGGER nbx_object_definitions.tr BEFORE INSERT ON nbx_object_definitions.`会``話` FOR EACH ROW SET NEW.id=NEW.id');
  await db.queryText('CREATE EVENT nbx_object_definitions.ev ON SCHEDULE AT CURRENT_TIMESTAMP + INTERVAL 1 DAY DISABLE DO SELECT 1');
  const objects=[
   [{kind:'database',schema},'DATABASE nbx_object_definitions',1],
   [{kind:'table',schema,name:'会`話'},'TABLE nbx_object_definitions.`会``話`',1],
   [{kind:'view',schema,name:'v'},'VIEW nbx_object_definitions.v',1],
   [{kind:'procedure',schema,name:'p'},'PROCEDURE nbx_object_definitions.p',2],
   [{kind:'function',schema,name:'f'},'FUNCTION nbx_object_definitions.f',2],
   [{kind:'trigger',schema,name:'tr'},'TRIGGER nbx_object_definitions.tr',2],
   [{kind:'event',schema,name:'ev'},'EVENT nbx_object_definitions.ev',3]
  ];
  await db.queryText('SET SESSION character_set_results=utf8mb4');
  const expected=[];
  for(const [,statement,position] of objects)
   expected.push((await db.queryText('SHOW CREATE '+statement)).rowValues[0][position]);
  assert.match(expected[1],/COMMENT '会話'/u);
  for(const setting of ['latin1','binary',null]){
   await db.queryText('SET SESSION character_set_results='+(setting??'NULL'));
   for(const [index,[object]] of objects.entries()){
    assert.deepEqual(await getMysqlObjectDefinition(db,object),{object,definition:expected[index]});
    assert.equal((await readMysqlSessionState(db)).characterSetResults,setting);
   }
   await assert.rejects(getMysqlObjectDefinition(db,{kind:'table',schema,name:'missing'}),
    error=>error.code==='DATABASE_ERROR');
   assert.equal((await readMysqlSessionState(db)).characterSetResults,setting);
  }
 }finally{
  try{if(created)await db.queryText('DROP DATABASE nbx_object_definitions');}
  finally{await db.close();}
 }
});

live('definition reads preserve native pooled lease ownership and restore alternate request encodings',async()=>{
 const pool=createDatabasePool(target,{maxConnections:1});
 const identity={kind:'database',schema:'nublox_test'};
 try{
  let escaped;
  await pool.withConnection(async lease=>{
   escaped=lease;
   assert.match((await getMysqlObjectDefinition(lease,identity)).definition,/CREATE DATABASE/u);
   await lease.queryText('SET NAMES latin1');
   const before=await readMysqlSessionState(lease);
   assert.match((await getMysqlObjectDefinition(lease,identity)).definition,/CREATE DATABASE/u);
   assert.deepEqual(await readMysqlSessionState(lease),before);
   assert.equal(lease.closed,false);
  });
  await assert.rejects(getMysqlObjectDefinition(escaped,identity),e=>e.code==='CONNECTION_CLOSED');
 }finally{await pool.close();}
});
