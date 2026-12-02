# Driver portability and qualification

## Runtime architecture

The Driver and every native adapter use one implementation and one Node.js package across operating systems and CPU architectures. Use portable Node.js built-ins for networking, TLS, cryptography, streams, timers and cancellation. Keep wire byte order explicit, preserve native data types and rejection rules, and keep user-visible deadlines, authentication, TLS identity checks and failure semantics consistent. Avoid runtime OS or CPU branches, OS-specific dependencies, native binaries, install-time compilation, shell invocation, absolute host paths and host newline conventions. This contract also governs all shared driver infrastructure. Vendor and server capability differences belong in the adapter and its negotiated profile.

Build, test and CI tooling may adapt to a host toolchain at its boundary. Prefer Node filesystem and process APIs, relative paths, explicit fixture encodings and portable package invocation. A fixture's Docker or Bash requirements never become driver installation requirements. A packaging or runner workaround cannot change the installed driver. Review new adapters against this contract before integration.

## Audited baseline

On main `8d05517e141b49f2c6bff0b35d1ef0148cd6789b`, the driver source has no platform or architecture dispatch, runtime filesystem imports, or process spawning. Its built-in imports are async hooks, crypto, net, stream, timers/promises and TLS. The manifest has one ESM entry and declaration set and zero external runtime dependencies. Package verification rejects native binaries, unexpected files, runtime dependencies and install hooks. The Node engine floor is 22. The engine range expresses an install contract. Commercial support requires evidence for each profile.

The Windows npm shim handling in `tools/release/npm-command.mjs` is build tooling. MySQL server fixtures and several Actions jobs use Linux Docker, Bash and OpenSSL. Those are harness assumptions. There is no explicit repository-wide line-ending policy. Exercise CRLF checkouts in Windows qualification and use byte-exact assertions for wire payloads and artifacts. Retain actual OS, architecture, Node, ICU, OpenSSL, server and artifact identity in evidence.

## Proposed qualification model

**Owner decision required.** The following is a proposal under #328, #490 and #421. Current checks, merge requirements and release controls continue to apply, including to #568.

| Evidence lane | Proposed PR coverage | Proposed scheduled or release-candidate coverage |
| --- | --- | --- |
| Platform-independent correctness | Full portable baseline on Linux and the Node 22 and 24 package/regression lanes. Keep a stable required `docs` result. | Run the full suite on every runtime admitted to a release profile. |
| Native database protocol integration | Keep pinned real MySQL, isolated TCP and verified-TLS integration, least-privilege and bounded failure/recovery checks. Preserve evidence jobs and meaningful smoke floors. | Full server-version/transport matrix, restart/outage and durable-write qualification. Retain actual endurance durations. |
| Security and package assurance | Keep CodeQL, dependency audit, package inventory, strict TypeScript and installed ESM/CommonJS consumers, API baseline, rebuild/provenance and SBOM checks wherever presently applicable. Linux remains the canonical build origin. | Verify signed provenance, SBOM and independently reproduced bytes for the exact unpublished tarball. Install those same bytes on each claimed host. |
| Operating-system compatibility | For platform-sensitive paths, keep one native Windows x64 and one macOS arm64 lane with package, TypeScript consumer, real loopback, TLS identity and cancellation smoke. Retain the exact historic macOS/Node 24.4.0 reproduction when the affected surface changes. | Weekly cross-platform regression and all claimed OS/runtime combinations on the release candidate. |
| CPU architecture compatibility | For changes to byte order, Buffer/typed arrays, crypto, codecs or native wire framing, require an additional arm64 lane. A Linux arm64 lane can verify CPU behavior independently of macOS. | Validate every claimed OS/CPU combination with a real runner. Require separate evidence for macOS x64, Windows arm64 or any other combination before claiming it. |
| Node.js version compatibility | Exercise the current floor and current qualified major on Linux. Run affected platform/runtime reproductions when runtime, toolchain, consumer or transport behavior changes. | Exercise pinned supported major/patch combinations including the historical 24.4.0 regression lane while it remains in scope. Test later runtimes before adding support. |
| Performance qualification | Keep targeted before/after workflows for changed hot paths and resource-budget smoke checks. Avoid timing gates from different host classes or unmatched fixtures. | Use pinned, representative hardware and matched workloads. Retain results by OS/CPU/runtime plus throughput, latency, CPU, memory and uncertainty. |
| Commercial release qualification | Validate manifests and package identity. A passing PR does not confer a supported configuration. | Require unique evidence for each claimed OS, CPU, Node, MySQL version, verified transport/authentication and relevant capability. Include real-server smoke from each claimed client host, resiliency/endurance evidence as applicable and existing owner/independent approvals. |

