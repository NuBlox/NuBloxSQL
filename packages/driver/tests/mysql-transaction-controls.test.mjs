import assert from 'node:assert/strict';
import {test} from 'node:test';
import {connectDatabase,createDatabasePool,mysqlSavepoint} from '../dist/index.js';

const live=process.env.NUBLOX_LIVE_MYSQL==='1'?test:test.skip;
const target={engine:'mysql',host:'127.0.0.1',port:Number(process.env.MYSQL_PORT||3306),
  user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
  database:'nublox_test',security:'isolated-local',timeoutMs:15000};

test('savepoint commands quote names and reject invalid names and actions before SQL',async()=>{
  const calls=[];
  const tx={queryText:async sql=>{calls.push(sql);}};
  await mysqlSavepoint(tx,'set');
  await mysqlSavepoint(tx,'set','rollback');
  await mysqlSavepoint(tx,'set','release');
  assert.deepEqual(calls,['SAVEPOINT `set`','ROLLBACK TO SAVEPOINT `set`','RELEASE SAVEPOINT `set`']);
  for(const name of ['', '0a', 'a`b', 'name\n', 'a'.repeat(65), null])
    await assert.rejects(mysqlSavepoint(tx,name),e=>e.code==='INVALID_INPUT');
  await assert.rejects(mysqlSavepoint(tx,'set','commit'),e=>e.code==='INVALID_INPUT');
  assert.equal(calls.length,3);
});

live('one-transaction isolation override leaves the next transaction on its session default',async()=>{
  const db=await connectDatabase(target);
  const writer=await connectDatabase(target);
  let created=false;
  try{
    await db.queryText('CREATE TABLE nbx_managed_isolation (id INT PRIMARY KEY, n INT) ENGINE=InnoDB');
    created=true;
    await db.queryText('INSERT INTO nbx_managed_isolation VALUES (1, 10)');
    await db.queryText('SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    const read=async tx=>(await tx.query('SELECT n FROM nbx_managed_isolation WHERE id=1')).rowValues[0][0];
    await db.transaction(async tx=>{
      assert.equal(await read(tx),10);
      await writer.queryText('UPDATE nbx_managed_isolation SET n=20 WHERE id=1');
      assert.equal(await read(tx),20);
    },{isolationLevel:'read-committed'});
    await db.transaction(async tx=>{
      assert.equal(await read(tx),20);
      await writer.queryText('UPDATE nbx_managed_isolation SET n=30 WHERE id=1');
      assert.equal(await read(tx),20);
    });
    await assert.rejects(db.transaction(async()=>assert.fail('callback entered'),{isolationLevel:'constructor'}),
      e=>e.code==='INVALID_INPUT');
    assert.equal(db.closed,false);

    await db.queryText('START TRANSACTION');
    await db.queryText('UPDATE nbx_managed_isolation SET n=40 WHERE id=1');
    await assert.rejects(db.transaction(async()=>assert.fail('callback entered'),{isolationLevel:'read-committed'}),
      e=>e.code==='DATABASE_ERROR'&&e.vendorCode===1568);
    assert.equal(db.closed,false);
    assert.equal(await read(db),40);
    assert.equal(await read(writer),30);
    await db.queryText('ROLLBACK AND NO CHAIN NO RELEASE');
    assert.equal(await read(db),30);
  }finally{
    try{if(created)await db.queryText('DROP TABLE nbx_managed_isolation');}
    finally{await Promise.all([db.close(),writer.close()]);}
  }
});

live('pooled access mode and savepoint commands preserve transaction ownership and durable rows',async()=>{
  const pool=createDatabasePool(target,{maxConnections:1});
  try{
    await pool.withConnection(async db=>{
      await db.queryText('CREATE TABLE nbx_managed_savepoints (id INT PRIMARY KEY) ENGINE=InnoDB');
      try{
        await db.transaction(async tx=>{
          await assert.rejects(tx.queryText('INSERT INTO nbx_managed_savepoints VALUES (9)'),
            e=>e.code==='DATABASE_ERROR'&&e.vendorCode===1792);
        },{accessMode:'read-only'});
        let expired;
        await db.transaction(async tx=>{
          expired=tx;
          await tx.queryText('INSERT INTO nbx_managed_savepoints VALUES (1)');
          await mysqlSavepoint(tx,'before_work');
          await mysqlSavepoint(tx,'later');
          await tx.queryText('INSERT INTO nbx_managed_savepoints VALUES (2)');
          await mysqlSavepoint(tx,'before_work','rollback');
          await assert.rejects(mysqlSavepoint(tx,'later','release'),e=>e.code==='DATABASE_ERROR'&&e.vendorCode===1305);
          await mysqlSavepoint(tx,'before_work','release');
          await tx.queryText('INSERT INTO nbx_managed_savepoints VALUES (3)');
        },{accessMode:'read-write',isolationLevel:'serializable'});
        await assert.rejects(mysqlSavepoint(expired,'expired'),e=>e.code==='CONNECTION_CLOSED');
        assert.deepEqual((await db.query('SELECT id FROM nbx_managed_savepoints ORDER BY id')).rowValues,[[1],[3]]);
      }finally{await db.queryText('DROP TABLE nbx_managed_savepoints');}
    });
  }finally{await pool.close();}
});
