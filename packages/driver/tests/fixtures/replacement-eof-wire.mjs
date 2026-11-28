import assert from 'node:assert/strict';

// Test-only observation of the native logical packet before result decoding.
// For the single-row SELECT fixtures, the OK-as-EOF counts are both zero.
// Retain only numeric status/warnings; never log or retain SQL, rows or tracker data.
export async function assertWireRowStatus(session,work){
 const stream=session.stream;
 assert.equal(typeof stream?.read,'function');
 const original=stream.read;
 let last;
 stream.read=async function(...args){
  const packet=await original.apply(this,args);
  last=packet[0]===0xfe&&packet.length>=7&&packet[1]===0&&packet[2]===0
   ?{status:packet.readUInt16LE(3),warnings:packet.readUInt16LE(5)}:undefined;
  return packet;
 };
 try{
  const result=await work();
  assert.ok(last,'expected an actual replacement EOF logical packet as final response');
  assert.equal(result.status,last.status,'row status must match wire flags exactly');
  assert.equal(result.warnings,last.warnings,'row warnings must match wire count exactly');
  return result;
 }finally{stream.read=original;}
}
