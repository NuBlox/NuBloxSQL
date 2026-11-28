# NuBloxSQL — native MySQL qualification runner

This directory is **release evidence infrastructure**, not proof of a commercial
release. No database credentials, query text, certificates or row contents are
persisted in JSON reports. A full production gate also requires version-matrix,
security, migration/compatibility, operational and comparative evidence.

## Live concurrent prepared-statement cache and global-quota qualification

The dedicated [native cache concurrency workflow](../../.github/workflows/mysql-cache-concurrency.yml)
has two independent, disposable MySQL jobs in GitHub Actions.
The original isolated-local job runs against pinned MySQL 8.4.11. It first verifies the exact server version and deliberately sets
the server-wide `max_prepared_stmt_count` to **4**. The local profile refuses to
run outside explicitly opted-in CI (`CI=true`, `NUBLOX_LIVE_MYSQL=1`,
`NUBLOX_CACHE_BENCH_FIXTURE=1`) and uses literal loopback connections.
**Never** change that setting on a shared, customer or production server.

Each of four independent native sessions uses a bounded serial command
queue. The runner compares `statementCacheSize:0` against a one-entry
implicit cache with the same hot prepared `SELECT ?` and bound integer
values. Both modes receive four untimed warmups *per connection*.
Sixty-four timed SQL round trips are scheduled across four concurrent
physical connections per round; two rounds reverse hot-mode order.
The separate **churn** mode alternates two exact SQL keys on every
connection with `statementCacheSize:1`, so it tests eviction-before-prepare
while all four global statement slots can already be occupied.

Performance Schema provides a *SQL-specific* server-side prepared-handle
census before, after warmup, after queries and after all native sessions
are closed. Baseline queries must leave zero handles; cache and churn must
retain exactly four while active; every mode must release all handles
after disconnect. Incorrect SELECT values, over-quota prepares, incomplete
work, unreleased handles and errors fail the workflow. There is **no
automatic SQL retry**. The observer uses `queryText`, not a fifth
server-side prepared handle.

To make intermittent CI failures diagnosable without emitting SQL or
credentials, the report also retains each **completed** trial immediately,
plus a small enumerated `progress` record with the active round, one of the
three fixed workload modes, and the last confirmed phase (opening, warmup,
measurement, census or cleanup). When a later trial fails, earlier completed
trials remain visible instead of being discarded. This metadata identifies
the failing stage, **not** the underlying cause; redacted error codes remain
authoritative, and failures must never be retried automatically.

A native `COM_STMT_CLOSE` command has **no server acknowledgement**.
The uncached workload can therefore finish writing its final close to one
socket before a Performance Schema observer on a *different* socket sees it.
For uncached warmup and post-query census only, the runner polls for exactly
**zero** prepared handles for at most 25 samples spaced 40 ms apart
(roughly one second); a count that fails to settle still fails qualification.
This is **not** an automatic SQL retry or a relaxation of cached/churn
handle-count assertions. It prevents a cross-session observation-ordering
race from masquerading as a leaked handle, while retaining a clear bound
and explicit negative regression coverage.

The redacted report is written to
`artifacts/qualification/mysql-cache-concurrency-<run-id>.json` and
uploaded as a workflow artifact for 60 days. It records per-operation
p50/p95/p99 **end-to-end SQL round-trip times**, elapsed time, throughput,
server/Node versions, workload parameters and handle counts; no SQL,
credentials or returned data are persisted. The churn trial measures
quota/correctness rather than an apples-to-apples hot-path speed comparison.
GitHub-hosted runner timings are diagnostic and must not be presented as
a production performance guarantee; confirm with repeated runs on pinned,
dedicated hardware before making comparative claims.

For deterministic tests (no MySQL service):

`node --test tools/qualification/cache-concurrency.test.mjs`

### Eight-connection verified-TLS cache qualification

A **separate** job in the same workflow uses the established temporary-CA,
TLS-required MySQL **8.4.13** fixture on loopback. It independently verifies
the Docker image and server version, `require_secure_transport=1`, and sets
the **disposable server-only** global prepared-statement ceiling to **8**.
Eight physical native connections each use `statementCacheSize:1`, with
**256 measured queries per mode across three alternating rounds**.
This gives 768 measured queries each for uncached, cached-hot, and
eviction-churn workloads, excluding four per-session warmups each round.

Before measuring, the driver must establish certificate-verified TLS with
server name `localhost`, report a negotiated session `Ssl_cipher`, confirm
server-required secure transport, and **reject the unrelated test CA**.
The fixture identity and GitHub run SHA are strictly checked; a local
or shared database, wrong MySQL version, wrong port, missing CA, or unexpected
concurrency cannot satisfy the runner admission rules.

