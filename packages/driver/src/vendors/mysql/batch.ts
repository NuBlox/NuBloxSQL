import type {BindValue,QueryResult} from '../../core/contracts.js';
import {DriverError,fail} from '../../core/errors.js';
import type {PooledRelationalSession} from '../../core/pooling.js';
import {operationOptions,type OperationOptions} from '../../core/resources.js';
import type {RelationalSession} from '../../models/relational.js';
import {boundMysqlLongData} from './long-data.js';
import {MysqlMaterializationBudget,mysqlBatchBudget} from './materialization.js';
import {validateExecuteParameters} from './protocol/commands.js';

const MAX_BATCH_ITEMS=64;
const MAX_BATCH_BIND_BYTES=16*1024*1024;

export interface MysqlBatchOptions extends OperationOptions {
  readonly mode:'atomic'|'non-atomic';
}

export type MysqlBatchItem =
  | {readonly index:number;readonly status:'acknowledged';readonly results:readonly QueryResult[]}
  | {readonly index:number;readonly status:'rejected';readonly error:DriverError};

export type MysqlBatchResult = {
  readonly items:readonly MysqlBatchItem[];
  readonly unattempted:number;
} & (
  | {readonly mode:'atomic';readonly outcome:'committed'|'rolled-back'}
  | {readonly mode:'non-atomic';readonly outcome:'completed'|'stopped'}
);

export class MysqlBatchError extends DriverError {
  constructor(
    public readonly cause:DriverError,
    public readonly items:readonly MysqlBatchItem[],
    public readonly inFlightIndex:number|null
  ){
    super(cause.code,cause.message,{vendorCode:cause.vendorCode??undefined,sqlState:cause.sqlState??undefined});
    this.name='MysqlBatchError';
  }
}

