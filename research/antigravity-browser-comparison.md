# Antigravity browser control: clean-room comparison

Date: 2026-12-08. This report records a read-only inspection of the installed Antigravity application resources and a source review of this `raw-browser` checkout at baseline `5b877e7` (PR #21 control-plane optimization). Antigravity material was inspected only from packaged program modules in `resources/app.asar`; no user profile, cookies, credentials, tokens, keys, or live browser tabs were inspected. The official browser overview was retrieved from `https://antigravity.google/docs/ide/browser.md` and is treated separately from packaged-code observations. Claims below distinguish observed behavior from what the available code does not establish.

## Findings across the five dimensions

### 1. Transport and page/session attachment

**Observed in Antigravity:** `guestFrameBridge.js` uses CDP `Target.setAutoAttach` with `flatten: true`, tracks attached/detached targets and frame lifecycle, and creates an isolated execution world per frame. Its evaluation path revalidates a frame after a stale execution context and retries once. Frame records include URL/origin and protected identity-provider state. `webviewBrowser.js` manages guest webviews and child popup windows with explicit popup limits, rate/activation policy, and routing rules. This is Antigravity's embedded Electron webview architecture; it does not map one-to-one to ownership of ordinary Chrome tabs.

**Official documentation:** the IDE `/browser` flow starts a Chrome DevTools MCP server with `npx`, attaches to a local Chrome instance after the user enables remote debugging and approves the connection, and supports navigation, input, console/network inspection, traces, Lighthouse, screenshots, and optional WebM recording. The same documentation says the IDE shares one live Chrome connection and active Chrome profile, recommends one browser session at a time, and exposes browser JavaScript policy plus site allow/deny actuation rules. These are documented product capabilities and settings; the packaged modules inspected here do not by themselves prove the full MCP tool implementation.

**Observed in raw:** it has two transports: direct CDP against a dedicated profile and a token-protected loopback CDP facade backed by the browser extension/native host for the user's existing Chrome or Edge profile (README “How it works”). Direct mode has browser-context spaces in `src/browser.ts` around `getSpace`; bridge mode uses tab handles and ownership. MCP tool calls are serialized FIFO per tab while independent tab keys and `raw_visit` can run concurrently; shared state operations use a barrier (`mcp/raw-browser-mcp.mjs:1579-1587`).

**Assessment:** Antigravity has a more explicit recursive OOPIF/frame attachment and execution-context recovery subsystem. Raw already provides ordinary tab ownership, multiple agent sessions and parallel independent work, and extension attachment to the user's existing signed-in profile without enabling browser-wide remote debugging. An existing signed-in profile is not unique to raw: the IDE documentation also describes an active-profile connection. Adopting a second attachment controller into raw would duplicate CDP ownership and risk bridge compatibility.

### 2. Observation, token use, and target identity

**Observed in Antigravity:** `guestFramePolicy.js` computes frame geometry across nested frames, accounts for viewport and overflow clipping, and marks scaled/rotated/skewed/perspective cases non-visible when it cannot safely map an axis-aligned box. `guestFrameBridge.js` filters protected identity-provider frames. The reviewed modules did not establish a general DOM/AX mixed snapshot, Set-of-Mark overlay, stable public element-ref scheme, incremental snapshot diff, or a general shadow-root crawler. Those features are **not verified**, rather than proof that no other component implements them.

**Observed in raw:** page helpers recursively visit reachable same-origin frame documents and open shadow roots, filter visibility and optionally viewport bounds, then emit compact numbered interactive elements plus capped page text. Refs live in a page-side map (`src/page-helpers.js`). A separate AX API returns role/name/description/value records (`src/browser.ts`, `axSnapshot`). The frame API can enumerate cross-origin frames. Page-side locator traversal has access to same-origin document contents.

**Change made:** raw's own geometry implementation measures after scrolling, clips at nested same-origin viewports and overflow ancestors, and maps frame borders and positive axis-aligned scales. It rejects fully clipped targets and unsupported transforms. The disposable-browser smoke exercises nested borders, scale, clipping, rotation rejection, and actual input dispatch.

### 3. Action dispatch and reliability

**Observed in Antigravity:** the frame bridge creates isolated worlds, classifies stale-context errors, revalidates frame/session state, and retries stale evaluation once. The debugger utility explicitly reuses an already attached shared debugger and avoids detaching it or disabling domains owned by another client (`guestDebugger.js`). The inspected material does not establish a general action hit-test policy or broad framework-specific controlled-input implementation.

**Observed in raw:** clicks and keyboard actions use CDP `Input.dispatchMouseEvent` / `Input.dispatchKeyEvent`, and un-delayed text uses one `Input.insertText` round trip (`src/browser.ts`). The input helper uses the native value setter and input/change notifications and supports contenteditable, Monaco, and CodeMirror (`src/page-helpers.js`, `setValue`). Wait APIs cover selector states and page/network events.

**Change made:** snapshot refs expire when the original element detaches or an embedding iframe disconnects, replaces its document, or becomes inaccessible. The existing action path reports “element not found,” and a still-connected moved node preserves its identity. The helper sentinel and package components are synchronized at `0.9.2`, which refreshes `0.9.1` helpers on the next helper call. The direct and bridge helper paths retry once after an explicit CDP missing-context rejection that occurs before execution. Ambiguous failures propagate to the caller. See `refConnected`, `evaluateWithHelpers`, and `evalWithHelpers`.

### 4. Screenshots, media, and diagnostic feedback

**Observed in Antigravity:** `guestNetworkController.js` maintains bounded per-guest CDP Network event/body state and re-enables its own domain after detach/navigation; inspected code also applies request/URL redaction and suppression for protected authentication flows. This is useful diagnostic feedback within Antigravity's guest webview.

**Not verified:** the inspected modules do not establish a generalized compressed screenshot/SoM feedback loop, incremental console/network/DOM mutation protocol, or a DOM mutation diff snapshot. The official documentation describes screenshots, console/network inspection and recording at the product level, but does not specify a token-efficient snapshot or diff wire protocol.

**Observed in raw:** screenshots use CDP `Page.captureScreenshot`, support clips, full-page capture, PNG/JPEG and bounded JPEG quality. The page exposes CDP events and sets explicit network buffer limits (`src/browser.ts`). Raw's `raw_run` batches inspect-act-wait operations in one MCP call (`mcp/raw-browser-mcp.mjs`).

**Assessment:** keep raw's existing media and event interfaces. A compact diagnostic-tail API may be valuable later, but there was insufficient evidence to define an Antigravity-derived protocol or safe data contract in this change.

### 5. Safety and recovery

**Observed in Antigravity:** identity-provider frame policy redacts URLs and marks some frames protected; popup creation is constrained by user activation, rate, count and destination policy. Its shared debugger helper is careful not to disrupt another CDP client. The reviewed packaged files do not establish a general navigation allowlist for all browser actions; the official IDE overview separately documents allowed/denied sites for opening URLs and downloading files and configurable review for custom JavaScript.

**Observed in raw:** bridge access is loopback and token-protected. MCP enforces tab ownership and session boundaries, and permission APIs cover bridge actions. Page navigation clears the direct runtime's helper installation state. Both helper paths also check the in-page version and refresh after a missing or stale sentinel.

## Decision table

| Mechanism | Decision | Engineering reason |
|---|---|---|
| Recursive flattened CDP target attach and OOPIF isolated worlds | Reject for this change | Raw's existing browser and extension bridges own distinct CDP/session lifecycles. Adding another target controller risks cross-client attachment and bridge protocol regressions; no isolated evidence that this is needed for current APIs. |
| Frame clipping and transform checks | Adopt for same-origin frames | Raw's helper maps axis-aligned geometry across nested frames and rejects unsupported transforms. Browser smoke exercises both successful clicks and rejected geometry. |
| DOM plus AX observation, open Shadow DOM, compact snapshot | Keep raw implementation | These already exist in raw as separate, selectable interfaces; Antigravity's reviewed code provided no verified advantage in snapshot quality or token use. |
| Stable-ref stale-node guard | Adopt | Proven unsafe stale geometry can be avoided with a local identity check, no schema or transport changes, and a focused regression test. |
| Native CDP input and framework/editor-specific fill | Keep raw implementation | Raw already uses trusted CDP input dispatch and explicit React/native setter, contenteditable, Monaco, and CodeMirror paths. No verified Antigravity improvement warranted a replacement. |
| Retry an explicitly missing context once | Adopt for helper calls | Retry only the protocol error that establishes the script did not execute. Propagate ambiguous failures and a second rejection. |
| Bounded network diagnostics and safe shared-debugger rules | Keep raw's bounds; reject direct transplant | Raw already bounds Network buffers and has its own protocol lifecycle. Antigravity's Electron shared-WebContents constraints differ from raw's bridge/CDP ownership. |
| Popup limits and identity-provider frame policy | Reject as generic raw policy | These are tied to Antigravity's embedded guest and authentication UX. Raw operates ordinary browser tabs and must preserve its existing user-controlled profile and ownership model. |
| SoM overlays, snapshot diffs, screenshot compression, DOM mutation feed | Reject as unsupported claim | The reviewed modules did not prove these mechanisms. No implementation is justified from conjecture. |
| `raw_run` / `raw_visit` batching, per-tab scheduler, current bridge and PR #21 control plane | Preserve | These are existing raw strengths; replacing them would degrade its low-latency call path, tab isolation or tool compatibility. |

## Scope and verification notes

Raw shares style and box reads within each snapshot or locator operation, extracts text once per text-locator candidate, and fuses helper installation with its first operation on both transports. The direct runtime fuses mutation waits with helper validation, enables accessibility once per page handle, and decodes screenshot bytes once. The native host parses single-frame WebSocket messages from the receive buffer and rents bounded native-message buffers from `ArrayPool<byte>`. Public `page.eval` keeps CDP script completion and special values. The benchmark and evidence report are development files outside the npm package allowlist.

Antigravity evidence was taken from packaged module names `guestFrameBridge.js`, `guestFramePolicy.js`, `guestDebugger.js`, `guestNetworkController.js`, and `webviewBrowser.js`, plus the official browser overview URL above. The evidence supports the described architecture, frame geometry and lifecycle handling, shared-debugger constraints, bounded network diagnostics, popup policy, documented Chrome DevTools MCP attachment, and documented browser settings. Claims about AX/SoM/diff behavior remain unverified.

### Evidence scope and validation receipt

- Program modules came from `resources/app.asar` entries under `dist/`. Relevant symbols are `GuestFrameBridgeController.ensureState`, `withWorld`, `collectTree`, `ensureGuestDebuggerAttached`, `CDP_NETWORK_ENABLE_PARAMS`, `MAX_NETWORK_ENTRIES_PER_GUEST`, and `MAX_CONCURRENT_POPUPS_PER_WEBVIEW`. `dist/languageServer.js` explicitly registers the packaged `chrome-devtools-mcp` executable through `CHROME_DEVTOOLS_MCP_JS`.
- The sidecar SDK's program sources (`index.mjs`, `preload.js`) describe a loopback HTTP UI and `agentapi` bridge. Evidence covers the reviewed program modules. The two native binaries were identified by filename.
- `npm run check` and standalone `npm test` each passed **112/112 tests with zero skips** after a Release build of the .NET 9 host project completed with **0 warnings and 0 errors**.
- Standalone browser smoke covered snapshot ref identity and lifecycle, Shadow DOM, nested frames, clipping and transform rejection, bounded helper recovery, AX, evaluated JavaScript values, input, screenshots, downloads, isolated spaces, cancellation, and CPU timeouts. Native smoke passed in Chrome and Edge modes against disposable hosts.
- The `npm pack --dry-run` inventory contained **36 files**. The allowlist excluded `research/`, tests, benchmarks, `.raw-validation/`, and native build products.

## Paired benchmarks

On December 8, 2026, the same `scripts/bench.mjs` and `scripts/bench-browser.mjs` harnesses ran against a clean archive of `5b877e7` and the final `0.9.2` runtime via `--repo`. Both builds ran on the same Linux x64 host (Intel Core i7-13650HX) with Node `22.23.4`. The real DOM suite used headless Chrome `156.0.8078.79`, loopback fixtures and a new profile for each run. Both native hosts targeted .NET 9, built with SDK `10.0.115`, and ran on runtime `10.0.15` with major roll-forward. The four pairs ran serially in alternating order. Each column reports the median across runs of the stated statistic in milliseconds, and Δ compares the two median means.

### Control plane (B1–B6)

| Workload | Baseline mean | Final mean | Baseline p95 | Final p95 | Mean Δ |
|---|---:|---:|---:|---:|---:|
| B1 single-tool aggregate | 0.3490 | 0.3940 | 0.6600 | 0.7640 | +12.9% |
| B1 `raw_tabs` | 0.5240 | 0.6460 | 0.9975 | 1.0825 | +23.3% |
| B1 `raw_text` | 0.3040 | 0.3290 | 0.5810 | 0.6120 | +8.2% |
| B1 `raw_snapshot` | 0.2360 | 0.2495 | 0.3070 | 0.3200 | +5.7% |
| B1 `raw_click` | 0.3695 | 0.4025 | 0.5025 | 0.5825 | +8.9% |
| B1 `raw_eval` | 0.2115 | 0.2205 | 0.2745 | 0.3185 | +4.3% |
| B1 `raw_group` | 0.4385 | 0.4455 | 0.5755 | 0.6355 | +1.6% |
| B2a `raw_run`, 20 steps | 2.7065 | 2.7255 | 2.7575 | 2.9180 | +0.7% |
| B2b 4 tabs, 8 × 15 ms | 32.5770 | 32.7660 | 32.2985 | 32.2545 | +0.6% |
| B2c 4-tab burst, 16 × 0 ms | 4.2845 | 4.6075 | 5.2900 | 5.3020 | +7.5% |
| B3 warm pooled bridge helpers | 0.1820 | 0.1955 | 0.2980 | 0.3335 | +7.4% |
| B4a tab-owner hot reads | 0.0080 | 0.0080 | 0.0110 | 0.0110 | 0.0% |
| B4b tab-owner no-op prune | 0.0030 | 0.0030 | 0.0045 | 0.0040 | 0.0% |
| B4c permission hot reads | 0.0050 | 0.0050 | 0.0060 | 0.0060 | 0.0% |
| B4d bridge config resolution | 0.0065 | 0.0065 | 0.0080 | 0.0080 | 0.0% |
| B5a single-WebSocket fast replies | 2.1995 | 2.5165 | 3.3890 | 4.3330 | +14.4% |
| B5b single WebSocket, 20 × 15 ms | 18.0635 | 19.4030 | 17.7865 | 18.3900 | +7.4% |
| B5c 4 WebSockets, 40 × 10 ms | 13.0685 | 12.9840 | 12.7330 | 12.8090 | −0.6% |
| B5d native EOF fail-fast | 5.4615 | 3.7095 | 5.4615 | 3.7095 | −32.1% |
| B6a extension dispatch, 5 ms mocked IPC | 0.0260 | 0.0300 | 0.0980 | 0.0965 | +15.4% |
| B6b extension dispatch, pure CPU | 0.0090 | 0.0110 | 0.0155 | 0.0170 | +22.2% |

B3's first helper operation dropped from 3 evaluations to 1. Its expression payload grew from 19,776 to 24,611 UTF-8 bytes as the helper gained geometry and reference checks. The 60-operation warm loop used 60 evaluations and 23,620 expression bytes on each build. B1 aggregate, B3 warm and B5a were slower in each pair. B6 sub-millisecond timings varied in direction across pairs.

### Real DOM, Shadow DOM and iframes

| Workload | Baseline mean | Final mean | Baseline p95 | Final p95 | Mean Δ |
|---|---:|---:|---:|---:|---:|
| Large DOM snapshot | 27.7520 | 8.5341 | 29.0758 | 8.9690 | −69.2% |
| Viewport snapshot | 24.9378 | 5.6355 | 26.4557 | 5.9714 | −77.4% |
| Body text | 0.7232 | 0.7538 | 0.8251 | 0.8997 | +4.2% |
| Text locator, one match | 71.3089 | 13.4312 | 75.2494 | 14.2793 | −81.2% |
| Text locator, many matches | 95.0280 | 13.2349 | 98.9723 | 14.0212 | −86.1% |
| Click | 16.6766 | 16.6132 | 17.6384 | 17.7118 | −0.4% |
| Fill | 1.0374 | 0.9108 | 1.5604 | 1.1742 | −12.2% |
| Selector wait | 0.9019 | 0.5824 | 1.3585 | 0.6622 | −35.4% |
| Mutation wait | 0.7738 | 0.6470 | 0.9239 | 0.7345 | −16.4% |
| Select | 0.9105 | 0.6866 | 1.1153 | 0.7563 | −24.6% |
| Press | 0.5950 | 0.5096 | 0.8416 | 0.6893 | −14.4% |
| Public `eval` | 0.4471 | 0.5447 | 0.6334 | 0.7991 | +21.8% |
| Shadow DOM text | 0.6395 | 0.7331 | 0.7342 | 0.9967 | +14.6% |
| Nested iframe text | 0.7716 | 0.8572 | 0.9609 | 0.9913 | +11.1% |
| Nested iframe click | 16.7163 | 16.5486 | 17.4447 | 18.0019 | −1.0% |
| Frame tree | 0.5623 | 0.5101 | 0.7298 | 0.6454 | −9.3% |
| Accessibility snapshot | 108.0744 | 107.9865 | 112.8077 | 112.5076 | −0.1% |
| Screenshot | 43.6991 | 46.4060 | 52.0792 | 54.5367 | +6.2% |
| Ten batched actions | 83.2509 | 83.3406 | 84.8236 | 84.4272 | +0.1% |
| Cold helper and snapshot | 3.1872 | 2.5206 | 3.9724 | 2.7719 | −20.9% |

| Work count | Baseline | Final |
|---|---:|---:|
| Top-level `getComputedStyle` calls per large snapshot | 34,835 | 2,438 |
| Top-level `getBoundingClientRect` calls per large snapshot | 1,212 | 1,210 |
| Top-level `innerText` reads per large snapshot | 1,208 | 1,208 |
| Snapshot characters | 37,646 | 37,646 |
| CDP evaluations per mutation wait | 2 | 1 |
| CDP evaluations per cold helper and snapshot | 2 | 1 |
| CDP `Accessibility.enable` calls across 15 warm AX snapshots | 15 | 0 |

All eight DOM runs produced the same URL-normalized snapshot SHA-256, `385d421edf50d2f3f9d38483adbcb9c47c60b577eb25c474d01d61c7a522c751`. Both snapshot sizes and both text-locator workloads improved in every pair. Screenshot wall time increased in each pair. Public eval, Shadow DOM text and nested frame text varied in direction across pairs.
