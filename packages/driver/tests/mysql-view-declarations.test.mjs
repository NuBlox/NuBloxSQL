import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {connectDatabase,listMysqlViews} from '../dist/index.js';

test('view pages bind the exact schema, forward options and reject invalid declarations',async()=>{
 const signal=new AbortController().signal;
 const row=['App','reports','LOCAL','INVOKER','YES','utf8mb4','utf8mb4_bin'];
 const options={limit:1,offset:2,signal,timeoutMs:900};
 let raw=[row,row.with(1,'summary')];
 const session={info:{engine:'mysql'},query:async(sql,params,operation)=>{
  assert.match(sql,/FROM INFORMATION_SCHEMA\.VIEWS WHERE CAST\(TABLE_SCHEMA AS BINARY\)=CAST\(\? AS BINARY\)/);
  assert.doesNotMatch(sql,/VIEW_DEFINITION|\bDEFINER\b/);
  assert.deepEqual(params,['App',2,2]);
  assert.deepEqual(operation,{signal,timeoutMs:900});
  return {rowValues:raw.map(values=>values.map(value=>Buffer.from(value)))};
 }};
 const result=await listMysqlViews(session,'App',options);
 assert.deepEqual(result,{views:[{schema:'App',name:'reports',checkOption:'LOCAL',
  securityType:'INVOKER',updatable:true,characterSetClient:'utf8mb4',collationConnection:'utf8mb4_bin'}],nextOffset:3});
 assert.ok(Object.isFrozen(result.views[0])&&Object.isFrozen(result.views)&&Object.isFrozen(result));
 for(const invalid of [row.with(0,'app'),row.with(2,'UNKNOWN'),row.with(4,'MAYBE'),row]){
  raw=[row,invalid];
  await assert.rejects(listMysqlViews(session,'App',options),e=>e.code==='PROTOCOL_ERROR');
 }
 await assert.rejects(listMysqlViews(session,'bad\0schema',options),e=>e.code==='INVALID_INPUT');
 await assert.rejects(listMysqlViews(session,'App',{limit:257}),e=>e.code==='INVALID_INPUT');
});

const tls=process.env.NUBLOX_LIVE_MYSQL_TLS==='1';
const live=tls||process.env.NUBLOX_LIVE_MYSQL==='1'?test:test.skip;
live('native view declarations match MySQL and preserve binary view-name order',async context=>{
 const target={engine:'mysql',host:'127.0.0.1',database:'nublox_test',
  user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
  ...(tls?{port:Number(process.env.MYSQL_TLS_PORT||3307),security:'verified-tls',
   serverName:'localhost',ca:readFileSync(process.env.NUBLOX_TLS_CA_FILE,'utf8')}:
   {port:Number(process.env.MYSQL_PORT||3306),security:'isolated-local'})};
 const db=await connectDatabase(target);
 const suffix=randomBytes(5).toString('hex');
 const schema='nbx_views_'+suffix;
 let createdSchema=false;
 try{
  await db.queryText('CREATE DATABASE '+schema);
  createdSchema=true;
  await db.queryText('CREATE TABLE '+schema+'.base (id INT PRIMARY KEY)');
  await db.queryText('SET NAMES utf8mb4 COLLATE utf8mb4_bin');
  await db.queryText('CREATE SQL SECURITY INVOKER VIEW '+schema+
   '.a_local AS SELECT id FROM '+schema+'.base WHERE id>0 WITH LOCAL CHECK OPTION');
  await db.queryText('CREATE SQL SECURITY DEFINER VIEW '+schema+
   '.b_cascaded AS SELECT id FROM '+schema+'.a_local WITH CASCADED CHECK OPTION');
  await db.queryText('SET NAMES utf8mb4 COLLATE utf8mb4_0900_as_cs');
  await db.queryText('CREATE VIEW '+schema+'.`z_résumé` AS SELECT COUNT(*) AS n FROM '+schema+'.base');
  await db.queryText('SET NAMES latin1');
  const first=await listMysqlViews(db,schema,{limit:2});
  assert.equal(first.nextOffset,2);
  const next=await listMysqlViews(db,schema,{limit:2,offset:first.nextOffset});
  assert.equal(next.nextOffset,null);
  assert.deepEqual([...first.views,...next.views],[
   {schema,name:'a_local',checkOption:'LOCAL',securityType:'INVOKER',updatable:true,
    characterSetClient:'utf8mb4',collationConnection:'utf8mb4_bin'},
   {schema,name:'b_cascaded',checkOption:'CASCADED',securityType:'DEFINER',updatable:true,
    characterSetClient:'utf8mb4',collationConnection:'utf8mb4_bin'},
   {schema,name:'z_résumé',checkOption:'NONE',securityType:'DEFINER',updatable:false,
    characterSetClient:'utf8mb4',collationConnection:'utf8mb4_0900_as_cs'}
  ]);
  // A fresh caching_sha2_password account requires verified TLS for full authentication.
  await context.test('verified TLS restricted user sees only granted view declarations',{skip:!tls},async()=>{
   const user='nbx_views_reader_'+suffix;
   const account="'"+user+"'@'%'";
   const password=randomBytes(24).toString('hex');
   await db.queryText('CREATE USER '+account+" IDENTIFIED BY '"+password+"' REQUIRE SSL");
   try{
    await db.queryText('GRANT SELECT, SHOW VIEW ON '+schema+'.a_local TO '+account);
    await db.queryText('GRANT SELECT ON '+schema+'.b_cascaded TO '+account);
    const restricted=await connectDatabase({...target,database:undefined,user,password});
    try{
     // MySQL exposes declarations for both granted views, including SELECT-only.
     assert.deepEqual(await listMysqlViews(restricted,schema),{views:first.views,nextOffset:null});
    }finally{await restricted.close();}
   }finally{await db.queryText('DROP USER '+account);}
  });
 }finally{
  try{if(createdSchema)await db.queryText('DROP DATABASE '+schema);}
  finally{await db.close();}
 }
});
