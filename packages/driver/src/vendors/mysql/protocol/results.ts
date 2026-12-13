import {Cursor} from './primitives.js';
import {MAX_FRAME_PAYLOAD} from './framing.js';
import {decodeMysqlText} from '../collations.js';
import {MAX_COLUMNS,MAX_PACKET_BYTES} from '../../../core/resources.js';
import {DriverError,fail} from '../../../core/errors.js';
import type {MysqlColumn,QueryResult} from '../../../core/contracts.js';
/** A negotiated CLIENT_PROTOCOL_41 error is FF + LE16 code + '#' +
 * five ASCII SQLSTATE bytes + packet-terminated message. Reject an incomplete
 * or legacy-format ERR rather than mislabelling untrusted bytes as a normal
 * recoverable SQL error (which could allow the socket to be reused). */
export function errorPacket(buf:Buffer):{code:number;state:string}{
  if(buf.length<9||buf[0]!==0xff||buf[3]!==0x23)
    throw fail('PROTOCOL_ERROR','Malformed MySQL Protocol 4.1 error packet');
  // Node's 'ascii' decoder drops each byte's high bit (0xC8 becomes H).
  // Latin-1 preserves the original five bytes for strict SQLSTATE validation.
  const state=buf.toString('latin1',4,9);
  if(!/^[0-9A-Z]{5}$/.test(state))
    throw fail('PROTOCOL_ERROR','Invalid MySQL error SQLSTATE');
  return {code:buf.readUInt16LE(1),state};
}
/** COM_STMT_EXECUTE binary result-set header when optional metadata has
 * not been negotiated: one non-NULL length-encoded column count, with no
 * additional bytes. Malformed headers cannot be used to start metadata reads. */
export function binaryResultColumnCount(packet:Buffer):number{
  try{
    const c=new Cursor(packet);
    const count=c.len();
    if(count===null||count===0||c.remaining()!==0)
      throw fail('PROTOCOL_ERROR','Malformed MySQL binary result column count');
    if(count>MAX_COLUMNS)
      throw fail('RESOURCE_LIMIT','MySQL result column count exceeds supported limit');
    return count;
  }catch(error){
    if(error instanceof DriverError)throw error;
    throw fail('PROTOCOL_ERROR','Malformed MySQL binary result column count');
  }
}

// character_set_results converts the catalog marker and the five names
// together. The column's collation instead describes its row values.
const metadataUtf8=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
const catalogUtf16=Buffer.from('006400650066','hex');
const catalogUtf16Le=Buffer.from('640065006600','hex');
const catalogUtf32=Buffer.from('000000640000006500000066','hex');
type WideMetadataCollation=54|56|60;

function metadataCollation(catalog:Buffer):WideMetadataCollation|null{
  if(catalog.length===3&&catalog[0]===0x64&&catalog[1]===0x65&&catalog[2]===0x66)return null;
  // UCS-2 has the same marker as big-endian UTF-16. Their BMP text
  // representation is identical, and the server emits only BMP for UCS-2.
  if(catalog.equals(catalogUtf16))return 54;
  if(catalog.equals(catalogUtf16Le))return 56;
  if(catalog.equals(catalogUtf32))return 60;
  throw fail('PROTOCOL_ERROR','Invalid MySQL column metadata catalog');
}

function metadataName(c:Cursor,collation:WideMetadataCollation|null):string{
  const bytes=c.lbytes();
  if(bytes===null)throw fail('PROTOCOL_ERROR','NULL marker in MySQL column definition');
  try{return collation===null?metadataUtf8.decode(bytes):decodeMysqlText(bytes,collation);}
  catch{
    throw fail('PROTOCOL_ERROR',collation===null?'Invalid UTF-8 in MySQL column metadata'
      :'Invalid wide Unicode in MySQL column metadata');
  }
}
export function field(buf:Buffer):MysqlColumn{
  try{
    const c=new Cursor(buf);
    const catalog=c.lbytes();
    if(catalog===null)throw fail('PROTOCOL_ERROR','NULL marker in MySQL column definition');
    const collation=metadataCollation(catalog);
    const schema=metadataName(c,collation);
    const table=metadataName(c,collation);
    const originalTable=metadataName(c,collation);
    const name=metadataName(c,collation);
    const originalName=metadataName(c,collation);
    const fixed=c.len();
    if(fixed!==12)throw fail('PROTOCOL_ERROR','Invalid MySQL 4.1 column metadata length');
    const charset=c.two(),length=c.four(),type=c.byte(),flags=c.two(),decimals=c.byte();
    // The documented fixed-length section includes two trailing bytes.
    // Retain their existing tolerance pending cross-version reserved-field evidence.
    c.take(2);
    if(c.remaining()!==0)throw fail('PROTOCOL_ERROR','Trailing MySQL column definition bytes');
    return {name,schema,table,originalName,originalTable,charset,length,type,flags,decimals,unsigned:!!(flags&32)};
  }catch(error){
    if(error instanceof DriverError)throw error;
    throw fail('PROTOCOL_ERROR','Malformed MySQL column definition');
  }
}
/** All Classic 4.1 statement OK packets require status and warnings too. */
export function ok(buf:Buffer,allowMultiple=false):QueryResult{
  return parseOkPacket(buf,allowMultiple);
}