/** A bounded sequence of prepared executions on one MySQL session. */
export async function executeMysqlBatch(
  session:RelationalSession|PooledRelationalSession,
  sql:string,
  bindings:readonly (readonly BindValue[])[],
  options:MysqlBatchOptions
):Promise<MysqlBatchResult>{
  if(session?.info?.engine!=='mysql')
    throw fail('UNSUPPORTED_ENGINE','Prepared batches require a MySQL session');
  if(!options||(options.mode!=='atomic'&&options.mode!=='non-atomic'))
    throw fail('INVALID_INPUT','A MySQL batch requires an explicit execution mode');
  const mode=options.mode;
  const {signal:callerSignal,timeoutMs}=operationOptions(options,15_000);
  if(callerSignal?.aborted)throw fail('CANCELLED','MySQL batch cancelled');
  if(typeof sql!=='string'||!sql.trim())
    throw fail('INVALID_INPUT','MySQL batch statement is required');
  if(mode==='atomic'&&!/^(?:INSERT|UPDATE|DELETE|REPLACE)(?=\s)/i.test(sql.trimStart()))
    throw fail('INVALID_INPUT','Atomic MySQL batches require rollback-capable DML');
  if(!Array.isArray(bindings)||bindings.length===0)
    throw fail('INVALID_INPUT','MySQL batch bindings are required');
  if(bindings.length>MAX_BATCH_ITEMS)
    throw fail('RESOURCE_LIMIT','MySQL batch exceeds the item limit');

  let bindBytes=0;
  const parameters:BindValue[][]=[];
  for(let index=0;index<bindings.length;index++){
    const values=bindings[index];
    if(!Array.isArray(values)||(index>0&&values.length!==parameters[0].length))
      throw fail('INVALID_INPUT','MySQL batch rows must have the same number of parameters');
    try{bindBytes+=validateExecuteParameters(values,true);}
    catch(error){
      throw fail(error instanceof RangeError?'RESOURCE_LIMIT':'INVALID_INPUT','Invalid MySQL batch parameters');
    }
    // The execute packet excludes streamed bodies. Charge their declared
    // lengths to the batch before preparing a statement or starting a source.
    for(const value of values)bindBytes+=boundMysqlLongData(value)?.byteLength??0;
    if(bindBytes>MAX_BATCH_BIND_BYTES)throw fail('RESOURCE_LIMIT','MySQL batch exceeds the input byte limit');
    const snapshot:BindValue[]=[];
    for(let parameter=0;parameter<values.length;parameter++){
      const value=values[parameter];
      snapshot.push(value instanceof Uint8Array?Buffer.from(value):value);
    }
    parameters.push(snapshot);
  }

  const timeout=fail('TIMEOUT','MySQL batch deadline expired');
  const deadline=new AbortController();
  const signal=callerSignal?AbortSignal.any([callerSignal,deadline.signal]):deadline.signal;
  const timer=setTimeout(()=>deadline.abort(timeout),timeoutMs);
  const budget=new MysqlMaterializationBudget();
  const op={signal,timeoutMs,[mysqlBatchBudget]:budget};
  const items:MysqlBatchItem[]=[];
  let inFlightIndex:number|null=null;
  const executeItems=async(run:(values:readonly BindValue[])=>Promise<QueryResult[]>):Promise<boolean>=>{
    for(let index=0;index<parameters.length;index++){
      if(signal.aborted)throw signal.reason===timeout?timeout:fail('CANCELLED','MySQL batch cancelled');
      inFlightIndex=index;
      try{
        const previousBytes=budget.estimatedBytes;
        const results=await run(parameters[index]);
        // Structurally compatible session wrappers may supply their own
        // result objects. Account for those when native decoding charged none.
        if(budget.estimatedBytes===previousBytes){
          for(const result of results){
            budget.columns(result.columns,result.columnKeys??[]);
            for(const row of result.rowValues??[]){
              budget.beforeRow(result.columns.length);
              budget.decoded(row);
            }
          }
        }
        items.push(Object.freeze({index,status:'acknowledged',results:Object.freeze(results)}));
        inFlightIndex=null;
      }catch(error){
        // Native execution can retire the connection after a streamed SQL
        // error. Without a live session, atomic mode cannot confirm rollback.
        if(!(error instanceof DriverError)||error.code!=='DATABASE_ERROR'||session.closed)throw error;
        items.push(Object.freeze({index,status:'rejected',error}));
        inFlightIndex=null;
        return false;
      }
    }
    return true;
  };
  const report=()=>({items:Object.freeze(items.slice()),unattempted:parameters.length-items.length});
  try{
    if(mode==='atomic'){
      const rejected=Symbol('MySQL batch requires rollback');
      try{
        await session.transaction(async tx=>{
          if(!await executeItems(values=>tx.queryResults(sql,values)))throw rejected;
        },op);
      }catch(error){
        if(error!==rejected)throw error;
        if(session.closed)
          throw fail('TRANSACTION_OUTCOME_UNKNOWN','MySQL batch could not confirm rollback');
        return {mode,outcome:'rolled-back',...report()};
      }
      return {mode,outcome:'committed',...report()};
    }

    const statement=await session.prepare(sql,op);
    let completed=false;
    try{
      if(statement.parameterCount!==parameters[0].length)
        throw fail('INVALID_INPUT','MySQL batch parameter count does not match the prepared statement');
      const success=await executeItems(values=>statement.executeResults(values,op));
      completed=true;
      return {mode,outcome:success?'completed':'stopped',...report()};
    }finally{
      try{await statement.close();}
      catch(error){if(completed)throw error;}
    }
  }catch(error){
    if(!(error instanceof DriverError))throw error;
    const cause=error.code==='CANCELLED'&&signal.reason===timeout?timeout:error;
    if(!items.length&&inFlightIndex===null)throw cause;
    throw new MysqlBatchError(cause,Object.freeze(items.slice()),inFlightIndex);
  }finally{clearTimeout(timer);}
}
