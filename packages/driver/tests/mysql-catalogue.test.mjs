import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {listMysqlSchemas,listMysqlTables,listMysqlColumns,getMysqlSpatialReferenceSystem,listMysqlSpatialReferenceSystems,connectDatabase,createDatabasePool} from '../dist/index.js';

const catalogueWireRow=row=>row.map(value=>typeof value==='string'?Buffer.from(value):value);
const tuple=name=>catalogueWireRow([name,'utf8mb4','utf8mb4_bin']);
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
 for(const rows of [undefined,[catalogueWireRow(['a',null,'x'])],[[Buffer.from('a'),Buffer.from('b')]],
  [tuple(Buffer.from([0xff]))],[tuple('a'),tuple('a')],[tuple('a'),tuple('b'),tuple('c')]]){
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
const tlsCatalogue=process.env.NUBLOX_LIVE_MYSQL_TLS==='1';
const liveCatalogueProfile=tlsCatalogue||process.env.NUBLOX_LIVE_MYSQL==='1'?test:test.skip;
const catalogueTarget=()=>tlsCatalogue?{...target,port:Number(process.env.MYSQL_TLS_PORT||3307),
 security:'verified-tls',serverName:'localhost',ca:readFileSync(process.env.NUBLOX_TLS_CA_FILE,'utf8')}:target;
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

const table=(name,type='BASE TABLE',engine='InnoDB',collation='utf8mb4_bin')=>
 ['app',name,type,engine,collation,engine===null?null:'Dynamic'].map(value=>typeof value==='string'?Buffer.from(value):value);
test('table discovery binds exact schema and pagination, preserves nullable view metadata',async()=>{
 const {session,calls}=fake([table('a'),table('b','VIEW',null,null),table('c')]);
 const page=await listMysqlTables(session,'app',{limit:2,offset:4});
 assert.deepEqual(calls[0][1],['app',3,4]);
 assert.match(calls[0][0],/WHERE CAST\(TABLE_SCHEMA AS BINARY\)=CAST\(\? AS BINARY\)/);
 assert.deepEqual(page,{tables:[
  {schema:'app',name:'a',type:'BASE TABLE',engine:'InnoDB',collation:'utf8mb4_bin',rowFormat:'Dynamic'},
  {schema:'app',name:'b',type:'VIEW',engine:null,collation:null,rowFormat:null}
 ],nextOffset:6});
 assert.ok(Object.isFrozen(page)&&Object.isFrozen(page.tables)&&Object.isFrozen(page.tables[1]));
 const hostile="app' OR 1=1 --";
 const empty=fake([]);
 assert.deepEqual(await listMysqlTables(empty.session,hostile),{tables:[],nextOffset:null});
 assert.equal(empty.calls[0][0],calls[0][0]);
 assert.deepEqual(empty.calls[0][1],[hostile,65,0]);
});
test('table discovery rejects invalid bounds, unexpected schema and malformed results',async()=>{
 const {session,calls}=fake([]);
 for(const schema of ['',null,42,'a'.repeat(65),'a\0b'])
  await assert.rejects(listMysqlTables(session,schema),e=>e.code==='INVALID_INPUT');
 for(const options of [null,[],{limit:0},{limit:257},{offset:-1},{offset:1000001}])
  await assert.rejects(listMysqlTables(session,'app',options),e=>e.code==='INVALID_INPUT');
 assert.equal(calls.length,0);
 for(const rows of [undefined,[['other','x','BASE TABLE','InnoDB',null]],
  [table('a'),table('a')],[table('a','')],[table('a','VIEW',42,null)],[['app','a']]]){
  await assert.rejects(listMysqlTables(fake(rows).session,'app'),e=>e.code==='PROTOCOL_ERROR');
 }
 assert.equal((await listMysqlTables(fake([table('a','FUTURE KIND',null,null)]).session,'app')).tables[0].type,'FUTURE KIND');
 await assert.rejects(listMysqlTables(fake([table('a'),table('b')]).session,'app',{limit:1,offset:1000000}),e=>e.code==='RESOURCE_LIMIT');
});
test('table storage statistics preserve unsigned integers, nulls and pagination',async()=>{
 const {session,calls}=fake([
  [...table('a'),Buffer.from('Inventory'),3n,0xffff_ffff_ffff_ffffn,4096,0n],
  [...table('b','VIEW',null,null),Buffer.from('VIEW'),null,null,null,null],
  [...table('c'),Buffer.alloc(0),0n,0n,0n,0n]
 ]);
 const page=await listMysqlTables(session,'app',{includeComments:true,includeStorageStats:true,limit:2,offset:3});
 assert.deepEqual(calls[0][1],['app',3,3]);
 assert.match(calls[0][0],/TABLE_COMMENT USING utf8mb4\) AS BINARY\), TABLE_ROWS, DATA_LENGTH, INDEX_LENGTH, DATA_FREE FROM/);
 assert.equal(page.nextOffset,5);
 assert.deepEqual(page.tables.map(entry=>[entry.comment,entry.storageStats]),[
  ['Inventory',{rowCountEstimate:3n,dataLengthBytes:0xffff_ffff_ffff_ffffn,indexLengthBytes:4096n,dataFreeBytes:0n}],
  ['VIEW',{rowCountEstimate:null,dataLengthBytes:null,indexLengthBytes:null,dataFreeBytes:null}]
 ]);
 assert.ok(Object.isFrozen(page.tables[0].storageStats));
 const storageOnly=fake([[...table('a'),0n,0n,0n,0n]]);
 assert.equal(Object.hasOwn((await listMysqlTables(storageOnly.session,'app',
  {includeStorageStats:true})).tables[0],'comment'),false);
 assert.doesNotMatch(storageOnly.calls[0][0],/TABLE_COMMENT/);
 const plain=fake([table('a')]);
 assert.equal(Object.hasOwn((await listMysqlTables(plain.session,'app')).tables[0],'storageStats'),false);
 assert.doesNotMatch(plain.calls[0][0],/TABLE_ROWS|DATA_LENGTH|INDEX_LENGTH|DATA_FREE/);
});

