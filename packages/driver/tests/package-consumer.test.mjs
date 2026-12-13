import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,existsSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {runNpm} from '../../../tools/release/npm-command.mjs';

const root=fileURLToPath(new URL('../../../',import.meta.url));
const consumer=`
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {rootCertificates} from 'node:tls';
import {describeMysqlPreparedStatement,getMysqlSpatialReferenceSystem,listMysqlSpatialReferenceSystems,readMysqlDiagnostics,readMysqlSessionCounters,streamMysqlText} from '@nublox/driver';
import {connectDatabase,createDatabasePool,DriverError,listMysqlSchemas,listMysqlTables,listMysqlColumns,listMysqlIndexes,listMysqlKeys,listMysqlConstraints,listMysqlDependencies,listMysqlViewDependencies,listMysqlViews,mysqlSavepoint,readMysqlSessionState,MysqlDecimal,MysqlJson,MysqlTime,MysqlDate,MysqlDateTime,MysqlLongData,insertMysqlRows,listMysqlRoutines,getMysqlRoutineDefinition,executeMysqlBatch,listMysqlRoutineParameters,listMysqlTriggers,listMysqlEvents,listMysqlPartitions,getMysqlObjectDefinition,listMysqlStorageEngines,listMysqlInnoDbTablespaces,listMysqlInnoDbTableStorage,listMysqlRoles,readMysqlAccountIdentity,readMysqlServerConfiguration,readMysqlEffectiveGrants,readMysqlPrivilegeGrants,listMysqlCharacterSets,listMysqlCollations,readMysqlCharacterDefaults} from '@nublox/driver';
assert.equal(typeof connectDatabase,'function');
assert.equal(typeof createDatabasePool,'function');
assert.equal(typeof DriverError,'function');
assert.equal(typeof listMysqlSchemas,'function');
assert.equal(typeof listMysqlTables,'function');
assert.equal(typeof listMysqlIndexes,'function');
assert.equal(typeof listMysqlKeys,'function');
assert.equal(typeof readMysqlSessionState,'function');
assert.equal(typeof readMysqlSessionCounters,'function');
await assert.rejects(connectDatabase({engine:'unknown'}),error=>error.code==='UNSUPPORTED_ENGINE');
if(process.env.NUBLOX_LIVE_MYSQL_TLS==='1'){
  const target={
    engine:'mysql',host:'127.0.0.1',port:Number(process.env.MYSQL_TLS_PORT||3307),
    user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
    database:'nublox_test',security:'verified-tls',serverName:'localhost',minTlsVersion:'TLSv1.2',
    ca:readFileSync(process.env.NUBLOX_TLS_CA_FILE,'utf8')
  };
  await assert.rejects(connectDatabase({...target,ca:rootCertificates[0]}),e=>e.code==='TLS_FAILED');
  await assert.rejects(connectDatabase({...target,serverName:'unmatched.nublox.invalid'}),e=>e.code==='TLS_FAILED');
  const pool=createDatabasePool(target,{maxConnections:1});
  try{
    await assert.rejects(pool.withConnection(async()=>assert.fail('cancelled installed checkout'),{
      signal:AbortSignal.abort()
    }),{code:'CANCELLED'});
    assert.equal(pool.stats.created,0);
    const firstId=await pool.withConnection(async session=>{
      assert.equal(session.info.transport,'verified-tls');
      assert.match(session.info.tls.protocol,/^TLSv1\.[23]$/);
      assert.match(session.info.tls.cipherSuite,/^TLS_[A-Z0-9_]+$/);
      assert.ok(Object.isFrozen(session.info.tls));
      const description=await describeMysqlPreparedStatement(session,'SELECT CAST(? AS SIGNED) AS item');
      assert.equal(description.parameters.length,1);
      assert.equal(description.columns[0].name,'item');
      await session.queryText("SELECT CAST('diagnostic' AS SIGNED)");
      const diagnostics=await readMysqlDiagnostics(session);
      assert.ok((await readMysqlSessionCounters(session)).bytesReceived>0n);
      assert.deepEqual(diagnostics.conditions,[{level:'Warning',code:1292}]);
      assert.equal(Number(diagnostics.totalConditions),1);
      assert.equal((await getMysqlSpatialReferenceSystem(session,4326)).name,'WGS 84');
      const referencePage=await listMysqlSpatialReferenceSystems(session,{limit:1});
      assert.equal(referencePage.systems[0].id,0);
      assert.equal(referencePage.nextOffset,1);
      assert.ok((await listMysqlViews(session,'nublox_test',{limit:1})).views.length<=1);
      await session.transaction(async tx=>{
        const values=[];
        const report=await streamMysqlText(tx,'SELECT 23 AS marker',event=>{
          if(event.kind==='row')values.push(event.row.marker);
        });
        assert.deepEqual(report,{resultSets:1,rows:1});
        assert.deepEqual(values,[23n]);
      },{accessMode:'read-only'});
      if(process.env.NUBLOX_TEST_MYSQL_VERSION)
        assert.equal(session.info.version,process.env.NUBLOX_TEST_MYSQL_VERSION);
      assert.equal((await session.queryText("SHOW SESSION STATUS LIKE 'Ssl_cipher'")).rows[0].Value.length>0,true);
      const exact='90071992547409.125';
      const parameter=new MysqlDecimal(exact);
      const duration=await session.query('SELECT CAST(? AS TIME(6)) AS duration',
        [new MysqlTime('-26:03:04.123456')]);
      assert.deepEqual(duration.rowValues,[['-26:03:04.123456']]);
      const dates=await session.query('SELECT CAST(? AS DATE), CAST(? AS DATETIME(6))',[
        new MysqlDate('2024-02-29'),new MysqlDateTime('2024-02-29 12:34:56.123456')
      ]);
      assert.deepEqual(dates.rowValues,[['2024-02-29','2024-02-29 12:34:56.123456']]);
      const document=await session.query('SELECT JSON_TYPE(?), JSON_TYPE(?)',[new MysqlJson('null'),null]);
      assert.deepEqual(document.rowValues,[['NULL',null]]);
      const blob=new MysqlLongData(2,async function*(){yield new Uint8Array([0,255]);});
      const streamedText=new MysqlLongData(3,async function*(){
        yield Uint8Array.of(0xe9);
        yield Uint8Array.of(0x9b,0xaa);
      },'utf8');
      const statement=await session.prepare('SELECT CAST(? AS DECIMAL(17,3)), CAST(? AS BINARY), CAST(? AS CHAR)');
      try{
        const result=await statement.execute([parameter,blob,streamedText]);
        assert.deepEqual(result.rowValues,[[exact,Buffer.from([0,255]),'雪']]);
      }finally{await statement.close();}
      const streamedBatch=await executeMysqlBatch(session,'SELECT CAST(? AS CHAR)',
        [[streamedText],['inline']],{mode:'non-atomic'});
      assert.equal(streamedBatch.outcome,'completed');
      assert.deepEqual(streamedBatch.items.map(item=>item.results[0].rowValues[0][0]),['雪','inline']);
      const cursorText=await session.withCursor('SELECT CAST(? AS CHAR)',[streamedText],async cursor=>{
        const first=await cursor.next();
        assert.equal(first.done,false);
        return first.value.values[0];
      });
      assert.equal(cursorText,'雪');
      await session.queryText('CREATE TEMPORARY TABLE nbx_package_ack (id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY, payload INT) AUTO_INCREMENT=9007199254740992');
      const prepared=await session.query('INSERT INTO nbx_package_ack (payload) VALUES (?)',[11]);
      const text=await session.queryText('INSERT INTO nbx_package_ack (payload) VALUES (22)');
      assert.deepEqual([prepared.insertId,text.insertId],[9007199254740992n,9007199254740993n]);
      assert.deepEqual([prepared.affectedRows,text.affectedRows],[1,1]);
      assert.deepEqual((await session.queryText('SELECT id FROM nbx_package_ack ORDER BY id')).rowValues,
        [[9007199254740992n],[9007199254740993n]]);
      await session.queryText('SET @nublox_tls_consumer = 1');
      return (await session.queryText('SELECT CONNECTION_ID()')).rowValues[0][0];
    });
    await pool.withConnection(async session=>{
      const result=await session.queryText('SELECT CONNECTION_ID(), @nublox_tls_consumer');
      assert.deepEqual(result.rowValues,[[firstId,null]]);
    });
  }finally{await pool.close();}
  for(const field of ['size','idle','active','pending','connecting'])assert.equal(pool.stats[field],0);
}
if(process.env.NUBLOX_LIVE_MYSQL==='1'){
  const session=await connectDatabase({
    engine:'mysql',host:'127.0.0.1',port:Number(process.env.MYSQL_PORT||3306),
    user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
    database:'nublox_test',security:'isolated-local',queueTimeoutMs:100
  });
  try{
    const catalogue=await listMysqlSchemas(session,{limit:1});
    assert.equal(catalogue.schemas.length,1);
    assert.ok((await listMysqlTables(session,'nublox_test',{limit:1})).tables.length<=1);
    assert.equal((await readMysqlSessionState(session)).schema,'nublox_test');
    assert.equal((await readMysqlCharacterDefaults(session)).schema,'nublox_test');
    const blob=new MysqlLongData(2,async function*(){yield new Uint8Array([0,255]);});
    assert.deepEqual((await session.query('SELECT CAST(? AS BINARY) AS payload',[blob])).rowValues,
      [[Buffer.from([0,255])]]);

    assert.deepEqual((await listMysqlViewDependencies(session,'nublox_test','missing_test_view','outgoing')).dependencies,[]);
    assert.ok((await readMysqlServerConfiguration(session)).sessionMaxAllowedPacketBytes>0);
    const characterSets=await listMysqlCharacterSets(session,{limit:256});
    assert.equal(characterSets.characterSets.find(set=>set.name==='utf8mb4').maxBytesPerCharacter,4);
    const collationPage=await listMysqlCollations(session,{characterSet:'utf8mb4',limit:1});
    assert.equal(collationPage.collations[0].characterSet,'utf8mb4');
    assert.ok((await readMysqlAccountIdentity(session)).effectiveAccount.includes('@'));
    assert.ok((await listMysqlRoles(session,'active')).roles.length<=64);
    assert.ok((await readMysqlEffectiveGrants(session)).some(grant=>grant.startsWith('GRANT ')));
    const engines=await listMysqlStorageEngines(session);
    assert.ok(engines.engines.some(engine=>engine.name==='InnoDB'&&engine.transactions));
    const tablespaces=await listMysqlInnoDbTablespaces(session,{limit:1});
    assert.ok(tablespaces.tablespaces[0].pageSizeBytes>0);
    const typedGrants=await readMysqlPrivilegeGrants(session);
    assert.ok(typedGrants.some(grant=>grant.scope==='global'&&grant.action==='grant'));
    const storage=await listMysqlInnoDbTableStorage(session,{limit:1});
    assert.equal(typeof storage.entries[0].tableId,'bigint');
    const ddl=await getMysqlObjectDefinition(session,{kind:'procedure',schema:'nublox_test',name:'nublox_multi_result'});
    assert.match(ddl.definition,/CREATE.*PROCEDURE/i);
    await session.queryText('CREATE TABLE nbx_package_column_attributes (id INT PRIMARY KEY DEFAULT 0, calculated INT GENERATED ALWAYS AS (id+1) STORED INVISIBLE, position POINT SRID 0)');
    try{
      const attributes=await listMysqlColumns(session,'nublox_test','nbx_package_column_attributes');
      assert.deepEqual(attributes.columns.map(c=>[c.visible,c.generation?.storage??null,c.spatialReferenceSystemId]),
        [[true,null,undefined],[false,'STORED',undefined],[true,null,0]]);
      assert.deepEqual(attributes.columns[0].defaultValue,{kind:'literal',value:'0'});
      assert.equal(attributes.columns[0].autoIncrement,false);
    }finally{
      await session.queryText('DROP TABLE nbx_package_column_attributes');
    }
    assert.deepEqual(await listMysqlTriggers(session,'nbx_absent_consumer_trigger_fixture'),
      {triggers:[],nextOffset:null});
    assert.deepEqual(await listMysqlEvents(session,'nbx_absent_consumer_event_fixture'),
      {events:[],nextOffset:null});
    assert.deepEqual(await listMysqlPartitions(session,'nublox_test','nbx_absent_consumer_partition_fixture'),
      {partitions:[],nextOffset:null});
    assert.deepEqual(await listMysqlKeys(session,'nublox_test','nbx_absent_consumer_key_fixture'),
      {components:[],nextOffset:null});
    await session.queryText("SET SESSION session_track_transaction_info='CHARACTERISTICS'");
    await session.transaction(async tx=>{
      assert.equal((await tx.query('SELECT 1 AS marker')).rows[0].marker,1n);
    });
    assert.deepEqual(await listMysqlConstraints(session,'nublox_test','nbx_absent_consumer_key_fixture'),
      {constraints:[],nextOffset:null});
    assert.deepEqual(await listMysqlDependencies(session,'nublox_test','nbx_absent_consumer_key_fixture','incoming'),
      {dependencies:[],nextOffset:null});

    await session.transaction(async tx=>{
      await mysqlSavepoint(tx,'packaged_savepoint');
      await mysqlSavepoint(tx,'packaged_savepoint','release');
    },{isolationLevel:'read-committed',accessMode:'read-only'});
    await session.queryText('CREATE TEMPORARY TABLE nbx_package_bulk (id INT PRIMARY KEY, amount DECIMAL(30,3))');
    const exactAmount='12345678901234567890.001';
    const inserted=await insertMysqlRows(session,{table:'nbx_package_bulk',columns:['id','amount']},
      [[1,new MysqlDecimal(exactAmount)],[2,null]]);
    assert.equal(inserted.affectedRows,2);
    const bulkRows=await session.query('SELECT amount FROM nbx_package_bulk ORDER BY id');
    assert.deepEqual(bulkRows.rowValues,[[exactAmount],[null]]);
    const routines=await listMysqlRoutines(session,'nublox_test');
    assert.ok(routines.routines.some(r=>r.name==='nublox_multi_result'&&r.kind==='PROCEDURE'));
    const routine=await getMysqlRoutineDefinition(session,'nublox_test','nublox_multi_result','PROCEDURE');
    assert.match(routine.body,/SELECT/i);
    const parameters=await listMysqlRoutineParameters(session,'nublox_test','nublox_multi_result','PROCEDURE');
    assert.deepEqual(parameters.parameters.map(p=>[p.ordinalPosition,p.mode,p.name,p.dataType]),
      [[1,'IN','p','bigint']]);
    const batch=await executeMysqlBatch(session,'SELECT ? AS value',[[1],[2]],{mode:'non-atomic'});
    assert.equal(batch.outcome,'completed');
    assert.deepEqual(batch.items.map(item=>item.results[0].rowValues[0][0]),[1n,2n]);
    const result=await session.query('SELECT ? AS consumer_value',[41]);
    assert.equal(result.rows[0].consumer_value,41n);
    const negativeDecimal=await session.query('SELECT CAST(-1.20 AS DECIMAL(5,2)) AS exact_value');
    assert.equal(negativeDecimal.rowValues[0][0],'-1.20');
    const held=Promise.withResolvers();
    const entered=Promise.withResolvers();
    const transaction=session.transaction(async()=>{
      entered.resolve();
      await held.promise;
    });
    try{
      await Promise.race([entered.promise,transaction]);
      await assert.rejects(session.query('SELECT 1'),e=>e.code==='TIMEOUT');
      assert.equal(session.closed,false);
    }finally{
      held.resolve();
      await transaction;
    }
    const decimal=await session.query('SELECT CAST(? AS DECIMAL(30,3)) AS value',
      [new MysqlDecimal('12345678901234567890.001')]);
    assert.equal(decimal.rows[0].value,'12345678901234567890.001');
    const multi=await session.queryResults('CALL nublox_multi_result(?)',[55]);
    assert.equal(multi.length,3);
    assert.equal(multi[0].rows[0].initial_value,55n);
    assert.equal(multi[1].rows[0].second_value,56n);
    assert.deepEqual(multi[2].rows,[]);

    const duplicate=await session.query('SELECT ? AS dupe, ? AS dupe',[1,2]);
    assert.deepEqual(duplicate.columnKeys,['dupe','dupe#2']);
    assert.deepEqual(duplicate.rowValues,[[1n,2n]]);
    assert.equal(duplicate.rows[0].dupe,1n);
    assert.equal(duplicate.rows[0]['dupe#2'],2n);

    const cancelled=new AbortController();
    cancelled.abort();
    await assert.rejects(
      session.query('SELECT 1',[],{signal:cancelled.signal}),
      error=>error.code==='CANCELLED'
    );
    assert.equal(session.closed,false);
    assert.equal((await session.query('SELECT ? AS still_connected',[42])).rows[0].still_connected,42n);
    const streamed=await session.withCursor(
      'SELECT ? AS id UNION ALL SELECT ?',[1,2],async cursor=>{
        const values=[];
        for await(const item of cursor)values.push(item.row.id);
        return values;
      },{fetchSize:1});
    assert.deepEqual(streamed,[1n,2n]);

    const statement=await session.prepare('SELECT ? AS packaged_statement');
    try{
      assert.equal(statement.parameterCount,1);
      assert.equal((await statement.execute([43])).rows[0].packaged_statement,43n);
      assert.equal((await statement.execute([44])).rows[0].packaged_statement,44n);
    }finally{await statement.close();}
    await assert.rejects(statement.execute([45]),e=>e.code==='CONNECTION_CLOSED');
  }finally{await session.close();}
  assert.equal(session.closed,true);
  const pool=createDatabasePool({
    engine:'mysql',host:'127.0.0.1',port:Number(process.env.MYSQL_PORT||3306),
    user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
    database:'nublox_test',security:'isolated-local'
  },{maxConnections:1});
  try{
    const first=await pool.withConnection(async borrowed=>{
      await borrowed.query('SET @nublox_consumer_pool = 246');
      return (await borrowed.query('SELECT CONNECTION_ID() AS id')).rows[0].id;
    });
    await pool.withConnection(async borrowed=>{
      assert.equal((await borrowed.query('SELECT @nublox_consumer_pool AS marker')).rows[0].marker,null);
      assert.equal((await borrowed.query('SELECT CONNECTION_ID() AS id')).rows[0].id,first);
      const statement=await borrowed.prepare('SELECT ? AS pooled_statement');
      try {
        assert.equal((await statement.execute([46])).rows[0].pooled_statement,46n);
      }finally {await statement.close();}

    });
    await pool.withConnection(async borrowed=>{
      await borrowed.queryText('USE information_schema');
    });
    await pool.withConnection(async borrowed=>{
      const result=await borrowed.query('SELECT DATABASE(), CONNECTION_ID()');
      assert.equal(result.rowValues[0][0],'nublox_test');
      assert.notEqual(result.rowValues[0][1],first);
    });
  }finally{await pool.close();}
  assert.equal(pool.closed,true);
  assert.ok(pool.stats.healthChecks>=2);
  assert.equal(pool.stats.healthFailures,0);
  assert.equal(pool.stats.size,0);
}
`;

