import {test} from 'node:test';
import assert from 'node:assert/strict';
import {ok,acknowledgedOk,parseTrackedOk} from '../dist/vendors/mysql/protocol/results.js';
import {F,sized,u16} from '../dist/vendors/mysql/protocol/primitives.js';

const str=value=>sized(Buffer.isBuffer(value)?value:Buffer.from(value));
const block=(type,...fields)=>Buffer.concat([Buffer.from([type]),sized(Buffer.concat(fields))]);
const header=status=>Buffer.concat([Buffer.from([0,0,0]),u16(status),u16(0)]);
const tracked=(...blocks)=>Buffer.concat([header(0x4002),str(''),sized(Buffer.concat(blocks))]);

test('negotiated OK keeps ordered system-variable changes, schema and state notification',()=>{
 const packet=tracked(block(0,str('character_set_results'),str('latin1')),
  block(0,str('autocommit'),str('OFF')),block(1,str('café')),
  block(2,Buffer.from('1')),block(0,str('character_set_results'),str('utf8mb4')));
 const result=parseTrackedOk(packet);
 assert.equal(result.result.status,0x4002);
 assert.equal(result.result.affectedRows,0);
 assert.equal(result.info.length,0);
 assert.deepEqual(result.records,[
  {kind:'system-variable',name:Buffer.from('character_set_results'),value:Buffer.from('latin1')},
  {kind:'system-variable',name:Buffer.from('autocommit'),value:Buffer.from('OFF')},
  {kind:'schema',name:Buffer.from('café')},{kind:'state-change',changed:true},
  {kind:'system-variable',name:Buffer.from('character_set_results'),value:Buffer.from('utf8mb4')}
 ]);
 // Non-negotiated command path retains its legacy opaque info handling.
 assert.deepEqual(ok(packet),result.result);
});
test('tracked OK preserves exact unsigned acknowledgements and raw extension bytes',()=>{
 const packet=Buffer.concat([Buffer.from([0,254]),Buffer.alloc(8,255),Buffer.from([0]),
  u16(0x4002),u16(7),str(Buffer.from([0xff])),
  sized(Buffer.concat([block(0,str('custom'),str(Buffer.from([0xff,0x00]))),block(3,Buffer.from([0,255])),block(255,Buffer.from([1,2]))]))]);
 const parsed=parseTrackedOk(packet);
 assert.equal(parsed.result.affectedRows,2n**64n-1n);
 assert.equal(parsed.result.warnings,7);
 assert.deepEqual(parsed.info,Buffer.from([255]));
 assert.deepEqual(parsed.records,[
  {kind:'system-variable',name:Buffer.from('custom'),value:Buffer.from([255,0])},
  {kind:'opaque',type:3,data:Buffer.from([0,255])},
  {kind:'opaque',type:255,data:Buffer.from([1,2])}
 ]);
});
test('negotiation controls info layout; ordinary acknowledgements stay unchanged',()=>{
 const plain=header(2);
 assert.deepEqual(parseTrackedOk(plain),{result:acknowledgedOk(plain),info:Buffer.alloc(0),records:[]});
 assert.deepEqual(parseTrackedOk(Buffer.concat([plain,str('info')])).info,Buffer.from('info'));
 assert.deepEqual(acknowledgedOk(Buffer.concat([plain,Buffer.from('legacy info')])),acknowledgedOk(plain));
 assert.throws(()=>parseTrackedOk(Buffer.concat([plain,str('info'),Buffer.from([0])])),e=>e.code==='PROTOCOL_ERROR');
 assert.throws(()=>parseTrackedOk(header(8)),e=>e.code==='UNSUPPORTED_FEATURE');
 assert.equal(parseTrackedOk(header(8),true).result.status,8);
 const eof=Buffer.from(plain);eof[0]=0xfe;
 assert.throws(()=>parseTrackedOk(eof),e=>e.code==='PROTOCOL_ERROR');
});
test('all truncated changed-state packets and malformed nested lengths fail closed',()=>{
 const valid=tracked(block(0,str('autocommit'),str('OFF')),block(1,str('test')));
 for(let end=0;end<valid.length;end++)
  assert.throws(()=>parseTrackedOk(valid.subarray(0,end)),e=>e.code==='PROTOCOL_ERROR','truncation '+end);
 for(const packet of [
  Buffer.concat([header(0x4002),Buffer.from([251])]),
  Buffer.concat([header(0x4002),str(''),Buffer.from([251])]),
  tracked(Buffer.from([0,251])),
  tracked(block(0,Buffer.from([251]),str('value'))),
  tracked(block(0,str('name'),Buffer.from([251]))),
  tracked(block(0,str(''),str('value'))),
  tracked(block(0,str('name'))),
  tracked(block(0,str('name'),str('value'),str('extra'))),
  tracked(block(1,str('name'),str('extra'))),
  tracked(block(2,Buffer.alloc(0))),
  tracked(block(2,Buffer.from([0x01]))),
  tracked(block(2,Buffer.from('2'))),
  tracked(block(2,str('1'))),
  tracked(block(2,Buffer.from('10'))),
  Buffer.concat([valid,Buffer.from([0])])
 ])assert.throws(()=>parseTrackedOk(packet),e=>e.code==='PROTOCOL_ERROR');
});
test('empty schema and value remain distinct from NULL and record cardinality is bounded',()=>{
 const parsed=parseTrackedOk(tracked(block(1,str('')),block(0,str('name'),str(''))));
 assert.deepEqual(parsed.records,[{kind:'schema',name:Buffer.alloc(0)},
  {kind:'system-variable',name:Buffer.from('name'),value:Buffer.alloc(0)}]);
 const entry=block(2,Buffer.from('1'));
 assert.equal(parseTrackedOk(tracked(...Array(1024).fill(entry))).records.length,1024);
 assert.throws(()=>parseTrackedOk(tracked(...Array(1025).fill(entry))),e=>e.code==='RESOURCE_LIMIT');
});

