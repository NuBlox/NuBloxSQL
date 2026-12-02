import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {connectDatabase,createDatabasePool} from '../dist/index.js';

const tls=process.env.NUBLOX_LIVE_MYSQL_TLS==='1';
const live=tls||process.env.NUBLOX_LIVE_MYSQL==='1'?test:test.skip;
const target={
  engine:'mysql',host:'127.0.0.1',
  port:Number(tls?process.env.MYSQL_TLS_PORT||3307:process.env.MYSQL_PORT||3306),
  user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
  database:'nublox_test',security:tls?'verified-tls':'isolated-local',
  ...(tls?{serverName:'localhost',ca:readFileSync(process.env.NUBLOX_TLS_CA_FILE,'utf8')}:{})
};
const sql='WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<99) '+
  'SELECT a.i*100+b.i AS item FROM n a CROSS JOIN n b ORDER BY item';

live('coalesced narrow rows reach the materialization limit in both result protocols',async()=>{
  const db=await connectDatabase(target);
  const expected=Array.from({length:10000},(_,i)=>[BigInt(i)]);
  try{
    for(const method of ['queryText','query'])
      assert.deepEqual((await db[method](sql)).rowValues,expected);
    assert.deepEqual((await db.query('SELECT 1')).rowValues,[[1n]]);
  }finally{await db.close();}
});

live('transport backpressure preserves the materialized row cap',async()=>{
  const db=await connectDatabase(target);
  try{
    const oversized=sql.replace('i<99','i<100');
    await assert.rejects(db.queryText(oversized),error=>error.code==='RESOURCE_LIMIT');
  }finally{await db.close();}
});


live('dense native reads continue on healthy pool sockets during cancelled exchanges',async()=>{
  const pool=createDatabasePool(target,{maxConnections:4,acquireTimeoutMs:15000});
  const slow=sql.replace(' ORDER BY item',
    ' WHERE IF(a.i=0 AND b.i=0,SLEEP(0.5)=0,TRUE) ORDER BY item');
  const expected=Array.from({length:10000},(_,i)=>[BigInt(i)]);
  let complete=0,cancelled=0;
  try{
    await Promise.all(Array.from({length:8},(_,worker)=>(async()=>{
      for(let round=0;round<2;round++){
        await pool.withConnection(async session=>{
          if((worker+round)%4===0){
            const controller=new AbortController();
            const timer=setTimeout(()=>controller.abort(),25);
            try{
              await assert.rejects(session.queryText(slow,{signal:controller.signal}),
                error=>error.code==='CANCELLED');
            }finally{clearTimeout(timer);}
            cancelled++;
          }else{
            const result=worker%2?await session.query(sql):await session.queryText(sql);
            assert.deepEqual(result.rowValues,expected);
            complete++;
          }
        });
      }
    })()));
    assert.equal(complete,12);
    assert.equal(cancelled,4);
    assert.equal(pool.stats.pending,0);
    assert.ok(pool.stats.size<=4);
  }finally{await pool.close();}
  for(const key of ['size','idle','active','connecting','pending'])
    assert.equal(pool.stats[key],0,key);
});
