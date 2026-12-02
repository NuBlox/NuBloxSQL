import {Cursor,T,vectorBytes} from './protocol/primitives.js';
import type {MysqlColumn} from '../../core/contracts.js';
import {decodeDecimal,textValue} from './types.js';
import {isUtf8mb4Collation} from './collations.js';
import {DriverError,fail} from '../../core/errors.js';

const utf8=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});

/** Strict Classic Text Protocol row decoder.
 * The wire encodes every non-NULL value as a length-encoded byte string.
 * Conversion is driven by ColumnDefinition41, not guessed from row text.
 * No binary protocol NULL bitmap or fixed-width scalar fields occur here.
 */
const ascii=(bytes:Buffer):string=>{
  // MySQL emits numeric/temporal display data as ASCII. Reject any high
  // byte before Node's lossy 'ascii' codec could hide corruption.
  for(const byte of bytes)if(byte>0x7f)
    throw Error('Non-ASCII MySQL text-protocol scalar');
  return bytes.toString('ascii');
};

const isIntegralType=(type:number):boolean=>
  type===T.TINY||type===T.SHORT||type===T.LONG||type===T.INT24||
  type===T.LONGLONG||type===T.YEAR;

type TextFieldReader=(cursor:Cursor)=>unknown;
type IntegerReader=(bytes:Buffer,start:number,end:number)=>number|bigint;

function integerReader(column:MysqlColumn):IntegerReader{
  const {type}=column;
  const unsigned=column.unsigned||type===T.YEAR;
  if(type===T.LONGLONG){
    const min=unsigned?0n:-(1n<<63n);
    const max=unsigned?(1n<<64n)-1n:(1n<<63n)-1n;
    return (bytes,start,end)=>{
      const negative=start<end&&bytes[start]===0x2d;
      const digits=start+(negative?1:0);
      if(digits===end)throw Error('Invalid MySQL integral text');
      let significant=digits;
      while(significant<end-1&&bytes[significant]===0x30)significant++;
      if(end-significant>20)throw Error('MySQL integral text exceeds declared column width');
      for(let i=significant;i<end;i++){
        const digit=bytes[i]-0x30;
        if(digit<0||digit>9)throw Error('Invalid MySQL integral text');
      }
      const magnitude=BigInt(bytes.toString('ascii',significant,end));
      const value=negative?-magnitude:magnitude;
      if(value<min||value>max)throw Error('MySQL integral text exceeds declared column width');
      return value;
    };
  }
  const width=type===T.TINY?8:type===T.SHORT||type===T.YEAR?16:type===T.INT24?24:32;
  const positiveLimit=2**(unsigned?width:width-1)-1;
  const negativeLimit=unsigned?0:2**(width-1);
  return (bytes,start,end)=>{
    const negative=start<end&&bytes[start]===0x2d;
    let i=start+(negative?1:0);
    if(i===end)throw Error('Invalid MySQL integral text');
    const limit=negative?negativeLimit:positiveLimit;
    let magnitude=0;
    for(;i<end;i++){
      const digit=bytes[i]-0x30;
      if(digit<0||digit>9)throw Error('Invalid MySQL integral text');
      magnitude=magnitude*10+digit;
      // Refuse overflow while accumulation is still exact as a number.
      if(magnitude>limit)throw Error('MySQL integral text exceeds declared column width');
    }
    if(type===T.YEAR&&magnitude!==0&&(magnitude<1901||magnitude>2155))
      throw Error('Invalid MySQL YEAR value');
    return negative&&magnitude!==0?-magnitude:magnitude;
  };
}

function numeric(bytes:Buffer,column:MysqlColumn):number|bigint{
  if(isIntegralType(column.type))return integerReader(column)(bytes,0,bytes.length);
  const string=ascii(bytes);
  if(!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(string))
    throw Error('Invalid MySQL floating-point text');
  const number=Number(string);
  // Preserve valid server display values and reject binary32 overflow.
  if(!Number.isFinite(number)||(column.type===T.FLOAT&&!Number.isFinite(Math.fround(number))))
    throw Error('MySQL floating-point text overflow');
  return number;
}

function isCharacterType(type:number):boolean{
  return type===T.VARCHAR||type===T.VAR_STRING||type===T.STRING||
    type===T.BLOB||type===T.TINY_BLOB||type===T.MEDIUM_BLOB||type===T.LONG_BLOB;
}

export function hasOnlyUtf8mb4TextColumns(columns:readonly MysqlColumn[]):boolean{
  return columns.every(column=>isCharacterType(column.type)&&isUtf8mb4Collation(column.charset));
}

function utf8mb4Field(cursor:Cursor):string|null{
  const length=cursor.len();
  if(length===null)return null;
  if(length>cursor.remaining())throw Error('Malformed MySQL packet');
  const buf=cursor.b,start=cursor.p,end=start+length;
  cursor.p=end;
  // Decode small ASCII fields directly from the packet. Longer or
  // non-ASCII fields still use the fatal UTF-8 decoder.
  if(length>64)return utf8.decode(buf.subarray(start,end));
  let i=start;
  for(;i+4<=end;i+=4)
    if((buf[i]|buf[i+1]|buf[i+2]|buf[i+3])&0x80)
      return utf8.decode(buf.subarray(start,end));
  for(;i<end;i++)
    if(buf[i]&0x80)return utf8.decode(buf.subarray(start,end));
  return buf.toString('ascii',start,end);
}