const live=process.env.NUBLOX_LIVE_MYSQL==='1'?test:test.skip;
live('negotiated session tracking handles real command acknowledgements, legacy EOF and reset',async()=>{
 const {connectMysql}=await import('../dist/vendors/mysql/adapter.js');
 const db=await connectMysql({
  engine:'mysql',host:'127.0.0.1',port:Number(process.env.MYSQL_PORT||3306),
  user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
  database:'nublox_test',security:'isolated-local',timeoutMs:15000
 },undefined,false);
 try{
  assert.equal(db.negotiatedFlags&F.SESSION_TRACK,F.SESSION_TRACK);
  assert.equal(db.negotiatedFlags&F.DEPRECATE_EOF,0);
  assert.ok(db.info.capabilities.includes('mysql.protocol.session-track'));
  assert.ok(!db.info.capabilities.includes('mysql.protocol.replacement-eof'));
  await db.queryText("SET SESSION session_track_system_variables='time_zone'");
  await db.queryText("SET SESSION session_track_state_change=ON");
  const prepared=await db.query("SET SESSION time_zone = '+01:00'");
  assert.ok(prepared.status&0x4000,'prepared SET must carry changed-state status');
  const text=await db.queryText("SET SESSION time_zone = '+00:00'");
  assert.ok(text.status&0x4000,'text SET must carry changed-state status');
  await db.queryText('USE nublox_test');
  const rows=await db.query('SELECT 42 AS value');
  assert.equal(rows.rows[0].value,42n);
  await db.transaction(async tx=>{assert.equal((await tx.query('SELECT 1 AS value')).rows[0].value,1n);});
  await db.healthCheckForPool(2000);
  await db.resetForPool();
  assert.equal((await db.queryText('SELECT 7 AS value')).rows[0].value,7n);
  assert.equal(db.closed,false);
 }finally{await db.close();}
});

