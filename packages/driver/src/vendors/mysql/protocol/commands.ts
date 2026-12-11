import {boundMysqlLongData} from '../long-data.js';
import {T,u32,sized,utf,LIMIT,wellFormedUtf16} from './primitives.js';
import {boundMysqlDecimalText} from '../decimal.js';
import {boundMysqlJsonText} from '../json.js';
import {boundMysqlTemporal} from '../temporal-bind.js';
import type {BindValue} from '../../../core/contracts.js';
import {MAX_PARAMETERS} from '../../../core/resources.js';
export interface EncodedValue {type:number;flag:number;body:Buffer;nil?:boolean}
/** Classic length-encoded binary prefixes: 1, 3, 4 or 9 bytes. */
const prefixBytes=(length:number):number=>
  length<251?1:length<=65535?3:length<=16777215?4:9;

function variableBodyLength(bytes:number):number {
  if(!Number.isSafeInteger(bytes)||bytes<0||bytes+prefixBytes(bytes)>LIMIT)
    throw RangeError('Bound parameter exceeds MySQL logical packet limit');
  return bytes+prefixBytes(bytes);
}

/** Determine the *entire* wire body length without materialising a bound
 * string/BLOB. All parameters are preflighted before the first payload copy.
 * It also validates scalar types so a later invalid binding does not trigger
 * allocations for earlier large valid bindings. */
function boundBodyLength(value:BindValue):number {
  if(value===null)return 0;
  if(typeof value==='boolean')return 1;
  if(typeof value==='string'||value instanceof Uint8Array){
    if(typeof value==='string'&&!wellFormedUtf16(value))
      throw new TypeError('Unpaired UTF-16 surrogate in bound MySQL text');
    return variableBodyLength(typeof value==='string'?Buffer.byteLength(value,'utf8'):value.byteLength);
  }
  if(typeof value==='number'){
    if(!Number.isFinite(value))throw TypeError('Number must be finite');
    if(Number.isInteger(value)&&!Number.isSafeInteger(value))
      throw TypeError('Use bigint for large integers');
    return 8;
  }
  if(typeof value==='bigint'){
    if(value<-(2n**63n)||value>2n**64n-1n)
      throw RangeError('Out of range 64-bit integer');
    return 8;
  }
  const decimal=boundMysqlDecimalText(value);
  if(decimal!==undefined)return 1+decimal.length;
  const temporal=boundMysqlTemporal(value);
  if(temporal!==undefined)return temporal.body.length;
  const json=boundMysqlJsonText(value);
  if(json!==undefined)return variableBodyLength(Buffer.byteLength(json,'utf8'));
  throw TypeError('Unsupported bound parameter');
}

/** Only call after the caller has checked aggregate wire size, or through
 * the public valuePacket wrapper, which first checks a single value. */
function encodeValue(value:BindValue):EncodedValue {
  if(value===null)return {type:T.NULL,flag:0,body:Buffer.alloc(0),nil:true};
  if(typeof value==='boolean')return {type:T.TINY,flag:0,body:Buffer.from([value?1:0])};
  if(typeof value==='string')return {type:T.VAR_STRING,flag:0,body:sized(utf(value))};
  if(value instanceof Uint8Array)
    return {type:T.BLOB,flag:0,body:sized(Buffer.from(value))};
  if(typeof value==='number'){
    if(Number.isInteger(value))return encodeValue(BigInt(value));
    const b=Buffer.alloc(8);b.writeDoubleLE(value);
    return {type:T.DOUBLE,flag:0,body:b};
  }
  if(typeof value==='bigint'){
    const flag=value>2n**63n-1n?128:0,b=Buffer.alloc(8);
    if(flag)b.writeBigUInt64LE(value);
    else b.writeBigInt64LE(value);
    return {type:T.LONGLONG,flag,body:b};
  }
  const decimal=boundMysqlDecimalText(value);
  if(decimal!==undefined)return {type:T.NEWDECIMAL,flag:0,body:sized(Buffer.from(decimal,'ascii'))};
  const temporal=boundMysqlTemporal(value);
  if(temporal!==undefined)return {type:temporal.type,flag:0,body:Buffer.from(temporal.body)};
  const json=boundMysqlJsonText(value);
  if(json!==undefined)return {type:T.JSON,flag:0,body:sized(Buffer.from(json,'utf8'))};
  // Reached only if the input violates the validated BindValue contract.
  throw TypeError('Unsupported bound parameter');
}
export function valuePacket(value:BindValue):EncodedValue {
  boundBodyLength(value);
  return encodeValue(value);
}
/** Write a length-encoded parameter byte count into the final command.
 * Bound-body preflight guarantees a nonnegative, supported byte length. */