The 20 current workflows cover these lanes through `docs`, `driver`, `codeql`, `release-assurance`, `release-provenance`, the two comparative workflows, four native profiling/optimization workflows, and the cache concurrency/endurance, version/current support, resilience, restricted principal, sustained soak and two durable-write workflows. Some currently run more than one lane. The migration separates evidence rather than deleting coverage.

## Trigger and protection design

Run an always-present, uniquely named qualification summary on PR and protected main. Evaluate both previous and added paths under rename, plus shared/transitive inputs. Treat changes to transport, TLS, authentication, cancellation, timers, filesystem, packaging, exports, dependency locks, Node/CI setup and workflow classification as platform-sensitive. Treat changes to byte/typed-array operations, encoding and explicit wire endianness as architecture-sensitive. Treat a new adapter, unclassified paths, missing diff data and ambiguity as broad coverage. Use trusted workflow logic and read-only permissions for PR classification. Avoid a workflow-wide path filter on the required summary. Document an auditable escalation for owners to request broader testing.

The summary should consume exact candidate job outcomes and an explicit required-job list. Missing, failed, cancelled, timed-out or skipped required jobs fail the summary. Record the reason and decision for every conditional lane. Reject stale or wrong-head evidence, including on reruns and synchronized PRs. Report the same outcome for every check an administrator makes mandatory. Preserve strict up-to-date rules, protected branch permissions and all current checks through shadow operation. Verify test coverage of the classifier and aggregation on an expendable PR, covering ordinary, sensitive, unknown, renamed, failed, cancelled and missing cases. Observe several successful PR and scheduled runs across the platform lanes before an authorized owner approves enforcing the new summary or retiring any superseded permutation. Add the approved summary to protection before removing any superseded check. Restore the previous coverage if evidence delivery regresses.

## Exact first rollout proposed for #328 approval

This rollout scopes changes to package/platform qualification. Keep every
other existing workflow, trigger, job and floor as-is, including `docs.yml`,
`driver.yml`, `codeql.yml`, `release-provenance.yml`, MySQL compatibility,
resilience, durable-write and the targeted WP30 workflows. Use the following
workflow changes in order.

