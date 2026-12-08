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

**Observed in raw:** page helpers recursively visit reachable same-origin frame documents and open shadow roots (`src/page-helpers.js:84-125`), filter visibility and optionally viewport bounds, then emit compact numbered interactive elements plus capped page text (`src/page-helpers.js:247-291`). Refs are kept in a page-side map, avoiding DOM mutation (`src/page-helpers.js:128-129,260-279`). A separate AX API returns role/name/description/value records (`src/browser.ts:2253-2272`). Cross-origin frame enumeration exists through the separate frame API, but page-side locator traversal cannot read cross-origin document contents.

**Assessment:** Raw already has the useful DOM plus AX options, open-shadow traversal and compact snapshot. Antigravity's more rigorous frame clipping/transform handling is a plausible improvement for cross-frame geometry, but importing its packaged implementation is out of scope; a separate, focused raw implementation needs browser-backed tests before adoption.

### 3. Action dispatch and reliability

**Observed in Antigravity:** the frame bridge creates isolated worlds, classifies stale-context errors, revalidates frame/session state, and retries stale evaluation once. The debugger utility explicitly reuses an already attached shared debugger and avoids detaching it or disabling domains owned by another client (`guestDebugger.js`). The inspected material does not establish a general action hit-test policy or broad framework-specific controlled-input implementation.

**Observed in raw:** clicks and keyboard actions use CDP `Input.dispatchMouseEvent` / `Input.dispatchKeyEvent`, and un-delayed text uses one `Input.insertText` round trip (`src/browser.ts:1390-1421,1569-1604`). Helpers scroll targets into view and map same-origin iframe coordinates (`src/page-helpers.js:186-211`). Inputs use the native value setter and input/change notifications; contenteditable, Monaco, and CodeMirror paths are handled separately (`src/page-helpers.js:475-529`). Wait APIs cover selector states and page/network events (MCP schemas at `mcp/raw-browser-mcp.mjs:294-305`; implementations in `src/browser.ts`).

**Change made:** snapshot refs now become invalid when their original element is detached or any embedding iframe is disconnected, navigated to a different document, or no longer same-origin accessible. This prevents a later action from using stale geometry; lookup returns no node and the existing action path reports its established “element not found” error. A still-connected moved node preserves identity, and a matching replacement is never silently substituted. The check is intentionally narrow and preserves numeric selector syntax and MCP/bridge schemas (`src/page-helpers.js`, `refConnected` and `findAll`). Helper sentinel and package components are synchronized at `0.9.2`, so an already-injected `0.9.1` helper is refreshed on the next helper call (`src/browser.ts:1086-1114`; bridge-side equivalent `scripts/raw-bridge.mjs:785-840`).

### 4. Screenshots, media, and diagnostic feedback

**Observed in Antigravity:** `guestNetworkController.js` maintains bounded per-guest CDP Network event/body state and re-enables its own domain after detach/navigation; inspected code also applies request/URL redaction and suppression for protected authentication flows. This is useful diagnostic feedback within Antigravity's guest webview.

**Not verified:** the inspected modules do not establish a generalized compressed screenshot/SoM feedback loop, incremental console/network/DOM mutation protocol, or a DOM mutation diff snapshot. The official documentation describes screenshots, console/network inspection and recording at the product level, but does not specify a token-efficient snapshot or diff wire protocol.

**Observed in raw:** screenshots use CDP `Page.captureScreenshot`, support clips, full-page capture, PNG/JPEG and bounded JPEG quality (`src/browser.ts:1883-1917`). The page exposes CDP events, and network buffers are explicitly bounded (`src/browser.ts:1026-1054,1361-1368`). Raw's `raw_run` lets an agent batch inspect-act-wait operations in one MCP call (`mcp/raw-browser-mcp.mjs:337-349`); this reduces round trips without changing the fast control plane.

**Assessment:** keep raw's existing media and event interfaces. A compact diagnostic-tail API may be valuable later, but there was insufficient evidence to define an Antigravity-derived protocol or safe data contract in this change.

### 5. Safety and recovery

**Observed in Antigravity:** identity-provider frame policy redacts URLs and marks some frames protected; popup creation is constrained by user activation, rate, count and destination policy. Its shared debugger helper is careful not to disrupt another CDP client. The reviewed packaged files do not establish a general navigation allowlist for all browser actions; the official IDE overview separately documents allowed/denied sites for opening URLs and downloading files and configurable review for custom JavaScript.

**Observed in raw:** bridge access is loopback and token-protected as described in README; MCP enforces tab ownership/session boundaries, and permission APIs exist for bridge actions. A navigation or execution-context reset clears helper installation state, and the next helper call reinstalls it (`src/browser.ts:1030-1036,1086-1114`). Raw maintains its own permission and ownership policies; Antigravity-specific identity-provider rules should not be transplanted as generic site policy.

## Decision table

