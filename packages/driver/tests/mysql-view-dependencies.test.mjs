import assert from 'node:assert/strict';
import {test} from 'node:test';
import {connectDatabase,listMysqlViewDependencies} from '../dist/index.js';

test('view dependency catalogue binds both endpoint scopes and validates returned identity',async()=>{
 const row=['App','view','data','table'].map(value=>Buffer.from(value));
 let rows=[row.concat(0n)];
 const signal=new AbortController().signal;
 const session={info:{engine:'mysql'},query:async(sql,params,options)=>{
  assert.match(sql,/VIEW_TABLE_USAGE .* UNION ALL .*VIEW_ROUTINE_USAGE/);
  assert.deepEqual(params,['App','view','App','view',2,8]);
  assert.deepEqual(options,{signal,timeoutMs:900});
  return {rowValues:rows};
 }};
 const options={limit:1,offset:8,signal,timeoutMs:900};
 const result=await listMysqlViewDependencies(session,'App','view','outgoing',options);
 assert.deepEqual(result,{dependencies:[{viewSchema:'App',viewName:'view',referencedSchema:'data',
  referencedName:'table',referenceKind:'table-or-view'}],nextOffset:null});
 assert.ok(Object.isFrozen(result.dependencies[0]));
 rows=[[Buffer.from('app'),...row.slice(1),0n]];
 await assert.rejects(listMysqlViewDependencies(session,'App','view','outgoing',options),e=>e.code==='PROTOCOL_ERROR');
 await assert.rejects(listMysqlViewDependencies(session,'App','bad\0name','outgoing',options),e=>e.code==='INVALID_INPUT');
});

const live=process.env.NUBLOX_LIVE_MYSQL==='1'?test:test.skip;
live('MySQL view catalogue exposes direct table, nested view and function usage',async()=>{
 const db=await connectDatabase({engine:'mysql',host:'127.0.0.1',port:Number(process.env.MYSQL_PORT||3306),
  user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
  database:'nublox_test',security:'isolated-local'});
 const viewSchema='nbx_catalogue_view_edges';
 const targetSchema='nbx_catalogue_edge_targets';
 let views=false,targets=false;
 try{
  await db.queryText('CREATE DATABASE nbx_catalogue_view_edges');
  views=true;
  await db.queryText('CREATE DATABASE nbx_catalogue_edge_targets');
  targets=true;
  await db.queryText('CREATE TABLE nbx_catalogue_edge_targets.base (id INT PRIMARY KEY)');
  await db.queryText('USE nbx_catalogue_view_edges');
  await db.queryText('CREATE FUNCTION f(value_ INT) RETURNS INT DETERMINISTIC RETURN value_');
  await db.queryText('CREATE VIEW nbx_catalogue_view_edges.`résumé` AS SELECT f(id) AS id FROM nbx_catalogue_edge_targets.base');
  await db.queryText('CREATE VIEW nbx_catalogue_view_edges.outer_view AS SELECT id FROM nbx_catalogue_view_edges.`résumé`');
  await db.queryText("SET SESSION character_set_results='binary'");
  const first=await listMysqlViewDependencies(db,viewSchema,'résumé','outgoing',{limit:1});
  assert.equal(first.nextOffset,1);
  const next=await listMysqlViewDependencies(db,viewSchema,'résumé','outgoing',{limit:1,offset:1});
  assert.equal(next.nextOffset,null);
  const edges=[...first.dependencies,...next.dependencies];
  assert.deepEqual(edges.map(e=>[e.referencedSchema,e.referencedName,e.referenceKind]),[
   [targetSchema,'base','table-or-view'],[viewSchema,'f','function']
  ]);
  for(const edge of edges){
   assert.deepEqual((await listMysqlViewDependencies(db,edge.referencedSchema,edge.referencedName,'incoming')).dependencies,[edge]);
  }
  await db.queryText("SET NAMES latin1");
  const nested=await listMysqlViewDependencies(db,viewSchema,'résumé','incoming');
  assert.deepEqual(nested.dependencies.map(e=>[e.viewName,e.referencedName]),[['outer_view','résumé']]);
 }finally{
  try{
   if(views)await db.queryText('DROP DATABASE nbx_catalogue_view_edges');
   if(targets)await db.queryText('DROP DATABASE nbx_catalogue_edge_targets');
  }finally{await db.close();}
 }
});
