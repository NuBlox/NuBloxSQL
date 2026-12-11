# WP00 — Native Classic protocol clause traceability, part 1

Audited source revision: [302d1378a3f40f8b1402b8df445829e9909b1341](https://github.com/NuBlox/NuBloxSQL/commit/302d1378a3f40f8b1402b8df445829e9909b1341). Parent programme [#490](https://github.com/NuBlox/NuBloxSQL/issues/490); capability register [MYSQL-CAPABILITY-BASELINE.md](MYSQL-CAPABILITY-BASELINE.md). This is a focused implementation/test review of the foundational scalar and response packet clauses, not a complete protocol compliance certification. MySQL 8.4.11 official documentation is the pinned reference; verify relevant differences for other qualified versions. No competing driver source used.

Status: Covered = inspected source and named assertions address the stated clause within the negotiated profile; Partial = a known implementation or evidence gap; Excluded = deliberately unnegotiated or not implemented. No status is commercial release approval. The named tests were inspected, not rerun during this review; fresh PR CI is required.

## Specification references (reviewed 2026-11-25)

- [I: integer encoding](https://dev.mysql.com/doc/dev/mysql-server/8.4.11/page_protocol_basic_dt_integers.html)
- [O: OK packet](https://dev.mysql.com/doc/dev/mysql-server/8.4.11/page_protocol_basic_ok_packet.html)
- [R: ERR packet](https://dev.mysql.com/doc/dev/mysql-server/8.4.11/page_protocol_basic_err_packet.html)
- [E: EOF packet](https://dev.mysql.com/doc/dev/mysql-server/8.4.11/page_protocol_basic_eof_packet.html)
- [C: column definition](https://dev.mysql.com/doc/dev/mysql-server/8.4.11/page_protocol_com_query_response_text_resultset_column_definition.html)

All descriptions below are original engineering requirements derived from these wire contracts, with separate local policy restrictions explicitly identified.

## Clause-to-test mapping

Paths abbreviated: source root packages/driver/src/vendors/mysql; test root packages/driver/tests. Test names quoted from our own repository.

| ID / capability | Required behaviour and reference | Source | Inspected test / assertion | Assessment |
|---|---|---|---|---|
| P001 / C05 | I: unsigned little-endian scalar reads (1, 2, 3, 4, 8 bytes) | protocol/primitives.ts Cursor | mysql-cursor-scalar-read.test.mjs: fixed-width and length-coded fields decode without allocating buffer views; exact 8-byte max and 24-bit 65536 case | Covered for these widths; 6-byte generic reader not exposed |
| P002 / C05 | I: scalar truncation rejects before consuming incomplete value | protocol/primitives.ts Cursor.advance | same file: every truncated scalar and length prefix fails at the field boundary; checks cursor position | Covered |
| P003 / C05 | I: length-coded integer boundaries including 250/251, 65535/65536, 16777215/16777216 and max uint64 | protocol/primitives.ts Cursor.len, size | same scalar test: 250,251,65536,MAX_SAFE_INTEGER; codec.test.mjs existing prepared binding assertions | Every prefix transition and the last safe integer are tested. The length API rejects unsigned values above the JavaScript safe-integer range. |
| P004 / C05,C15 | I: 0xFE integer prefix requires eight following bytes; distinguish response markers in command context | protocol/primitives.ts Cursor.len; protocol/results.ts eofStatus | scalar truncation test includes all 0xFE prefix lengths; result-boundaries.test.mjs EOF flags test rejects short/extra EOF | Covered at parser level |
| P005 / C14 | Length-prefixed variable fields retain empty bytes versus NULL; no read beyond packet | protocol/primitives.ts Cursor.lbytes; text-results.ts | mysql-cursor-scalar-read.test.mjs: length-coded payloads retain zero-copy and NULL semantics; mysql-text-results.test.mjs: NULL markers and empty byte strings are different text values | Covered at selected primitive and text-row level |
| P006 / C15 | O: command OK includes two length-coded counts plus status and warnings for Protocol 4.1 | protocol/results.ts parseOkPacket | result-boundaries.test.mjs: critical command acknowledgements require complete Classic protocol 4.1 OK fields; all short prefixes, NULL counts, status, warning checks | Covered except full uint64 fidelity (P007) |
| P007 / C15 | O + I: both acknowledgement counts support full unsigned 64-bit wire range | protocol/results.ts parseOkPacket; protocol/primitives.ts Cursor.lenInteger; core/contracts.ts QueryResult | mysql-uint64-acknowledgements.test.mjs: both independent counts, malformed/truncated markers, real large insert IDs | Covered: #497 passed boundary, strict consumer and live large AUTO_INCREMENT tests; number or bigint preserves exact values |
| P008 / C11,C15 | O: result-continuation status accepted only on permitted multi-result path | protocol/results.ts ok, acknowledgedOk, assertSingleResult | result-boundaries.test.mjs: prepared statement OK cannot claim SQL success without complete Protocol 4.1 fields; checks status 8 accepted only with allowMultiple | Covered for tested status |
| P009 / C15 | O: EOF-replacement OK and session-track data are negotiated features | protocol/handshake.ts flags; protocol/results.ts parseOkPacket | flags, tracked OK and replacement EOF parsers; live alternate-profile and default connection/pooled/TLS fixtures | Covered for negotiated packet boundaries: #511 passed 58 executed checks; authoritative session state application remains excluded |
| P010 / C23 | R: 0xFF response, LE16 vendor code, marker and five-byte SQLSTATE, remainder message | protocol/results.ts errorPacket; errors.ts | result-boundaries.test.mjs: Protocol 4.1 server errors require a complete marked five-byte SQLSTATE; validates vendor code/state, message, invalid lengths/markers/high bits | Covered for inspected structure; separate message encoding/redaction audit remains |
| P011 / C15 | E: negotiated legacy result terminator includes warning and status fields | protocol/results.ts eofStatus | result-boundaries.test.mjs: EOF flags and warnings are parsed strictly: no silent extra results; exact size and wrong marker rejected | Covered for legacy and default replacement EOF: #511 passed 58 executed checks |
| P012 / C12 | C: six length-prefixed metadata names with original and display identity | protocol/results.ts field | result-boundaries.test.mjs: MySQL protocol 4.1 metadata keeps physical column origin, name and alias; rejects trailing bytes | Covered for qualified UTF-8 metadata. The result-charset regression in mysql-types-live.test.mjs inspects actual identifier bytes and the independent value collation under utf8mb4, latin1, binary and NULL. The driver rejects the observed non-UTF-8 Latin-1 alias. mysql-session-state.test.mjs checks the charset tracker against the server snapshot, including disabled tracking, NULL, reset and pool reuse. Live wire tests show that EXECUTE can emit a different encoding from PREPARE, and successive results within one CALL can differ. The charset notification test places the update at the changed result's terminator, after its metadata. Session-aware decoding remains open |
| P013 / C12 | C: metadata name fields are not row NULLs; zero-length strings permitted | protocol/results.ts field; metadata.ts | result-boundaries.test.mjs: ColumnDefinition41 rejects NULL markers in all six required metadata strings; both parser and consumer, empty strings accepted | Covered |
| P014 / C12 | C: fixed metadata fields retain charset, width, type, flags, decimals and fixed-section size | protocol/results.ts field | result-boundaries.test.mjs origin fixture includes these fields but does not independently assert every field or reserved bytes | Covered for fixed-field extrema/truncation: #504 passed 55 executed checks; reserved-byte semantics and metadata charset/session-state handling remain separate |
| P015 / C20,C22 | Local policy: metadata and result allocation independently bounded; malformed response revokes connection without injecting cleanup command | metadata.ts; adapter.ts | result-boundaries.test.mjs: cumulative column metadata bytes are limited before a second oversized definition is decoded; mysql-result-header-fail-closed.test.mjs: malformed binary result header revokes native session; cursor malformed metadata/EOF tests check socket destroyed and no COM_STMT_CLOSE | Covered for inspected policy cases; not a MySQL wire requirement |

## Connection phase and framing (part 2)

Source reviewed at [c4a5eb3c3df55a223e650813265afc9d913184dc](https://github.com/NuBlox/NuBloxSQL/commit/c4a5eb3c3df55a223e650813265afc9d913184dc). Existing assertions inspected; new conformance fixtures in `mysql-handshake-framing-conformance.test.mjs` require CI before treating them as executed evidence.

Pinned official MySQL 8.4.11 references: [H: HandshakeV10](https://dev.mysql.com/doc/dev/mysql-server/8.4.11/page_protocol_connection_phase_packets_protocol_handshake_v10.html), [L: HandshakeResponse41](https://dev.mysql.com/doc/dev/mysql-server/8.4.11/page_protocol_connection_phase_packets_protocol_handshake_response.html), [S: SSLRequest](https://dev.mysql.com/doc/dev/mysql-server/8.4.11/page_protocol_connection_phase_packets_protocol_ssl_request.html), [A: auth switch](https://dev.mysql.com/doc/dev/mysql-server/8.4.11/page_protocol_connection_phase_packets_protocol_auth_switch_request.html), [N: native password](https://dev.mysql.com/doc/dev/mysql-server/8.4.11/page_protocol_connection_phase_authentication_methods_native_password_authentication.html), [K: caching SHA-2 exchanges](https://dev.mysql.com/doc/dev/mysql-server/8.4.11/page_caching_sha2_authentication_exchanges.html), [F: packet framing](https://dev.mysql.com/doc/dev/mysql-server/8.4.11/page_protocol_basic_packets.html).

| ID / capability | Required behaviour and reference | Source | Inspected test / assertion | Assessment |
|---|---|---|---|---|
| P016 / C02 | H: V10 greeting, 20-byte challenge for implemented plugins, terminators and fixed fields | protocol/handshake.ts greeting | mysql-greeting-security.test.mjs: legitimate greeting preserves exact challenge; rejects bad auth lengths and unexpected bytes | Covered for negotiated profile |
| P017 / C02 | H: reject nonzero reserved bytes and invalid greetings before sending login | protocol/handshake.ts, adapter.ts | mysql-greeting-security.test.mjs: malformed greeting and nonzero reserved bytes close transport; received frames zero | Covered |
| P018 / C02 | H,L,S: request only server-supported required flags; conditional TLS/database flags | protocol/handshake.ts flags | mysql-auth-negotiation.test.mjs: missing prepared-multi/TLS/database flags rejected; new fixture checks every required bit and exact selected masks | Covered for inspected cases; expanded fixture pending |
| P019 / C02 | L,S: correct 32-byte prefix, one-byte auth length, conditional database and plugin fields | protocol/handshake.ts login, sslRequest | new byte-exact login and SSLRequest fixture for Unicode credentials, empty password and database/no database | Covered: byte-exact fixture passed in #494 |
| P020 / C03 | N,K: correct challenge responses and empty-password handling | auth/plugins.ts token | codec.test.mjs checks token lengths; new independent Python hashlib known answers for SHA1/SHA256 Unicode input | Covered: known-answer fixture passed in #494 |
| P021 / C03 | A: supported auth switch preserves exact challenge; malformed or unknown plugin fails closed | protocol/handshake.ts authSwitchRequest, adapter.ts | mysql-auth-negotiation.test.mjs: 20-byte challenge ending in zero, malformed switch, supported switch and one-token exchange | Covered |
| P022 / C03 | K: fast-auth status and full-auth continuation distinguished; no repeated or late switch/continuation | protocol/handshake.ts cachingSha2AuthMore, adapter.ts | mysql-auth-negotiation.test.mjs: exact statuses, repeated continuation, late switch, repeated plugin switches, final OK exactly once | Covered for implemented state machine |
| P023 / C03,C04 | K: full authentication only on verified TLS per local policy; no RSA fallback | adapter.ts | mysql-least-privilege-live.test.mjs: fresh principal fails on plaintext loopback, verified TLS principal connects and queries | Covered in pinned restricted profile; RSA alternative excluded |
| P024 / C04 | S: TLS negotiation precedes login, identity verification required; no downgrade | adapter.ts | mysql-tls-live.test.mjs: trusted CA/hostname, actual server cipher, wrong CA, wrong hostname, plaintext refusal | Covered for tested profiles; direct wire order and rotation tests remain |
| P025 / C03 | Local policy: unsupported plugin cannot elicit credential data; auth errors redacted | auth/plugins.ts, adapter.ts | mysql-auth-negotiation.test.mjs: unsupported greeting plugin even with empty password, no login; mysql-greeting-security.test.mjs: adversarial error text cannot echo secret | Covered for tested scenarios |
| P026 / C02 | L: old response320, length-encoded auth, connection attributes, compression and multifactor extension negotiation | protocol/handshake.ts flags | source does not negotiate these features; no claim of support | Excluded for this profile |
| P027 / C05 | F: 3-byte payload length, sequence byte, exact payload; fragmented/coalesced input | protocol/framing.ts PacketStream | packet-fragmentation.test.mjs: zero-length, split header, max frame with follow-on; codec.test.mjs coalesced frames | Covered |
| P028 / C05 | F: maximum payload 0xffffff, continuation and empty terminator for exact multiple | protocol/framing.ts send, feed | packet-fragmentation.test.mjs: outbound split and exact boundary, inbound waits for terminating empty frame | Covered |
| P029 / C05 | F: sequence advances modulo 256 across exchange and resets for a new command | protocol/framing.ts sequence, reset | packet-fragmentation.test.mjs wrong continuation, zero-byte flood (implicit wrap), unread reset refusal; new explicit bidirectional wrap/reset fixture | Covered: explicit wrap/reset fixture passed in #494 |
| P030 / C05,C22 | Local policy: reject oversized payload/header and zero-byte flood; no writes after transport failure | protocol/framing.ts | packet-fragmentation.test.mjs: 32 MiB exact/overlimit, 1025 empty messages, failed header/payload, stalled write and socket close | Covered for tested resource/failure boundaries |

Important follow-up: the official HandshakeResponse41 page describes CLIENT_SECURE_CONNECTION as removed in 8.0, yet the current implementation treats bit 0x8000 as mandatory and qualified versions have passed. Verify the flag's historical/current meaning and observed advertised capability masks before changing compatibility policy (P018). The raw spec note alone is not a proven live defect.

## Prepared commands and result codecs (part 3)

Source reviewed at [0fc53311257a70a09d93caac8dd46b304d11fd07](https://github.com/NuBlox/NuBloxSQL/commit/0fc53311257a70a09d93caac8dd46b304d11fd07). Part 2 new fixtures passed on PR #494 (55 successful checks, two scheduled skips). Part 3 Unicode correction and new tests passed the #495 qualification suite.

Pinned official references: [P: COM_STMT_PREPARE](https://dev.mysql.com/doc/dev/mysql-server/8.4.11/page_protocol_com_stmt_prepare.html), [X: COM_STMT_EXECUTE](https://dev.mysql.com/doc/dev/mysql-server/8.4.11/page_protocol_com_stmt_execute.html), [B: binary result rows](https://dev.mysql.com/doc/dev/mysql-server/8.4.11/page_protocol_binary_resultset.html), [T: text result rows](https://dev.mysql.com/doc/dev/mysql-server/8.4.11/page_protocol_com_query_response_text_resultset_row.html), [Node 22 TextDecoder options](https://nodejs.org/download/release/latest-jod/docs/api/util.html).

| ID / capability | Required behaviour and reference | Source | Inspected test / assertion | Assessment |
|---|---|---|---|---|
| P031 / C07 | X: command byte, 4-byte statement ID, cursor flag, iteration count 1 | protocol/commands.ts execute | mysql-prepared-encoding-fastpath.test.mjs: single allocation compares original encoder, asserts header fields and zero-param cursor packet | Covered |
| P032 / C07 | X: parameter NULL bitmap with offset 0, new-bind marker and two-byte type/unsigned metadata | protocol/commands.ts execute | same file: multi-byte bitmap and type order, explicit one-NULL wire fields; seeded differential fixtures | Covered within positional parameter profile |
| P033 / C07 | X,B: native numeric, text and byte parameter values; exact length prefixes | protocol/commands.ts valuePacket, execute | same file: signed/unsigned extrema, sliced binary, Unicode, 250/251,65535/65536,0xffffff/0x1000000 prefix transitions | Covered for BindValue categories; typed temporal and other bind APIs not implemented |
| P034 / C07,C20 | Local policy: reject invalid Unicode, unsafe numbers, out-of-range integers and oversized aggregate bind before copying | protocol/commands.ts validateExecuteParameters | same file: invalid bindings and parameter ceiling, invalid later binds and packet allocation, 32 MiB boundary | Covered |
| P035 / C08 | P: prepare acknowledgement identifies statement and declares parameter/column metadata counts | protocol/results.ts prepareOk | result-boundaries.test.mjs: exact negotiated 12-byte reply, id/count/warnings, truncation and reserved-byte failures | Covered at acknowledgement parser; full prepare metadata lifecycle to be traced |
| P036 / C13 | B: row header 0x00, NULL bitmap offset 2; no trailing bytes | types.ts binaryValues | mysql-binary-scalar-fastpath.test.mjs: 64 interleaved columns, all truncated prefixes; type-fidelity.test.mjs: reserved bits across byte boundaries | Covered |
| P037 / C13 | B: signed and unsigned fixed-width numerics including 64-bit extremes | types.ts fixedScalar | mysql-binary-scalar-fastpath.test.mjs: wire widths, 1500 deterministic mixed rows, extrema; type-fidelity.test.mjs explicit BIGINT values | Covered for tested domains: #502 passed 56 checks after correcting the live fixture; text approximate representations preserved |
| P038 / C13 | B: temporal length variants, signed duration, fractional seconds and zero-date preservation | types.ts temporal | type-fidelity.test.mjs: negative duration, six-digit fraction, zero date, malformed TIME length | Covered for tested temporal cases: #503 passed 56 executed checks including live all-precision and permissive calendar mode tests; fractional endpoint semantics remain server-controlled |
| P039 / C13,C14 | B,T: exact decimal text, binary BIT/GEOMETRY, serialized JSON | types.ts, text-results.ts | type-fidelity.test.mjs and mysql-text-results.test.mjs: precision, exact bytes, malformed text scalars | Covered for wire syntax: #499 passed 56 executed checks, including shared decimal validation and live precision/scale tests; field-specific precision/domain audit remains separate |
| P040 / C14 | B,T: UTF-8 data must not lose U+FEFF at start of a cell | collations.ts, types.ts, text-results.ts | new synthetic tests across UTF-8 collations and ENUM/SET plus live prepared/text roundtrip with server HEX verification | Covered for tested UTF-8 paths: correction and regressions passed in #495 |
| P041 / C14 | T: one length-prefixed field per column; NULL marker distinct from empty payload | text-results.ts textValues | mysql-text-results.test.mjs: exact text scalars, short/overlong/shifted fields, NULL vs empty bytes | Covered |
| P042 / C14 | Local policy: explicit collation decoding, invalid sequences fail, binary fields remain Buffer | collations.ts, types.ts, text-results.ts | mysql-collations.test.mjs: CJK/European and fixed Unicode, invalid sequences; type-fidelity.test.mjs TEXT/BLOB distinction | Covered for selected Unicode domain: #504 passed 55 executed checks including live catalogue validation. Legacy repertoire equivalence and additional unsupported IDs remain separate |
| P043 / C07 | X: query attributes, reused parameter types without rebind and long-data streaming | protocol/commands.ts execute, protocol/handshake.ts flags | positional execution always sets new-bind marker, no query attributes negotiated or dedicated long-data API | Excluded from current profile |

P040 is an observed correctness defect, not merely missing coverage: on Node 22, default UTF-8 TextDecoder returns an empty string for EF BB BF and drops one leading U+FEFF for repeated prefixes. The candidate explicitly includes the mark using ignoreBOM:true while retaining fatal decoding. No wire layout or public API change. The raw data preservation requirement applies to a SQL cell, not a file containing an optional BOM. Additional discovered gaps P037–P039 remain WP10 work alongside P007.

## Statement, cursor and multi-result lifecycle (part 4)

Source reviewed at [275d6766f1911420be4f7fba969ba006127a6be7](https://github.com/NuBlox/NuBloxSQL/commit/275d6766f1911420be4f7fba969ba006127a6be7). Scope is the existing negotiated Classic protocol and NuBloxSQL ownership policies. PR #494 passed 55 checks (two scheduled skips); PR #495 passed 56 checks (two scheduled skips). References: [PREPARE](https://dev.mysql.com/doc/dev/mysql-server/8.4.11/page_protocol_com_stmt_prepare.html), [CLOSE](https://dev.mysql.com/doc/dev/mysql-server/8.4.11/page_protocol_com_stmt_close.html), [FETCH](https://dev.mysql.com/doc/dev/mysql-server/8.4.11/page_protocol_com_stmt_fetch.html), [stored procedures](https://dev.mysql.com/doc/dev/mysql-server/8.4.11/page_protocol_command_phase_sp.html). Named existing tests are evidence anchors, not certification of all server behaviours.

| ID / capability | Required behaviour | Source | Inspected source / representative test | Assessment |
|---|---|---|---|---|
| P044 / C08 | PREPARE reads parameter and column metadata groups before exposing ID | adapter.ts prepareNative, metadata.ts | mysql-result-header-fail-closed.test.mjs verifies both groups with legacy and deprecated EOF, and retirement without COM_STMT_CLOSE after an ERR in either group; mysql-prepared-live.test.mjs verifies real-server prepare, execute and close | Covered for these boundaries |
| P045 / C08 | CLOSE carries statement ID and has no server acknowledgement; handle cannot escape owner | adapter.ts closeNative, prepare | mysql-prepared-live.test.mjs: repeated execution, native statement released on close, pool reset invalidation and stale close skips | Covered for tested ownership cases |
| P046 / C08,C22 | Local policy: close failure revokes unsafe session, queue rejection permits later cleanup | adapter.ts, prepared.ts | mysql-prepared-close-retry.test.mjs: close queue overload, concurrent callers, revocation/reset wins; mysql-prepared-live.test.mjs: uncertain explicit close retires socket | Covered for tested failures |
| P047 / C09 | Local policy: optional exact SQL cache bounded and disabled by default | adapter.ts, statement-cache.ts | mysql-statement-cache.test.mjs: disabled default, bounded LRU, refresh, oversized keys and same-handle hit | Covered for inspected policy cases |
| P048 / C11 | Multi-result continuation consumed in server order, including terminal OK | adapter.ts executeNativeResults | mysql-multi-live.test.mjs: CALL returns ordered sets and terminal OK; reusable prepared CALL; mysql-multi-protocol.test.mjs: continuation flags | Covered for tested stored procedures |
| P049 / C11 | Stored-procedure OUT marker distinguished, no loss of intermediate sets | adapter.ts executeNativeResults | mysql-multi-live.test.mjs: OUT parameters distinguished without losing intermediate sets | Covered for tested procedure |
| P050 / C11,C14 | Single-result APIs drain before rejecting multiple results; multi-statements disabled | adapter.ts executeNative, executeTextResults, protocol/handshake.ts | mysql-multi-live.test.mjs and mysql-text-protocol-live.test.mjs: single-result refusal followed by reuse; mysql-multi-protocol.test.mjs asserts multi-statement bit clear | Covered |
| P051 / C20,C22 | Local policy: execution-wide row, cell, byte and result-set limits; no unsafe cleanup into unread response | adapter.ts executeNativeResults | mysql-result-header-fail-closed.test.mjs: malformed headers, combined metadata, all-NULL cell pressure and decoded memory budget | Covered for inspected materialized paths |
| P052 / C18 | FETCH encodes correct ID and requested row count; read-only cursor flag | protocol/commands.ts execute, fetchRows | cursor-protocol.test.mjs: byte-exact fetch 256, invalid counts and cursor flag | Covered |
| P053 / C18 | Cursor batches are forward-only, bounded; early return stops fetches | cursor.ts, adapter.ts withCursor | cursor-protocol.test.mjs: bounded batches, no concurrent fetch, early return; mysql-cursor-live.test.mjs: early close and more than materialized row limit | Covered for tested cases |
| P054 / C18,C22 | Server may decline to open native cursor; ordinary row response must not be mistaken for completed exchange | adapter.ts withCursor | mysql-result-header-fail-closed.test.mjs: delayed or queued ordinary rows, malformed/continuing OK, complete OK and healthy cursor controls | Covered for tested fallback scenarios: #498 passed all 56 executed checks |
| P055 / C18 | FETCH terminal status must distinguish cursor-exists and last-row-sent | adapter.ts withCursor | Reject inconsistent or absent cursor flags, empty non-terminal fetch, malformed EOF/ERR even if callback catches; preserve empty terminal batch and complete first ERR | Covered for tested terminal states: #501 passed 56 executed checks including live empty/exact/partial batches |
| P056 / C18,C20 | Local policy: bounded cursor decoded-memory and cell cardinality per batch | adapter.ts withCursor | Per-batch wire/row/cell limits and existing 64 MiB materialization estimate, including metadata; release consumed rows and reject late refill | Covered for tested policy: #500 passed 56 executed checks, including wide NULL, decoded text, independent batches and revocation fixtures |
| P057 / C18,C22 | Local policy: unfinished fetch cannot outlive callback; cleanup failure preserves original error and retires socket | adapter.ts withCursor | mysql-cursor-live.test.mjs: unawaited fetch on return/failure, failed CLOSE, timeout, diagnostic precedence | Covered for tested cases |
| P058 / C19 | Local policy: row stream demand/backpressure, iterator ownership, error propagation | adapter.ts withRowStream, ../../core/row-stream.ts | mysql-row-stream.test.mjs: lazy demand, slow Writable, early break, source error and queue bounds | Covered for tested cases |

P054 candidate fix revokes the connection before statement cleanup when metadata does not confirm CURSOR_EXISTS, or an initial OK is malformed or announces additional results. Fixtures cover delayed and queued ordinary rows and safe-boundary controls. #498 passed full candidate CI (56 successful checks, two scheduled skips). P056 batch resource protection was implemented and qualified in #500. P055 terminal-state qualification passed in #501.

## WP10 first actionable correctness gap

For P007, the current bounded length reader is also used for acknowledgement counters. The two contexts have different requirements: buffer sizes must remain bounded and exactly representable as numbers, whereas the server's affected-row and insert-ID fields can carry unsigned 64-bit numeric values. An acknowledged write may have already committed when the parser rejects its valid large identifier. A fix must preserve successful acknowledgements, avoid silent rounding, and explicitly preserve or version public API semantics.

Acceptance: exact values for 0, 250, 251, 65535, 65536, 16777215, 16777216, 2^53-1, 2^53, and 2^64-1 in either count; truncated and invalid markers rejected; unchanged allocation guards and small-value results; real MySQL BIGINT UNSIGNED AUTO_INCREMENT insert above 2^53 followed by exact query and same-session reuse; audit affectedRows/insertId consumers, public contract lock and serialisation. WP10 candidate chooses number for safe values and bigint otherwise; this widens the preview TypeScript contract and requires documented compatibility review before merge. Allocation lengths still reject values beyond the safe range.

## Remaining WP00 traceability

Next expand type/collation, session/transaction and resource conformance; resolve P007, P037–P039 and P054–P056 in WP10. Link each exact specification clause and concrete assertion, including unsupported combinations and evidence limitations. Reconcile historical status documents without changing commercial approval. Original benchmark ZIP checksums were verified; see the archive manifest linked from the capability baseline. Do not mark WP00 complete solely from these clause sets.

### Session-tracking foundation

MySQL Classic protocol [OK packet layout (8.4.11)](https://dev.mysql.com/doc/dev/mysql-server/8.4.11/page_protocol_basic_ok_packet.html) distinguishes negotiated length-encoded info and state blocks from legacy trailing info. The candidate shares the existing exact acknowledgement header parser and adds a separately tested tracked layout for 0x00 command OK packets, preserving raw variable/schema bytes and order. Local policy bounds decoded records to 1,024 and the existing logical packet limit. Unsupported or future tracker types remain opaque; no tracker payload is executed. The #507 decoder passed synthetic candidate qualification, but #508 live integration exposed a generic state-change flag layout error. The corrected parser treats the record payload as one ASCII boolean, rather than a second nested length-encoded string. See the [MySQL 8.4 C API description of the single-byte state-change flag](https://dev.mysql.com/doc/c-api/8.4/en/mysql-session-track-get-first.html). Independent literal-wire fixtures cover both boolean values, truncation and the rejected old nested layout. Fresh live CI is required; no acceptance of malformed state envelopes. The #508 candidate negotiates the tracker for command acknowledgements, but does not apply tracker values to a session cache or support EOF-replacement packets. This is not complete session-state coherence or transaction migration. Trackers are configurable, including by application SQL, so missing notifications cannot establish known session state. Before relying on tracked state for metadata or other session decisions, qualify complete notification boundaries, resets, pool reuse, stored procedures and tracking configuration changes against real MySQL. See the [session tracker reference](https://dev.mysql.com/doc/refman/8.4/en/session-state-tracking.html).

### Replacement-EOF foundation

The [MySQL worklog WL#7766](https://dev.mysql.com/worklog/task/?id=7766) defines a distinct 0xfe OK terminator limited to one Classic payload, whereas a canonical 0xfe text field length requires at least 2^24 data bytes plus its prefix. The candidate uses that logical-packet distinction after reassembly and requires explicit tracked/untracked decoding. It does not guess formats or accept truncated legacy EOF as a replacement acknowledgement. [Text result metadata](https://dev.mysql.com/doc/dev/mysql-server/8.4.11/page_protocol_com_query_response_text_resultset.html) omits the intermediate EOF when replacement is negotiated; prepared parameter and result definitions likewise omit their intermediate terminators. The definition-only reader preserves aggregate byte/count bounds without consuming subsequent rows or adjacent groups. Existing legacy metadata continues to include EOF in its aggregate byte bound. These primitives are not yet selected by the handshake or session. Cursor opening/fallback, FETCH termination, stored procedure OUT markers and full live end-to-end negotiation must be qualified before activation. No claim of complete session tracking.

### Replacement-EOF lifecycle candidate

The internal `connectMysql` qualification selector requests CLIENT_DEPRECATE_EOF only when advertised; public routing and pool defaults remain on legacy EOF until the alternate profile is qualified. Preparation reads only declared groups, ordinary results omit the intermediate EOF, and cursor EXECUTE requires an explicit replacement OK with cursor-exists before allowing FETCH. FETCH uses the negotiated row terminator; malformed/declined cursor boundaries retire the connection. OUT identity is taken from the replacement row terminator, not missing metadata EOF, and forces consumption of the final CALL status. Tracker notifications remain validated but not applied. See [WL#7766](https://dev.mysql.com/worklog/task/?id=7766), [COM_STMT_PREPARE](https://dev.mysql.com/doc/dev/mysql-server/8.4.10/page_protocol_com_stmt_prepare.html), [binary resultsets](https://dev.mysql.com/doc/dev/mysql-server/8.4.11/page_protocol_binary_resultset.html) and [stored programs](https://dev.mysql.com/doc/dev/mysql-server/8.4.10/page_protocol_command_phase_sp.html). The stored-program documentation's description of the OUT marker is ambiguous under omitted intermediate EOF; live verification is required, not assumed. No public API change.

### P042: runtime-independent MySQL latin1

Owner's macOS Node 24.4.0 local test on #510 main reported 465 passed, 197 skipped and one failure: `0x80` decoded as U+0080 rather than U+20AC. This is consistent with Node.js TextDecoder issue [#56219](https://github.com/nodejs/node/issues/56219). MySQL's [West European character-set definition](https://dev.mysql.com/doc/refman/8.4/en/charset-we-sets.html) explicitly preserves the five C1 codepoints 81, 8D, 8F, 90, 9D and maps remaining C1 bytes as Windows-1252. Replace the runtime-dependent mapping with an explicit C1 translation after a byte-identity Latin-1 conversion. Synthetic tests independently cover all 256 byte values across eight collations and both row protocols; live server UTF-8 conversion provides an independent full-repertoire reference. macOS Node 22 and 24.4.0 build/test/release checks are added without altering the Linux job names or claiming commercial platform qualification. Other legacy TextDecoder repertoire/ICU differences remain separate gaps. No dependency or public API changes.

### Default replacement-EOF activation

PR #510 passed 56 executed checks, including real-server alternate-profile preparation, cursor and stored-program OUT boundaries. The next candidate makes that profile the default in `connectMysql`, which is shared by root direct connections and the native pool. Replacement EOF and session tracking remain independently conditional on advertised server bits. The explicit internal legacy selection remains covered by live tests; no public configuration or exports were added. New fixtures exercise actual login flags, exact row-boundary status/warnings, reset on reuse and verified TLS. Default-profile qualification must pass all existing protocol/fault/security/compatibility checks before merge. No tracker state is cached or applied, and no commercial gate is changed.

The first default-profile run failed three fixtures that assumed `SELECT @variable := value` necessarily sets SERVER_SESSION_STATE_CHANGED on its row terminator. The MySQL [session tracker specification](https://dev.mysql.com/worklog/task/?id=6885) and [reference manual](https://dev.mysql.com/doc/refman/8.4/en/session-state-tracking.html) describe tracked changes, but do not establish the observed flag for this particular SELECT form. The revised qualification checks explicit SET notifications positively, verifies SELECT assignment by readback, compares live text/binary row status and warnings against the actual logical response packet before decoding (also over verified TLS), and injects positive state-change row terminators with nonzero warnings through both native adapter paths. The pool additionally checks tracker configuration and variable reset on the same physical connection. No assumption that absence of a notification proves unchanged session state; no production parser or tracker policy changes beyond the original default activation. Qualification remains pending.

### WP20 / C24: negotiated capability discovery

Following #511 (58 successful PR checks, two extended-soak skips, merged at a71075ef), expose the two independently selected optional bits as immutable capability identifiers on the existing SessionInfo contract. [Official MySQL capability flags](https://dev.mysql.com/doc/dev/mysql-server/8.0.46/group__group__cs__capabilities__flags.html) define CLIENT_SESSION_TRACK and CLIENT_DEPRECATE_EOF. The source of truth is the selected mask after successful authentication, not the server version or advertised mask alone. Tests assert exact public feature membership for five actual login combinations, explicit legacy selection, TLS and pooled reset. This does not expose authoritative tracker state, database privileges or a complete server feature catalogue. No root export or transport change. New qualification pending.


### NBX-009 / NBX-011 MySQL VECTOR type fidelity

MySQL server type 242 returns a length-encoded packed vector in both Classic
result formats. The text and binary row decoders share a byte-length check.
Each payload must contain 1 through 16,383 four-byte entries. The driver
returns the original bytes and distinguishes SQL NULL from a malformed empty
value. The existing byte-array binding sends packed entries without numeric
conversion. `mysql-vector.test.mjs` tests NULL and length bounds in both
formats and verifies prepared bindings, text reads and prepared reads on
MySQL versions that support VECTOR. See the [MySQL type reference](https://dev.mysql.com/doc/refman/9.7/en/vector.html).

Prepared materialized rows now surface a redacted `PROTOCOL_ERROR` when
the decoder rejects an incompatible text encoding, type or binary shape.
The session retires before any native statement cleanup can reach the
unread result. `mysql-result-header-fail-closed.test.mjs` verifies malformed
UTF-8 handling, no cleanup command and an unread terminator. The actual
8.4.13 fixture also emits invalid UTF-8 when an arbitrary byte parameter is
selected in a textual context. Use a binary SQL context for arbitrary bytes.


### NBX-010 prepared BLOB and UTF-8 text uploads

`MysqlLongData` declares an exact byte length and supplies chunks lazily.
`protocol/commands.ts` writes command 0x18 and leaves streamed values out of
the inline parameter payload while retaining their type. The default
uses BLOB semantics. The UTF-8 mode uses the native string parameter type,
and the adapter validates incremental UTF-8 on the owned packet bytes.
`adapter.ts` sends all chunks within the existing guarded operation. The socket is retired
when a source fails after a chunk has started transmission. The regression
and live tests in `mysql-long-data.test.mjs` check byte framing, invalid
length, multiple parameters, cached and explicit statements, splits inside
multibyte text, a cancelled partial INSERT, and safe source failures before
native execution.

### Text JSON, ENUM and SET decoding

The text row decoder reuses one strict UTF-8 decoder across JSON and
binary-collated ENUM and SET values. Stateless decode calls preserve the
original BOM, exact JSON digit text and fatal handling of malformed data.
The regression in `mysql-text-results.test.mjs` exercises successful decoding
on both sides of a malformed value.

Four alternating trials per variant on MySQL 8.4.13 and Node 24.22.3 raised
median stored JSON throughput from 363,899 to 410,405 rows per second.
Median p99 fell from 7.63 to 5.57 ms. The isolated parser workload gained
11.9% in median throughput. Generated-JSON live workloads were mixed.
The measurement covers the selected local fixtures and hardware.
See the [paired trial data](evidence/mysql-text-json-decoder-c69501f.json).

### Text integer bounds and spatial fidelity

The text parser bounds significant integer digits before bigint conversion.
It preserves MySQL ZEROFILL padding and checks the decoded value against
the declared signed or unsigned width. The live fixture verifies MySQL 8.4
at the maximum 255-digit display width and full unsigned BIGINT value.

Spatial results preserve MySQL's four-byte little-endian SRID followed by
WKB. Both protocols return the original bytes as a `Buffer` and SQL NULL
as `null`. To write WKB, bind its bytes and the desired SRID separately
through `ST_GeomFromWKB(?, ?)`. See
[MySQL geometry formats](https://dev.mysql.com/doc/refman/8.4/en/gis-data-formats.html).

`mysql-native-fidelity-live.test.mjs` checks the exact SRID, WKB bytes,
prepared rebind and NULL. It runs on the local database matrix and verified
TLS fixtures.

The live fidelity fixture also verifies each round-trippable byte in MySQL's
Greek, Latin5 and Hebrew repertoires against native Unicode conversion.
Latin5 preserves C1 control bytes and Turkish letters. Greek preserves two
modifier letters and Hebrew preserves the overline mapping. Both row
protocols share these rules. See
[MySQL character set support](https://dev.mysql.com/doc/refman/8.4/en/charset.html).

SJIS and GB2312 preserve MySQL's distinct punctuation mappings alongside
their CP932 and GBK counterparts. The SJIS decoder rejects CP932 lead
bytes outside the JIS range. Regression tests cover the byte sequences
and verified TLS fixtures compare server conversion with both native
result protocols.

The Classic frame reader pauses socket delivery when its existing 1,024
message queue reaches capacity. It retains the unconsumed portion of the
current delivery within the existing byte bound and resumes below the
low-water mark. Sequence checks, logical packet limits, row and cell limits
continue to apply. Synthetic framing tests cover coalesced response order
and the zero-byte flood bound. The live receive-pressure test verifies
10,000 ordered rows and connection reuse in both result protocols.

MySQL Big5, EUC-KR, GB18030, GBK, GB2312, SJIS and CP932 are tested against
the server's own UTF-8 conversions. The driver preserves defined vendor
mappings, including the explicit Big5 replacement scalar, and rejects
known unassigned pairs accepted by runtime aliases. Both protocols retain
BIT(64), BOOLEAN as numeric TINYINT, fixed binary padding, empty variable
binary, declared SET ordering and signed BIGINT boundaries. TIMESTAMP
retains the server's session-timezone representation and fractional
precision. DATETIME remains unchanged after a session timezone change.


Receive-pressure regression coverage now includes destruction while the socket
has deferred rows and resumption through a partial frame header. The live
pool fixture checks both row protocols and verifies exact results on healthy
leases while other exchanges are cancelled. Close releases all pool slots.

Run the bounded offline coverage-guided corpus with
`node tools/qualification/native-parser-coverage.mjs 3500` after building.
The checks cover greetings, column definitions, result counts, ERR and OK
envelopes and both row decoders. V8 coverage grows the mutation corpus from
valid fixtures. Inputs are limited to 96 bytes and 64 stored seeds per
parser. The framing boundary suite separately exercises large packets and
socket ownership.

The offline parser corpus also mutates equivalent text and binary rows
with an unsigned BIGINT, an exact DECIMAL and a negative six-place TIME.
It first checks byte-exact seeds, then verifies the value types and domain
bounds on accepted mutations.

BIT results preserve the bytes emitted by MySQL. Direct stored BIT columns
are bit-packed. Expressions such as IFNULL can emit decimal text bytes
while retaining BIT metadata. The pinned live tests cover both wire
representations through both result protocols.

### Buffered materialised rows

When a complete logical packet is already queued, the materialised result reader
can validate and decode it directly. The async read and waiter path
still handles incomplete or absent packets. Response limits, ERR handling,
result boundaries and the existing pause/resume thresholds apply to both
paths. Buffered row processing retains a microtask checkpoint every 64
rows and yields to the event loop at a checkpoint after an 8 ms time
slice of buffered processing. Waiting for new socket data starts a new
time slice. Regression coverage
exercises cancellation, synchronous receive failure, and late server ERR
while checking that neither protocol reuses the socket.

### Positional row allocation

Text and binary decoders allocate one positional array at the validated
column count and assign each index, including SQL NULL values. Result width,
trailing-byte rejection and type conversions retain their existing checks.
The native fidelity fixture covers dense enumeration, duplicate aliases,
null prototypes, independent container mutation and shared binary value
identity across named and positional rows for both protocols.

### Complete inbound frames

A nonempty, complete Classic frame below the maximum payload size can go
straight to packet delivery when no continuation is open. The decoder
validates the sequence and byte budget before exposing the payload. The
same delivery and backpressure logic handles both complete packets and
reassembled fragments. The regression mixes complete frames, a split
header and payload, and an empty packet in order on one stream.

### Mixed-column text decoding

The text result reader resolves integer widths and signedness, DECIMAL
ranges and UTF8MB4 readers once per result set. Validated length-encoded
field ranges are decoded directly. All other types keep their existing
wire conversions and binary fields retain their Buffer views. Integral
syntax must consume its full range, including for zero-padded display
values. Regressions cover exact integer widths and zero, malformed
trailing whitespace, field boundaries, SQL NULL, and unchanged binary
view identity.

### Binary temporal formatting

Binary TIME, DATE, DATETIME and TIMESTAMP use shared two-digit strings
for already validated components. Length checks, signed durations,
year padding, exact fractional precision, and invalid component
rejection remain in the decoder. Regression coverage crosses the
99- to 100-hour boundary and preserves padding on low calendar years.
