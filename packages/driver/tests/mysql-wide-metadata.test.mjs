import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {connectDatabase,readMysqlSessionCounters,streamMysqlText} from '../dist/index.js';

const tls=process.env.NUBLOX_LIVE_MYSQL_TLS==='1';
const live=tls||process.env.NUBLOX_LIVE_MYSQL==='1'?test:test.skip;
function target(){
 const local={engine:'mysql',host:'127.0.0.1',port:Number(process.env.MYSQL_PORT||3306),
  user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
  database:'nublox_test',security:'isolated-local'};
 return tls?{...local,port:Number(process.env.MYSQL_TLS_PORT||3307),security:'verified-tls',
  serverName:'localhost',ca:readFileSync(process.env.NUBLOX_TLS_CA_FILE,'utf8')}:local;
}

live('wide result character sets preserve native column identity and binary values',async()=>{
 const db=await connectDatabase(target());
 try{
  await db.queryText('CREATE TEMPORARY TABLE nbx_wide_metadata (`原始é` VARCHAR(10) CHARACTER SET utf8mb4)');
  await db.queryText("INSERT INTO nbx_wide_metadata VALUES ('é漢')");
  const sql="SELECT `原始é` AS `名é`, _binary X'00FF' AS `位元` FROM nbx_wide_metadata AS `別名`";
  for(const charset of ['ucs2','utf16','utf16le','utf32']){
   await db.queryText(`SET SESSION character_set_results='${charset}'`);
   for(const result of [await db.queryText(sql),await db.query(sql)]){
    assert.deepEqual(result.columnKeys,['名é','位元']);
    assert.deepEqual(result.rowValues,[['é漢',Buffer.from([0,255])]]);
    const origin=result.columns[0];
    assert.equal(origin.originalName,'原始é');
    assert.equal(origin.table,'別名');
    assert.equal(origin.originalTable,'nbx_wide_metadata');
    assert.equal(origin.schema,'nublox_test');
    assert.equal(result.columns[1].charset,63);
   }
   const rows=[];
   await streamMysqlText(db,sql,event=>{
    if(event.kind==='row')rows.push(event.row);
   });
   assert.deepEqual(rows.map(row=>[row['名é'],row['位元']]),[['é漢',Buffer.from([0,255])]]);
   assert.ok((await readMysqlSessionCounters(db)).bytesReceived>0n);
  }
  assert.equal(db.closed,false);
 }finally{await db.close();}
});
