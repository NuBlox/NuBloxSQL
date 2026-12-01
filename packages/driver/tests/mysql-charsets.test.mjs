import assert from 'node:assert/strict';
import {test} from 'node:test';
import {connectDatabase,listMysqlCharacterSets,listMysqlCollations,readMysqlCharacterDefaults,listMysqlTables,listMysqlColumns} from '../dist/index.js';

test('collation discovery binds exact filters and validates native flags',async()=>{
 const calls=[];
 const row=['utf8mb4_bin','utf8mb4','','Yes','PAD SPACE',46n]
  .map(value=>typeof value==='string'?Buffer.from(value):value);
 let rows=[row];
 const session={info:{engine:'mysql'},query:async(...args)=>{calls.push(args);return {rowValues:rows};}};
 const page=await listMysqlCollations(session,{characterSet:'utf8mb4',limit:2,offset:3,timeoutMs:400});
 assert.deepEqual(calls[0][1],['utf8mb4',3,3]);
 assert.equal(calls[0][2].timeoutMs,400);
 assert.deepEqual(page,{collations:[{name:'utf8mb4_bin',characterSet:'utf8mb4',id:46,
  isDefault:false,compiled:true,padAttribute:'PAD SPACE'}],nextOffset:null});
 rows=[row.map((value,index)=>index===2?Buffer.from('unexpected'):value)];
 await assert.rejects(listMysqlCollations(session),e=>e.code==='PROTOCOL_ERROR');
 await assert.rejects(listMysqlCollations(session,{characterSet:'utf8mb4\0'}),e=>e.code==='INVALID_INPUT');
 assert.equal(calls.length,2);
});

const live=process.env.NUBLOX_LIVE_MYSQL==='1'?test:test.skip;
live('MySQL character sets and collations describe database, table and column defaults',async()=>{
 const db=await connectDatabase({engine:'mysql',host:'127.0.0.1',port:Number(process.env.MYSQL_PORT||3306),
  user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
  database:'nublox_test',security:'isolated-local'});
 let created=false;
 try{
  await db.queryText('CREATE DATABASE nbx_catalogue_character_sets CHARACTER SET latin1 COLLATE latin1_swedish_ci');
  created=true;
  await db.queryText('CREATE TABLE nbx_catalogue_character_sets.items (title VARCHAR(20) CHARACTER SET utf8mb4)');
  await db.queryText('USE nbx_catalogue_character_sets');
  await db.queryText("SET SESSION character_set_results='binary'");
  const stop=new AbortController();
  stop.abort();
  await assert.rejects(listMysqlCharacterSets(db,{signal:stop.signal}),e=>e.code==='CANCELLED');
  const defaults=await readMysqlCharacterDefaults(db);
  assert.equal(defaults.schema,'nbx_catalogue_character_sets');
  assert.equal(defaults.databaseCharacterSet,'latin1');
  assert.equal(defaults.databaseCollation,'latin1_swedish_ci');
  const table=(await listMysqlTables(db,defaults.schema)).tables[0];
  const column=(await listMysqlColumns(db,defaults.schema,'items')).columns[0];
  assert.equal(table.collation,defaults.databaseCollation);
  assert.equal(column.characterSet,'utf8mb4');
  const {characterSets}=await listMysqlCharacterSets(db,{limit:256});
  assert.equal(characterSets.find(set=>set.name==='utf8mb4').maxBytesPerCharacter,4);
  assert.equal(characterSets.find(set=>set.name==='latin1').defaultCollation,'latin1_swedish_ci');
  assert.ok(characterSets.some(set=>set.name===defaults.serverCharacterSet));
  const first=await listMysqlCollations(db,{characterSet:'utf8mb4',limit:1});
  assert.equal(first.nextOffset,1);
  const rest=await listMysqlCollations(db,{characterSet:'utf8mb4',limit:256,offset:1});
  const available=[...first.collations,...rest.collations];
  assert.ok(available.every(collation=>collation.characterSet==='utf8mb4'));
  assert.ok(available.some(collation=>collation.name===column.collation));
  assert.ok(available.some(collation=>collation.name==='utf8mb4_bin'&&collation.padAttribute==='PAD SPACE'));
  assert.equal(available.find(collation=>collation.isDefault).name,
   characterSets.find(set=>set.name==='utf8mb4').defaultCollation);
 }finally{
  try{if(created)await db.queryText('DROP DATABASE nbx_catalogue_character_sets');}
  finally{await db.close();}
 }
});
