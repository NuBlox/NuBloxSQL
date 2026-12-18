# @nublox/driver — first native MySQL slice

**Experimental — not production qualified.** This is an independently consumable first-party MySQL Classic protocol client. It is not a universal SQL implementation, full SQL:2023 support or a multi-vendor release.

The [public API compatibility gate](../../docs/DRIVER-PUBLIC-API-COMPATIBILITY.md)
locks 23 root exports and compiles a strict TypeScript consumer against
the published declarations in every `release:verify` run. It detects
accidental public API changes for this preview version, but is **not yet
a supported semver or commercial stability guarantee**.

## Example

```js
import {connectDatabase} from '@nublox/driver';
const db = await connectDatabase({
  engine: 'mysql',
  host: '127.0.0.1', port: 3306,
  user: 'myuser', password: process.env.MYSQL_PASSWORD,
  database: 'mydb',
  security: 'verified-tls',
  ca: process.env.MYSQL_CA_PEM,
  serverName: 'localhost'
});
try {
  const result = await db.query('SELECT ? AS label, ? AS amount', ['example', 10]);
  console.log(result.rows);
  await db.transaction(async tx => {
    await tx.query('UPDATE accounts SET amount = amount + ? WHERE id = ?', [5, 1]);
  });
} finally {await db.close();}
```

The `ca` option is a PEM certificate **string**, not a file path. `serverName` specifies the expected certificate identity when it differs from the TCP address. Verified TLS requires a valid certificate and matching server identity. Unencrypted `isolated-local` is restricted to literal `127.0.0.1` or `::1` endpoints and is **not** an appropriate production remote deployment.

