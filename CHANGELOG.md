# Changelog

All notable changes to `raw` are documented here. The format follows Keep a Changelog and versions
follow Semantic Versioning.

## [Unreleased]

## [0.9.3] - 2026-12-31

### Added

- Add opt-in `managedDraft` v1 contract for cooperating top-document drafts with
  explicit visible identity/label checks, per-resource leases, session-backed
  pending/dispute journaling, correlated E0–E3 receipts, read-only recovery and
  strict event history validation (`src/managed-draft.ts`, `edge-bridge/extension/draft-*.js`).
- Forward `frozen`, `pinned`, `autoDiscardable`, `lastAccessed`, `restricted`
  and `missingFields` tab metadata through extension, native host, bridge and
  `raw_tabs`, with optional read-only candidate filtering and ranking.
- Add `PageHandle.describeScene()` and pure runtime contract modules
  `dist/scene-state.js`, `dist/evidence-ledger.js`, `dist/observation-journal.js`
  and `dist/complex-scene.js` (also included in npm release asset verification).
- Support `scope: "tab" | "client"` in `PageHandle.pause(reason, scope)`.
- Share tab-bound page operations with the bundled MCP script runner, including
  strict/scoped locators, versioned snapshot refs, bounded table/container reads,
  file upload and immutable frame selection.
- Verify download provenance, file freshness and byte counts; return structured
  action/postcondition evidence without replaying submissions.
- Add tab-scoped manual pause, bounded observation and explicit resume, with
  session persistence and uncertain-effect reporting.

### Fixed

- Expand `draft-page.js` human-takeover and lifecycle detection with window
  `blur`, `resume`, `keyup`, `touchmove`, `touchend`, `touchcancel`,
  `pointercancel`, `dragstart`, `drop`, `paste`, `cut` and `contextmenu` while
  ignoring non-window element `blur`.
- Prevent `raw_tabs()` from emitting broken truncated JSON past 20 KB by falling
  back to compact serialization and a valid bounded summary preserving owned and
  active tabs.
- Route `Raw.pause`, `Raw.controlState` and `Raw.resume` on `/devtools/page/{id}`
  sockets using the page socket's own `clientId`, and send client-scoped
  `page.pause(reason, "client")` over the page transport rather than the pooled
  browser channel.
- Cancel callback-scoped RPC after an operation ends; bound navigation callbacks
  and reject absent navigation rather than reporting a successful timed wait.

## [0.9.2] - 2026-12-08

### Changed

- DOM snapshots and text locators reuse geometry and style reads within each
  operation. Text locators extract each candidate's text once before sorting.
  Visibility uses the element's computed visibility and checks display and
  opacity along the composed tree, including assigned slots.
- Direct CDP and the extension bridge combine helper installation and the first
  operation into one evaluation. Direct CDP also combines mutation waits with
  helper validation, shares accessibility enablement across concurrent calls
  until CDP disables it, and decodes screenshots once.
- The native host parses single-frame WebSocket requests from its receive
  buffer, avoiding the outer `MemoryStream` and `ToArray` copy. Native-message
  buffers return to the pool even if stdin closes partway through a payload.

### Fixed

- **Stale snapshot refs**: numeric element refs now expire when the original
  element or its embedding iframe is removed or the frame navigates. Actions
  return the existing element-not-found error instead of using stale geometry.
- **Injected helper refresh**: synchronized the helper version so existing
  pages load the updated reference validation on their next helper call.
- **Same-origin iframe input** clips at nested viewports and applicable
  overflow ancestors, maps the frame's content box, and checks the hit at
  each frame boundary and the final element. `find` and `findAll` report
  observable element boxes outside the viewport.
- **Helper refresh** reinstalls and runs the operation when the in-page guard
  reports a missing or stale version. CDP errors propagate after one attempt.

### Paired benchmarks

