import {test} from 'node:test';
import assert from 'node:assert/strict';
import {ok,acknowledgedOk,parseTrackedOk} from '../dist/vendors/mysql/protocol/results.js';
import {sized,u16} from '../dist/vendors/mysql/protocol/primitives.js';

const str=value=>sized(Buffer.isBuffer(value)?value:Buffer.from(value));
const block=(type,...fields)=>Buffer.concat([Buffer.from([type]),sized(Buffer.concat(fields))]);
const header=status=>Buffer.concat([Buffer.from([0,0,0]),u16(status),u16(0)]);
const tracked=(...blocks)=>Buffer.concat([header(0x4002),str(''),sized(Buffer.concat(blocks))]);

test('negotiated OK keeps ordered system-variable changes, schema and state notification',()=>{
 const packet=tracked(block(0,str('character_set_results'),str('latin1')),
  block(0,str('autocommit'),str('OFF')),block(1,str('café')),
  block(2,str('1')),block(0,str('character_set_results'),str('utf8mb4')));
 const result=parseTrackedOk(packet);
 assert.equal(result.result.status,0x4002);
 assert.equal(result.result.affectedRows,0);
 assert.equal(result.info.length,0);
 assert.deepEqual(result.records,[
  {kind:'system-variable',name:Buffer.from('character_set_results'),value:Buffer.from('latin1')},
  {kind:'system-variable',name:Buffer.from('autocommit'),value:Buffer.from('OFF')},
  {kind:'schema',name:Buffer.from('café')},{kind:'state-change'},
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
  tracked(block(2,str('0'))),
  tracked(block(2,str('1'),str('extra'))),
  Buffer.concat([valid,Buffer.from([0])])
 ])assert.throws(()=>parseTrackedOk(packet),e=>e.code==='PROTOCOL_ERROR');
});
test('empty schema and value remain distinct from NULL and record cardinality is bounded',()=>{
 const parsed=parseTrackedOk(tracked(block(1,str('')),block(0,str('name'),str(''))));
 assert.deepEqual(parsed.records,[{kind:'schema',name:Buffer.alloc(0)},
  {kind:'system-variable',name:Buffer.from('name'),value:Buffer.alloc(0)}]);
 const entry=block(2,str('1'));
 assert.equal(parseTrackedOk(tracked(...Array(1024).fill(entry))).records.length,1024);
 assert.throws(()=>parseTrackedOk(tracked(...Array(1025).fill(entry))),e=>e.code==='RESOURCE_LIMIT');
});
