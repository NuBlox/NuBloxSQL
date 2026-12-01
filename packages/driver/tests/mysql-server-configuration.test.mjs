import assert from 'node:assert/strict';
import {test} from 'node:test';
import {connectDatabase,readMysqlServerConfiguration} from '../dist/index.js';

test('server configuration is bounded and rejects invalid native flags',async()=>{
 const row=[2n,0n,1n,Buffer.from('InnoDB'),67108864n,0n,1n];
 const signal=new AbortController().signal;
 const session={info:{engine:'mysql'},query:async(sql,params,options)=>{
  assert.match(sql,/^SELECT @@global.lower_case_table_names/);
  assert.deepEqual(params,[]);
  assert.deepEqual(options,{signal,timeoutMs:750});
  return {rowValues:[row]};
 }};
 const result=await readMysqlServerConfiguration(session,{signal,timeoutMs:750});
 assert.deepEqual(result,{lowerCaseTableNames:2,defaultStorageEngine:'InnoDB',sessionMaxAllowedPacketBytes:67108864,
  readOnly:false,superReadOnly:true,sessionRequiresPrimaryKeys:false,innodbFilePerTable:true});
 assert.ok(Object.isFrozen(result));
 row[2]=2n;
 await assert.rejects(readMysqlServerConfiguration(session,{signal,timeoutMs:750}),e=>e.code==='PROTOCOL_ERROR');
});

const live=process.env.NUBLOX_LIVE_MYSQL==='1'?test:test.skip;
live('native MySQL configuration distinguishes server and selected session settings',async()=>{
 const db=await connectDatabase({engine:'mysql',host:'127.0.0.1',port:Number(process.env.MYSQL_PORT||3306),
  user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
  database:'nublox_test',security:'isolated-local'});
 try{
  await db.queryText("SET SESSION character_set_results='binary'");
  await db.queryText('SET SESSION sql_require_primary_key=ON');
  const original=await readMysqlServerConfiguration(db);
  assert.equal(original.sessionRequiresPrimaryKeys,true);
  assert.ok([0,1,2].includes(original.lowerCaseTableNames));
  const expected=(await db.query('SELECT @@session.max_allowed_packet',[])).rowValues[0][0];
  assert.equal(original.sessionMaxAllowedPacketBytes,Number(expected));
  await db.queryText('SET SESSION sql_require_primary_key=OFF');
  assert.deepEqual(await readMysqlServerConfiguration(db),{...original,sessionRequiresPrimaryKeys:false});
 }finally{await db.close();}
});
