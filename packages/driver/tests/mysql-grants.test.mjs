import assert from 'node:assert/strict';
import {test} from 'node:test';
import {connectDatabase,readMysqlEffectiveGrants,readMysqlSessionState} from '../dist/index.js';

test('effective grants validate the native response and return immutable ordered statements',async()=>{
 const calls=[];
 const result={columns:[{name:'Grants for fixture account'}],
  rowValues:[['GRANT USAGE ON *.* TO fixture'],['GRANT SELECT ON app.items TO fixture'],['REVOKE SELECT ON hidden.* FROM fixture']]};
 const session={info:{engine:'mysql'},queryText:async(...args)=>{calls.push(args);return result;}};
 const statements=await readMysqlEffectiveGrants(session,{timeoutMs:400});
 assert.equal(calls[0][0],'SHOW GRANTS FOR CURRENT_USER');
 assert.equal(calls[0][1].timeoutMs,400);
 assert.deepEqual(statements,['GRANT SELECT ON app.items TO fixture','GRANT USAGE ON *.* TO fixture',
  'REVOKE SELECT ON hidden.* FROM fixture']);
 assert.ok(Object.isFrozen(statements));
 result.rowValues=[['unexpected']];
 await assert.rejects(readMysqlEffectiveGrants(session),e=>e.code==='PROTOCOL_ERROR');
});

const live=process.env.NUBLOX_LIVE_MYSQL==='1'?test:test.skip;
live('MySQL effective grants expand only enabled roles, including inherited privileges',async()=>{
 const db=await connectDatabase({engine:'mysql',host:'127.0.0.1',port:Number(process.env.MYSQL_PORT||3306),
  user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
  database:'nublox_test',security:'isolated-local'});
 let schema=false,roles=false;
 try{
  await db.queryText('CREATE DATABASE nbx_catalogue_effective_grants');
  schema=true;
  await db.queryText('CREATE TABLE nbx_catalogue_effective_grants.items (id INT PRIMARY KEY)');
  await db.queryText('CREATE ROLE `nbx_grant``parent`, `nbx_grant_child`');
  roles=true;
  await db.queryText('GRANT SELECT ON nbx_catalogue_effective_grants.items TO `nbx_grant_child`');
  await db.queryText('GRANT `nbx_grant_child` TO `nbx_grant``parent`');
  await db.queryText('GRANT `nbx_grant``parent` TO CURRENT_USER');
  await db.queryText('SET ROLE NONE');
  assert.ok(!(await readMysqlEffectiveGrants(db)).some(grant=>grant.includes('nbx_catalogue_effective_grants')));
  await db.queryText('SET ROLE `nbx_grant``parent`');
  const expected=(await db.queryText('SHOW GRANTS FOR CURRENT_USER USING `nbx_grant``parent`@`%`')).rowValues.map(row=>row[0]).sort();
  await db.queryText('SET NAMES latin1');
  const before=await readMysqlSessionState(db);
  const grants=await readMysqlEffectiveGrants(db);
  assert.deepEqual(grants,expected);
  assert.ok(grants.some(grant=>grant.includes('nbx_catalogue_effective_grants')));
  assert.deepEqual(await readMysqlSessionState(db),before);
 }finally{
  try{
   if(roles){
    await db.queryText('SET ROLE NONE');
    await db.queryText('DROP ROLE `nbx_grant``parent`, `nbx_grant_child`');
   }
   if(schema) await db.queryText('DROP DATABASE nbx_catalogue_effective_grants');
  }finally{await db.close();}
 }
});
