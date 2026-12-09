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

**Change made:** raw's geometry implementation measures after scrolling, clips nested same-origin input targets at viewports and applicable overflow ancestors, and maps frame borders, padding and positive axis-aligned scales. It checks the hit at each frame boundary and inside the target document, including open shadow trees. `find` and `findAll` preserve observable boxes outside the viewport. Disposable Chromium smoke exercises nested borders, scale, rotation rejection, fixed positioning, padded frames, clipped content, Shadow DOM and actual input dispatch.

### 3. Action dispatch and reliability

**Observed in Antigravity:** the frame bridge creates isolated worlds, classifies stale-context errors, revalidates frame/session state, and retries stale evaluation once. The debugger utility explicitly reuses an already attached shared debugger and avoids detaching it or disabling domains owned by another client (`guestDebugger.js`). The inspected material does not establish a general action hit-test policy or broad framework-specific controlled-input implementation.

**Observed in raw:** clicks and keyboard actions use CDP `Input.dispatchMouseEvent` / `Input.dispatchKeyEvent`, and un-delayed text uses one `Input.insertText` round trip (`src/browser.ts`). The input helper uses the native value setter and input/change notifications and supports contenteditable, Monaco, and CodeMirror (`src/page-helpers.js`, `setValue`). Wait APIs cover selector states and page/network events.

**Change made:** snapshot refs expire when the original element detaches or an embedding iframe disconnects, replaces its document, or becomes inaccessible. The existing action path reports “element not found,” and a still-connected moved node preserves its identity. The helper sentinel and package components are synchronized at `0.9.2`, which refreshes `0.9.1` helpers on the next helper call. The direct and bridge paths refresh helpers only when the in-page version guard returns before the operation runs. CDP errors propagate after a single attempt because a missing-context error can arrive after the operation has already run. See `refConnected`, `evaluateWithHelpers`, and `evalWithHelpers`.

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
| Refresh helpers on a missing or stale sentinel | Adopt for helper calls | The in-page version guard returns before running the operation. CDP errors propagate because their timing is ambiguous. |
| Bounded network diagnostics and safe shared-debugger rules | Keep raw's bounds; reject direct transplant | Raw already bounds Network buffers and has its own protocol lifecycle. Antigravity's Electron shared-WebContents constraints differ from raw's bridge/CDP ownership. |
| Popup limits and identity-provider frame policy | Reject as generic raw policy | These are tied to Antigravity's embedded guest and authentication UX. Raw operates ordinary browser tabs and must preserve its existing user-controlled profile and ownership model. |
| SoM overlays, snapshot diffs, screenshot compression, DOM mutation feed | Reject as unsupported claim | The reviewed modules did not prove these mechanisms. No implementation is justified from conjecture. |
| `raw_run` / `raw_visit` batching, per-tab scheduler, current bridge and PR #21 control plane | Preserve | These are existing raw strengths; replacing them would degrade its low-latency call path, tab isolation or tool compatibility. |

## Scope and verification notes

Raw shares style and box reads within each snapshot or locator operation. It uses each element's computed visibility and follows composed ancestors for display and opacity, including slot assignment. It extracts text once per text-locator candidate and fuses helper installation with its first operation on both transports. The direct runtime fuses mutation waits with helper validation, shares pending accessibility enablement and invalidates it on explicit CDP disable, and decodes screenshot bytes once. The native host parses single-frame WebSocket messages from its receive buffer, avoiding the outer `MemoryStream` and `ToArray` copy, and rents bounded native-message buffers from `ArrayPool<byte>`. Public `page.eval` keeps CDP script completion and special values. The benchmark and evidence report are development files outside the npm package allowlist.

Antigravity evidence was taken from packaged module names `guestFrameBridge.js`, `guestFramePolicy.js`, `guestDebugger.js`, `guestNetworkController.js`, and `webviewBrowser.js`, plus the official browser overview URL above. The evidence supports the described architecture, frame geometry and lifecycle handling, shared-debugger constraints, bounded network diagnostics, popup policy, documented Chrome DevTools MCP attachment, and documented browser settings. Claims about AX/SoM/diff behavior remain unverified.

### Evidence scope and validation receipt

