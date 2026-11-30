import assert from 'node:assert/strict';
import {test} from 'node:test';
import {connectDatabase,insertMysqlRows} from '../dist/index.js';

const live=process.env.NUBLOX_LIVE_MYSQL==='1'?test:test.skip;
const target={engine:'mysql',host:'127.0.0.1',port:Number(process.env.MYSQL_PORT||3306),
  user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
  database:'nublox_test',security:'isolated-local',timeoutMs:15000};

test('bulk rows quote identifiers, bind every cell and reject bad shape before I/O',async()=>{
  const calls=[];
  const connection={info:{engine:'mysql'},query:async(...args)=>{calls.push(args);return {affectedRows:2};}};
  const destination={schema:'app',table:'odd`table',columns:['key','value']};
  const options={timeoutMs:250};
  assert.deepEqual(await insertMysqlRows(connection,destination,[[1,'x'],[2,null]],options),{affectedRows:2});
  assert.deepEqual(calls,[['INSERT INTO `app`.`odd``table` (`key`, `value`) VALUES (?, ?), (?, ?)',
    [1,'x',2,null],options]]);
  await assert.rejects(insertMysqlRows(connection,destination,[[1,'x'],[2]]),e=>e.code==='INVALID_INPUT');
  await assert.rejects(insertMysqlRows(connection,destination,[]),e=>e.code==='INVALID_INPUT');
  await assert.rejects(insertMysqlRows(connection,destination,Array.from({length:33},()=>[1,'x'])),
    e=>e.code==='RESOURCE_LIMIT');
  await assert.rejects(insertMysqlRows(connection,{...destination,columns:['x\0']},[[1]]),
    e=>e.code==='INVALID_INPUT');
  assert.equal(calls.length,1);
});

live('native bulk INSERT inserts one batch and observes InnoDB statement and transaction rollback',async()=>{
  const db=await connectDatabase(target);
  const destination={schema:'nublox_test',table:'nbx_bulk_insert',columns:['id','label']};
  let created=false;
  try{
    await db.queryText('CREATE TABLE nbx_bulk_insert (id INT PRIMARY KEY, label VARCHAR(100)) ENGINE=InnoDB');
    created=true;
    const text="untrusted'); --";
    const inserted=await insertMysqlRows(db,destination,[[1,text],[2,null]]);
    assert.equal(inserted.affectedRows,2);
    await assert.rejects(insertMysqlRows(db,destination,[[3,'new'],[1,'duplicate']]),
      e=>e.code==='DATABASE_ERROR'&&e.vendorCode===1062);
    const rollback=new Error('rollback test');
    await assert.rejects(db.transaction(async tx=>{
      assert.equal((await insertMysqlRows(tx,destination,[[3,'in transaction'],[4,'pending']])).affectedRows,2);
      throw rollback;
    }),error=>error===rollback);
    assert.deepEqual((await db.query('SELECT id, label FROM nbx_bulk_insert ORDER BY id')).rowValues,
      [[1,text],[2,null]]);
  }finally{
    try{if(created)await db.queryText('DROP TABLE nbx_bulk_insert');}
    finally{await db.close();}
  }
});
