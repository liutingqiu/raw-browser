# Security policy

## Supported versions

Security fixes are applied to the latest release.

## Reporting a vulnerability

Use GitHub's private vulnerability reporting for this repository:
<https://github.com/liutingqiu/raw-browser/security/advisories/new>.

Include the affected version, operating system, reproduction steps, impact, and any suggested fix.
Do not include secrets or account data. Please avoid filing a public issue until a fix is available.

## Trust model

`raw` intentionally executes model-generated browser scripts with the current user's operating-system
permissions. The worker used for timeouts isolates CPU-bound scripts; it is not a security sandbox.
The extension bridge runs with the browser's full extension authority (`<all_urls>`, `debugger`,
cookies, proxy, downloads, history, management), and plain CDP mode controls a dedicated browser
profile. The calling agent's prompt and permission mode are the authority for which actions run.

The bridge is defended at the transport boundary: listeners bind only to `127.0.0.1`, every HTTP and
WebSocket request requires a per-browser random token, native messaging is restricted to the pinned
extension id, and a host only attaches to a debug port it owns. Release host binaries are published
with `SHA256SUMS.txt`; `scripts/install-edge-bridge.mjs` and `scripts/install-edge-bridge.ps1`
verify the checksum when they download one.
Cookies, tokens and page contents are secrets; do not log or forward them to external services.

Configuration, downloads, bridge tokens and the dedicated browser profile are stored locally under
`~/.raw/`. Remote page content is untrusted input to the model and can influence subsequent tool
calls; use the calling agent's permission mode when reviewing content that should not trigger state
changes automatically.

### Profile identification and escape hatches

- **Local profile labeling**: the extension generates a UUID in local profile storage and
  accepts a local display alias. Startup does not query Google account endpoints. New selection
  should use the stable profile ID. Explicit email aliases supplied by an older extension remain
  compatible; the host only scans the local browser account cache when the operator explicitly
  enables RAW_BRIDGE_LEGACY_EMAIL_LOOKUP=1 for migration. Health/doctor output excludes email and
  tokens. The authenticated legacy version endpoint may still expose a supplied account alias.
- **`raw_call` escape hatch**: the MCP `raw_call` tool (and `raw-bridge call`) forwards arbitrary
  `Raw.*` or browser-level CDP methods directly to the bridge and is **not** subject to MCP
  tab-ownership checks. Treat `raw_call` as full browser authority and restrict or review it in the
  calling agent's policy layer (for example, HOL Guard blocks `raw_eval` and `raw_call` by default).


### Reliability and policy boundaries

A configured but corrupt/unreadable permissions file fails closed. Session approval cannot
repair that policy or override a later deny. The missing-file default remains allow for legacy
first use. Origin checks are not an independent human approval boundary and do not sandbox
arbitrary JavaScript or the raw_call escape hatch.

Profile selection is strict and bridge lifetimes are fixed per task. A timeout or cancellation
cannot undo a website action; SIDE_EFFECT_UNKNOWN requires verification before retry. See
[session recovery and privileged capabilities](docs/RELIABILITY.md) and
[release verification](docs/RELEASE_VERIFICATION.md).
