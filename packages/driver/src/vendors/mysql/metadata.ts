import {field,eofStatus,assertSingleResult,isReplacementEof,parseReplacementEof} from './protocol/results.js';
import {columnKeys} from './types.js';
import {hasOnlyUtf8mb4TextColumns,planTextFields} from './text-results.js';
import type {MysqlColumn} from '../../core/contracts.js';
import {fail} from '../../core/errors.js';
import {MAX_COLUMNS,MAX_PACKET_BYTES} from '../../core/resources.js';

function textResultPlan(columns:readonly MysqlColumn[]){
  const utf8mb4Only=hasOnlyUtf8mb4TextColumns(columns);
  return {
    keys:columnKeys(columns),utf8mb4Only,
    fieldPlan:utf8mb4Only?undefined:planTextFields(columns)
  };
}

/** Reuse a result plan only while its column definition bytes match. */
export class MysqlTextMetadataCache {
  private readonly entries:Array<{packet:Buffer;column:MysqlColumn}|undefined>=[];
  private plan?:ReturnType<typeof textResultPlan>;
  private cacheable=true;

  begin(count:number):void{
    this.cacheable=count<=16;
    if(this.plan?.keys.length!==count)this.plan=undefined;
  }

  read(packet:Buffer,index:number):MysqlColumn{
    if(!this.cacheable||packet.length>256){
      this.cacheable=false;
      this.plan=undefined;
      return field(packet);
    }
    const cached=this.entries[index];
    if(cached?.packet.equals(packet))return {...cached.column};
    this.plan=undefined;
    const column=field(packet);
    this.entries[index]={packet:Buffer.from(packet),column:{...column}};
    return column;
  }

  resultPlan(columns:readonly MysqlColumn[]):ReturnType<typeof textResultPlan>{
    if(!this.cacheable)return textResultPlan(columns);
    // Field reader closures must capture the private copy of each column.
    return this.plan??=textResultPlan(this.entries.slice(0,columns.length).map(entry=>entry!.column));
  }
}

/** Consume each native ColumnDefinition41 packet and validate the EOF boundary. */
export async function readMetadata(getPacket:()=>Promise<Buffer>,count:number):Promise<MysqlColumn[]>{
  return (await readMetadataWithStatus(getPacket,count)).columns;
}
/** Read just the declared definitions, without consuming a row or
 * assuming a metadata terminator exists. Replacement-EOF prepare and
 * ordinary result metadata groups use this boundary. */
export async function readColumnDefinitions(
  getPacket:()=>Promise<Buffer>,count:number,cache?:MysqlTextMetadataCache
):Promise<MysqlColumn[]>{
  return (await boundedDefinitions(getPacket,count,cache)).columns;
}

async function boundedDefinitions(
  getPacket:()=>Promise<Buffer>,count:number,cache?:MysqlTextMetadataCache
):Promise<{columns:MysqlColumn[];account:(packet:Buffer)=>Buffer}>{
  if(!Number.isSafeInteger(count)||count<0||count>MAX_COLUMNS)
    throw fail('RESOURCE_LIMIT','Invalid MySQL result column count');
  cache?.begin(count);
  const columns:MysqlColumn[]=[];
  // Each Classic packet is bounded independently by the transport. Limit
  // the aggregate metadata too: thousands of individually valid column
  // definitions must not consume unbounded memory before rows arrive.
  let bytes=0;
  const account=(packet:Buffer):Buffer=>{
    bytes+=packet.length;
    if(bytes>MAX_PACKET_BYTES)
      throw fail('RESOURCE_LIMIT','MySQL column metadata exceeds byte limit');
    return packet;
  };
  for(let i=0;i<count;i++){
    const packet=account(await getPacket());
    columns.push(cache?cache.read(packet,i):field(packet));
  }
  return {columns,account};
}

export async function readMetadataWithStatus(
  getPacket:()=>Promise<Buffer>,count:number,allowMultiple=false,cache?:MysqlTextMetadataCache
):Promise<{columns:MysqlColumn[];status:number;warnings:number}>{
  // Retain the shared aggregate byte bound including the legacy EOF.
  const {columns,account}=await boundedDefinitions(getPacket,count,cache);
  const end=eofStatus(account(await getPacket()));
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
  const {columns,account}=await boundedDefinitions(getPacket,count);
  const packet=account(await getPacket());
  if(packet[0]===0)
    throw fail('UNSUPPORTED_FEATURE','MySQL did not open a native server-side cursor');
  if(!isReplacementEof(packet))
    throw fail('PROTOCOL_ERROR','Invalid MySQL replacement cursor metadata terminator');
  const {result}=parseReplacementEof(packet,trackSession);
  return {columns,status:result.status!,warnings:result.warnings!};
}
