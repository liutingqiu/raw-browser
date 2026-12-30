# Reliability and usability milestones

Baseline: reviewed main `0a53d4e` (0.9.2). Development remains in one checkout
on `codex/raw-reliability`. Original local edits are preserved in a recovery
ref, stash and private backup. Mandatory MCP tab hygiene instructions remain
in the source. All implementation commits are local; deployment and publication
are separate tasks.

## Milestones

| Stage | Delivered contract | Local evidence |
| --- | --- | --- |
| 0. Preserve and align | One checkout; original edits recoverable; audited upstream retained | Recovery ref/stash; single worktree; original MCP instructions |
| A. Strict targets | Explicit missing/ambiguous profiles fail; each task pins browser, profile and epoch | Runtime, bridge and MCP regressions, including config changes during scripts |
| B. Identity and ownership | Random immutable agent identity; labels only display data; resources scoped to profile lifetime | Same-label agents, reused tab IDs/ports, restart and independent claims |
| C. Execution results | Queued cancellation skips execution; truthful close results; terminable deadlines and uncertain-effect isolation | Worker loops, RPC drain, CLI cleanup, partial closure and late-debugger faults |
| D. Connection lifecycle | Per-client subscriptions/leases; detectable event loss; layered readiness and bounded native writes | Client/host tests, native smoke, blocked-stream harness and real extension reconnect |
| E. First use | Two setup modes; stable profiles/aliases; doctor; per-agent MCP fragments and duplicate inspection; localized controls | CLI/popup tests, broken-config help and redacted diagnostics |
| F. Installation and release | Persistent snapshots; authenticated reconnect hold; exact-artifact readiness and verified rollback; same-release checksums and candidate gates | Shared Node/PowerShell policy, installer faults and extracted artifacts |
| G. Policy and privacy | Invalid configured policy fails closed; revocation works; bounded private metadata trace | Policy and trace fault tests, real cross-layer trace |
| H. User workflows | Three recipes through actual npm, MV3 extension and native host | Two profiles/four agents, receipts, trusted input, focus, PNG, completed download, cleanup, pause/reconnect and fixture-tab preservation |

F09 now keeps the transaction open through post-activation identity/artifact
readiness and verifies old healthy connections before reporting rollback. A
legacy/incomplete live host is refused before mutation; a fresh installation
remains pending until the extension connects. The actual extension gate also
tests same-version different-hash activation and a post-readiness failure with
real old-artifact reconnection. Restored files alone do not establish recovery.

## Implementation record

- Target/identity: `042a074`, `9959d32`, `b6cb153`, `03fd4c4`, `9e5c587`.
- Policy/diagnostics/onboarding: `f8a41a6`, `fbe8511`, `b1fea63`, `ca8e60b`,
  `27bf56e`, `6f13c4b`.
- Leases: `babd458`. Slow sockets receive `Raw.eventGap` and close, requiring
  reconnect/resubscription/snapshot rather than silent history loss.
- Execution: `bfe98cc`, `e17aff6`, `db95767` drain issued work and retain queue
  ownership through external cleanup. `f65c49a`, `fdcc842` cancel extension work
  and stop mutation chains. Late debugger operations quarantine their generation
  until settlement and confirmed detach; late completion cannot continue input.
- Process isolation: `32d79ad` starts Windows targets suspended in a
  non-breakaway kill-on-close Job. Unproved cleanup creates durable private
  quarantine requiring manual acknowledgement to clear.
- Native transport: `c071774` bounds output-lock acquisition, write, flush and
  response. A blocked/interrupted frame retires the transport. A C# harness
  covers synchronous blocking and streams that ignore cancellation.
- Upgrade readiness: `b6b211e` adds exact authenticated maintenance retirement,
  extension ACK and bounded persistent reconnect hold, startup restoration gate
  and cached executable hash. `977ad3c` shares readiness/recovery policy between
  Node and PowerShell and retains snapshots through verified activation.
- Distribution: `a407d39`, `db22ca8`, `9d8a90a`, `ab832ab` protect persistent
  state and package membership. Exact extracted candidates gate promotion.
- Real extension: `ad0a0aa` fixes trusted background clicks without activating
  tabs; `38a066a` exercises complete local task recipes.
- Trace: `e461c04`, `810a449`, `32d79ad`, `c071774` correlate request IDs across
  MCP, HTTP/WS, native and extension. Identity values are hashed. Arguments,
  URLs, output and raw errors are excluded. Durations are nested, not additive;
  DOM time remains included in extension execution.

## Validation boundaries

Use temporary homes, clean profiles and loopback fixtures. Real account
transactions, purchases, public posts and destructive user actions are excluded.
Mock fault injection, actual native execution, packed npm execution and actual
extension acceptance are distinct evidence categories.

The final implementation integration run passed 373 tests: 369 passed and four
Windows-only cases skipped, with no failures. Typecheck, build, version checks
and a warnings-as-errors native build passed at 0.9.2. The delivery record
identifies the exact subsequently packed candidate, hashes and real artifact
gate results; earlier candidate passes are not substituted for that check.

Linux x64 is the locally executed native/real-extension platform. Windows Job
Object runtime and PowerShell installer tests are configured on native Windows
CI; Linux C# compilation is not Windows API validation. macOS and other CPUs
require matching-runner evidence. No remote workflow has been executed or
published as part of this local task.

Installed service state is independent of source. A legacy host can be reachable
with unknown layered readiness. Do not downgrade it or infer new capabilities
from source tests.

Broad extension permissions remain unchanged. Optional-permission migration is
a separate compatibility/UX project. `raw_call` retains full browser authority;
`raw_run` is trusted OS-capable code, not a sandbox. Setup prints a reviewable
plan. Human authorization and business decisions remain in the caller.

Benchmarks validate actual command counts/results and bound RPC waits. Warm
quiet CDP needs no overlay injection after warmup; mock dispatch timings are not
website performance. Record environment, sample count, transport and warm/cold
state. No before/after speedup is claimed without a comparable baseline.

See [session contracts](RELIABILITY.md) and
[installation/release gates](RELEASE_VERIFICATION.md).