test('table storage statistics reject invalid options and malformed counters',async()=>{
 const {session,calls}=fake([]);
 await assert.rejects(listMysqlTables(session,'app',{includeStorageStats:1}),{code:'INVALID_INPUT'});
 assert.equal(calls.length,0);
 const base=table('a');
 for(const row of [base,[...base,0n,0n,0n],...[undefined,-1n,2n**64n,2**53,1.25,'1']
   .map(value=>[...base,null,value,0n,0n])])
  await assert.rejects(listMysqlTables(fake([row]).session,'app',{includeStorageStats:true}),{code:'PROTOCOL_ERROR'});
});

live('native table pages preserve table and view identity, engine and collation',async()=>{
 const db=await connectDatabase(target);
 const pool=createDatabasePool(target,{maxConnections:1});
 const schema='nbx_catalogue_tables';
 let created=false;
 try{
  await db.queryText('CREATE DATABASE nbx_catalogue_tables CHARACTER SET utf8mb4 COLLATE utf8mb4_bin');
  created=true;
  await db.queryText('CREATE TABLE nbx_catalogue_tables.a (id INT PRIMARY KEY) ENGINE=InnoDB ROW_FORMAT=COMPACT');
  await db.queryText('CREATE TABLE nbx_catalogue_tables.`b space` (id INT) ENGINE=InnoDB ROW_FORMAT=DYNAMIC');
  await db.queryText('CREATE VIEW nbx_catalogue_tables.v AS SELECT id FROM nbx_catalogue_tables.a');
  await db.queryText('CREATE TEMPORARY TABLE nbx_catalogue_tables.temp_only (id INT)');
  const first=await listMysqlTables(db,schema,{limit:2});
  const last=await listMysqlTables(db,schema,{limit:2,offset:first.nextOffset});
  assert.equal(first.nextOffset,2);
  assert.equal(last.nextOffset,null);
  assert.deepEqual(first.tables.map(table=>table.rowFormat),['Compact','Dynamic']);
  await db.queryText("SET SESSION character_set_results='binary'");
  assert.deepEqual(await listMysqlTables(db,schema,{limit:2}),first);
  await db.queryText("SET SESSION character_set_results='utf8mb4'");
  assert.deepEqual([...first.tables,...last.tables].map(x=>[x.name,x.type]),
   (await db.queryText('SHOW FULL TABLES FROM nbx_catalogue_tables')).rowValues);
  assert.deepEqual(first.tables.map(x=>[x.name,x.engine,x.collation]),
   [['a','InnoDB','utf8mb4_bin'],['b space','InnoDB','utf8mb4_bin']]);
  assert.deepEqual(last.tables,[{schema,name:'v',type:'VIEW',engine:null,collation:null,rowFormat:null}]);
  assert.deepEqual(await listMysqlTables(db,"nbx_catalogue_tables' OR 1=1 --"),{tables:[],nextOffset:null});
  let escaped;
  await pool.withConnection(async lease=>{
   escaped=lease;
   assert.deepEqual(await listMysqlTables(lease,schema,{limit:2}),first);
  });
  await assert.rejects(listMysqlTables(escaped,schema),e=>e.code==='CONNECTION_CLOSED');
 }finally{
  try{if(created)await db.queryText('DROP DATABASE nbx_catalogue_tables');}
  finally{await db.close();await pool.close();}
 }
});

const col=(name,ordinal,extra='',expression='',srs=null,defaultText=null)=>
 [...catalogueWireRow(['app','items',name,srs===null?'int':'point',
  srs===null?'int unsigned':'point','NO',null,null,extra,expression,defaultText,ordinal]),srs];
test('table and column comment projections are opt-in and preserve native text',async()=>{
 const tables=fake([
  [...table('a'),Buffer.from('  Épicerie 東京  ')],
  [...table('v','VIEW',null,null),Buffer.from('VIEW')],
  [...table('x'),null]
 ]);
 const columns=fake([
  [...col('id',1),Buffer.alloc(0)],
  [...col('label',2),Buffer.from('  Résumé 東京  ')]
 ]);
 const tablePage=await listMysqlTables(tables.session,'app',{includeComments:true});
 const columnPage=await listMysqlColumns(columns.session,'app','items',{includeComments:true});
 assert.deepEqual(tablePage.tables.map(entry=>entry.comment),['  Épicerie 東京  ','VIEW',null]);
 assert.deepEqual(columnPage.columns.map(entry=>entry.comment),['','  Résumé 東京  ']);
 assert.match(tables.calls[0][0],/CAST\(CONVERT\(TABLE_COMMENT USING utf8mb4\) AS BINARY\)/);
 assert.match(columns.calls[0][0],/CAST\(CONVERT\(COLUMN_COMMENT USING utf8mb4\) AS BINARY\)/);
 const plainTables=fake([table('a')]);
 const plainColumns=fake([col('id',1)]);
 assert.equal(Object.hasOwn((await listMysqlTables(plainTables.session,'app')).tables[0],'comment'),false);
 assert.equal(Object.hasOwn((await listMysqlColumns(plainColumns.session,'app','items',
  {includeComments:false})).columns[0],'comment'),false);
 assert.doesNotMatch(plainTables.calls[0][0],/TABLE_COMMENT/);
 assert.doesNotMatch(plainColumns.calls[0][0],/COLUMN_COMMENT/);
});

test('catalogue comment requests validate the option and native reply',async()=>{
 const {session,calls}=fake([]);
 await assert.rejects(listMysqlTables(session,'app',{includeComments:'true'}),{code:'INVALID_INPUT'});
 await assert.rejects(listMysqlColumns(session,'app','items',{includeComments:null}),{code:'INVALID_INPUT'});
 assert.equal(calls.length,0);
 for(const row of [table('a'),[...table('a'),'text'],[...table('a'),Buffer.from([0xff])]])
  await assert.rejects(listMysqlTables(fake([row]).session,'app',{includeComments:true}),{code:'PROTOCOL_ERROR'});
 for(const row of [col('id',1),[...col('id',1),null],[...col('id',1),Buffer.from([0xff])]])
  await assert.rejects(listMysqlColumns(fake([row]).session,'app','items',{includeComments:true}),{code:'PROTOCOL_ERROR'});
});

