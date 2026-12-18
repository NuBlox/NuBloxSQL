# WP00 — MySQL capability and evidence baseline (revision 1)

Audit date: 2026-11-25. Audited source: [aa0e3b94a5ce5ab52e4ec29d03d6543bbf165248](https://github.com/NuBlox/NuBloxSQL/commit/aa0e3b94a5ce5ab52e4ec29d03d6543bbf165248). Programme: [#490](https://github.com/NuBlox/NuBloxSQL/issues/490).

This is an engineering traceability baseline, not a commercial support declaration or exhaustive conformance verdict. It supplements, rather than replaces, [RELEASE.md](RELEASE.md), [DRIVER.md](DRIVER.md), [PRODUCT.md](PRODUCT.md), and the blocked commercial decision. Source paths and test names below were checked against the non-truncated Git tree; public contracts and selected protocol files were inspected. Individual test assertions have not all been audited. Status codes: E = implemented with relevant passing engineering CI; P = partial implementation or evidence; N = no dedicated public implementation observed; U = not yet established. A successful job is not proof of every feature or scenario in its category.

The [native MySQL requirements index](MYSQL-REQUIREMENTS.md) maps the
30 NBX requirements to this ledger and programme work.

## Baseline inventory

265 tracked blobs; 28 driver source files; 56 driver test files matching *.test.mjs; 20 workflow definitions. 56 main-revision check runs: 54 succeeded, 2 schedule-only extended soak checks skipped, none failed. [Exact main revision checks](https://github.com/NuBlox/NuBloxSQL/commit/aa0e3b94a5ce5ab52e4ec29d03d6543bbf165248/checks). PR #489 is outside this source baseline and requires fresh checks after updating its branch to main. No local working tree was available for inspection.

## Official specification anchors

- S1 [Classic protocol basics](https://dev.mysql.com/doc/dev/mysql-server/latest/page_protocol_basics.html) (version-sensitive; use the exact 8.4 protocol revision when designing conformance cases).
- S2 [8.4 prepared statement protocol](https://dev.mysql.com/doc/dev/mysql-server/8.4.11/page_protocol_command_phase_ps.html).
- S3 [8.4 text result sets](https://dev.mysql.com/doc/dev/mysql-server/8.4.11/page_protocol_com_query_response_text_resultset.html).
- S4 [MySQL 8.4 reference manual](https://dev.mysql.com/doc/refman/8.4/en/), particularly authentication, encrypted connections, data types, transactions, INFORMATION_SCHEMA and client/server connection interfaces.
- S5 [Prepared statement caching](https://dev.mysql.com/doc/refman/8.4/en/statement-caching.html).
- S6 [Compression control](https://dev.mysql.com/doc/refman/8.4/en/connection-compression-control.html).

References are research anchors, not a claim of audited compliance with every specification clause. Driver-specific lifecycle and package requirements derive from DRIVER.md and the master programme.

## Capability register

Source paths are relative to packages/driver/src; test paths are relative to packages/driver/tests. Evidence IDs below refer to runs on the audited main revision.

| ID | Capability | Status | Source | Representative test file(s) | Spec / evidence | Gap / next work |
|---|---|---|---|---|---|---|
| C01 | Public connection and target validation | E | core/connection.ts, core/contracts.ts, vendors/mysql/configuration.ts | mysql-connection-identity.test.mjs | S4 / E1,E2 | WP60 broader transports |
| C02 | Classic greeting, capabilities and login | P | vendors/mysql/protocol/handshake.ts | mysql-greeting-security.test.mjs, mysql-auth-negotiation.test.mjs | S1,S4 / E1,E3 | WP10 flag/handshake clause audit |
| C03 | Authentication | P | vendors/mysql/auth/plugins.ts, adapter.ts (vendor directory) | mysql-auth-negotiation.test.mjs, mysql-least-privilege-live.test.mjs | S4 / E3 | Two recognised plugins; cold full SHA2 only verified TLS; other methods not certified |
| C04 | Certificate-verified TLS and loopback restriction | E | vendors/mysql/adapter.ts, configuration.ts | mysql-tls-live.test.mjs, mysql-connection-identity.test.mjs | S4 / E1,E3 | WP40 certificate rotation |
| C05 | Packet framing, sequences, fragmentation | E | vendors/mysql/protocol/framing.ts, primitives.ts | packet-fragmentation.test.mjs, mysql-frame-header-fastpath.test.mjs | S1 / E1 | WP10 coverage-guided corpus |
| C06 | Connection cancellation and deadlines | E | core/resources.ts, vendors/mysql/adapter.ts | mysql-connect-cancel.test.mjs, mysql-connect-deadline.test.mjs | DRIVER / E1 | WP40 workload/fault matrix |
| C07 | Native prepared execution | E | vendors/mysql/protocol/commands.ts, prepared.ts, adapter.ts | mysql-prepared-live.test.mjs, mysql-prepared-encoding-fastpath.test.mjs | S2 / E1 | WP20 expanded binding/large value options |
| C08 | Explicit prepared handle lifecycle | E | vendors/mysql/prepared.ts, adapter.ts | mysql-prepared-close-retry.test.mjs, mysql-prepared-live.test.mjs | S2 / E1 | WP40 lifecycle stress |
| C09 | Exact SQL implicit prepared cache | E | vendors/mysql/statement-cache.ts, adapter.ts | mysql-statement-cache.test.mjs, mysql-statement-cache-live.test.mjs | S2,S5 / E4,E5 | WP30 matched workload benefits |
| C10 | Literal text execution and multiple results | E | vendors/mysql/text-results.ts, adapter.ts | mysql-text-results.test.mjs, mysql-text-protocol-live.test.mjs | S3 / E1 | See the post-baseline bounded text streaming update below |
| C11 | Prepared multi-result / stored procedures | E | vendors/mysql/protocol/results.ts, adapter.ts | mysql-multi-protocol.test.mjs, mysql-multi-live.test.mjs | S2 / E1 | WP10 audit boundary variants |
| C12 | Column metadata and duplicate names | E | vendors/mysql/metadata.ts, types.ts, protocol/results.ts | mysql-column-key-scaling.test.mjs, result-boundaries.test.mjs | S2,S3 / E1 | WP10 metadata encoding and boundary audit |
| C13 | Binary row and numeric/temporal fidelity | P | vendors/mysql/types.ts, collations.ts | mysql-types-live.test.mjs, type-fidelity.test.mjs, mysql-binary-scalar-fastpath.test.mjs | S2,S4 / E1 | WP10 type/range matrix by version |
| C14 | Text type fidelity and collations | P | vendors/mysql/text-results.ts, collations.ts | mysql-collations.test.mjs, mysql-collations-live.test.mjs | S3,S4 / E1 | WP10 complete explicit supported/excluded matrix |
| C15 | OK / ERR / EOF acknowledgements | P | vendors/mysql/protocol/results.ts, primitives.ts, errors.ts | codec.test.mjs, result-boundaries.test.mjs, mysql-result-header-fail-closed.test.mjs | S1 / E1 | WP10 exact unsigned 64-bit acknowledgement values |
| C16 | Managed transactions and uncertain outcomes | E | vendors/mysql/adapter.ts, models/relational.ts | mysql-managed-transaction-boundary-live.test.mjs, mysql-rollback-outcome.test.mjs, mysql-transaction-detached-outcome.test.mjs | S4 / E1,E6 | WP40 continued failover/reconciliation; never replay |
| C17 | Transaction isolation/access mode/savepoint API | N | models/relational.ts (current transaction signature) | Dedicated contract not observed | S4 / none | WP20 explicit scoped options and savepoint lifecycle; native SQL access is not a typed API |
| C18 | Bounded prepared cursor | E | vendors/mysql/cursor.ts, adapter.ts | cursor-protocol.test.mjs, mysql-cursor-live.test.mjs | S2 / E1 | WP30 streaming performance |
| C19 | Backpressure-aware Node row stream | E | core/row-stream.ts, vendors/mysql/adapter.ts | mysql-row-stream.test.mjs, mysql-row-stream-live.test.mjs | DRIVER / E1 | See the post-baseline bounded text streaming update below |
| C20 | Bounded materialisation | E | vendors/mysql/materialization.ts, core/resources.ts | mysql-materialization-budget.test.mjs | DRIVER / E1,E7 | WP30 calibrated retained heap/RSS |
| C21 | Pool reset, ownership and resource lifecycle | E | core/pooling.ts, vendors/mysql/adapter.ts | pool-lifecycle.test.mjs, mysql-pool-live.test.mjs, mysql-pool-transaction-status.test.mjs | DRIVER / E1,E4 | WP40 fairness, prolonged load |
| C22 | Protocol fault handling and parser mutation | P | vendors/mysql/protocol/*, adapter.ts | mysql-parser-mutation.test.mjs, mysql-fault-matrix.test.mjs, mysql-wire-fault-live.test.mjs | S1 / E1,E6 | WP10 coverage-guided fuzzing; existing deterministic corpus not replaced |
| C23 | Native error taxonomy and redaction | P | core/errors.ts, vendors/mysql/errors.ts, protocol/results.ts | mysql-decoder-classification.test.mjs, mysql-session-fatal-live.test.mjs | S1 / E1,E3 | WP10 redaction and classification audit |
| C24 | Server identity and capability discovery | E | core/contracts.ts, vendors/mysql/capabilities.ts, vendors/mysql/catalogue.ts | mysql-connection-identity.test.mjs, mysql-server-configuration.test.mjs | S4 / [#546](https://github.com/NuBlox/NuBloxSQL/pull/546) | Server identity, negotiated feature identifiers and a fixed configuration snapshot. Managed service profiles are tracked under C30. |
| C25 | Schema/catalogue discovery API | E | vendors/mysql/catalogue.ts | mysql-catalogue.test.mjs, mysql-routines.test.mjs, mysql-triggers.test.mjs, mysql-events.test.mjs, mysql-partitions.test.mjs, mysql-least-privilege-live.test.mjs | S4 / [#543](https://github.com/NuBlox/NuBloxSQL/pull/543), [#544](https://github.com/NuBlox/NuBloxSQL/pull/544), [#545](https://github.com/NuBlox/NuBloxSQL/pull/545), [#547](https://github.com/NuBlox/NuBloxSQL/pull/547) | Bound schema, table/view, generated and invisible column, index, constraint, direct foreign-key and view dependencies, routine, parameter, trigger, event and partition discovery. Native SHOW CREATE, InnoDB tablespaces, caller identity and grants, and server character sets and collations are available. Typed caller grants are available for global, schema, table, column and routine scopes. |
| C26 | Batch execution and large-value upload API | P | vendors/mysql/batch.ts, bulk-insert.ts, protocol/commands.ts | mysql-batch.test.mjs, mysql-bulk-insert.test.mjs, mysql-long-data.test.mjs | S2 / [#526](https://github.com/NuBlox/NuBloxSQL/pull/526), [#533](https://github.com/NuBlox/NuBloxSQL/pull/533) | Native bounded bulk and prepared batches are qualified. Native `COM_STMT_SEND_LONG_DATA` streams prepared BLOB and UTF-8 text parameters in queries, batches and server-side cursors within their checked budgets. [BLOB introduction #549](https://github.com/NuBlox/NuBloxSQL/pull/549). |
| C27 | Unix socket / managed-cloud identity / compression | N | core/contracts.ts, vendors/mysql/configuration.ts (TCP target only) | Dedicated contract not observed | S4,S6 / none | WP20/WP60 prioritise after security and demand analysis |
| C28 | Package installation and public API | P | index.ts, package.json, core/contracts.ts | package-consumer.test.mjs | DRIVER / E8 | WP50 stable version, compatibility, docs |
| C29 | Least privilege and operational resilience | P | adapter.ts, core/pooling.ts | mysql-least-privilege-live.test.mjs, mysql-transaction-reconciliation-live.test.mjs | S4 / E3,E6 | WP40 long-duration evidence; no customer SLA |
| C30 | Deployment matrix | P | core/contracts.ts, configuration.ts | mysql-live.test.mjs, mysql-tls-live.test.mjs | S4 / E2,E9 | WP60 platform/auth/cloud qualification |

## Post-baseline WP20 bounded text streaming

`streamMysqlText` accepts trusted literal SQL on a native MySQL session or an
active pool lease. It delivers one result event at a time with backpressure,
tracks trailing acknowledgements and retires an interrupted socket before
the pool can reuse it. `SessionInfo.capabilities` exposes
`mysql.text-streaming` for the driver facility. Both legacy EOF and
replacement OK terminators are supported by the native text result path.
Access to a particular statement follows the authenticated MySQL account.
[#612 implementation](https://github.com/NuBlox/NuBloxSQL/pull/612) ·
[Original post-merge qualification](https://github.com/NuBlox/NuBloxSQL/commit/508ce6e5afee4279af42b88d9feca5ccfc9ed927/checks) ·
[MySQL 8.4.13 Text Resultset protocol](https://dev.mysql.com/doc/dev/mysql-server/8.4.13/page_protocol_com_query_response_text_resultset.html)

Managed MySQL transaction callbacks can also pass their transaction handle to
`streamMysqlText`. The stream shares the transaction's exclusive connection,
command queue, deadline and cancellation. The driver validates the final
native transaction status before delivering the terminal event and verifies
the server state after a complete SQL error. Visitor calls cannot re-enter
the transaction. [MySQL OK packet](https://dev.mysql.com/doc/dev/mysql-server/8.4.13/page_protocol_basic_ok_packet.html) ·
[MySQL implicit commit rules](https://dev.mysql.com/doc/refman/8.4/en/implicit-commit.html)

## Pool acquisition cancellation

An optional `AbortSignal` cancels checkout while it waits in the queue, dials
a connection, or checks the borrowed socket. Cancellation preserves other
leases and pending order. A cancelled dial owns its physical slot until
cleanup finishes. Once a lease starts, operation-level cancellation applies.

## Minimum TLS version

The MySQL connection target accepts a minimum TLS version of TLS 1.2 or 1.3
in verified mode. The default remains TLS 1.2. Pools capture the requested
minimum at construction and carry it into every new physical connection.
The runtime enforces the floor during negotiation, before MySQL login.
[Node.js TLS context options](https://nodejs.org/docs/latest-v22.x/api/tls.html#tlscreatesecurecontextoptions)

## Negotiated TLS session details

`SessionInfo.tls` reports the protocol and IETF cipher suite observed on the
authenticated physical MySQL connection. Direct sessions and pool leases
expose the same immutable snapshot, with no extra SQL commands. The field is
absent on isolated-local connections.
[Node.js TLS socket](https://nodejs.org/docs/latest-v22.x/api/tls.html#tlssocketgetprotocol)

## Wide Unicode result metadata

MySQL converts the Classic protocol catalog marker and column names to the
session result character set. Text, prepared and streamed results preserve
column names and origin under UCS-2, UTF-16 BE/LE and UTF-32 BE. The decoder
uses the exact encoded `def` marker for names and the separate value
collation for row decoding. Malformed name encodings fail closed.
[MySQL connection character sets](https://dev.mysql.com/doc/refman/8.4/en/charset-connection.html) ·
[Column Definition](https://dev.mysql.com/doc/dev/mysql-server/8.4.13/page_protocol_com_query_response_text_resultset_column_definition.html)

## Native session counters

`readMysqlSessionCounters` reads a fixed set of ten `SHOW SESSION STATUS`
values for traffic, client statements, native prepared commands and internal
temporary tables. It preserves full unsigned 64-bit precision, follows the
same connection and queue as ordinary queries, and needs no administrative
privileges. The status command can itself affect some counters.
[MySQL server status variables](https://dev.mysql.com/doc/refman/8.4/en/server-status-variables.html)

## Native diagnostic codes

`readMysqlDiagnostics` uses `SHOW COUNT(*) WARNINGS` and a bounded
`SHOW WARNINGS` page in one serialized native operation. It returns the
native count and immutable severity and code pairs. The count includes
conditions whose rows MySQL omitted under `max_error_count`. It observes the
current session diagnostics, which other statements may replace.
[MySQL SHOW WARNINGS](https://dev.mysql.com/doc/refman/8.4/en/show-warnings.html)

## Native prepared statement description

`describeMysqlPreparedStatement` exposes the frozen native prepare-time
parameter and result definitions and warning count. It consumes both
declared metadata groups under the existing size limits, then sends the
native close for the temporary handle. It works on direct sessions and
active pooled leases. Execution metadata can differ with the bound values
and later results.
[MySQL COM_STMT_PREPARE](https://dev.mysql.com/doc/dev/mysql-server/8.4.13/page_protocol_com_stmt_prepare.html)

## Evidence ledger (same main revision)

| ID | Workflow run(s) | Observed result / limitation |
|---|---|---|
| E1 | [Native MySQL / TLS](https://github.com/NuBlox/NuBloxSQL/actions/runs/45721118918), [docs baseline](https://github.com/NuBlox/NuBloxSQL/actions/runs/45721118912) | Required docs and both native/TLS jobs succeeded |
| E2 | [Current release qualification](https://github.com/NuBlox/NuBloxSQL/actions/runs/45721118965) | 8.4.13 and 9.7.4 local/TLS, 26.10.0 local; aggregate evidence succeeded; Innovation TLS unqualified |
| E3 | [Least privilege](https://github.com/NuBlox/NuBloxSQL/actions/runs/45721118961), [CodeQL](https://github.com/NuBlox/NuBloxSQL/actions/runs/45721119182) | Jobs succeeded; no independent assessment or individual findings audit inferred |
| E4 | [Cache concurrency](https://github.com/NuBlox/NuBloxSQL/actions/runs/45721119188) | Quota 4 and verified-TLS quota 8 jobs succeeded |
| E5 | [TLS cache endurance](https://github.com/NuBlox/NuBloxSQL/actions/runs/45721118970) | Workload and evidence checks succeeded, not a multi-day claim |
| E6 | [Outages/recovery](https://github.com/NuBlox/NuBloxSQL/actions/runs/45721118969), [durable write](https://github.com/NuBlox/NuBloxSQL/actions/runs/45721118910), [TLS write](https://github.com/NuBlox/NuBloxSQL/actions/runs/45721119031) | Executed fault and write jobs succeeded; extended soak + evidence skipped |
| E7 | [Internal profile](https://github.com/NuBlox/NuBloxSQL/actions/runs/45721119201), [concurrent comparison](https://github.com/NuBlox/NuBloxSQL/actions/runs/45721118967), [TLS comparison](https://github.com/NuBlox/NuBloxSQL/actions/runs/45721119027) | Jobs succeeded; report snapshots and original ZIP verification recorded below |
| E8 | [Package security](https://github.com/NuBlox/NuBloxSQL/actions/runs/45721119007), [release provenance](https://github.com/NuBlox/NuBloxSQL/actions/runs/45721118917) | Node22/24 and provenance checks succeeded; package not authorised for sale |
| E9 | [Legacy/baseline version qualification](https://github.com/NuBlox/NuBloxSQL/actions/runs/45721118930) | 8.0.44 and 8.4.11 local/TLS succeeded; not a production support declaration |

Performance artifact metadata observed: concurrent comparison 15071907581 (expires 2026-12-09), native profile 15072217619 (expires 2026-12-09), TLS comparison 15071224213 and decision 15071982435 (expire 2027-01-24). Each identifies the audited main SHA. Original archives have been recovered and independently verified; retain the separately delivered owner bundle permanently. No comparative speed or memory claim from this ledger alone.

## Preserved performance report snapshots

The [baseline report snapshot](evidence/mysql-performance-aa0e3b94.json) retains seven JSON reports from the original three workflow job logs, including 48 comparative trial summaries, ten synthetic stage summaries and both repeated-run analyses. It preserves original reported metrics, strips the runner-local path, and records source revision, run/job IDs and GitHub-reported artifact ZIP digests. It is not a byte-for-byte copy of the original ZIP archives. On 2026-11-25 all four original ZIPs were recovered and their SHA-256 digests, CRC integrity and six report revisions/statuses independently verified. The [archive verification manifest](evidence/mysql-performance-aa0e3b94-archives.json) records exact original and member digests; the original ZIPs were packaged separately for owner retention, not stored in Git.

| Workload | Local TCP p50 ratio (native / mysql2) | Verified TLS p50 ratio |
|---|---:|---:|
| Connection only | 0.525636 | 0.951894 |
| Prepared sequential | 1.139433 | 1.150350 |
| Prepared concurrent | 1.455896 | 1.229234 |

Ratios are geometric means of paired run summaries, not throughput ratios. Reference is mysql2 3.24.6. Transports use different pinned server versions (8.4.11 local, 8.4.13 TLS), so this is not a controlled TLS overhead experiment. Both analyses report inconclusive evidence (two runs, two rounds, 12 operations per trial, concurrency 2). Concurrent prepared execution is a WP30 investigation candidate, not a proven bottleneck attribution or justification for skipping WP10/WP20. Refresh on a frozen candidate with larger matched workloads. Original ZIP digest verification is complete; durable owner storage of the separately delivered archive bundle remains necessary.

## Ranked execution queue

| Rank | Work package | Deliverable and acceptance |
|---|---|---|
| 1 | WP00 | #489 merged and post-merge CI verified; #492 report snapshot merged; original ZIP digests verified, manifest recorded here. |
| 2 | WP00 | Complete clause-level protocol/test traceability and reconcile stale README/RELEASE/DRIVER scope descriptions with E2/E6; preserve all commercial gates. |
| 3 | WP10 | #497 merged: exact unsigned 64-bit acknowledgement fields; safe number or bigint, bounded allocation reader, synthetic and live high AUTO_INCREMENT tests. Follow with P054 cursor fallback safety, P039 binary DECIMAL validation and P056 cursor batch resource limits. |
| 4 | WP10 | Audit framing, metadata strings, auth flags, all supported type/collation bounds; implement coverage-guided bounded fuzz harness with reproducible seeds and regression corpus. |
| 5 | WP20 | First-class negotiated capability discovery and catalogue API, with permission-scoped live tests and explicit exclusions. |
| 6 | WP20 | Scoped transaction isolation/access/savepoint API, expanded bind fidelity, streaming/batch designs. |
| 7 | WP30–60 | Workload-matched performance, endurance, usability and deployment qualification in programme order; establish real baseline before setting thresholds. |
| 8 | WP70 | External/owner/security/legal/support approvals and ruleset #328; release issue #421 remains open. |

G1/G2/G3/G4/G5/G6/G7/G8/G11 have engineering evidence to varying degrees; G9/G10 and all final sign-offs remain open. Main ruleset 25231727 was read live: active, strict required checks, only docs context required, no bypass actors. Do not weaken it. No commercial decision changes made.

WP00 engineering baseline established by #491–#496, including 58 clause assessments, exact-revision benchmark reports, original archive verification and status reconciliation. Remaining clause gaps transfer explicitly to WP10/WP20 rather than delaying fixes. Owner archive custody remains outstanding; no release gate or independent approval is closed by this baseline.

### WP20 / C25 schema discovery candidate

Following #514 (58 executed PR checks passed; merged at d91ad0d), introduce bounded privilege-scoped schema pages via native prepared INFORMATION_SCHEMA.SCHEMATA reads. Official references: [SCHEMATA](https://dev.mysql.com/doc/refman/8.4/en/information-schema-schemata-table.html) and [SELECT prepared LIMIT](https://dev.mysql.com/doc/refman/8.4/en/select.html). Four additive reviewed preview exports, no root subpath or runtime dependency changes. Tests cover binding, bounds, strict row shape, immutable output, error propagation, server agreement, cancellation, expired leases, packaged usage and restricted TLS visibility. Catalogue snapshot, tables/columns, indexes, keys and complete permission interpretation are excluded. New qualification pending. The dated baseline above is retained unchanged as historical evidence.

The first #515 qualification exposed an invalid test assumption: the restricted TLS principal could see the performance_schema name on both MySQL 8.4.13 and 9.7.4. A visible name is not proof of SELECT privileges. The revised disposable fixture provisions an unrelated application schema with no grant to the restricted principal and tests its absence, direct SELECT denial, exact agreement with SHOW DATABASES under the same identity, positive application visibility and existing write denials. The protected mysql schema exclusion is retained for this fixture. The driver does not filter server-visible system names. See [SHOW DATABASES](https://dev.mysql.com/doc/refman/8.4/en/show-databases.html). Fresh full qualification required; no production changes in this corrective commit.

### WP20 / C25 table and view discovery candidate

#515 passed 57 executed PR checks (two scheduled skips), merged at 5d3d26b. The next increment adds exact schema-bound INFORMATION_SCHEMA.TABLES pages, preserving TABLE_TYPE and nullable ENGINE/TABLE_COLLATION per the [MySQL TABLES specification](https://dev.mysql.com/doc/refman/8.4/en/information-schema-tables-table.html). Tests compare native prepared discovery with SHOW FULL TABLES, verify table/view and temporary-table boundaries, bound hostile names as data, check expired leases and restricted visibility, and compile/package the three additive root exports. No additional credentials or dependency, no change to release gates. Fresh qualification pending.

### WP20 / C25 declared column discovery candidate

#516 merged at f9b0139; post-merge 56 successful checks and two skips. Add bounded exact schema/table discovery using [INFORMATION_SCHEMA.COLUMNS](https://dev.mysql.com/doc/refman/8.4/en/information-schema-columns-table.html). Preserve server-declared type, nullability, charset, collation and ordinal position (including privilege-filtered gaps). Three additive preview exports; no dependencies or release gate changes. Defaults, generation expressions, indexes and constraints remain excluded. No snapshot or permission inference. Tests cover native SHOW FULL COLUMNS agreement, views, bound names, restricted visibility, immutable results and packaged TypeScript contract. Qualification pending.

### WP20 / C25 index discovery candidate

`listMysqlIndexes(session, schema, table, options?)` reads a bounded page of
immutable index key parts using exact bound schema and table names. It preserves
functional expressions, uniqueness, visibility, prefix length and direction.
Composite indexes can span pages, and concurrent DDL can change page boundaries.
Pass `includeCardinality: true` to add `cardinalityEstimate` to each key part.
This is MySQL's estimated number of distinct keys for the index prefix ending
at that position, as a `bigint` or native `null`. The query uses the caller's
existing `information_schema_stats_expiry` setting. The default query and object
shape omit cardinality.
[MySQL INFORMATION_SCHEMA.STATISTICS](https://dev.mysql.com/doc/refman/8.4/en/information-schema-statistics-table.html)

### WP20 / C25 primary and foreign key discovery

`listMysqlKeys(session, schema, table, options?)` reads visible primary and outbound foreign key components through one prepared query. Use exact catalogue names. Each row carries the local column position and, for a foreign key, the referenced schema, table, column, and position when the engine reports it. Options use the existing page bounds, deadline, and cancellation contract. Composite keys can span pages. Empty results reflect the caller's visible catalogue, and concurrent DDL can change page boundaries. See [MySQL 8.4 KEY_COLUMN_USAGE](https://dev.mysql.com/doc/refman/8.4/en/information-schema-key-column-usage-table.html).

### WP20 / C25 constraint discovery

`listMysqlConstraints(session, schema, table, options?)` returns visible primary, foreign, unique and check constraints, one immutable row per constraint. CHECK rows include server-reported enforcement and the expression when visible. Foreign key rows include server-reported update and delete actions when visible. Use `listMysqlKeys` for foreign and primary key columns and `listMysqlIndexes` for unique index components. The enforcement field describes the catalogue declaration. Runtime session settings can affect statement enforcement. See [TABLE_CONSTRAINTS](https://dev.mysql.com/doc/refman/8.4/en/information-schema-table-constraints-table.html), [CHECK_CONSTRAINTS](https://dev.mysql.com/doc/refman/8.4/en/information-schema-check-constraints-table.html), and [REFERENTIAL_CONSTRAINTS](https://dev.mysql.com/doc/refman/8.4/en/information-schema-referential-constraints-table.html).

### WP20 / C25 direct foreign key dependencies

`listMysqlDependencies(session, schema, table, direction, options?)` pages through incoming or outgoing foreign key column pairs for a visible catalogue table. Each pair identifies the referencing table and column and the referenced table and column, including cross-schema and self-referential edges. Group components by referencing schema, table and constraint name to assemble composite edges. A self-reference appears in both directions. The API reads direct declared relationships from the caller's privilege-scoped catalogue. Transitive closure, view dependency analysis, and a consistent schema snapshot are outside this contract. See [KEY_COLUMN_USAGE](https://dev.mysql.com/doc/refman/8.4/en/information-schema-key-column-usage-table.html) and [MySQL foreign key constraints](https://dev.mysql.com/doc/refman/8.4/en/create-table-foreign-keys.html).

### WP20 managed transaction controls

Pass `isolationLevel` and optionally `accessMode` to `session.transaction(work, options)` on a direct session or pooled lease. The isolation override uses the server's next-transaction scope. Access mode applies to the current managed transaction. An uncertain start after configuring isolation discards the connection to prevent state leakage. For partial rollback, use `mysqlSavepoint(tx, name)`, `mysqlSavepoint(tx, name, 'rollback')` or `mysqlSavepoint(tx, name, 'release')` inside the callback. Savepoint names accept 1–64 ASCII letters, digits and underscores and must begin with a letter or underscore. MySQL owns reuse, rollback and release semantics. See [SET TRANSACTION](https://dev.mysql.com/doc/refman/8.4/en/set-transaction.html) and [SAVEPOINT](https://dev.mysql.com/doc/refman/8.4/en/savepoint.html).

### WP20 MySQL session state observation

`readMysqlSessionState(session, options?)` returns an immutable point-in-time snapshot of the active schema, autocommit, native transaction status, session transaction defaults, time zone, SQL mode, and character-set settings. It runs one prepared read on the direct or leased connection. The transaction defaults can differ from an active transaction's overrides. The snapshot describes the server response to the read. Subsequent operations may change state, and the driver does not cache this result or use it to change decoding. The read works independently of the server's configurable notification trackers. See [MySQL server system variables](https://dev.mysql.com/doc/refman/8.4/en/server-system-variables.html) and [server tracking of client session state](https://dev.mysql.com/doc/refman/8.4/en/session-state-tracking.html).

The session snapshot normalizes textual fields inside MySQL before transfer. This preserves Unicode schema names when the caller sets `character_set_results` to binary or a more limited character set.

### WP20 native exact DECIMAL binding

Use `new MysqlDecimal('12345678901234567890.001')` where a prepared query, statement or cursor accepts a `BindValue`. The driver sends the exact fixed-point text as native `MYSQL_TYPE_NEWDECIMAL`. The input accepts an optional minus sign, an integer part and an optional fractional part, up to 65 total digits and 30 fractional digits. Use a leading zero for fractions smaller than one. MySQL applies the target expression and column's rounding or range rules. Both result protocols continue to expose DECIMAL values as lossless strings that can be supplied to the constructor. See [MySQL fixed-point types](https://dev.mysql.com/doc/refman/8.4/en/fixed-point-types.html), [COM_STMT_EXECUTE](https://dev.mysql.com/doc/dev/mysql-server/8.4.11/page_protocol_com_stmt_execute.html), and [binary protocol values](https://dev.mysql.com/doc/dev/mysql-server/8.4.11/page_protocol_binary_resultset.html).

### WP20 native bulk INSERT batch

`insertMysqlRows(executor, {schema, table, columns}, rows, options?)` sends one prepared multi-row INSERT. Every value is bound and each identifier is quoted. The batch shares the existing prepared limit of 64 total values, so divide 64 by the column count to determine the largest batch. The returned acknowledgement preserves the native affected-row count, insert ID and warnings. For multiple batches on InnoDB, call the helper with the transaction callback's executor and pass operation options to the enclosing transaction. MySQL determines statement failure and durability from the storage engine and transaction context. The helper sends each batch once, with no file transfer or automatic subdivision. See [MySQL INSERT syntax](https://dev.mysql.com/doc/refman/8.4/en/insert.html) and [INSERT optimisation](https://dev.mysql.com/doc/refman/8.4/en/insert-optimization.html).

### WP30 binary result decoding

A CPU profile of eight 2,000-sample internal rounds identified binary row decoding as the largest named driver frame (198 ms self time in the sampled profile). The decoder now reads the NULL bitmap and DECIMAL directly from the packet buffer. It keeps the same reserved-bit, length, decimal grammar and trailing-byte checks. See the [MySQL 8.4 binary resultset specification](https://dev.mysql.com/doc/dev/mysql-server/8.4.11/page_protocol_binary_resultset.html).

Baseline commit `053b1cf`. Paired runs used Node 24.22.3 on the same Linux x64 environment, alternating baseline and candidate across eight rounds, with a warm-up and an explicit GC before each sample. The synthetic sample decoded and materialized 256,000 mixed integer, character and DECIMAL rows per round. The isolated MySQL 8.4.13 sample used 75 cached prepared reads per round, each returning 1,000 rows of the same types.

| Workload | Baseline rows/s by round | Candidate rows/s by round | Median baseline → candidate |
| --- | --- | --- | --- |
| Synthetic decoder | 1842729, 1714189, 1708692, 1880860, 1861132, 2020843, 1875124, 1933980 | 2011853, 2027201, 2101310, 2203286, 2028476, 2327053, 1883225, 2169318 | 1,868,128 → 2,064,893 |
| Isolated live cached mixed rows | 291986, 401455, 244080, 400657, 444264, 425901, 508556, 478058 | 462270, 329550, 546892, 473839, 527057, 579590, 505021, 604906 | 413,678 → 516,039 |

Median client CPU time per live sample was 208 ms baseline and 152 ms candidate. The general isolated live smoke profile passed on both revisions and returned lower throughput in its candidate run. The smoke runs were unpaired. Results describe the measured workloads on this host. The matched competitor, verified-TLS and release hardware programme measurements remain outstanding.

### WP20 / NBX-015 native transaction tracker decoding

Negotiated command OK and replacement EOF packets now decode the eight
position flags of the transaction state tracker. The transaction
characteristics tracker preserves the server's length-encoded text, including
an empty payload. The driver never executes characteristics received from
the server. Absence of a notification conveys no authoritative state.
On MySQL 8.4.13, a connection which switched from CHARACTERISTICS to OFF
still emitted state records for a subsequent explicit transaction in the
local fixture. This increment treats observed records as per-response
notifications and leaves transaction ownership with the existing native
status checks. See the [MySQL C API tracker contract](https://dev.mysql.com/doc/c-api/8.4/en/mysql-session-track-get-first.html)
and [server tracker configuration](https://dev.mysql.com/doc/refman/8.4/en/session-state-tracking.html).

### WP20 / NBX-019–020 stored routine catalogue

`listMysqlRoutines` pages through the stored procedures and functions visible
to the current session in an exact schema. Definitions stay out of inventory
pages. `getMysqlRoutineDefinition` accepts the exact schema, name and kind,
and returns the server's body when visible. A null result means no matching
visible row. A null body on a returned row means MySQL withheld the body.
Bodies above 1 MiB are rejected without returning their contents. This is
routine body retrieval, with parameter discovery and complete DDL retrieval
still pending. See the [MySQL ROUTINES view](https://dev.mysql.com/doc/refman/8.4/en/information-schema-routines-table.html).

Routine names, types and visible definitions are transferred as UTF-8 binary fields so session result charset conversion preserves catalogue text. The 1 MiB limit applies to the normalized body bytes.

### WP20 / NBX-022 prepared statement batches

`executeMysqlBatch(session, sql, bindings, {mode, signal, timeoutMs})`
submits at most 64 ordered parameter sets and stops at the first rejection.
Input is bounded to 16 MiB, including execute packets and declared
`MysqlLongData` lengths. The driver checks the entire batch before
preparation or source invocation. Each attempted item starts its own
sources. The `mysql.prepared-long-data-batch` session capability identifies
this facility. Retained results share the existing 64 MiB estimated
materialization limit. The remaining result budget applies while each
native response is decoded. Exceeding it during a response retires that
connection and preserves earlier receipts. The batch deadline defaults to
15 seconds and includes preparation and managed transaction execution.
Prepared-handle cleanup follows the session's own deadline.

In non-atomic mode the driver reuses one existing native prepared handle.
Use the session or lease exclusively during the call. Prior acknowledged
items retain the physical session's normal commit semantics. Atomic mode
uses the existing managed transaction and accepts INSERT, UPDATE, DELETE
or REPLACE with that keyword first. Use rollback-capable tables and side
effects, including those of triggers. Retained results are statement
acknowledgements and the batch outcome records the confirmed transaction
boundary. Atomic mode uses the existing scoped prepared path and its
configured cache policy.

A server SQL error is reported at its item index when the connection stays
usable. If a streamed command retires the connection, the batch throws
`MysqlBatchError` with the original server error, prior receipts and the
in-progress index. In-progress status alone does not establish
transmission or durability. Atomic mode reports a rollback only when the
managed transaction confirms it. The driver never automatically replays
any item.
See [COM_STMT_EXECUTE](https://dev.mysql.com/doc/dev/mysql-server/8.4.11/page_protocol_com_stmt_execute.html)
and [MySQL implicit commits](https://dev.mysql.com/doc/refman/8.4/en/implicit-commit.html).

### WP20 / NBX-019 and NBX-020 stored routine parameters

`listMysqlRoutineParameters(session, schema, name, kind, options?)` returns immutable, paginated parameter declarations in ordinal order. The row at position zero is the function return type with mode `RETURN` and a null name. Other rows expose declared `IN`, `OUT`, or `INOUT` mode, SQL type text, and the character set and collation when available. The exact schema, name and kind are bound, and MySQL determines catalogue visibility using the caller's privileges. An empty page can represent a parameterless procedure or a missing or inaccessible routine. See [MySQL INFORMATION_SCHEMA.PARAMETERS](https://dev.mysql.com/doc/refman/8.4/en/information-schema-parameters-table.html).

### WP20 / NBX-019 and NBX-020 trigger catalogue

`listMysqlTriggers(session, schema, options?)` returns immutable declarations in binary trigger-name order for one exact schema. Each row preserves the triggering table, event, timing and MySQL's activation order among triggers with the same table, event and timing. The authenticated principal's MySQL privileges govern visibility. See [MySQL INFORMATION_SCHEMA.TRIGGERS](https://dev.mysql.com/doc/refman/8.4/en/information-schema-triggers-table.html).

### WP20 / NBX-019 and NBX-020 scheduled event catalogue

`listMysqlEvents(session, schema, options?)` returns privilege-scoped, immutable event declarations in binary event-name order. Each result includes the event's status, completion policy, defining time zone and one-time or recurring schedule. Schedule timestamps remain in the event's defining time zone. Legacy `SLAVESIDE_DISABLED` and current `REPLICA_SIDE_DISABLED` server values both report as `REPLICA_SIDE_DISABLED`. See [MySQL INFORMATION_SCHEMA.EVENTS](https://dev.mysql.com/doc/refman/8.4/en/information-schema-events-table.html).

### WP20 / NBX-019 and NBX-020 declared partition catalogue

`listMysqlPartitions(session, schema, table, options?)` returns the caller's visible partition and subpartition declarations in MySQL ordinal order. Rows include names, methods, expressions and any range or list description MySQL provides. A partition can span pages when it has subpartitions. Empty pages can represent an unpartitioned, missing or inaccessible table. See [MySQL INFORMATION_SCHEMA.PARTITIONS](https://dev.mysql.com/doc/refman/8.4/en/information-schema-partitions-table.html).

### WP20 / NBX-019 declared column attributes

`listMysqlColumns` reports `visible` for implicit column-list visibility and `generation` for virtual or stored generated columns. Generation includes the declared expression and storage mode. Ordinary columns, including those with a generated default, report a null generation. Current results include both attributes. Their declaration permits older consumer-created metadata objects. See [MySQL INFORMATION_SCHEMA.COLUMNS](https://dev.mysql.com/doc/refman/8.4/en/information-schema-columns-table.html).

`spatialReferenceSystemId` preserves an explicit unsigned SRID on a visible
column, including zero. MySQL's null declaration is omitted from the metadata.
`getMysqlSpatialReferenceSystem` looks up an exact ID through the caller's
native session and preserves MySQL's WKT definition and nullable authority
metadata. A missing catalogue entry returns `null`.
`listMysqlSpatialReferenceSystems` returns matching bounded metadata pages
in numeric SRID order, with continuation through `nextOffset`.
[MySQL spatial reference systems catalogue](https://dev.mysql.com/doc/refman/8.4/en/information-schema-st-spatial-reference-systems-table.html)

### WP20 / NBX-020 native object definitions

`getMysqlObjectDefinition` runs the native `SHOW CREATE` form for a database, table, view, procedure, function, trigger or event. Definition text comes directly from the server under the caller's privileges and SQL mode. A server-withheld routine definition is null. Server errors for missing objects and denied privileges preserve the driver error contract. The operation serializes UTF-8 normalization and restoration on one connection under a single deadline. See [MySQL SHOW Statements](https://dev.mysql.com/doc/refman/8.4/en/show.html).

### WP20 / NBX-019 MySQL storage engines and row formats

`listMysqlStorageEngines` reads the server-wide engine inventory, default and availability flags, and advertised transaction, XA and savepoint support. A null capability is a server omission. `listMysqlTables` includes the server-reported `rowFormat` for each visible persistent table, including compressed row formats when reported. Engine-specific page compression and tablespace details are distinct. See [MySQL INFORMATION_SCHEMA.ENGINES](https://dev.mysql.com/doc/refman/8.4/en/information-schema-engines-table.html) and [MySQL INFORMATION_SCHEMA.TABLES](https://dev.mysql.com/doc/refman/8.4/en/information-schema-tables-table.html).

### WP20 / NBX-019 InnoDB tablespaces

`listMysqlInnoDbTablespaces` is a bounded instance inventory for MySQL callers with `PROCESS`. It reports logical names, row formats, native and compressed page sizes, exact unsigned file and allocation byte counts, encryption and state. A compressed page size of zero means InnoDB reports no compressed row-format page size. File and allocated sizes can differ for sparse files. File paths and non-InnoDB mappings are outside this contract. See [MySQL INFORMATION_SCHEMA.INNODB_TABLESPACES](https://dev.mysql.com/doc/refman/8.4/en/information-schema-innodb-tablespaces-table.html).

### WP20 / NBX-020 MySQL account identity and role visibility

`readMysqlAccountIdentity` reads the client account, effective privilege account, authenticating proxy account when applicable and current role text in one bound read. `listMysqlRoles` pages through roles currently active or applicable to the caller. Applicable rows preserve each server-reported grant route. These reads use the same authenticated session and need no administrative account. See [MySQL Information Functions](https://dev.mysql.com/doc/refman/8.4/en/information-functions.html), [ENABLED_ROLES](https://dev.mysql.com/doc/refman/8.4/en/information-schema-enabled-roles-table.html), and [APPLICABLE_ROLES](https://dev.mysql.com/doc/refman/8.4/en/information-schema-applicable-roles-table.html).

### WP20 / NBX-020 current effective MySQL grants

`readMysqlEffectiveGrants` returns immutable native grant and partial-revoke statements for the caller, expanded through the roles currently enabled on that connection. It asks MySQL to resolve inherited privileges. Role discovery, UTF-8 normalization, `SHOW GRANTS` and restoration share a serial operation and deadline. The API limits enabled roles and returned statements and exposes no account authentication metadata. See [MySQL SHOW GRANTS](https://dev.mysql.com/doc/refman/8.4/en/show-grants.html).

### WP20 / NBX-019 MySQL character sets and collations

`listMysqlCharacterSets` returns the server's character set inventory with default collations and maximum encoded byte widths. `listMysqlCollations` returns the server-version inventory in binary name order with IDs, compiled and default flags, and padding behaviour. An optional exact character set filter narrows the page. Compare table collation names to this inventory to determine their character sets; column metadata already carries both values. `readMysqlCharacterDefaults` reports global server defaults and the calling session's database defaults with its selected schema. See [CHARACTER_SETS](https://dev.mysql.com/doc/refman/8.4/en/information-schema-character-sets-table.html) and [COLLATIONS](https://dev.mysql.com/doc/refman/8.4/en/information-schema-collations-table.html).

### Native InnoDB table and partition storage

`listMysqlInnoDbTableStorage` pages through the InnoDB dictionary by table ID and associates each physical table, partition or subpartition with its tablespace ID and logical name. A shared tablespace can be referenced by several rows. A dictionary row can have a null tablespace name when the server exposes no matching row. MySQL requires `PROCESS`. Names use MySQL's dictionary spelling, which includes filename escaping and partition markers. The query exposes logical metadata and excludes filesystem paths. See [INNODB_TABLES](https://dev.mysql.com/doc/refman/8.4/en/information-schema-innodb-tables-table.html) and [INNODB_TABLESPACES](https://dev.mysql.com/doc/refman/8.4/en/information-schema-innodb-tablespaces-table.html).

### Native MySQL typed caller grants

`readMysqlPrivilegeGrants` reports typed global, schema, table, column, procedure and function grant rows for the authenticated session, with active roles expanded by MySQL. Dynamic privileges retain their server keyword. Each row preserves whether it is a grant or partial revoke, plus the server's grant-option flag. Schema names retain MySQL's wildcard spelling. The API returns grant declarations in deterministic statement order, so callers should evaluate both grants and revokes when assessing a particular action. Account names, role assignments and proxy grants are excluded from the typed rows. Use `listMysqlRoles` and `readMysqlEffectiveGrants` for those native declarations. See [MySQL SHOW GRANTS](https://dev.mysql.com/doc/refman/8.4/en/show-grants.html).

### Native MySQL server configuration

`readMysqlServerConfiguration` reads a fixed set of settings using the caller's connection. It reports server table-name case handling, read-only flags, the global default storage engine, InnoDB file-per-table policy, the session packet limit and the session primary-key policy. The driver can impose a lower packet limit. Read-only settings describe current configuration, and write authorization still depends on grants and the operation. The query requests no paths, credentials or arbitrary system variables. See [MySQL server system variables](https://dev.mysql.com/doc/refman/8.4/en/server-system-variables.html).

### Native MySQL calendar bindings

Use `new MysqlDate('2024-02-29')` and
`new MysqlDateTime('2024-02-29 12:34:56.123456')` in prepared bindings.
The driver sends native `MYSQL_TYPE_DATE` and `MYSQL_TYPE_DATETIME` values.
DATETIME uses a space between date and time and accepts up to six fractional
digits. These types preserve calendar fields without applying timezone
conversion. MySQL applies its calendar and SQL-mode rules, including how it
handles zero and incomplete dates, and the target fractional precision.
DATE and DATETIME results remain strings.
[MySQL DATE and DATETIME types](https://dev.mysql.com/doc/refman/8.4/en/datetime.html) · [MySQL binary protocol values](https://dev.mysql.com/doc/dev/mysql-server/8.4.11/page_protocol_binary_resultset.html)

### MySQL pool queue admission

`createDatabasePool(target, {maxConnections, maxPendingAcquisitions})`
accepts a queue ceiling of 1–1,024 waiters. The default remains 1,024.
A full queue rejects new checkouts with `RESOURCE_LIMIT` before they
can allocate a waiter, start a dial or run SQL. FIFO ordering continues
for accepted waiters. Cancelling one queued checkout makes room for a
new arrival without disturbing the active lease.

### MySQL pool connection lifetime

Set `maxConnectionLifetimeMs` to retire native sessions between leases after
a configured elapsed lifetime. An active borrower retains ownership through
callback completion. An expired native session retains its physical pool slot
until close completes. The next borrower receives a fresh native session.
[MySQL connection interfaces](https://dev.mysql.com/doc/refman/8.4/en/connection-interfaces.html)

### Baltic MySQL result collations

Literal text and native prepared results decode all four MySQL latin7 and
three cp1257 collations. The decoder preserves the Baltic character
repertoires and rejects unassigned cp1257 bytes. Result column collation IDs
and Unicode conversions are checked against native MySQL. [MySQL Baltic character sets](https://dev.mysql.com/doc/refman/8.4/en/charset-baltic-sets.html)

### Native MySQL TIME binding

Pass `new MysqlTime('-26:03:04.123456')` in prepared bindings to send a signed
duration as native `MYSQL_TYPE_TIME`. Use two or three hour digits, two
minute and second digits and up to six fractional digits. The constructor
validates the range from `-838:59:59.000000` to `838:59:59.000000` before
execution. MySQL applies the target column or expression's fractional
precision. TIME result values continue to use strings.
On MySQL 9.7.4 and 26.10.0, fractional native parameters in the final hour
can return server error 1690. These versions accept string bindings with
`CAST(CAST(? AS CHAR) AS TIME(6))` for the affected values.
[MySQL TIME type](https://dev.mysql.com/doc/refman/8.4/en/time.html) · [MySQL binary protocol values](https://dev.mysql.com/doc/dev/mysql-server/8.4.11/page_protocol_binary_resultset.html)

### MySQL catalogue result character sets

Schema, index, key, constraint and foreign-key dependency discovery preserve
catalogue names and the server's rendered expressions across session result
character sets. Their native prepared reads project catalogue text as UTF-8
binary values and leave the caller's character-set settings in effect.
[MySQL connection character sets](https://dev.mysql.com/doc/refman/8.4/en/charset-connection.html)

### Native MySQL column defaults

`listMysqlColumns` reports the server's `AUTO_INCREMENT` declaration and
returns `COLUMN_DEFAULT` as an immutable literal or expression value, using
MySQL's `DEFAULT_GENERATED` flag. Both an absent default clause and explicit
`DEFAULT NULL` appear as `null`. Defaults are MySQL's rendered catalogue
metadata. On MySQL 8.4.13 the native catalogue rendered the supplementary
character in a UTF-8 default as `?`, even with UTF-8 results enabled.
[MySQL INFORMATION_SCHEMA.COLUMNS](https://dev.mysql.com/doc/refman/8.4/en/information-schema-columns-table.html)

### Native MySQL view declarations

`listMysqlViews(session, schema, options?)` returns an immutable page of
view declarations in binary name order, under the caller's native catalogue
visibility. MySQL 8.4.13 exposes declaration fields for views granted
`SELECT` alone.
Each entry reports SQL security mode, check option, server-reported
updatability, and the character set and collation recorded at view creation.
Updatability describes the view and grants still govern each statement.
Use `getMysqlObjectDefinition` to request view definition text.
[MySQL INFORMATION_SCHEMA.VIEWS](https://dev.mysql.com/doc/refman/8.4/en/information-schema-views-table.html)

### Native MySQL view dependencies

`listMysqlViewDependencies` lists direct incoming or outgoing dependencies for an exact schema and object name. MySQL exposes base tables and nested views through the same table-usage view. Stored function edges carry a separate `function` label. The result follows the caller's catalogue visibility. MySQL can omit some references from its own metadata, including cross-schema stored function references observed on MySQL 8.4.13. Use `listMysqlDependencies` for direct foreign-key relationships. See [VIEW_TABLE_USAGE](https://dev.mysql.com/doc/refman/8.4/en/information-schema-view-table-usage-table.html) and [VIEW_ROUTINE_USAGE](https://dev.mysql.com/doc/refman/8.4/en/information-schema-view-routine-usage-table.html).
