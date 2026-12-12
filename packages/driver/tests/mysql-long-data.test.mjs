import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {connectDatabase,createDatabasePool,MysqlLongData} from '../dist/index.js';
import {T} from '../dist/vendors/mysql/protocol/primitives.js';
import {execute,longDataPacket,validateExecuteParameters} from '../dist/vendors/mysql/protocol/commands.js';

function splitValue(bytes,encoding){
 return new MysqlLongData(bytes.length,async function*(){
  yield bytes.subarray(0,1);
  yield bytes.subarray(1);
 },encoding);
}

const tls=process.env.NUBLOX_LIVE_MYSQL_TLS==='1';
const live=tls||process.env.NUBLOX_LIVE_MYSQL==='1'?test:test.skip;
const target={
 engine:'mysql',host:'127.0.0.1',
 user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
 database:'nublox_test',
 ...(tls?{
  port:Number(process.env.MYSQL_TLS_PORT||3307),security:'verified-tls',serverName:'localhost',
  ca:readFileSync(process.env.NUBLOX_TLS_CA_FILE,'utf8')
 }:{port:Number(process.env.MYSQL_PORT||3306),security:'isolated-local'})
};

test('native long-data packet is bounded and omits its inline execution body',()=>{
 const value=splitValue(Buffer.from([4,5,6]));
 assert.throws(()=>new MysqlLongData(0,()=>null),error=>error.code==='INVALID_INPUT');
 assert.throws(()=>new MysqlLongData(32*1024*1024+1,()=>null),error=>error.code==='INVALID_INPUT');
 assert.throws(()=>new MysqlLongData(1,()=>null,'latin1'),{code:'INVALID_INPUT'});
 assert.throws(()=>validateExecuteParameters([value]),/Unsupported bound parameter/);
 assert.throws(()=>longDataPacket(1,0,Buffer.alloc(65537)),/packet size/);
 assert.deepEqual(longDataPacket(0x01020304,2,Buffer.from([0,255])),Buffer.from([24,4,3,2,1,2,0,0,255]));
 assert.deepEqual(execute(1,[value,true],false,true),
  Buffer.from([23,1,0,0,0,0,1,0,0,0,0,1,T.BLOB,0,T.TINY,0,1]));
 const text=splitValue(Buffer.from('雪'),'utf8');
 assert.deepEqual(execute(1,[text,value],false,true),
  Buffer.from([23,1,0,0,0,0,1,0,0,0,0,1,T.VAR_STRING,0,T.BLOB,0]));
});

live('MySQL streams UTF-8 text across source and native packet boundaries',async()=>{
 const db=await connectDatabase({...target,statementCacheSize:2});
 const text='a'.repeat(65535)+'💬雪';
 const bytes=Buffer.from(text,'utf8');
 const payload=new MysqlLongData(bytes.length,async function*(){
  yield bytes.subarray(0,65537);
  yield bytes.subarray(65537);
 },'utf8');
 const binary=Buffer.from([255,0]);
 try{
  assert.ok(db.info.capabilities.includes('mysql.prepared-long-text'));
  await db.queryText('CREATE TEMPORARY TABLE nbx_long_text (id INT PRIMARY KEY, body MEDIUMTEXT CHARACTER SET utf8mb4, raw BLOB)');
  const stmt=await db.prepare('INSERT INTO nbx_long_text VALUES (?,?,?)');
  try{await stmt.execute([1,payload,splitValue(binary)]);}
  finally{await stmt.close();}
  const insert='INSERT INTO nbx_long_text VALUES (?,?,?)';
  await db.query(insert,[2,splitValue(Buffer.from('雪'),'utf8'),null]);
  await db.query(insert,[3,'inline',null]);
  assert.deepEqual((await db.query('SELECT body,raw FROM nbx_long_text ORDER BY id')).rowValues,
   [[text,binary],['雪',null],['inline',null]]);
  assert.deepEqual((await db.query('SELECT JSON_TYPE(?)',[
   splitValue(Buffer.from('{"caption":"雪"}'),'utf8')
  ])).rowValues,[['OBJECT']]);
 }finally{await db.close();}
});

live('MySQL rejects incomplete UTF-8 uploads before executing the statement',async()=>{
 const db=await connectDatabase(target);
 const witness=await connectDatabase(target);
 let fixture=false;
 try{
  await witness.queryText('CREATE TABLE nbx_long_text_invalid (payload TEXT)');
  fixture=true;
  const insert='INSERT INTO nbx_long_text_invalid VALUES (?)';
  const invalid=new MysqlLongData(1,async function*(){yield Buffer.from([0xff]);},'utf8');
  await assert.rejects(db.query(insert,[invalid]),{
   code:'INVALID_INPUT',message:'Invalid UTF-8 in MySQL long-data source'
  });
  assert.equal(db.closed,false);
  const incomplete=new MysqlLongData(2,async function*(){yield Buffer.from([0xe9,0x9b]);},'utf8');
  await assert.rejects(db.query(insert,[incomplete]),{
   code:'INVALID_INPUT',message:'Invalid UTF-8 in MySQL long-data source'
  });
  assert.equal(db.closed,true);
  assert.deepEqual((await witness.query('SELECT COUNT(*) FROM nbx_long_text_invalid')).rowValues,[[0n]]);
 }finally{
  try{if(fixture)await witness.queryText('DROP TABLE nbx_long_text_invalid');}
  finally{await Promise.all([db.close(),witness.close()]);}
 }
});

