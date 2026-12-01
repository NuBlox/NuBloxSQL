import assert from 'node:assert/strict';
import {test} from 'node:test';
import {connectDatabase,readMysqlPrivilegeGrants} from '../dist/index.js';

test('typed MySQL grants preserve displayed names, revoke actions and grant option',async()=>{
 const account='"not-included"@"%"';
 const rows=[
  'GRANT SELECT, UPDATE ("weird""column", plain) ON "db ON"."table.part" TO '+account,
  'GRANT EXECUTE ON PROCEDURE `db`.`proc``name` TO '+account+' WITH GRANT OPTION',
  'GRANT BACKUP_ADMIN ON *.* TO '+account,
  'GRANT "role"@"%" TO '+account+' WITH ADMIN OPTION',
  'GRANT PROXY ON "somebody"@"localhost" TO '+account,
  'REVOKE SELECT ON "hidden_schema".* FROM '+account
 ].map(statement=>[statement]);
 const session={info:{engine:'mysql'},queryText:async()=>({columns:[{}],rowValues:rows})};
 const grants=await readMysqlPrivilegeGrants(session);
 assert.deepEqual(grants.map(g=>[g.action,g.scope,g.privilege,g.schema,g.object,g.column,g.grantable]),[
  ['grant','global','BACKUP_ADMIN',null,null,null,false],
  ['grant','procedure','EXECUTE','db','proc`name',null,true],
  ['grant','table','SELECT','db ON','table.part',null,false],
  ['grant','column','UPDATE','db ON','table.part','weird"column',false],
  ['grant','column','UPDATE','db ON','table.part','plain',false],
  ['revoke','schema','SELECT','hidden_schema',null,null,false]
 ]);
 assert.ok(Object.isFrozen(grants)&&grants.every(Object.isFrozen));
 assert.doesNotMatch(JSON.stringify(grants),/not-included|somebody/);
 rows[0]=['GRANT SELECT (malformed ON hidden.* TO '+account];
 await assert.rejects(readMysqlPrivilegeGrants(session),error=>
  error.code==='PROTOCOL_ERROR'&&!error.message.includes('hidden'));
});

const live=process.env.NUBLOX_LIVE_MYSQL==='1'?test:test.skip;
live('MySQL typed grants include active-role schema, table, column and routine privileges',async()=>{
 const db=await connectDatabase({engine:'mysql',host:'127.0.0.1',port:Number(process.env.MYSQL_PORT||3306),
  user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
  database:'nublox_test',security:'isolated-local'});
 const schema='nbx_catalogue_priv';
 let created=false,role=false;
 try{
  await db.queryText('CREATE DATABASE nbx_catalogue_priv');
  created=true;
  await db.queryText('CREATE TABLE nbx_catalogue_priv.t (id INT, name VARCHAR(10))');
  await db.queryText('CREATE PROCEDURE nbx_catalogue_priv.p() SELECT 1');
  await db.queryText('CREATE FUNCTION nbx_catalogue_priv.f() RETURNS INT DETERMINISTIC RETURN 1');
  await db.queryText("CREATE ROLE 'nbx_typed_role'");
  role=true;
  await db.queryText("GRANT SELECT ON nbx_catalogue_priv.* TO 'nbx_typed_role'");
  await db.queryText("GRANT INSERT, UPDATE (name) ON nbx_catalogue_priv.t TO 'nbx_typed_role'");
  await db.queryText("GRANT EXECUTE ON PROCEDURE nbx_catalogue_priv.p TO 'nbx_typed_role' WITH GRANT OPTION");
  await db.queryText("GRANT EXECUTE ON FUNCTION nbx_catalogue_priv.f TO 'nbx_typed_role'");
  await db.queryText("GRANT 'nbx_typed_role' TO CURRENT_USER");
  await db.queryText("SET ROLE 'nbx_typed_role'");
  await db.queryText("SET SESSION sql_mode='ANSI_QUOTES,NO_BACKSLASH_ESCAPES'");
  await db.queryText('SET SESSION sql_quote_show_create=0');
  const typed=await readMysqlPrivilegeGrants(db);
  const grants=typed.filter(g=>g.schema===schema);
  for(const [scope,privilege,object,column,grantable] of [
   ['schema','SELECT',null,null,false],['table','INSERT','t',null,false],
   ['column','UPDATE','t','name',false],['procedure','EXECUTE','p',null,true],
   ['function','EXECUTE','f',null,false]
  ]) assert.ok(grants.some(g=>g.scope===scope&&g.privilege===privilege&&g.object===object&&
   g.column===column&&g.grantable===grantable),scope+' '+privilege);
 }finally{
  try{
   if(role){
    await db.queryText('SET ROLE NONE');
    await db.queryText("DROP ROLE 'nbx_typed_role'");
   }
   if(created)await db.queryText('DROP DATABASE nbx_catalogue_priv');
  }finally{await db.close();}
 }
});