/** Decode the same complete Classic 4.1 OK structure for prepared SQL,
 * transaction control and pool probes. A three-byte response is never proof
 * of SQL success, even with a valid physical frame and packet sequence. */
function parseOkPacket(buf:Buffer,allowMultiple:boolean):QueryResult{
  try{
    return readOkHeader(new Cursor(buf),allowMultiple);
  }catch(error){
    if(error instanceof DriverError)throw error;
    throw fail('PROTOCOL_ERROR','Malformed MySQL OK packet');
  }
}

/** Shared header: negotiated extension handling must not reinterpret
 * acknowledgement counts or weaken the existing result boundary policy. */
function readOkHeader(c:Cursor,allowMultiple:boolean,marker:0|0xfe=0){
  if(c.byte()!==marker)
    throw fail('PROTOCOL_ERROR','Unexpected MySQL OK packet');
  const affectedRows=c.lenInteger(),insertId=c.lenInteger();
  if(affectedRows===null||insertId===null||c.remaining()<4)
    throw fail('PROTOCOL_ERROR','Incomplete MySQL OK packet');
  const status=c.two(),warnings=c.two();
  if(!allowMultiple)assertSingleResult(status);
  return {rows:[],columns:[],affectedRows,insertId,status,warnings};
}

interface TrackedTransactionState {
  readonly mode: 'none' | 'implicit' | 'explicit';
  readonly readNontransactional: boolean;
  readonly readTransactional: boolean;
  readonly wroteNontransactional: boolean;
  readonly wroteTransactional: boolean;
  readonly unsafeStatement: boolean;
  readonly sentResultSet: boolean;
  readonly lockedTables: boolean;
}

export type SessionTrackRecord=
  | {kind:'system-variable';name:Buffer;value:Buffer}
  | {kind:'schema';name:Buffer}
  | {kind:'state-change';changed:boolean}
  | {kind:'transaction-characteristics';text:Buffer}
  | {kind:'transaction-state';state:TrackedTransactionState}
  | {kind:'opaque';type:number;data:Buffer};
const SESSION_STATE_CHANGED=0x4000;
// Local resource policy, independent of the maximum logical packet size.
// A malicious packet must not expand into millions of tiny record objects.
const MAX_SESSION_TRACK_RECORDS=1024;

function requiredBytes(c:Cursor):Buffer{
  const bytes=c.lbytes();
  if(bytes===null)throw fail('PROTOCOL_ERROR','NULL in MySQL session tracking data');
  return bytes;
}

function transactionState(bytes:Buffer):TrackedTransactionState {
  // Positions and ASCII markers are fixed by SESSION_TRACK_TRANSACTION_STATE.
  // Latin-1 decoding preserves high bits so they cannot alias valid markers.
  const flags=bytes.toString('latin1');
  if(bytes.length!==8||!/^[TI_][r_][R_][w_][W_][s_][S_][L_]$/.test(flags))
    throw fail('PROTOCOL_ERROR','Malformed MySQL transaction state tracker');
  return {
    mode:flags[0]==='T'?'explicit':flags[0]==='I'?'implicit':'none',
    readNontransactional:flags[1]==='r',
    readTransactional:flags[2]==='R',
    wroteNontransactional:flags[3]==='w',
    wroteTransactional:flags[4]==='W',
    unsafeStatement:flags[5]==='s',
    sentResultSet:flags[6]==='S',
    lockedTables:flags[7]==='L'
  };
}

/** Parse a command OK only when CLIENT_SESSION_TRACK was negotiated.
 * The live handshake selects this layout only on advertised support.
 * Keep names/values as original bytes until session encoding is known.
 * Unrecognized trackers stay opaque. Characteristics text is never replayed as SQL.
 * EOF-replacement OK (0xfe) is a separate negotiation/lifecycle change.
 */
interface OkEnvelope{
  result:QueryResult;info:Buffer;records:SessionTrackRecord[]
}
export function parseTrackedOk(buf:Buffer,allowMultiple=false):OkEnvelope{
  return parseTrackedEnvelope(buf,allowMultiple,0);
}

