import assert from 'node:assert/strict';
import {test} from 'node:test';
import {connectDatabase,listMysqlTriggers} from '../dist/index.js';

test('trigger inventory binds exact scope, validates metadata and stays paginated',async()=>{
 const calls=[];
 const first=['app','first','app','items','INSERT','BEFORE',1n].map(value=>
  typeof value==='string'?Buffer.from(value):value);
 const second=first.map((value,index)=>index===1?Buffer.from('second'):index===6?2n:value);
 let rows=[first,second];
 const session={info:{engine:'mysql'},query:async(...args)=>{
  calls.push(args);
  return {rowValues:rows};
 }};
 const page=await listMysqlTriggers(session,'app',{limit:1,offset:5,timeoutMs:400});
 assert.deepEqual(calls[0][1],['app',2,5]);
 assert.equal(calls[0][2].timeoutMs,400);
 assert.doesNotMatch(calls[0][0],/ACTION_STATEMENT/);
 assert.deepEqual(page,{triggers:[{schema:'app',name:'first',tableSchema:'app',tableName:'items',
  event:'INSERT',timing:'BEFORE',actionOrder:1}],nextOffset:6});
 assert.ok(Object.isFrozen(page.triggers[0]));
 for(const invalid of [[first,first],[first.map((value,index)=>index===6?0:value)]]){
  rows=invalid;
  await assert.rejects(listMysqlTriggers(session,'app'),e=>e.code==='PROTOCOL_ERROR');
 }
 await assert.rejects(listMysqlTriggers(session,'app',{limit:0}),e=>e.code==='INVALID_INPUT');
});

const live=process.env.NUBLOX_LIVE_MYSQL==='1'?test:test.skip;
live('MySQL triggers preserve activation order and Unicode names under binary results',async()=>{
 const db=await connectDatabase({
  engine:'mysql',host:'127.0.0.1',port:Number(process.env.MYSQL_PORT||3306),
  user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
  database:'nublox_test',security:'isolated-local'
 });
 let created=false;
 const schema='nbx_catalogue_triggers';
 try{
  await db.queryText('CREATE DATABASE nbx_catalogue_triggers');
  created=true;
  await db.queryText('CREATE TABLE nbx_catalogue_triggers.items (id INT PRIMARY KEY, marker INT)');
  await db.queryText('CREATE TRIGGER nbx_catalogue_triggers.z_last BEFORE INSERT ON nbx_catalogue_triggers.items FOR EACH ROW SET NEW.marker=2');
  await db.queryText('CREATE TRIGGER nbx_catalogue_triggers.`a_会話` BEFORE INSERT ON nbx_catalogue_triggers.items FOR EACH ROW PRECEDES z_last SET NEW.marker=1');
  await db.queryText("SET SESSION character_set_results='binary'");
  const first=await listMysqlTriggers(db,schema,{limit:1});
  assert.deepEqual(first.triggers,[{schema,name:'a_会話',tableSchema:schema,tableName:'items',
   event:'INSERT',timing:'BEFORE',actionOrder:1}]);
  const second=await listMysqlTriggers(db,schema,{offset:first.nextOffset});
  assert.deepEqual(second.triggers.map(t=>[t.name,t.actionOrder]),[['z_last',2]]);
  assert.equal(second.nextOffset,null);
  assert.deepEqual(await listMysqlTriggers(db,'nbx_catalogue_triggers_absent'),{triggers:[],nextOffset:null});
  await db.queryText('INSERT INTO nbx_catalogue_triggers.items (id) VALUES (1)');
  assert.deepEqual((await db.query('SELECT marker FROM nbx_catalogue_triggers.items')).rowValues,[[2]]);
 }finally{
  try{if(created)await db.queryText('DROP DATABASE nbx_catalogue_triggers');}
  finally{await db.close();}
 }
});