Four alternating pairs against `5b877e7` used the same runners and fixtures.
Times are medians of the per-run means in milliseconds. The
[full results](research/antigravity-browser-comparison.md#paired-benchmarks)
include sample counts, nearest-rank p95s, and per-pair means.

| Workload | `5b877e7` | `0.9.2` | Change |
|---|---:|---:|---:|
| Large DOM snapshot | 28.8505 | 12.2293 | −57.6% |
| Viewport snapshot | 26.1048 | 7.6306 | −70.8% |
| Text locator, selective query | 69.8328 | 14.5333 | −79.2% |
| Text locator, broad query | 92.4503 | 13.7856 | −85.1% |
| `waitForMutation`, already satisfied | 3.5635 | 2.3470 | −34.1% |
| `waitForMutation`, observer then mutation | 10.7157 | 9.4880 | −11.5% |
| Cold helper and snapshot | 8.1170 | 6.6574 | −18.0% |
| Nested iframe click | 16.5660 | 16.5768 | +0.1% |
| Screenshot | 49.8876 | 49.8116 | −0.2% |
| B1 single-tool aggregate | 0.6260 | 1.0995 | +75.6% |
| B3 warm pooled bridge helpers | 0.3145 | 0.4235 | +34.7% |
| B5a single-WebSocket fast replies | 3.3530 | 3.9475 | +17.7% |

The snapshot fixture produced the same 37,646-character output while top-level
computed style reads fell from 34,834 to 2,439. The first bridge helper
operation used 1 CDP evaluation, down from 3.

## [0.9.1] - 2026-12-08

Stabilization and packaging release. For users upgrading from npm `0.7.0`, this
release includes all `0.9.0` browser-native changes (tab ownership, automatic
tab groups, origin permissions, 27 MCP tools, per-profile bridge hosts, and the
removal of the old multi-agent substrate) together with the fixes below.

### Added

- **Configurable MCP tab-hygiene instructions**: the MCP `initialize` response
  now includes practical shared-browser tab-hygiene guidelines by default. Set
  `RAW_MCP_INSTRUCTIONS=off` (or `0` / `false`) to omit `instructions`.
- **Unpacked tarball smoke test**: `npm test` now packs `raw-browser` into a
  temporary directory without `src/` and verifies `raw-bridge` (including
  `dist/page-helpers.js` loading), `raw-mcp`, and `dist/browser-cli.js`.

### Changed

- **Slimmer npm package**: excluded demo media (`assets/demo.gif`,
  `assets/demo.mp4`, `assets/social-card.*`) and dev/CI-only scripts from
  `package.json#files`, keeping runtime/installer scripts and
  `assets/architecture.svg`.

### Fixed

- **Published `raw-bridge` `ENOENT`**: `scripts/raw-bridge.mjs` now loads
  `dist/page-helpers.js` first and falls back to `src/page-helpers.js` only in
  unbuilt local checkouts.
- **Tab-group reuse in MCP**: `scripts/raw-bridge.mjs` `tabs` now preserves
  `windowId`, `groupId`, `discarded`, and `status`, restoring `ensureGrouped`
  group lookup and reuse.
- **Multi-profile `RAW_HOME` & `sessions.json` support**: `scripts/raw-bridge.mjs`
  and `mcp/raw-browser-mcp.mjs` now respect `RAW_HOME` and select live profile
  ports/tokens from `{browser}-sessions.json` via `RAW_BROWSER_ACCOUNT` or
  `browser-profiles/current.json`, falling back to `{browser}-bridge.json`.
- **Multi-session MCP ownership isolation**: MCP processes without
  `RAW_OWNER_LABEL` now generate unique process-scoped default labels,
  `raw_claim { label }` only renames tabs claimed by that MCP session, and
  non-default profile ports store ownership in
  `tab-owners-<browser>-<port>.json`.
- **First-run lock directory**: `scripts/tab-owners.mjs` creates missing parent
  directories before creating the `.lock` file, preventing `ENOENT` on a fresh
  `$RAW_HOME`.
- **Invalid `raw_use` error shape**: `raw_use` now returns `{ text, isError: true }`
  when given an unsupported browser name.
- **Installer `latest` fallback URLs**: fixed `scripts/install-edge-bridge.mjs`
  and `scripts/install-edge-bridge.ps1` so fallback asset and `SHA256SUMS.txt`
  downloads use `.../releases/latest/download/<asset>` without duplicating
  `/download/`.
- **Native host safety and cross-platform profile lookup**: `edge-bridge/host/Program.cs`
  now checks `ProcessName` (`raw-edge-bridge` / `raw-chrome-bridge`) before
  retiring a previous PID, maps Chrome and Edge user data directories on Linux,
  macOS, and Windows in `LookupChromeEmail`, and strips `?token=` from
  `/json/new` so bridge secrets never reach `chrome.tabs.create`.

## [0.9.0] - 2026-11-14

The browser-native release: per-agent tabs that never steal the human's focus,
per-origin approvals, and a browser tool surface that grew from 16 to 27 tools.

`raw-browser` is a browser automation project. The multi-agent substrate that had
grown inside it — a task blackboard, a mailbox, a tmux topology and a contract
verifier — was removed before this release; orchestration now belongs to the
agent runtime that calls this server.

### Added

- **One bridge host per signed-in profile**: each Chrome or Edge profile keeps
  its own native host (Chrome ports start at `9334`, Edge at `9333`, sixteen
  ports per browser), writes `~/.raw/{chrome,edge}-sessions.json`, and retires
  only the previous host of that same profile. `"account"` in
  `~/.raw/browser-profiles/current.json` (or `RAW_BROWSER_ACCOUNT`) selects
  which live profile `raw` drives.

- **Origin permissions**: `~/.raw/permissions.json` with `allow` / `ask` / `deny`
  per origin, plus `raw_approve` for session or persistent approval.
- **Automatic tab groups**: every claimed tab joins a Chrome tab group named by
  the model per task (`raw_claim { group }`), even a single tab, so agent tabs
  stay visibly separate from the human's. `raw_group` regroups, ungroups or
  closes a finished task's tabs.
- **Tab ownership** (`raw_claim`, `raw_release`, `raw_close`, `raw_clone`): each
  agent claims its own tabs, tagged with a model-chosen label that is painted on
  the tab banner. `raw_tabs` reports the owner per tab and never re-points the
  agent at the human's active tab; `raw_goto` opens a new tab when the agent has
  none. Agent tabs open in the background, so the human keeps focus. Another
  agent's tab is read-only: reads work and report the owner, while `raw_clone`
  copies its URL and scroll position into a tab the agent owns.
- **Browser tools**: `raw_press`, `raw_select`, `raw_scroll`, `raw_wait`,
  `raw_group` (one Chrome tab group per agent; the extension now requests the
  `tabGroups` permission, reload it once) and `raw_run` (a JavaScript snippet
  bound to the agent's tab), for 27 MCP tools in total.

### Changed

- The installer selects `browser-profiles/current.json` when one browser is
  installed, and the PowerShell installer falls back to the latest release.
- `raw-bridge --help` and argument errors no longer require a bridge config.
- Extension bridge draws agent pointer animations and synchronizes driving runtime identity
  via MAIN-world DOM reflection.
- The extension bridge replaces the border glow with a dense dot field lit by slow
  waves: the source is a circle whose radius is half a period and whose centre sits
  below the viewport, so wavefronts climb out of the bottom edge. Dots have a fixed
  size, exist only while a crest lights them, and the `raw controlling` badge (owner
  label) plus the agent pointer are unchanged.
- The agent pointer eases to each target (150–700 ms depending on distance)
  instead of a CSS hop, uses a custom 32 px arrow, and drifts inside a small disc
  while idle. Detach, tab close and navigation still remove it.
- Bridge navigation normalizes a bare host name (`raw_goto example.com`) instead of
  sending it to `Page.navigate` as an invalid URL.
- An unreachable bridge now names the browser, the port and the install command
  instead of surfacing `fetch failed`.
- The bridge installer falls back to the `latest` release assets when the current
  version has not been published yet.
- `check-versions` also covers `package-lock.json`.
- New installs use `~/.raw/browser-profile` and `~/.raw/downloads`; an existing
  `codex-*` directory keeps being used so logins survive the upgrade.

### Removed

- `raw.mesh` (SQLite task blackboard, mailbox and artifacts), `raw.term` (tmux
  pane topology and wake signals), `raw.verify` (acceptance-contract runner) and
  the folded MCP tools `raw_task` / `raw_term`. The `raw` CLI, the extension
  bridge and the MCP server are unaffected.

### Fixed

- Screenshots larger than 8 MB are returned as a path instead of an inline image.
- The CLI sets a non-zero exit status from an explicit failure flag rather than by
  matching an `Error:` prefix in the script output.

## [0.7.0] - 2026-10-23

### Added

- The extension bridge now installs on macOS and Linux. A cross-platform
  `scripts/install-edge-bridge.mjs` handles the native-messaging host,
  `~/.raw/edge-bridge.json` / `~/.raw/chrome-bridge.json`, and the browser
  manifests under `~/Library/Application Support` (macOS) or `~/.config`
  (Linux). On Windows it delegates to the existing PowerShell installer, so
  one command works everywhere.
- Release builds now publish self-contained hosts for `linux-x64`,
  `linux-arm64`, `osx-x64` and `osx-arm64` alongside `win-x64`, plus a single
  `SHA256SUMS.txt` covering every archive.
- CI runs the native-host smoke test on Ubuntu, macOS and Windows, plus a real
  installer pass on Ubuntu and macOS.

### Changed

- Browser discovery also finds Chrome Beta/Canary, Chromium and Edge
  Beta/Dev/Canary, plus Linux packages under `/opt` and snap Chromium, so
  macOS/Linux users are less likely to need `RAW_BROWSER_PATH`.
- README, README.zh-CN and `edge-bridge/README.md` document the cross-platform
  install, the per-OS native-messaging directories, and the WSL/snap caveats.

### Fixed

- The native host treats process enumeration as best-effort, so a restricted
  `Process.GetProcessesByName` call on macOS or Linux cannot prevent startup.

## [0.6.2] - 2026-10-23

### Added

- `raw-mcp` bin: a global install now exposes the stdio MCP server as
  `raw-mcp`, so MCP clients can start it without a path to
  `mcp/raw-browser-mcp.mjs`. The path-based configuration still works.
- README and README.zh-CN document both launch forms and the HOL Guard
  catalog entry for the MCP server.

## [0.6.1] - 2026-10-23

### Changed

- Rebuilt the demo, social card and architecture diagram around a browser and
  selection visual identity: paper, ink, browser chrome and a single signal
  orange. No gradients.
- `demo/dashboard.html` is now a browser workbench with a live `run.mjs` panel;
  the recorded demo highlights each script line as it executes.

### Fixed

- `scripts/smoke-browser.mjs` allows a cold browser 60 seconds to launch and no
  longer masks the real failure when a failed-launch profile cannot be removed.

## [0.6.0] - 2026-10-23

### Added

- `page.on(event, listener)` subscribes to a tab's CDP events from a script and
  returns an unsubscribe function.
- Zero-SDK bridge install: when the .NET 9 SDK is missing,
  `scripts/install-edge-bridge.ps1` downloads the matching prebuilt
  `raw-bridge-host-win-x64.zip` from GitHub Releases and verifies
  `SHA256SUMS.txt` when present. `-HostPath` and `-BuildFromSource` cover local
  hosts and forced builds, and `-CleanLegacyHosts` removes old timestamped
  installs after a browser restart.
- The bridge host now installs to the stable path
  `~/.raw/edge-bridge/current/` and upgrades replace its files in place. Edge
  and Chrome cache the resolved native-messaging path for the life of the
  browser process, so the previous `host-<timestamp>` layout could leave
  reconnects pointing at a deleted binary after an upgrade.
- `.github/workflows/release.yml` builds a self-contained single-file host,
  publishes checksums and uploads the npm tarball on tag pushes.
- `docs/API.md`: the full scripting reference (locators, input, waits,
  downloads, browser surfaces, spaces, escape hatches).
- Runnable demo: `demo/dashboard.html`, `demo/example.mjs`, `scripts/demo.mjs`,
  generated `assets/demo.gif` / `assets/demo.mp4`, and `assets/social-card.png`.

### Changed

- The package is published on npm as `raw-browser`; the README quick start now
  leads with `npm install -g raw-browser` and documents the bridge installer in
  a global install (`$(npm root -g)\raw-browser\scripts\...`).
- README and README.zh-CN lead with a quick start and a demo, document the
  prebuilt-host install path, and link the API reference.
- npm metadata now includes MCP/browser keywords, funding, `publishConfig`, and
  ships `docs/`, `demo/` and `assets/`.

### Fixed

- README.zh-CN duplicated two known-limitation entries.
- CONTRIBUTING still referred to provider model lists from the removed chat CLI.
- The source-build install path now publishes a self-contained single-file host
  instead of a framework-dependent build, so the bridge keeps working without
  the .NET runtime installed.

## [0.5.1] - 2026-10-22

### Added

- The extension toolbar popup reports bridge status and offers a Disconnect /
  Reconnect switch, backed by `chrome.storage` so the pause survives a service
  worker restart.

### Fixed

- `page.waitForDownload(action, opts)` arms the browser-level listener before
  the action runs, eliminating the race where a fast download completed before
  `Browser.downloadWillBegin` was wired up. Progress events now also synthesize
  a record when the begin event was missed.

## [0.5.0] - 2026-10-22

### Added

- **Chrome support for the extension bridge.** The installer now publishes
  `raw-edge-bridge.exe` and `raw-chrome-bridge.exe`, registers both native
  messaging hosts (`HKCU\Software\Microsoft\Edge\...` and
  `HKCU\Software\Google\Chrome\...`), and writes independent
  `edge-bridge.json` / `chrome-bridge.json` tokens. Edge listens on 9333,
  Chrome on 9334.
- `mode: "chrome-extension"` in `~/.raw/browser-profiles/current.json`, plus
  `RAW_BROWSER_BRIDGE_BROWSER=chrome` for scripts.
- `mcp/raw-browser-mcp.mjs`: a persistent MCP server with current-tab tracking,
  `raw_use` browser switching, image results for screenshots, cancellation and
  output caps.
- The extension toolbar popup reports bridge status and offers a Disconnect /
  Reconnect switch, backed by `chrome.storage` so the pause survives a service
  worker restart.
- `page.axSnapshot()` exposes the accessibility tree alongside the existing
  interactive-element snapshot.
- Shadow-DOM traversal in locators, snapshots and click/fill.
- `page.waitForNavigation(action)`, element/clip screenshots, binary
  `page.fetch()`, direct-mode `page.frames()`, and `selectOption` by
  value/label/index.
- `raw-bridge.mjs` gained `html`, `visit`, single-socket commands, load-event
  waiting and page-helper locators/rich-text writes.
- `page.waitForMutation()` and `dragAndDrop()` with interpolated pointer paths.

### Fixed

- `click()` now sends the CDP `buttons` bitmask, so canvas and drag-aware
  widgets see a real pressed button.
- `setValue()` honors `notifyChange: false` and `append` in Monaco, CodeMirror
  5/6, contenteditable and native inputs; file inputs report that
  `setInputFiles()` is required.
- `goto()` preserves `file:`, `data:`, `about:`, `edge:` and `chrome:` URLs
  instead of prefixing them with `https://`, and waits on same-document
  navigation instead of stalling for 30 seconds.
- `waitForFunction()` awaits async predicates; `waitForURL()` tolerates an
  invalid regex; `press()` understands `cmd`/`command`, punctuation and
  lowercase key names.
- `downloads()` returns the id `cancelDownload()` expects, and direct mode
  cancels through `Browser.cancelDownload`.
- The MCP client no longer targets the active tab implicitly: it remembers the
  current tab, and `goto`/`new`/`visit` wait for load and surface navigation
  errors.
- The extension sends one event frame instead of two, and the host fans it out
  to page and browser sockets with a bounded per-socket queue, so a slow client
  cannot stall the native read loop.
- The extension reconnects with exponential backoff instead of once per second;
  `bridgeWarning` messages reach the host log and browser sockets.
- The bridge host activates lazy `Network.enable`, accepts `RAW_HOME`, writes
  optional logs, validates the `Host` header, compares tokens in constant time,
  honors per-command timeouts and reports the extension's protocol/user agent.
- `Target.closeTarget` requires an explicit target; `Browser.close` is disabled
  in extension mode and replaced by `Raw.closeBrowser { confirm: true }`;
  disabling the bridge extension itself is refused.
- Bridge configs are read without BOM sensitivity; the installer writes
  BOM-free JSON, verifies the extension id from the manifest key, and keeps the
  newest three host builds.
- The CLI uses direct-mode port 9222 instead of always claiming 9333, fails fast
  for `--space` in bridge mode, and warns when `--headless` is ignored.
- `browser.ts` isolates throwing event listeners, awaits async
  `waitForFunction` predicates, preserves `unserializableValue`, and serializes
  concurrent scripts in the worker.

### Changed

- Renamed the project from `raw-agent` to `raw-browser` to match its scope:
  one runtime, two browsers. Package, repository, docs and README links now use
  the new name.
- The npm package now includes `scripts/`, `mcp/` and the extension source so
  the bridge and MCP server can be installed from the package.

## [0.4.0] - 2026-09-12

### Added

- OpenAI Responses and Anthropic Messages adapters with native reasoning-state replay.
- Image input from file paths and the clipboard across all three provider protocols.
- Standing goals, context inspection, manual compaction, permission modes, and durable notes.
- Chrome/Edge automation with same-origin iframe locators, isolated spaces, downloads, and screenshots.
- A worker-isolated browser script runtime whose timeout can terminate CPU-bound scripts.

### Fixed

- Concurrent builds now publish a complete `dist` directory instead of racing over partial files.
- File writes and edits replace their targets atomically, and large overwritten files are not loaded solely for diffs.
- Web fetches now enforce output and response-size limits and honor `maxChars`.
- Context pruning keeps tool exchanges intact and retries image-rejecting models without stale payloads.
- Oversized current tool turns are shortened without breaking their protocol structure.
- Workspace file boundaries reject symlink escapes.
- Config and session writes are atomic, and corrupt config/session files are reported.
- CLI and setup arguments fail clearly instead of silently accepting invalid values.
- Interactive API keys no longer echo; malformed tool arguments and empty/HTML API responses fail clearly.
- Tool arguments are checked against their schemas before permission prompts or execution.
- Provider overrides no longer inherit credentials or endpoints from a different provider.
- Chat Completions image follow-ups retain standard string tool messages for broad API compatibility.
- Session resume is workspace-scoped and restores its provider, model, and reasoning effort.
- Session loading, model responses, file reads, and grep fallbacks enforce memory limits.
- One-shot failures and exhausted tool loops now return a non-zero exit status.
- Truncated Chat Completions, Anthropic, and Responses API results are reported as incomplete instead of being saved as successful answers.
- Legacy Unicode note filenames migrate without overwriting a colliding note.
- TUI dynamic imports resolve correctly in the published directory layout.

### Security

- Browser attachment refuses an unknown process on the default debug port.
- Browser ownership markers are bound to the current debugger instance rather than only its port.
- Clipboard images have a configurable size limit and temporary files are removed after reading.
- Proxy URLs reject unsupported protocols and mask embedded credentials in terminal output.
- Timed-out shell commands terminate their process tree.

### Engineering

- Strict TypeScript checking, a locked development toolchain, and full CLI protocol, setup, and permission smoke tests now gate publication.
- Browser smoke testing uses a disposable profile and covers forms, iframes, downloads, screenshots, isolated spaces, cleanup, and CPU timeouts.

[Unreleased]: https://github.com/liutingqiu/raw-browser/compare/v0.9.2...HEAD
[0.9.2]: https://github.com/liutingqiu/raw-browser/releases/tag/v0.9.2
[0.9.1]: https://github.com/liutingqiu/raw-browser/releases/tag/v0.9.1
[0.9.0]: https://github.com/liutingqiu/raw-browser/releases/tag/v0.9.0
[0.7.0]: https://github.com/liutingqiu/raw-browser/releases/tag/v0.7.0
[0.6.2]: https://github.com/liutingqiu/raw-browser/releases/tag/v0.6.2
[0.6.1]: https://github.com/liutingqiu/raw-browser/releases/tag/v0.6.1
[0.6.0]: https://github.com/liutingqiu/raw-browser/releases/tag/v0.6.0
[0.5.1]: https://github.com/liutingqiu/raw-browser/releases/tag/v0.5.1
[0.5.0]: https://github.com/liutingqiu/raw-browser/releases/tag/v0.5.0
[0.4.0]: https://github.com/liutingqiu/raw-browser/releases/tag/v0.4.0