test('column discovery binds exact names, preserves type and ordinal gaps',async()=>{
 const {session,calls}=fake([col('a',1n),col('c',3n),col('d',4n)]);
 const page=await listMysqlColumns(session,'app','items',{limit:2,offset:1});
 assert.deepEqual(calls[0][1],['app','items',3,1]);
 assert.deepEqual(page.columns.map(c=>[c.name,c.ordinalPosition,c.columnType,c.nullable]),[['a',1,'int unsigned',false],['c',3,'int unsigned',false]]);
 assert.equal(page.nextOffset,3);
 assert.ok(Object.isFrozen(page)&&Object.isFrozen(page.columns)&&Object.isFrozen(page.columns[0]));
 const empty=fake([]);
 await listMysqlColumns(empty.session,'app',"x' OR 1=1 --");
 assert.equal(empty.calls[0][0],calls[0][0]);
 assert.deepEqual(empty.calls[0][1],['app',"x' OR 1=1 --",65,0]);
 for(const rows of [[col('a',0)],[col('a',2),col('b',1)],[col('a',1),col('a',2)],
  [col('a',9007199254740992n)],[col('a',1,'VIRTUAL GENERATED')],[col('a',1,'','1')]])
  await assert.rejects(listMysqlColumns(fake(rows).session,'app','items'),e=>e.code==='PROTOCOL_ERROR');
 await assert.rejects(listMysqlColumns(session,'app',''),e=>e.code==='INVALID_INPUT');
 await assert.rejects(listMysqlColumns(session,'app','items',{limit:0}),e=>e.code==='INVALID_INPUT');
 assert.equal(calls.length,1);
});
test('column discovery preserves unsigned spatial reference IDs and omits absent declarations',async()=>{
 const {session,calls}=fake([col('id',1),col('cartesian',2,'','',0n),
  col('geographic',3,'','',4326),col('upper_bound',4,'','',4294967295n)]);
 const page=await listMysqlColumns(session,'app','items');
 assert.match(calls[0][0],/ORDINAL_POSITION, SRS_ID FROM INFORMATION_SCHEMA\.COLUMNS/);
 assert.equal(Object.hasOwn(page.columns[0],'spatialReferenceSystemId'),false);
 assert.deepEqual(page.columns.slice(1).map(column=>column.spatialReferenceSystemId),[0,4326,4294967295]);
 for(const srs of [-1,4294967296n,1.5,'4326',false]){
  const {session:malformed}=fake([col('position',1,'','',srs)]);
  await assert.rejects(listMysqlColumns(malformed,'app','items'),{
   code:'PROTOCOL_ERROR',message:'Invalid MySQL column spatial reference system ID'
  });
 }
});
test('column discovery preserves literal and expression defaults and auto-increment',async()=>{
 const {session,calls}=fake([col('id',1,'auto_increment'),col('label',2,'','',null,''),
  col('created',3,'DEFAULT_GENERATED on update CURRENT_TIMESTAMP(3)','',null,'CURRENT_TIMESTAMP(3)'),
  col('optional',4,'DEFAULT_GENERATED','',null,'NULL')]);
 const {columns}=await listMysqlColumns(session,'app','items');
 assert.match(calls[0][0],/CAST\(CONVERT\(COLUMN_DEFAULT USING utf8mb4\) AS BINARY\)/);
 assert.deepEqual(columns.map(c=>[c.name,c.defaultValue,c.autoIncrement]),[
  ['id',null,true],['label',{kind:'literal',value:''},false],
  ['created',{kind:'expression',value:'CURRENT_TIMESTAMP(3)'},false],
  ['optional',{kind:'expression',value:'NULL'},false]]);
 assert.ok(Object.isFrozen(columns[1].defaultValue)&&Object.isFrozen(columns[2].defaultValue));
 await assert.rejects(listMysqlColumns(fake([col('bad',1,'','',null,Buffer.from([0xff]))]).session,
  'app','items'),{code:'PROTOCOL_ERROR'});
});

test('spatial reference lookup binds the ID and validates one exact catalogue row',async()=>{
 const row=catalogueWireRow([4326n,4326n,'WGS 84','EPSG','GEOGCS["WGS 84"]','説明']);
 const {session,calls}=fake([row]);
 const options={signal:new AbortController().signal,timeoutMs:123};
 const found=await getMysqlSpatialReferenceSystem(session,4326,options);
 assert.deepEqual(found,{id:4326,name:'WGS 84',organization:'EPSG',
  organizationCoordinateSystemId:4326,definition:'GEOGCS["WGS 84"]',description:'説明'});
 assert.ok(Object.isFrozen(found));
 assert.match(calls[0][0],/ST_SPATIAL_REFERENCE_SYSTEMS WHERE SRS_ID=\? LIMIT 2$/);
 assert.deepEqual(calls[0].slice(1),[[4326],options]);
 assert.equal(await getMysqlSpatialReferenceSystem(fake([]).session,4294967295),null);
 for(const id of [-1,1.5,4294967296,'4326']){
  await assert.rejects(getMysqlSpatialReferenceSystem(session,id),{code:'INVALID_INPUT'});
 }
 for(const rows of [[row,row],[[1n,...row.slice(1)]],[[row[0],-1,...row.slice(2)]],
  [[...row.slice(0,4),null,row[5]]]]){
  await assert.rejects(getMysqlSpatialReferenceSystem(fake(rows).session,4326),
   {code:'PROTOCOL_ERROR'});
 }
 assert.equal(calls.length,1);
});