function writeBoundLength(packet:Buffer,offset:number,length:number):number{
  if(length<251){packet[offset]=length;return offset+1;}
  if(length<=0xffff){
    packet[offset]=252;
    packet.writeUInt16LE(length,offset+1);
    return offset+3;
  }
  if(length<=0xffffff){
    packet[offset]=253;
    packet[offset+1]=length&255;
    packet[offset+2]=(length>>>8)&255;
    packet[offset+3]=(length>>>16)&255;
    return offset+4;
  }
  packet[offset]=254;
  packet.writeBigUInt64LE(BigInt(length),offset+1);
  return offset+9;
}

function writeBoundText(packet:Buffer,offset:number,text:string):number {
  const bytes=Buffer.byteLength(text,'utf8');
  const start=writeBoundLength(packet,offset,bytes);
  const written=packet.write(text,start,bytes,'utf8');
  if(written!==bytes)throw new TypeError('Bound UTF-8 encoding length changed');
  return start+written;
}

/** One final COM_STMT_EXECUTE allocation. Preflight ALL parameters first,
 * then write their metadata, scalar values and UTF-8/binary payloads directly
 * into the final buffer. Avoid per-bind Buffer creation and duplicate copies.
 * Every byte of the unsafe allocation is explicitly initialised. */
/** Validate the entire COM_STMT_EXECUTE parameter payload without creating
 * a packet or changing prepared-statement ownership. The cache-miss path
 * calls this before evicting a healthy server-side statement. */
export function validateExecuteParameters(params:readonly BindValue[],allowLongData=false):number{
  if(!Array.isArray(params))throw TypeError('Parameters must be an array');
  if(params.length>MAX_PARAMETERS)throw RangeError('Too many parameters');
  const nullBytes=Math.ceil(params.length/8);
  let length=10+(params.length?nullBytes+1+params.length*2:0);
  // All scalar values, including Unicode and aggregate size, are checked
  // before any packet allocation or server-side prepare/close operation.
  let declaredLongDataBytes=0;
  for(const parameter of params){
    const stream=allowLongData?boundMysqlLongData(parameter):undefined;
    if(stream)declaredLongDataBytes+=stream.byteLength;
    else length+=boundBodyLength(parameter);
    if(length+declaredLongDataBytes>LIMIT)throw RangeError('Command exceeds limit');
  }
  return length;
}

/** Native execute uses this exact same preflight, preserving validation and
 * packet bytes on both cache hits and ordinary uncached execution. */