The report uses a distinct
`artifacts/qualification/mysql-cache-concurrency-tls-<run-id>.json`
filename. It records booleans describing verified TLS checks (never
certificates, private keys, passwords, SQL, or result values). Performance
Schema must count exactly eight prepared handles after warmup and query
execution in the cached and churn cases, **zero** in the uncached case,
and zero remaining after native session closure. This checks *intermittently
at defined boundaries*; it is not a continuous occupancy trace.

The two transport profiles run in **independent, pinned throwaway MySQL
fixtures**; do not compare their absolute times as an isolated TLS overhead
measurement. Both remain short, hosted CI diagnostics, not multi-hour
endurance or production throughput evidence.

Validate the fixture admission and negative security tests without MySQL:

`node --test tools/qualification/cache-fixture.test.mjs tools/qualification/cache-concurrency.test.mjs`

## Sustained eight-session verified-TLS prepared-cache qualification

The [TLS cache endurance workflow](../../.github/workflows/mysql-cache-endurance-tls.yml)
extends the short four-/eight-session comparisons with a bounded **12-second
PR/main smoke**, a **30-minute weekly scheduled endurance** profile, and
optional **30- or 60-minute manual GitHub Actions** runs. These are
distinct evidence classes: a successful PR smoke does **not** prove that
a 30-minute or one-hour run has completed. A future scheduled job must
actually finish for its original full-duration report to qualify.

Every run uses an ephemeral, exact-version MySQL **8.4.13** container
requiring certificate-verified TLS, with a temporary CA, explicit
wrong-CA rejection, actual negotiated cipher, and server-wide
`max_prepared_stmt_count=8`. The observer uses non-prepared `queryText`.
Eight dedicated native connections retain a **single cached handle per
session** and issue a validated, read-only `SELECT ?` workload. Every
32nd operation on **each** session switches to a second statement key,
exercising eviction-before-prepare even when all eight global statement
slots are occupied. There is **no** SQL auto-replay, pool lease reuse,
server-state mutation outside the disposable test fixture, production
database access, or new runtime instrumentation.

The runner records correct-result counts for every worker; the number
of hot/reprepared operations, total SQL work, observed full-duration
wall time, and the exact server-side handles before work, after work,
and after connection disposal. A nonzero final handle census, wrong
SQL value, missing per-worker hot/churn progress, premature work-ceiling
termination or incorrect TLS identity **fails the job**.

Long-running telemetry uses the existing bounded, deterministic
**4,096-sample latency reservoirs** and a separate 1,024-sample
reservoir per **30-second** interval. Reported p50/p95/p99 values are
**nearest-rank approximations**, not full per-query latency traces or
vendor speed rankings. The independently verified 30-second process
heap/RSS/external/ArrayBuffer timeline and completed-SQL progress
timeline have at most **256** points, full requested duration coverage,
a maximum **90-second** observation/progress gap and conservative
memory-growth guardrails. Peak memory and post-close forced-GC
snapshots are **process-level diagnostics**, not evidence that any
specific object was leaked or that memory automatically returned to
baseline.

The runner is restricted to GitHub Actions, the pinned fixture
version and server identity, and a safe, event-locked duration:
`pull_request` and `push` execute only 12 seconds,
`schedule` executes 30 minutes, and `workflow_dispatch` permits only
30 or 60 minutes. The **100,000,000-operation** ceiling is a safety
stop, *not* a valid early completion. For sustained observations, the
CI evidence gate independently requires the requested duration,
nondecreasing counters, memory/progress continuity, exact revision
and run identity, the two returned TLS security checks, all eight
native sessions' completed SQL work, zero final prepared handles,
and consistent bounded interval percentiles.

Original redacted evidence
`artifacts/qualification/mysql-cache-endurance-tls-<run-id>.json`
and the independently validated same-run decision are retained as
separate GitHub Actions artifacts for 60 days. No credentials,
certificate material, SQL text or row contents are persisted. The
CI evidence cannot establish cloud latency or multi-day memory
retention: those require dedicated longer-running environments.

For dependency-free local regressions:

`node --test tools/qualification/cache-endurance.test.mjs`

## Current LTS verified-TLS qualification and evidence integrity

The [current-release CI workflow](../../.github/workflows/mysql-current-support.yml)
adds certificate-verified, TLS-required MySQL `8.4.13` and `9.7.4` jobs
alongside the local TCP `8.4.13`, `9.7.4`, `26.10.0` matrix.
The TLS fixture uses temporary CA and hostname-verified certificates,
rejects unpinned image versions, executes the complete native TLS suite,
and requires actual negative-authentication and resource evidence.

The `mysql-current-qualification-evidence` gate downloads those five
independent artifact groups and validates exactly **11 reports** from the
same commit and runner profile. Reuse the validator locally with
`NUBLOX_MYSQL_MATRIX_PROFILE=current node tools/qualification/verify-matrix-evidence.mjs <artifact-dir>`
after setting `GITHUB_RUN_ID`, `GITHUB_SHA` and `GITHUB_EVENT_NAME`.
The default profile remains `legacy` for MySQL 8.0.44 and 8.4.11.
Missing, wrong-version, failed, incomplete-duration and cross-revision
evidence cannot pass. MySQL `26.10.0` has **no TLS qualification** in
this phase; the summary records `not-qualified` rather than claiming
coverage from plaintext-only tests.

