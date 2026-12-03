# Native MySQL requirements index

[Programme #490](https://github.com/NuBlox/NuBloxSQL/issues/490) owns
execution and status. This versioned index preserves all IDs and scope
from [supplement #521](https://github.com/NuBlox/NuBloxSQL/issues/521).
Implementation and regression links are in the [capability and evidence
ledger](MYSQL-CAPABILITY-BASELINE.md) and the
[protocol clause traceability](MYSQL-PROTOCOL-TRACEABILITY.md).
References identify where to review evidence and gaps. They confer no
completion or support status. Qualify each claimed profile separately.

| ID | Requirement | Evidence starting point | Programme work |
| --- | --- | --- | --- |
| NBX-001 | Transport/socket management | C01/C05/C06 | WP10/WP40 |
| NBX-002 | Packet framing and bounded binary primitives | C05 | WP10 |
| NBX-003 | Handshake and connection negotiation | C02/C03 | WP10 |
| NBX-004 | Authentication plugins and switching | C03 | WP10/WP60 |
| NBX-005 | TLS and verified transport security | C04/C29 | WP10/WP40 |
| NBX-006 | Capability negotiation | C02/C24 | WP10/WP20 |
| NBX-007 | Native commands and lifecycle | C07/C08/C10/C15 | WP10/WP20 |
| NBX-008 | Text protocol and multiple results | C10/C11/C14/C15 | WP10/WP20 |
| NBX-009 | Binary protocol | C12/C13/C15 | WP10 |
| NBX-010 | Prepared statements and long data | C07/C08/C09/C26 | WP20 |
| NBX-011 | Exact numeric/temporal/type mapping | C13/C14/C15 | WP10 |
| NBX-012 | Character sets, collations, Unicode | C12/C14 | WP10 |
| NBX-013 | Error classification and redaction | C23 | WP10/WP50 |
| NBX-014 | Transactions, isolation, savepoints, uncertain outcomes | C16/C17 | WP20/WP40 |
| NBX-015 | Session state and reset | C16/C21 | WP20/WP40 |
| NBX-016 | Pooling and isolation | C21 | WP40 |
| NBX-017 | Cancellation and deadlines | C06/C21/C22 | WP40 |
| NBX-018 | Streaming, backpressure, large objects | C18/C19/C20/C26 | WP20/WP40 |
| NBX-019 | Object inventory: tables/views/indexes/keys/constraints/routines/triggers/events and privileged instance objects | C25 | WP20 |
| NBX-020 | Bounded introspection, source retrieval and privilege-aware discovery | C20/C25 | WP20 |
| NBX-021 | Relational dependencies | C25 | WP20 |
| NBX-022 | Bulk/batch execution | C07/C26 | WP20 |
| NBX-023 | Diagnostics and observability | C23/C24/C29 | WP50 |
| NBX-024 | Performance and matched benchmarks | E7 and WP30 | WP30 |
| NBX-025 | MySQL version qualification | E1/E2/E9 and WP60 | WP60 |
| NBX-026 | MariaDB compatibility (separate workstream) | WP80 separate scope | WP80 |
| NBX-027 | Cloud deployment qualification | C27/C30 and WP60 | WP60 |
| NBX-028 | Public API, consumer contracts and packaging | C28/E8 and WP50 | WP50 |
| NBX-029 | Security, reliability and soak qualification | C22/C29/E3/E6 and WP10/WP40 | WP10/WP40 |
| NBX-030 | Commercial release readiness | WP70 and #421 | WP70 |

## Protocol review acceptance criteria
Validate against official specifications before changing existing code: maximum physical payload 0xffffff with exact-multiple empty terminator; sequence wrap; bounded length-encoded integers; handshake before SSLRequest; auth switch and phase-aware AuthMoreData; native password and caching SHA2 version support; RSA OAEP password/scramble XOR and trusted key policy; verified TLS default; capability-aware metadata EOF omission and terminal OK parsing (not a blanket <9-byte test); binary row 0x00 header and bitmap offset two; long-data parameters omit redundant value bytes; exact bigint/decimal and temporal semantics; charset-aware text/blob decoding; no automatic unsafe transaction retries. Keep compression, LOCAL INFILE and optional protocol extensions disabled unless separately implemented and qualified. Verify MariaDB differences independently, including extended capabilities, authentication, JSON, sequences and package support.

## Target matrix
Requested assessment targets: MySQL 8.0, 8.4 LTS, 9.0; MariaDB 10.11 and 11.4; Node 20+. These are assessment targets, not support promises. Preserve existing supported runtime baseline; evaluate lifecycle/security status and current supported MySQL versions before expanding or reducing support. MariaDB is a separate qualification workstream, not a blocker to the current MySQL-first release unless owner changes scope.

Primary references: https://dev.mysql.com/doc/ ; https://dev.mysql.com/doc/dev/mysql-server/latest/ ; https://mariadb.com/kb/en/clientserver-protocol/

## Execution and scope

Map each requirement to source, regression and consumer tests, official
vendor references, live server/runtime evidence and outstanding gaps.
Track implemented, tested, qualified and commercially supported separately.
Work in #490 priority order. Maintain independently researched native code
and zero external runtime dependencies. The original #519/#520 immediate
sequence remains in #521 history. Later evidence and remaining work are
tracked in #490 and the versioned ledgers. The assessment matrix above
preserves the original scope even where later release evidence uses
different versions. Consult [RELEASE.md](RELEASE.md) for current evidence
and exclusions. [#328](https://github.com/NuBlox/NuBloxSQL/issues/328) owns
repository protection and [#421](https://github.com/NuBlox/NuBloxSQL/issues/421)
owns commercial release. No requirement closure here authorizes publication.
