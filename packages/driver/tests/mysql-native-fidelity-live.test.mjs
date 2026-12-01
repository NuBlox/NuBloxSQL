import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {connectDatabase} from '../dist/index.js';

const tls=process.env.NUBLOX_LIVE_MYSQL_TLS==='1';
const live=tls||process.env.NUBLOX_LIVE_MYSQL==='1'?test:test.skip;
const target={
  engine:'mysql',host:'127.0.0.1',
  port:Number(tls?process.env.MYSQL_TLS_PORT||3307:process.env.MYSQL_PORT||3306),
  user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
  database:'nublox_test',security:tls?'verified-tls':'isolated-local',
  ...(tls?{serverName:'localhost',ca:readFileSync(process.env.NUBLOX_TLS_CA_FILE,'utf8')}:{})
 };
live('MySQL spatial values preserve native SRID, WKB and NULL across both result protocols',async()=>{
 const db=await connectDatabase(target);
 try{
  await db.queryText('CREATE TEMPORARY TABLE nbx_spatial_probe (id INT PRIMARY KEY, pt POINT SRID 3857)');
  await db.queryText("INSERT INTO nbx_spatial_probe VALUES (1,ST_PointFromText('POINT(1 2)',3857)),(2,NULL)");
  const sql='SELECT pt,ST_AsWKB(pt),ST_SRID(pt) FROM nbx_spatial_probe ORDER BY id';
  const binary=(await db.query(sql)).rowValues;
  const text=(await db.queryText(sql)).rowValues;
  assert.deepEqual(binary,text);
  const [[native,wkb,srid],nulls]=binary;
  assert.equal(srid,3857n);
  assert.deepEqual(nulls,[null,null,null]);
  assert.ok(Buffer.isBuffer(native)&&Buffer.isBuffer(wkb));
  assert.equal(native.readUInt32LE(0),3857);
  assert.deepEqual(native.subarray(4),wkb);
  assert.equal(wkb.toString('hex'),'0101000000000000000000f03f0000000000000040');
  await db.query('INSERT INTO nbx_spatial_probe VALUES (3,ST_GeomFromWKB(?,?))',[wkb,srid]);
  assert.deepEqual((await db.query('SELECT pt FROM nbx_spatial_probe WHERE id=3')).rowValues,[[native]]);
 }finally{await db.close();}
});

live('MySQL 8.4 text ZEROFILL preserves unsigned BIGINT at maximum display width',async t=>{
 const db=await connectDatabase(target);
 try{
  if(!db.info.version.startsWith('8.4.')){t.skip('MySQL 8.4 display-width qualification');return;}
  await db.queryText('CREATE TEMPORARY TABLE nbx_zerofill_probe (n BIGINT(255) UNSIGNED ZEROFILL)');
  const max=18446744073709551615n;
  await db.query('INSERT INTO nbx_zerofill_probe VALUES (?)',[max]);
  assert.deepEqual((await db.queryText('SELECT n,CHAR_LENGTH(CAST(n AS CHAR)) FROM nbx_zerofill_probe')).rowValues,
   [[max,255n]]);
  assert.deepEqual((await db.query('SELECT n FROM nbx_zerofill_probe')).rowValues,[[max]]);
 }finally{await db.close();}
});

live('Greek, Latin5 and Hebrew preserve the server Unicode repertoire in both protocols',async()=>{
 const db=await connectDatabase(target);
 try{
  for(const charset of ['greek','latin5','hebrew']){
   await db.queryText("SET SESSION character_set_results='utf8mb4'");
   const value="CONVERT(UNHEX(LPAD(HEX(i),2,'0')) USING "+charset+')';
   const utf8='CONVERT('+value+' USING utf8mb4)';
   const sql='WITH RECURSIVE n AS (SELECT 0 i UNION ALL SELECT i+1 FROM n WHERE i<255) '+
    'SELECT i,HEX('+utf8+'),HEX(CONVERT('+utf8+' USING '+charset+')) FROM n ORDER BY i';
   const {rowValues}=await db.queryText(sql);
   const valid=rowValues.filter(([raw,,roundtrip])=>
    roundtrip.toLowerCase()===Buffer.from([Number(raw)]).toString('hex'));
   const bytes=Buffer.from(valid.map(([raw])=>Number(raw)));
   const expected=Buffer.concat(valid.map(([,code])=>Buffer.from(code,'hex'))).toString('utf8');
   assert.equal(valid.length,{greek:250,latin5:256,hebrew:220}[charset]);
   await db.queryText("SET SESSION character_set_results='"+charset+"'");
   const probe="SELECT _"+charset+" X'"+bytes.toString('hex')+"' AS value";
   for(const result of [await db.queryText(probe),await db.query(probe)])
    assert.deepEqual(result.rowValues,[[expected]],charset+' repertoire');
  }
 }finally{await db.close();}
});

live('SJIS and GB2312 retain MySQL punctuation distinct from CP932 and GBK',async()=>{
 const db=await connectDatabase(target);
 try{
  for(const [charset,bytes] of [
   ['sjis','5c815f81608161817c8191819281ca7e'],['gb2312','61a1a4a1aa62'],
   ['cp932','815f81608161817c8191819281ca'],['gbk','61a1a4a1aa62']
  ]){
   const literal="_"+charset+" X'"+bytes+"'";
   await db.queryText("SET SESSION character_set_results='utf8mb4'");
   const expected=(await db.queryText('SELECT CONVERT('+literal+' USING utf8mb4)')).rowValues[0][0];
   await db.queryText("SET SESSION character_set_results='"+charset+"'");
   for(const result of [await db.queryText('SELECT '+literal),await db.query('SELECT '+literal)])
    assert.deepEqual(result.rowValues,[[expected]],charset+' punctuation');
  }
 }finally{await db.close();}
});