Verified-TLS connections default to a minimum of TLS 1.2. Set
`minTlsVersion: 'TLSv1.3'` to require TLS 1.3 or higher on direct connections
and on new connections opened by a pool. A server that only offers TLS 1.2
then fails with `TLS_FAILED`. The pool captures the minimum when it is
created. The option is valid only with `security: 'verified-tls'`.
[MySQL TLS negotiation](https://dev.mysql.com/doc/refman/8.4/en/encrypted-connection-protocols-ciphers.html)

On verified TLS, `session.info.tls` and `lease.info.tls` expose the negotiated
`protocol` and IETF `cipherSuite` from the authenticated physical connection.
The snapshot is immutable and excludes certificate and credential material.
The field is optional and absent on isolated-local connections.
[Node.js TLS socket](https://nodejs.org/docs/latest-v22.x/api/tls.html#tlssocketgetcipher)

Native bound parameters: null, boolean, UTF-8 string, binary Uint8Array, finite number (safe integer or double) and 64-bit bigint. Outbound SQL and bound strings are validated as well-formed UTF-16 before UTF-8 encoding; unpaired JavaScript surrogates fail with `INVALID_INPUT` instead of being silently replaced with U+FFFD. Connection credentials and TLS identity strings receive the same early validation. Native prepared and text-protocol SQL also reject embedded NUL bytes. Values are never interpolated into user SQL. Results are limited to 10,000 rows or 32 MiB of serialized row packets; a single logical MySQL message is capped at 32 MiB. Transactions use the callback-scoped `tx.query` method, not the parent session. Parent-session commands attempted within transaction or cursor callbacks now fail promptly with typed `INVALID_INPUT` rather than deadlocking.

`MysqlJson` accepts serialized JSON and sends its original UTF-8 text as a
native MySQL prepared parameter. The driver checks text encoding and the
prepared command budget. MySQL parses the document and applies its JSON
storage and expression rules. Use `CAST(? AS JSON)` when an expression needs
an explicitly JSON-typed operand, such as an element of `JSON_ARRAY`.

```js
import {MysqlJson} from '@nublox/driver';
await db.query('INSERT INTO documents (body) VALUES (?)', [
  new MysqlJson('{"id":18446744073709551615}')
]);
await db.query('SELECT JSON_ARRAY(CAST(? AS JSON), ?)', [
  new MysqlJson('{"status":null}'), null
]);
```

`new MysqlJson('null')` sends the JSON scalar null. A JavaScript `null`
binding sends SQL NULL. JSON result values still use strings. See the
[MySQL JSON data type](https://dev.mysql.com/doc/refman/8.4/en/json.html)
and [COM_STMT_EXECUTE](https://dev.mysql.com/doc/dev/mysql-server/8.4.13/page_protocol_com_stmt_execute.html).

### Opt-in prepared statement reuse (experimental)

The default `query(sql,parameters)` behaviour still prepares a native
statement, executes it and closes it for each call. For repeated statements,
use `statementCacheSize` on the **connection target**:

```js
const db=await connectDatabase({
  ...target,
  statementCacheSize:8 // exact SQL keys, 0–16, default 0 (disabled)
});
try {
  for(const id of [1,2,3])
    await db.query('SELECT name FROM customers WHERE id = ?',[id]);
}finally {
  await db.close();
}
```

- This is a **connection-local, successful-execution LRU cache** of native
  `COM_STMT_PREPARE` handles. It reuses an existing server statement ID for
  the **identical SQL text** on subsequent `query()` or `queryResults()`
  calls, including operations inside the same managed transaction.
  Parameter values are always bound by `COM_STMT_EXECUTE`; SQL and values
  are **never interpolated**. No SQL normalisation is performed. SQL texts
  longer than **8 KiB UTF-8** bypass the cache and use the ordinary
  prepare/execute/close lifecycle, bounding retained SQL-key bytes to
  **128 KiB per connection** (16 × 8 KiB).
- Up to 16 reusable handles can be retained per native connection.
  Only new SQL texts need the UTF-8 cache-size check. Cache hits refresh
  recency **only after successful execution**, and a sole entry needs
  no reordering.
  When this connection's cache is full, the least-recently-used handle is
  explicitly closed **before preparing** a different SQL text. This prevents
  a temporary extra handle from exceeding a restrictive server-wide
  `max_prepared_stmt_count` quota; other sessions may still exhaust that
  server-wide quota independently. SQL and locally invalid binding values
  are checked **before eviction**: an unsupported value, nonfinite number,
  malformed UTF-16 or oversized outgoing frame cannot displace a healthy
  cached handle. This allocation-free preflight shares the actual native
  encoder's validation rules; packet encoding itself still revalidates.
  Reused cached statements also retain their handle when a binding is
  rejected locally before any command is sent. A new statement's **server-
  reported parameter count** is not known until after preparation; a
  parameter-count mismatch on a cold cache miss may still evict an entry.
  Server SQL errors and other failed executions still retire their handle
  and are never automatically replayed.
  Closed or unusable sockets discard all cache entries.
- The global native connection ceiling of 128 server prepared handles
  includes **both explicit `prepare()` handles and retained implicit cache
  entries**. Explicit handles stay independently owned; when they need
  capacity the implicit cache evicts first. A fully occupied explicit
  statement budget rejects new implicit preparation with `RESOURCE_LIMIT` and
  conservatively retires that session under the existing in-command resource
  limit safety policy.
- **Pool security is unchanged.** `COM_RESET_CONNECTION` at the end of each
  lease revokes every prepared statement. The implicit cache is cleared
  after that reset; SQL statements **never survive a pool lease boundary**,
  even if the underlying TCP connection is reused. Caching benefits
  repeated operations *within* one lease and direct long-lived sessions.
- Native server automatic-reprepare behaviour may be triggered by metadata
  changes; if it fails, the corresponding execution error is returned and
  the cached handle is closed. The driver **does not retry** statements
  automatically after a database error, disconnect, interruption or
  ambiguous transaction outcome. Changing session SQL modes or encodings
  while reusing prepared handles is an application responsibility; prefer
  a fresh session for different execution environments.
- `queryText()`, `prepare()` and native cursors maintain their existing
  separate lifecycle semantics. This cache does not yet offer a production
  performance guarantee; confirm throughput and server-side
  `max_prepared_stmt_count` under your own workload.

See the MySQL server's
[prepared statement cache and automatic reprepare](https://dev.mysql.com/doc/refman/8.4/en/statement-caching.html)
documentation.

### Native Classic protocol fragmentation (experimental)

- MySQL's 4-byte physical-frame header has a 24-bit payload length, capped at **16,777,215 bytes**. Native commands and result rows can span multiple frames; the Driver sends/reassembles these fragments while validating a monotonically incrementing (wrapping) sequence number.
- A logical message whose length is an **exact multiple of 16,777,215 bytes** includes the required final **empty frame**. The fragmentation codec never merges independent result rows.
- Incoming framing uses incremental, bounded subarray accumulation rather than repeatedly concatenating the entire growing receive buffer. Both inbound and outbound logical messages are limited to **32 MiB** for predictable resource use. Over-limit incoming messages cause a fail-closed connection; outbound oversized commands are rejected before writing.
- This is bounded large-packet transport support; the separate native read-only cursor API below provides bounded row-fetching. `query()` still materialises results in memory and caps rows/aggregate row bytes. The callback-owned `withRowStream()` and `streamMysqlText()` interfaces below provide bounded streaming. Server-side `max_allowed_packet` may impose a lower limit.

### Lossless result shape and duplicate SQL aliases

MySQL permits multiple projected expressions with the same name, including joins
that return two `id` columns. JavaScript object keys alone cannot represent
this faithfully. For row-producing queries, NuBloxSQL now exposes:

```js
const result=await db.query('SELECT ? AS id, ? AS id',[12,34]);
result.columns.map(c=>c.name);    // ['id','id'] — original server names
result.columnKeys;                // ['id','id#2'] — unique stable object keys
result.rowValues;                 // [[12n,34n]] — full positional rows
result.rows[0].id;                // 12n
result.rows[0]['id#2'];           // 34n
```

- `columns[i]` and `rowValues[row][i]` always refer to the **same ordinal**; this is the canonical lossless representation. Column metadata also preserves `originalName` and `originalTable`, which are distinct from query aliases.
- `rows` remains a convenient dictionary of values. For duplicate names, the first keeps the original name and later names use `#2`, `#3` etc. Existing aliases (including `id#2`) are reserved so generated names never overwrite them. `columnKeys` gives the exact keys, in column order.
- Every row object has a null prototype. Literal column names such as `__proto__` cannot manipulate object prototypes.
- For statements without row sets (DML/DDL), `rowValues` and `columnKeys` are not present. Existing callers that use unique column names and `result.rows` remain source-compatible.
- The parser validates MySQL ColumnDefinition41 and negotiated result terminators. Multi-result APIs drain supported stored-procedure result sequences, including OUT-parameter identity; single-result APIs reject multiple results after a complete drain. An invalid or unsupported incomplete protocol boundary closes the native session rather than returning partial success.

### Native unparameterized MySQL Text Protocol (experimental)

`queryText(sql, options?)` and `queryTextResults(sql, options?)` send
MySQL's native **COM_QUERY** command, without creating a server-side
prepared statement. These support commands and diagnostics that MySQL
does not permit via `COM_STMT_PREPARE` (for example
`SHOW COUNT(*) WARNINGS`), as well as text-protocol SELECT results
and stored-procedure result sets.

```js
// SQL text is developer-authored and contains no untrusted values.
const count = await db.queryText('SHOW COUNT(*) WARNINGS');
const sets = await db.queryTextResults('CALL nublox_multi_result(41)');
await db.transaction(async tx => {
  const r = await tx.queryText('SELECT 1 AS value');
  console.log(r.rows[0].value);
});
await pool.withConnection(async lease => {
  const r = await lease.queryText('SHOW COUNT(*) WARNINGS');
  console.log(r.rows);
});
```

**Security boundary:** `queryText` deliberately has **no bound-value
argument and no automatic interpolation or escaping**. It sends the
provided SQL bytes verbatim. Only use trusted, application-authored SQL.
For any untrusted input or dynamic *values*, use prepared
`query(sql, parameters)` instead. Do not splice application/user
strings into `queryText`. Identifier quoting, general-purpose SQL
construction and a safe query builder are separate future work.

- The client decodes Classic Text Resultset rows (length-encoded values
  and `0xfb` NULL) using ColumnDefinition41 metadata, preserving numeric
  widths, exact `bigint` and decimal strings, binary `Buffer` values,
  UTF-8 character set validation, collision-free column aliases, and
  literal time/zero-date representations.
- `queryText()` expects exactly one completed result; if multiple
  results occur it drains the response first and then raises
  `UNSUPPORTED_FEATURE`, preserving a healthy session.
  `queryTextResults()` returns the bounded collection of all results.
- The same cumulative ceilings apply to **text and prepared** materialised
  results: 32 MiB wire-response bytes, 10,000 rows, 1,000,000 decoded cells,
  32 result sets and 64 MiB estimated retained memory. Malformed metadata,
  unsafe response boundaries, unexpected LOCAL INFILE requests and
  over-limit responses cause fail-closed session revocation.
- Callback-scoped `tx.queryText` and `tx.queryTextResults` are serialised
  alongside prepared commands. They verify the MySQL server remains inside
  the managed transaction and report `TRANSACTION_OUTCOME_UNKNOWN` if
  SQL implicitly commits or ends it unexpectedly.
- Cancellation, deadlines, verified TLS and pool reset follow the same
  existing contract: in-flight cancellation closes the physical connection.
- CLIENT_MULTI_STATEMENTS and LOCAL INFILE uploads remain disabled.

### Native statement diagnostics

Use `readMysqlDiagnostics(session, options?)` on the same session or active
pool lease immediately after the statement of interest. It returns immutable
error, warning and note codes in server order, the native condition count and
`nextOffset` for another retained page. The count can exceed the number of
conditions available when MySQL's `max_error_count` limits retention.
The count and page share one serialized operation. Finish reading before
other SQL runs on the same connection. The typed page omits MySQL's message text.
[MySQL SHOW WARNINGS](https://dev.mysql.com/doc/refman/8.4/en/show-warnings.html)

### Native session counters

`readMysqlSessionCounters(session, options?)` returns an immutable snapshot
of ten native counters as exact `bigint` values. Take both samples on the
same direct session or current pool lease to observe a workload's change.
MySQL owns the counters and the observation itself can affect questions,
traffic and temporary-table counts. Reconnection or a server reset can
invalidate a prior sample. The query uses a fixed status allowlist.
Prepared-statement counters count requests, including failed requests.
The prepare count also includes server-side reprepares.
[MySQL SHOW STATUS](https://dev.mysql.com/doc/refman/8.4/en/show-status.html)

### Native prepared statement description

`describeMysqlPreparedStatement(session, sql, options?)` returns the
server's initial parameter definitions, result column definitions and warning
count on a direct session or active pool lease. Definitions are immutable
and preserve wire order, including duplicate column aliases. The driver
finishes the native prepare exchange and sends the statement close on the
same connection. Parameters are described as MySQL reports them during
preparation. Actual bound values, schema changes and later procedure results
can affect execution metadata. Use prepared execution to obtain the results.
[MySQL COM_STMT_PREPARE](https://dev.mysql.com/doc/dev/mysql-server/8.4.13/page_protocol_com_stmt_prepare.html) ·
[MySQL COM_STMT_CLOSE](https://dev.mysql.com/doc/dev/mysql-server/8.4.13/page_protocol_com_stmt_close.html)

### Bounded MySQL text streaming (experimental)

Use `streamMysqlText(session, sql, visit, options?)` for a trusted literal
query or read-only procedure whose result is too large to collect as an array.
Check `session.info.capabilities.includes('mysql.text-streaming')` to discover
this driver facility on a direct session or an active pool lease.

```js
import {streamMysqlText} from '@nublox/driver';

const abort = new AbortController();
const {rows} = await pool.withConnection(lease =>
  streamMysqlText(lease, 'CALL nublox_multi_result(41)', async event => {
    if (event.kind === 'row') await writeExportRow(event.values);
  }, {signal: abort.signal})
);
```

The driver awaits each visitor call and holds the native session until the
final result boundary. Events carry a zero-based result index. `metadata`
provides columns and collision-free keys, `row` provides positional and named
values, `end` carries result status and warnings, and `ack` carries command
status and exact affected-row and insert values. `end` and `ack` mark the final
event with `complete`. The summary counts processed rows and all results,
including a procedure's terminal acknowledgement.

The driver bounds each logical packet and decoded row, retains one logical
packet at a time, and limits a query to 32 result sets. Any values the visitor
retains count toward the application's memory use. Preserve the visitor's
awaited scope and use an AbortSignal to stop early. Cancellation and deadlines
close the physical session. A visitor error propagates to the caller and
closes the session if its result boundary is incomplete.

Inside a managed transaction, call `streamMysqlText(tx, sql, visit)` with the
callback's transaction object. The transaction's existing signal and timeout
cover the stream. Await the stream before the transaction callback returns.
Finish each visitor before issuing another command through the transaction or
its owning session. The driver checks the final MySQL status before delivering
the terminal event. If SQL has already ended the managed transaction, the
driver retires the connection and reports `TRANSACTION_OUTCOME_UNKNOWN`.
[MySQL implicit commit rules](https://dev.mysql.com/doc/refman/8.4/en/implicit-commit.html)

### Binary result data fidelity

- Signed/unsigned TINYINT, SMALLINT, MEDIUMINT, INT and BIGINT respect SQL numeric domains; MEDIUMINT remains a four-byte binary wire field with a 24-bit logical range. YEAR accepts 0000 or 1901–2155 regardless of the metadata unsigned flag. BIGINT values are returned as **bigint**, not lossy JavaScript numbers. Both protocols reject non-finite FLOAT/DOUBLE results and text FLOAT overflow; valid text approximations are not re-rounded to binary32.
- The driver independently negotiates advertised CLIENT_SESSION_TRACK and CLIENT_DEPRECATE_EOF, including direct, verified-TLS and pooled connections. It validates tracked authentication, command acknowledgements and replacement result terminators; preparation and ordinary result metadata omit intermediate EOF under the replacement profile. Servers not advertising replacement EOF retain the legacy layout. Tracker records are consumed without logging or applying them to session state. This does not provide complete session tracking or session-aware metadata decoding: legacy EOF omits payloads and server-side tracking configuration is mutable.
- Statement acknowledgements (`affectedRows`, `insertId`) return an exact `number` through `Number.MAX_SAFE_INTEGER` and `bigint` above it, up to the full unsigned 64-bit limit. This is a reviewed preview TypeScript contract widening: narrow with `typeof`, or use `BigInt(result.insertId)` for exact arithmetic. JSON serialization requires an explicit bigint-to-string policy (e.g. `JSON.stringify(result, (_key, value) => typeof value === 'bigint' ? value.toString() : value)`). Never coerce large IDs to number. Existing small values retain their runtime representation.
- DECIMAL/NEWDECIMAL retain exact digits and scale as **strings**, including negative and very large values. Both Classic result decoders validate the original decimal bytes before string conversion; malformed signs, digits, fractional parts, high-bit bytes, whitespace and exponents fail with `PROTOCOL_ERROR`, rather than being silently transformed. This is wire-syntax validation, not a claim of complete metadata-specific domain validation. FLOAT/DOUBLE use JavaScript numbers.
- TEXT and BLOB can share MySQL type codes: the native output collation (63 means binary) differentiates **string** from **Buffer**. VARCHAR/VARBINARY and CHAR/BINARY follow the same rule. BIT and GEOMETRY are raw **Buffer** bytes.
- JSON is returned as a **serialized JSON string**, not implicitly parsed into a JavaScript object, so consumers control number precision and validation.
- DATE, DATETIME, TIMESTAMP and TIME remain **strings** and preserve six-digit fractional seconds where declared. TIME durations may be negative or exceed 24 hours; DATETIME is not assigned an artificial timezone. TIMESTAMP reflects the server session's configured timezone; consumers should set it explicitly when reproducible UTC representation is required. Zero dates and mode-permitted incomplete or invalid calendar dates remain representable as strings. Binary fractions inconsistent with declared precision fail rather than silently losing digits; unknown precision preserves available nonzero microseconds. Text scale is retained exactly as transmitted. Both decoders enforce component bounds (including TIME hours up to 838), without imposing a client-side calendar or timezone policy. Endpoint fractional-domain and server-mode acceptance remain server-controlled.
- UTF-8, strict 7-bit ASCII and MySQL latin1/Windows-1252 (native deterministic 256-byte mapping, including the five documented C1 controls) are supported, alongside a **verified explicit-ID registry** for selected Big5, Shift-JIS/cp932, EUC-KR, GB2312/GBK/GB18030, Central/Eastern European and Middle Eastern collations. Unicode UCS-2, UTF-16 BE/LE and UTF-32 BE are decoded with strict byte alignment and surrogate/scalar checks. Both native prepared (binary) and literal (text) results use the same decoder. The Baltic registry includes all explicit MySQL latin7 and cp1257 collation IDs. The decoder rejects unassigned cp1257 bytes. Unknown collation IDs **fail closed** instead of guessing an encoding; the selected Unicode registry excludes unassigned IDs within the 0900 series, and UTF8MB3 rejects supplementary scalars even when encoded as otherwise valid UTF-8. Charset support remains intentionally selective, not comprehensive. Metadata names preserve leading U+FEFF and use strict decoding. MySQL encodes the `def` catalog marker and identifiers together under UCS-2, UTF-16 BE/LE and UTF-32 BE result settings. The marker identifies those encodings independently of the row-value collation. The single-byte marker uses the UTF-8 path, which also accepts ASCII names under ASCII-compatible encodings. For non-ASCII names under other result settings, use `SET SESSION character_set_results = 'utf8mb4'` on the same session or pool lease before preparing and executing. MySQL converts both names and textual values to that setting. Invalid metadata bytes raise `PROTOCOL_ERROR`. [MySQL connection character sets](https://dev.mysql.com/doc/refman/8.4/en/charset-connection.html)
- Selected multibyte aliases use Node's fatal WHATWG `TextDecoder`; encodings with vendor-specific differences require further cross-version testing and may not map every historical character identically. MySQL 8.4 integration verifies each selected collation ID against the live server's `INFORMATION_SCHEMA.COLLATIONS`, and exercises international text through both native query modes. Binary collation 63 continues to return raw `Buffer` bytes.
- Invalid native type codes, unexpected NULL markers, malformed binary rows and invalid temporal lengths are rejected rather than silently converted. This may terminate the affected session to avoid protocol desynchronisation.

Both MySQL UJIS collations (`ujis_japanese_ci` and `ujis_bin`) decode
native EUC-JP results, including half-width kana, supplementary JIS X 0212
characters and MySQL's private-use mappings. The EUCJPMS collations
(`eucjpms_japanese_ci` and `eucjpms_bin`) preserve the distinct Windows
Japanese punctuation and extension characters. Both encodings reject
invalid sequences and unassigned entries. [MySQL Asian character sets](https://dev.mysql.com/doc/refman/8.4/en/charset-asian-sets.html)

Live MySQL 8.4.11 tests cover exact decimals, signed and unsigned extremes, TEXT/BLOB, JSON, BIT, Unicode text, leap-day dates, negative TIME(6), DATETIME(6) and TIMESTAMP(6), plus text/binary/decimal results over verified TLS.

Supported experimental authentication plugins: `caching_sha2_password` (default MySQL 8.4) and `mysql_native_password` where the server enables it. Unencrypted RSA password exchange, compression, semicolon-delimited multi-statements, cloud IAM, cancellation **without closing the connection**, automated reconnect and non-SQL operations **are not supported**.

### Native MySQL VECTOR values

On MySQL releases that support `VECTOR`, text and prepared results return a
`Buffer` containing the original packed 4-byte float entries. SQL NULL
returns `null`. Bind a `Buffer` or `Uint8Array` to a vector column to send
the same bytes. MySQL validates the target dimensions. See the
[MySQL VECTOR type](https://dev.mysql.com/doc/refman/9.7/en/vector.html).

## Cancellation, deadlines and resource ownership

The public relational session accepts an optional third argument on `query(sql, parameters, options)`, and a second argument on `transaction(callback, options)`:

```js
const controller=new AbortController();
const pending=db.query('SELECT SLEEP(5)',[],{signal:controller.signal,timeoutMs:2000});
// Abort the current command if the result is no longer needed:
controller.abort();
try {await pending;}catch(error) {
  if(error.code!=='CANCELLED')throw error;
}
```

- **Before execution:** an already-aborted or queued-and-cancelled operation fails with `CANCELLED` without sending SQL; the session remains usable.
- **During execution:** cancellation or deadline expiry aborts the native socket, fails with `CANCELLED` or `TIMEOUT`, and marks the session closed. Do **not** reuse that session; create a new verified connection. There is no unverified same-session protocol cancellation or automatic replay.
- **Timeout:** `timeoutMs` must be 100–120,000 ms; it defaults to the connection's timeout. The budget starts when a queued command gets the session. Invalid options reject with `INVALID_INPUT` without affecting the connection.
- **Closing:** `close()` immediately closes the native socket and fails running or queued commands with `CONNECTION_CLOSED`; it does not wait indefinitely for a server command. Calling `close()` again is safe. Shutdown is intentionally immediate rather than promising graceful server-side `COM_QUIT` when work is active.
- **Transactions:** the transaction-level signal and deadline cover the callback. Cancellation during a transaction disconnects rather than claiming a confirmed rollback; the caller must verify the outcome before retrying potentially non-idempotent writes. Normal application callback failures still roll back and leave a healthy connection usable. All `tx.query()` calls are serialised in submission order on the native socket, including callers using `Promise.all`. Parent-session `query`, `prepare`, `transaction`, `withCursor`, or another prepared-statement operation from the **same active callback** rejects with `INVALID_INPUT` instead of waiting on its own lock. Other callers outside the callback still queue normally. Transaction handles cannot be invoked from a different asynchronous context.
- **Scope:** AbortSignal stops database I/O; it cannot forcibly terminate unrelated user JavaScript already running inside a transaction callback.

**Controlled transaction completion:** NuBloxSQL now sends `COMMIT AND NO CHAIN NO RELEASE` and `ROLLBACK AND NO CHAIN NO RELEASE` rather than relying on session defaults. This overrides MySQL's `completion_type=CHAIN` or `completion_type=RELEASE` settings without changing them, so a successfully acknowledged managed transaction does not silently start another transaction or close the connection. The driver also validates the server's `SERVER_STATUS_IN_TRANS` status after `START TRANSACTION`, `COMMIT` and `ROLLBACK`. Missing or contradictory status closes the session; a completion-state mismatch reports `TRANSACTION_OUTCOME_UNKNOWN`. These checks remain conservative and cannot resolve missing acknowledgements or implicit commits within user SQL. See [MySQL transaction completion syntax](https://dev.mysql.com/doc/refman/8.4/en/commit.html).

**Detached transaction work:** Every `tx.query()` and `tx.queryResults()` promise must be awaited before the transaction callback exits. If the callback returns or throws while scoped work is unfinished, the transaction rejects with `TRANSACTION_OUTCOME_UNKNOWN`, the native socket is irrevocably closed, and no automatic COMMIT, ROLLBACK acknowledgement, or SQL replay is claimed. A detached command settling *after* callback exit also rejects with `TRANSACTION_OUTCOME_UNKNOWN` rather than reporting a misleading successful write or ordinary SQL error. Reconcile any potentially executed writes using a separate authenticated connection before considering a retry. Fully awaited operations and confirmed normal rollbacks retain their existing behaviour.

**Managed MySQL transaction boundaries:** After each successfully decoded `tx.query()` or `tx.queryResults()`, the driver checks the final MySQL Classic server status for `SERVER_STATUS_IN_TRANS`. If the server has left the transaction before NuBloxSQL's own `COMMIT`, the connection is revoked and the operation fails as `TRANSACTION_OUTCOME_UNKNOWN`, not as a confirmed rollback or commit. A prior `INSERT` may already be durable. This guard detects completed statements that unexpectedly end the transaction, including most DDL implicit commits and explicit `COMMIT`; it cannot undo an implicit commit or promise to detect a server-side commit followed by a new transaction. After a recoverable SQL error inside the transaction, the driver also sends one native `COM_PING` on the same authenticated socket to verify the transaction remains active; if the server reports that the transaction ended, or the check fails, it returns `TRANSACTION_OUTCOME_UNKNOWN` and discards the connection. This also covers failed DDL that committed earlier writes before returning an error. Ordinary errors that leave the transaction active still preserve their original `DATABASE_ERROR` and allow normal rollback. The probe is not a proof of atomicity if the server ended one transaction and began another within a stored routine. **Do not run DDL, transaction control, implicit-commit administrative statements, or stored procedures that alter transaction boundaries inside a managed transaction.** Use transactional tables and explicitly reconcile uncertain writes from an independent session before any retry. See [MySQL's official implicit-commit rules](https://dev.mysql.com/doc/refman/8.4/en/implicit-commit.html).

The CI suite verifies these states using real MySQL 8.4.11 instances, including TLS-connected cancellation and a fresh authenticated reconnection. Advanced pooling policies, server-side kill/cancel, and independent per-query cancellation inside transactions are outside the current release scope.

**Cursor cleanup error precedence:** If cursor work or its application callback fails and the subsequent native `COM_STMT_CLOSE` also fails, NuBloxSQL preserves the initial error—including an ordinary application `Error`—while permanently revoking the native session. An otherwise successful cursor whose close fails still rejects with the cleanup error. The pool replaces the unsafe connection without retrying SQL. This does not establish rollback of partially completed cursor operations.

## Deterministic native protocol fault injection

MySQL Classic frame corruption and network termination are distinct outcomes:

- An unexpected physical-frame sequence or malformed Classic packet framing
  reports `PROTOCOL_ERROR` and closes the physical connection. Incoming
  logical-message or queued-message safety limits continue to report
  `RESOURCE_LIMIT`. Both are terminal for the affected socket: queued work
  is rejected, prepared handles are invalidated and the pool discards it.
- A transport that ends halfway through a header, payload, prepared response,
  or large bound-parameter upload reports `CONNECTION_CLOSED`. There is no
  assumption that a non-idempotent command failed to execute, and **no
  automatic SQL replay**. The existing uncertain-commit rules below still
  take precedence for a lost `COMMIT` acknowledgement.
- `RESOURCE_LIMIT`, `CANCELLED` and `TIMEOUT` retain their specific codes;
  the connection can still be discarded independently of error reporting.

`packages/driver/tests/fixtures/mysql-fault-proxy.mjs` is a **test-only**
loopback TCP proxy that damages a selected authenticated MySQL reply or cuts
a large outbound command. It is not a production proxy or public API.
The pinned MySQL 8.4.11 tests verify corrupted frame sequences, partial
headers and bodies, interrupted 17 MB uploads and 24 pooled borrowers
recovering after a single injected failure. Raw SQL and credentials are not
logged by the fault proxy. Verified TLS remains qualified independently via
real authenticated transport interruption and transaction-outcome tests.

## Deterministic fault-matrix qualification

The native transport tests now exercise incomplete frame headers, truncated
payloads, missing exact-frame terminators, and aggregate receive queue
pressure. A queue of individually valid messages is capped at **32 MiB in
total** while unread, not merely 32 MiB per message. Excess queued bytes
raise `RESOURCE_LIMIT`, invalidate the stream and release buffered fragments.

Live MySQL 8.4 exercises a paused large-result read that loses its physical
socket and then verifies a separate connection succeeds, plus 36 concurrent
pool callbacks with deliberate application failures. The tests prove bounded
recovery and no callback replay in those conditions; they do not yet prove
server-process crash recovery, adversarial network partitions or overnight
fault-soak reliability.

## Transport fault handling and uncertain commit outcomes (experimental)

Native transport failures are terminal for a physical MySQL session. A TCP
`error`, half-close (`end`) or full `close`, including while **idle**,
immediately closes the session, invalidates its native prepared statement
handles and rejects queued commands. Pool borrowing never reuses a stale
physical connection. An active read interrupted by a lost transport rejects
with `CONNECTION_CLOSED`, not an arbitrary unhandled low-level socket error.

An interrupted transaction has two materially different outcomes:

- A regular application error while a valid transaction is active triggers
  an explicit `ROLLBACK` and leaves the session usable if the server
  acknowledges it. Loss of the connection **before a COMMIT request** cannot
  establish that any prior **non-transactional** statement was undone.
- After the driver begins sending `COMMIT`, a lost or invalid acknowledgement
  produces `TRANSACTION_OUTCOME_UNKNOWN`, destroys the socket and forbids
  automatic replay. The database might have made the transaction durable,
  rolled it back, or be recovering. The application must reconcile using
  business identifiers/idempotency keys and authoritative database state
  before making any retry decision. This error is intentionally conservative
  even if the connection was explicitly closed while the commit was pending.

The active-operation cancellation and deadline machinery still uses
`CANCELLED` and `TIMEOUT` before the COMMIT phase. Once COMMIT starts,
the specific outcome-unknown code takes precedence, including when the socket
is closed or a deadline fires before acknowledgement. No transparent retry
of SQL, committed writes, procedures, or transaction callbacks is performed.

Live MySQL 8.4.11 fault tests destroy authenticated TCP sockets while idle
and during reads, drop the transport immediately after a real `COMMIT` frame,
and verify pool replacement and prepared-handle invalidation. Verified TLS
tests exercise the same state transitions. Fault injection is confined to
tests; raw sockets are not part of the public API. This is not a substitute
for full process-crash, failover, partition, or durability certification.

## Native prepared stored-procedure result sets (experimental)

MySQL 8.4 stored procedures may return multiple result sets plus a final status,
and prepared `CALL` can additionally return an OUT-parameter set. NuBloxSQL
negotiates `CLIENT_MULTI_RESULTS` and `CLIENT_PS_MULTI_RESULTS` but **never
enables CLIENT_MULTI_STATEMENTS**. This means semicolon-separated SQL
statements are not implicitly enabled.

```js
const sets=await db.queryResults('CALL nublox_multi_result(?)',[41]);
for(const result of sets){
  console.log(result.rows,result.columns,result.status,result.outParameters);
}

const statement=await db.prepare('CALL nublox_multi_result(?)');
try{
  const again=await statement.executeResults([42]);
}finally{await statement.close();}
```

- `queryResults(sql, params?, options?)` returns an ordered `QueryResult[]`,
  including the **final status-only OK result** from a stored procedure.
  A normal SELECT or DML produces an array with one result.
- `prepared.executeResults(params?, options?)` preserves reusable server-side
  prepared-statement ownership. `tx.queryResults(...)` serializes in order
  with `tx.query(...)`; pooled leases provide `queryResults(...)` and
  prepared `executeResults(...)` while active.
- Each result preserves its original ordered `columns`, collision-free
  `columnKeys`, `rows`, `rowValues`, `status` and `warnings`.
  `outParameters===true` identifies a set MySQL marks with
  `SERVER_PS_OUT_PARAMS`.
- The existing `query()` and `prepared.execute()` intentionally remain
  **single-result** APIs. When used for a multi-result CALL, they **drain every
  result before rejecting with `UNSUPPORTED_FEATURE`**, preserving protocol
  synchronisation. Use the explicit plural methods for procedures.
- **Hard limits** apply across the complete execution: at most **32 result
  sets** (including status), **10,000 combined rows**, and **32 MiB combined
  row packet bytes**. An over-limit or malformed stream destroys the
  connection rather than returning incomplete results or reusing an
  unsynchronised socket. These APIs materialize bounded results in memory;
  server-cursor streaming remains a separate read-only API.
- Stored-procedure tests use the fixed SQL fixtures in
  `tests/fixtures/multi-results.sql`. The MySQL 8.4.11 CI jobs install them
  for normal and verified-TLS protocol qualification.

## Backpressure-aware Node.js row streams (experimental)

`withRowStream()` adds a callback-owned **Node.js object-mode Readable**
for large, read-only MySQL results, backed by the independently implemented
native prepared-statement cursor. It does **not** call `query()` or buffer the
complete result: each downstream read advances the cursor only when demanded.

```js
import {connectDatabase} from '@nublox/driver';
import {Writable} from 'node:stream';
import {pipeline} from 'node:stream/promises';

const db=await connectDatabase(target);
try {
  const rowCount=await db.withRowStream(
    'SELECT id, payload FROM events WHERE id > ? ORDER BY id',
    [0],
    async rows=>{
      console.log(rows.columnKeys); // ['id','payload']
      let processed=0;
      await pipeline(rows,new Writable({
        objectMode:true,
        async write({row,values},_encoding,done){
          try {
            // Await any downstream I/O in your own application.
            await processEvent(row.id,values[1]);
            processed++;
            done();
          }catch(error){done(error);}
        }
      }));
      return processed;
    },
    {fetchSize:32,highWaterMark:2,timeoutMs:30000}
  );
  console.log({rowCount});
} finally {await db.close();}
```

- The `Readable` exposes `columns`, collision-free `columnKeys`, and
  forward-only `{row,values}` items. Positional values remain lossless.
  `fetchSize` (1–256, default 64) bounds each native `COM_STMT_FETCH`
  batch. `highWaterMark` (1–32, default 8) bounds queued Node object-mode
  rows **separately**. Object-mode limits count rows, not their bytes.
- Use `for await...of`, `pipeline`, or a standard Node `Writable`.
  A slow consumer applies backpressure; no uncontrolled prefetch into a
  query-wide result array. The underlying server may still materialise
  cursor results internally and individual native rows remain subject to
  the existing packet and fetch-batch safety limits.
- **Ownership is explicit.** The stream must be consumed or processed
  inside `withRowStream`'s awaited callback. At callback exit it is
  destroyed and its native prepared statement is closed, including after
  early `break` or an application exception. Do not let it escape or start
  detached `pipeline` tasks; unfinished native fetches revoke the
  connection rather than silently returning a contaminated lease.
- Pooled clients call
  `pool.withConnection(async lease=>lease.withRowStream(...))`.
  No other command on the same connection may run inside the stream
  callback. `AbortSignal`/timeout interruption closes that native session;
  the driver never automatically replays an ambiguous operation.
- This is deliberately **cursor-backed SELECT streaming**, not a general
  unbuffered `COM_QUERY` result API or a replacement for full
  multi-result/bulk-transfer support. MySQL cursor constraints and server
  temporary-table materialisation can affect workload performance.

## Bounded native read-only cursors (experimental)

`withCursor(sql, params, callback, options?)` uses the MySQL Classic
`COM_STMT_EXECUTE` read-only cursor flag followed by `COM_STMT_FETCH`, not
client-side pagination or `LIMIT/OFFSET`. Each fetch holds at most 1–256
decoded rows in memory (default: 64), and the overall cursor is forward-only.

```js
await db.withCursor(
  'SELECT id, name FROM customers ORDER BY id',[],
  async cursor=>{
    for await(const {row,values} of cursor){
      console.log(row.id,row.name); // values preserves duplicate-name ordinals
      if(row.id===100n)break;       // early exit closes the server statement
    }
  },
  {fetchSize:64,timeoutMs:30000}
);
```

- Callback lifetime is **exclusive**: no other command on the same native connection runs until the callback exits and the statement closes. Always `await` cursor fetches; parent-session `query`, `prepare`, `transaction`, `withCursor` or prepared-statement execute/close attempted from the active callback reject with `INVALID_INPUT` rather than waiting on their own lock. `session.close()` is an immediate destructive shutdown and should not be used as nested cursor control.
- Each native fetch batch independently enforces the existing 32 MiB row-wire budget, 1,000,000-cell ceiling and 64 MiB estimated materialization budget (including retained metadata and decoded values). This is an operational estimate, not a V8 heap quota or total-process memory guarantee. Consumed iterator rows are released promptly; the total streamed result is not subject to the buffered-query row/cell/byte ceiling. Application-retained rows and Node stream queues have separate lifetimes. An incomplete fetch exceeding a limit revokes the physical session even if the callback catches the iterator error.
- The cursor exposes `columns`, collision-free `columnKeys`, `closed`, and `AsyncIterableIterator<{row,values}>`. The iterator's `values` remains aligned with `columns`, even for duplicate aliases.
- Each `COM_STMT_FETCH` response is bounded to the requested fetch size and a 32 MiB message budget. The callback returns before the next fetch; there is no unbounded application-side queue. A single individual row may still use up to the configured message limit.
- At the end of iteration, early `break`, callback error or completion, NuBloxSQL sends `COM_STMT_CLOSE` to release the server cursor. Unawaited fetches cause the connection to be discarded to prevent reuse of an uncertain protocol state.
- `AbortSignal` and `timeoutMs` apply to the **entire cursor callback**, not per fetch, using the existing session cancellation contract. An active cancellation or timeout discards the connection; there is no automatic retry or claim of completed transaction rollback.
- Pool callers use `pool.withConnection(async session => session.withCursor(...))`: the callback-scoped lease remains owned until the cursor is closed and the session is reset for reuse.
- Only simple forward-only read-only MySQL prepared cursor result sets are qualified. MySQL may decline to open a cursor for some SQL; NuBloxSQL reports `UNSUPPORTED_FEATURE` and does not silently materialise that result as a fallback. If metadata does not confirm a server cursor, the physical connection is retired before statement cleanup because ordinary rows may still arrive. A malformed or continuing initial OK also retires the connection. The pool must replace it; no SQL is replayed. More comprehensive performance benchmarks, multi-results, resumability and transaction-integrated cursor orchestration remain future work.

## Reusable server-prepared statements (experimental)

```js
const statement=await db.prepare('SELECT ? AS value');
try{
  const first=await statement.execute([10]);
  const second=await statement.execute([20]);
  console.log(first.rows,second.rows);
} finally {
  await statement.close();
}
```

- `prepare(sql, options?)` uses MySQL's native `COM_STMT_PREPARE` exactly once, exposing `parameterCount` and returning a connection-owned `RelationalPreparedStatement`. Every `execute(parameters?, options?)` sends a native `COM_STMT_EXECUTE` with fresh bound values and supports the same cancellation/deadline rules as `query()`.
- `close()` sends native `COM_STMT_CLOSE` and is idempotent. A closed statement cannot execute. Closing a connection or resetting it for pooled reuse invalidates **all** outstanding statement handles. Statement handles cannot be transported to another connection.
- `query()` remains the one-shot convenience API and prepares/executes/closes on every call. Use `prepare()` when you intend to execute the same statement repeatedly.
- Each connection permits at most **128 simultaneously open reusable statements**. Explicitly close them to reclaim server resources; there is no implicit LRU cache, cross-connection cache or cross-connection prepared statement reuse.
- In `pool.withConnection()`, a borrowed statement must be prepared, used and (where practical) closed **inside its callback**. Escaped statement wrappers are revoked when the lease ends. The MySQL pool reset also frees server-side prepared state before lending the connection again.
- Invalid parameter counts and unsupported bound values are rejected without sending SQL. The native prepared-command encoder now preflights the **complete** wire size—including type metadata, null bitmap and UTF-8/BLOB length prefixes—before converting or copying bound values. An individual oversized value or a combination of individually valid values that exceeds the 32 MiB command ceiling is rejected as `INVALID_INPUT` without allocating rejected payloads or sending SQL; the authenticated session and statement remain usable. Valid messages at the exact limit preserve their existing Classic wire format. This is a bound on a single encoded command, not a per-connection or process-wide memory quota. Server-side query errors retain their typed native error metadata. During an interrupted execution the connection and all its statements are invalidated; there is no automatic replay.

## Bounded native connection pools (experimental)

```js
import {createDatabasePool} from '@nublox/driver';

const pool=createDatabasePool({
  engine:'mysql',host:'127.0.0.1',port:3306,
  user:'myuser',password:process.env.MYSQL_PASSWORD,
  database:'mydb',security:'verified-tls',
  ca:process.env.MYSQL_CA_PEM,serverName:'localhost'
},{maxConnections:4,maxPendingAcquisitions:16,acquireTimeoutMs:5000,idleTimeoutMs:60000,healthCheckTimeoutMs:1500});

try {
  const rows=await pool.withConnection(async session=>{
    const result=await session.query('SELECT ? AS value',[42]);
    return result.rows;
  });
  console.log(rows);
} finally {
  await pool.close();
}
```

- `createDatabasePool` connects on demand and holds at most 1–32 native connections. `acquireTimeoutMs` (100–120,000 ms) bounds the queue and dial. `healthCheckTimeoutMs` bounds the checkout probe separately.
- Set `maxPendingAcquisitions` (1–1,024, default 1,024) to limit how many checkouts can wait for capacity. A checkout that would exceed the queue limit rejects immediately with `RESOURCE_LIMIT`. Active leases, connection attempts and health probes use physical slots and are outside this queue count. Accepted waiters keep their FIFO order, and cancelling a queued checkout frees its queue place immediately.
- Pass `{signal}` as the second argument to `pool.withConnection(work, {signal})` to cancel a queued checkout, its physical connection attempt, or its health probe. A cancelled checkout rejects with `CANCELLED` before calling `work`. Once the callback begins, query and transaction options control application SQL.
- `withConnection` is an **exclusive callback lease**, not a raw connection checkout. A lease must not escape the callback; using it after completion throws `CONNECTION_CLOSED`. The callback **must await all started operations**. A callback that returns while leased operations are still pending now **rejects with `CONNECTION_CLOSED`** and a warning that SQL effects may be unknown; it must never report a misleading successful result. The native session is discarded without replay or reuse. An application callback error is preserved and also causes the native connection to be discarded. Calling `pool.withConnection()` on the **same pool** from within an active pool lease rejects immediately with `INVALID_INPUT` rather than deadlocking when capacity is one; callers outside the lease continue to queue. Different pool instances are independent.
- Before handing a healthy connection to another borrower, the MySQL adapter sends native `COM_RESET_CONNECTION` and requires an OK response. This resets active transactions, session/user variables, temporary tables, locks and server-prepared statements without repeating authentication. It is **not** equivalent to issuing only `ROLLBACK`. The default selected database remains the configured one. See [MySQL 8.4 reset semantics](https://dev.mysql.com/doc/c-api/8.4/en/mysql-reset-connection.html).
- If an operation is cancelled during execution, times out, or otherwise closes the connection, the pool **discards** it and establishes a new authenticated connection for a subsequent acquisition. Pool shutdown rejects pending checkouts, closes idle and active sessions and is idempotent. An ongoing lease is marked `closed` as soon as shutdown begins; if its callback later returns after pool-initiated shutdown, the lease rejects with `CONNECTION_CLOSED` rather than reporting a false successful result. A callback that catches a native query failure may still return an application recovery result; its disconnected session is discarded. Original application callback exceptions remain intact. Its shared `close()` promise now waits for **every currently owned or already-discarding native session** to finish closing, even if one close fails, and only then propagates that failure. Physical slots remain counted until closure. In-flight, noncooperative connection establishment is aborted and any eventual late session is disposed asynchronously; `close()` does not wait indefinitely on such a dial.
- The shared pool schedules automatic **idle expiry**: idle sockets unused for `idleTimeoutMs` (100–3,600,000 ms; default 60,000 ms) are retired. The timer never interrupts a borrowed session; expiry only applies after a successful native reset.
- Set `maxConnectionLifetimeMs` (100–86,400,000 ms) to retire native sessions between leases after that elapsed time. Age starts when the native connection is established. Active leases can finish, and the pool reserves an aged session's physical slot until closure completes. `pool.stats.expired` counts both idle timeout and maximum lifetime retirements. Omitting the lifetime option leaves the idle timeout as the age policy.
- Before **every checkout**, MySQL's native `COM_PING` must succeed within `healthCheckTimeoutMs` (100–120,000 ms; default 1,500 ms). If the probe fails, the native session is discarded and another authenticated session may be established. The pool makes **at most one replacement attempt** for the current lease, and it never retries, duplicates or replays caller SQL.
- `pool.stats` is a frozen point-in-time snapshot: `size`, `idle`, `active`, `connecting`, `pending` and cumulative `created`, `discarded`, `expired`, `healthChecks`, `healthFailures` and `acquireTimeouts` counters. This is local, aggregate telemetry with no credentials, query text or row data.
- This is an **initial safe bounded pool**, not yet a production workload manager: no minimum warm pool, background keepalive, dynamic resize, priority scheduling, per-tenant quotas, cloud IAM re-authentication or cross-vendor qualification. The implementation is shared; **only MySQL 8.4 is currently tested**.

## Verify

```sh
npm ci
npm test
NUBLOX_LIVE_MYSQL=1 MYSQL_PASSWORD=test-password npm test
npm pack --dry-run --workspace @nublox/driver
```

`npm test` also packs the compiled Driver into a `.tgz`, installs it offline in a separate temporary application, and exercises only the documented public package exports. When `NUBLOX_LIVE_MYSQL=1`, that independent consumer additionally executes a parameterised query against the real MySQL fixture and closes its connection. This guards against a package that passes source-tree tests but cannot be used by another application.

Live tests use pinned MySQL 8.4.11 GitHub Actions fixtures. The ordinary database is isolated on the runner's loopback interface. A second **TLS-required** MySQL instance uses ephemeral runner-generated CA/server certificates with a real hostname identity. Its tests verify a non-empty negotiated session TLS cipher, CA and hostname verification, prepared-query execution, authentication rejection, plaintext rejection and recovery from failed handshakes. All generated private keys are removed after CI. These tests establish **this specific target and deployment**, not unrestricted cloud, certificate lifecycle, or cross-vendor production support.

## Ownership

- `src/index.ts` is the only public export surface; the npm package exports compiled `dist/` files.
- `src/core/` owns public contracts, connection routing, errors, capability vocabulary and resource ceilings.
- `src/models/relational.ts` defines the relational session/transaction contract; other models are not created until implemented.
- `src/vendors/mysql/` owns authentication, the MySQL native protocol, metadata, types, capability evidence and adapter implementation.
- `tests/` contains unit and pinned-live-server conformance checks.

**Known architecture gaps:** pool warmup, background keepalive and quota policies; transport-independent cancellation, broader native type coverage and complete vendor-version capability negotiation are **not implemented**, rather than represented by empty placeholder modules. All existing MySQL TypeScript modules are now compiled under `strict` without `@ts-nocheck`. This does not establish production qualification: broader TLS deployment/certificate lifecycle, non-destructive server-side cancellation, production-grade pooling policies, comprehensive native type support, and operational conformance remain incomplete.

### Fail-closed native cursor cleanup

The MySQL Classic `COM_STMT_CLOSE` command has **no server response**.
If a cursor callback has completed but its native statement-close
write rejects, the driver cannot certify that cleanup finished. Any
failure in this cleanup path, including one classified as
`DATABASE_ERROR`, permanently retires the physical session rather
than applying the normal recoverable-SQL rule. The original typed
failure is preserved, outstanding cursors are invalidated, and pooled
sessions are discarded.

Cursor cancellation and operation deadlines remain active through the
native close. An interrupted or timed-out close destroys the transport;
a delayed cleanup continuation cannot transmit `COM_STMT_CLOSE` on
that terminated socket or return it to the pool. Healthy early cursor
termination still sends one close and allows subsequent session reuse.

### Unawaited cursor work at callback completion or failure

A native cursor exclusively owns one MySQL session while its callback runs.
A caller must await each `cursor.next()` before the callback returns or
throws. If any fetch remains in flight when the callback exits, NuBloxSQL
destroys the physical session and revokes the cursor **before** attempting
`COM_STMT_CLOSE`. This also covers exception paths, which must not let
native close race an unfinished `COM_STMT_FETCH` request.

The session is not reusable after that race; a pooled lease discards its
connection and the next borrower receives a newly authenticated socket.
The driver never sends a delayed fetch on a terminated connection or
replays SQL. Fully awaited cursors, including intentionally early exits,
continue to use the normal close and pool-reset lifecycle.

### Fail-closed server-side cursor fetches

A native server cursor holds an exclusive session lock across its callback.
For `COM_STMT_FETCH`, an `ERR` packet after at least one binary row has
already been received leaves the fetch response incomplete. NuBloxSQL
preserves the structured `DATABASE_ERROR` but destroys the native
connection, revokes the cursor and skips `COM_STMT_CLOSE` into an
untrusted response. A server error interrupting cursor result metadata
after the row-set header is handled in the same fail-closed way.

Only a fully validated first-packet SQL error establishes a recoverable
boundary. Malformed ERR/EOF packets, contradictory or missing cursor state
flags, unsupported continuation flags and empty non-terminal fetch batches
revoke the session even when caught inside the application callback.
An empty terminal fetch is valid, including an extra round trip after an
exact full batch. Valid early cursor termination still closes the native
statement and preserves healthy session reuse. A pool discards any poisoned socket and acquires a
new authenticated connection for subsequent independent work. No cursor
fetch or application statement is replayed.

### Prepared-result server errors and safe session reuse

A MySQL server `ERR` packet received as the **first** response to a
prepared statement is a normal SQL failure. NuBloxSQL preserves its
structured `DATABASE_ERROR` and allows the authenticated session and
statement to remain usable, for example after a primary-key violation.

If an `ERR` arrives **after** the server has already started streaming
result-set metadata, rows or multiple result sets, NuBloxSQL preserves the
structured database error but **destroys the physical session**. The
remainder of that response cannot be trusted as a complete protocol boundary.
No `COM_STMT_CLOSE` is transmitted into an incomplete response and no
application SQL is replayed. A pool discards the affected connection and
later work obtains a newly authenticated session.

### Queued prepared work and session reset ownership

A prepared handle belongs to the native statement generation in which MySQL
created it. `COM_RESET_CONNECTION` releases server-side prepared statements
without closing the physical socket. Calls to `execute()` or
`executeResults()` that entered the bounded FIFO **before** a reset completed
must revalidate statement ownership **when their command begins**. If the
handle has been revoked, the operation rejects with `CONNECTION_CLOSED`
without sending the stale statement ID or destroying the healthy reset
connection.

The same guard skips `COM_STMT_CLOSE` for a handle already released by
an earlier reset; it cannot accidentally target a new statement generation.
Executions that were accepted ahead of an ordinary explicit `close()`
remain FIFO ordered and may finish before their own close command; new
executions after `close()` are rejected. Connection loss permanently
revokes all handles, including those with pending operations.

### Fail-closed explicit prepared-statement cleanup

An explicitly prepared native handle belongs to its authenticated MySQL
session. `COM_STMT_CLOSE` is a one-way Classic Protocol command without
a server acknowledgement. If the cleanup command was admitted to the
session FIFO but native close fails, even with a normally recoverable
`DATABASE_ERROR`, `CANCELLED` or `TIMEOUT`, the physical connection
is permanently retired. The original typed error reaches the caller,
all prepared handles are revoked, and the pool discards the session
even when application code catches that error. Neither the close nor
any application SQL is automatically replayed on another socket.

This differs from a `RESOURCE_LIMIT` **before** FIFO admission. Such
an overload sends no native close and retains the original prepared
handle and quota slot for a later retry. A `RESOURCE_LIMIT` raised
**during** native close is treated as unconfirmed cleanup and retires
the connection. A handle already revoked by a preceding successful
`COM_RESET_CONNECTION` does not send a stale close into the next
prepared statement generation.

### Retryable native prepared-statement closure under queue pressure

The session's bounded command FIFO can reject a new `COM_STMT_CLOSE` with
`RESOURCE_LIMIT` before a byte is sent. In this case NuBloxSQL keeps the
server-side statement **allocated, counted and usable**, resets its local
closing state and allows the caller to retry `close()` after the backlog
drains. Concurrent close callers share the original attempt; no duplicate
native close is transmitted. A simultaneous connection reset or transport
failure instead revokes the handle permanently and can never be undone by
a late queue-overload error.

Applications should retry explicit statement cleanup after `RESOURCE_LIMIT`
once session queue pressure subsides. Closing a prepared handle never
automatically replays application SQL.

### Fail-closed prepared-statement metadata

After a valid `COM_STMT_PREPARE_OK`, the server has assigned a native
statement ID but can still be delivering parameter and result-column
metadata. A failure while consuming this metadata — including a typed
server `DATABASE_ERROR` — makes the native packet-exchange boundary
untrustworthy. NuBloxSQL destroys the physical connection, invalidates
outstanding statement handles and refuses to return that session to a pool.

The Driver does not send `COM_STMT_CLOSE` into a partially consumed metadata
exchange and does not replay preparation or subsequent application SQL.
A new authenticated session may be acquired for later independent work.

### Strict native prepared-statement creation

The native `COM_STMT_PREPARE_OK` response must contain exactly twelve payload
bytes under NuBloxSQL's negotiated MySQL Classic capabilities: status,
statement ID, column count, parameter count, a zero-valued reserved byte and
warning count. Extra or missing bytes and a nonzero reserved byte are
`PROTOCOL_ERROR` failures. Since the server may already have allocated a
statement and its metadata exchange is no longer trustworthy, the driver
invalidates that entire native connection rather than reusing its packet
stream or returning an unverified prepared handle. The pool discards that
connection; application SQL is not replayed automatically.

### Strict prepared-statement result acknowledgements

Prepared SQL without a row set (for example `INSERT`, `UPDATE`, and
`DELETE`) can return a Classic Protocol 4.1 OK packet. NuBloxSQL applies
the **same complete-packet validation** used for transaction and pool control:
both length-encoded counters, status and warnings must be present. Valid
multi-result continuation flags and optional informational text remain
supported. A syntactically correct physical frame with an incomplete OK body
is not evidence that an SQL statement succeeded.

On malformed prepared SQL OK replies, the Driver reports `PROTOCOL_ERROR`,
invalidates the physical session and prepared handles, and discards that
connection from a pool. The server may already have applied the statement:
NuBloxSQL **does not automatically replay** an operation with an unknown
effect. Callers must reconcile any business effects before deciding whether
to retry.

### Verified MySQL command acknowledgements

NuBloxSQL requires complete Classic Protocol 4.1 OK payloads before accepting
`START TRANSACTION`, `COMMIT`, `ROLLBACK`, `COM_PING` or
`COM_RESET_CONNECTION` as confirmed. The required length-encoded affected-row
and insert-ID fields, two-byte server status and two-byte warning count must
be present; optional informational bytes remain supported. A packet that
merely starts with `0x00` is insufficient even if the physical frame length
and packet sequence are valid.

Malformed transaction acknowledgements are handled through the existing
outcome-unknown safeguards for COMMIT and ROLLBACK. Malformed pool health or
reset acknowledgements trigger `PROTOCOL_ERROR` and discard the session.
Neither SQL nor transaction-control commands are automatically replayed.

### Rollback acknowledgement and uncertain outcomes

Transaction cleanup is not considered confirmed merely because the Driver
sent `ROLLBACK`. If the acknowledgement is lost, rejected or malformed, the
Driver returns `TRANSACTION_OUTCOME_UNKNOWN`, permanently closes that physical
session, and **does not issue a second rollback or retry application SQL**.
This is deliberately conservative: it cannot certify whether the server
applied rollback when the response was unavailable. On an acknowledged
rollback, the original application callback error is returned unchanged and
the session remains reusable. A caller seeing an unknown outcome must
reconcile application state using a newly authenticated connection.

### Fail-closed outbound writes

A Classic packet may have been partially transmitted when Node reports an
outbound socket write failure. This state cannot be repaired safely by
rewinding a packet sequence or automatically retrying SQL. Both callback
failures (even without a socket `error` event) and synchronous write
exceptions now invalidate the packet stream, reject pending reads and queued
session work, and destroy the transport. Any affected transaction commit
remains subject to the existing **outcome unknown** safeguards. A new
authenticated connection is required; the original operation is never
replayed. Driver-generated failures do not expose raw callback messages.

### Outbound small-packet transport

The Classic protocol encoder writes framed commands up to 4,096 payload
bytes using a single socket write (header and payload together), reducing
per-command Node.js socket write/callback overhead. The threshold is a
**bounded-copy optimisation**, not a public configuration or performance
guarantee. Larger frames continue to write their 4-byte header and a
zero-copy payload view separately; the 24-bit frame length, rollover
sequence, empty trailers, logical 32 MiB cap and socket backpressure
behaviour are unchanged. CI checks both exact wire bytes and live MySQL
operations; benchmark results are workload-specific and should not be
described as product-wide speedups.

### MySQL capability discovery

After authentication, `session.info.capabilities` exposes a frozen array of
driver facilities and optional MySQL features selected during the handshake.

| Identifier | Meaning |
|---|---|
| `mysql.protocol.session-track` | CLIENT_SESSION_TRACK was selected in the successful handshake; tracker envelopes are validated, not maintained as authoritative session state. |
| `mysql.protocol.replacement-eof` | CLIENT_DEPRECATE_EOF was selected; replacement OK result terminators are used instead of legacy EOF. |
| `mysql.text-streaming` | The driver provides bounded text results through `streamMysqlText` with either legacy EOF or replacement OK terminators. |

Use membership checks such as
`session.info.capabilities.includes('mysql.protocol.replacement-eof')`.
The optional protocol identifiers describe the successful handshake. The
streaming identifier describes a driver facility and carries no statement
privilege or commercial support guarantee. Pool checkout and reset preserve
these identifiers for the authenticated physical session.

### Native MySQL schema discovery

`listMysqlSchemas(session, {limit:64, offset:0, timeoutMs:5000})` returns a frozen page of schema names, default character sets and default collations from INFORMATION_SCHEMA.SCHEMATA. It accepts direct sessions or active pooled leases and uses the existing native prepared query path with bound LIMIT/OFFSET. The nextOffset is null at the end of the currently visible rows; use it to request the next page. Limit 1–256, offset 0–1,000,000. Page ordering is binary schema-name order. Concurrent DDL or privilege changes may shift pages: this is not a consistent catalogue snapshot. Visibility is determined by the current authenticated MySQL principal, including active roles and global grants; an absent schema is not proof of nonexistence. No elevated credentials, inferred grants, metadata cache or implicit retry. Schema/table/column detail beyond these three fields remains future work. Current result-decoding constraints apply. The root API baseline records the four additive exports.

```ts
import {listMysqlSchemas} from '@nublox/driver';
const page = await listMysqlSchemas(session, {limit:32});
for (const schema of page.schemas) console.log(schema.name);
```

### Native MySQL table and view discovery

`listMysqlTables(session, schema, {limit:64, offset:0})` returns immutable pages of server-visible persistent tables and views from INFORMATION_SCHEMA.TABLES. Use the exact schema name returned by schema discovery (binary comparison, not a case-insensitive guess). Each object retains schema, name, server-reported type, nullable storage engine and nullable collation. No SQL interpolation or default schema change. The same page bounds and operation options apply as for schema discovery. Empty results do not distinguish a nonexistent schema from one hidden by privileges. Temporary tables, row-count estimates, DDL definitions and consistent multi-page snapshots are outside this contract. Current result-decoding constraints apply.

### Native MySQL table storage statistics

Pass `{includeStorageStats:true}` to `listMysqlTables` to include
`storageStats` on each entry. It exposes `rowCountEstimate`,
`dataLengthBytes`, `indexLengthBytes` and `dataFreeBytes` as
`bigint` or `null`. MySQL may cache these values, and their meaning
depends on the engine. InnoDB row counts are estimates. Its reported
free space can refer to a shared tablespace. The driver uses the
session's existing `information_schema_stats_expiry` setting.
[MySQL TABLES](https://dev.mysql.com/doc/refman/8.4/en/information-schema-tables-table.html)

### Native MySQL catalogue comments

Pass `{includeComments:true}` to `listMysqlTables` or `listMysqlColumns`
to include each entry's `comment`. Table comments carry MySQL's
`TABLE_COMMENT`, which can be null or contain view or engine text. Column
comments carry `COLUMN_COMMENT` and use an empty string when MySQL reports
no comment. Both APIs preserve the catalogue's text independently of the
session result character set. MySQL 8.4.13 can render supplementary
characters as question marks in these catalogue fields.
[MySQL TABLES](https://dev.mysql.com/doc/refman/8.4/en/information-schema-tables-table.html) · [MySQL COLUMNS](https://dev.mysql.com/doc/refman/8.4/en/information-schema-columns-table.html)

### Native MySQL column spatial reference systems

`listMysqlColumns(session, schema, table, options?)` reports
`spatialReferenceSystemId` when MySQL declares an SRID for a visible column.
An explicit SRID 0 is returned as the number zero. Ordinary columns and
spatial columns without an SRID declaration omit the attribute.
[MySQL INFORMATION_SCHEMA.COLUMNS](https://dev.mysql.com/doc/refman/8.4/en/information-schema-columns-table.html) · [MySQL spatial types](https://dev.mysql.com/doc/refman/8.4/en/spatial-type-overview.html)

Use `getMysqlSpatialReferenceSystem(session, id, options?)` to resolve
an exact numeric SRID on the same server. The immutable result includes
the server's Well-Known Text definition, name, organization, organization
coordinate-system ID and description. A missing ID returns `null`.
For SRID 0, MySQL returns empty name and definition strings and null
organization metadata. [MySQL spatial reference systems catalogue](https://dev.mysql.com/doc/refman/8.4/en/information-schema-st-spatial-reference-systems-table.html)

Use `listMysqlSpatialReferenceSystems(session, options?)` to browse the
same catalogue in ascending numeric SRID order, including SRID 0. The
response contains immutable `systems` and a `nextOffset` that is null
on the last page. The normal catalogue page bounds and cancellation
options apply. Changes to the server catalogue can shift subsequent pages.

### Native MySQL routine parameters

`listMysqlRoutineParameters(session, schema, routineName, kind, options?)` lists the declared parameters for one exact stored procedure or function. Pass `'PROCEDURE'` or `'FUNCTION'` to select the object kind. Each immutable row preserves the server's ordinal position, parameter name, mode, SQL type, character set and collation. Function returns appear as position zero with mode `'RETURN'` and a null name.

Use the same page bounds and operation options as schema discovery. The caller's MySQL privileges govern visibility, so an empty page can also mean the routine is missing or inaccessible. See [MySQL INFORMATION_SCHEMA.PARAMETERS](https://dev.mysql.com/doc/refman/8.4/en/information-schema-parameters-table.html).

```ts
import {listMysqlRoutineParameters} from '@nublox/driver';

const page = await listMysqlRoutineParameters(session, 'app', 'refresh_cache', 'PROCEDURE', {limit: 32});
for (const parameter of page.parameters) console.log(parameter.mode, parameter.name, parameter.parameterType);
```

### Native MySQL trigger discovery

`listMysqlTriggers(session, schema, options?)` lists the visible trigger declarations in an exact schema. Each row includes the trigger name, the triggering table, event, timing and the server-reported activation order for that table, event and timing. The same page bounds and operation options apply as for schema discovery. MySQL applies the caller's `TRIGGER` privileges to visibility. See [MySQL INFORMATION_SCHEMA.TRIGGERS](https://dev.mysql.com/doc/refman/8.4/en/information-schema-triggers-table.html).

### Native MySQL event discovery

`listMysqlEvents(session, schema, options?)` lists the visible scheduled events in an exact schema. Each row carries the event status, completion policy, defining time zone and one-time or recurring schedule. The API preserves schedule timestamps as strings in that time zone and retains MySQL's interval value and unit. The same page bounds and operation options apply as for schema discovery. MySQL applies the caller's `EVENT` privileges to visibility. See [MySQL INFORMATION_SCHEMA.EVENTS](https://dev.mysql.com/doc/refman/8.4/en/information-schema-events-table.html).

### Native MySQL partition discovery

`listMysqlPartitions(session, schema, table, options?)` lists declared partitions for an exact persistent table. A partition with subpartitions returns one row per subpartition in server ordinal order. Rows preserve partition methods, expressions and any range or list descriptions. Use the same page bounds and operation options as schema discovery. An empty page can represent an unpartitioned, missing or inaccessible table. See [MySQL INFORMATION_SCHEMA.PARTITIONS](https://dev.mysql.com/doc/refman/8.4/en/information-schema-partitions-table.html).

### Native MySQL declared column attributes

`listMysqlColumns(session, schema, table, options?)` includes `visible` and `generation` alongside the existing type, collation and ordinal metadata. Invisible columns report `visible: false`. Generated columns report their `VIRTUAL` or `STORED` storage mode and SQL expression. Ordinary columns report `generation: null`. See [MySQL INFORMATION_SCHEMA.COLUMNS](https://dev.mysql.com/doc/refman/8.4/en/information-schema-columns-table.html).

Column entries also report `autoIncrement` and `defaultValue`.
`defaultValue` contains MySQL's catalogue rendering and a `kind` of `literal`
or `expression`. MySQL renders both explicit `DEFAULT NULL` and an absent
default clause as `null`. The rendering preserves empty strings and MySQL's
own normalization, including charset limits of the native catalogue.
[MySQL INFORMATION_SCHEMA.COLUMNS](https://dev.mysql.com/doc/refman/8.4/en/information-schema-columns-table.html)

### Native MySQL object definitions

`getMysqlObjectDefinition(session, {kind, schema, name}, options?)` returns the definition text that MySQL produces through `SHOW CREATE`. Supported kinds are `database`, `table`, `view`, `procedure`, `function`, `trigger`, and `event`. For a database, pass only `kind` and `schema`. The caller's privileges determine visibility. A definition withheld by MySQL is returned as null. A missing object or rejected access follows the native error path. The original session character settings are restored before the connection can run another operation. See [MySQL SHOW Statements](https://dev.mysql.com/doc/refman/8.4/en/show.html).

### Native MySQL storage engines

`listMysqlStorageEngines(session, options?)` pages through the engine names, availability and default status that MySQL advertises. Each row also reports support for transactions, XA and savepoints. Omitted capability values are null. The table inventory separately includes each visible object's `rowFormat`, with null for views and objects without a reported row format. See [MySQL INFORMATION_SCHEMA.ENGINES](https://dev.mysql.com/doc/refman/8.4/en/information-schema-engines-table.html).

### Native MySQL InnoDB tablespaces

`listMysqlInnoDbTablespaces(session, options?)` pages through logical InnoDB tablespaces in ID order. MySQL requires `PROCESS`; callers without it receive the native permission error. Sizes that MySQL reports as unsigned byte counts use `bigint`. Page sizes and compressed page sizes use numbers, with zero indicating no compressed row-format page size. See [MySQL INFORMATION_SCHEMA.INNODB_TABLESPACES](https://dev.mysql.com/doc/refman/8.4/en/information-schema-innodb-tablespaces-table.html).

### Native MySQL account identity and roles

`readMysqlAccountIdentity(session, options?)` reports the calling connection's client account, effective privilege account, proxy account when applicable and MySQL's current role text. Use `listMysqlRoles(session, 'active', options?)` for currently enabled roles and `listMysqlRoles(session, 'applicable', options?)` for roles MySQL reports as applicable to the caller. Applicable records preserve grant routes. See [MySQL roles](https://dev.mysql.com/doc/refman/8.4/en/roles.html).

`readMysqlEffectiveGrants(session, options?)` returns MySQL's canonical grants for the current account with enabled roles expanded. Statements can represent server, schema, table, column and routine privileges, role assignments, dynamic privileges and partial revokes. This diagnostic is subject to the server's current grant state. It accepts the normal deadline and abort options and caps the result at 1,024 statements. See [MySQL SHOW GRANTS](https://dev.mysql.com/doc/refman/8.4/en/show-grants.html).

### Native MySQL character set and collation discovery

Use `listMysqlCharacterSets` to read each server-supported character set, its default collation and its maximum encoded byte width. Use `listMysqlCollations` to read MySQL's collation IDs, default flags and padding behaviour, with an optional exact `characterSet` filter. Both functions use the usual page bounds. `readMysqlCharacterDefaults` reads server and current database defaults on the caller's connection. Collation availability comes from the server you are connected to. See [MySQL character sets and collations](https://dev.mysql.com/doc/refman/8.4/en/charset.html).

### Native InnoDB table and partition storage

`listMysqlInnoDbTableStorage` pages through the InnoDB dictionary by table ID and associates each physical table, partition or subpartition with its tablespace ID and logical name. A shared tablespace can be referenced by several rows. A dictionary row can have a null tablespace name when the server exposes no matching row. MySQL requires `PROCESS`. Names use MySQL's dictionary spelling, which includes filename escaping and partition markers. The query exposes logical metadata and excludes filesystem paths. See [INNODB_TABLES](https://dev.mysql.com/doc/refman/8.4/en/information-schema-innodb-tables-table.html) and [INNODB_TABLESPACES](https://dev.mysql.com/doc/refman/8.4/en/information-schema-innodb-tablespaces-table.html).

### Native MySQL typed caller grants

`readMysqlPrivilegeGrants` reports typed global, schema, table, column, procedure and function grant rows for the authenticated session, with active roles expanded by MySQL. Dynamic privileges retain their server keyword. Each row preserves whether it is a grant or partial revoke, plus the server's grant-option flag. Schema names retain MySQL's wildcard spelling. The API returns grant declarations in deterministic statement order, so callers should evaluate both grants and revokes when assessing a particular action. Account names, role assignments and proxy grants are excluded from the typed rows. Use `listMysqlRoles` and `readMysqlEffectiveGrants` for those native declarations. See [MySQL SHOW GRANTS](https://dev.mysql.com/doc/refman/8.4/en/show-grants.html).

### Native MySQL server configuration

`readMysqlServerConfiguration` reads a fixed set of settings using the caller's connection. It reports server table-name case handling, read-only flags, the global default storage engine, InnoDB file-per-table policy, the session packet limit and the session primary-key policy. The driver can impose a lower packet limit. Read-only settings describe current configuration, and write authorization still depends on grants and the operation. The query requests no paths, credentials or arbitrary system variables. See [MySQL server system variables](https://dev.mysql.com/doc/refman/8.4/en/server-system-variables.html).

### Native MySQL view dependencies

`listMysqlViewDependencies` lists direct incoming or outgoing dependencies for an exact schema and object name. MySQL exposes base tables and nested views through the same table-usage view. Stored function edges carry a separate `function` label. The result follows the caller's catalogue visibility. MySQL can omit some references from its own metadata, including cross-schema stored function references observed on MySQL 8.4.13. Use `listMysqlDependencies` for direct foreign-key relationships. See [VIEW_TABLE_USAGE](https://dev.mysql.com/doc/refman/8.4/en/information-schema-view-table-usage-table.html) and [VIEW_ROUTINE_USAGE](https://dev.mysql.com/doc/refman/8.4/en/information-schema-view-routine-usage-table.html).

### Streamed prepared BLOB and UTF-8 text parameters

Use `new MysqlLongData(byteLength, source)` to bind a binary value using native
`COM_STMT_SEND_LONG_DATA`. The source receives an `AbortSignal` and returns
an async iterable of nonempty `Uint8Array` chunks. Declare the exact positive
byte length before the statement is prepared. The driver verifies the
declared length, enforces a combined prepared-command budget of 32 MiB and
writes at most 64 KiB of data per native long-data packet. The source may
yield up to 65,536 chunks per parameter.

Pass `'utf8'` as the third argument to send text using the native
string parameter type. Supply UTF-8 bytes and keep the connection's
client character set at `utf8mb4`, the driver's default. The driver
validates UTF-8 across both source chunk boundaries and packet boundaries.
MySQL applies the target expression's and column's character set rules.
`session.info.capabilities` exposes `mysql.prepared-long-text` for this
driver facility.

For example, the two chunks below split one UTF-8 character across a
source boundary.

```js
import {MysqlLongData} from '@nublox/driver';
const caption = new MysqlLongData(3, async function* (signal) {
  signal.throwIfAborted();
  yield Uint8Array.of(0xe9);
  yield Uint8Array.of(0x9b, 0xaa);
}, 'utf8');
await db.query('INSERT INTO photos (caption) VALUES (?)', [caption]);
```

Pass the value to a native prepared materialized query or explicit prepared
statement. A pooled lease and managed transaction may use the same binding.
The driver uses the same parameter positions and source objects for native
command encoding and upload, including when a source callback suspends.
Prepared batches also accept streamed text and BLOB bindings. Their 16 MiB
input limit includes all declared stream lengths and inline parameters.
The driver checks the complete batch before starting any stream source.
See [prepared batch outcomes](../../docs/MYSQL-CAPABILITY-BASELINE.md#wp20--nbx-022-prepared-statement-batches).
Native `withCursor` and `withRowStream` also accept these bindings for row
queries. They finish the upload before exposing the result callback. The
operation deadline covers upload, cursor opening and result reads.
`session.info.capabilities` exposes `mysql.prepared-long-data-cursor`.
Bind an empty string for empty text and an empty byte array for an empty BLOB.
The source should react to cancellation and avoid using the same connection
while uploading.

The operation deadline includes upload time. An interrupted partial upload
retires the physical connection, preventing reuse of a statement with
unknown buffered state. The driver never automatically retries the SQL.
See [MySQL COM_STMT_SEND_LONG_DATA](https://dev.mysql.com/doc/dev/mysql-server/8.4.13/page_protocol_com_stmt_send_long_data.html)
and [connection character sets](https://dev.mysql.com/doc/refman/8.4/en/charset-connection.html).
