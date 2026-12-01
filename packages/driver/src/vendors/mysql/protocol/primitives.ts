import {MAX_PACKET_BYTES} from '../../../core/resources.js';
export const F={LONG_PASSWORD:1,LONG_FLAG:4,CONNECT_WITH_DB:8,PROTOCOL_41:0x200,SSL:0x800,TRANSACTIONS:0x2000,SECURE_CONNECTION:0x8000,PLUGIN_AUTH:0x80000,MULTI_RESULTS:0x20000,PS_MULTI_RESULTS:0x40000,SESSION_TRACK:0x00800000,DEPRECATE_EOF:0x01000000};
export const T={DECIMAL:0,TINY:1,SHORT:2,LONG:3,FLOAT:4,DOUBLE:5,NULL:6,TIMESTAMP:7,LONGLONG:8,INT24:9,DATE:10,TIME:11,DATETIME:12,YEAR:13,VARCHAR:15,BIT:16,VECTOR:242,JSON:245,NEWDECIMAL:246,ENUM:247,SET:248,TINY_BLOB:249,MEDIUM_BLOB:250,LONG_BLOB:251,BLOB:252,VAR_STRING:253,STRING:254,GEOMETRY:255};
export const LIMIT=MAX_PACKET_BYTES;
export function u16(n:number):Buffer{const b=Buffer.alloc(2);b.writeUInt16LE(n);return b;}
export function u32(n:number):Buffer{const b=Buffer.alloc(4);b.writeUInt32LE(n>>>0);return b;}
/** JavaScript may contain isolated UTF-16 surrogates. Buffer.from silently
 * replaces them with U+FFFD; native SQL and bound text must not be changed
 * without the caller's consent. Check scalars before any UTF-8 conversion. */
export function wellFormedUtf16(value:string):boolean{
  for(let i=0;i<value.length;i++){
    const code=value.charCodeAt(i);
    if(code>=0xd800&&code<=0xdbff){
      if(++i>=value.length)return false;
      const low=value.charCodeAt(i);
      if(low<0xdc00||low>0xdfff)return false;
    }else if(code>=0xdc00&&code<=0xdfff)return false;
  }
  return true;
}
export const utf=(s:string):Buffer=>{
  if(!wellFormedUtf16(s))throw new TypeError('Unpaired UTF-16 surrogate in MySQL text');
  return Buffer.from(s,'utf8');
};
export const cstr=(s:string):Buffer=>Buffer.concat([utf(s),Buffer.from([0])]);
export function size(n:number):Buffer{if(!Number.isSafeInteger(n)||n<0)throw Error('Invalid length');if(n<251)return Buffer.from([n]);if(n<=65535)return Buffer.concat([Buffer.from([252]),u16(n)]);if(n<=16777215)return Buffer.from([253,n&255,(n>>8)&255,(n>>16)&255]);const b=Buffer.alloc(9);b[0]=254;b.writeBigUInt64LE(BigInt(n),1);return b;}
export const sized=(b:Buffer):Buffer=>Buffer.concat([size(b.length),b]);
export class Cursor {
  readonly b:Buffer;
  p:number;
  constructor(b:Buffer){this.b=b;this.p=0;}
  take(n:number):Buffer{
    if(!Number.isInteger(n)||n<0||n>this.b.length-this.p)
      throw Error('Malformed MySQL packet');
    const v=this.b.subarray(this.p,this.p+n);
    this.p+=n;
    return v;
  }
  /** Fixed-size fields need no temporary Buffer view. Advance only after
   * confirming the entire field fits, just as take() does. */
  private advance(n:number):number{
    const offset=this.p;
    if(n>this.b.length-offset)throw Error('Malformed MySQL packet');
    this.p=offset+n;
    return offset;
  }
  byte():number{return this.b[this.advance(1)];}
  two():number{return this.b.readUInt16LE(this.advance(2));}
  four():number{return this.b.readUInt32LE(this.advance(4));}
  eight():bigint{return this.b.readBigUInt64LE(this.advance(8));}
  /** Decode a length-encoded numeric value without losing uint64 precision.
   * Small values retain the historical number representation. Never use
   * this method directly as a buffer length or allocation count. */
  lenInteger():number|bigint|null{
    const n=this.byte();
    if(n<251)return n;
    if(n===251)return null;
    if(n===252)return this.two();
    if(n===253){
      const offset=this.advance(3);
      return this.b[offset]+(this.b[offset+1]<<8)+(this.b[offset+2]<<16);
    }
    if(n===254){
      const v=this.eight();
      return v>BigInt(Number.MAX_SAFE_INTEGER)?v:Number(v);
    }
    throw Error('Invalid encoded length');
  }
  /** Byte lengths and column counts must remain exactly representable. */
  len():number|null{
    const value=this.lenInteger();
    if(typeof value==='bigint')throw Error('Overlarge length');
    return value;
  }
  lbytes():Buffer|null{const n=this.len();return n===null?null:this.take(n);}
  lstr():string|null{return this.lbytes()?.toString('utf8')??null;}
  zero():string{
    const i=this.b.indexOf(0,this.p);
    if(i<0)throw Error('Missing terminator');
    const s=this.b.toString('utf8',this.p,i);
    this.p=i+1;
    return s;
  }
  remaining():number{return this.b.length-this.p;}
}

/** Preserve MySQL VECTOR's packed single-precision entries. */
export function vectorBytes(bytes:Buffer):Buffer {
  if(bytes.length===0||bytes.length%4!==0||bytes.length>16383*4)
    throw Error('Invalid MySQL VECTOR byte length');
  return bytes;
}