## Repeated server outages and extended pool endurance

See [repeated MySQL outage and endurance qualification](../../docs/MYSQL-RESILIENCE-QUALIFICATION.md).
The dedicated `mysql-resilience.yml` workflow runs two controlled
server crashes per PR/main check (six when scheduled or manually dispatched),
exercises twelve simultaneous borrowers against a strict two-connection
pool before and after each restart, and retains every original
`mysql-restart` artifact plus its aggregate redacted summary.
`mysql-repeated-outage-evidence` independently validates every crash,
pool-disposal invariant and exact commit; missing/duplicate cycles fail.

A separate 30-minute weekly pooled soak, and optional one/two-hour
manual soak, preserve elapsed-duration, expected error recovery,
observed memory peaks and zero native pool capacity after close.
The two-hour configuration is **not** proof of a completed two-hour run.
Pooled-read and transactional-write soaks now record a second bounded
30-second timeline of verified completed SQL operations alongside heap/RSS.
For at least 30 minutes of evidence, the independent validator refuses
counter reversals, timestamps that differ from memory samples, final
counters that disagree with checked operations, and observation windows
longer than 90 seconds without new verified SQL work. Short PR smokes
retain their start/end-only observations and do not count as endurance.
For a report covering 30 minutes or more, evidence validation now also
requires continuity across the full sampled heap/RSS timeline: no gap may
exceed three 30-second sampling intervals. Dense clusters of samples
cannot make up for a long unobserved period. This is an observation
integrity check, not proof of continuous SQL throughput or absence of leaks.
Neither script may be aimed at shared or production databases.

## Running

Build the workspace with Node.js 22 and `npm ci`. Use **only** an isolated
throwaway MySQL 8.4 database for this script. Set `NUBLOX_LIVE_MYSQL=1` and
`MYSQL_USER`, `MYSQL_PASSWORD`, `MYSQL_PORT` to target a test container;
optionally `MYSQL_DATABASE`. For verified TLS set
`NUBLOX_LIVE_MYSQL_TLS=1`, `MYSQL_TLS_PORT`, `NUBLOX_TLS_CA_FILE`, and
`MYSQL_USER` / `MYSQL_PASSWORD`. Never commit secrets.

```bash
npm run qualify:mysql -- --iterations=120 --concurrency=4 --authAttempts=12 --durationMs=8000
npm run soak:mysql -- --durationMs=120000 --concurrency=4
# Optional competitor, installed OUTSIDE the published driver:
npm install --no-save --package-lock=false --ignore-scripts --prefix tools/qualification/mysql2-isolated mysql2@3.24.6
npm run compare:mysql -- --iterations=80 --rounds=4 --connections=8
```

Benchmarks measure **separate** workloads: native connection establishment
without application SQL, deliberately rejected authentication, a warmed
single-session prepared SELECT, bounded-pool callback SELECTs, one real
server-side cursor traversal, and reconnect churn (which includes a SQL
query). The bounded authentication burst also runs in soak mode, once per run,
not repeatedly throughout the soak. `--authAttempts=12` is the default and
can be set from 2 to 64, with at most `--concurrency` simultaneous attempts.
With **verified TLS**, half the attempts authenticate normally and half use
deliberately invalid credentials; rejected attempts must report MySQL error
1045 / SQLSTATE 28000. In **isolated-local plaintext** mode, every attempt
measures successful connection establishment only: a bad password can trigger
SHA-2 full authentication, which the driver deliberately refuses without
verified TLS. The report records `authRejectionProfile` as
`not-qualified-isolated-local` and `rejectedAuthentication.count=0` rather
than inventing invalid-password timings. The verified-TLS CI job explicitly
runs a benchmark that qualifies rejected authentication on the TLS fixture.
Each successful connection is closed by its worker, and the runner compares
MySQL's server-side `Threads_connected` before and after the burst. If active
sessions have not returned to baseline after bounded cleanup polling, the
qualification fails as a potential native resource leak. Soak executes a timed,
concurrent pooled read workload with periodic deliberate SQL errors that **must
not** destroy healthy sessions. Both check result correctness and pool bounds,
track p50/p95/p99 wall-clock latency, operations/s, RSS/heap peaks and event
loop delay, and write JSON to `artifacts/qualification/` (gitignored).
Each run records runtime platform, CPU count, Node version, vendor version,
duration, concurrency, and git SHA. These are **not comparable numbers without
identical hardware, driver versions, MySQL configuration, network and workload**.

