import {test} from 'node:test';
import assert from 'node:assert/strict';
import {isReplacementEof,parseReplacementEof,parseTrackedOk,ok,eofStatus} from '../dist/vendors/mysql/protocol/results.js';
import {readColumnDefinitions,readMetadataWithStatus} from '../dist/vendors/mysql/metadata.js';
import {F,T,sized,u16,u32} from '../dist/vendors/mysql/protocol/primitives.js';
import {MAX_FRAME_PAYLOAD} from '../dist/vendors/mysql/protocol/framing.js';
import {MAX_PACKET_BYTES,MAX_COLUMNS} from '../dist/core/resources.js';
import {textValues} from '../dist/vendors/mysql/text-results.js';
import {assertWireRowStatus} from './fixtures/replacement-eof-wire.mjs';

const definition=name=>Buffer.concat([
 ...['def','schema','alias','physical',name,'original'].map(x=>sized(Buffer.from(x))),
 Buffer.from([12]),u16(63),u32(20),Buffer.from([T.LONGLONG]),u16(0),Buffer.from([0,0,0])
]);

test('replacement EOF has OK field order, distinct from command OK and legacy EOF',()=>{
 const packet=Buffer.from('fe000002000700','hex');
 const decoded=parseReplacementEof(packet,false);
 assert.equal(decoded.result.status,2);
 assert.equal(decoded.result.warnings,7);
 assert.equal(decoded.result.affectedRows,0);
 assert.equal(decoded.result.insertId,0);
 assert.deepEqual(decoded.info,Buffer.alloc(0));
 assert.deepEqual(decoded.records,[]);
 assert.throws(()=>ok(packet),e=>e.code==='PROTOCOL_ERROR');
 assert.throws(()=>parseTrackedOk(packet),e=>e.code==='PROTOCOL_ERROR');
 assert.throws(()=>eofStatus(packet));
 const legacy=Buffer.from('fe07000200','hex');
 assert.deepEqual(eofStatus(legacy),{warnings:7,status:2});
 for(const track of [false,true]){
  assert.throws(()=>parseReplacementEof(legacy,track),e=>e.code==='PROTOCOL_ERROR');
  const command=Buffer.from(packet);command[0]=0;
  assert.throws(()=>parseReplacementEof(command,track),e=>e.code==='PROTOCOL_ERROR');
  for(let n=0;n<packet.length;n++)
   assert.throws(()=>parseReplacementEof(packet.subarray(0,n),track),e=>e.code==='PROTOCOL_ERROR');
 }
 assert.deepEqual(parseReplacementEof(Buffer.concat([packet,Buffer.from('info')]),false).info,Buffer.from('info'));
});

test('replacement EOF carries tracked state, exact acknowledgement counts and warnings',()=>{
 // Literal 0xfe OK with state-changed, warning 7, empty info and a
 // single 0x02 generic state-change record (type, length, ASCII 1).
 const packet=Buffer.from('fe0000024007000003020131','hex');
 const parsed=parseReplacementEof(packet,true);
 assert.equal(parsed.result.status,0x4002);
 assert.equal(parsed.result.warnings,7);
 assert.deepEqual(parsed.records,[{kind:'state-change',changed:true}]);
 for(let n=0;n<packet.length;n++)
  assert.throws(()=>parseReplacementEof(packet.subarray(0,n),true),e=>e.code==='PROTOCOL_ERROR');
 for(const malformed of [Buffer.concat([packet,Buffer.from([0])]),
  Buffer.from('fe00000240070000fb','hex'),Buffer.from('fe000002400700000402020131','hex')])
  assert.throws(()=>parseReplacementEof(malformed,true),e=>e.code==='PROTOCOL_ERROR');
 const exact=Buffer.concat([Buffer.from([0xfe,0xfe]),Buffer.alloc(8,255),Buffer.from([0,2,0,0,0])]);
 assert.equal(parseReplacementEof(exact,true).result.affectedRows,2n**64n-1n);
});

