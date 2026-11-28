import {field,eofStatus,assertSingleResult,isReplacementEof,parseReplacementEof} from './protocol/results.js';
import type {MysqlColumn} from '../../core/contracts.js';
import {fail} from '../../core/errors.js';
import {MAX_COLUMNS,MAX_PACKET_BYTES} from '../../core/resources.js';

/** Consume each native ColumnDefinition41 packet and validate the EOF boundary. */
export async function readMetadata(getPacket:()=>Promise<Buffer>,count:number):Promise<MysqlColumn[]>{
  return (await readMetadataWithStatus(getPacket,count)).columns;
}
/** Read just the declared definitions, without consuming a row or
 * assuming a metadata terminator exists. Replacement-EOF prepare and
 * ordinary result metadata groups use this boundary. */
export async function readColumnDefinitions(
  getPacket:()=>Promise<Buffer>,count:number
):Promise<MysqlColumn[]>{
  return (await boundedDefinitions(getPacket,count)).columns;
}

async function boundedDefinitions(
  getPacket:()=>Promise<Buffer>,count:number
):Promise<{columns:MysqlColumn[];readBounded:()=>Promise<Buffer>}>{
  if(!Number.isSafeInteger(count)||count<0||count>MAX_COLUMNS)
    throw fail('RESOURCE_LIMIT','Invalid MySQL result column count');
  const columns:MysqlColumn[]=[];
  // Each Classic packet is bounded independently by the transport. Limit
  // the aggregate metadata too: thousands of individually valid column
  // definitions must not consume unbounded memory before rows arrive.
  let bytes=0;
  const readBounded=async():Promise<Buffer>=>{
    const packet=await getPacket();
    bytes+=packet.length;
    if(bytes>MAX_PACKET_BYTES)
      throw fail('RESOURCE_LIMIT','MySQL column metadata exceeds byte limit');
    return packet;
  };
  for(let i=0;i<count;i++)columns.push(field(await readBounded()));
  return {columns,readBounded};
}

export async function readMetadataWithStatus(
  getPacket:()=>Promise<Buffer>,count:number,allowMultiple=false
):Promise<{columns:MysqlColumn[];status:number;warnings:number}>{
  // Retain the shared aggregate byte bound including the legacy EOF.
  const {columns,readBounded}=await boundedDefinitions(getPacket,count);
  const end=eofStatus(await readBounded());
  if(!allowMultiple)assertSingleResult(end.status);
  return {columns,status:end.status,warnings:end.warnings};
}

/** A cursor-opening EXECUTE is exceptional: after its definitions a
 * replacement OK confirms CURSOR_EXISTS, even though ordinary metadata
 * has no terminator. A first data row instead means cursor fallback.
 * Never send FETCH or CLOSE into that unconsumed ordinary result.
 */
export async function readReplacementCursorMetadata(
  getPacket:()=>Promise<Buffer>,count:number,trackSession:boolean
):Promise<{columns:MysqlColumn[];status:number;warnings:number}>{
  const {columns,readBounded}=await boundedDefinitions(getPacket,count);
  const packet=await readBounded();
  if(packet[0]===0)
    throw fail('UNSUPPORTED_FEATURE','MySQL did not open a native server-side cursor');
  if(!isReplacementEof(packet))
    throw fail('PROTOCOL_ERROR','Invalid MySQL replacement cursor metadata terminator');
  const {result}=parseReplacementEof(packet,trackSession);
  return {columns,status:result.status!,warnings:result.warnings!};
}
