import assert from 'node:assert/strict';
import {Session} from 'node:inspector';
import {performance} from 'node:perf_hooks';
import {F,T,sized,u16,u32} from '../../packages/driver/dist/vendors/mysql/protocol/primitives.js';
import {authSwitchRequest,cachingSha2AuthMore,greeting} from '../../packages/driver/dist/vendors/mysql/protocol/handshake.js';
import {binaryResultColumnCount,errorPacket,field,ok,parseReplacementEof,parseTrackedOk,prepareOk} from '../../packages/driver/dist/vendors/mysql/protocol/results.js';
import {binaryValues} from '../../packages/driver/dist/vendors/mysql/types.js';
import {textValues} from '../../packages/driver/dist/vendors/mysql/text-results.js';

const flags=F.PROTOCOL_41|F.PLUGIN_AUTH|F.SECURE_CONNECTION;
const version=Buffer.from('8.4.13\0');
const hello=Buffer.concat([
  Buffer.from([10]),version,u32(7),Buffer.alloc(8,1),Buffer.alloc(1),u16(flags&0xffff),
  Buffer.from([45,2,0]),u16(flags>>>16),Buffer.from([21]),Buffer.alloc(10),
  Buffer.alloc(12,2),Buffer.from('\0caching_sha2_password\0')
]);
const column={name:'fuzz',schema:null,table:null,originalName:null,originalTable:null,
  charset:45,length:1024,type:T.VAR_STRING,flags:0,decimals:0,unsigned:false};
