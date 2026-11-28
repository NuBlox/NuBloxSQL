import {fail} from '../../core/errors.js';
import type {OperationOptions} from '../../core/resources.js';
import type {RelationalSession} from '../../models/relational.js';
import type {PooledRelationalSession} from '../../core/pooling.js';

export interface MysqlSchema {
  readonly name:string;
  readonly defaultCharacterSet:string;
  readonly defaultCollation:string;
}
export interface MysqlSchemaPageOptions extends OperationOptions {
  /** Page size, 1–256, default 64. */
  readonly limit?:number;
  /** Zero-based offset, 0–1,000,000, default 0. */
  readonly offset?:number;
}
export interface MysqlSchemaPage {
  readonly schemas:readonly MysqlSchema[];
  /** Null when the current page has no further visible row. */
  readonly nextOffset:number|null;
}

const SQL='SELECT SCHEMA_NAME, DEFAULT_CHARACTER_SET_NAME, DEFAULT_COLLATION_NAME '+
  'FROM INFORMATION_SCHEMA.SCHEMATA ORDER BY CAST(SCHEMA_NAME AS BINARY) LIMIT ? OFFSET ?';

/** A bounded read of the catalogue visible to this authenticated session.
 * Uses one existing native prepared operation; no privileged connection,
 * automatic retry, state change or snapshot claim. */
export async function listMysqlSchemas(
  session:RelationalSession|PooledRelationalSession,
  options:MysqlSchemaPageOptions={}
):Promise<MysqlSchemaPage>{
  if(!options||typeof options!=='object'||Array.isArray(options))
    throw fail('INVALID_INPUT','Invalid MySQL schema page options');
  const limit=options.limit===undefined?64:options.limit;
  const offset=options.offset===undefined?0:options.offset;
  if(!Number.isSafeInteger(limit)||limit<1||limit>256||
     !Number.isSafeInteger(offset)||offset<0||offset>1_000_000)
    throw fail('INVALID_INPUT','MySQL schema page bounds exceeded');
  if(session?.info?.engine!=='mysql')
    throw fail('UNSUPPORTED_ENGINE','MySQL schema discovery requires a MySQL session');
  const result=await session.query(SQL,[limit+1,offset],
    {signal:options.signal,timeoutMs:options.timeoutMs});
  const rows=result.rowValues;
  if(!Array.isArray(rows)||rows.length>limit+1)
    throw fail('PROTOCOL_ERROR','Invalid MySQL schema catalogue result');
  const schemas:MysqlSchema[]=[];
  const names=new Set<string>();
  for(const row of rows){
    if(!Array.isArray(row)||row.length!==3||
       !row.every(v=>typeof v==='string'&&v.length>0))
      throw fail('PROTOCOL_ERROR','Invalid MySQL schema catalogue row');
    const [name,defaultCharacterSet,defaultCollation]=row as [string,string,string];
    if(names.has(name))throw fail('PROTOCOL_ERROR','Duplicate MySQL schema catalogue name');
    names.add(name);
    schemas.push(Object.freeze({name,defaultCharacterSet,defaultCollation}));
  }
  const hasMore=schemas.length>limit;
  if(hasMore&&offset+limit>1_000_000)
    throw fail('RESOURCE_LIMIT','MySQL schema pagination offset exceeds supported limit');
  return Object.freeze({
    schemas:Object.freeze(schemas.slice(0,limit)),
    nextOffset:hasMore?offset+limit:null
  });
}
