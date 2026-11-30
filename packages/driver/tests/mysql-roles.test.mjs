import assert from 'node:assert/strict';
import {test} from 'node:test';
import {connectDatabase,listMysqlRoles,readMysqlAccountIdentity} from '../dist/index.js';

test('role discovery validates scope and preserves grant route and unset default',async()=>{
 const calls=[];
 const row=['reporting','%',null,'NO','viewer','localhost','YES']
  .map(value=>value===null?null:Buffer.from(value));
 let rows=[row];
 const session={info:{engine:'mysql'},query:async(...args)=>{calls.push(args);return {rowValues:rows};}};
 await assert.rejects(listMysqlRoles(session,'other'),e=>e.code==='INVALID_INPUT');
 assert.equal(calls.length,0);
 const page=await listMysqlRoles(session,'applicable',{limit:2,offset:3,timeoutMs:400});
 assert.match(calls[0][0],/INFORMATION_SCHEMA\.APPLICABLE_ROLES/);
 assert.deepEqual(calls[0][1],[3,3]);
 assert.deepEqual(calls[0][2],{signal:undefined,timeoutMs:400});
 assert.deepEqual(page,{roles:[{name:'reporting',host:'%',isDefault:null,isMandatory:false,
  grant:{grantee:'viewer',granteeHost:'localhost',grantable:true}}],nextOffset:null});
 assert.ok(Object.isFrozen(page.roles[0].grant));
 rows=[row.map((value,index)=>index===6?null:value)];
 await assert.rejects(listMysqlRoles(session,'applicable'),e=>e.code==='PROTOCOL_ERROR');
});

const live=process.env.NUBLOX_LIVE_MYSQL==='1'?test:test.skip;
live('MySQL own identity and applicable roles follow SET ROLE on the calling session',async()=>{
 const db=await connectDatabase({engine:'mysql',host:'127.0.0.1',port:Number(process.env.MYSQL_PORT||3306),
  user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
  database:'nublox_test',security:'isolated-local'});
 let created=false;
 try{
  await db.queryText("CREATE ROLE 'nbx_catalogue_role'");
  created=true;
  await db.queryText("GRANT 'nbx_catalogue_role' TO CURRENT_USER()");
  await db.queryText('SET ROLE NONE');
  const identity=await readMysqlAccountIdentity(db);
  assert.deepEqual(Object.values(identity),(await db.query('SELECT USER(), CURRENT_USER(), @@session.proxy_user, CURRENT_ROLE()')).rowValues[0]);
  const applicable=await listMysqlRoles(db,'applicable');
  assert.ok(applicable.roles.some(role=>role.name==='nbx_catalogue_role'&&role.grant));
  assert.ok(!(await listMysqlRoles(db,'active')).roles.some(role=>role.name==='nbx_catalogue_role'));
  await db.queryText("SET ROLE 'nbx_catalogue_role'");
  await db.queryText("SET SESSION character_set_results='binary'");
  assert.match((await readMysqlAccountIdentity(db)).activeRoleText,/nbx_catalogue_role/);
  const enabled=await listMysqlRoles(db,'active');
  assert.ok(enabled.roles.some(role=>role.name==='nbx_catalogue_role'&&role.grant===null));
 }finally{
  try{
   if(created){
    await db.queryText('SET ROLE NONE');
    await db.queryText("DROP ROLE 'nbx_catalogue_role'");
   }
  }finally{await db.close();}
 }
});
