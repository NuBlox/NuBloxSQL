import {Cursor,T,vectorBytes} from './protocol/primitives.js';
import type {MysqlColumn} from '../../core/contracts.js';
import {fail} from '../../core/errors.js';

// Wire component bounds are checked before indexing these two-digit strings.
const decimalPairs=Array.from({length:100},(_,value)=>String(value).padStart(2,'0'));
// Preserve leading U+FEFF in serialized values and binary-collated ENUM/SET.
const utf8=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
export {decodeMysqlText as textValue} from './collations.js';
import {decodeMysqlText} from './collations.js';
const textValue=decodeMysqlText;
/** Both Classic result protocols carry DECIMAL as an exact string.
 * Validate the bytes before converting: Node's ASCII decoder masks bit 7.
 * Accept a minus sign, integral digits and an optional nonempty fraction.
 * No trimming, rounding, exponent conversion or inferred scale.
 * Field-specific precision/domain checks remain separate from wire syntax. */
export function decodeDecimal(bytes:Buffer,offset=0,end=bytes.length):string{
  const invalid=()=>fail('PROTOCOL_ERROR','Invalid MySQL DECIMAL text');
  let i=bytes[offset]===0x2d?offset+1:offset;
  const start=i;
  while(i<end&&bytes[i]>=0x30&&bytes[i]<=0x39)i++;
  if(i===start)throw invalid();
  if(i<end&&bytes[i]===0x2e){
    const fractionStart=++i;
    while(i<end&&bytes[i]>=0x30&&bytes[i]<=0x39)i++;
    if(i===fractionStart)throw invalid();
  }
  if(i!==end)throw invalid();
  return bytes.toString('ascii',offset,end);
}
function valueBytes(cursor:Cursor):Buffer{
  const value=cursor.lbytes();
  if(value===null)throw Error('Unexpected NULL outside MySQL result NULL bitmap');
  return value;
}
function fraction(microseconds:number,precision:number):string{
  if(microseconds<0||microseconds>999999)
    throw Error('Invalid MySQL fractional seconds');
  // Expressions can advertise an unspecified precision. Preserve the six
  // available wire digits in that case when there is a nonzero fraction.
  const digits=precision>=0&&precision<=6?precision:(microseconds?6:0);
  // A declared precision may remove only zero padding. Nonzero discarded
  // digits indicate inconsistent wire metadata, not permission to round.
  if(microseconds%10**(6-digits)!==0)
    throw fail('PROTOCOL_ERROR','MySQL fractional seconds exceed declared precision');
  return digits?'.'+String(microseconds).padStart(6,'0').slice(0,digits):'';
}
/** Never coerce MySQL calendar/time values into JS Date: zero dates, negative
 * durations, microseconds and zone-free DATETIME cannot safely roundtrip. */
function temporal(c:Cursor,column:MysqlColumn):string{
  const type=column.type;
  const length=c.byte();
  if(type===T.TIME){
    if(length===0)return '00:00:00'+fraction(0,column.decimals);
    if(length!==8&&length!==12)throw Error('Invalid MySQL TIME length');
    const negative=c.byte(),days=c.four(),hour=c.byte(),minute=c.byte(),second=c.byte();
    const microseconds=length===12?c.four():0;
    if(negative>1||hour>23||minute>59||second>59)
      throw Error('Invalid MySQL TIME fields');
    const totalHours=days*24+hour;
    if(totalHours>838)throw fail('PROTOCOL_ERROR','MySQL TIME duration exceeds supported range');
    const hours=totalHours<100?decimalPairs[totalHours]:String(totalHours);
    return (negative?'-':'')+hours+':'+decimalPairs[minute]+':'+decimalPairs[second]+fraction(microseconds,column.decimals);
  }
  if(length===0){
    return type===T.DATE?'0000-00-00':'0000-00-00 00:00:00'+fraction(0,column.decimals);
  }
  if(type===T.DATE&&length!==4)throw Error('Invalid MySQL DATE length');
  if(type!==T.DATE&&length!==4&&length!==7&&length!==11)throw Error('Invalid MySQL DATETIME length');
  const year=c.two(),month=c.byte(),day=c.byte();
  if(year>9999||month>12||day>31)
    throw fail('PROTOCOL_ERROR','Invalid MySQL date fields');
  let value=String(year).padStart(4,'0')+'-'+decimalPairs[month]+'-'+decimalPairs[day];
  if(type===T.DATE)return value;
  let hour=0,minute=0,second=0,microseconds=0;
  if(length>=7){
    hour=c.byte();minute=c.byte();second=c.byte();
    if(hour>23||minute>59||second>59)throw Error('Invalid MySQL datetime fields');
  }
  if(length===11)microseconds=c.four();
  value+=' '+decimalPairs[hour]+':'+decimalPairs[minute]+':'+decimalPairs[second];
  return value+fraction(microseconds,column.decimals);
}
/** Decode fixed-width numeric values in place without creating a transient
 * Buffer.subarray for every cell. Bounds and signedness exactly match
 * Cursor.take(n).read*LE: malformed packets must still fail closed. */
