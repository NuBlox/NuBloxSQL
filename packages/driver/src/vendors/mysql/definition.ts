import {fail} from '../../core/errors.js';
import type {OperationOptions} from '../../core/resources.js';
import type {PooledRelationalSession} from '../../core/pooling.js';
import type {RelationalSession} from '../../models/relational.js';
import {quoteMysqlIdentifier} from './identifiers.js';

const descriptor = {
  database: [2, 1, 'Create Database'],
  table: [2, 1, 'Create Table'],
  view: [4, 1, 'Create View'],
  procedure: [6, 2, 'Create Procedure'],
  function: [6, 2, 'Create Function'],
  trigger: [7, 2, 'SQL Original Statement'],
  event: [7, 3, 'Create Event']
} as const;

export type MysqlObjectIdentity =
  | {readonly kind: 'database'; readonly schema: string}
  | {readonly kind: Exclude<keyof typeof descriptor, 'database'>; readonly schema: string; readonly name: string};

export interface MysqlObjectDefinition {
  readonly object: MysqlObjectIdentity;
  /** Server-returned SHOW CREATE text, or null when MySQL withholds it. */
  readonly definition: string | null;
}

export const mysqlDefinitionRead = Symbol('MySQL object definition read');

/** Read an object definition with the authenticated caller's privileges. */
export async function getMysqlObjectDefinition(
  session: RelationalSession | PooledRelationalSession,
  object: MysqlObjectIdentity,
  options: OperationOptions = {}
): Promise<MysqlObjectDefinition> {
  if (session?.info?.engine !== 'mysql')
    throw fail('UNSUPPORTED_ENGINE','Object definition discovery requires a MySQL session');
  const kind = object?.kind;
  if (!object || typeof object !== 'object' || typeof kind !== 'string' || !Object.hasOwn(descriptor, kind))
    throw fail('INVALID_INPUT','Invalid MySQL definition object kind');
  if (!options || typeof options !== 'object' || Array.isArray(options) ||
      Object.keys(options).some(key => key !== 'signal' && key !== 'timeoutMs'))
    throw fail('INVALID_INPUT','Invalid MySQL definition operation options');
  const {schema} = object;
  let target = quoteMysqlIdentifier(schema);
  let identity: MysqlObjectIdentity;
  if (kind === 'database') {
    identity = {kind, schema};
  } else {
    const name = 'name' in object ? object.name : undefined;
    if (typeof name !== 'string') throw fail('INVALID_INPUT','Invalid MySQL object identifier');
    target += '.' + quoteMysqlIdentifier(name);
    identity = {kind, schema, name};
  }
  const operation = {...options, [mysqlDefinitionRead]: true};
  const result = await session.queryText('SHOW CREATE ' + kind.toUpperCase() + ' ' + target, operation);
  const [width, position, column] = descriptor[kind];
  if (kind === 'table' && result.columns[1]?.name === 'Create View')
    throw fail('INVALID_INPUT','Use the view kind for a MySQL view definition');
  const row = result.rowValues?.[0];
  if (result.rowValues?.length !== 1 || row?.length !== width ||
      result.columns.length !== width || result.columns[position]?.name !== column ||
      typeof row[0] !== 'string' || row[0].length === 0 ||
      (row[position] !== null && (typeof row[position] !== 'string' || row[position].length === 0)))
    throw fail('PROTOCOL_ERROR','Invalid MySQL object definition result');
  return Object.freeze({object: Object.freeze(identity), definition: row[position]});
}