live('native prepared writes preserve binding positions while a source suspends',async()=>{
 const db=await connectDatabase({...target,statementCacheSize:2});
 const caption=Buffer.from('雪💬');
 const original=Buffer.from([255,0]);
 const replacement=Buffer.from([1,2]);
 function bindings(id){
  const text=new MysqlLongData(caption.length,async function*(){
   yield caption.subarray(0,1);
   values[2]=splitValue(replacement);
   yield caption.subarray(1);
  },'utf8');
  const values=[id,text,splitValue(original)];
  return values;
 }
 try{
  await db.queryText('CREATE TEMPORARY TABLE nbx_stream_bindings (id INT PRIMARY KEY, body TEXT CHARACTER SET utf8mb4, raw BLOB)');
  const insert='INSERT INTO nbx_stream_bindings VALUES (?,?,?)';
  const stmt=await db.prepare(insert);
  try{
   await stmt.execute(bindings(1));
   await stmt.execute([2,'reused',replacement]);
  }finally{await stmt.close();}
  await db.query(insert,bindings(3));
  await db.query(insert,bindings(4));
  await db.transaction(tx=>tx.query(insert,bindings(5)));
  assert.deepEqual((await db.query('SELECT body,raw FROM nbx_stream_bindings ORDER BY id')).rowValues,
   [['雪💬',original],['reused',replacement],['雪💬',original],['雪💬',original],['雪💬',original]]);
 }finally{await db.close();}
});

live('native cursors and row streams accept mixed streamed parameters on a pooled lease',async()=>{
 const pool=createDatabasePool(target,{maxConnections:1});
 try{
  const firstId=await pool.withConnection(async db=>{
   assert.ok(db.info.capabilities.includes('mysql.prepared-long-data-cursor'));
   const id=(await db.query('SELECT CONNECTION_ID()')).rowValues[0][0];
   const binary=Buffer.from([255,0]);
   const bytes=Buffer.from('雪💬');
   const text=new MysqlLongData(bytes.length,async function*(){
    yield bytes.subarray(0,1);
    bindings[1]=null;
    yield bytes.subarray(1);
   },'utf8');
   const bindings=[text,splitValue(binary)];
   const sql='SELECT CAST(? AS CHAR), CAST(? AS BINARY), n FROM (SELECT 1 n UNION ALL SELECT 2) AS sample ORDER BY n';
   await db.withCursor(sql,bindings,async cursor=>{
    const first=await cursor.next();
    assert.equal(first.done,false);
    assert.deepEqual(first.value.values,['雪💬',binary,1n]);
   },{fetchSize:1});
   const values=await db.withRowStream(sql,[splitValue(bytes,'utf8'),splitValue(binary)],async rows=>{
    const collected=[];
    for await(const row of rows)collected.push(row.values);
    return collected;
   },{fetchSize:1,highWaterMark:1});
   assert.deepEqual(values,[['雪💬',binary,1n],['雪💬',binary,2n]]);
   return id;
  });
  await pool.withConnection(async db=>{
   assert.equal((await db.query('SELECT CONNECTION_ID()')).rowValues[0][0],firstId);
  });
 }finally{await pool.close();}
});

live('streamed cursor source failures prevent entry to both result callbacks',async()=>{
 const db=await connectDatabase(target);
 const work=()=>assert.fail('source failure entered the result callback');
 try{
  const invalid=new MysqlLongData(1,async function*(){yield Uint8Array.of(255);},'utf8');
  await assert.rejects(db.withCursor('SELECT CAST(? AS CHAR)',[invalid],work),{code:'INVALID_INPUT'});
  assert.equal(db.closed,false);
  assert.deepEqual((await db.query('SELECT 1')).rowValues,[[1n]]);
  const incomplete=new MysqlLongData(2,async function*(){yield Uint8Array.of(0xe9,0x9b);},'utf8');
  await assert.rejects(db.withRowStream('SELECT CAST(? AS CHAR)',[incomplete],work),{code:'INVALID_INPUT'});
  assert.equal(db.closed,true);
 }finally{await db.close();}
});

live('a streamed cursor keeps the server error when the native execution is rejected',async()=>{
 const db=await connectDatabase(target);
 const invalidJson=new MysqlLongData(1,async function*(){yield Uint8Array.of(123);},'utf8');
 try{
  await assert.rejects(db.withCursor('SELECT CAST(? AS JSON)',[invalidJson],
   ()=>assert.fail('rejected execution entered the cursor callback')),{code:'DATABASE_ERROR'});
  assert.equal(db.closed,true);
 }finally{await db.close();}
});

