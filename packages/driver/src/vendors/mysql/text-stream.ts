import type {MysqlColumn,QueryResult} from '../../core/contracts.js';
import {fail} from '../../core/errors.js';
import type {PooledRelationalSession} from '../../core/pooling.js';
import type {OperationOptions} from '../../core/resources.js';
import type {RelationalSession,RelationalTransaction} from '../../models/relational.js';

export type MysqlTextStreamEvent =
  | {readonly kind:'metadata'; readonly index:number; readonly columns:readonly Readonly<MysqlColumn>[];
     readonly columnKeys:readonly string[]}
  | {readonly kind:'row'; readonly index:number; readonly values:readonly unknown[];
     readonly row:Readonly<Record<string,unknown>>}
  | {readonly kind:'end'; readonly index:number; readonly complete:boolean;
     readonly status:number; readonly warnings:number; readonly outParameters:boolean}
  | {readonly kind:'ack'; readonly index:number; readonly complete:boolean;
     readonly status:number; readonly warnings:number; readonly affectedRows:QueryResult['affectedRows'];
     readonly insertId:QueryResult['insertId']};

export type MysqlTextStreamVisitor = (event:MysqlTextStreamEvent)=>void|Promise<void>;
export interface MysqlTextStreamSummary {
  readonly resultSets:number;
  readonly rows:number;
}

export const mysqlTextStream = Symbol('MySQL text stream');
export interface MysqlTextStreamSession {
  [mysqlTextStream](sql:string,visit:MysqlTextStreamVisitor,options?:OperationOptions):Promise<MysqlTextStreamSummary>;
}

/**
 * Visit each result of trusted literal SQL in wire order. The visitor is
 * awaited before the next event, and the session is exclusively held until
 * the final MySQL acknowledgement. Managed transactions use their enclosing
 * AbortSignal and deadline.
 * Copy or retain values only as needed by the application.
 */
export function streamMysqlText(
  transaction:RelationalTransaction,
  sql:string,
  visit:MysqlTextStreamVisitor
):Promise<MysqlTextStreamSummary>;
/** Stream trusted literal SQL on a session or pooled lease. */
export function streamMysqlText(
  session:RelationalSession|PooledRelationalSession,
  sql:string,
  visit:MysqlTextStreamVisitor,
  options?:OperationOptions
):Promise<MysqlTextStreamSummary>;
export async function streamMysqlText(
  target:RelationalSession|PooledRelationalSession|RelationalTransaction,
  sql:string,
  visit:MysqlTextStreamVisitor,
  options?:OperationOptions
):Promise<MysqlTextStreamSummary>{
  const native=target as typeof target&Partial<MysqlTextStreamSession>;
  if(typeof native?.[mysqlTextStream]!=='function')
    throw fail('UNSUPPORTED_ENGINE','Text streaming requires a native MySQL session');
  return native[mysqlTextStream](sql,visit,options);
}