function parseTrackedEnvelope(
  buf:Buffer,allowMultiple:boolean,marker:0|0xfe
):OkEnvelope{
  try{
    if(buf.length>MAX_PACKET_BYTES)
      throw fail('RESOURCE_LIMIT','MySQL session tracking packet exceeds byte limit');
    const c=new Cursor(buf);
    const result=readOkHeader(c,allowMultiple,marker);
    const changed=!!(result.status&SESSION_STATE_CHANGED);
    // A server may omit an empty info field when there is no state change.
    const info=c.remaining()||changed?requiredBytes(c):Buffer.alloc(0);
    const records:SessionTrackRecord[]=[];
    if(changed){
      const state=new Cursor(requiredBytes(c));
      while(state.remaining()){
        if(records.length>=MAX_SESSION_TRACK_RECORDS)
          throw fail('RESOURCE_LIMIT','MySQL session tracking record limit exceeded');
        const type=state.byte(),data=requiredBytes(state);
        const item=new Cursor(data);
        if(type===0){
          const name=requiredBytes(item),value=requiredBytes(item);
          if(!name.length||item.remaining())
            throw fail('PROTOCOL_ERROR','Malformed MySQL system variable tracker');
          records.push({kind:'system-variable',name,value});
        }else if(type===1){
          const name=requiredBytes(item);
          if(item.remaining())throw fail('PROTOCOL_ERROR','Malformed MySQL schema tracker');
          records.push({kind:'schema',name});
        }else if(type===2){
          // Unlike variable/schema trackers, the generic state-change
          // record's length envelope directly contains one ASCII boolean.
          // There is no second nested string length.
          if(data.length!==1||(data[0]!==0x30&&data[0]!==0x31))
            throw fail('PROTOCOL_ERROR','Malformed MySQL state-change tracker');
          records.push({kind:'state-change',changed:data[0]===0x31});
        }else if(type===4||type===5){
          const text=requiredBytes(item);
          if(item.remaining())
            throw fail('PROTOCOL_ERROR','Trailing MySQL transaction tracker bytes');
          if(type===4)records.push({kind:'transaction-characteristics',text});
          else records.push({kind:'transaction-state',state:transactionState(text)});
        }else{
          records.push({kind:'opaque',type,data});
        }
      }
    }
    if(c.remaining())throw fail('PROTOCOL_ERROR','Trailing MySQL session tracking bytes');
    return {result,info,records};
  }catch(error){
    if(error instanceof DriverError)throw error;
    throw fail('PROTOCOL_ERROR','Malformed MySQL session tracking OK packet');
  }
}

/** With CLIENT_DEPRECATE_EOF, result-set OK packets use 0xfe, never
 * command-OK's 0x00. MySQL WL#7766 bounds these packets to one maximum
 * Classic payload. A canonical 0xfe length prefix in a text row denotes
 * at least 2^24 data bytes, plus its nine-byte prefix. PacketStream
 * presents the complete reassembled logical payload to this classifier.
 * Short malformed candidates still go to the strict terminator parser.
 * Call only in result-row context after negotiating replacement EOF.
 */
export function isReplacementEof(buf:Buffer):boolean{
  return buf[0]===0xfe&&buf.length<=MAX_FRAME_PAYLOAD;
}

/** Decode the explicitly negotiated result terminator layout.
 * Preserve raw session notifications for a future lifecycle owner.
 * Do not auto-detect layout from length, accept old five-byte EOF,
 * or fall back to the legacy command acknowledgement parser on error.
 */
export function parseReplacementEof(
  buf:Buffer,trackSession:boolean,allowMultiple=false
):OkEnvelope{
  if(!isReplacementEof(buf))
    throw fail('PROTOCOL_ERROR','Unexpected MySQL replacement EOF packet');
  if(trackSession)return parseTrackedEnvelope(buf,allowMultiple,0xfe);
  try{
    const c=new Cursor(buf);
    const result=readOkHeader(c,allowMultiple,0xfe);
    return {result,info:c.take(c.remaining()),records:[]};
  }catch(error){
    if(error instanceof DriverError)throw error;
    throw fail('PROTOCOL_ERROR','Malformed MySQL replacement EOF packet');
  }
}

/** Transaction and pool-control acknowledgements never permit extra results. */
export function acknowledgedOk(buf:Buffer):QueryResult{
  return parseOkPacket(buf,false);
}

/** COM_STMT_PREPARE_OK is exactly twelve bytes when optional result-set
 * metadata is not negotiated (as in the NuBloxSQL MySQL client). Reject
 * trailing bytes or an invalid reserved field before trusting the server's
 * prepared statement ID or reading its parameter/column metadata. */
export function prepareOk(buf:Buffer):{
  id:number;parameterCount:number;columnCount:number;warnings:number
}{
  if(buf.length!==12||buf[0]!==0||buf[9]!==0)
    throw fail('PROTOCOL_ERROR','Malformed MySQL statement preparation acknowledgement');
  return {
    id:buf.readUInt32LE(1),
    columnCount:buf.readUInt16LE(5),
    parameterCount:buf.readUInt16LE(7),
    warnings:buf.readUInt16LE(10)
  };
}

/** With CLIENT_PROTOCOL_41 and without CLIENT_DEPRECATE_EOF, a server EOF
 * packet is exactly five bytes: FE, warning count LE16, status flags LE16. */
export function eofStatus(buf:Buffer):{warnings:number;status:number}{
  if(buf.length!==5||buf[0]!==0xfe)
    throw Error('Malformed MySQL result EOF packet');
  return {warnings:buf.readUInt16LE(1),status:buf.readUInt16LE(3)};
}
export function assertSingleResult(status:number):void{
  if(status&0x0008)
    throw fail('UNSUPPORTED_FEATURE','MySQL multiple result sets are not supported on this connection');
  if(status&0x1000)
    throw fail('UNSUPPORTED_FEATURE','MySQL stored procedure OUT-parameter result sets are not supported');
}
