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
live('MySQL spatial values preserve native SRID, WKB and NULL in text, prepared and cursor results',async()=>{
 const db=await connectDatabase(target);
 try{
  assert.equal(db.info.transport,tls?'verified-tls':'isolated-local');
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
  const cursorRows=await db.withCursor(sql,[],async cursor=>{
   const rows=[];
   for await(const row of cursor)rows.push(row.values);
   return rows;
  },{fetchSize:2});
  // With three rows and a fetch size of two, the round-tripped geometry is
  // delivered in a partial final batch.
  assert.deepEqual(cursorRows,[[native,wkb,srid],nulls,[native,wkb,srid]]);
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
   ['sjis','5c815f81608161817c8191819281ca7e1a1c7f'],['gb2312','61a1a4a1aa62'],
   ['cp932','815f81608161817c8191819281ca1a1c7f'],['gbk','61a1a4a1aa62']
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

live('Big5, EUC-KR and GB18030 return MySQL vendor extensions in both protocols',async()=>{
 const db=await connectDatabase(target);
 try{
  for(const [charset,bytes,expected] of [
   ['big5','61a145a15ac6a5c7e9a4a462','a•�ぁ①中b'],
   ['euckr','61a2e6a2e7c7d162','a€®한b'],
   ['gb18030','61a3a0a6d9843182369439fc36fe5962','a\ue5e5\ue78d\ufe10😀\ue81eb']
  ]){
   const literal="_"+charset+" X'"+bytes+"'";
   await db.queryText("SET SESSION character_set_results='utf8mb4'");
   assert.deepEqual((await db.queryText('SELECT CONVERT('+literal+' USING utf8mb4)')).rowValues,
    [[expected]],charset+' server conversion');
   await db.queryText("SET SESSION character_set_results='"+charset+"'");
   for(const result of [await db.queryText('SELECT '+literal),await db.query('SELECT '+literal)])
    assert.deepEqual(result.rowValues,[[expected]],charset+' native result');
  }
 }finally{await db.close();}
});

live('fixed and variable binary, BIT(64), ENUM, SET and BOOLEAN preserve native representations in text, prepared and cursor results',async()=>{
 const db=await connectDatabase(target);
 try{
  await db.queryText(`CREATE TEMPORARY TABLE nbx_representations(
    id INT PRIMARY KEY, fixed BINARY(4), variable VARBINARY(4), bits BIT(64),
    choice ENUM('é','東京') CHARACTER SET utf8mb4,
    choices SET('é','東京') CHARACTER SET utf8mb4, truth BOOLEAN,
    s BIGINT, us SMALLINT UNSIGNED)`);
  const bytes=Buffer.from([0,255]);
  await db.query("INSERT INTO nbx_representations VALUES (1,?,?,X'FFFFFFFFFFFFFFFF',?,?,?,?,?)",
   [bytes,bytes,'東京','東京,é',true,-9223372036854775808n,65535]);
  await db.query("INSERT INTO nbx_representations VALUES (2,?,?,X'0000000000000000',?,?,?,?,?)",
   [Buffer.alloc(0),Buffer.alloc(0),'é','',false,9223372036854775807n,0]);
  await db.query('INSERT INTO nbx_representations VALUES (3,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL)');
  const sql='SELECT fixed,variable,bits,choice,choices,truth,s,us FROM nbx_representations ORDER BY id';
  const expected=[
   [Buffer.from([0,255,0,0]),bytes,Buffer.alloc(8,255),'東京','é,東京',1,-9223372036854775808n,65535],
   [Buffer.alloc(4),Buffer.alloc(0),Buffer.alloc(8),'é','',0,9223372036854775807n,0],
   Array(8).fill(null)
  ];
  for(const result of [await db.queryText(sql),await db.query(sql)])
   assert.deepEqual(result.rowValues,expected);
  const cursorRows=await db.withCursor(sql,[],async cursor=>{
   const rows=[];
   for await(const row of cursor)rows.push(row.values);
   return rows;
  },{fetchSize:2});
  assert.deepEqual(cursorRows,expected);
  assert.deepEqual((await db.query(sql)).rowValues,expected);
 }finally{await db.close();}
});

live('TIMESTAMP follows session timezone with unchanged DATETIME, instant and six-place precision in text, prepared and cursor results',async()=>{
 const db=await connectDatabase(target);
 try{
  await db.queryText("SET SESSION time_zone='+00:00'");
  await db.queryText('CREATE TEMPORARY TABLE nbx_timezones (a TIMESTAMP(6),b DATETIME(6))');
  const utc='2024-02-29 23:45:01.123456';
  await db.query('INSERT INTO nbx_timezones VALUES (?,?)',[utc,utc]);
  const sql='SELECT a,b,UNIX_TIMESTAMP(a) FROM nbx_timezones';
  const expectedInstant=String(Date.parse('2024-02-29T23:45:01Z')/1000)+'.123456';
  for(const [zone,local] of [['+00:00',utc],['+05:30','2024-03-01 05:15:01.123456'],['-03:30','2024-02-29 20:15:01.123456']]){
   await db.queryText("SET SESSION time_zone='"+zone+"'");
   const expected=[[local,utc,expectedInstant]];
   for(const result of [await db.queryText(sql),await db.query(sql)])
    assert.deepEqual(result.rowValues,expected);
   const rows=await db.withCursor(sql,[],async cursor=>{
    const values=[];
    for await(const row of cursor)values.push(row.values);
    return values;
   },{fetchSize:2});
   assert.deepEqual(rows,expected);
  }
 }finally{await db.close();}
});

live('pinned MySQL BIT expressions preserve actual server bytes in both result protocols',async t=>{
 const db=await connectDatabase(target);
 try{
  if(!['8.4.13','9.7.4'].includes(db.info.version)){
   t.skip('BIT expression encodings verified on pinned MySQL 8.4.13 and 9.7.4');
   return;
  }
  await db.queryText('CREATE TEMPORARY TABLE nbx_fidelity_bit (one_bit BIT(1), nine_bits BIT(9))');
  await db.queryText('INSERT INTO nbx_fidelity_bit VALUES (1,511)');
  const sql='SELECT one_bit,nine_bits,IFNULL(one_bit,one_bit) AS expression FROM nbx_fidelity_bit';
  for(const result of [await db.queryText(sql),await db.query(sql)]){
   assert.deepEqual(result.columns.map(c=>[c.type,c.length]),[[16,1],[16,9],[16,1]]);
   assert.deepEqual(result.rowValues,[[Buffer.from([1]),Buffer.from([1,255]),Buffer.from('1')]]);
  }
 }finally{await db.close();}
});

live('native result rows preserve dense positions, nulls and named value identity',async()=>{
 const db=await connectDatabase(target);
 try{
  const sql="SELECT CAST('a' AS BINARY) AS item, NULL AS item, CAST('c' AS BINARY) AS `__proto__`";
  for(const method of ['query','queryText']){
   const {rows,rowValues,columnKeys}=await db[method](sql);
   const [row]=rows;
   const [positions]=rowValues;
   assert.deepEqual(columnKeys,['item','item#2','__proto__']);
   assert.deepEqual(Object.keys(row),columnKeys);
   assert.deepEqual(Object.keys(positions),['0','1','2']);
   assert.equal(Object.getPrototypeOf(row),null);
   assert.strictEqual(row.item,positions[0]);
   assert.equal(positions[1],null);
   assert.strictEqual(row.__proto__,positions[2]);
   assert.deepEqual(positions,[Buffer.from('a'),null,Buffer.from('c')]);
   positions[0][0]=0x62;
   assert.equal(row.item.toString(),'b');
   positions[0]=null;
   assert.equal(row.item.toString(),'b');
   row['item#2']=42;
   assert.equal(positions[1],null);
  }
 }finally{await db.close();}
});
