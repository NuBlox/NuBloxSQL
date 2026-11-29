import assert from 'node:assert/strict';
import {test} from 'node:test';
import {connectDatabase,createDatabasePool} from '../dist/index.js';

const live=process.env.NUBLOX_LIVE_MYSQL==='1'?test:test.skip;
const target={engine:'mysql',host:'127.0.0.1',port:Number(process.env.MYSQL_PORT||3306),
  user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
  database:'nublox_test',security:'isolated-local',timeoutMs:15000,queueTimeoutMs:100};

test('invalid queue deadlines are rejected before dialing',async()=>{
  for(const queueTimeoutMs of [0,99,120001,Infinity,100.5,'500',null])
    await assert.rejects(connectDatabase({...target,queueTimeoutMs}),error=>error.code==='INVALID_INPUT');
});

live('expired pooled writes never reach MySQL and do not revoke the active lease',async()=>{
  const pool=createDatabasePool(target,{maxConnections:1});
  try{
    await pool.withConnection(async db=>{
      await db.queryText('CREATE TEMPORARY TABLE nbx_queue_deadline (id INT PRIMARY KEY) ENGINE=InnoDB');
      const entered=Promise.withResolvers();
      const held=Promise.withResolvers();
      const write='INSERT INTO nbx_queue_deadline VALUES (?)';
      const transaction=db.transaction(async tx=>{
        await tx.query(write,[1]);
        entered.resolve();
        await held.promise;
      });
      try{
        await Promise.race([entered.promise,transaction]);
        await assert.rejects(db.query(write,[2]),error=>error.code==='TIMEOUT');
        assert.equal(db.closed,false);
      }finally{
        held.resolve();
        await transaction;
      }
      assert.deepEqual((await db.query('SELECT id FROM nbx_queue_deadline')).rowValues,[[1]]);
    });
    assert.equal(pool.stats.size,1);
    assert.equal(pool.stats.discarded,0);
  }finally{await pool.close();}
});

live('a prepared close that expires before transmission can be retried',async()=>{
  const db=await connectDatabase(target);
  try{
    const statement=await db.prepare('SELECT ? AS marker');
    const entered=Promise.withResolvers();
    const held=Promise.withResolvers();
    const active=db.transaction(async()=>{
      entered.resolve();
      await held.promise;
    });
    try{
      await Promise.race([entered.promise,active]);
      await assert.rejects(statement.close(),e=>e.code==='TIMEOUT');
      assert.equal(statement.closed,false);
    }finally{
      held.resolve();
      await active;
    }
    assert.equal((await statement.execute([7])).rowValues[0][0],7n);
    await statement.close();
    await statement.close();
    assert.equal(statement.closed,true);
    assert.equal(db.closed,false);
  }finally{await db.close();}
});