| File | Proposed change | Result and impact |
| --- | --- | --- |
| `release-assurance.yml` | In the shadow stage, leave the existing `pull_request` and protected-main `push` triggers and all six matrix jobs intact. Add a separate job that records the proposed routing decision. | Owners can compare proposed and actual job execution with all existing evidence still produced. |
| `platform-compatibility.yml` (new) | Add unconditional PR and protected-main workflow entry points with a routing job and an always-evaluated `platform-qualification` summary. Retain a Linux x64 classifier. Run Windows x64 / Node 22 and macOS arm64 / Node 22 for platform-sensitive changes. Add macOS arm64 / Node 24.4.0 for runtime, toolchain, installation, TypeScript, or historically affected paths. Add Linux arm64 / Node 22 for architecture-sensitive changes. | Tests install from the lockfile, verify the installed tarball and TypeScript consumers, and run targeted socket, TLS, authentication, timeout and cancellation checks. Architecture-sensitive tests include endianness, fragmentation and codecs. Confirm runner provisioning and actual host architecture in shadow runs. |
| `platform-compatibility.yml` (scheduled and manual) | Add weekly runs on main and a release-mode dispatch that accepts an immutable candidate SHA and tarball digest. Run the full existing Windows Node 22/24 and macOS Node 22/24.4.0 coverage, plus Linux x64/arm64 Node 22/24 where runners are qualified. For a release, expand to each explicitly authorized target profile. | Run the full portable suite, package and consumer checks, and applicable real-server checks on the release candidate. A profile with missing native-host, server or runner evidence cannot pass the release gate. |
| `release-assurance.yml` and ruleset #25231727 (after shadow and owner approval) | Keep `package-security-node-22` and `package-security-node-24` on PRs and pushes. Add the verified `platform-qualification` context to the ruleset and make it part of engineering qualification before transferring the two unconditional Windows and two unconditional macOS jobs to the new scheduled/release lanes. Keep strict `docs` and all other protections. | Routine low-risk changes go from four unconditional Windows/macOS jobs to zero. A platform-sensitive change runs the two targeted native-host jobs, with the extra macOS reproduction when applicable. An architecture-only change additionally requires Linux arm64. Ambiguity requires all four existing Windows/macOS cells plus Linux arm64. |

The classifier should apply the union of risks across changed paths and their
dependents. Changes to the qualification YAML or routing rules, unknown
paths, missing base or diff data, and new adapters exercise the broad route.
A documentation-only change may take the low-risk route only if all paths
are positively classified as prose and outside release evidence, schemas,
or policy inputs. For example, a socket deadline change runs the two native
OS smokes; a numeric byte-order change runs Linux arm64; a framing change
runs both because it touches the transport and the wire; a Windows npm shim
change runs both OS smokes and the historic macOS reproduction.

For a PR, record the head, base, and tested merge SHA together. The summary
must match them to the current candidate and confirm every required job from
the same workflow run and authorized attempt, with all mandatory smoke
steps executed. For a main push or release dispatch use the tested immutable
commit. Fetch diff metadata with read-only permissions. Keep classification
and validation independent of untrusted candidate scripts. Do not use
privileged PR events to execute candidate code. Require explicit shadow
evidence for the legacy and proposed job sets on examples from each route
and on failure cases. Fail closed if the required runner is unavailable.
Roll back by restoring the legacy jobs and confirming the required
contexts before withdrawing the replacement summary.

## macOS capacity and release evidence

The existing `release-assurance.yml` couples Linux packaging/security and Windows consumer/transport coverage to two macOS full-workspace jobs on every PR and main push. On #568, both hosted macOS jobs were cancelled before runner assignment. GitHub's annotations identify hosted macOS arm64 capacity. The exact-head retry remains subject to the existing gate. Attempt 2 passed
macOS Node 22. The Node 24.4.0 job obtained a runner but spent its entire
execution budget in `npm ci`, before compilation or tests. Runner
assignment and toolchain installation are distinct failure stages.
In the proposed macOS jobs, record host, Node and npm versions before
installation. Bound the install step separately and retain sanitized
install timing and npm diagnostics on failure. Installation must
succeed and all required tests must run for the job to qualify. The live ruleset mandates `docs`; additional applicable workflow success is an engineering requirement.

Scheduled qualification detects support drift but is never a substitute for a missing release-candidate result. Scheduled and RC runs should retain runner label and actual architecture, runtime and server versions, exact Git and tarball digest, job IDs, test counts and redacted logs. Use a separately identified native host for cross-platform real-server tests when Docker is unavailable on the client runner. Classify runner failure separately from test failure and require a fresh valid run for missing evidence. A support table should list each proposed/qualified profile explicitly. Evidence for macOS arm64 or Windows x64 cannot establish another CPU, runtime, server or transport profile. #421 and the release register remain the authority for commercial authorization.
