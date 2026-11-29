import {fail} from '../../core/errors.js';
import type {PooledRelationalSession} from '../../core/pooling.js';
import type {OperationOptions} from '../../core/resources.js';
import type {RelationalSession} from '../../models/relational.js';

export interface MysqlSessionState {
  readonly schema: string | null;
  readonly autocommit: boolean;
  /** Server transaction status returned by the snapshot statement. */
  readonly inTransaction: boolean;
  /** Session default, which may differ from a one-transaction override. */
  readonly defaultTransactionIsolation: string;
  readonly defaultTransactionReadOnly: boolean;
  readonly timeZone: string;
  /** Server-reported comma-separated SQL modes, with an empty string for none. */
  readonly sqlMode: string;
  readonly characterSetClient: string;
  readonly characterSetConnection: string;
  readonly characterSetResults: string | null;
  readonly collationConnection: string;
}

const SQL = [
  'SELECT DATABASE(), @@session.autocommit, @@session.transaction_isolation,',
  '@@session.transaction_read_only, @@session.time_zone, @@session.sql_mode,',
  '@@session.character_set_client, @@session.character_set_connection,',
  '@@session.character_set_results, @@session.collation_connection'
].join(' ');

function text(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function booleanVariable(value: unknown): boolean | undefined {
  if (value === 1 || value === 1n) return true;
  if (value === 0 || value === 0n) return false;
  return undefined;
}

/** Observe current state using a single prepared read on the caller's actual connection. */
export async function readMysqlSessionState(
  session: RelationalSession | PooledRelationalSession,
  options?: OperationOptions
): Promise<MysqlSessionState> {
  if (session?.info?.engine !== 'mysql')
    throw fail('UNSUPPORTED_ENGINE', 'MySQL session state requires a MySQL session');

  const {rowValues, status} = await session.query(SQL, [], options);
  const row = rowValues?.[0];
  if (rowValues?.length !== 1 || !Array.isArray(row) || row.length !== 10 ||
      typeof status !== 'number' || !Number.isInteger(status) || status < 0 || status > 0xffff)
    throw fail('PROTOCOL_ERROR', 'Invalid MySQL session state result');

  const [schema, autocommitValue, defaultTransactionIsolation, readOnlyValue, timeZone, sqlMode,
    characterSetClient, characterSetConnection, characterSetResults, collationConnection] = row;
  const autocommit = booleanVariable(autocommitValue);
  const defaultTransactionReadOnly = booleanVariable(readOnlyValue);
  if ((schema !== null && !text(schema)) || autocommit === undefined ||
      !text(defaultTransactionIsolation) || defaultTransactionReadOnly === undefined ||
      !text(timeZone) || typeof sqlMode !== 'string' || !text(characterSetClient) ||
      !text(characterSetConnection) || (characterSetResults !== null && !text(characterSetResults)) ||
      !text(collationConnection))
    throw fail('PROTOCOL_ERROR', 'Invalid MySQL session state values');

  return Object.freeze({
    schema, autocommit, inTransaction: (status & 0x0001) !== 0,
    defaultTransactionIsolation, defaultTransactionReadOnly, timeZone, sqlMode,
    characterSetClient, characterSetConnection, characterSetResults, collationConnection
  });
}
