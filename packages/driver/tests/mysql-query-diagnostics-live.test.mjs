import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {connectDatabase} from '../dist/index.js';

const tls=process.env.NUBLOX_LIVE_MYSQL_TLS==='1';
const live=tls||process.env.NUBLOX_LIVE_MYSQL==='1'?test:test.skip;
live('native duplicate-key diagnostics retain SQLSTATE without echoing the bound value',async()=>{
 const db=await connectDatabase({engine:'mysql',host:'127.0.0.1',port:Number(tls?process.env.MYSQL_TLS_PORT||3307:process.env.MYSQL_PORT||3306),
  user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
  database:'nublox_test',security:tls?'verified-tls':'isolated-local',
  ...(tls?{serverName:'localhost',ca:readFileSync(process.env.NUBLOX_TLS_CA_FILE,'utf8')}:{})});
 const value='nublox-fixture-public-value-marker';
 try{
  await db.queryText('CREATE TEMPORARY TABLE nbx_redaction_probe (v VARCHAR(100) PRIMARY KEY)');
  const sql='INSERT INTO nbx_redaction_probe VALUES (?)';
  await db.query(sql,[value]);
  for(const operation of [
   ()=>db.query(sql,[value]),
   ()=>db.queryText("INSERT INTO nbx_redaction_probe VALUES ('nublox-fixture-public-value-marker')")
  ]){
   await assert.rejects(operation(),error=>
    error.code==='DATABASE_ERROR'&&error.vendorCode===1062&&error.sqlState==='23000'&&
    error.message==='MySQL rejected the command'&&!String(error.stack).includes(value));
  }
  assert.equal(db.closed,false);
  assert.deepEqual((await db.query('SELECT COUNT(*) FROM nbx_redaction_probe')).rowValues,[[1n]]);
 }finally{await db.close();}
});