CI's ordinary PR job runs a short qualification smoke with strict **zero errors
and state/capacity checks**, not numeric performance thresholds (shared-host
noise makes thresholds misleading). Nightly and manual GitHub workflows run
longer soak and attach the JSON evidence. The one-million-operation safety ceiling is designed not to truncate an ordinary two-minute run; reports record the **actual** elapsed duration, and a run hitting the ceiling early is not evidence of a full-duration soak. The timer ends *between* operations;
outstanding work completes, so actual duration may be slightly longer.

The optional **`compare:mysql`** command runs a bounded side-by-side
baseline against **mysql2 3.24.6**, installed only into
`tools/qualification/mysql2-isolated/node_modules`. It is never declared in
the published `@nublox/driver` runtime or workspace dependency manifests.
The comparison uses the **same MySQL 8.4 fixture and identical bound SQL**
(`SELECT ? AS benchmark_value`) for both clients. It measures fresh physical
connection establishment and a manually prepared statement executed repeatedly
on a persistent connection. Both clients receive eight untimed warmups per
statement, and numeric results are checked for correctness. The two clients
execute in alternating **ABBA** order across 2–12 rounds to reduce ordering
bias. Runs record package versions, Node/OS/CPU context, MySQL server version,
per-client p50/p95/p99, throughput, sample counts and durations as gitignored
JSON artifacts. `--iterations` ranges from 8 to 10,000 per round, and
`--connections` from 2 to 32 per round.

**Limitations:** This is a sequential, plaintext loopback-only *first*
comparison, not a certified benchmark or proof of superior performance.
It does not compare pooling, SQL parsing cost, TLS, cloud latency, parallel
throughput or memory profiles. Connection-only latency excludes close(), but
its reported operations/second includes close() between samples. Internal
implementations and an unpinned transitive comparator dependency tree may
influence results. The direct mysql2 version is fixed and checked at runtime.
For authoritative performance claims, pin the entire dependency graph,
execute multiple jobs on stable hardware and publish raw samples and
statistical uncertainty. CI checks **correctness and workload completion**,
not an arbitrary speed threshold.

These tests intentionally avoid writes and do not represent a full
transaction/DDL, failover, cloud IAM, multi-MySQL-version or multi-vendor
qualification suite. Check those separately before changing release status.


## Version matrix and destructive server-restart qualification

[MySQL version and restart recovery CI](../../.github/workflows/mysql-version-qualification.yml)
tests two fixed MySQL Docker image tags: `8.0.44` and `8.4.11`.
Each isolated job loads the conformance SQL, executes the full
`npm test` suite against that server, runs a short prepared/cursor/pool/
authentication smoke and a timed soak. Weekly runs use a two-minute
soak per version; PR and main-push runs use a five-second safety smoke.
The existing nightly 8.4.11 sustained workflow remains separate.

After workload qualification, the dedicated CI-only
`tools/qualification/mysql-restart-recovery.mjs` opens a real prepared
statement, parks a connection in a bounded pool, starts an actual
`SELECT SLEEP(?)` native request, and **SIGKILLs** its isolated server
container. It verifies the pending command returns `CONNECTION_CLOSED`,
the prepared handle and native session are revoked, the original command
was not replayed, and a restarted MySQL service is reachable only through
a fresh pool connection. A failing assertion or cleanup fails the job.

**Destructive test:** the runner requires `CI=true`, an explicit
`NUBLOX_ALLOW_DESTRUCTIVE_MYSQL_FIXTURE=1` flag, `NUBLOX_LIVE_MYSQL=1`,
an actual Docker container ID and an image exactly matching the selected
`mysql:<version>` tag. The workflow supplies these values only for its
throwaway MySQL service. Never point this runner at production, shared
development or customer services. No credentials, SQL, row values or
native connection IDs are persisted in evidence reports.

Each matrix job uploads mode- and version-specific redacted JSON under
`artifacts/qualification`, including the server version, Git SHA,
workload outcomes and recovery assertions. Retain the matching Actions
run URL and artifact before claiming any version compatibility.
This evidence does **not** qualify failover clusters, cloud routing,
customer SLAs, multi-day uptime, TLS on all versions, or non-Linux
architectures.

## Pinned cross-version TLS qualification

The version/restart workflow adds two independent verified-TLS CI jobs,
one each for official MySQL `8.0.44` and `8.4.11`, alongside the existing
plaintext and destructive-restart matrix. The TLS fixture accepts only those
exact image tags and defaults to `8.4.11` for the original driver job.
All connections are to a disposable TLS-required loopback server with an
ephemeral certificate authority. The version-specific regression suite
requires matching server identity, negotiated encryption, server version,
rejection of untrusted/missing CA, hostname mismatches, bad credentials
and attempted plaintext, plus native prepared, cursor and pool workflows.