- Program modules came from `resources/app.asar` entries under `dist/`. Relevant symbols are `GuestFrameBridgeController.ensureState`, `withWorld`, `collectTree`, `ensureGuestDebuggerAttached`, `CDP_NETWORK_ENABLE_PARAMS`, `MAX_NETWORK_ENTRIES_PER_GUEST`, and `MAX_CONCURRENT_POPUPS_PER_WEBVIEW`. `dist/languageServer.js` explicitly registers the packaged `chrome-devtools-mcp` executable through `CHROME_DEVTOOLS_MCP_JS`.
- The sidecar SDK's program sources (`index.mjs`, `preload.js`) describe a loopback HTTP UI and `agentapi` bridge. Evidence covers the reviewed program modules. The two native binaries were identified by filename.
- `npm run check` and standalone `npm test` each passed **118/118 tests with zero skips** after a Release build of the .NET 9 host project completed with **0 warnings and 0 errors**.
- Standalone browser smoke covered snapshot ref identity and lifecycle, Shadow DOM, nested frames, clipping and transform rejection, bounded helper recovery, AX, evaluated JavaScript values, input, screenshots, downloads, isolated spaces, cancellation, and CPU timeouts. Native smoke passed in Chrome and Edge modes against disposable hosts.
- The `npm pack --dry-run` inventory contained **36 files**. The allowlist excluded `research/`, tests, benchmarks, `.raw-validation/`, and native build products.

## Paired benchmarks

On December 9, 2026 (China Standard Time), the same `scripts/bench.mjs` and `scripts/bench-browser.mjs` harnesses ran against a clean archive of `5b877e7` and the `0.9.2` code in this revision via `--repo`. Both builds ran on the same Linux x64 host (Intel Core i7-13650HX) with Node `22.23.4`. The real DOM suite used headless Chrome `156.0.8078.79`, loopback fixtures and a fresh profile for each run. Both native hosts targeted .NET 9, built with SDK `10.0.115`, and ran on runtime `10.0.15` with major roll-forward. Four pairs ran serially in alternating baseline-first and candidate-first order.

The tables report medians of the four per-run means and p95s in milliseconds. Δ compares the median means. Each run uses nearest-rank p95 (sorted sample at rank `ceil(0.95 × n)`, with ranks starting at one). For 15 or fewer samples p95 is the run maximum, so the batch tails and single-sample B5d row are descriptive. The mock and real Chromium workloads report wall time, including transport and scheduling variation.

### Control plane (B1–B6)

| Workload | Samples per run | Baseline mean | Final mean | Baseline p95 | Final p95 | Mean Δ |
|---|---:|---:|---:|---:|---:|---:|
| B1 single-tool aggregate | 120 | 0.6260 | 1.0995 | 1.1470 | 2.0330 | +75.6% |
| B1 `raw_tabs` | 20 | 0.6530 | 1.5085 | 1.2135 | 2.6705 | +131.0% |
| B1 `raw_text` | 20 | 0.5650 | 0.7750 | 0.9735 | 1.2820 | +37.2% |
| B1 `raw_snapshot` | 20 | 0.4180 | 0.7795 | 0.5955 | 1.1670 | +86.5% |
| B1 `raw_click` | 20 | 0.6020 | 1.2700 | 0.8760 | 1.9320 | +111.0% |
| B1 `raw_eval` | 20 | 0.5515 | 0.7950 | 0.8790 | 1.1150 | +44.2% |
| B1 `raw_group` | 20 | 0.8480 | 1.4000 | 1.1435 | 1.7845 | +65.1% |
| B2a `raw_run`, 20 steps | 5 | 6.0800 | 9.9480 | 8.0250 | 13.3975 | +63.6% |
| B2b 4 tabs, 8 × 15 ms | 10 | 34.3685 | 34.6910 | 36.1720 | 36.2625 | +0.9% |
| B2c 4-tab burst, 16 × 0 ms | 20 | 4.3660 | 6.0605 | 7.4625 | 8.0500 | +38.8% |
| B3 warm pooled bridge helpers | 60 | 0.3145 | 0.4235 | 0.6485 | 0.8115 | +34.7% |
| B4a tab-owner hot reads | 2000 | 0.0080 | 0.0085 | 0.0115 | 0.0135 | +6.2% |
| B4b tab-owner no-op prune | 300 | 0.0035 | 0.0030 | 0.0035 | 0.0030 | −14.3% |
| B4c permission hot reads | 2000 | 0.0050 | 0.0050 | 0.0050 | 0.0055 | 0.0% |
| B4d bridge config resolution | 1500 | 0.0070 | 0.0070 | 0.0080 | 0.0085 | 0.0% |
| B5a single-WebSocket fast replies | 30 | 3.3530 | 3.9475 | 5.9265 | 8.5110 | +17.7% |
| B5b single WebSocket, 20 × 15 ms | 10 | 19.1520 | 18.7450 | 24.8070 | 23.2150 | −2.1% |
| B5c 4 WebSockets, 40 × 10 ms | 10 | 15.3400 | 15.1310 | 19.6480 | 19.0735 | −1.4% |
| B5d native EOF fail-fast | 1 | 8.1125 | 8.1780 | 8.1125 | 8.1780 | +0.8% |
| B6a extension dispatch, 5 ms mocked IPC | 40 | 0.0330 | 0.0400 | 0.1045 | 0.1255 | +21.2% |
| B6b extension dispatch, pure CPU | 40 | 0.0130 | 0.0130 | 0.0165 | 0.0255 | 0.0% |

