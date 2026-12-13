import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {describeMysqlPreparedStatement,readMysqlDiagnostics,readMysqlSessionCounters,streamMysqlText} from '../dist/index.js';
import {connectDatabase,createDatabasePool,listMysqlSchemas,listMysqlTables,listMysqlColumns,getMysqlSpatialReferenceSystem,listMysqlSpatialReferenceSystems,listMysqlRoutines,getMysqlRoutineDefinition,listMysqlRoutineParameters,listMysqlTriggers,listMysqlEvents,listMysqlPartitions,getMysqlObjectDefinition,listMysqlInnoDbTablespaces,readMysqlAccountIdentity,readMysqlServerConfiguration,listMysqlRoles,readMysqlPrivilegeGrants} from '../dist/index.js';

// This test must never use a production database or privileged account.
// The dedicated disposable fixture is installed explicitly by CI.
const enabled=process.env.NUBLOX_LIVE_MYSQL_RESTRICTED==='1';
const tls=process.env.NUBLOX_LIVE_MYSQL_TLS==='1';
const secured=enabled&&tls?test:test.skip;
const coldLocal=enabled&&!tls?test:test.skip;
const version=process.env.NUBLOX_TEST_MYSQL_VERSION;
if(enabled&&(
  process.env.CI!=='true'||
  !['8.4.13','9.7.4','26.10.0'].includes(version)||
  (tls&&!['8.4.13','9.7.4'].includes(version))
))throw Error('Restricted-principal qualification requires pinned disposable CI fixture');

function target(){
 const options={
  engine:'mysql',host:'127.0.0.1',
  port:Number(process.env[tls?'MYSQL_TLS_PORT':'MYSQL_PORT']??(tls?3307:3306)),
  user:'nubloxsql_readonly',password:'nublox-test-readonly-credential',
  database:'nublox_test',security:tls?'verified-tls':'isolated-local',
  timeoutMs:12000
 };
 if(tls){
  options.ca=readFileSync(process.env.NUBLOX_TLS_CA_FILE,'utf8');
  options.serverName='localhost';
 }
 return options;
}
const exactVersion=actual=>actual===version||actual.startsWith(version+'-');
const fixture='nublox_least_privilege_fixture';
async function readValue(db){
 const result=await db.query(
  'SELECT value FROM nublox_least_privilege_fixture WHERE id = ?',[1]);
 assert.equal(result.rows.length,1);
 assert.equal(result.rows[0].value,'approved-read-only-test-row');
}
async function rejectedWrites(db){
 for(const [sql,params] of [
  ['UPDATE nublox_least_privilege_fixture SET value = ? WHERE id = ?',['unauthorised',1]],
  ['DELETE FROM nublox_least_privilege_fixture WHERE id = ?',[1]],
  ['INSERT INTO nublox_least_privilege_fixture (id,value) VALUES (?,?)',
    [2,'unauthorised']],
  ['CREATE TABLE nublox_readonly_must_not_create (id INT)',[]]
 ]){
  await assert.rejects(db.query(sql,params),error=>
   error?.code==='DATABASE_ERROR'&&Number.isInteger(error.vendorCode)&&error.vendorCode>0);
 }
 await readValue(db);
}