live('MySQL sends native long parameters in bounded chunks and preserves prepared statement reuse',async()=>{
 const db=await connectDatabase({...target,statementCacheSize:2});
 const a=Buffer.alloc(65538,0xa1),b=Buffer.alloc(8192,0x8e);
 try{
  await db.queryText('CREATE TEMPORARY TABLE nbx_long_data (id INT PRIMARY KEY, a MEDIUMBLOB, b MEDIUMBLOB)');
  const stmt=await db.prepare('INSERT INTO nbx_long_data (id,a,b) VALUES (?,?,?)');
  try{
   await stmt.execute([1,splitValue(a),splitValue(b)]);
   await stmt.execute([2,Buffer.alloc(0),null]);
  }finally{await stmt.close();}
  const cached='SELECT CAST(? AS BINARY) AS value';
  assert.deepEqual((await db.query(cached,[splitValue(b)])).rowValues,[[b]]);
  assert.deepEqual((await db.query(cached,[Buffer.from([0xff])])).rowValues,[[Buffer.from([0xff])]]);
  assert.deepEqual((await db.query('SELECT a,b FROM nbx_long_data ORDER BY id')).rowValues,
   [[a,b],[Buffer.alloc(0),null]]);
 }finally{await db.close();}
});

live('MySQL aborts a stalled long-data source, revokes the session and never executes its partial INSERT',{timeout:10_000},async()=>{
 const db=await connectDatabase(target);
 const witness=await connectDatabase(target);
 let fixture=false;
 try{
  await witness.queryText('CREATE TABLE nbx_long_abort (payload BLOB)');
  fixture=true;
  let sourceStarted;
  const waiting=new Promise(resolve=>{sourceStarted=resolve;});
  let sourceAborted;
  const cleaned=new Promise(resolve=>{sourceAborted=resolve;});
  const controller=new AbortController();
  const source=new MysqlLongData(2,async function*(signal){
   yield Buffer.from([7]);
   await new Promise(resolve=>{
    signal.addEventListener('abort',()=>{sourceAborted();resolve();},{once:true});
    sourceStarted();
   });
   yield Buffer.from([8]);
  });
  const operation=db.query('INSERT INTO nbx_long_abort VALUES (?)',[source],{signal:controller.signal});
  await waiting;
  controller.abort();
  await assert.rejects(operation,error=>error.code==='CANCELLED');
  await cleaned;
  assert.equal(db.closed,true);
  assert.deepEqual((await witness.query('SELECT COUNT(*) FROM nbx_long_abort')).rowValues,[[0n]]);
 }finally{
  try{if(fixture)await witness.queryText('DROP TABLE nbx_long_abort');}
  finally{await Promise.all([db.close(),witness.close()]);}
 }
});

live('an incomplete MySQL long-data source fails safely before execution',async()=>{
 const db=await connectDatabase(target);
 try{
  const source=new MysqlLongData(10,async function*(){yield Buffer.from([1,2]);});
  await assert.rejects(db.query('SELECT CAST(? AS BINARY)',[source]),error=>
   error.code==='INVALID_INPUT'&&error.message==='MySQL long-data source ended before its declared byte length');
  assert.equal(db.closed,true);
 }finally{await db.close();}
});

live('starting a broken MySQL long-data source preserves a clean connection and redacts the cause',async()=>{
 const db=await connectDatabase(target);
 try{
  const input=new MysqlLongData(1,()=>{throw Error('UNTRUSTED_SOURCE_DETAIL');});
  await assert.rejects(db.query('SELECT CAST(? AS BINARY)',[input]),error=>
   error.code==='INVALID_INPUT'&&!error.message.includes('UNTRUSTED_SOURCE_DETAIL'));
  assert.equal(db.closed,false);
  assert.deepEqual((await db.query('SELECT 1')).rowValues,[[1n]]);
 }finally{await db.close();}
});

live('pooled MySQL long-data binds work inside the transaction guard',async()=>{
 const pool=createDatabasePool(target,{maxConnections:1,acquireTimeoutMs:1000});
 try{
  const payload=Buffer.from([0,255,210]);
  for(let attempt=0;attempt<2;attempt++){
   const result=await pool.withConnection(lease=>lease.transaction(tx=>
    tx.query('SELECT CAST(? AS BINARY) AS value',[splitValue(payload)])));
   assert.deepEqual(result.rowValues,[[payload]]);
  }
  assert.equal(pool.stats.pending,0);
  assert.equal(pool.stats.size,1);
 }finally{await pool.close();}
 assert.equal(pool.stats.size,0);
});

live('MySQL upload time is charged to the operation deadline',{timeout:10_000},async()=>{
 const db=await connectDatabase(target);
 try{
  const stmt=await db.prepare('SELECT CAST(? AS BINARY)');
  try{
   let aborted;
   const cleaned=new Promise(resolve=>{aborted=resolve;});
   const source=new MysqlLongData(2,async function*(signal){
    signal.addEventListener('abort',aborted,{once:true});
    yield Buffer.from([1]);
    await cleaned;
    yield Buffer.from([2]);
   });
   await assert.rejects(stmt.execute([source],{timeoutMs:150}),error=>error.code==='TIMEOUT');
   await cleaned;
   assert.equal(db.closed,true);
  }finally{await stmt.close();}
 }finally{await db.close();}
});