const metadata=Buffer.concat([
  ...['def','s','t','t','fuzz','fuzz'].map(s=>sized(Buffer.from(s))),
  Buffer.from([12]),u16(45),u32(1024),Buffer.from([T.VAR_STRING,0,0,0,0,0])
]);
// Native unsigned integer, exact decimal and negative fractional TIME bytes.
const scalarColumns=[
  {...column,type:T.LONGLONG,unsigned:true},
  {...column,type:T.NEWDECIMAL,decimals:6},
  {...column,type:T.TIME,decimals:6}
];
const scalarValues=[18446744073709551615n,'-1234567890.000001','-27:04:05.000006'];
const textScalarSeed=Buffer.concat(scalarValues.map(value=>sized(Buffer.from(String(value)))));
const binaryScalarSeed=Buffer.concat([
  Buffer.from([0,0]),Buffer.alloc(8,255),sized(Buffer.from(scalarValues[1])),
  Buffer.from([12,1]),u32(1),Buffer.from([3,4,5]),u32(6)
]);
assert.deepEqual(textValues(textScalarSeed,scalarColumns),scalarValues);
assert.deepEqual(binaryValues(binaryScalarSeed,scalarColumns),scalarValues);
const calendarColumns=[{...column,type:T.DATE},{...column,type:T.DATETIME,decimals:6}];
const calendarSeed=Buffer.concat([
  Buffer.from([0,0,4]),u16(2024),Buffer.from([2,29,11]),u16(2024),
  Buffer.from([2,29,23,59,58]),u32(123456)
]);
assert.deepEqual(binaryValues(calendarSeed,calendarColumns),['2024-02-29','2024-02-29 23:59:58.123456']);
const charsetRecord=Buffer.concat([
  Buffer.from([0]),sized(Buffer.concat([sized(Buffer.from('character_set_results')),sized(Buffer.from('latin1'))]))
]);
// Columns 5 and 6 straddle the byte boundary after the two reserved bits.
const bitmapColumns=Array.from({length:8},()=>({...column,type:T.TINY,unsigned:true}));
const bitmapSeed=Buffer.from([0,0x80,0x01,10,20,30,40,50,80]);
assert.deepEqual(binaryValues(bitmapSeed,bitmapColumns),[10,20,30,40,50,null,null,80]);
function checkBitmapRow(values,bytes){
  const nullBits=bytes.readUInt16LE(1)>>>2;
  let offset=3;
  const expected=bitmapColumns.map((_,index)=>(nullBits&(1<<index))?null:bytes[offset++]);
  assert.equal(offset,bytes.length);
  assert.deepEqual(values,expected);
}
const trackedTail=Buffer.concat([Buffer.from([0,0,2,64,0,0,0]),sized(charsetRecord)]);
const trackedOkSeed=Buffer.concat([Buffer.from([0]),trackedTail]);
const replacementEofSeed=Buffer.concat([Buffer.from([0xfe]),trackedTail]);
const expectedCharsetRecord={
  kind:'system-variable',name:Buffer.from('character_set_results'),value:Buffer.from('latin1')
};
assert.deepEqual(parseTrackedOk(trackedOkSeed).records,[expectedCharsetRecord]);
assert.deepEqual(parseReplacementEof(replacementEofSeed,true).records,[expectedCharsetRecord]);
function checkTrackedEnvelope(envelope){
  assert.deepEqual(envelope.result.rows,[]);
  assert.ok(Buffer.isBuffer(envelope.info));
  assert.ok(Array.isArray(envelope.records));
  if(!(envelope.result.status&0x4000))assert.deepEqual(envelope.records,[]);
}
const prepareSeed=Buffer.from('007856341202000300000100','hex');
assert.deepEqual(prepareOk(prepareSeed),{id:0x12345678,columnCount:2,parameterCount:3,warnings:1});
const switchSeed=Buffer.concat([Buffer.from([0xfe]),Buffer.from('caching_sha2_password\0'),Buffer.alloc(20,7)]);
assert.deepEqual(authSwitchRequest(switchSeed),{plugin:'caching_sha2_password',seed:Buffer.alloc(20,7)});
assert.equal(cachingSha2AuthMore(Buffer.from([1,4])),4);
function checkExactScalars(values){
  assert.equal(values.length,3);
  const [uint,decimal,time]=values;
  if(uint!==null){
    assert.equal(typeof uint,'bigint');
    assert.ok(uint>=0n&&uint<=18446744073709551615n);
  }
  if(decimal!==null){
    assert.equal(typeof decimal,'string');
    assert.match(decimal,/^-?[0-9]+(?:\.[0-9]+)?$/);
  }
  if(time!==null){
    assert.equal(typeof time,'string');
    const match=/^-?(\d{2,3}):(\d{2}):(\d{2})(?:\.\d{1,6})?$/.exec(time);
    assert.ok(match&&match[0]===time);
    assert.ok(Number(match[1])<=838&&Number(match[2])<=59&&Number(match[3])<=59);
  }
}
const targets=[
  {name:'greeting',seed:hello,parse:greeting,check:r=>assert.equal(r.seed.length,20)},
  {name:'metadata',seed:metadata,parse:field,check:r=>assert.equal(typeof r.name,'string')},
  {name:'column count',seed:Buffer.from([1]),parse:binaryResultColumnCount,
    check:r=>assert.ok(Number.isSafeInteger(r)&&r>0)},
  {name:'error',seed:Buffer.from('ff2604233233303030','hex'),parse:errorPacket,
    check:r=>{assert.deepEqual(Object.keys(r).sort(),['code','state']);assert.match(r.state,/^[0-9A-Z]{5}$/);}},
  {name:'OK',seed:Buffer.from([0,1,0,2,0,0,0]),parse:ok,check:r=>assert.deepEqual(r.rows,[])},
  {name:'binary row',seed:Buffer.from([0,0,1,65]),parse:b=>binaryValues(b,[column]),
    check:r=>assert.equal(r.length,1)},
  {name:'text row',seed:Buffer.from([1,65]),parse:b=>textValues(b,[column]),
    check:r=>assert.equal(r.length,1)},
  {name:'binary exact scalars',seed:binaryScalarSeed,
    parse:b=>binaryValues(b,scalarColumns),check:checkExactScalars},
  {name:'text exact scalars',seed:textScalarSeed,
    parse:b=>textValues(b,scalarColumns),check:checkExactScalars},
  {name:'tracked OK',seed:trackedOkSeed,parse:parseTrackedOk,check:checkTrackedEnvelope},
  {name:'tracked replacement EOF',seed:replacementEofSeed,
    parse:b=>parseReplacementEof(b,true),check:checkTrackedEnvelope},
  {name:'prepare acknowledgement',seed:prepareSeed,parse:prepareOk,check:r=>{
    assert.ok(Number.isInteger(r.id)&&r.id>=0&&r.id<=0xffffffff);
    for(const count of [r.columnCount,r.parameterCount,r.warnings])
      assert.ok(Number.isInteger(count)&&count>=0&&count<=0xffff);
  }},
  {name:'authentication switch',seed:switchSeed,parse:authSwitchRequest,check:r=>{
    assert.ok(['caching_sha2_password','mysql_native_password'].includes(r.plugin));
    assert.equal(r.seed.length,20);
  }},
  {name:'authentication continuation',seed:Buffer.from([1,3]),parse:cachingSha2AuthMore,
    check:r=>assert.ok(r===3||r===4)},
  {name:'binary row multi-byte NULL bitmap',seed:bitmapSeed,
    parse:b=>binaryValues(b,bitmapColumns),check:checkBitmapRow},
  {name:'binary calendar values',seed:calendarSeed,parse:b=>binaryValues(b,calendarColumns),
    check:values=>{
      const [date,datetime]=values;
      assert.equal(values.length,2);
      if(date!==null)assert.match(date,/^\d{4}-(?:0\d|1[0-2])-(?:[0-2]\d|3[01])$/);
      if(datetime!==null)assert.match(datetime,
        /^\d{4}-(?:0\d|1[0-2])-(?:[0-2]\d|3[01]) (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{6}$/);
    }}
];
const attempts=Number(process.argv[2]??1500);
assert.ok(Number.isInteger(attempts)&&attempts>=100&&attempts<=20000);
const cap=96;
let state=0x5020cafe;
function random(max){
  state=(Math.imul(1664525,state)+1013904223)>>>0;
  return Math.floor(state/2**32*max);
}
function mutate(seed){
  const data=[...seed];
  for(let i=0,n=1+random(4);i<n;i++){
    const position=random(data.length||1);
    switch(random(4)){
      case 0:if(data.length) data[position]^=1<<random(8);break;
      case 1:if(data.length<cap)data.splice(position,0,random(256));break;
      case 2:if(data.length)data.splice(position,1);break;
      default:if(data.length)data[position]=[0,0xfb,0xfc,0xfd,0xfe,0xff][random(6)];
    }
  }
  return Buffer.from(data);
}
const inspector=new Session();
inspector.connect();
const post=(method,args={})=>new Promise((resolve,reject)=>
  inspector.post(method,args,(error,result)=>error?reject(error):resolve(result)));
async function coverage(){
  const report=await post('Profiler.takePreciseCoverage');
  const hit=[];
  for(const script of report.result){
    if(!script.url.includes('/dist/vendors/mysql/'))continue;
    for(const fn of script.functions)for(const range of fn.ranges)
      if(range.count)hit.push(script.url+':'+range.startOffset+':'+range.endOffset);
  }
  return hit;
}
function decode(target,bytes){
  let result;
  try{result=target.parse(bytes);}
  catch(error){
    if(error instanceof TypeError&&error.code==='ERR_ENCODING_INVALID_ENCODED_DATA')return false;
    assert.ok(error instanceof Error&&!(error instanceof TypeError||error instanceof RangeError),
      target.name+' rejected with '+error?.name+' '+(error?.code??''));
    if(error.code!==undefined)
      assert.ok(['PROTOCOL_ERROR','RESOURCE_LIMIT','UNSUPPORTED_FEATURE','AUTH_UNSUPPORTED'].includes(error.code));
    return false;
  }
  target.check(result,bytes);
  return true;
}
const start=performance.now();
try{
  await post('Profiler.enable');
  await post('Profiler.startPreciseCoverage',{callCount:true,detailed:true});
  const statistics=targets.map(target=>{
    assert.equal(decode(target,target.seed),true,target.name);
    return {name:target.name,corpus:[target.seed],ranges:new Set(),accepted:0,rejected:0};
  });
  await coverage();
  for(let i=0;i<attempts;i++){
    const index=i%targets.length,target=targets[index],summary=statistics[index];
    const bytes=mutate(summary.corpus[random(summary.corpus.length)]);
    const accepted=decode(target,bytes);
    if(accepted)summary.accepted++;else summary.rejected++;
    const ranges=await coverage();
    if(ranges.some(range=>!summary.ranges.has(range))){
      for(const range of ranges)summary.ranges.add(range);
      if(summary.corpus.length<64)summary.corpus.push(bytes);
    }
  }
  assert.ok(statistics.every(x=>x.ranges.size>0&&x.rejected>0));
  console.log(JSON.stringify({
    revision:process.env.GITHUB_SHA,node:process.version,attempts,maxInputBytes:cap,elapsedMs:performance.now()-start,
    targets:statistics.map(x=>({name:x.name,corpusInputs:x.corpus.length,coveredRanges:x.ranges.size,
      accepted:x.accepted,rejected:x.rejected}))
  }));
}finally{
  await post('Profiler.stopPreciseCoverage');
  inspector.disconnect();
}
