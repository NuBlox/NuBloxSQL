import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {connectDatabase} from '../dist/index.js';
import {T,size} from '../dist/vendors/mysql/protocol/primitives.js';
import {textValues} from '../dist/vendors/mysql/text-results.js';
import {binaryValues} from '../dist/vendors/mysql/types.js';

const bytes=Buffer.from('0000a03f000020c0','hex');
const column={name:'embedding',type:T.VECTOR,charset:63,length:8,flags:0,decimals:0,unsigned:false};
const packet=buffer=>Buffer.concat([size(buffer.length),buffer]);
const binary=buffer=>Buffer.concat([Buffer.from([0,0]),packet(buffer)]);

test('native MySQL VECTOR preserves packed bytes in both row formats',()=>{
 assert.equal(T.VECTOR,242);
 for(const vector of [bytes,Buffer.alloc(16383*4)]){
  assert.deepEqual(textValues(packet(vector),[column]),[vector]);
  assert.deepEqual(binaryValues(binary(vector),[column]),[vector]);
 }
 assert.deepEqual(textValues(Buffer.from([0xfb]),[column]),[null]);
 assert.deepEqual(binaryValues(Buffer.from([0,4]),[column]),[null]);
 const truncated=packet(bytes).subarray(0,-1);
 assert.throws(()=>textValues(truncated,[column]),error=>error.code==='PROTOCOL_ERROR');
 assert.throws(()=>binaryValues(Buffer.concat([Buffer.from([0,0]),truncated]),[column]),/Malformed/);

 for(const invalid of [Buffer.alloc(0),Buffer.alloc(3),Buffer.alloc(16384*4)]){
  assert.throws(()=>textValues(packet(invalid),[column]),error=>error.code==='PROTOCOL_ERROR');
  assert.throws(()=>binaryValues(binary(invalid),[column]),/VECTOR byte length/);
 }
});

const tls=process.env.NUBLOX_LIVE_MYSQL_TLS==='1';
const live=(tls||process.env.NUBLOX_LIVE_MYSQL==='1')&&
 ['9.7.4','26.10.0'].includes(process.env.NUBLOX_TEST_MYSQL_VERSION)?test:test.skip;
live('MySQL VECTOR round-trips Buffer bindings, text results, prepared results and NULL',async()=>{
 const db=await connectDatabase({
  engine:'mysql',host:'127.0.0.1',
  port:Number(tls?process.env.MYSQL_TLS_PORT||3307:process.env.MYSQL_PORT||3306),
  user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
  database:'nublox_test', security:tls?'verified-tls':'isolated-local',
  ...(tls?{serverName:'localhost',ca:readFileSync(process.env.NUBLOX_TLS_CA_FILE,'utf8')}:{})
 });
 try{
  await db.queryText('CREATE TEMPORARY TABLE nbx_vector_fidelity (id INT PRIMARY KEY, embedding VECTOR(2))');
  await db.queryText("INSERT INTO nbx_vector_fidelity VALUES (1,STRING_TO_VECTOR('[1.25,-2.5]'))");
  await db.query('INSERT INTO nbx_vector_fidelity VALUES (2,?),(3,?)',[bytes,null]);
  const sql='SELECT embedding FROM nbx_vector_fidelity ORDER BY id';
  for(const result of [await db.queryText(sql),await db.query(sql,[])]){
   assert.equal(result.columns[0].type,242);
   assert.deepEqual(result.rowValues,[[bytes],[bytes],[null]]);
  }
 }finally{await db.close();}
});