secured('least-privilege MySQL user authenticates and cannot execute writes or DDL',async()=>{
 const db=await connectDatabase(target());
 try{
  assert.ok(exactVersion(db.info.version),'unexpected server release');
  assert.equal(db.info.transport,tls?'verified-tls':'isolated-local');
  const identity=(await db.query('SELECT CURRENT_USER() AS identity')).rows[0].identity;
  assert.equal(typeof identity,'string');
  assert.ok(identity.startsWith('nubloxsql_readonly@'));
  assert.ok((await readMysqlServerConfiguration(db)).sessionMaxAllowedPacketBytes>0);
  const grants=await readMysqlPrivilegeGrants(db);
  assert.ok(grants.some(g=>g.scope==='schema'&&g.schema==='nublox_test'&&g.privilege==='SELECT'&&!g.grantable));
  assert.ok(grants.some(g=>g.scope==='procedure'&&g.object==='nbx_visible_routine'&&g.privilege==='EXECUTE'));
  assert.ok(!grants.some(g=>g.privilege==='PROCESS'||g.privilege==='UPDATE'));
  assert.ok((await readMysqlSessionCounters(db)).bytesReceived>0n);
  await readValue(db);
  await rejectedWrites(db);
  assert.equal(db.closed,false,'expected privilege errors must not corrupt session');
  const description=await describeMysqlPreparedStatement(db,
   'SELECT value AS label FROM nublox_least_privilege_fixture WHERE id=?');
  assert.equal(description.parameters.length,1);
  assert.equal(description.columns[0].originalName,'value');
  await assert.rejects(describeMysqlPreparedStatement(db,'SELECT id FROM nbx_catalogue_private.protected_fixture'),
   e=>e?.code==='DATABASE_ERROR'&&[1044,1142].includes(e.vendorCode));
  let permissionCode;
  await assert.rejects(db.queryText('SELECT id FROM nbx_catalogue_private.protected_fixture'),e=>{
    permissionCode=e.vendorCode;
    return e?.code==='DATABASE_ERROR'&&[1044,1142].includes(permissionCode);
  });
  assert.deepEqual((await readMysqlDiagnostics(db)).conditions,[{level:'Error',code:permissionCode}]);
  await db.transaction(async tx=>{
   await assert.rejects(streamMysqlText(tx,'SELECT id FROM nbx_catalogue_private.protected_fixture',
    ()=>assert.fail('Inaccessible rows must not reach the visitor')),
   e=>e?.code==='DATABASE_ERROR'&&[1044,1142].includes(e.vendorCode));
   const values=[];
   const stream=await streamMysqlText(tx,'SELECT value FROM nublox_least_privilege_fixture',event=>{
    if(event.kind==='row')values.push(event.row.value);
   });
   assert.deepEqual(stream,{resultSets:1,rows:1});
   assert.deepEqual(values,['approved-read-only-test-row']);
   const res=await tx.query('SELECT ? AS scoped_value',[87]);
   assert.equal(res.rows[0].scoped_value,87n);
  });
  await readValue(db);
 }finally{await db.close();}
 assert.equal(db.closed,true);
});

secured('restricted MySQL user retains native prepared statements and read-only cursor access',async()=>{
 const db=await connectDatabase(target());
 try{
  const stmt=await db.prepare('SELECT ? AS statement_value');
  try{
   for(let i=0;i<3;i++)
    assert.equal((await stmt.execute([i])).rows[0].statement_value,BigInt(i));
  }finally{await stmt.close();}
  const values=await db.withCursor(
   'SELECT id, value FROM nublox_least_privilege_fixture WHERE id >= ?',[1],
   async cursor=>{
    const rows=[];
    for await(const {row} of cursor)rows.push(row);
    return rows;
   },{fetchSize:1});
  assert.equal(values.length,1);
  assert.equal(values[0].value,'approved-read-only-test-row');
  await readValue(db);
 }finally{await db.close();}
});

secured('restricted MySQL sessions can be pooled and reset without privilege escalation',async()=>{
 const pool=createDatabasePool(target(),{maxConnections:2,
  acquireTimeoutMs:5000,healthCheckTimeoutMs:2000});
 try{
  await pool.withConnection(async lease=>{
   await readValue(lease);
   await rejectedWrites(lease);
   await lease.query('SET @nublox_readonly_marker = 42');
  });
  await pool.withConnection(async lease=>{
   assert.equal((await lease.query(
    'SELECT @nublox_readonly_marker AS marker')).rows[0].marker,null);
   await readValue(lease);
   const identity=(await lease.query('SELECT CURRENT_USER() AS identity'))
    .rows[0].identity;
   assert.ok(identity.startsWith('nubloxsql_readonly@'));
  });
  assert.ok(pool.stats.size<=2);
  assert.equal(pool.stats.pending,0);
 }finally{await pool.close();}
 assert.equal(pool.stats.size,0);
 assert.equal(pool.stats.pending,0);
});