| Mechanism | Decision | Engineering reason |
|---|---|---|
| Recursive flattened CDP target attach and OOPIF isolated worlds | Reject for this change | Raw's existing browser and extension bridges own distinct CDP/session lifecycles. Adding another target controller risks cross-client attachment and bridge protocol regressions; no isolated evidence that this is needed for current APIs. |
| Antigravity frame clipping/transform visibility rules | Defer | Strong observed geometry handling, but replacing raw coordinate mapping requires browser integration coverage for nested frames, transforms, clipping and OOPIFs. No source-code copying; a clean raw implementation should be a separately scoped change. |
| DOM plus AX observation, open Shadow DOM, compact snapshot | Keep raw implementation | These already exist in raw as separate, selectable interfaces; Antigravity's reviewed code provided no verified advantage in snapshot quality or token use. |
| Stable-ref stale-node guard | Adopt | Proven unsafe stale geometry can be avoided with a local identity check, no schema or transport changes, and a focused regression test. |
| Native CDP input and framework/editor-specific fill | Keep raw implementation | Raw already uses trusted CDP input dispatch and explicit React/native setter, contenteditable, Monaco, and CodeMirror paths. No verified Antigravity improvement warranted a replacement. |
| Retry stale frame evaluation once | Defer | Valuable in Antigravity's multi-target frame subsystem; raw's current top-level helper refresh path already retries version/context loss. Frame-session retries require a separate OOPIF design. |
| Bounded network diagnostics and safe shared-debugger rules | Keep raw's bounds; reject direct transplant | Raw already bounds Network buffers and has its own protocol lifecycle. Antigravity's Electron shared-WebContents constraints differ from raw's bridge/CDP ownership. |
| Popup limits and identity-provider frame policy | Reject as generic raw policy | These are tied to Antigravity's embedded guest and authentication UX. Raw operates ordinary browser tabs and must preserve its existing user-controlled profile and ownership model. |
| SoM overlays, snapshot diffs, screenshot compression, DOM mutation feed | Reject as unsupported claim | The reviewed modules did not prove these mechanisms. No implementation is justified from conjecture. |
| `raw_run` / `raw_visit` batching, per-tab scheduler, current bridge and PR #21 control plane | Preserve | These are existing raw strengths; replacing them would degrade its low-latency call path, tab isolation or tool compatibility. |

## Scope and verification notes

Only the detached-ref guard, embedding-frame identity guard, and focused tests were implemented. `raw_*` MCP schemas, bridge message protocol, and scheduler code were not changed. The `0.9.2` version synchronization is required because injected helpers use a strict version sentinel; without it, existing pages could keep the old helper after an upgrade. `research/` is outside the explicit npm `files` allowlist in `package.json:32-52` and was checked with `npm pack --dry-run`.

Antigravity evidence was taken from packaged module names `guestFrameBridge.js`, `guestFramePolicy.js`, `guestDebugger.js`, `guestNetworkController.js`, and `webviewBrowser.js`, plus the official browser overview URL above. The evidence supports the described architecture, frame geometry and lifecycle handling, shared-debugger constraints, bounded network diagnostics, popup policy, documented Chrome DevTools MCP attachment, and documented browser settings. Claims about AX/SoM/diff behavior remain unverified.

### Evidence scope and validation receipt

- Program modules came from `resources/app.asar` entries under `dist/`. Relevant symbols are `GuestFrameBridgeController.ensureState`, `withWorld`, `collectTree`, `ensureGuestDebuggerAttached`, `CDP_NETWORK_ENABLE_PARAMS`, `MAX_NETWORK_ENTRIES_PER_GUEST`, and `MAX_CONCURRENT_POPUPS_PER_WEBVIEW`. `dist/languageServer.js` explicitly registers the packaged `chrome-devtools-mcp` executable through `CHROME_DEVTOOLS_MCP_JS`.
- The sidecar SDK's program sources (`index.mjs`, `preload.js`) describe a loopback HTTP UI and `agentapi` bridge, not a browser actuation engine. The two native program binaries were identified but not executed or reverse engineered; no browser behavior is attributed to uninspected binary internals. All extracted program resources and validation caches were removed before commit.
- `npm run check`: version agreement, TypeScript, build, existing tests and disposable-profile browser smoke passed. The first run had 107 passes and 2 host skips; after an isolated .NET build, `npm test` completed **109/109 passes, zero skips**. Native build: **0 warnings, 0 errors**. No standalone lint script exists in `package.json`.
- Added three focused unit tests for detached refs, connected identity/replacements, and embedding-frame invalidation. Disposable-profile smoke additionally verified stale `click`/`fill` refusal, moving a node, shadow-root removal, iframe navigation/removal, and the existing AX, input, screenshot, download, isolated-space, cancellation and CPU-timeout paths. No real browser profile or tabs were used.
- `node scripts/bench.mjs`: all B1–B6 completed using mocks/disposable host instances. B1 aggregate mean **0.76 ms**, p50 **0.65 ms**, p95 **1.42 ms**; B2 `raw_run` 20-step mean **5.32 ms**; B3 pooled helper mean **0.30 ms**; B5 20×15 ms single-WebSocket concurrent batch mean **18.67 ms**. These are current-branch measurements, not a statistically paired baseline comparison. Scheduler/transport source is unchanged apart from version metadata, and the existing performance regression tests passed.
- `npm pack --dry-run`: **36 files**, **151.3 kB** packed / **536.4 kB** unpacked. No `research/`, extracted resources, validation caches, native build products or test files entered the package. `git diff --check` passed.

Owner decisions before a PR: confirm whether to retain the synchronized `0.9.2` patch bump; choose whether OOPIF geometry/isolated-world evaluation deserves a separately scoped follow-up. This change intentionally has no new transport, automatic action replay, new permission policy or public schema.
