import {test} from 'node:test';
import assert from 'node:assert/strict';
import {connectDatabase,getMysqlRoutineDefinition,listMysqlRoutines,listMysqlRoutineParameters} from '../dist/index.js';

const binary=value=>typeof value==='string'?Buffer.from(value):value;
const procedure=['app','same','PROCEDURE',null,'DEFINER','NO'].map(binary);
const fn=['app','same','FUNCTION','decimal(16,2)','INVOKER','YES'].map(binary);

test('routine discovery binds exact identity, preserves privileges and bounds body retrieval',async()=>{
 const calls=[];
 let rows=[fn,procedure];
 const session={info:{engine:'mysql'},query:async(...args)=>{calls.push(args);return {rowValues:rows};}};
 const opts={limit:1,offset:2,timeoutMs:500};
 const page=await listMysqlRoutines(session,'app',opts);
 assert.deepEqual(calls[0][1],['app',2,2]);
 assert.equal(calls[0][2].timeoutMs,500);
 assert.doesNotMatch(calls[0][0],/ROUTINE_DEFINITION/);
 assert.deepEqual(page,{routines:[{schema:'app',name:'same',kind:'FUNCTION',returnType:'decimal(16,2)',
  securityType:'INVOKER',deterministic:true}],nextOffset:3});
 assert.ok(Object.isFrozen(page.routines[0]));
 rows=[[...procedure,null,null]];
 assert.equal((await getMysqlRoutineDefinition(session,'app','same','PROCEDURE')).body,null);
 assert.deepEqual(calls[1][1],['app','same','PROCEDURE',2,0]);
 rows=[[...procedure,Buffer.from('BEGIN END'),9n]];
 assert.equal((await getMysqlRoutineDefinition(session,'app','same','PROCEDURE')).body,'BEGIN END');
 rows=[[...procedure,null,1_048_577n]];
 await assert.rejects(getMysqlRoutineDefinition(session,'app','same','PROCEDURE'),e=>e.code==='RESOURCE_LIMIT');
 rows=[[...procedure,Buffer.from([0xc0]),1n]];
 await assert.rejects(getMysqlRoutineDefinition(session,'app','same','PROCEDURE'),e=>e.code==='PROTOCOL_ERROR');
 rows=[[...procedure,Buffer.from('BEGIN END'),8n]];
 await assert.rejects(getMysqlRoutineDefinition(session,'app','same','PROCEDURE'),e=>e.code==='PROTOCOL_ERROR');
 rows=[fn,fn];
 await assert.rejects(listMysqlRoutines(session,'app'),e=>e.code==='PROTOCOL_ERROR');
 rows=[];
 assert.equal(await getMysqlRoutineDefinition(session,'app','absent','FUNCTION'),null);
 await assert.rejects(getMysqlRoutineDefinition(session,'app','same','VIEW'),e=>e.code==='INVALID_INPUT');
});

const live=process.env.NUBLOX_LIVE_MYSQL==='1'?test:test.skip;
const target={engine:'mysql',host:'127.0.0.1',port:Number(process.env.MYSQL_PORT||3306),
 user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
 database:'nublox_test',security:'isolated-local'};

live('MySQL routine discovery reads procedures, functions and their source under real privileges',async()=>{
 const db=await connectDatabase(target);
 let schema=false;
 try{
  await db.queryText('CREATE DATABASE nbx_catalogue_routines');
  schema=true;
  await db.queryText('CREATE PROCEDURE nbx_catalogue_routines.z_procedure() SELECT 42');
  await db.queryText('CREATE FUNCTION nbx_catalogue_routines.a_function() RETURNS DECIMAL(16,2) DETERMINISTIC NO SQL SQL SECURITY INVOKER RETURN 12.50');
  const first=await listMysqlRoutines(db,'nbx_catalogue_routines',{limit:1});
  const second=await listMysqlRoutines(db,'nbx_catalogue_routines',{limit:1,offset:first.nextOffset});
  assert.deepEqual(first.routines.map(r=>[r.name,r.kind,r.returnType,r.securityType]),
   [['a_function','FUNCTION','decimal(16,2)','INVOKER']]);
  assert.deepEqual(second.routines.map(r=>[r.name,r.kind,r.returnType]),[['z_procedure','PROCEDURE',null]]);
  const definition=await getMysqlRoutineDefinition(db,'nbx_catalogue_routines','a_function','FUNCTION');
  assert.match(definition.body,/RETURN 12\.50/i);
  assert.equal(await getMysqlRoutineDefinition(db,'nbx_catalogue_routines','missing','PROCEDURE'),null);
  await db.queryText("CREATE PROCEDURE nbx_catalogue_routines.`会話`() SELECT '会話'");
  for(const encoding of ['binary','latin1']){
   await db.queryText(`SET SESSION character_set_results='${encoding}'`);
   const {routines}=await listMysqlRoutines(db,'nbx_catalogue_routines');
   assert.ok(routines.some(routine=>routine.name==='会話'));
   const unicode=await getMysqlRoutineDefinition(db,'nbx_catalogue_routines','会話','PROCEDURE');
   assert.match(unicode.body,/会話/u);
  }
 }finally{
  try{if(schema)await db.queryText('DROP DATABASE nbx_catalogue_routines');}
  finally{await db.close();}
 }
});