secured('restricted TLS user rejects plaintext and incorrect credentials without secrets',async()=>{
 if(!tls)return;
 const connection=target();
 const attempted={...connection,security:'isolated-local'};
 delete attempted.ca;
 delete attempted.serverName;
 await assert.rejects(connectDatabase(attempted),error=>error instanceof Error);
 const sentinel='NUBLOX_NEVER_LOG_RESTRICTED_PASSWORD_9184';
 await assert.rejects(connectDatabase({...connection,password:sentinel}),error=>{
  assert.equal(error?.code,'DATABASE_ERROR');
  assert.ok(!String(error.message).includes(sentinel));
  return true;
 });
 const db=await connectDatabase(connection);
 try{
  // The client verified the CA and hostname, and this database account
  // has REQUIRE SSL enforced by MySQL. Do not grant performance_schema
  // access merely to inspect a cipher from the restricted principal.
  assert.equal(db.info.transport,'verified-tls');
  await readValue(db);
 }finally{await db.close();}
});

coldLocal('fresh caching_sha2_password principal fails closed on plaintext loopback',async()=>{
 // A cold newly created account must not trigger an RSA-password fallback
 // over an unverified, plaintext connection. TLS functional coverage uses
 // the same restricted user with the required cryptographic identity check.
 await assert.rejects(connectDatabase(target()),error=>
  error?.code==='AUTH_UNSUPPORTED'&&
  !String(error.message).includes('nublox-test-readonly-credential'));
});

secured('schema catalogue respects restricted principal visibility',async()=>{
 const db=await connectDatabase(target());
 try{
  const page=await listMysqlSchemas(db,{limit:256});
  const names=page.schemas.map(schema=>schema.name);
  assert.equal(page.nextOffset,null);
  assert.ok(names.includes('nublox_test'));
  assert.ok(!names.includes('mysql'),'restricted principal must not discover protected system schema');
  assert.ok(!names.includes('nbx_catalogue_private'),'ungranted application schema must not be disclosed');
  // SHOW DATABASES is an independent server-visible catalogue oracle.
  // Some system schema names can be visible without SELECT on their tables.
  const visible=await db.queryText('SHOW DATABASES');
  assert.ok(visible.rowValues.every(row=>row.length===1&&typeof row[0]==='string'));
  assert.deepEqual([...names].sort(),visible.rowValues.map(row=>row[0]).sort());
  await assert.rejects(db.query('SELECT id FROM nbx_catalogue_private.protected_fixture'),
   error=>error?.code==='DATABASE_ERROR'&&[1044,1142].includes(error.vendorCode));
  await rejectedWrites(db);
  assert.equal(db.closed,false);
 }finally{await db.close();}
});

secured('table catalogue exposes only objects visible to restricted principal',async()=>{
 const db=await connectDatabase(target());
 try{
  const page=await listMysqlTables(db,'nublox_test',{limit:256});
  assert.equal(page.nextOffset,null);
  assert.ok(page.tables.some(t=>t.name===fixture&&t.type==='BASE TABLE'));
  const expected=(await db.queryText('SHOW FULL TABLES FROM nublox_test')).rowValues;
  assert.deepEqual(page.tables.map(t=>[t.name,t.type]),expected);
  assert.deepEqual(await listMysqlTables(db,'nbx_catalogue_private'),{tables:[],nextOffset:null});
  await assert.rejects(db.query('SELECT id FROM nbx_catalogue_private.protected_fixture'),
   e=>e?.code==='DATABASE_ERROR'&&[1044,1142].includes(e.vendorCode));
  await readValue(db);
 }finally{await db.close();}
});