Each CI matrix job also runs `qualify:mysql` under verified TLS, recording
bounded positive/negative authentication and session resource evidence in
a separate redacted artifact. These tests are not evidence of external TLS
load balancers, PKI revocation, cloud vendor authentication or production
support readiness. Run the GitHub Actions matrix on throwaway CI runners;
the fixture requires `RUNNER_TEMP` and `GITHUB_ENV` and never writes
certificates to the repository.

## Final matrix-wide release-evidence check

After the two native-version jobs and two TLS-version jobs finish, the
`mysql-qualification-evidence` job downloads their four independent
artifact groups and runs
`node tools/qualification/verify-matrix-evidence.mjs artifacts/matrix`.
The validator requires a complete and nonduplicated set of eight
same-revision reports (local benchmark, local soak, restart, TLS
benchmark for each supported test version). It rejects missing or
failed stages, mismatched server versions/transports/commits,
missing negative TLS authentication, unexpected errors, incomplete
timed soak duration, leaked pool connections and unsuccessful restart
invalidation. Scheduled runs are checked against a two-minute minimum;
PR and push checks require five seconds.

The emitted `artifacts/qualification-matrix/mysql-matrix-evidence-*.json`
is a concise, redacted per-version outcome, **not** a performance
certification or an automatic decision to release commercially.
Validator regressions run with:
`node --test tools/qualification/verify-matrix-evidence.test.mjs`.
The test fixtures use synthetic, entirely local JSON: no real MySQL
container, secrets or network access are needed. This final job fails
if either upstream matrix fails; CI evidence must be inspected before
making compatibility claims.

## Experimental in-process native component profiling

To identify which **component** merits profiling before changing production
code, run the optional internal profiler. It does **not** connect to MySQL
or use a third-party DBMS client and it adds **no tracing to the driver**:

```bash
npm run profile:mysql-internals -- --iterations=500 --rounds=6 --queueDepth=8
```

The profiler invokes actual built NuBloxSQL code against deterministic
in-memory fixtures, collecting per-round p50/p95/p99, work units per second,
and CPU/runtime context:

- `asyncHarness`: an intentionally minimal Promise/microtask timing baseline
- `packetFraming`: incremental parsing of one valid 256-byte Classic packet,
  exercising the native `PacketStream` and sequence reset
- `binaryRowDecode`: 128 synthetic three-column binary rows per timed sample,
  including a 64-bit integer, UTF-8 text, exact decimal and row-object mapping
- `serialPing`: one native `MysqlSession.healthCheckForPool` command,
  including native command serialization, packet send/receive and mocked OK
- `contendedPing`: the same native per-connection scheduler with 2–16
  competing commands, requiring strictly sequenced responses and no replay

A **sample** is one framing operation, one 128-row decode group, or one
single/concurrent ping group. Reported p50/p95/p99 are milliseconds **per
sample group**; `workUnits` and `workUnitsPerSecond` count the individual
rows/commands represented by each group. Dividing p50 of a concurrent group
by the queue depth is **not** a measurement of per-command latency.

Warmups (12 per stage/round) are excluded. Stage ordering rotates every
round to expose systematic thermal and JIT effects, and all fixtures are
validated and explicitly closed. The command queue uses a fake asynchronous
Classic OK response, not a real network socket. Consequently these are
**component-level microbenchmarks** including harness/Promise overhead.
They cannot be summed to estimate complete SQL-query latency, compared
directly with mysql2, or used alone to claim any driver optimisation.

Results are written to gitignored, private-permission
`artifacts/qualification/native-internal-profile-*.json` and collected in
a short correctness-focused CI smoke. There are no fixed performance
thresholds because shared CI hardware is noisy. For performance decisions
compare **multiple runs of the same stage** on dedicated, stable hardware
across commits, then use CPU profiling to attribute a specific code path.


## Decoder optimisation: before/after evidence

The native decoder hot path previously created temporary type-classification
arrays on every binary field and temporary collation arrays on every decoded
text cell. The targeted optimisation uses direct equality tests for the same
supported MySQL type IDs and collation IDs/ranges, retaining the exact
bitmaps, binary buffers, decimals, UTF-8/Latin-1 validation and failure modes.

The `Native MySQL decoder optimisation evidence` pull-request CI workflow
tests a candidate against the exact PR base revision in separate Git worktrees
on **one** Node 22 runner. Both receive identical synthetic fixtures from
`profile:mysql-internals`: 500 samples per stage, six rotated rounds, queue
depth eight. Runs alternate **base–candidate–candidate–base** to reveal some
CPU warmup, JIT and scheduling bias. Results and validated same-stage
median work-unit throughput ratios are retained as JSON artifacts alongside
the usual full regression suite.

To summarise the four raw results outside CI:

```bash
node tools/qualification/compare-internal-runs.mjs \
  artifacts/qualification/ab/baseline-1.json \
  artifacts/qualification/ab/candidate-1.json \
  artifacts/qualification/ab/candidate-2.json \
  artifacts/qualification/ab/baseline-2.json
```