test('routine parameter pages bind the whole identity and validate the server return row',async()=>{
 const calls=[];
 let rows=[
  ['app','same','FUNCTION',0n,null,null,'bigint','bigint',null,null].map(binary),
  ['app','same','FUNCTION',1n,'IN','value','int','int',null,null].map(binary)
 ];
 const session={info:{engine:'mysql'},query:async(...args)=>{
  calls.push(args);
  return {rowValues:rows};
 }};
 const page=await listMysqlRoutineParameters(session,'app','same','FUNCTION',{limit:1,timeoutMs:400});
 assert.deepEqual(calls[0][1],['app','same','FUNCTION',2,0]);
 assert.equal(calls[0][2].timeoutMs,400);
 assert.deepEqual(page,{parameters:[{
  schema:'app',routineName:'same',kind:'FUNCTION',ordinalPosition:0,name:null,mode:'RETURN',
  dataType:'bigint',parameterType:'bigint',characterSet:null,collation:null
 }],nextOffset:1});
 assert.ok(Object.isFrozen(page.parameters[0]));
 rows=[rows[0].map((value,index)=>index===4?Buffer.from('IN'):value)];
 await assert.rejects(listMysqlRoutineParameters(session,'app','same','FUNCTION'),e=>e.code==='PROTOCOL_ERROR');
 await assert.rejects(listMysqlRoutineParameters(session,'app','same','VIEW'),e=>e.code==='INVALID_INPUT');
});

live('MySQL routine parameters retain modes, return type, collation and exact identity',async()=>{
 const db=await connectDatabase(target);
 let created=false;
 const schema='nbx_catalogue_parameters';
 try{
  await db.queryText('CREATE DATABASE nbx_catalogue_parameters');
  created=true;
  await db.queryText("CREATE PROCEDURE nbx_catalogue_parameters.lookup(IN p DECIMAL(30,3), OUT q VARCHAR(16) CHARACTER SET utf8mb4, INOUT r BIGINT) SET q='fixture',r=1");
  await db.queryText('CREATE FUNCTION nbx_catalogue_parameters.lookup(p INT) RETURNS BIGINT DETERMINISTIC NO SQL RETURN p');
  const first=await listMysqlRoutineParameters(db,schema,'lookup','PROCEDURE',{limit:2});
  assert.deepEqual(first.parameters.map(p=>[p.ordinalPosition,p.mode,p.name,p.parameterType]),
   [[1,'IN','p','decimal(30,3)'],[2,'OUT','q','varchar(16)']]);
  assert.equal(first.parameters[1].characterSet,'utf8mb4');
  assert.match(first.parameters[1].collation,/^utf8mb4_/);
  const next=await listMysqlRoutineParameters(db,schema,'lookup','PROCEDURE',{offset:first.nextOffset});
  assert.deepEqual(next.parameters.map(p=>[p.ordinalPosition,p.mode,p.name]),[[3,'INOUT','r']]);
  assert.equal(next.nextOffset,null);

  await db.queryText("SET SESSION character_set_results='binary'");
  const fn=await listMysqlRoutineParameters(db,schema,'lookup','FUNCTION');
  assert.deepEqual(fn.parameters.map(p=>[p.ordinalPosition,p.mode,p.name,p.dataType]),
   [[0,'RETURN',null,'bigint'],[1,'IN','p','int']]);
  assert.deepEqual(await listMysqlRoutineParameters(db,schema,'Lookup','FUNCTION'),{parameters:[],nextOffset:null});
 }finally{
  try{if(created)await db.queryText('DROP DATABASE nbx_catalogue_parameters');}
  finally{await db.close();}
 }
});
