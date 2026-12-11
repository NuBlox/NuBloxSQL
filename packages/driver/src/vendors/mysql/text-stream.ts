import type {MysqlColumn,QueryResult} from '../../core/contracts.js';
import {fail} from '../../core/errors.js';
import type {PooledRelationalSession} from '../../core/pooling.js';
import type {OperationOptions} from '../../core/resources.js';
import type {RelationalSession} from '../../models/relational.js';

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
 * the final MySQL acknowledgement. Use an AbortSignal to stop early.
 * Copy or retain values only as needed by the application.
 */
export async function streamMysqlText(
  session:RelationalSession|PooledRelationalSession,
  sql:string,
  visit:MysqlTextStreamVisitor,
  options:OperationOptions={}
):Promise<MysqlTextStreamSummary>{
  const native=session as (RelationalSession|PooledRelationalSession)&Partial<MysqlTextStreamSession>;
  if(typeof native?.[mysqlTextStream]!=='function')
    throw fail('UNSUPPORTED_ENGINE','Text streaming requires a native MySQL session');
  return native[mysqlTextStream](sql,visit,options);
}