`candidateToBaselineThroughputRatio > 1` indicates greater observed
throughput on the synthetic stage. The comparator rejects missing/duplicate
trials, incompatible options, differing Node/OS/architecture or mismatched
revisions. **No fixed speed threshold gates correctness**: numbers can vary
on hosted CI, and an apparent difference cannot establish production SQL
latency or a commercial speed claim. The same-stage decoder results are
reviewed separately from the command scheduler and packet-framing controls;
their timings must not be added together. Preserve and repeat profiles
under dedicated hardware before making sustained performance claims.


## Contiguous frame-header optimisation and measurement

The native MySQL Classic parser now decodes complete four-byte headers
directly from the received TCP Buffer instead of copying every header into a
scratch buffer. Headers split across data events continue to use the
incremental scratch path. All sequence, zero-length trailer, message-size and
queue bounds remain enforced.

A dedicated `Native MySQL frame-header optimisation evidence` PR workflow
builds the exact baseline and candidate in two separate Git worktrees. It
performs a **baseline–candidate–candidate–baseline** experiment in one
Node.js process on the same runner to compare those two compiled decoders.
Each timing sample synchronously parses a Buffer containing 256 complete
frames; every resulting packet is verified and drained **outside** the
measured interval. The experiment performs 20 untimed warmups, 500 timed
samples per round and six rounds per run. Its output reports the median
observed frames/sec per version and the candidate/baseline ratio.

Results are retained as `mysql-frame-header-ab-*.json`. These synthetic
measurements isolate the contiguous-header receive path, not the end-to-end
latency of a SQL statement, socket reads, TLS or real MySQL response processing.
Shared-runner jitter and V8 JIT/thermal effects persist even with alternating
order. There are **no performance pass/fail thresholds**. Repeat on stable
dedicated hardware before making product-level performance claims.

## Native session scheduler fast-path qualification

The MySQL session scheduler has an uncontended path: when its connection is
idle **and the pending FIFO is empty**, a command can begin immediately
without being appended and then shifted from the same JavaScript array.
Contending operations still use the existing bounded FIFO, and abort
listeners are installed and rechecked before starting either path.

The dedicated regression suite validates 256 consecutive native commands,
48 FIFO contenders interleaved with 12 cancelled requests, cancellation
during listener subscription, and closing a session with 64 queued commands.
Every accepted synthetic COM_PING is checked for exactly-once execution;
no cancelled or late command may write to a closed native connection.

The generalised `Native MySQL stage optimisation evidence` workflow uses
the exact PR base and candidate builds on one runner, executing the same
six-round profiler in base–candidate–candidate–base order. Inspect the
`serialPing` (uncontended) and `contendedPing` results in particular, plus
`packetFraming` and `binaryRowDecode` as negative controls. Published
throughput ratios are **descriptive synthetic stage measurements**, not
an SLA, full query latency, or a claim of universal DBMS performance.
Correctness gates merges; shared-CI timing does not impose arbitrary
percentage thresholds.

## Live MySQL workload profiling

For repeatable diagnostics using a **real isolated MySQL 8.4 server** rather
than the mocked internals profiler, use:

```bash
npm run profile:mysql-live -- --samples=30 --rows=500 --rowBytes=4096 --concurrency=4 --durationMs=3000
```

`profile:mysql-live` uses the same explicit fixture flags as the qualification
runner (`NUBLOX_LIVE_MYSQL=1` or `NUBLOX_LIVE_MYSQL_TLS=1`). It exercises:

- A persistent physical MySQL session and prepared statement, with eight
  unmeasured warmups, then bound parameter executions and p50/p95/p99 latency.
- Materialised ordered result sets of `--rows` (100–1000) rows, each
  containing a `--rowBytes` (256–8192) character payload. The workload
  validates every ordinal and payload and limits selected payloads to 8 MiB.
- Concurrent, bounded pooled SELECTs lasting at least `--durationMs`
  (500–120000). Each response is checked, there are no automatic retries,
  and exhausting `--maxOperations` (100–1000000) before the duration fails
  the evidence instead of mislabelling a short run as a soak.

`--samples` (3–1000) controls the prepared sample count; large-result
samples are `max(3,ceil(samples/3))`. `--concurrency` ranges from 1 to 16.
The command records per-workload latency percentiles, operation rate, sampled
process RSS/heap/external/array-buffer peaks and CPU time. Process memory deltas
are **not attributed allocations**; background GC and sampling intervals can
mask peaks. A profile is not evidence of production throughput or superiority
over another driver. Run repeated profiles under stable pinned conditions
before selecting a performance change. The PR driver CI runs a small
real-server profile and retains its report with existing qualification
artifacts; no arbitrary speed thresholds gate merges.

