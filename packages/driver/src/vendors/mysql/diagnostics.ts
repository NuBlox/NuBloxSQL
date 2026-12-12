import type {QueryResult} from '../../core/contracts.js';
import {fail} from '../../core/errors.js';
import type {PooledRelationalSession} from '../../core/pooling.js';
import type {OperationOptions} from '../../core/resources.js';
import type {RelationalSession} from '../../models/relational.js';

const MAX_DIAGNOSTIC_OFFSET=1_000_000;

export interface MysqlDiagnosticPageOptions extends OperationOptions {
  /** Page size, 1–256, default 64. */
  readonly limit?:number;
  /** Zero-based offset, 0–1,000,000, default 0. */
  readonly offset?:number;
}

export interface MysqlDiagnostic {
  readonly level:'Error'|'Warning'|'Note';
  readonly code:number;
}

export interface MysqlDiagnosticPage {
  /** Exact server count, including conditions beyond the retained message limit. */
  readonly totalConditions:number|bigint;
  readonly conditions:readonly MysqlDiagnostic[];
  /** Null when the server does not retain more condition rows. */
  readonly nextOffset:number|null;
}

export const mysqlReadDiagnostics=Symbol('MySQL session diagnostics');
export interface MysqlDiagnosticsSession {
  [mysqlReadDiagnostics](limit:number,offset:number,options:OperationOptions):Promise<MysqlDiagnosticPage>;
}

/** Read the current session's native diagnostics without returning message text. */
export async function readMysqlDiagnostics(
  session:RelationalSession|PooledRelationalSession,options:MysqlDiagnosticPageOptions={}
):Promise<MysqlDiagnosticPage>{
  if(!options||typeof options!=='object'||Array.isArray(options))
    throw fail('INVALID_INPUT','Invalid MySQL diagnostic page options');
  const {limit=64,offset=0,signal,timeoutMs}=options;
  if(!Number.isSafeInteger(limit)||limit<1||limit>256||
     !Number.isSafeInteger(offset)||offset<0||offset>MAX_DIAGNOSTIC_OFFSET)
    throw fail('INVALID_INPUT','MySQL diagnostic page bounds exceeded');
  const native=session as typeof session&Partial<MysqlDiagnosticsSession>;
  if(typeof native?.[mysqlReadDiagnostics]!=='function')
    throw fail('UNSUPPORTED_ENGINE','Diagnostics require a native MySQL session');
  return native[mysqlReadDiagnostics](limit,offset,{signal,timeoutMs});
}

function exactCount(value:unknown):value is number|bigint{
  return typeof value==='bigint'?value>=0n&&value<=0xffffffffffffffffn
    :typeof value==='number'&&Number.isSafeInteger(value)&&value>=0;
}

export function diagnosticPage(
  counts:readonly QueryResult[],messages:readonly QueryResult[],limit:number,offset:number
):MysqlDiagnosticPage{
  const countRows=counts[0]?.rowValues;
  const count=countRows?.[0]?.[0];
  const rows=messages[0]?.rowValues;
  if(counts.length!==1||countRows?.length!==1||countRows[0].length!==1||!exactCount(count)||
     messages.length!==1||!rows||rows.length>limit+1||
     (rows.length>0&&offset+rows.length>count))
    throw fail('PROTOCOL_ERROR','Invalid MySQL diagnostic page');
  const conditions:MysqlDiagnostic[]=[];
  for(const row of rows){
    const [levelValue,codeValue]=row;
    const level=Buffer.isBuffer(levelValue)?levelValue.toString('latin1'):levelValue;
    if(row.length!==3||(level!=='Error'&&level!=='Warning'&&level!=='Note')||
       !exactCount(codeValue)||codeValue<1||codeValue>0xffff)
      throw fail('PROTOCOL_ERROR','Invalid MySQL diagnostic condition');
    conditions.push(Object.freeze({level,code:Number(codeValue)}));
  }
  const hasMore=conditions.length>limit;
  if(hasMore&&offset+limit>MAX_DIAGNOSTIC_OFFSET)
    throw fail('RESOURCE_LIMIT','MySQL diagnostic pagination offset exceeds supported limit');
  return Object.freeze({totalConditions:count,conditions:Object.freeze(conditions.slice(0,limit)),
    nextOffset:hasMore?offset+limit:null});
}