export function execute(id:number,params:readonly BindValue[],cursor=false,allowLongData=false):Buffer{
  const length=validateExecuteParameters(params,allowLongData);
  const nullBytes=Math.ceil(params.length/8);
  const packet=Buffer.allocUnsafe(length);
  packet[0]=0x17;
  packet.writeUInt32LE(id>>>0,1);
  packet[5]=cursor?1:0;
  packet.writeUInt32LE(1,6);
  if(!params.length)return packet;

  const bitmapOffset=10;
  packet.fill(0,bitmapOffset,bitmapOffset+nullBytes);
  packet[bitmapOffset+nullBytes]=1; // new-parameter-bound flag
  let typeOffset=bitmapOffset+nullBytes+1;
  let bodyOffset=typeOffset+params.length*2;
  for(let i=0;i<params.length;i++){
    const value=params[i];
    const stream=allowLongData?boundMysqlLongData(value):undefined;
    let type:number;
    let flag=0;
    if(stream){
      // MySQL already holds the data for this slot.
      type=stream.encoding==='utf8'?T.VAR_STRING:T.BLOB;
    }else if(value===null){
      type=T.NULL;
      packet[bitmapOffset+(i>>3)]|=1<<(i&7);
    }else if(typeof value==='boolean'){
      type=T.TINY;
      packet[bodyOffset++]=value?1:0;
    }else if(typeof value==='string'){
      type=T.VAR_STRING;
      bodyOffset=writeBoundText(packet,bodyOffset,value);
    }else if(value instanceof Uint8Array){
      type=T.BLOB;
      bodyOffset=writeBoundLength(packet,bodyOffset,value.byteLength);
      packet.set(value,bodyOffset);
      bodyOffset+=value.byteLength;
    }else if(typeof value==='number'){
      if(Number.isInteger(value)){
        type=T.LONGLONG;
        packet.writeBigInt64LE(BigInt(value),bodyOffset);
      }else{
        type=T.DOUBLE;
        packet.writeDoubleLE(value,bodyOffset);
      }
      bodyOffset+=8;
    }else if(typeof value==='bigint'){
      type=T.LONGLONG;
      flag=value>0x7fffffffffffffffn?128:0;
      if(flag)packet.writeBigUInt64LE(value,bodyOffset);
      else packet.writeBigInt64LE(value,bodyOffset);
      bodyOffset+=8;
    }else{
      const text=boundMysqlDecimalText(value);
      if(text!==undefined){
        type=T.NEWDECIMAL;
        bodyOffset=writeBoundLength(packet,bodyOffset,text.length);
        if(packet.write(text,bodyOffset,text.length,'ascii')!==text.length)
          throw new TypeError('Bound decimal encoding length changed');
        bodyOffset+=text.length;
      }else{
        const temporal=boundMysqlTemporal(value);
        if(temporal!==undefined){
          type=temporal.type;
          packet.set(temporal.body,bodyOffset);
          bodyOffset+=temporal.body.length;
        }else{
          const json=boundMysqlJsonText(value);
          if(json===undefined)throw new TypeError('Unsupported bound parameter');
          type=T.JSON;
          bodyOffset=writeBoundText(packet,bodyOffset,json);
        }
      }
    }
    packet[typeOffset++]=type;
    packet[typeOffset++]=flag;
  }
  if(bodyOffset!==length)throw new Error('Internal MySQL prepared packet size mismatch');
  return packet;
}

/** Fetch bounded rows from an executed, read-only server-side statement cursor. */
export function fetchRows(id:number,count:number):Buffer{
  if(!Number.isSafeInteger(count)||count<1||count>256)
    throw new RangeError('Cursor fetch size must be 1–256');
  return Buffer.concat([Buffer.from([0x1c]),u32(id),u32(count)]);
}

export const LONG_DATA_CHUNK_BYTES=64*1024;
export const LONG_DATA_HEADER_BYTES=7;

/** COM_STMT_SEND_LONG_DATA payload. MySQL sends no reply to this command. */
export function longDataPacket(id:number,index:number,chunk:Uint8Array):Buffer {
  if (chunk.byteLength<1 || chunk.byteLength>LONG_DATA_CHUNK_BYTES)
    throw new RangeError('Invalid MySQL long-data packet size');
  const packet=Buffer.allocUnsafe(LONG_DATA_HEADER_BYTES+chunk.byteLength);
  packet[0]=0x18;
  packet.writeUInt32LE(id,1);
  packet.writeUInt16LE(index,5);
  packet.set(chunk,LONG_DATA_HEADER_BYTES);
  return packet;
}