function fixedScalar(cursor:Cursor,type:number,unsigned:boolean):number|bigint{
  const bytes=type===T.TINY?1
    :type===T.SHORT||type===T.YEAR?2
      :type===T.LONG||type===T.INT24||type===T.FLOAT?4:8;
  const offset=cursor.p;
  if(bytes>cursor.remaining())throw Error('Malformed MySQL packet');
  let result:number|bigint;
  if(type===T.TINY)
    result=unsigned?cursor.b.readUInt8(offset):cursor.b.readInt8(offset);
  else if(type===T.YEAR){
    // YEAR is logically unsigned irrespective of the metadata flag.
    result=cursor.b.readUInt16LE(offset);
    if(result!==0&&(result<1901||result>2155))
      throw fail('PROTOCOL_ERROR','Invalid MySQL YEAR value');
  }else if(type===T.SHORT)
    result=unsigned?cursor.b.readUInt16LE(offset):cursor.b.readInt16LE(offset);
  else if(type===T.INT24){
    // MEDIUMINT uses four wire bytes but its SQL domain is only 24 bits.
    result=unsigned?cursor.b.readUInt32LE(offset):cursor.b.readInt32LE(offset);
    if(unsigned?result>16777215:result< -8388608||result>8388607)
      throw fail('PROTOCOL_ERROR','MySQL MEDIUMINT value exceeds declared column width');
  }else if(type===T.LONG)
    result=unsigned?cursor.b.readUInt32LE(offset):cursor.b.readInt32LE(offset);
  else if(type===T.LONGLONG)
    result=unsigned?cursor.b.readBigUInt64LE(offset):cursor.b.readBigInt64LE(offset);
  else{
    result=type===T.FLOAT?cursor.b.readFloatLE(offset):cursor.b.readDoubleLE(offset);
    if(!Number.isFinite(result))
      throw fail('PROTOCOL_ERROR','Non-finite MySQL floating-point value');
  }
  cursor.p=offset+bytes;
  return result;
}
/** MySQL binary prepared-statement row. Integer/bit/decimal/temporal fidelity
 * is deliberate: exact decimals => string, 64-bit integers => bigint, binary
 * bytes => Buffer, and dates/times => timezone-free strings. */
