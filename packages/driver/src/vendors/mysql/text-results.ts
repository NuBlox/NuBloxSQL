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

function numeric(bytes:Buffer,column:MysqlColumn):number|bigint{
  const string=ascii(bytes);
  const type=column.type;
  if(type===T.FLOAT||type===T.DOUBLE){
    if(!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(string))
      throw Error('Invalid MySQL floating-point text');
    const number=Number(string);
    // A finite JavaScript double can still overflow the FLOAT wire domain.
    // Check rounded binary32 representability, but retain the server's
    // textual approximation rather than re-rounding valid display values.
    if(!Number.isFinite(number)||(type===T.FLOAT&&!Number.isFinite(Math.fround(number))))
      throw Error('MySQL floating-point text overflow');
    return number;
  }
  if(!/^-?\d+$/.test(string))
    throw Error('Invalid MySQL integral text');
  let digits=string;
  if(string.length>21){
    const negative=string[0]==='-';
    let start=negative?1:0;
    // MySQL ZEROFILL may pad valid integer fields to their display width.
    // Bound significant digits before invoking the native bigint parser.
    while(start<string.length-1&&string[start]==='0')start++;
    if(string.length-start>20)throw Error('MySQL integral text exceeds declared column width');
    digits=(negative?'-':'')+string.slice(start);
  }
  const number=BigInt(digits);
  const width=type===T.TINY?8:type===T.SHORT||type===T.YEAR?16:
    type===T.INT24?24:type===T.LONG?32:64;
  // YEAR is logically an unsigned calendar component (0000–2155) in
  // MySQL, including when a server omits the UNSIGNED field flag.
  const unsigned=column.unsigned||type===T.YEAR;
  const min=unsigned?0n:-(1n<<BigInt(width-1));
  const max=unsigned?(1n<<BigInt(width))-1n:
    (1n<<BigInt(width-1))-1n;
  if(number<min||number>max)
    throw Error('MySQL integral text exceeds declared column width');
  if(type===T.YEAR&&number!==0n&&(number<1901n||number>2155n))
    throw Error('Invalid MySQL YEAR value');
  return type===T.LONGLONG?number:Number(number);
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

/** Strict count and trailing-byte validation prevents field-shift ambiguity. */
export function textValues(
  packet:Buffer,columns:readonly MysqlColumn[],utf8mb4Only=false
):unknown[]{
  try{
    const c=new Cursor(packet);
    const values=new Array<unknown>(columns.length);
    if(utf8mb4Only){
      for(let i=0;i<columns.length;i++)values[i]=utf8mb4Field(c);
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
