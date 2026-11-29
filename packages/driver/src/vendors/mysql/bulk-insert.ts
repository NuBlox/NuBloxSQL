import type {BindValue, QueryResult} from '../../core/contracts.js';
import {fail} from '../../core/errors.js';
import type {PooledRelationalSession} from '../../core/pooling.js';
import {MAX_PARAMETERS, type OperationOptions} from '../../core/resources.js';
import type {RelationalSession, RelationalTransaction} from '../../models/relational.js';

export interface MysqlInsertTarget {
  readonly schema?: string;
  readonly table: string;
  readonly columns: readonly string[];
}

function identifier(name: string): string {
  // MySQL table and column identifiers are limited to 64 BMP characters.
  if (typeof name !== 'string' || name.length < 1 || name.length > 64 ||
      /[\u0000\uD800-\uDFFF]/.test(name) || name.endsWith(' '))
    throw fail('INVALID_INPUT', 'Invalid MySQL bulk insert identifier');
  return '`' + name.replaceAll('`', '``') + '`';
}

export function insertMysqlRows(
  session: RelationalSession | PooledRelationalSession,
  target: MysqlInsertTarget,
  rows: readonly (readonly BindValue[])[],
  options?: OperationOptions
): Promise<QueryResult>;
export function insertMysqlRows(
  transaction: RelationalTransaction,
  target: MysqlInsertTarget,
  rows: readonly (readonly BindValue[])[]
): Promise<QueryResult>;

/** Insert one bounded batch through a single native prepared INSERT. */
export async function insertMysqlRows(
  executor: RelationalSession | PooledRelationalSession | RelationalTransaction,
  target: MysqlInsertTarget,
  rows: readonly (readonly BindValue[])[],
  options?: OperationOptions
): Promise<QueryResult> {
  if (!executor || typeof executor.query !== 'function')
    throw fail('INVALID_INPUT', 'MySQL bulk insert requires a query executor');
  if ('info' in executor && executor.info.engine !== 'mysql')
    throw fail('UNSUPPORTED_ENGINE', 'MySQL bulk insert requires a MySQL session');
  if (!('info' in executor) && options !== undefined)
    throw fail('INVALID_INPUT', 'Set operation options on the managed MySQL transaction');

  if (!target || typeof target !== 'object' || !Array.isArray(target.columns) ||
      target.columns.length === 0 || !Array.isArray(rows) || rows.length === 0)
    throw fail('INVALID_INPUT', 'MySQL bulk insert requires columns and rows');

  const width = target.columns.length;
  const rowCount = rows.length;
  if (rowCount > Math.floor(MAX_PARAMETERS / width))
    throw fail('RESOURCE_LIMIT', 'MySQL bulk insert exceeds the prepared parameter limit');

  const table = identifier(target.table);
  const qualifiedTable = target.schema === undefined ? table : identifier(target.schema) + '.' + table;
  const columns: string[] = [];
  for (let column = 0; column < width; column++) columns.push(identifier(target.columns[column]));
  const values: BindValue[] = [];
  for (let index = 0; index < rowCount; index++) {
    const row = rows[index];
    if (!Array.isArray(row) || row.length !== width)
      throw fail('INVALID_INPUT', 'MySQL bulk insert row width differs from the column count');
    for (let column = 0; column < width; column++) values.push(row[column]);
  }
  const tuple = '(' + Array<string>(width).fill('?').join(', ') + ')';
  const placeholders = Array<string>(rowCount).fill(tuple).join(', ');
  return executor.query('INSERT INTO ' + qualifiedTable + ' (' + columns.join(', ') + ') VALUES ' + placeholders,
    values, options);
}