test('spatial reference inventory binds page limits and rejects ambiguous ID order',async()=>{
 const row=id=>catalogueWireRow([id,null,id===0n?'':'Example',null,'',null]);
 const {session,calls}=fake([row(0n),row(4326n),row(4294967295n)]);
 const signal=new AbortController().signal;
 const page=await listMysqlSpatialReferenceSystems(session,{limit:2,offset:0,signal,timeoutMs:500});
 assert.match(calls[0][0],/ST_SPATIAL_REFERENCE_SYSTEMS ORDER BY SRS_ID LIMIT \? OFFSET \?$/);
 assert.deepEqual(calls[0].slice(1),[[3,0],{signal,timeoutMs:500}]);
 assert.deepEqual(page.systems.map(system=>system.id),[0,4326]);
 assert.equal(page.nextOffset,2);
 assert.ok(Object.isFrozen(page)&&Object.isFrozen(page.systems)&&Object.isFrozen(page.systems[0]));
 assert.deepEqual(await listMysqlSpatialReferenceSystems(fake([]).session,{offset:100}),
  {systems:[],nextOffset:null});
 for(const rows of [[row(0n),row(0n)],[row(4326n),row(0n)],[row(0n),row(-1n)]]){
  await assert.rejects(listMysqlSpatialReferenceSystems(fake(rows).session),{code:'PROTOCOL_ERROR'});
 }
 await assert.rejects(listMysqlSpatialReferenceSystems(session,{limit:257}),{code:'INVALID_INPUT'});
 await assert.rejects(listMysqlSpatialReferenceSystems(session,{offset:1000001}),{code:'INVALID_INPUT'});
 assert.equal(calls.length,1);
});

liveCatalogueProfile('declared spatial columns preserve explicit SRID zero and geographic IDs',async()=>{
 const db=await connectDatabase(catalogueTarget());
 let created=false;
 try{
  await db.queryText('CREATE TABLE nbx_catalogue_spatial (id INT PRIMARY KEY, cartesian POINT SRID 0, geographic GEOMETRY SRID 4326, unrestricted POINT)');
  created=true;
  await db.queryText("SET SESSION character_set_results='binary'");
  const first=await listMysqlColumns(db,'nublox_test','nbx_catalogue_spatial',{limit:2});
  const last=await listMysqlColumns(db,'nublox_test','nbx_catalogue_spatial',{offset:first.nextOffset,limit:2});
  assert.equal(first.nextOffset,2);
  assert.equal(last.nextOffset,null);
  assert.deepEqual([...first.columns,...last.columns].map(column=>[column.name,column.spatialReferenceSystemId]),
   [['id',undefined],['cartesian',0],['geographic',4326],['unrestricted',undefined]]);
 }finally{
  try{if(created)await db.queryText('DROP TABLE nbx_catalogue_spatial');}
  finally{await db.close();}
 }
});

