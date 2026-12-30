# Reliability and usability milestones

Baseline: main 0a53d4e (0.9.2). This plan implements the architecture review in
small, independently verified changes. Publication and deployment of native
hosts remain separate from source development. Existing browser sessions and
user data are not test fixtures.

| Milestone | Outcome | Acceptance | Status |
| --- | --- | --- | --- |
| 0. Preserve and align | One checkout, original local instructions preserved, reviewed upstream fixes retained | Recovery ref/patch exists; version check and baseline tests | In progress |
| A. Strict targets | Explicit profile/account cannot fall back to another target | Missing/ambiguous selection sends no browser actions; identity verified | Planned |
| B. Session identity | Display labels do not grant ownership; resources are scoped to a browser session | Same-label agents and reused tab IDs stay isolated | Planned |
| C. Execution results | Queued cancellation prevents execution; close results are truthful; scripts have a terminable deadline | Regression tests for cancellation, partial failure, unknown effects and CPU loops | Planned |
| D. Connection lifecycle | Per-client subscriptions and attachment lifetimes, detectable event loss | Two-client isolation, disconnect and resynchronization tests | Planned |
| E. First use and diagnostics | Setup, profiles, doctor and popup provide actionable connection states | Help works with broken config; no secret diagnostics; recoverable UI states | Planned |
| F. Upgrade and release | Whole-install rollback and verified distribution artifacts | Failure injection; exact packed/native artifacts verified before publication | Planned |
| G. Policy and privacy | Invalid configured policy cannot silently grant access | Invalid/revoked policies fail closed; privileged capabilities explicit | Planned |
| H. System acceptance | Installed-package and real-extension workflows, bounded diagnostics and documented limits | Local fixture E2E, multi-agent/profile checks, clean resource teardown | Planned |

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
