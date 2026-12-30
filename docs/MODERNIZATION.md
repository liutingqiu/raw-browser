# Reliability and usability milestones

Baseline: main 0a53d4e (0.9.2). This plan implements the architecture review in
small, independently verified changes. Publication and deployment of native
hosts remain separate from source development. Existing browser sessions and
user data are not test fixtures.

| Milestone | Outcome | Acceptance | Status |
| --- | --- | --- | --- |
| 0. Preserve and align | One checkout, original local instructions preserved, reviewed upstream fixes retained | Recovery ref/patch exists; version check and baseline tests | Verified locally |
| A. Strict targets | Explicit profile/account cannot fall back to another target | Missing/ambiguous selection sends no browser actions; identity verified | Runtime and MCP routing verified locally |
| B. Session identity | Display labels do not grant ownership; resources are scoped to a browser session | Same-label agents and reused tab IDs stay isolated | Verified locally |
| C. Execution results | Queued cancellation prevents execution; close results are truthful; scripts have a terminable deadline | Regression tests for cancellation, partial failure, unknown effects and CPU loops | Targeted checks pass; final integration pending |
| D. Connection lifecycle | Per-client subscriptions and attachment lifetimes, detectable event loss | Two-client isolation, disconnect and resynchronization tests | Implemented and locally tested; real extension integration in progress |
| E. First use and diagnostics | Setup, profiles, doctor and popup provide actionable connection states | Help works with broken config; no secret diagnostics; recoverable UI states | Core diagnostics/selection/alias complete; two-entry setup, MCP config checks and localized control UI in progress |
| F. Upgrade and release | Whole-install rollback and verified distribution artifacts | Failure injection; exact packed/native artifacts verified before publication | Local transaction, packed npm and standalone Linux x64 archive checks pass; other OS execution unverified |
| G. Policy and privacy | Invalid configured policy cannot silently grant access | Invalid/revoked policies fail closed; privileged capabilities explicit | Implemented and locally tested; optional-permission migration assessed separately |
| H. System acceptance | Installed-package and real-extension workflows, bounded diagnostics and documented limits | Local fixture E2E, multi-agent/profile checks, clean resource teardown | Packed runtime verified; real extension background click fix and complete recipes/CI gate still pending |

Each change includes focused regression checks. Full type, unit, packaging and
browser checks run at integration points. Mock protocol tests establish
deterministic behavior; real-extension checks are reported separately. Missing
platform coverage is recorded rather than treated as a pass.

## Working agreements

- Keep session identity separate from names shown to people.
- Stop on an explicitly missing or ambiguous target.
- Cancellation is not rollback; uncertain side effects require verification.
- Preserve ownership until close is confirmed.
- Keep the browser tool boundary: planning, business decisions and memory belong
  to the caller.
- Keep changes local until publication is requested. Do not use signed-in user
  profiles for tests that mutate browser state.

## Validation log

- Initial source alignment: preserved the original local MCP instructions in a
  recovery snapshot, then reapplied them to the reviewed upstream implementation
  without reverting upstream version, pooling or cancellation improvements.

- Strict routing and execution integration: library/CLI share bridge resolution;
  each MCP call pins a routing snapshot and namespaces ownership and in-memory
  state by browser/profile/host epoch. Epoch disappearance is a restart, not a
  legacy fallback. An external RAW_CLI adapter remains responsible for its own
  wire protocol; the built-in subprocess mode receives the same pinned target.
- Script deadlines now use a terminable worker with page RPC in the parent.
  CPU loops cannot block JSON-RPC cancellation, stdout cannot corrupt the MCP
  transport, and terminal results stop delayed RPC. This is trusted code, not an
  OS sandbox. Uncertain actions are marked SIDE_EFFECT_UNKNOWN.
- Regression: 38 focused routing, ownership, permission, cancellation and worker
  cases passed, including switching configuration mid-script, profile/tab-id
  reuse, restart during execution, malformed policy, and both MCP dispatch modes.
  Test transports now reject pending calls on exit/error and per-request deadline.
- Runtime validation: 40 runtime/input cases, typecheck, build and dedicated
  direct-CDP browser smoke passed. Real-extension acceptance is tracked separately.

- Execution follow-up: `bfe98cc` drains issued worker RPC before success while
  preserving caught-error recovery. `e17aff6` waits for external CLI closure on
  timeout/cancellation with bounded TERM/KILL escalation and honors policy deny
  after an earlier session approval. Focused worker and MCP terminal tests pass.
- Packed-runtime follow-up: `9d8a90a` runs the actual extracted npm MCP in both
  dispatch modes, verifies worker return/page RPC/CPU timeout and recovery, and
  rejects packages missing worker or subprocess modules. No package was published.
- Native artifact validation: the final self-contained Linux x64 single-file
  executable was archived, validated, extracted byte-for-byte and executed from
  that extraction for both browser protocol modes. Windows/macOS workflow gates
  are configured but were not executed on this machine. Installed hosts remain
  unchanged; their versions are separate from this development checkout.
- Trace work adds opt-in private MCP metadata with hashed identities and no
  arguments, page output or error text. It establishes queue/dispatch timings;
  host/extension/DOM timing breakdown remains a separate integration task.