Only aggregated measurements, numeric validation counts, runtime details,
and redacted error codes are written. SQL, results and credentials do not
enter the JSON report. No additional published driver dependency is required.

## GC-controlled materialized-result memory evidence

The buffered MySQL result API retains both named `rows` and positional
`rowValues`. The existing 32 MiB total wire response, 1,000,000-cell and
64 MiB **estimated** retained-result limits do not themselves measure V8 heap
and Buffer allocation. The native decoder's materialization profile measures
real retained result objects for three synthetic, deterministic workloads:
8 numeric columns, 64 all-NULL columns, and 8 mixed text/Buffer columns.

```bash
npm run profile:mysql-materialization -- --rows=250 --rounds=3 --textBytes=2048
```

The command builds the driver and starts Node with `--expose-gc`.
GC runs immediately before and after constructing each retained result.
Evidence in `artifacts/qualification/mysql-materialization-memory-*.json`
contains per-round before/after/delta bytes for `heapUsed`, `rss`,
`external` and `arrayBuffers` alongside the driver's **estimated retained
bytes**. The three scenarios rotate order between rounds to expose
order/GC sensitivity. No database connection, SQL string, credentials or
customer records are loaded. MySQL 8.4 CI runs this profile and uploads the
JSON with the existing qualification artifacts.

Measurements are diagnostics only. RSS and heap deltas can be negative or
noisy after GC, heap/external/array-buffer values overlap and must not be
added together, and a synthetic row packet is not the real server's
allocation lifecycle. Neither a favourable estimate-to-heap ratio nor
a single run establishes commercial readiness or a defensible default
limit. Repeat on pinned hardware and corroborate with `profile:mysql-live`
before changing the 64 MiB estimated budget.

### Initial row/cell calibration and cross-runtime evidence

The 5 November 2026 Node 22 native-CI profile measured 250-row
`numeric8` heaps of roughly 179–255 KiB versus 158 KiB estimated, and
250-row `nullable64` heaps around 938–966 KiB versus 798 KiB estimated.
This prompted a conservative change from 128 to **192 estimated bytes per
row** and from 48 to **64 bytes per retained cell**. Both estimates apply to
the positional array and named-object representation; binary payload and
decoded strings continue to have separate charges. The existing 64 MiB
budget remains unchanged. These figures are estimates, not actual or
guaranteed V8 allocation costs.

Each profile now emits `calibrationSummary` with minimum, median, maximum
observed memory deltas, and the median heap-to-estimate ratio for each
scenario, while keeping heap, RSS, external and ArrayBuffer measurements
separate. Process metrics overlap and **must never be added together**.
A ratio can fluctuate or be negative due to GC and runner noise; it is
descriptive evidence, not a release gate.

Besides the existing native MySQL Node 22 profile, the driver package
security workflow now runs identical profiles on **Node 22 and Node 24**,
retaining separately named JSON artifacts. Compare reports only with
matching row counts, text sizes, rounds and runtime specifications. Further
repeated runs and real-server corroboration are required before changing
the 64 MiB global result limit.

## GC-controlled real MySQL QueryResult retention

Use this **read-only** opt-in profile against an isolated MySQL 8.4 server
with the pinned stored-procedure fixtures already installed. Unlike
`profile:mysql-materialization`, it exercises the **native wire client**
and holds each completed `QueryResult` through a forced-GC measurement:

```bash
export NUBLOX_LIVE_MYSQL=1
# Set MYSQL_USER, MYSQL_PASSWORD and MYSQL_DATABASE for your isolated fixture.
npm run profile:mysql-retention -- --rows=250 --rowBytes=2048 --rounds=3
```

The bounded workload alternates:
- Ordered, prepared SELECTs of `rows` (20–500) containing both real MySQL
  text values and binary BLOB values (`rowBytes` 256–4096, each); all values
  and both retained row representations must validate.
- `CALL nublox_multi_result(?)` using the isolated CI fixture, which
  returns two result sets and a terminal status packet.

After untimed warmup, a real session executes two to four rotated rounds.
Each measured query has a forced GC immediately before execution and after
the complete result is retained. The report includes per-scenario count of
sets, rows, cells and expected payload bytes, the native driver's cumulative
materialized-result estimate and separate before/after/delta values for
`heapUsed`, `rss`, `external`, `arrayBuffers`. The driver reports no SQL,
credentials, BLOB bytes or individual field values. Reports are retained
as `artifacts/qualification/mysql-live-retention-*.json` alongside the
existing native MySQL qualification evidence.

**Interpretation:** These are process-wide before/after observations on an
isolated *real* database session, not exact `QueryResult` allocations.
Socket buffers, prepared-statement lifecycle and GC can all influence them.
RSS, heap and external/ArrayBuffer metrics overlap; never sum them. The
multi-result fixture is deliberately small and does **not** establish
large multi-result memory headroom. Continue to use the 64 MiB conservative
estimated retention cap, 32 MiB wire limit and other resource caps until
repeatable multi-environment data warrants a reviewed change. The production
release gate is separate.