B1 uses an MCP subprocess with a mock bridge. B3 uses the pooled bridge client with a mock CDP server. Its cold helper operation dropped from 3 evaluations to 1 while expression bytes grew from 19,776 to 28,881. Each warm loop used 60 evaluations and 23,620 bytes on both builds. The B3 warm bridge path dropped the retry catch. B1 and B3 measured slower in all four pairs, despite unchanged warm B3 work counts. B5a measures the completion latency of fast native-host WebSocket replies while a 200 ms request is in flight. Its median increased and three of four pairs were slower. These timings do not isolate the cost of individual source changes.

### Real DOM, Shadow DOM and iframes

| Workload | Samples per run | Baseline mean | Final mean | Baseline p95 | Final p95 | Mean Δ |
|---|---:|---:|---:|---:|---:|---:|
| Large DOM snapshot | 30 | 28.8505 | 12.2293 | 38.4115 | 19.7837 | −57.6% |
| Viewport snapshot | 30 | 26.1048 | 7.6306 | 30.9179 | 12.8947 | −70.8% |
| Body text | 30 | 1.0733 | 1.8900 | 1.5361 | 2.3679 | +76.1% |
| Text locator, selective query | 30 | 69.8328 | 14.5333 | 79.2346 | 16.6699 | −79.2% |
| Text locator, broad query | 30 | 92.4503 | 13.7856 | 131.3784 | 16.9954 | −85.1% |
| Click | 30 | 16.6308 | 16.6431 | 18.1092 | 18.3090 | +0.1% |
| Fill | 30 | 2.4002 | 2.2544 | 2.8957 | 2.7481 | −6.1% |
| Selector wait | 30 | 2.2911 | 2.2269 | 2.7893 | 2.8753 | −2.8% |
| `waitForMutation`, already satisfied | 30 | 3.5635 | 2.3470 | 4.7059 | 2.7529 | −34.1% |
| `waitForMutation`, observer then mutation | 15 | 10.7157 | 9.4880 | 12.7191 | 10.6943 | −11.5% |
| Select | 30 | 2.2919 | 2.3765 | 2.8110 | 2.8226 | +3.7% |
| Press | 30 | 2.1608 | 2.3492 | 3.2809 | 3.3575 | +8.7% |
| Public `eval` | 30 | 1.6571 | 1.8683 | 2.3999 | 2.8010 | +12.7% |
| Shadow DOM text | 30 | 1.9462 | 2.0990 | 2.3670 | 2.5657 | +7.9% |
| Nested iframe text | 30 | 2.4352 | 2.2896 | 2.8090 | 2.8011 | −6.0% |
| Nested iframe click | 15 | 16.5660 | 16.5768 | 18.7397 | 17.7409 | +0.1% |
| Frame tree | 30 | 1.4664 | 1.2393 | 1.9209 | 1.7074 | −15.5% |
| Accessibility snapshot | 15 | 140.3728 | 142.5476 | 171.9312 | 182.8284 | +1.5% |
| Screenshot | 15 | 49.8876 | 49.8116 | 53.0783 | 54.3070 | −0.2% |
| Ten batched actions | 15 | 83.2173 | 83.6712 | 84.4364 | 89.9759 | +0.5% |
| Cold helper and snapshot | 15 | 8.1170 | 6.6574 | 11.0656 | 8.7975 | −18.0% |

The selective text query matches the final button and its row. The observer workload schedules an insertion 5 ms after each observer is installed, including the five warmups. Each run verified 20 installations. Cold helper samples exclude the sentinel reset from both duration and CDP evaluation counts.