test('replacement EOF respects result continuation policy and cursor flags',()=>{
 for(const track of [false,true]){
  for(const status of [0x0008,0x1000]){
   const packet=Buffer.concat([Buffer.from([0xfe,0,0]),u16(status),u16(0)]);
   assert.throws(()=>parseReplacementEof(packet,track),e=>e.code==='UNSUPPORTED_FEATURE');
   assert.equal(parseReplacementEof(packet,track,true).result.status,status);
  }
  for(const status of [0x42,0x82]){
   const packet=Buffer.concat([Buffer.from([0xfe,0,0]),u16(status),u16(0)]);
   assert.equal(parseReplacementEof(packet,track).result.status,status);
  }
 }
});

test('0xfe text row larger than one Classic frame cannot be mistaken for replacement EOF',()=>{
 const size=MAX_FRAME_PAYLOAD+1;
 const row=Buffer.alloc(size+9,0x61);
 row[0]=0xfe;row.writeBigUInt64LE(BigInt(size),1);
 assert.equal(isReplacementEof(row),false);
 assert.throws(()=>parseReplacementEof(row,true),e=>e.code==='PROTOCOL_ERROR');
 const [value]=textValues(row,[{name:'value',type:T.BLOB,charset:63,unsigned:false,decimals:0,length:size,flags:0}]);
 assert.ok(Buffer.isBuffer(value));
 assert.equal(value.length,size);
 assert.equal(value[0],0x61);
 assert.equal(value.at(-1),0x61);
 assert.equal(isReplacementEof(row.subarray(0,MAX_FRAME_PAYLOAD)),true);
 assert.equal(isReplacementEof(row.subarray(0,MAX_FRAME_PAYLOAD+1)),false);
 assert.equal(isReplacementEof(Buffer.from([0xfe])),true,'short malformed candidates still require validation');
 assert.throws(()=>parseReplacementEof(Buffer.from([0xfe]),true),e=>e.code==='PROTOCOL_ERROR');
 assert.equal(isReplacementEof(Buffer.from([0,0,0,2,0,0,0])),false);
});

test('definition-only metadata consumes exactly the count, including zero and adjacent prepare groups',async()=>{
 const packets=[definition('param1'),definition('param2'),definition('result'),Buffer.from([0,0,42])];
 let reads=0;
 const get=async()=>{reads++;return packets.shift();};
 assert.deepEqual(await readColumnDefinitions(get,0),[]);
 assert.equal(reads,0);
 assert.deepEqual((await readColumnDefinitions(get,2)).map(c=>c.name),['param1','param2']);
 assert.deepEqual((await readColumnDefinitions(get,1)).map(c=>c.name),['result']);
 assert.equal(reads,3);
 assert.deepEqual(packets,[Buffer.from([0,0,42])]);
 const legacy=[definition('value'),Buffer.from('fe00000200','hex'),Buffer.from([0,0,42])];
 const old=await readMetadataWithStatus(async()=>legacy.shift(),1);
 assert.equal(old.status,2);
 assert.deepEqual(legacy,[Buffer.from([0,0,42])]);
});

test('definition-only metadata retains count, byte and malformed-field bounds',async()=>{
 for(const count of [-1,MAX_COLUMNS+1,1.5,NaN])
  await assert.rejects(readColumnDefinitions(async()=>assert.fail('invalid count read'),count),e=>e.code==='RESOURCE_LIMIT');
 await assert.rejects(readColumnDefinitions(async()=>Buffer.from([0xfb]),1),e=>e.code==='PROTOCOL_ERROR');
 const big=definition('x'.repeat(Math.ceil(MAX_PACKET_BYTES/2)));
 assert.ok(big.length<MAX_PACKET_BYTES);
 let reads=0;
 await assert.rejects(readColumnDefinitions(async()=>{reads++;return big;},2),e=>e.code==='RESOURCE_LIMIT');
 assert.equal(reads,2);
});

