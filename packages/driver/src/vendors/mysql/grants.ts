import {fail} from '../../core/errors.js';
import type {OperationOptions} from '../../core/resources.js';
import type {PooledRelationalSession} from '../../core/pooling.js';
import type {RelationalSession} from '../../models/relational.js';

export const mysqlGrantRead = Symbol('MySQL current grant read');
export const maxMysqlGrantRoles = 256;
const maxMysqlGrantStatements = 1024;

/** Read MySQL's native grants for the current account and its enabled roles. */
export async function readMysqlEffectiveGrants(
  session: RelationalSession | PooledRelationalSession,
  options: OperationOptions = {}
): Promise<readonly string[]> {
  if(session?.info?.engine!=='mysql')
    throw fail('UNSUPPORTED_ENGINE','Grant discovery requires a MySQL session');
  if(!options||typeof options!=='object'||Array.isArray(options)||
     Object.keys(options).some(key=>key!=='signal'&&key!=='timeoutMs'))
    throw fail('INVALID_INPUT','Invalid MySQL grant operation options');
  const operation={...options,[mysqlGrantRead]:true};
  const result=await session.queryText('SHOW GRANTS FOR CURRENT_USER',operation);
  if(result.columns.length!==1||!result.rowValues?.length)
    throw fail('PROTOCOL_ERROR','Invalid MySQL grant result');
  if(result.rowValues.length>maxMysqlGrantStatements)
    throw fail('RESOURCE_LIMIT','MySQL grant result exceeds the statement limit');
  const grants:string[]=[];
  for(const row of result.rowValues){
    if(!Array.isArray(row)||row.length!==1||typeof row[0]!=='string'||
       (!row[0].startsWith('GRANT ')&&!row[0].startsWith('REVOKE ')))
      throw fail('PROTOCOL_ERROR','Invalid MySQL grant statement');
    grants.push(row[0]);
  }
  return Object.freeze(grants.sort());
}
