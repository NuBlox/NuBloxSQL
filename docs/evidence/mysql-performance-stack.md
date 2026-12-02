# WP30 result-decoding integration

Base `8d05517e141b49f2c6bff0b35d1ef0148cd6789b`. The original
five commits are consecutive ancestors of this candidate. Keep each patch
and attribution in dependency order through the protected rebase workflow.
Keep the original PRs and their evidence until the integrated tree and
individual patches have been verified on main.

| Original PR | Exact original source | Change and evidence |
| --- | --- | --- |
| [#568](https://github.com/NuBlox/NuBloxSQL/pull/568) | `8565e5a97979026d91535ec8d362172ca1f453e4` | Size positional arrays from metadata. Eight-session text throughput rose 31.1%. Longer 32/64-session prepared repeats rose 15.5% and 6.0%. [Matched evidence](https://github.com/NuBlox/NuBloxSQL/pull/568#issuecomment-7350948463) |
| [#570](https://github.com/NuBlox/NuBloxSQL/pull/570) | `c41669ee910218566a3703cb993715c9303d36fb` | Deliver complete frames directly. 64-session normalized text throughput rose 10.9% in matched trials. [Programme record](https://github.com/NuBlox/NuBloxSQL/issues/490#issuecomment-7359147076) |
| [#571](https://github.com/NuBlox/NuBloxSQL/pull/571) | `25b2f621adebcba291457a70f7f96b2930a1750e` | Decode validated short ASCII UTF8MB4 ranges. Paired 64-session text throughput rose 12.4% against #570. [TLS smoke](https://github.com/NuBlox/NuBloxSQL/pull/571#issuecomment-7359275534) |
| [#572](https://github.com/NuBlox/NuBloxSQL/pull/572) | `4585855c49bdffe67fbb75577f9e3e2bd0aa9d25` | Plan native mixed-text readers. Paired 64-session throughput rose 38.2% for four columns and 25.2% for 11 columns. [Matrix and tests](https://github.com/NuBlox/NuBloxSQL/pull/572#issuecomment-7360402041) |
| [#573](https://github.com/NuBlox/NuBloxSQL/pull/573) | `6b806763588090e0c5a1296f0a919e58a960f269` | Reuse valid two-digit binary temporal components. Paired 64-session wide prepared throughput rose 8.7%; short prepared repeat was inconclusive. [Expanded evidence](https://github.com/NuBlox/NuBloxSQL/pull/573#issuecomment-7360570835) |

Raw samples, profiler output, worker source, confidence intervals and
reproduction records remain in the engineering workspace. See
`artifacts/qualification/wp30-sized-row-evidence.md`,
`wp30-direct-frame-evidence.md`, and `wp30-mixed-result-evidence.md`
under the same artifact directory. These experiments were matched on
shared infrastructure. Acceptance across all WP30 workloads remains open.

The [prior #568 macOS attempt](https://github.com/NuBlox/NuBloxSQL/actions/runs/46918295712/attempts/2)
timed out during installation on Node 24.4.0. Its individual attempt
completed while the aggregate status remained queued. Neither downstream
stack runs nor local tests substitute for fresh qualification of this
combined exact head against main. Mac, Windows, security, live-server,
and all applicable path-triggered jobs must pass. The independent #569
proposal and commercial release decision remain outside this candidate.
