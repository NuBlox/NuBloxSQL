import type {MysqlLongData} from '../vendors/mysql/long-data.js';
import type {MysqlDecimal} from '../vendors/mysql/decimal.js';
import type {MysqlJson} from '../vendors/mysql/json.js';
import type {MysqlDate,MysqlDateTime,MysqlTime} from '../vendors/mysql/temporal-bind.js';
/** Stable public connection and result contracts. */
export type BindValue=null|boolean|string|number|bigint|Uint8Array|MysqlDecimal|MysqlJson|MysqlLongData|MysqlDate|MysqlDateTime|MysqlTime;
export type MysqlSecurity='verified-tls'|'isolated-local';
export interface MysqlTarget {
  engine:'mysql';
  host:string;
  port:number;
  user:string;
  password:string;
  database?:string;
  security:MysqlSecurity;
  ca?:string;
  serverName?:string;
  /** Verified TLS only. Defaults to TLSv1.2. */
  readonly minTlsVersion?:'TLSv1.2'|'TLSv1.3';
  timeoutMs?:number;
  /** Optional per-command wait limit while contending for this session, 100–120000 ms. */
  queueTimeoutMs?:number;
  /** Native prepared handles retained for repeated query(sql,params), 0–16 (default 0). */
  statementCacheSize?:number;
}
export type DatabaseTarget=MysqlTarget;
export interface MysqlColumn {name:string;schema:string|null;table:string|null;originalTable?:string|null;originalName?:string|null;charset:number;length:number;type:number;flags:number;decimals:number;unsigned:boolean;}
/**
 * Result columns remain positional, even when multiple expressions share a name.
 * rows and columnKeys provide collision-free convenience access; rowValues is
 * the lossless ordered representation aligned with columns.
 */
export interface QueryResult {
  rows:Array<Record<string,unknown>>;
  columns:MysqlColumn[];
  columnKeys?:string[];
  rowValues?:unknown[][];
  /** Exact unsigned count; bigint only above Number.MAX_SAFE_INTEGER. */
  affectedRows:number|bigint;
  /** Exact unsigned insert identifier; bigint only above Number.MAX_SAFE_INTEGER. */
  insertId:number|bigint;
  status?:number;
  warnings?:number;
  /** True if this result set is the stored-procedure OUT parameter result. */
  outParameters?:boolean;
}
export interface MysqlTlsInfo {
  /** The protocol negotiated by the physical TLS connection. */
  readonly protocol:string;
  /** The IETF name of the negotiated cipher suite. */
  readonly cipherSuite:string;
}
export interface SessionInfo {
  engine:'mysql';
  model:'relational';
  version:string;
  transport:MysqlSecurity;
  authPlugin:string;
  /** Immutable driver features and negotiated protocol identifiers, not grants or a support guarantee. */
  capabilities:readonly string[];
  /** Authenticated TLS connection details when available from the runtime. */
  readonly tls?:MysqlTlsInfo;
}