| Work count | Baseline | Final |
|---|---:|---:|
| Top-level `getComputedStyle` calls per large snapshot | 34,834 | 2,439 |
| Top-level `getBoundingClientRect` calls per large snapshot | 1,212 | 1,210 |
| Top-level `innerText` reads per large snapshot | 1,208 | 1,208 |
| Snapshot characters | 37,646 | 37,646 |
| CDP evaluations per already-satisfied mutation wait | 2 | 1 |
| CDP evaluations per observed mutation wait | 2 | 1 |
| CDP evaluations per cold helper and snapshot | 2 | 1 |
| CDP `Accessibility.enable` calls across 15 warm AX snapshots | 15 | 0 |

All eight DOM runs produced the same URL-normalized snapshot SHA-256, `6b24e7db9cae06441d4713ddb3ad55354e23e084eee2a70fa7b366490756fdee`. Both snapshot sizes and both text locator workloads improved in all four pairs. The benchmark keeps the hidden fixture button hidden in both builds. Chromium smoke separately verifies the intentional visibility change for a child that overrides its ancestor's `visibility: hidden`.

### Per-pair means

Each cell shows baseline → candidate in milliseconds. Pairs 1 and 3 ran baseline first, and pairs 2 and 4 ran candidate first.

| Workload | Pair 1 | Pair 2 | Pair 3 | Pair 4 |
|---|---:|---:|---:|---:|
| B1 single-tool aggregate | 1.0120 → 1.4430 | 0.4180 → 0.5590 | 0.3720 → 1.1410 | 0.8340 → 1.0580 |
| B1 `raw_tabs` | 1.7240 → 1.9510 | 0.6030 → 0.5760 | 0.6350 → 2.0560 | 0.6710 → 1.0660 |
| B1 `raw_text` | 1.0910 → 1.2310 | 0.3030 → 0.2860 | 0.3770 → 0.7210 | 0.7530 → 0.8290 |
| B1 `raw_snapshot` | 0.5960 → 0.7840 | 0.2420 → 0.4490 | 0.2460 → 0.7750 | 0.5900 → 0.8230 |
| B1 `raw_click` | 0.8440 → 1.5920 | 0.3750 → 0.5340 | 0.3600 → 1.0130 | 0.8290 → 1.5270 |
| B1 `raw_eval` | 0.5870 → 1.3850 | 0.5160 → 0.4970 | 0.1990 → 0.8100 | 0.7410 → 0.7800 |
| B1 `raw_group` | 1.2280 → 1.7110 | 0.4680 → 1.0110 | 0.4160 → 1.4740 | 1.4220 → 1.3260 |
| B2a `raw_run`, 20 steps | 8.7530 → 14.2710 | 2.8530 → 11.5260 | 3.4070 → 8.3700 | 9.7250 → 6.9660 |
| B2b 4 tabs, 8 × 15 ms | 34.6690 → 34.5220 | 33.8440 → 34.5520 | 34.3530 → 34.8300 | 34.3840 → 34.8930 |
| B2c 4-tab burst, 16 × 0 ms | 6.5920 → 6.2060 | 4.0910 → 5.9300 | 4.6410 → 5.4330 | 3.7760 → 6.1910 |
| B3 warm pooled bridge helpers | 0.2750 → 0.4990 | 0.1810 → 0.2720 | 0.3540 → 0.4480 | 0.3570 → 0.3990 |
| B4a tab-owner hot reads | 0.0080 → 0.0090 | 0.0080 → 0.0070 | 0.0080 → 0.0110 | 0.0080 → 0.0080 |
| B4b tab-owner no-op prune | 0.0030 → 0.0030 | 0.0030 → 0.0030 | 0.0040 → 0.0030 | 0.0040 → 0.0040 |
| B4c permission hot reads | 0.0050 → 0.0050 | 0.0050 → 0.0050 | 0.0050 → 0.0050 | 0.0050 → 0.0050 |
| B4d bridge config resolution | 0.0070 → 0.0080 | 0.0080 → 0.0070 | 0.0070 → 0.0070 | 0.0060 → 0.0070 |
| B5a single-WebSocket fast replies | 3.1240 → 3.9220 | 4.0430 → 2.7380 | 3.5820 → 4.3540 | 2.3630 → 3.9730 |
| B5b single WebSocket, 20 × 15 ms | 18.5130 → 18.1000 | 19.4100 → 19.0690 | 18.9690 → 18.4210 | 19.3350 → 19.4270 |
| B5c 4 WebSockets, 40 × 10 ms | 15.0300 → 13.5590 | 15.6180 → 15.2860 | 15.5700 → 14.9760 | 15.1100 → 15.7260 |
| B5d native EOF fail-fast | 3.4650 → 8.7210 | 8.1530 → 8.2450 | 8.8860 → 7.2120 | 8.0720 → 8.1110 |
| B6a extension dispatch, 5 ms mocked IPC | 0.0220 → 0.0550 | 0.0420 → 0.0340 | 0.0370 → 0.0390 | 0.0290 → 0.0410 |
| B6b extension dispatch, pure CPU | 0.0030 → 0.0160 | 0.0130 → 0.0110 | 0.0130 → 0.0120 | 0.0160 → 0.0140 |
| Large DOM snapshot | 33.2580 → 13.7367 | 28.4672 → 12.2973 | 29.0028 → 12.0088 | 28.6981 → 12.1614 |
| Viewport snapshot | 26.7933 → 6.8778 | 26.3223 → 7.2119 | 25.8873 → 8.0493 | 25.1635 → 8.3074 |
| Body text | 2.8566 → 1.8243 | 1.1244 → 1.9557 | 0.9091 → 2.0553 | 1.0221 → 1.3333 |
| Text locator, selective query | 69.5006 → 14.7383 | 76.1753 → 13.7630 | 70.1650 → 14.6539 | 67.7524 → 14.4128 |
| Text locator, broad query | 92.7119 → 14.9726 | 100.8662 → 13.9148 | 90.3583 → 13.6565 | 92.1887 → 13.2304 |
| Click | 16.5544 → 16.6733 | 16.6688 → 16.7111 | 16.5927 → 16.6129 | 16.7114 → 16.6010 |
| Fill | 2.4609 → 2.3051 | 2.3394 → 2.2037 | 1.9400 → 2.0215 | 2.5572 → 2.6004 |
| Selector wait | 2.1800 → 2.2940 | 1.0677 → 2.4445 | 2.6172 → 1.9532 | 2.4023 → 2.1598 |
| `waitForMutation`, already satisfied | 3.4402 → 2.3802 | 4.1600 → 2.5033 | 3.6868 → 2.2042 | 2.3930 → 2.3137 |
| `waitForMutation`, observer then mutation | 11.2193 → 9.5516 | 9.8558 → 9.8019 | 10.4376 → 9.4245 | 10.9939 → 9.3159 |
| Select | 2.1716 → 2.3646 | 2.3093 → 2.2909 | 2.2744 → 2.3884 | 2.3250 → 2.5691 |
| Press | 2.4191 → 2.5773 | 2.4026 → 2.6739 | 1.9191 → 2.1211 | 1.7370 → 1.7311 |
| Public `eval` | 2.2832 → 1.6680 | 2.4269 → 2.0686 | 1.0309 → 2.1819 | 0.8562 → 1.6230 |
| Shadow DOM text | 2.3892 → 2.1595 | 1.8985 → 2.1874 | 1.9940 → 2.0385 | 1.8448 → 1.5231 |
| Nested iframe text | 2.4062 → 2.0341 | 2.4706 → 2.3790 | 2.2189 → 2.2768 | 2.4643 → 2.3024 |
| Nested iframe click | 16.5833 → 16.5614 | 16.5393 → 16.5095 | 16.5486 → 16.6502 | 16.6265 → 16.5922 |
| Frame tree | 1.4232 → 1.3908 | 1.1173 → 1.0824 | 1.5096 → 1.3214 | 1.6273 → 1.1572 |
| Accessibility snapshot | 148.5365 → 133.9008 | 128.8595 → 139.2700 | 135.1218 → 145.8252 | 145.6238 → 148.2830 |
| Screenshot | 49.9241 → 49.7424 | 45.8733 → 49.8808 | 49.8512 → 49.8973 | 50.0340 → 47.7620 |
| Ten batched actions | 83.2030 → 84.0926 | 83.2316 → 83.1975 | 83.1768 → 84.3314 | 83.2594 → 83.2499 |
| Cold helper and snapshot | 7.8572 → 6.4183 | 8.3305 → 6.8966 | 9.3625 → 5.9473 | 7.9035 → 7.2526 |