liveCatalogueProfile('spatial reference lookup preserves native zero and WGS 84 definitions',async()=>{
 const db=await connectDatabase(catalogueTarget());
 try{
  const geographic=await getMysqlSpatialReferenceSystem(db,4326);
  assert.equal(geographic.name,'WGS 84');
  assert.equal(geographic.organization,'EPSG');
  assert.equal(geographic.organizationCoordinateSystemId,4326);
  assert.match(geographic.definition,/^GEOGCS\["WGS 84"/);
  const zero=await getMysqlSpatialReferenceSystem(db,0);
  assert.deepEqual(zero,{id:0,name:'',organization:null,
   organizationCoordinateSystemId:null,definition:'',description:null});
  await db.queryText("SET SESSION character_set_results='binary'");
  assert.deepEqual(await getMysqlSpatialReferenceSystem(db,4326),geographic);
  assert.deepEqual(await getMysqlSpatialReferenceSystem(db,0),zero);
  assert.equal(await getMysqlSpatialReferenceSystem(db,4294967295),null);
 }finally{await db.close();}
});

liveCatalogueProfile('spatial reference inventory agrees with native ordering across pages',async()=>{
 const db=await connectDatabase(catalogueTarget());
 try{
  const {rowValues}=await db.query(
   'SELECT SRS_ID FROM INFORMATION_SCHEMA.ST_SPATIAL_REFERENCE_SYSTEMS ORDER BY SRS_ID LIMIT 4');
  const expected=rowValues.map(([id])=>Number(id));
  await db.queryText("SET SESSION character_set_results='binary'");
  const first=await listMysqlSpatialReferenceSystems(db,{limit:2});
  const second=await listMysqlSpatialReferenceSystems(db,{limit:2,offset:first.nextOffset});
  assert.equal(first.nextOffset,2);
  assert.equal(second.nextOffset,4);
  const systems=[...first.systems,...second.systems];
  assert.deepEqual(systems.map(system=>system.id),expected);
  assert.equal(systems[0].id,0);
  for(const system of systems)
   assert.deepEqual(system,await getMysqlSpatialReferenceSystem(db,system.id));
 }finally{await db.close();}
});

live('native declared column pages match SHOW FULL COLUMNS for table and view',async()=>{
 const db=await connectDatabase(target);
 const pool=createDatabasePool(target,{maxConnections:1});
 let created=false;
 try{
  await db.queryText('CREATE DATABASE nbx_catalogue_columns CHARACTER SET utf8mb4 COLLATE utf8mb4_bin');
  created=true;
  await db.queryText('CREATE TABLE nbx_catalogue_columns.items (id BIGINT UNSIGNED NOT NULL, label VARCHAR(40), amount DECIMAL(18,4) NOT NULL)');
  await db.queryText('CREATE VIEW nbx_catalogue_columns.v AS SELECT label FROM nbx_catalogue_columns.items');
  const first=await listMysqlColumns(db,'nbx_catalogue_columns','items',{limit:2});
  const last=await listMysqlColumns(db,'nbx_catalogue_columns','items',{offset:first.nextOffset,limit:2});
  assert.equal(first.nextOffset,2);
  assert.equal(last.nextOffset,null);
  const all=[...first.columns,...last.columns];
  const expected=(await db.queryText('SHOW FULL COLUMNS FROM nbx_catalogue_columns.items')).rowValues;
  assert.deepEqual(all.map(c=>[c.name,c.columnType,c.collation,c.nullable?'YES':'NO']),expected.map(r=>[r[0],r[1],r[2],r[3]]));
  assert.deepEqual(all.map(c=>c.ordinalPosition),[1,2,3]);
  assert.equal(all[1].characterSet,'utf8mb4');
  assert.equal((await listMysqlColumns(db,'nbx_catalogue_columns','v')).columns[0].name,'label');
  let escaped;
  await pool.withConnection(async lease=>{
   escaped=lease;
   assert.deepEqual(await listMysqlColumns(lease,'nbx_catalogue_columns','items',{limit:2}),first);
  });
  await assert.rejects(listMysqlColumns(escaped,'nbx_catalogue_columns','items'),e=>e.code==='CONNECTION_CLOSED');
 }finally{
  try{if(created)await db.queryText('DROP DATABASE nbx_catalogue_columns');}
  finally{await db.close();await pool.close();}
 }
});

live('declared columns preserve invisible and generated attributes under binary results',async()=>{
 const db=await connectDatabase(target);
 let created=false;
 const schema='nbx_catalogue_column_attributes';
 try{
  await db.queryText('CREATE DATABASE nbx_catalogue_column_attributes');
  created=true;
  await db.queryText('CREATE TABLE nbx_catalogue_column_attributes.items (id INT PRIMARY KEY, hidden INT INVISIBLE, virtual_id INT GENERATED ALWAYS AS (id+1) VIRTUAL, stored_id INT GENERATED ALWAYS AS (id*2) STORED, default_id INT DEFAULT (10+1))');
  await db.queryText("SET SESSION character_set_results='binary'");
  const {columns}=await listMysqlColumns(db,schema,'items');
  assert.deepEqual(columns.map(column=>[column.name,column.visible,column.generation?.storage??null]),
   [['id',true,null],['hidden',false,null],['virtual_id',true,'VIRTUAL'],
    ['stored_id',true,'STORED'],['default_id',true,null]]);
  assert.match(columns[2].generation.expression,/`id`.*1/);
  assert.match(columns[3].generation.expression,/`id`.*2/);
  assert.ok(Object.isFrozen(columns[2].generation));
 }finally{
  try{if(created)await db.queryText('DROP DATABASE nbx_catalogue_column_attributes');}
  finally{await db.close();}
 }
});

liveCatalogueProfile('declared column defaults agree with native catalogue under binary results',async()=>{
 const db=await connectDatabase(catalogueTarget());
 let created=false;
 try{
  await db.queryText(`CREATE TABLE nbx_catalogue_defaults (
   id INT PRIMARY KEY AUTO_INCREMENT, absent INT, explicit_null INT DEFAULT NULL,
   empty_default VARCHAR(12) NOT NULL DEFAULT '',
   text_default VARCHAR(12) NOT NULL DEFAULT 'mañana🌱',
   binary_default VARBINARY(3) NOT NULL DEFAULT 0xFF,
   expr INT DEFAULT (ABS(-7)), null_expr INT DEFAULT (NULL),
   changed TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
  ) DEFAULT CHARSET=utf8mb4`);
  created=true;
  await db.queryText("SET SESSION character_set_results='utf8mb4'");
  const native=(await db.queryText(`SELECT COLUMN_NAME,COLUMN_DEFAULT,EXTRA
   FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA='nublox_test'
   AND TABLE_NAME='nbx_catalogue_defaults' ORDER BY ORDINAL_POSITION`)).rowValues;
  await db.queryText("SET SESSION character_set_results='binary'");
  const first=await listMysqlColumns(db,'nublox_test','nbx_catalogue_defaults',{limit:5});
  assert.equal(first.nextOffset,5);
  const second=await listMysqlColumns(db,'nublox_test','nbx_catalogue_defaults',
   {limit:5,offset:first.nextOffset});
  assert.equal(second.nextOffset,null);
  const columns=[...first.columns,...second.columns];
  assert.deepEqual(columns.map(c=>[c.name,c.defaultValue?.value??null]),native.map(row=>row.slice(0,2)));
  assert.deepEqual(columns.map(c=>c.defaultValue?.kind??null),
   [null,null,null,'literal','literal','literal','expression','expression','expression']);
  assert.deepEqual(columns.filter(c=>c.autoIncrement).map(c=>c.name),['id']);
  assert.equal(columns[3].defaultValue.value,'');
  assert.match(columns[4].defaultValue.value,/^mañana/);
  assert.match(columns[5].defaultValue.value,/^0xFF$/i);
  assert.match(columns[7].defaultValue.value,/^NULL$/i);
  assert.match(columns[8].defaultValue.value,/^CURRENT_TIMESTAMP\(3\)$/i);
  assert.equal((await db.queryText('SELECT @@character_set_results')).rowValues[0][0].toString(),'binary');
 }finally{
  try{if(created)await db.queryText('DROP TABLE nbx_catalogue_defaults');}
  finally{await db.close();}
 }
});

import {listMysqlIndexes} from '../dist/index.js';
const part=(name,position,column='id',expression=null)=>
 catalogueWireRow(['app','items',name,column,expression,'BTREE','A','YES',position,0n,null]);
test('index discovery binds names, paginates key parts and validates results',async()=>{
 const {session,calls}=fake([part('idx',1n),part('idx',2n,null,'(id + 1)')]);
 const page=await listMysqlIndexes(session,'app','items',{limit:1});
 assert.doesNotMatch(calls[0][0],/\bCARDINALITY\b/);
 assert.deepEqual(calls[0][1],['app','items',2,0]);
 assert.equal(page.nextOffset,1);
 assert.deepEqual(page.components[0],{schema:'app',table:'items',name:'idx',position:1,column:'id',expression:null,unique:true,type:'BTREE',direction:'ASC',prefixLength:null,visible:true});
 assert.ok(Object.isFrozen(page)&&Object.isFrozen(page.components)&&Object.isFrozen(page.components[0]));
 const expression=await listMysqlIndexes(fake([part('idx',2n,null,'(id + 1)')]).session,'app','items');
 assert.equal(expression.components[0].expression,'(id + 1)');
 for(const rows of [[part('idx',0)],[part('idx',1),part('idx',1)],[part('idx',1,null,null)],[part('idx',1,'id','expr')]])
  await assert.rejects(listMysqlIndexes(fake(rows).session,'app','items'),e=>e.code==='PROTOCOL_ERROR');
 await assert.rejects(listMysqlIndexes(session,'app','',{limit:1}),e=>e.code==='INVALID_INPUT');
 assert.equal(calls.length,1);
});
test('index discovery optionally preserves native cardinality estimates and validates their range',async()=>{
 const maximum=0x7fff_ffff_ffff_ffffn;
 const {calls,session}=fake([[...part('idx',1n),null],[...part('idx',2n),maximum],[...part('idx',3n),0]]);
 const page=await listMysqlIndexes(session,'app','items',{includeCardinality:true,limit:4,offset:7});
 assert.equal(calls.length,1);
 assert.match(calls[0][0],/SUB_PART, CARDINALITY FROM INFORMATION_SCHEMA\.STATISTICS/);
 assert.deepEqual(calls[0][1],['app','items',5,7]);
 assert.deepEqual(page.components.map(component=>component.cardinalityEstimate),[null,maximum,0n]);
 assert.ok(Object.isFrozen(page.components[0]));
 for(const value of [undefined,-1n,maximum+1n,Number.MAX_SAFE_INTEGER+1,1.25,'1']){
  await assert.rejects(listMysqlIndexes(fake([[...part('idx',1n),value]]).session,'app','items',
   {includeCardinality:true}),e=>e.code==='PROTOCOL_ERROR');
 }
 await assert.rejects(listMysqlIndexes(session,'app','items',{includeCardinality:'true'}),e=>e.code==='INVALID_INPUT');
 assert.equal(calls.length,1);
});
liveCatalogueProfile('native index key parts and their prefix cardinality match server metadata across pages',async()=>{
 const db=await connectDatabase(catalogueTarget());
 let created=false;
 try{
  await db.queryText('CREATE DATABASE nbx_catalogue_indexes');
  created=true;
  await db.queryText('CREATE TABLE nbx_catalogue_indexes.items (id INT PRIMARY KEY, label VARCHAR(40), n INT, INDEX composite_idx (label(8), n DESC) INVISIBLE, INDEX functional_idx ((ABS(n))))');
  await db.queryText("INSERT INTO nbx_catalogue_indexes.items VALUES (1,'a',1),(2,'a',2),(3,'b',1),(4,'b',2)");
  await db.queryText('ANALYZE TABLE nbx_catalogue_indexes.items');
  await db.queryText('SET SESSION information_schema_stats_expiry=0');
  const all=[];let offset=0;
  do{
   const page=await listMysqlIndexes(db,'nbx_catalogue_indexes','items',{limit:1,offset,includeCardinality:true});
   all.push(...page.components);offset=page.nextOffset;
   assert.ok(all.length<=4);
  }while(offset!==null);
  assert.equal(all.length,4);
  const composite=all.filter(x=>x.name==='composite_idx');
  assert.deepEqual(composite.map(x=>[x.position,x.column,x.direction,x.prefixLength,x.visible,x.unique]),[[1,'label','ASC',8,false,false],[2,'n','DESC',null,false,false]]);
  assert.equal(all.find(x=>x.name==='PRIMARY').unique,true);
  const functional=all.find(x=>x.name==='functional_idx');
  assert.equal(functional.column,null);
  assert.match(functional.expression,/abs/i);
  const shown=(await db.queryText('SHOW INDEX FROM nbx_catalogue_indexes.items')).rowValues;
  assert.deepEqual(all.map(x=>[x.name,x.position,x.column,x.cardinalityEstimate]).sort(),
   shown.map(x=>[x[2],Number(x[3]),x[4],x[6]===null?null:BigInt(x[6])]).sort());
  assert.equal(typeof composite[0].cardinalityEstimate,'bigint');
  assert.equal(typeof composite[1].cardinalityEstimate,'bigint');
  assert.equal(Number((await db.queryText('SELECT @@session.information_schema_stats_expiry')).rowValues[0][0]),0);
 }finally{
  try{if(created)await db.queryText('DROP DATABASE nbx_catalogue_indexes');}
  finally{await db.close();}
 }
});

import {listMysqlKeys} from '../dist/index.js';

test('key discovery binds exact identities and preserves immutable composite references',async()=>{
 const primary=['app','items','PRIMARY','id',null,null,null,1n,null];
 const foreign=['app','items','parent_fk','tenant','other','parent','tenant_id',2,1n];
 const {session,calls}=fake([primary,foreign].map(catalogueWireRow));
 const signal=new AbortController().signal;
 const page=await listMysqlKeys(session,'app','items',{limit:1,offset:4,timeoutMs:500,signal});
 assert.deepEqual(calls[0][1],['app','items',2,4]);
 assert.deepEqual(calls[0][2],{signal,timeoutMs:500});
 assert.deepEqual(page,{components:[{schema:'app',table:'items',name:'PRIMARY',
  position:1,column:'id',type:'PRIMARY KEY',reference:null}],nextOffset:5});
 const result=await listMysqlKeys(session,'app','items');
 assert.deepEqual(result.components[1].reference,{schema:'other',table:'parent',column:'tenant_id',position:1});
 assert.ok(Object.isFrozen(result)&&Object.isFrozen(result.components)&&
  Object.isFrozen(result.components[1])&&Object.isFrozen(result.components[1].reference));
 for(const rows of [[primary,primary],[[...foreign.slice(0,8),0]],[[...foreign.slice(0,6),null,...foreign.slice(7)]],
   [['other',...primary.slice(1)]],[[...primary.slice(0,2),'unique_key',...primary.slice(3)]]]){
  await assert.rejects(listMysqlKeys(fake(rows.map(catalogueWireRow)).session,'app','items'),e=>e.code==='PROTOCOL_ERROR');
 }
 await assert.rejects(listMysqlKeys(session,'app','items',{limit:1,offset:1_000_000}),e=>e.code==='RESOURCE_LIMIT');
 assert.deepEqual(await listMysqlKeys(fake([]).session,'app','missing'),{components:[],nextOffset:null});
});

live('native key discovery preserves composite and cross-schema foreign key identity across pages',async()=>{
 const db=await connectDatabase(target);
 const created=[];
 try{
  for(const schema of ['nbx_catalogue_key_parent','nbx_catalogue_key_child']){
   await db.queryText('CREATE DATABASE '+schema);
   created.push(schema);
  }
  await db.queryText('CREATE TABLE nbx_catalogue_key_parent.parents (tenant INT, id INT, PRIMARY KEY (tenant,id))');
  await db.queryText('CREATE TABLE nbx_catalogue_key_child.items (tenant INT, id INT, PRIMARY KEY (tenant,id), UNIQUE KEY unique_id (id), CONSTRAINT parent_fk FOREIGN KEY (tenant,id) REFERENCES nbx_catalogue_key_parent.parents (tenant,id))');
  const parts=[];
  let offset=0;
  for(let pageNumber=0;pageNumber<4;pageNumber++){
   const page=await listMysqlKeys(db,'nbx_catalogue_key_child','items',{limit:1,offset});
   assert.equal(page.components.length,1);
   parts.push(page.components[0]);
   assert.equal(page.nextOffset,pageNumber===3?null:pageNumber+1);
   offset=page.nextOffset;
  }
  assert.deepEqual(parts.map(({type,position,column,reference})=>[type,position,column,reference]),[
   ['PRIMARY KEY',1,'tenant',null],
   ['PRIMARY KEY',2,'id',null],
   ['FOREIGN KEY',1,'tenant',{schema:'nbx_catalogue_key_parent',table:'parents',column:'tenant',position:1}],
   ['FOREIGN KEY',2,'id',{schema:'nbx_catalogue_key_parent',table:'parents',column:'id',position:2}]
  ]);
  assert.deepEqual((await listMysqlKeys(db,'nbx_catalogue_key_child','ITEMS')).components,[]);
 }finally{
  try{for(const schema of created.reverse())await db.queryText('DROP DATABASE '+schema);}
  finally{await db.close();}
 }
});

import {listMysqlConstraints} from '../dist/index.js';

test('constraint discovery validates details and keeps same-name constraints of different kinds',async()=>{
 const check=['app','items','shared','CHECK','NO','(`id` > 0)',null,null];
 const unique=['app','items','shared','UNIQUE','YES',null,null,null];
 const fk=['app','items','parent','FOREIGN KEY','YES',null,'CASCADE','SET NULL'];
 const {session,calls}=fake([fk,check,unique].map(catalogueWireRow));
 const page=await listMysqlConstraints(session,'app','items',{limit:2});
 assert.deepEqual(calls[0][1],['app','items',3,0]);
 assert.deepEqual(page,{constraints:[
  {schema:'app',table:'items',name:'parent',type:'FOREIGN KEY',enforced:true,actions:{update:'CASCADE',delete:'SET NULL'}},
  {schema:'app',table:'items',name:'shared',type:'CHECK',enforced:false,clause:'(`id` > 0)'}
 ],nextOffset:2});
 assert.ok(Object.isFrozen(page.constraints[0].actions));
 assert.equal((await listMysqlConstraints(session,'app','items')).constraints.length,3);
 for(const rows of [[unique,unique],[[...fk.slice(0,7),null]],
   [[...unique.slice(0,4),'NO',null,null,null]]]){
  await assert.rejects(listMysqlConstraints(fake(rows.map(catalogueWireRow)).session,'app','items'),e=>e.code==='PROTOCOL_ERROR');
 }
 const missing=await listMysqlConstraints(fake([catalogueWireRow(
  ['app','items','parent','FOREIGN KEY','YES',null,null,null])]).session,'app','items');
 assert.equal(missing.constraints[0].actions,null);
});

live('native constraint discovery preserves checks and referential actions',async()=>{
 const db=await connectDatabase(target);
 let created=false;
 try{
  await db.queryText('CREATE DATABASE nbx_catalogue_constraints');
  created=true;
  await db.queryText('CREATE TABLE nbx_catalogue_constraints.parents (id INT PRIMARY KEY)');
  await db.queryText('CREATE TABLE nbx_catalogue_constraints.items (id INT PRIMARY KEY, parent_id INT, n INT, UNIQUE KEY num_unique (n), CONSTRAINT check_n CHECK (n > 0) NOT ENFORCED, CONSTRAINT parent_fk FOREIGN KEY (parent_id) REFERENCES nbx_catalogue_constraints.parents (id) ON UPDATE CASCADE ON DELETE SET NULL)');
  const first=await listMysqlConstraints(db,'nbx_catalogue_constraints','items',{limit:2});
  const second=await listMysqlConstraints(db,'nbx_catalogue_constraints','items',{limit:2,offset:first.nextOffset});
  assert.equal(first.nextOffset,2);
  assert.equal(second.nextOffset,null);
  const [primary,check,unique,foreign]=[...first.constraints,...second.constraints];
  assert.equal(primary.type,'PRIMARY KEY');
  assert.equal(check.type,'CHECK');
  assert.equal(check.enforced,false);
  assert.match(check.clause,/`n` > 0/);
  assert.equal(unique.type,'UNIQUE');
  assert.equal(foreign.type,'FOREIGN KEY');
  assert.deepEqual(foreign.actions,{update:'CASCADE',delete:'SET NULL'});
 }finally{
  try{if(created)await db.queryText('DROP DATABASE nbx_catalogue_constraints');}
  finally{await db.close();}
 }
});

import {listMysqlDependencies} from '../dist/index.js';

liveCatalogueProfile('native catalogue preserves Unicode under MySQL result charset conversion',async context=>{
 const db=await connectDatabase(catalogueTarget());
 const schema='nbx_catalogue_ж_'+randomBytes(5).toString('hex');
 const source='ребёнок';
 const parent='родитель';
 let created=false;
 const reads=[
  ['schema',async()=>(await listMysqlSchemas(db,{limit:256})).schemas.find(entry=>entry.name===schema)],
  ['indexes',()=>listMysqlIndexes(db,schema,source)],
  ['keys',()=>listMysqlKeys(db,schema,source)],
  ['constraints',()=>listMysqlConstraints(db,schema,source)],
  ['outbound dependencies',()=>listMysqlDependencies(db,schema,source,'outgoing')],
  ['inbound dependencies',()=>listMysqlDependencies(db,schema,parent,'incoming')]
 ];
 try{
  await db.queryText('CREATE DATABASE `'+schema+'`');
  created=true;
  await db.queryText('CREATE TABLE `'+schema+'`.`'+parent+'` (`ключ` INT PRIMARY KEY)');
  await db.queryText('CREATE TABLE `'+schema+'`.`'+source+'` ('+
   '`номер` INT PRIMARY KEY, `ключ` INT, `название` VARCHAR(40), '+
   'CONSTRAINT `связь` FOREIGN KEY (`ключ`) REFERENCES `'+schema+'`.`'+parent+'` (`ключ`) ON DELETE CASCADE, '+
   "CONSTRAINT `проверка` CHECK (`название` <> _utf8mb4'特'), INDEX `функция` ((`ключ` + 1)))");
  const expected=[];
  for(const [,read] of reads)expected.push(await read());
  const [database,indexes,keys,constraints,outbound,inbound]=expected;
  assert.equal(database?.name,schema);
  const indexExpression=await db.query(
   'SELECT CAST(CONVERT(EXPRESSION USING utf8mb4) AS BINARY) FROM INFORMATION_SCHEMA.STATISTICS '+
   'WHERE TABLE_SCHEMA=? AND TABLE_NAME=? AND INDEX_NAME=?',[schema,source,'функция']);
  assert.equal(indexes.components.find(index=>index.name==='функция').expression,
   indexExpression.rowValues[0][0].toString('utf8'));
  assert.equal(keys.components.find(key=>key.name==='связь').reference.table,parent);
  const checkClause=await db.query(
   'SELECT CAST(CONVERT(CHECK_CLAUSE USING utf8mb4) AS BINARY) FROM INFORMATION_SCHEMA.CHECK_CONSTRAINTS '+
   'WHERE CONSTRAINT_SCHEMA=? AND CONSTRAINT_NAME=?',[schema,'проверка']);
  assert.equal(constraints.constraints.find(constraint=>constraint.name==='проверка').clause,
   checkClause.rowValues[0][0].toString('utf8'));
  assert.deepEqual(outbound.dependencies,inbound.dependencies);
  assert.equal(outbound.dependencies[0].reference.column,'ключ');
  for(const charset of ["'latin1'","'binary'",'NULL']){
   await db.queryText('SET SESSION character_set_results = '+charset);
   for(const [index,[name,read]] of reads.entries()){
    await context.test(name+' with '+charset,async()=>assert.deepEqual(await read(),expected[index]));
   }
   const state=await db.queryText('SELECT @@session.character_set_results <=> '+charset+' AS unchanged');
   assert.equal(Number(state.rows[0].unchanged),1);
  }
 }finally{
  try{if(created)await db.queryText('DROP DATABASE `'+schema+'`');}
  finally{await db.close();}
 }
});

test('dependency mapping binds the requested endpoint and validates full source identity',async()=>{
 const foreign=(schema,table)=>catalogueWireRow([schema,table,'parent_fk','parent_id','app','parent','id',1,1]);
 const first=foreign('app','child');
 const second=foreign('other','child');
 const {session,calls}=fake([first,second]);
 const page=await listMysqlDependencies(session,'app','parent','incoming',{limit:1,offset:6});
 assert.match(calls[0][0],/WHERE CAST\(REFERENCED_TABLE_SCHEMA AS BINARY\)/);
 assert.deepEqual(calls[0][1],['app','parent',2,6]);
 assert.equal(page.nextOffset,7);
 assert.deepEqual(page.dependencies.map(key=>[key.schema,key.table,key.reference.schema,key.reference.table]),
  [['app','child','app','parent']]);
 const outgoing=fake([first]);
 assert.deepEqual((await listMysqlDependencies(outgoing.session,'app','child','outgoing')).dependencies,page.dependencies);
 assert.match(outgoing.calls[0][0],/WHERE CAST\(TABLE_SCHEMA AS BINARY\)/);
 await assert.rejects(listMysqlDependencies(session,'app','parent','invalid'),e=>e.code==='INVALID_INPUT');
 await assert.rejects(listMysqlDependencies(session,'app','wrong','incoming'),e=>e.code==='PROTOCOL_ERROR');
 await assert.rejects(listMysqlDependencies(fake([first,first]).session,'app','parent','incoming'),e=>e.code==='PROTOCOL_ERROR');
});

live('native dependency mapping includes incoming cross-schema and self-referential edges',async()=>{
 const db=await connectDatabase(target);
 const created=[];
 try{
  for(const schema of ['nbx_dependency_a','nbx_dependency_b']){
   await db.queryText('CREATE DATABASE '+schema);
   created.push(schema);
  }
  await db.queryText('CREATE TABLE nbx_dependency_a.nodes (id INT PRIMARY KEY, parent_id INT, CONSTRAINT node_parent FOREIGN KEY (parent_id) REFERENCES nbx_dependency_a.nodes (id))');
  await db.queryText('CREATE TABLE nbx_dependency_b.children (id INT PRIMARY KEY, node_id INT, CONSTRAINT child_parent FOREIGN KEY (node_id) REFERENCES nbx_dependency_a.nodes (id))');
  const first=await listMysqlDependencies(db,'nbx_dependency_a','nodes','incoming',{limit:1});
  assert.equal(first.nextOffset,1);
  const second=await listMysqlDependencies(db,'nbx_dependency_a','nodes','incoming',{limit:1,offset:first.nextOffset});
  assert.equal(second.nextOffset,null);
  const [self,cross]=[...first.dependencies,...second.dependencies];
  assert.deepEqual([self.schema,self.table,self.name],['nbx_dependency_a','nodes','node_parent']);
  assert.deepEqual([cross.schema,cross.table,cross.name],['nbx_dependency_b','children','child_parent']);
  assert.deepEqual((await listMysqlDependencies(db,'nbx_dependency_a','nodes','outgoing')).dependencies,[self]);
  assert.deepEqual((await listMysqlDependencies(db,'nbx_dependency_b','children','outgoing')).dependencies,[cross]);
 }finally{
  try{for(const schema of created.reverse())await db.queryText('DROP DATABASE '+schema);}
  finally{await db.close();}
 }
});