function scalar(bytes:Buffer,column:MysqlColumn):unknown{
  const type=column.type;
  if(type===T.TINY||type===T.SHORT||type===T.LONG||
     type===T.INT24||type===T.LONGLONG||type===T.YEAR||
     type===T.FLOAT||type===T.DOUBLE)return numeric(bytes,column);
  if(type===T.NEWDECIMAL||type===T.DECIMAL)
    return decodeDecimal(bytes);
  if(type===T.DATE||type===T.DATETIME||type===T.TIMESTAMP||type===T.TIME){
    const value=ascii(bytes);
    // Preserve literal zero dates, TIME durations >24 hours and fractional
    // seconds instead of coercing them into JavaScript Date or a timezone.
    const pattern=type===T.DATE
      ?/^(\d{4})-(\d{2})-(\d{2})$/
      :type===T.TIME
        ?/^-?(\d{2,3}):(\d{2}):(\d{2})(?:\.\d{1,6})?$/
        :/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?$/;
    const match=pattern.exec(value);
    // JavaScript $ can match before a trailing newline. Require the entire
    // wire string, then validate components without imposing SQL modes.
    if(!match||match[0]!==value)throw Error('Invalid MySQL temporal text');
    if(type===T.TIME){
      if(Number(match[1])>838||Number(match[2])>59||Number(match[3])>59)
        throw Error('Invalid MySQL TIME fields');
    }else{
      if(Number(match[2])>12||Number(match[3])>31)
        throw Error('Invalid MySQL date fields');
      if(type!==T.DATE&&(Number(match[4])>23||Number(match[5])>59||Number(match[6])>59))
        throw Error('Invalid MySQL datetime fields');
    }
    // Unlike binary values, the text wire already carries exact scale.
    // Preserve it as transmitted; do not pad/truncate based on metadata.
    return value;
  }
  if(type===T.VECTOR)return vectorBytes(bytes);
  if(type===T.BIT||type===T.GEOMETRY)return bytes;
  if(type===T.JSON){
    // JSON column metadata can use a binary collation while payloads are
    // UTF-8 text. Preserve the serialized representation and exact digits,
    // including a leading U+FEFF if present in the wire bytes.
    return utf8.decode(bytes);
  }
  if(isCharacterType(type))
    return column.charset===63?bytes:textValue(bytes,column.charset);
  if(type===T.ENUM||type===T.SET)
    return column.charset===63?utf8.decode(bytes):
      textValue(bytes,column.charset);
  if(type===T.NULL)
    throw Error('Unexpected value for MySQL NULL column type');
  throw Error('Unsupported MySQL text-protocol column type '+type);
}

function rangedField(read:(bytes:Buffer,start:number,end:number)=>unknown):TextFieldReader{
  return cursor=>{
    const length=cursor.len();
    if(length===null)return null;
    if(length>cursor.remaining())throw Error('Malformed MySQL packet');
    const start=cursor.p;
    cursor.p+=length;
    return read(cursor.b,start,cursor.p);
  };
}

/** Resolve strict native readers once per heterogeneous result set. */
export function planTextFields(columns:readonly MysqlColumn[]):readonly TextFieldReader[]{
  return columns.map(column=>{
    const type=column.type;
    if(isIntegralType(type))return rangedField(integerReader(column));
    if(type===T.DECIMAL||type===T.NEWDECIMAL)return rangedField(decodeDecimal);
    if(isCharacterType(type)&&isUtf8mb4Collation(column.charset))return utf8mb4Field;
    return cursor=>{
      const bytes=cursor.lbytes();
      return bytes===null?null:scalar(bytes,column);
    };
  });
}

/** Strict count and trailing-byte validation prevents field-shift ambiguity. */
export function textValues(
  packet:Buffer,columns:readonly MysqlColumn[],utf8mb4Only=false,plan?:readonly TextFieldReader[]
):unknown[]{
  try{
    const c=new Cursor(packet);
    const values=new Array<unknown>(columns.length);
    if(utf8mb4Only){
      for(let i=0;i<columns.length;i++)values[i]=utf8mb4Field(c);
    }else if(plan){
      for(let i=0;i<columns.length;i++)values[i]=plan[i](c);
    }else{
      for(let i=0;i<columns.length;i++){
        const bytes=c.lbytes();
        values[i]=bytes===null?null:scalar(bytes,columns[i]);
      }
    }
    if(c.remaining()!==0)
      throw Error('Trailing bytes after MySQL text result row');
    return values;
  }catch(error){
    if(error instanceof DriverError)throw error;
    throw fail('PROTOCOL_ERROR','Malformed MySQL text-protocol result row');
  }
}
