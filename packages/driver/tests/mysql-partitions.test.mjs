import assert from 'node:assert/strict';
import {test} from 'node:test';
import {connectDatabase,listMysqlPartitions} from '../dist/index.js';

test('partition inventory binds exact table scope and validates composite order',async()=>{
 const calls=[];
 const first=['app','items','p0','RANGE','`id`','10','p0sp0','HASH','`id`',1n,1n]
  .map(value=>typeof value==='string'?Buffer.from(value):value);
 const second=first.map((value,index)=>index===6?Buffer.from('p0sp1'):index===10?2n:value);
 let rows=[first,second];
 const session={info:{engine:'mysql'},query:async(...args)=>{
  calls.push(args);
  return {rowValues:rows};
 }};
 const page=await listMysqlPartitions(session,'app','items',{limit:1,offset:4,timeoutMs:400});
 assert.deepEqual(calls[0][1],['app','items',2,4]);
 assert.equal(calls[0][2].timeoutMs,400);
 assert.match(calls[0][0],/PARTITION_NAME IS NOT NULL/);
 assert.deepEqual(page,{partitions:[{schema:'app',table:'items',name:'p0',method:'RANGE',
  ordinalPosition:1,expression:'`id`',description:'10',
  subpartition:{name:'p0sp0',ordinalPosition:1,method:'HASH',expression:'`id`'}}],nextOffset:5});
 assert.ok(Object.isFrozen(page.partitions[0].subpartition));
 for(const invalid of [[second,first],[first.map((value,index)=>index===10?null:value)]]){
  rows=invalid;
  await assert.rejects(listMysqlPartitions(session,'app','items'),e=>e.code==='PROTOCOL_ERROR');
 }
});

const live=process.env.NUBLOX_LIVE_MYSQL==='1'?test:test.skip;
live('MySQL partition inventory preserves range details and subpartition order across pages',async()=>{
 const db=await connectDatabase({
  engine:'mysql',host:'127.0.0.1',port:Number(process.env.MYSQL_PORT||3306),
  user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
  database:'nublox_test',security:'isolated-local'
 });
 let created=false;
 const schema='nbx_catalogue_partitions';
 try{
  await db.queryText('CREATE DATABASE nbx_catalogue_partitions');
  created=true;
  await db.queryText('CREATE TABLE nbx_catalogue_partitions.items (id INT PRIMARY KEY) PARTITION BY RANGE (id) SUBPARTITION BY HASH (id) SUBPARTITIONS 2 (PARTITION p0 VALUES LESS THAN (10), PARTITION p1 VALUES LESS THAN MAXVALUE)');
  await db.queryText('CREATE TABLE nbx_catalogue_partitions.ordinary (id INT PRIMARY KEY)');
  await db.queryText("SET SESSION character_set_results='binary'");
  const first=await listMysqlPartitions(db,schema,'items',{limit:1});
  const second=await listMysqlPartitions(db,schema,'items',{offset:first.nextOffset});
  const declarations=[...first.partitions,...second.partitions];
  assert.deepEqual(declarations.map(p=>[p.name,p.ordinalPosition,p.method,p.description,p.subpartition.ordinalPosition,p.subpartition.method]),
   [['p0',1,'RANGE','10',1,'HASH'],['p0',1,'RANGE','10',2,'HASH'],
    ['p1',2,'RANGE','MAXVALUE',1,'HASH'],['p1',2,'RANGE','MAXVALUE',2,'HASH']]);
  assert.equal(second.nextOffset,null);
  assert.deepEqual(await listMysqlPartitions(db,schema,'ordinary'),{partitions:[],nextOffset:null});
  assert.deepEqual(await listMysqlPartitions(db,schema,'missing'),{partitions:[],nextOffset:null});
 }finally{
  try{if(created)await db.queryText('DROP DATABASE nbx_catalogue_partitions');}
  finally{await db.close();}
 }
});
