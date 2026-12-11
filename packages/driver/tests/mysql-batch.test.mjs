import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {connectDatabase,createDatabasePool,DriverError,executeMysqlBatch,MysqlBatchError,MysqlLongData} from '../dist/index.js';

const empty={rows:[],columns:[],rowValues:[],affectedRows:1,insertId:0};
test('non-atomic batches reuse a handle and preserve acknowledged prefix on interruption',async()=>{
 let prepared=0,closed=0;
 const sent=[];
 const lost=new DriverError('CONNECTION_CLOSED','fixture disconnect');
 const bytes=new Uint8Array([7]);
 const session={info:{engine:'mysql'},prepare:async()=>{
  prepared++;
  bytes[0]=99;
  return {parameterCount:1,close:async()=>{closed++;},executeResults:async values=>{
   sent.push(values[0][0]);
   if(sent.length===2)throw lost;
   return [empty];
  }};
 }};
 await assert.rejects(executeMysqlBatch(session,'INSERT INTO t VALUES (?)',[[bytes],[new Uint8Array([8])],[new Uint8Array([9])]],
  {mode:'non-atomic'}),e=>{
  assert.ok(e instanceof MysqlBatchError);
  assert.equal(e.cause,lost);
  assert.equal(e.inFlightIndex,1);
  assert.deepEqual(e.items.map(x=>[x.index,x.status]),[[0,'acknowledged']]);
  return true;
 });
 assert.deepEqual(sent,[7,8]);
 assert.equal(prepared,1);
 assert.equal(closed,1);
 await assert.rejects(executeMysqlBatch(session,'DELETE FROM t WHERE id=?',[[1],[1,2]],{mode:'atomic'}),e=>e.code==='INVALID_INPUT');
 await assert.rejects(executeMysqlBatch(session,'TRUNCATE t',[[]],{mode:'atomic'}),e=>e.code==='INVALID_INPUT');
 await assert.rejects(executeMysqlBatch(session,'DELETE FROM t',[new Array(65).fill(1)],{mode:'atomic'}),e=>e.code==='RESOURCE_LIMIT');
 assert.equal(prepared,1);
});

test('batch cancels before scheduling later items and keeps previous receipts',async()=>{
 const controller=new AbortController();
 let calls=0;
 const session={info:{engine:'mysql'},prepare:async()=>({parameterCount:1,close:async()=>{},
  executeResults:async()=>{
   calls++;
   controller.abort();
   return [empty];
  }})};
 await assert.rejects(executeMysqlBatch(session,'SELECT ?',[[1],[2]],{mode:'non-atomic',signal:controller.signal}),
  e=>e instanceof MysqlBatchError&&e.code==='CANCELLED'&&e.items.length===1&&e.inFlightIndex===null);
 assert.equal(calls,1);
});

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

live('batch distinguishes confirmed rollback, stopped submissions and committed work',async()=>{
 const db=await connectDatabase(target);
 try{
  await db.queryText('CREATE TEMPORARY TABLE nbx_prepared_batch (id INT PRIMARY KEY) ENGINE=InnoDB');
  const sql='INSERT INTO nbx_prepared_batch VALUES (?)';
  const count=async()=>Number((await db.query('SELECT COUNT(*) FROM nbx_prepared_batch')).rowValues[0][0]);
  const rows=[[1],[1],[2]];
  const atomic=await executeMysqlBatch(db,sql,rows,{mode:'atomic'});
  assert.equal(atomic.outcome,'rolled-back');
  assert.equal(atomic.unattempted,1);
  assert.equal(atomic.items[1].error.vendorCode,1062);
  assert.equal(await count(),0);
  const nonAtomic=await executeMysqlBatch(db,sql,rows,{mode:'non-atomic'});
  assert.equal(nonAtomic.outcome,'stopped');
  assert.deepEqual(nonAtomic.items.map(x=>x.status),['acknowledged','rejected']);
  assert.equal(nonAtomic.unattempted,1);
  assert.equal(await count(),1);
  const success=await executeMysqlBatch(db,sql,[[2],[3]],{mode:'atomic'});
  assert.equal(success.outcome,'committed');
  assert.equal(await count(),3);
  const results=await executeMysqlBatch(db,'SELECT ? AS id',[[4],[5]],{mode:'non-atomic'});
  assert.deepEqual(results.items.map(x=>x.results[0].rowValues[0][0]),[4n,5n]);
  await assert.rejects(executeMysqlBatch(db,'SELECT SLEEP(?)',[[1]],{mode:'non-atomic',timeoutMs:125}),
   e=>e instanceof MysqlBatchError&&e.code==='TIMEOUT'&&e.inFlightIndex===0);
  assert.equal(db.closed,true);
 }finally{await db.close();}
});

test('uncertain commit preserves receipt evidence without asserting rollback or commit',async()=>{
 const uncertain=new DriverError('TRANSACTION_OUTCOME_UNKNOWN','fixture lost commit');
 const session={info:{engine:'mysql'},transaction:async work=>{
  await work({queryResults:async()=>[empty]});
  throw uncertain;
 }};
 await assert.rejects(executeMysqlBatch(session,'INSERT INTO t VALUES (?)',[[1],[2]],{mode:'atomic'}),
  error=>error instanceof MysqlBatchError&&error.cause===uncertain&&error.code==='TRANSACTION_OUTCOME_UNKNOWN'&&
    error.items.length===2&&error.inFlightIndex===null);
});


