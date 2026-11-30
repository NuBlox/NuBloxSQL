import assert from 'node:assert/strict';
import {test} from 'node:test';
import {connectDatabase,MysqlDecimal} from '../dist/index.js';
import {execute,valuePacket} from '../dist/vendors/mysql/protocol/commands.js';

const live=process.env.NUBLOX_LIVE_MYSQL==='1'?test:test.skip;
const target={engine:'mysql',host:'127.0.0.1',port:Number(process.env.MYSQL_PORT||3306),
  user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
  database:'nublox_test',security:'isolated-local',timeoutMs:15000};

test('typed DECIMAL bind preserves fixed-point ASCII as native type 246',()=>{
  const decimal=new MysqlDecimal('-123.4500');
  assert.equal(decimal.text,'-123.4500');
  assert.ok(Object.isFrozen(decimal));
  assert.deepEqual(valuePacket(decimal),{type:246,flag:0,body:Buffer.from('\x09-123.4500','ascii')});
  assert.deepEqual(execute(41,[decimal]),Buffer.from([
    0x17,41,0,0,0,0,1,0,0,0,0,1,246,0,9,45,49,50,51,46,52,53,48,48
  ]));
  for(const value of ['', '+1', '1e7', ' 1', '1\n', '00.1', '-', '1.', '1'.repeat(66),
    '0.'+'1'.repeat(31), 12.5, null]){
    assert.throws(()=>new MysqlDecimal(value),e=>e.code==='INVALID_INPUT');
  }
  const fake=Object.create(MysqlDecimal.prototype,{text:{value:'1.5'}});
  assert.throws(()=>execute(41,[fake]),/Unsupported bound parameter/);
  assert.equal(new MysqlDecimal('-'+'9'.repeat(35)+'.'+'9'.repeat(30)).text.length,67);
});

live('native DECIMAL binds round-trip at full precision through binary and text reads',async()=>{
  const db=await connectDatabase({...target,statementCacheSize:2});
  try{
    await db.queryText('CREATE TEMPORARY TABLE nbx_typed_decimal (id INT PRIMARY KEY, amount DECIMAL(65,30))');
    const high='-'+'9'.repeat(35)+'.'+'1'.repeat(29)+'2';
    const scaled='1.230000000000000000000000000000';
    const insert='INSERT INTO nbx_typed_decimal VALUES (?, ?)';
    await db.query(insert,[1,new MysqlDecimal(high)]);
    await db.query(insert,[2,new MysqlDecimal(scaled)]);
    const read='SELECT amount FROM nbx_typed_decimal ORDER BY id';
    assert.deepEqual((await db.query(read)).rowValues,[[high],[scaled]]);
    assert.deepEqual((await db.queryText(read)).rowValues,[[high],[scaled]]);
    const expression=await db.query('SELECT CAST(? AS DECIMAL(65,30)) AS amount',[new MysqlDecimal(high)]);
    assert.equal(expression.rows[0].amount,high);
    const stmt=await db.prepare('SELECT CAST(? AS DECIMAL(65,30)) AS amount');
    try{assert.equal((await stmt.execute([new MysqlDecimal(scaled)])).rows[0].amount,scaled);}
    finally{await stmt.close();}
  }finally{await db.close();}
});
