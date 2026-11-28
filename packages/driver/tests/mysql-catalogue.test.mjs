import {test} from 'node:test';
import assert from 'node:assert/strict';
import {listMysqlSchemas,connectDatabase,createDatabasePool} from '../dist/index.js';

const tuple=name=>[name,'utf8mb4','utf8mb4_bin'];
const fake=rows=>{
 const calls=[];
 return {calls,session:{info:{engine:'mysql'},query:async(...args)=>{
  calls.push(args);return {rowValues:rows};
 }}};
};
test('schema discovery uses fixed prepared SQL, bound pagination and immutable results',async()=>{
 const {calls,session}=fake([tuple('A'),tuple('a'),tuple('z')]);
 const signal=new AbortController().signal;
 const page=await listMysqlSchemas(session,{limit:2,offset:3,timeoutMs:500,signal});
 assert.equal(calls.length,1);
 assert.match(calls[0][0],/FROM INFORMATION_SCHEMA.SCHEMATA ORDER BY CAST\(SCHEMA_NAME AS BINARY\) LIMIT \? OFFSET \?/);
 assert.deepEqual(calls[0][1],[3,3]);
 assert.deepEqual(calls[0][2],{signal,timeoutMs:500});
 assert.deepEqual(page,{schemas:[
  {name:'A',defaultCharacterSet:'utf8mb4',defaultCollation:'utf8mb4_bin'},
  {name:'a',defaultCharacterSet:'utf8mb4',defaultCollation:'utf8mb4_bin'}
 ],nextOffset:5});
 assert.ok(Object.isFrozen(page)&&Object.isFrozen(page.schemas)&&Object.isFrozen(page.schemas[0]));
});
test('schema discovery validates page bounds before native SQL and rejects malformed results',async()=>{
 const {calls,session}=fake([]);
 for(const options of [null,[],{limit:0},{limit:257},{limit:1.5},{limit:NaN},{limit:'2'},{limit:null},
  {offset:-1},{offset:1000001},{offset:Infinity},{offset:null}]){
  await assert.rejects(listMysqlSchemas(session,options),e=>e.code==='INVALID_INPUT');
 }
 assert.equal(calls.length,0);
 await assert.rejects(listMysqlSchemas({...session,info:{engine:'other'}}),e=>e.code==='UNSUPPORTED_ENGINE');
 assert.equal(calls.length,0);
 for(const rows of [undefined,[['a',null,'x']],[['a','b']],[tuple('a'),tuple('a')],[tuple('a'),tuple('b'),tuple('c')]]){
  await assert.rejects(listMysqlSchemas(fake(rows).session,{limit:1}),e=>e.code==='PROTOCOL_ERROR');
 }
 assert.deepEqual(await listMysqlSchemas(session),{schemas:[],nextOffset:null});
 assert.deepEqual(calls[0][1],[65,0]);
 assert.equal((await listMysqlSchemas(fake([tuple('a')]).session,{limit:1})).nextOffset,null);
 await assert.rejects(listMysqlSchemas(fake([tuple('a'),tuple('b')]).session,{limit:1,offset:1000000}),e=>e.code==='RESOURCE_LIMIT');
});
test('schema discovery propagates native errors without retry',async()=>{
 const failure=Error('fixture native failure');let calls=0;
 await assert.rejects(listMysqlSchemas({info:{engine:'mysql'},query:async()=>{calls++;throw failure;}}),e=>e===failure);
 assert.equal(calls,1);
});

const live=process.env.NUBLOX_LIVE_MYSQL==='1'?test:test.skip;
const target={engine:'mysql',host:'127.0.0.1',port:Number(process.env.MYSQL_PORT||3306),
 user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
 database:'nublox_test',security:'isolated-local',timeoutMs:15000};
live('native schema pages agree with server catalogue and preserve pooled lease ownership',async()=>{
 const db=await connectDatabase(target);
 const pool=createDatabasePool(target,{maxConnections:1});
 try{
  const expected=(await db.queryText('SELECT SCHEMA_NAME, DEFAULT_CHARACTER_SET_NAME, DEFAULT_COLLATION_NAME FROM INFORMATION_SCHEMA.SCHEMATA ORDER BY CAST(SCHEMA_NAME AS BINARY)')).rowValues;
  const found=[];let offset=0;
  do{
   const page=await listMysqlSchemas(db,{limit:2,offset});
   found.push(...page.schemas.map(s=>[s.name,s.defaultCharacterSet,s.defaultCollation]));
   offset=page.nextOffset;
   assert.ok(found.length<=expected.length);
  }while(offset!==null);
  assert.deepEqual(found,expected);
  assert.ok(found.some(row=>row[0]==='nublox_test'));
  const cancelled=new AbortController();cancelled.abort();
  await assert.rejects(listMysqlSchemas(db,{signal:cancelled.signal}),e=>e.code==='CANCELLED');
  assert.equal(db.closed,false);
  let escaped;
  await pool.withConnection(async lease=>{
   escaped=lease;
   assert.deepEqual(await listMysqlSchemas(lease,{limit:2}),await listMysqlSchemas(db,{limit:2}));
  });
  await assert.rejects(listMysqlSchemas(escaped),e=>e.code==='CONNECTION_CLOSED');
 }finally{await db.close();await pool.close();}
});