export function binaryValues(buf:Buffer,cols:readonly MysqlColumn[]):unknown[]{
  const cursor=new Cursor(buf);
  if(cursor.byte()!==0)throw Error('Invalid MySQL binary result row');
  const bitmapOffset=cursor.p;
  const bitmapLength=Math.ceil((cols.length+2)/8);
  if(bitmapLength>cursor.remaining())throw Error('Malformed MySQL packet');
  cursor.p+=bitmapLength;
  // Binary result rows offset column NULL bits by two. Read the bitmap in
  // place, including its reserved leading bits, without creating a view.
  if((buf[bitmapOffset]&0x03)!==0)
    throw Error('Invalid MySQL binary result NULL bitmap reserved bits');
  const values=new Array<unknown>(cols.length);
  for(let i=0;i<cols.length;i++){
    const column=cols[i];
    if(buf[bitmapOffset+((i+2)>>3)]&(1<<((i+2)&7))){
      values[i]=null;
      continue;
    }
    const type=column.type;
    let value:unknown;
    if(type===T.TINY||type===T.SHORT||type===T.YEAR||
      type===T.LONG||type===T.INT24||type===T.LONGLONG||
      type===T.FLOAT||type===T.DOUBLE){
      value=fixedScalar(cursor,type,column.unsigned);
    }else if(type===T.DATE||type===T.TIME||
      type===T.DATETIME||type===T.TIMESTAMP){
      value=temporal(cursor,column);
    }else if(type===T.VECTOR){
      value=vectorBytes(valueBytes(cursor));
    }else if(type===T.BIT||type===T.GEOMETRY){
      value=valueBytes(cursor);
    }else if(type===T.BLOB||type===T.TINY_BLOB||
      type===T.MEDIUM_BLOB||type===T.LONG_BLOB||type===T.VARCHAR||
      type===T.VAR_STRING||type===T.STRING){
      const bytes=valueBytes(cursor);
      value=column.charset===63?bytes:textValue(bytes,column.charset);
    }else if(type===T.NEWDECIMAL||type===T.DECIMAL){
      const length=cursor.len();
      if(length===null)throw Error('Unexpected NULL outside MySQL result NULL bitmap');
      if(length>cursor.remaining())throw Error('Malformed MySQL packet');
      const start=cursor.p;
      cursor.p+=length;
      value=decodeDecimal(buf,start,cursor.p);
    }else if(type===T.JSON||type===T.ENUM||type===T.SET){
      // JSON is returned as serialized text rather than implicitly parsed.
      const bytes=valueBytes(cursor);
      value=column.charset===63?utf8.decode(bytes):textValue(bytes,column.charset);
    }else{
      throw Error('Unsupported MySQL binary result type '+type);
    }
    values[i]=value;
  }
  if(cursor.remaining()!==0)throw Error('Trailing MySQL binary row bytes');
  return values;
}

/**
 * Create unique row-object keys while preserving the server's original column
 * names in QueryResult.columns. Existing unique aliases are reserved first;
 * a duplicate "a" becomes "a#2", "a#3" and so on unless already occupied.
 * This is deterministic and cannot overwrite an existing SQL alias.
 */
export function columnKeys(columns:readonly Pick<MysqlColumn,'name'>[]):string[]{
  const originals=new Set(columns.map(c=>c.name));
  const used=new Set<string>();
  // Allocate suffix tracking only when duplicate aliases occur. Previously
  // occupied suffixes never become free during this pass, so restarting at
  // 2 for each duplicate would needlessly repeat the same collision checks.
  let nextSuffix:Map<string,number>|undefined;
  return columns.map(col=>{
    const name=col.name;
    if(!used.has(name)){
      used.add(name);
      return name;
    }
    nextSuffix??=new Map<string,number>();
    let suffix=nextSuffix.get(name)??2;
    let key=name+'#'+suffix;
    while(used.has(key)||originals.has(key)){
      suffix++;
      key=name+'#'+suffix;
    }
    nextSuffix.set(name,suffix+1);
    used.add(key);
    return key;
  });
}
export function objectRow(values:readonly unknown[],keys:readonly string[]):Record<string,unknown>{
  if(values.length!==keys.length)throw Error('Binary row / column count mismatch');
  const record:Record<string,unknown>=Object.create(null);
  for(let i=0;i<keys.length;i++)record[keys[i]]=values[i];
  return record;
}
/** Backward-compatible single-row decoder for callers using unique names. */
export function binaryRow(buf:Buffer,cols:readonly MysqlColumn[]):Record<string,unknown>{
  return objectRow(binaryValues(buf,cols),columnKeys(cols));
}