## Repeated-query recovery and larger multi-result qualification

The native MySQL retained-result profiler also exercises the bounded
`nublox_memory_results(?,?)` fixture installed by the existing
`packages/driver/tests/fixtures/multi-results.sql` setup. It returns
**two ordered result sets** (one text, one binary) plus a terminal status,
with server-side limits of 500 rows and 4096 bytes per field.
All returned ordinals, text, Buffer contents and positional row values are
verified. Each call stays within the driver's existing wire, row, cell and
materialized-result limits.

```bash
NUBLOX_LIVE_MYSQL=1 npm run profile:mysql-retention -- \
  --rows=250 --rowBytes=2048 --rounds=3 --recoveryCycles=8
```

In addition to held-result measurements, `recoveryCycles` (3–24,
default 8) performs repeated executions of both the one-set text/BLOB
query and the larger multi-result procedure on **one physical connection**.
Result objects are validated and discarded in a separate asynchronous
scope, then an explicit GC runs before recording each post-release memory
snapshot. The report includes per-cycle `before`, `after`, signed
`deltaBytes`, and signed first-to-last post-GC drift for heap, RSS,
external and ArrayBuffer memory, with no query data retained as evidence.

These are process-wide GC observations, **not leak-free certification**:
negative deltas are possible, socket buffers and allocators may retain
capacity, forced GC does not promise object reclamation, and relatively
few cycles cannot establish long-duration memory stability. There is no
arbitrary zero-growth CI threshold. Compare repeated runs on pinned
hardware and real operation durations before drawing product conclusions.


## Sustained MySQL result-memory recovery and session continuity

The fast 8-cycle retention check remains part of the normal MySQL profile.
For stronger evidence on a **single long-lived physical connection**, run:

```bash
NUBLOX_LIVE_MYSQL=1 npm run profile:mysql-recovery-soak -- \
  --rows=250 --rowBytes=2048 --cycles=96 --checkpointEvery=8
```

The standalone, opt-in profile uses the same existing isolated MySQL fixtures
but executes **two fully validated queries per cycle**: one result set with
text and binary values, and a stored procedure returning a text result set,
a binary result set and terminal status. The driver retains no query results
between commands. Scenario order alternates across cycles. The profile checks
the server's `CONNECTION_ID()` before the run and at every checkpoint,
rejecting any loss or replacement of the physical session.

Options are limited to 20–500 rows, 256–4096 bytes per text/binary value,
16–128 cycles and 1–32 cycles per checkpoint. The checkpoint count must
be even and at least four; the total selected field payload is bounded to
**512 MiB** over the entire qualification. The pinned CI run performs
96 cycles (192 completed queries), with **12 post-GC checkpoints**. A second
32-cycle run uses the pinned **certificate-verified TLS** fixture, exercising
the same recovery contract under encrypted transport.

Only numeric counts, post-GC process-memory snapshots and relative trends
are retained in `artifacts/qualification/mysql-recovery-soak-*.json`.
The report includes elapsed runtime, exact completed cycle/query/row/set
counts, signed first-to-last deltas and **early-versus-late median** changes
for `heapUsed`, `rss`, `external` and `arrayBuffers` independently.
Measurements intentionally exclude the byte contents of rows, SQL, session
identifiers, passwords and TLS certificates. Each connection is always
closed, including if a payload, memory metric or session check fails.

**Limits:** This is a bounded operation-count qualification, not a guaranteed
duration-based soak or a leak-free certificate. Post-GC process metrics
include V8/runtime and network-buffer effects, and must not be summed.
Negative and positive drift are both possible; there is **no arbitrary
growth threshold** that could fail a correct PR on noisy shared runners.
Repeated dedicated-hardware measurements and production-shaped workloads
remain necessary before asserting durable memory stability or adjusting
the runtime's 64 MiB estimated result budget.

### Failed mixed-workload evidence

A failed timed mixed-workload report retains the controlled stage name, observed server version (if known), elapsed time, issued and verified-completed operation counts, current phase counts, expected rollbacks and completed phase counts in `failure`. Failed reports do not satisfy any successful-run qualification gate. Harness invariant failures use stable `MIXED_*` codes; unexpected driver errors retain their existing safe code or `UNCLASSIFIED_ERROR`. SQL, values, messages and stacks are never included. The operation ceiling, timing criteria and memory guardrails are unchanged. A previous scheduled run on 2026-11-28 (`46127980365`, job `140926712568`, revision `2c3a02cb750343913aba847fe93dc8cc579ce261`) failed with only `UNCLASSIFIED_ERROR` after approximately 181 seconds; the original report could not establish the cause. A rerun of that revision is diagnostic, not evidence that the original failure did not occur.