// Independent literal wire fixtures: OK header, empty info, three bytes
// of tracker data (type 02, payload length 01, ASCII boolean).
test('generic session tracker has a single flag byte, not a nested string',()=>{
 for(const [hex,changed] of [
  ['000000024000000003020131',true],
  ['000000024000000003020130',false]
 ]){
  const packet=Buffer.from(hex,'hex');
  assert.deepEqual(parseTrackedOk(packet).records,[{kind:'state-change',changed}]);
  for(let n=0;n<packet.length;n++)
   assert.throws(()=>parseTrackedOk(packet.subarray(0,n)),e=>e.code==='PROTOCOL_ERROR');
 }
 assert.throws(()=>parseTrackedOk(Buffer.from('00000002400000000402020131','hex')),
  e=>e.code==='PROTOCOL_ERROR');
});

test('transaction tracker decodes all eight positions and preserves opaque characteristics text',()=>{
 const packet=tracked(block(5,str('TrRwWsSL')),block(4,str('SET TRANSACTION READ ONLY;')));
 assert.deepEqual(parseTrackedOk(packet).records,[
  {kind:'transaction-state',state:{mode:'explicit',readNontransactional:true,readTransactional:true,
   wroteNontransactional:true,wroteTransactional:true,unsafeStatement:true,sentResultSet:true,lockedTables:true}},
  {kind:'transaction-characteristics',text:Buffer.from('SET TRANSACTION READ ONLY;')}
 ]);
 assert.equal(parseTrackedOk(tracked(block(5,str('I_______')))).records[0].state.mode,'implicit');
 assert.deepEqual(parseTrackedOk(tracked(block(4,str('')))).records,
  [{kind:'transaction-characteristics',text:Buffer.alloc(0)}]);
 for(const invalid of [
  block(5,str('T______')),block(5,str('T________')),block(5,str('TR______')),
  block(5,str(Buffer.from([0xd4,95,95,95,95,95,95,95]))),
  block(5,str('________'),Buffer.from([0])),block(4,Buffer.from([251])),
  block(4,str(''),str('unexpected'))
 ])assert.throws(()=>parseTrackedOk(tracked(invalid)),e=>e.code==='PROTOCOL_ERROR');
});

live('MySQL transaction trackers span one-shot settings, result termination and rollback',async()=>{
 const {connectDatabase}=await import('../dist/index.js');
 const {parseReplacementEof}=await import('../dist/vendors/mysql/protocol/results.js');
 const db=await connectDatabase({
  engine:'mysql',host:'127.0.0.1',port:Number(process.env.MYSQL_PORT||3306),
  user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
  database:'nublox_test',security:'isolated-local'
 });
 const seen=[];
 const read=db.stream.read.bind(db.stream);
 db.stream.read=async()=>{
  const packet=await read();
  if(packet[0]===0&&packet.length>=7&&(packet[4]&0x40))
   seen.push(...parseTrackedOk(packet,true).records);
  else if(packet[0]===0xfe&&packet.length>=7&&(packet[4]&0x40))
   seen.push(...parseReplacementEof(packet,true,true).records);
  return packet;
 };
 try{
  await db.queryText("SET SESSION session_track_transaction_info='CHARACTERISTICS'");
  await db.queryText('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE');
  await db.queryText('START TRANSACTION READ ONLY');
  await db.queryText('SELECT 1');
  await db.queryText('ROLLBACK');
  assert.ok(seen.some(r=>r.kind==='transaction-characteristics'&&r.text.toString().includes('SERIALIZABLE')));
  assert.ok(seen.some(r=>r.kind==='transaction-state'&&r.state.mode==='explicit'&&r.state.sentResultSet));
  assert.equal(seen.filter(r=>r.kind==='transaction-state').at(-1).state.mode,'none');
  assert.equal(seen.filter(r=>r.kind==='transaction-characteristics').at(-1).text.length,0);
 }finally{await db.close();}
});
