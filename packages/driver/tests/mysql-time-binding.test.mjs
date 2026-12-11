import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {connectDatabase,executeMysqlBatch,insertMysqlRows,MysqlTime} from '../dist/index.js';
import {execute,valuePacket} from '../dist/vendors/mysql/protocol/commands.js';

test('typed MySQL TIME binds encode canonical zero, days, sign and microseconds',()=>{
  const duration=new MysqlTime('-26:03:04.123456');
  const body=Buffer.from([12,1,1,0,0,0,2,3,4,0x40,0xe2,1,0]);
  assert.equal(duration.text,'-26:03:04.123456');
  assert.ok(Object.isFrozen(duration));
  assert.deepEqual(valuePacket(duration),{type:11,flag:0,body});
  const packet=execute(41,[duration]);
  assert.deepEqual(packet.subarray(12),Buffer.concat([Buffer.from([11,0]),body]));
  assert.deepEqual(valuePacket(new MysqlTime('24:00:00')).body,Buffer.from([8,0,1,0,0,0,0,0,0]));
  assert.deepEqual(valuePacket(new MysqlTime('-00:00:00.000000')).body,Buffer.from([0]));
  assert.deepEqual(valuePacket(new MysqlTime('-00:00:00.000001')).body,
    Buffer.from([12,1,0,0,0,0,0,0,0,1,0,0,0]));
  valuePacket(duration).body.fill(0);
  assert.deepEqual(valuePacket(duration).body,body);
  for(const input of ['', '+24:00:00', '2:03:04', '26:3:04', '24:60:00','24:00:60',
    '839:00:00', '838:59:59.000001','-838:59:59.999999','00:00:00.1234567',
    '00:00:00.', '00:00:00\n', ' 00:00:00', null, 42]){
    assert.throws(()=>new MysqlTime(input),error=>error.code==='INVALID_INPUT');
  }
  const forged=Object.create(MysqlTime.prototype,{text:{get(){assert.fail('Untrusted getter invoked');}}});
  assert.throws(()=>execute(41,[forged]),/Unsupported bound parameter/);
});

const tls=process.env.NUBLOX_LIVE_MYSQL_TLS==='1';
const live=tls||process.env.NUBLOX_LIVE_MYSQL==='1'?test:test.skip;
live('native TIME binds preserve signed duration and microseconds on MySQL',async()=>{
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
    const input=['-838:59:59.000000','-26:03:04.123456','-00:00:00.000001','00:00:00','24:00:00',
      '837:59:59.999999','838:59:59.000000'];
    const expected=input.map(text=>[text.includes('.')?text:text+'.000000']);
    const values=input.map((text,index)=>[index,new MysqlTime(text)]);
    await db.queryText('CREATE TEMPORARY TABLE nbx_time_binding (id INT PRIMARY KEY, duration TIME(6)) ENGINE=InnoDB');
    await insertMysqlRows(db,{table:'nbx_time_binding',columns:['id','duration']},values.slice(0,3));
    const insert='INSERT INTO nbx_time_binding (id,duration) VALUES (?,?)';
    await db.query(insert,values[3]);
    await db.query(insert,values[4]);
    const batch=await executeMysqlBatch(db,insert,values.slice(5),{mode:'atomic'});
    assert.equal(batch.outcome,'committed');
    const select='SELECT duration FROM nbx_time_binding ORDER BY id';
    assert.deepEqual((await db.query(select)).rowValues,expected);
    assert.deepEqual((await db.queryText(select)).rowValues,expected);
    const statement=await db.prepare('SELECT CAST(? AS TIME(6)) AS duration');
    const rejectsFractionalFinalHour=/^(?:9\.7\.4|26\.10\.0)(?:-|$)/.test(db.info.version);
    const rangeError=error=>error?.code==='DATABASE_ERROR'&&error.vendorCode===1690&&error.sqlState==='22003';
    try{
      for(const [index,value] of values)
        assert.deepEqual((await statement.execute([value])).rowValues,[expected[index]]);
      for(const edge of ['838:00:00.000001','-838:59:58.999999']){
        const native=()=>statement.execute([new MysqlTime(edge)]);
        if(rejectsFractionalFinalHour){
          // The pinned 9.7.4 libmysqlclient reproduces this server error.
          await assert.rejects(native,rangeError);
          const stringCast=await db.query('SELECT CAST(CAST(? AS CHAR) AS TIME(6)) AS duration',[edge]);
          assert.deepEqual(stringCast.rowValues,[[edge]]);
        }else{
          assert.deepEqual((await native()).rowValues,[[edge]]);
        }
      }
    }finally{await statement.close();}
    if(rejectsFractionalFinalHour){
      const rejected=await executeMysqlBatch(db,insert,[
        [100,new MysqlTime('01:00:00')],[101,new MysqlTime('838:59:58.999999')]
      ],{mode:'atomic'});
      assert.equal(rejected.outcome,'rolled-back');
      assert.deepEqual(rejected.items.map(item=>item.status),['acknowledged','rejected']);
      assert.ok(rangeError(rejected.items[1].error));
      assert.deepEqual((await db.query('SELECT duration FROM nbx_time_binding WHERE id >= ?',[100])).rowValues,[]);
    }
    const rows=await db.withCursor(
      'SELECT duration FROM nbx_time_binding WHERE duration >= CAST(? AS TIME(6)) ORDER BY id',
      [values[4][1]],async cursor=>{
        const result=[];
        for await(const {values} of cursor)result.push(values);
        return result;
      },{fetchSize:2});
    assert.deepEqual(rows,expected.slice(4));
  }finally{await db.close();}
});