live('native pooled batches enforce the shared budget before finishing an oversized result',async()=>{
 const pool=createDatabasePool(target,{maxConnections:1});
 let originalId;
 try{
  await pool.withConnection(async db=>{
   originalId=(await db.query('SELECT CONNECTION_ID()')).rowValues[0][0];
   // Each execution fits the single-command limit. The cumulative estimate
   // overruns the 64 MiB batch budget during the third response.
   const sql="SELECT REPEAT('x', ?) FROM (SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4) AS sample";
   const bytes=3*1024*1024;
   await assert.rejects(executeMysqlBatch(db,sql,[[bytes],[bytes],[bytes],[bytes]],{mode:'non-atomic'}),error=>{
    assert.ok(error instanceof MysqlBatchError);
    assert.equal(error.code,'RESOURCE_LIMIT');
    assert.equal(error.inFlightIndex,2);
    assert.deepEqual(error.items.map(item=>item.index),[0,1]);
    assert.deepEqual(error.items.map(item=>item.results[0].rowValues.length),[4,4]);
    return true;
   });
   assert.equal(db.closed,true,'the unread response must retire the leased socket');
  });
  await pool.withConnection(async db=>{
   assert.notEqual((await db.query('SELECT CONNECTION_ID()')).rowValues[0][0],originalId);
  });
 }finally{await pool.close();}
});

test('streamed batch preflight charges declared bytes before opening the session operation',async()=>{
 const source=()=>assert.fail('source started before the full batch preflight');
 const session={info:{engine:'mysql'},prepare:source,transaction:source};
 const text=new MysqlLongData(8*1024*1024,source,'utf8');
 const binary=new MysqlLongData(8*1024*1024,source);
 for(const mode of ['atomic','non-atomic']){
  await assert.rejects(executeMysqlBatch(session,'INSERT INTO t VALUES (?)',[[text],[binary]],{mode}),
   {code:'RESOURCE_LIMIT',message:'MySQL batch exceeds the input byte limit'});
 }
});

test('a disconnected atomic batch cannot report a confirmed rollback',async()=>{
 const rejection=new DriverError('DATABASE_ERROR','fixture SQL error',{vendorCode:1062});
 const session={info:{engine:'mysql'},closed:false,transaction:async work=>{
  try{await work({queryResults:async()=>{throw rejection;}});}
  catch(error){session.closed=true;throw error;}
 }};
 await assert.rejects(executeMysqlBatch(session,'INSERT INTO t VALUES (?)',[[1]],{mode:'atomic'}),
  error=>error instanceof MysqlBatchError&&error.code==='TRANSACTION_OUTCOME_UNKNOWN'&&
    error.items[0].status==='rejected'&&error.items[0].error===rejection);
});

function streamed(bytes,encoding){
 return new MysqlLongData(bytes.length,async function*(){
  yield bytes.subarray(0,1);
  yield bytes.subarray(1);
 },encoding);
}

live('native batches stream mixed UTF-8 and BLOB values and preserve confirmed rollback',async()=>{
 const pool=createDatabasePool(target,{maxConnections:1});
 try{
  await pool.withConnection(async db=>{
   assert.ok(db.info.capabilities.includes('mysql.prepared-long-data-batch'));
   await db.queryText('CREATE TEMPORARY TABLE nbx_streamed_batch (id INT PRIMARY KEY, caption TEXT, payload BLOB) ENGINE=InnoDB');
   const sql='INSERT INTO nbx_streamed_batch VALUES (?,?,?)';
   const text=streamed(Buffer.from('雪💬'),'utf8');
   const bytes=Buffer.from([255,0]);
   const binary=streamed(bytes);
   const result=await executeMysqlBatch(db,sql,[[1,text,binary],[2,'inline',null]],{mode:'non-atomic'});
   assert.equal(result.outcome,'completed');
   assert.deepEqual(result.items.map(item=>item.status),['acknowledged','acknowledged']);
   const rollback=await executeMysqlBatch(db,sql,[[3,text,binary],[2,'duplicate',null]],{mode:'atomic'});
   assert.equal(rollback.outcome,'rolled-back');
   assert.deepEqual(rollback.items.map(item=>item.status),['acknowledged','rejected']);
   const committed=await executeMysqlBatch(db,sql,[[3,text,binary]],{mode:'atomic'});
   assert.equal(committed.outcome,'committed');
   assert.deepEqual((await db.query('SELECT caption,payload FROM nbx_streamed_batch ORDER BY id')).rowValues,
    [['雪💬',bytes],['inline',null],['雪💬',bytes]]);
  });
 }finally{await pool.close();}
});

live('a rejected streamed batch retains its receipt prefix without claiming rollback',async()=>{
 const db=await connectDatabase(target);
 const witness=await connectDatabase(target);
 let fixture=false;
 try{
  await witness.queryText('CREATE TABLE nbx_streamed_batch_failure (id INT PRIMARY KEY, caption TEXT) ENGINE=InnoDB');
  fixture=true;
  const sql='INSERT INTO nbx_streamed_batch_failure VALUES (?,?)';
  const text=streamed(Buffer.from('雪'),'utf8');
  const later=new MysqlLongData(1,()=>assert.fail('later source was started'),'utf8');
  await assert.rejects(executeMysqlBatch(db,sql,[[1,text],[1,text],[2,later]],{mode:'atomic'}),error=>{
   assert.ok(error instanceof MysqlBatchError);
   assert.equal(error.code,'DATABASE_ERROR');
   assert.equal(error.vendorCode,1062);
   assert.equal(error.inFlightIndex,1);
   assert.deepEqual(error.items.map(item=>[item.index,item.status]),[[0,'acknowledged']]);
   return true;
  });
  assert.equal(db.closed,true);
  assert.deepEqual((await witness.query('SELECT COUNT(*) FROM nbx_streamed_batch_failure')).rowValues,[[0n]]);
 }finally{
  try{if(fixture)await witness.queryText('DROP TABLE nbx_streamed_batch_failure');}
  finally{await Promise.all([db.close(),witness.close()]);}
 }
});