secured('column catalogue respects restricted principal visibility',async()=>{
 const db=await connectDatabase(target());
 try{
  const page=await listMysqlColumns(db,'nublox_test',fixture);
  assert.deepEqual(page.columns.map(c=>[c.name,c.visible,c.generation,c.spatialReferenceSystemId]),
   [['id',true,null,undefined],['value',true,null,undefined],['shape',true,null,4326]]);
  assert.deepEqual(page.columns.map(c=>[c.defaultValue,c.autoIncrement]),
   [[null,false],[{kind:'literal',value:'fallback'},false],[null,false]]);
  const spatial=await getMysqlSpatialReferenceSystem(db,page.columns[2].spatialReferenceSystemId);
  assert.equal(spatial?.organizationCoordinateSystemId,4326);
  const systems=await listMysqlSpatialReferenceSystems(db,{limit:1});
  assert.deepEqual(systems.systems,[await getMysqlSpatialReferenceSystem(db,0)]);
  assert.equal(systems.nextOffset,1);
  assert.deepEqual(await listMysqlColumns(db,'nbx_catalogue_private','protected_fixture'),{columns:[],nextOffset:null});
  await readValue(db);
 }finally{await db.close();}
});

secured('routine catalogue preserves withheld bodies and hides inaccessible routines',async()=>{
 const db=await connectDatabase(target());
 try{
  const visible=await listMysqlRoutines(db,'nublox_test');
  assert.ok(visible.routines.some(r=>r.name==='nbx_visible_routine'&&r.kind==='PROCEDURE'));
  const granted=await getMysqlRoutineDefinition(db,'nublox_test','nbx_visible_routine','PROCEDURE');
  assert.equal(granted.body,null);
  const ddl=await getMysqlObjectDefinition(db,{kind:'procedure',schema:'nublox_test',name:'nbx_visible_routine'});
  assert.equal(ddl.definition,null);
  const parameters=await listMysqlRoutineParameters(db,'nublox_test','nbx_visible_routine','PROCEDURE');
  assert.deepEqual(parameters.parameters.map(p=>[p.ordinalPosition,p.mode,p.name,p.dataType]),
   [[1,'IN','input_value','int']]);
  assert.deepEqual(await listMysqlRoutineParameters(db,'nbx_catalogue_private','nbx_hidden_routine','PROCEDURE'),
   {parameters:[],nextOffset:null});
  assert.deepEqual((await listMysqlRoutines(db,'nbx_catalogue_private')).routines,[]);
  assert.equal(await getMysqlRoutineDefinition(db,'nbx_catalogue_private','nbx_hidden_routine','PROCEDURE'),null);
 }finally{await db.close();}
});

secured('a table SELECT grant does not expose trigger declarations',async()=>{
 const db=await connectDatabase(target());
 try{
  await readValue(db);
  assert.deepEqual(await listMysqlTriggers(db,'nublox_test'),{triggers:[],nextOffset:null});
 }finally{await db.close();}
});

secured('a schema SELECT grant does not expose event declarations',async()=>{
 const db=await connectDatabase(target());
 try{
  await readValue(db);
  assert.deepEqual(await listMysqlEvents(db,'nublox_test'),{events:[],nextOffset:null});
 }finally{await db.close();}
});

secured('partition catalogue respects table visibility',async()=>{
 const db=await connectDatabase(target());
 try{
  const {partitions}=await listMysqlPartitions(db,'nublox_test','nbx_partition_fixture');
  assert.deepEqual(partitions.map(p=>[p.ordinalPosition,p.method,p.subpartition]),
   [[1,'HASH',null],[2,'HASH',null]]);
  assert.deepEqual(await listMysqlPartitions(db,'nbx_catalogue_private','nbx_partition_fixture'),
   {partitions:[],nextOffset:null});
 }finally{await db.close();}
});

secured('InnoDB tablespace privileges preserve the native permission error',async()=>{
 const db=await connectDatabase(target());
 try{
  await assert.rejects(listMysqlInnoDbTablespaces(db),e=>e.code==='DATABASE_ERROR'&&e.vendorCode===1227);
  // MySQL can emit this denial after starting a result set.
  if(!db.closed) await readValue(db);
 }finally{await db.close();}
});

secured('account identity and active roles require only the caller account',async()=>{
 const db=await connectDatabase(target());
 try{
  const identity=await readMysqlAccountIdentity(db);
  assert.match(identity.effectiveAccount,/^nubloxsql_readonly@/);
  assert.equal(identity.proxyAccount,null);
  assert.deepEqual(await listMysqlRoles(db,'active'),{roles:[],nextOffset:null});
 }finally{await db.close();}
});
