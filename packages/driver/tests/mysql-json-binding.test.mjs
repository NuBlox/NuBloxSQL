import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {connectDatabase,MysqlJson} from '../dist/index.js';
import {execute,validateExecuteParameters,valuePacket} from '../dist/vendors/mysql/protocol/commands.js';

test('JSON binds preserve document text in the native type and UTF-8 byte budget',()=>{
  const text='"'+'💬'.repeat(62)+'a"';
  const document=new MysqlJson(text);
  assert.equal(document.text,text);
  assert.ok(Object.isFrozen(document));
  const body=Buffer.concat([Buffer.from([252,251,0]),Buffer.from(text,'utf8')]);
  assert.deepEqual(valuePacket(document),{type:245,flag:0,body});
  assert.deepEqual(execute(41,[document,null,'null']).subarray(10),
    Buffer.concat([Buffer.from([2,1,245,0,6,0,253,0]),body,Buffer.from('\x04null')]));
  for(const input of ['',{},null,'"\ud800"'])
    assert.throws(()=>new MysqlJson(input),{code:'INVALID_INPUT'});
  const forged=Object.create(MysqlJson.prototype,{text:{get(){assert.fail('Untrusted getter invoked');}}});
  assert.throws(()=>validateExecuteParameters([forged]),/Unsupported bound parameter/);
  const oversized=new MysqlJson('"'+ 'é'.repeat(16*1024*1024)+'"');
  assert.throws(()=>validateExecuteParameters([oversized]),/logical packet limit/);
});

const tls=process.env.NUBLOX_LIVE_MYSQL_TLS==='1';
const live=tls||process.env.NUBLOX_LIVE_MYSQL==='1'?test:test.skip;
live('native JSON binds round-trip document scalars and preserve SQL NULL separately',async()=>{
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
    await db.queryText('CREATE TEMPORARY TABLE nbx_json_binding (id INT PRIMARY KEY, body JSON)');
    const insert='INSERT INTO nbx_json_binding VALUES (?,?)';
    await db.query(insert,[1,new MysqlJson('{"id":18446744073709551615,"label":"雪💬","items":[true,false]}')]);
    await db.query(insert,[2,new MysqlJson('null')]);
    await db.query(insert,[3,null]);
    await db.query(insert,[4,'{"legacy":true}']);
    const read=`SELECT JSON_TYPE(body), JSON_UNQUOTE(JSON_EXTRACT(body,'$.id')),
      JSON_UNQUOTE(JSON_EXTRACT(body,'$.label')) FROM nbx_json_binding ORDER BY id`;
    const expected=[['OBJECT','18446744073709551615','雪💬'],['NULL',null,null],
      [null,null,null],['OBJECT',null,null]];
    assert.deepEqual((await db.query(read)).rowValues,expected);
    assert.deepEqual((await db.queryText(read)).rowValues,expected);
    const statement=await db.prepare('SELECT JSON_ARRAY(CAST(? AS JSON), ?)');
    try{
      assert.deepEqual((await statement.execute([new MysqlJson('[true,false]'),null])).rowValues,
        [['[[true, false], null]']]);
    }finally{await statement.close();}
    const types=await db.withCursor('SELECT JSON_TYPE(body) FROM nbx_json_binding WHERE body=CAST(? AS JSON)',
      [new MysqlJson('null')],async cursor=>{
        const seen=[];
        for await(const {values} of cursor)seen.push(values);
        return seen;
      });
    assert.deepEqual(types,[['NULL']]);
    await assert.rejects(db.query(insert,[5,new MysqlJson('{')]),{
      code:'DATABASE_ERROR',vendorCode:3140,sqlState:'22032'
    });
  }finally{await db.close();}
});