test('packed driver installs and works from unrelated ESM and CommonJS applications',()=>{
  const temp=mkdtempSync(join(tmpdir(),'nublox-driver-consumer-'));
  try{
    const filename=runNpm(['pack','--silent','--workspace','@nublox/driver','--pack-destination',temp],{cwd:root,encoding:'utf8'}).trim().split('\n').at(-1);
    assert.match(filename,/\.tgz$/);
    const archive=join(temp,filename);
    assert.ok(existsSync(archive),'npm pack must produce a package archive');
    runNpm(['install','--offline','--no-audit','--no-fund','--ignore-scripts','--prefix',temp,archive],{cwd:temp,stdio:'pipe'});
    const script=join(temp,'consumer.mjs');
    writeFileSync(script,consumer);
    execFileSync(process.execPath,[script],{cwd:temp,stdio:'pipe',env:process.env});
    const commonjs=join(temp,'consumer.cjs');
    writeFileSync(commonjs,`
const assert = require('node:assert/strict');
import('@nublox/driver').then(driver => {
  assert.equal(typeof driver.connectDatabase, 'function');
  assert.equal(typeof driver.createDatabasePool, 'function');
});
`);
    execFileSync(process.execPath,[commonjs],{cwd:temp,stdio:'pipe',env:process.env});
  }finally{rmSync(temp,{recursive:true,force:true});}
});
