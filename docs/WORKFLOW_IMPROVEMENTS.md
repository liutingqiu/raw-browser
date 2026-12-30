# Shared-profile workflow improvements

This follow-up starts at `de20400` on the existing `codex/raw-reliability`
checkout. Raw continues to reuse the user's signed-in Chrome/Edge profile.
The user authorized items 1–4 and 6–7 from the capability review; the task
panel is deferred. A sandbox is not a product goal.

## Delivery plan

| Stage | Intended result | Validation | Status |
| --- | --- | --- | --- |
| 1. Locator contracts | Scoped/strict locators, non-reused references, snapshot versions, actionability, bounded table/container helpers | 44 DOM/input/locator regressions passed; real page gate follows | Implemented |
| 2. Shared page API | MCP scripts reach the same maintained page operations as CLI scripts, retaining ownership, target identity and cancellation | MCP worker/bridge tests and packed execution | In progress |
| 3. Workflow results | Attributed download receipts and explicit action/postcondition results | Concurrent downloads, failed/unknown outcomes and local receipts | In progress |
| 4. Scoped handoff | Pause and resume one task page without disconnecting unrelated work | Multi-client and multi-tab regressions | In progress |
| 5. Complex pages | Explicit frame scope, bounded table reads and container scrolling | Same/cross-origin fixtures and clear unsupported results | In progress |
| 6. Integration | Document actual APIs and limits, validate final Linux candidate | Full regression, package and real extension smoke | Pending |

## Operating constraints

- One source checkout and one MCP per logical agent. Preserve existing local work.
- Use local fixture pages for acceptance; no high-impact real-account actions.
- Do not push, open a PR, publish a release, or replace the installed host/extension.
- Do not add a task panel or another model/task scheduler.
- Preserve tab hygiene, background operation, fixed target identity, cancellation,
  honest unknown results, and the installation/release contracts.
- A local regression proves its tested contract, not arbitrary website business
  success. Never retry an issued submission automatically.

## Baseline

The checkout was clean at `de20400`. The existing installed bridge responded
to a read-only status check before implementation. It is a legacy deployment
separate from this source branch; source changes do not establish deployment.

## Progress and evidence

- Stage 1: `node --test test/browser-input.test.mjs test/locator-contract.test.mjs`: 44 passed, 0 failed. Numbered references keep node identity; structured references additionally require the latest snapshot. Existing iframe geometry and input regressions pass.
- Stage 2 groundwork: callback RPC arms a parent-side waiter before worker-side actions; cancellation stops subsequent callback steps. Worker/bridge/facade/locator subset: 39 passed. Integration remains in progress.

- Stage 4 (extension core): tab/client pause, private resume token and a fresh,
  bounded observation before resume. Session-backed tab controls are checked
  after storage writes; in-flight writes and uncertain commits stay explicit.
  Background clicks now recheck actionability and issue one input sequence.
  Verified by the scoped handoff, input and lifecycle tests plus real Linux
  Chrome (two temporary profiles, four MCP processes, one per test agent).
- Stages 3 and 5 (runtime): attributed download and postcondition evidence,
  scoped frame reads and fills, input files via backend node IDs, navigation
  deadlines, and page control wrappers. Standalone Chrome smoke and 7/7 CDP
  page checks passed. The 1,200-button gate verifies unique references and all
  ordered labels, independent of pre-existing document reference numbers.
- Stage 2 (transport): the bundled in-process MCP path dispatches the portable
  registry through fixed page transports. Worker callbacks are revoked at the
  owning deadline. Fixture and worker tests passed; real extension acceptance
  checked a new receipt different from the pre-click condition, file upload,
  frame fill, scoped pause/observe/resume, and a confirmed task download.
