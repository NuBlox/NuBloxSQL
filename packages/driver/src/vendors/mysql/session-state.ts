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

// Binary expressions bypass character_set_results. Normalize to UTF-8 before
// casting so identifier bytes have the same encoding for every session setting.
const SQL = [
  'SELECT CAST(CONVERT(DATABASE() USING utf8mb4) AS BINARY), @@session.autocommit,',
  'CAST(CONVERT(@@session.transaction_isolation USING utf8mb4) AS BINARY),',
  '@@session.transaction_read_only, CAST(CONVERT(@@session.time_zone USING utf8mb4) AS BINARY),',
  'CAST(CONVERT(@@session.sql_mode USING utf8mb4) AS BINARY),',
  'CAST(CONVERT(@@session.character_set_client USING utf8mb4) AS BINARY),',
  'CAST(CONVERT(@@session.character_set_connection USING utf8mb4) AS BINARY),',
  'CAST(CONVERT(@@session.character_set_results USING utf8mb4) AS BINARY),',
  'CAST(CONVERT(@@session.collation_connection USING utf8mb4) AS BINARY)'
].join(' ');

function snapshotText(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  return undefined;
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

  const schema = snapshotText(row[0]);
  const autocommit = booleanVariable(row[1]);
  const defaultTransactionIsolation = snapshotText(row[2]);
  const defaultTransactionReadOnly = booleanVariable(row[3]);
  const timeZone = snapshotText(row[4]);
  const sqlMode = snapshotText(row[5]);
  const characterSetClient = snapshotText(row[6]);
  const characterSetConnection = snapshotText(row[7]);
  const characterSetResults = snapshotText(row[8]);
  const collationConnection = snapshotText(row[9]);

  if (schema === undefined || schema === '' || autocommit === undefined ||
      !defaultTransactionIsolation || defaultTransactionReadOnly === undefined ||
      !timeZone || typeof sqlMode !== 'string' || !characterSetClient ||
      !characterSetConnection || characterSetResults === undefined || characterSetResults === '' ||
      !collationConnection)
    throw fail('PROTOCOL_ERROR', 'Invalid MySQL session state values');

  return Object.freeze({
    schema, autocommit, inTransaction: (status & 0x0001) !== 0,
    defaultTransactionIsolation, defaultTransactionReadOnly, timeZone, sqlMode,
    characterSetClient, characterSetConnection, characterSetResults, collationConnection
  });
}

const SESSION_COUNTERS = {
  bytesReceived: 'Bytes_received',
  bytesSent: 'Bytes_sent',
  questions: 'Questions',
  preparedStatementsPrepared: 'Com_stmt_prepare',
  preparedStatementsReprepared: 'Com_stmt_reprepare',
  preparedStatementsExecuted: 'Com_stmt_execute',
  preparedStatementsFetched: 'Com_stmt_fetch',
  preparedStatementsClosed: 'Com_stmt_close',
  internalTemporaryTables: 'Created_tmp_tables',
  internalDiskTemporaryTables: 'Created_tmp_disk_tables'
} as const;

/** Exact native session status counters. The read itself can affect the counters. */
export type MysqlSessionCounters = Readonly<Record<keyof typeof SESSION_COUNTERS, bigint>>;

const COUNTER_ENTRIES = Object.entries(SESSION_COUNTERS);
const STATUS_NAMES = new Set<string>(Object.values(SESSION_COUNTERS));
const COUNTERS_SQL = 'SHOW SESSION STATUS WHERE Variable_name IN (' +
  COUNTER_ENTRIES.map(([, name]) => "'" + name + "'").join(', ') + ')';
const MAX_COUNTER = (1n << 64n) - 1n;

function statusText(value: unknown, maximumLength: number): string {
  if (typeof value === 'string' && value.length <= maximumLength) return value;
  if (Buffer.isBuffer(value) && value.length <= maximumLength) return value.toString('latin1');
  return '';
}

/** Observe a fixed set of status counters on the caller's physical connection. */
export async function readMysqlSessionCounters(
  session: RelationalSession | PooledRelationalSession, options?: OperationOptions
): Promise<MysqlSessionCounters> {
  if (session?.info?.engine !== 'mysql')
    throw fail('UNSUPPORTED_ENGINE', 'MySQL session counters require a MySQL session');

  const {rowValues} = await session.queryText(COUNTERS_SQL, options);
  if (rowValues?.length !== STATUS_NAMES.size)
    throw fail('PROTOCOL_ERROR', 'Invalid MySQL session counter count');

  const values = new Map<string, bigint>();
  for (const row of rowValues) {
    if (!Array.isArray(row) || row.length !== 2)
      throw fail('PROTOCOL_ERROR', 'Invalid MySQL session counter row');
    const name = statusText(row[0], 64);
    const decimal = statusText(row[1], 20);
    if (!STATUS_NAMES.has(name) || values.has(name) || !decimal || /[^0-9]/.test(decimal))
      throw fail('PROTOCOL_ERROR', 'Invalid MySQL session counter');
    const value = BigInt(decimal);
    if (value > MAX_COUNTER)
      throw fail('PROTOCOL_ERROR', 'MySQL session counter exceeds unsigned 64-bit range');
    values.set(name, value);
  }
  // Each fixed name occurs exactly once, independently of server row order.
  return Object.freeze(Object.fromEntries(
    COUNTER_ENTRIES.map(([property, name]) => [property, values.get(name)])
  )) as MysqlSessionCounters;
}
