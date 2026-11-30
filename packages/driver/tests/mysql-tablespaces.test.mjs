import assert from 'node:assert/strict';
import {test} from 'node:test';
import {connectDatabase,listMysqlInnoDbTablespaces} from '../dist/index.js';

test('tablespace inventory preserves unsigned sizes and never requests storage paths',async()=>{
 const calls=[];
 const size=18446744073709551615n;
 const row=[0,'app/items','Single','Compressed','N','normal',16384,8192,size,null]
  .map(value=>typeof value==='string'?Buffer.from(value):value);
 let rows=[row];
 const session={info:{engine:'mysql'},query:async(...args)=>{calls.push(args);return {rowValues:rows};}};
 const page=await listMysqlInnoDbTablespaces(session,{limit:1,timeoutMs:400});
 assert.deepEqual(calls[0][1],[2,0]);
 assert.equal(calls[0][2].timeoutMs,400);
 assert.doesNotMatch(calls[0][0],/PATH|INNODB_DATAFILES/);
 assert.deepEqual(page,{tablespaces:[{id:0,name:'app/items',type:'Single',rowFormat:'Compressed',
  pageSizeBytes:16384,compressedPageSizeBytes:8192,fileSizeBytes:size,allocatedSizeBytes:null,
  encrypted:false,state:'normal'}],nextOffset:null});
 rows=[row.map((value,index)=>index===8?size+1n:value)];
 await assert.rejects(listMysqlInnoDbTablespaces(session),e=>e.code==='PROTOCOL_ERROR');
});

const live=process.env.NUBLOX_LIVE_MYSQL==='1'?test:test.skip;
live('MySQL InnoDB compressed partition tablespaces retain native page and size metadata',async()=>{
 const db=await connectDatabase({engine:'mysql',host:'127.0.0.1',port:Number(process.env.MYSQL_PORT||3306),
  user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
  database:'nublox_test',security:'isolated-local'});
 const schema='nbx_catalogue_spaces';
 let created=false;
 try{
  await db.queryText('CREATE DATABASE nbx_catalogue_spaces');
  created=true;
  await db.queryText('CREATE TABLE nbx_catalogue_spaces.items (id INT PRIMARY KEY) ENGINE=InnoDB ROW_FORMAT=COMPRESSED KEY_BLOCK_SIZE=8 PARTITION BY HASH(id) PARTITIONS 2');
  const expected=(await db.query('SELECT SPACE, NAME, PAGE_SIZE, ZIP_PAGE_SIZE, FILE_SIZE, ALLOCATED_SIZE FROM INFORMATION_SCHEMA.INNODB_TABLESPACES WHERE SUBSTRING_INDEX(NAME, CHAR(47), 1)=? ORDER BY SPACE',[schema])).rowValues;
  assert.equal(expected.length,2);
  await db.queryText("SET SESSION character_set_results='binary'");
  const {tablespaces}=await listMysqlInnoDbTablespaces(db,{limit:256});
  const spaces=tablespaces.filter(space=>space.name.startsWith(schema+'/'));
  assert.deepEqual(spaces.map(space=>[space.id,space.name,space.pageSizeBytes,space.compressedPageSizeBytes,
   space.fileSizeBytes,space.allocatedSizeBytes]),expected.map(([id,name,page,zip,size,allocated])=>
   [Number(id),name,Number(page),Number(zip),BigInt(size),BigInt(allocated)]));
  assert.ok(spaces.every(space=>space.rowFormat==='Compressed'&&space.compressedPageSizeBytes===8192));
 }finally{
  try{if(created)await db.queryText('DROP DATABASE nbx_catalogue_spaces');}
  finally{await db.close();}
 }
});
