import assert from 'node:assert/strict';
import {test} from 'node:test';
import {connectDatabase,listMysqlInnoDbTablespaces,listMysqlInnoDbTableStorage} from '../dist/index.js';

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
 rows=[row.map((value,index)=>index===9?size-1n:value)];
 const allocated=await listMysqlInnoDbTablespaces(session);
 assert.equal(allocated.tablespaces[0].fileSizeBytes,size);
 assert.equal(allocated.tablespaces[0].allocatedSizeBytes,size-1n);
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
  const expected=(await db.query('SELECT SPACE, NAME, PAGE_SIZE, ZIP_PAGE_SIZE FROM INFORMATION_SCHEMA.INNODB_TABLESPACES WHERE SUBSTRING_INDEX(NAME, CHAR(47), 1)=? ORDER BY SPACE',[schema])).rowValues;
  assert.equal(expected.length,2);
  await db.queryText("SET SESSION character_set_results='binary'");
  // InnoDB can update disk allocation between reads. Compare sizes to the
  // rows from the same catalogue query that supplied the public result.
  const sizes=new Map();
  const observedSession={info:db.info,query:async(...args)=>{
   const result=await db.query(...args);
   for(const row of result.rowValues)sizes.set(Number(row[0]),row.slice(8,10));
   return result;
  }};
  const {tablespaces}=await listMysqlInnoDbTablespaces(observedSession,{limit:256});
  const spaces=tablespaces.filter(space=>space.name.startsWith(schema+'/'));
  assert.deepEqual(spaces.map(space=>[space.id,space.name,space.pageSizeBytes,space.compressedPageSizeBytes]),
   expected.map(([id,name,page,zip])=>[Number(id),name,Number(page),Number(zip)]));
  for(const space of spaces){
   const native=sizes.get(space.id);
   assert.equal(native.length,2);
   assert.deepEqual([space.fileSizeBytes,space.allocatedSizeBytes],
    native.map(size=>size===null?null:BigInt(size)));
  }
  assert.ok(spaces.every(space=>space.rowFormat==='Compressed'&&space.compressedPageSizeBytes===8192));
 }finally{
  try{if(created)await db.queryText('DROP DATABASE nbx_catalogue_spaces');}
  finally{await db.close();}
 }
});

test('InnoDB table storage preserves dictionary names and validates table IDs',async()=>{
 const name=Buffer.from('app/items@0020encoded#p#p0');
 const row=[18446744073709551615n,0,name,null,Buffer.from('Dynamic')];
 let rows=[row];
 const session={info:{engine:'mysql'},query:async(sql,params,options)=>{
  assert.match(sql,/LEFT JOIN INFORMATION_SCHEMA.INNODB_TABLESPACES s ON s.SPACE=t.SPACE/);
  assert.deepEqual(params,[2,0]);
  assert.equal(options.timeoutMs,100);
  return {rowValues:rows};
 }};
 const options={limit:1,timeoutMs:100};
 const result=await listMysqlInnoDbTableStorage(session,options);
 assert.deepEqual(result,{entries:[{tableId:row[0],tablespaceId:0,dictionaryName:name.toString(),
  tablespaceName:null,rowFormat:'Dynamic'}],nextOffset:null});
 assert.ok(Object.isFrozen(result.entries[0]));
 rows=[row,row];
 await assert.rejects(listMysqlInnoDbTableStorage(session,options),e=>e.code==='PROTOCOL_ERROR');
});

live('MySQL table storage links shared spaces and subpartitions to their native IDs',async()=>{
 const db=await connectDatabase({engine:'mysql',host:'127.0.0.1',port:Number(process.env.MYSQL_PORT||3306),
  user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
  database:'nublox_test',security:'isolated-local'});
 let createdSchema=false;
 let createdSpace=false;
 try{
  await db.queryText('CREATE DATABASE nbx_catalogue_storage');
  createdSchema=true;
  await db.queryText("CREATE TABLESPACE nbx_catalogue_storage ADD DATAFILE 'nbx_catalogue_storage.ibd' ENGINE=InnoDB");
  createdSpace=true;
  await db.queryText('CREATE TABLE nbx_catalogue_storage.`items 测` (id INT PRIMARY KEY) ENGINE=InnoDB TABLESPACE nbx_catalogue_storage');
  await db.queryText('CREATE TABLE nbx_catalogue_storage.parts (id INT PRIMARY KEY) ENGINE=InnoDB PARTITION BY RANGE(id) SUBPARTITION BY HASH(id) SUBPARTITIONS 2 (PARTITION p0 VALUES LESS THAN MAXVALUE)');
  await db.queryText("SET SESSION character_set_results='binary'");
  const found=[];
  let offset=0;
  do {
   const page=await listMysqlInnoDbTableStorage(db,{limit:8,offset});
   found.push(...page.entries.filter(entry=>entry.dictionaryName.startsWith('nbx_catalogue_storage/')));
   offset=page.nextOffset;
  } while(offset!==null);
  assert.equal(found.length,3);
  const [shared,...parts]=found;
  assert.match(shared.dictionaryName,/^nbx_catalogue_storage\/items@0020/);
  assert.equal(shared.tablespaceName,'nbx_catalogue_storage');
  assert.equal(shared.rowFormat,'Dynamic');
  assert.ok(parts.every(part=>part.dictionaryName.includes('#sp#')&&part.tablespaceName===part.dictionaryName));
  assert.equal(new Set(found.map(entry=>entry.tablespaceId)).size,3);
 }finally{
  try {
   if(createdSchema)await db.queryText('DROP DATABASE nbx_catalogue_storage');
   if(createdSpace)await db.queryText('DROP TABLESPACE nbx_catalogue_storage');
  } finally{await db.close();}
 }
});