const live=process.env.NUBLOX_LIVE_MYSQL==='1'?test:test.skip;
live('default public profile handles replacement EOF prepare groups, text/binary results, cursor batches and CALL OUT',async()=>{
 const {connectDatabase}=await import('../dist/index.js');
 const db=await connectDatabase({
  engine:'mysql',host:'127.0.0.1',port:Number(process.env.MYSQL_PORT||3306),
  user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
  database:'nublox_test',security:'isolated-local',timeoutMs:15000
 });
 try{
  assert.ok(db.negotiatedFlags&F.DEPRECATE_EOF);
  assert.ok(db.negotiatedFlags&F.SESSION_TRACK);
  await db.queryText('CREATE TEMPORARY TABLE nublox_replacement_eof (id INT PRIMARY KEY)');
  const stmt=await db.prepare('SELECT ? AS value');
  try{assert.deepEqual((await stmt.execute([42])).rowValues,[[42n]]);}
  finally{await stmt.close();}
  for(let i=1;i<=5;i++)await db.query('INSERT INTO nublox_replacement_eof VALUES (?)',[i]);
  const sql='SELECT id FROM nublox_replacement_eof ORDER BY id';
  for(const result of [await db.query(sql),await db.queryText(sql)])
   assert.deepEqual(result.rowValues,[[1],[2],[3],[4],[5]]);
  for(const n of [0,1,2,5]){
   const rows=await db.withCursor('SELECT id FROM nublox_replacement_eof WHERE id<=? ORDER BY id',[n],async cursor=>{
    const rows=[];for await(const {values} of cursor)rows.push(values[0]);return rows;
   },{fetchSize:2});
   assert.deepEqual(rows,Array.from({length:n},(_,i)=>i+1));
  }
  const calls=await db.queryResults('CALL nublox_multi_result(?)',[41]);
  assert.equal(calls.length,3);
  assert.equal(calls[0].rows[0].initial_value,41n);
  assert.equal(calls[1].rows[0].second_value,42n);
  const out=await db.queryResults('CALL nublox_out_result(?,?)',[5,null]);
  assert.ok(out.some(r=>r.outParameters));
  assert.deepEqual(out.at(-1).columns,[]);
  await db.healthCheckForPool(2000);
  await db.resetForPool();
  assert.deepEqual((await db.query('SELECT 1 AS intact')).rowValues,[[1n]]);
  assert.equal(db.closed,false);
 }finally{await db.close();}
});

live('default text and binary row terminators preserve actual wire status and tracked SET notifications',async()=>{
 const {connectDatabase}=await import('../dist/index.js');
 const db=await connectDatabase({
  engine:'mysql',host:'127.0.0.1',port:Number(process.env.MYSQL_PORT||3306),
  user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
  database:'nublox_test',security:'isolated-local',timeoutMs:15000
 });
 try{
  assert.ok(db.negotiatedFlags&F.DEPRECATE_EOF);
  await db.queryText('SET SESSION session_track_state_change=ON');
  assert.ok((await db.queryText('SET @nublox_explicit_text = 1')).status&0x4000);
  assert.ok((await db.query('SET @nublox_explicit_binary = 2')).status&0x4000);
  for(const [query,name,value] of [
   [db.queryText.bind(db),'nublox_track_text',41],
   [db.query.bind(db),'nublox_track_binary',42]
  ]){
   const result=await assertWireRowStatus(db,()=>query('SELECT @'+name+' := '+value+' AS value'));
   assert.equal(result.rows.length,1);
   assert.equal(String(result.rows[0].value),String(value));
   assert.equal(String((await db.queryText('SELECT @'+name+' AS value')).rows[0].value),String(value));
  }
  assert.equal((await db.query('SELECT 7 AS intact')).rows[0].intact,7n);
  assert.equal(db.closed,false);
 }finally{await db.close();}
});
