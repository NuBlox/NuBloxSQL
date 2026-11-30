import assert from 'node:assert/strict';
import {test} from 'node:test';
import {connectDatabase,listMysqlStorageEngines} from '../dist/index.js';

test('engine discovery uses bounded prepared reads and preserves unknown capabilities',async()=>{
 const calls=[];
 let rows=[['InnoDB','DEFAULT','YES','YES','YES'],['ndbcluster','NO',null,null,null]]
  .map(row=>row.map(value=>value===null?null:Buffer.from(value)));
 const session={info:{engine:'mysql'},query:async(...args)=>{calls.push(args);return {rowValues:rows};}};
 const page=await listMysqlStorageEngines(session,{limit:1,offset:20,timeoutMs:400});
 assert.deepEqual(calls[0][1],[2,20]);
 assert.equal(calls[0][2].timeoutMs,400);
 assert.deepEqual(page,{engines:[{name:'InnoDB',support:'DEFAULT',transactions:true,xa:true,savepoints:true}],nextOffset:21});
 assert.deepEqual((await listMysqlStorageEngines(session)).engines[1],
  {name:'ndbcluster',support:'NO',transactions:null,xa:null,savepoints:null});
 rows=[rows[0].map((value,i)=>i===2?Buffer.from('unexpected'):value)];
 await assert.rejects(listMysqlStorageEngines(session),e=>e.code==='PROTOCOL_ERROR');
});

const live=process.env.NUBLOX_LIVE_MYSQL==='1'?test:test.skip;
live('engine catalogue agrees with native SHOW ENGINES',async()=>{
 const db=await connectDatabase({engine:'mysql',host:'127.0.0.1',port:Number(process.env.MYSQL_PORT||3306),
  user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
  database:'nublox_test',security:'isolated-local'});
 try{
  const expected=(await db.queryText('SHOW ENGINES')).rowValues.map(([name,support,,transactions,xa,savepoints])=>
   ({name,support,transactions:transactions===null?null:transactions==='YES',
    xa:xa===null?null:xa==='YES',savepoints:savepoints===null?null:savepoints==='YES'}));
  const {engines}=await listMysqlStorageEngines(db);
  assert.deepEqual([...engines].sort((a,b)=>a.name.localeCompare(b.name)),expected.sort((a,b)=>a.name.localeCompare(b.name)));
  await db.queryText("SET SESSION character_set_results='binary'");
  assert.deepEqual((await listMysqlStorageEngines(db)).engines,engines);
 }finally{await db.close();}
});
