import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {connectDatabase,MysqlDate,MysqlDateTime,MysqlTime} from '../dist/index.js';
import {execute,valuePacket} from '../dist/vendors/mysql/protocol/commands.js';

test('DATE and DATETIME bindings encode native calendar fields and exact fractions',()=>{
  const date=new MysqlDate('2024-02-29');
  const dateTime=new MysqlDateTime('2024-02-29 12:34:56.123456');
  assert.equal(date.text,'2024-02-29');
  assert.equal(dateTime.text,'2024-02-29 12:34:56.123456');
  assert.ok(Object.isFrozen(date)&&Object.isFrozen(dateTime));
  assert.deepEqual(valuePacket(date),{type:10,flag:0,body:Buffer.from([4,0xe8,7,2,29])});
  assert.deepEqual(valuePacket(new MysqlDate('0000-00-00')).body,Buffer.from([0]));
  assert.deepEqual(valuePacket(new MysqlDate('2024-00-05')).body,Buffer.from([4,0xe8,7,0,5]));
  assert.deepEqual(valuePacket(new MysqlDateTime('0000-00-00 00:00:00')).body,Buffer.from([0]));
  assert.deepEqual(valuePacket(new MysqlDateTime('2024-02-29 00:00:00.000000')).body,Buffer.from([4,0xe8,7,2,29]));
  assert.deepEqual(valuePacket(new MysqlDateTime('2024-02-29 00:01:00')).body,Buffer.from([7,0xe8,7,2,29,0,1,0]));
  const body=Buffer.from([11,0xe8,7,2,29,12,34,56,0x40,0xe2,1,0]);
  assert.deepEqual(valuePacket(dateTime),{type:12,flag:0,body});
  assert.deepEqual(execute(41,[date,dateTime,new MysqlTime('00:00:00')]).subarray(12),
    Buffer.concat([Buffer.from([10,0,12,0,11,0,4,0xe8,7,2,29]),body,Buffer.from([0])]));
  for(const input of ['24-01-01','2024-13-01','2024-01-32','2024-02-29\n','2024-02-29 00:00:00',42])
    assert.throws(()=>new MysqlDate(input),error=>error.code==='INVALID_INPUT');
  for(const input of ['2024-02-29','2024-02-29T00:00:00','2024-02-29 24:00:00','2024-02-29 00:00:60',
    '2024-13-01 00:00:00','2024-02-29 00:00:00.0000001','2024-02-29 00:00:00Z',new Date(0)])
    assert.throws(()=>new MysqlDateTime(input),error=>error.code==='INVALID_INPUT');
  const forged=Object.create(MysqlDateTime.prototype,{text:{get(){assert.fail('Untrusted getter invoked');}}});
  assert.throws(()=>execute(41,[forged]),/Unsupported bound parameter/);
});

const tls=process.env.NUBLOX_LIVE_MYSQL_TLS==='1';
const live=tls||process.env.NUBLOX_LIVE_MYSQL==='1'?test:test.skip;
live('native DATE and DATETIME binds preserve calendar fields and microseconds on MySQL',async()=>{
  const connection={
    engine:'mysql',host:'127.0.0.1',user:process.env.MYSQL_USER||'root',
    password:process.env.MYSQL_PASSWORD||'test-password',database:'nublox_test',statementCacheSize:2,
    ...(tls?{
      port:Number(process.env.MYSQL_TLS_PORT||3307),security:'verified-tls',serverName:'localhost',
      ca:readFileSync(process.env.NUBLOX_TLS_CA_FILE,'utf8')
    }:{port:Number(process.env.MYSQL_PORT||3306),security:'isolated-local'})
  };
  const db=await connectDatabase(connection);
  try{
    await db.queryText("SET SESSION sql_mode = ''");
    await db.queryText("SET SESSION time_zone = '+05:30'");
    await db.queryText('CREATE TEMPORARY TABLE nbx_calendar_binding (id INT PRIMARY KEY, day_value DATE, occurred DATETIME(6))');
    const samples=[
      ['0000-00-00','0000-00-00 00:00:00.000000'],
      ['1000-01-01','1000-01-01 00:00:00.000000'],
      ['2024-02-29','2024-02-29 00:01:00.000000'],
      ['2024-02-29','2024-02-29 12:34:56.123456'],
      ['9999-12-31','9999-12-31 23:59:59.000000']
    ];
    const insert='INSERT INTO nbx_calendar_binding VALUES (?,?,?)';
    for(const [index,[date,dateTime]] of samples.entries())
      await db.query(insert,[index,new MysqlDate(date),new MysqlDateTime(dateTime)]);
    const select='SELECT day_value, occurred FROM nbx_calendar_binding ORDER BY id';
    assert.deepEqual((await db.query(select)).rowValues,samples);
    assert.deepEqual((await db.queryText(select)).rowValues,samples);
    const statement=await db.prepare('SELECT CAST(? AS DATE), CAST(? AS DATETIME(6)), CAST(? AS TIME(6))');
    try{
      const [date,dateTime]=samples[3];
      const result=await statement.execute([new MysqlDate(date),new MysqlDateTime(dateTime),new MysqlTime('01:00:00')]);
      assert.deepEqual(result.rowValues,[[date,dateTime,'01:00:00.000000']]);
    }finally{await statement.close();}
    const rows=await db.withCursor(
      'SELECT day_value, occurred FROM nbx_calendar_binding WHERE day_value >= CAST(? AS DATE) ORDER BY id',
      [new MysqlDate(samples[1][0])],async cursor=>{
        const result=[];
        for await(const {values} of cursor)result.push(values);
        return result;
      },{fetchSize:2});
    assert.deepEqual(rows,samples.slice(1));
  }finally{await db.close();}
});
