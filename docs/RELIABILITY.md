# Reliable browser sessions

These changes are local development work. A checkout, loaded MCP, native host
and extension can have different versions. Update host and extension as a pair
before relying on `client-lifecycle-v1` isolation. Deployment is separate from
source development.

## Start and recover

1. `raw --help` works even with broken configuration.
2. `raw doctor --json` and `raw profiles list --json` do not launch a browser or
   expose tokens/account emails. Health distinguishes host liveness, native
   connection, hello, profile, protocol and capability readiness. A value of
   `debuggerReady: null` means that a tab has not been probed.
3. Preview selection with `raw profiles select --browser chrome --profile-id ID
   --dry-run --json`, then omit `--dry-run` to apply. Selection checks live
   identity, health and epoch, backs up the previous valid selection and replaces
   it atomically. Repair a broken existing selection first. Environment overrides
   can still take precedence; the plan identifies them.
4. `raw setup --browser chrome --dry-run --json` describes installation and
   missing configuration. It does not install or replace an existing policy.
5. After restart, take a new snapshot and explicitly claim/reconcile resources.
   Never retry a submission merely because its reply was lost.

The extension generates a stable local UUID and supports a local alias. Startup
does not contact Google to identify an account. Explicit email aliases from an
older extension remain compatible. Native Local State email lookup is disabled
by default; `RAW_BRIDGE_LEGACY_EMAIL_LOOKUP=1` is a migration-only opt-in. Prefer
selecting a profile ID before upgrading an email-based setup. A display alias
does not grant authority.

## Identity and lifecycle

Each logical agent uses one MCP connection. Different agents each need their
own connection; different browser profiles each need their own native host. The
MCP process has a random immutable session ID separate from its label. Agents
with identical labels do not gain access to each other's claims.

A tool call fixes browser, port, token, profile and host epoch at admission.
Every step rechecks identity; edits to current.json do not redirect a running
call. The library pins its worker session until closed. Ownership, current tab
and group caches are partitioned by profile and host lifetime. An old port/tab
ID cannot inherit a previous claim after restart. Legacy label records are not
adopted automatically. Force takeover is explicit. A configured registry file
path is also namespaced when verified identity exists. External RAW_CLI adapters
remain responsible for their transport and identity checks; the bundled
subprocess path receives the same fixed target as the in-process path.

New host/extension pairs track subscriptions and attach leases per connection.
Disconnecting one client releases its resources without detaching another. A
slow socket receives `Raw.eventGap` and closes; reconnect, resubscribe and take a
fresh snapshot. Missing capabilities fail explicitly instead of broadcasting
unscoped events.

## Errors and safe next steps

| Code/result | Meaning | Next step |
| --- | --- | --- |
| PROFILE_NOT_FOUND | Requested profile is absent | Reconnect it or explicitly select another |
| PROFILE_AMBIGUOUS | Multiple profiles match | Select one stable profile ID |
| PROFILE_MISMATCH | Live identity contradicts selection | Stop and inspect configuration |
| PROFILE_NOT_READY | Required hello is incomplete | Check extension/native status |
| BRIDGE_RESTARTED | Fixed epoch changed or disappeared | Reconnect, snapshot and reconcile |
| PROTOCOL_UNSUPPORTED / CAPABILITY_UNSUPPORTED | Contract is unavailable | Install a matching host/extension pair |
| Raw.eventGap | Event history is incomplete | Reconnect and refresh state |
| RAW_PERMISSIONS_* | Configured policy is invalid/unreadable | Repair or restore it; approval cannot replace it |
| SIDE_EFFECT_UNKNOWN | Actions may already have taken effect | Inspect before retrying |
| PROCESS_CLEANUP_UNKNOWN | A CLI process tree has not been confirmed stopped | Keep the target isolated; inspect and stop surviving processes before explicitly clearing its local quarantine |
| closed / failed / unknown | Confirmed / rejected / uncertain closure | Retain ownership until closure is confirmed |

Queued cancellation skips execution. In-flight cancellation aborts waiting and
prevents future page RPC, but cannot undo an action accepted by a website.
`raw_run` uses a terminable worker: CPU loops cannot block MCP ping/cancellation,
and delayed timers cannot dispatch after return. Worker stdout cannot corrupt
JSON-RPC. This is trusted code with a deadline boundary, not an OS sandbox.
Already issued page calls are drained before success, under the original
deadline. Caught page errors can be handled by the script; unhandled failures
are not reported as success. External CLI timeout/cancellation waits for process
closure after TERM/KILL escalation on POSIX. Windows uses a suspended target in
a non-breakaway Job before starting target code; closing the supervisor also
terminates ordinary descendants. A separate cleanup deadline returns an explicit
unknown result and isolates the affected target if closure cannot be confirmed.
Trusted code can access the OS; neither execution mode is an OS sandbox.

Cleanup uncertainty is recorded privately in
`$RAW_HOME/mcp-process-quarantine.jsonl` and survives MCP restart. Built-in
transport isolation uses the stable browser/profile identity; external RAW_CLI
adapters are isolated as one namespace because they control their own routing.
The record contains hashes, not profile labels or commands. A damaged, unsafe,
oversized or unreadable record blocks browser work; local status still explains
the isolation. Never use restart as evidence of cleanup. After inspecting and
stopping the remaining adapter processes, run
`node /path/to/raw-browser/mcp/quarantine.mjs --list` to inspect the record, then
`node /path/to/raw-browser/mcp/quarantine.mjs --clear --acknowledge-processes-stopped`
to explicitly clear it. Restart affected MCP connections after that manual
recovery. Clearing is not a process killer or a proof that processes stopped.

## Local metadata trace

Set `RAW_TRACE_FILE=/private/directory/raw-trace.jsonl` on one MCP process to
opt in. Use one file per logical agent. The destination must be a private regular
file (created with mode 0600 on Unix); existing symlinks and shared files are
rejected. Unix also uses O_NOFOLLOW. On Windows the private directory and
same-user path replacement remain part of the trust boundary.
Tracing failures disable tracing and leave browser results unchanged. There is
no default trace, upload or network destination.

Each tool call has a trace ID linking queue admission, fixed target, execution,
bridge dispatch, native-host forwarding, extension execution, cancellation and
final result code. Session, profile
and epoch identifiers are hashed. Tool arguments, URLs, page contents, returned
values, labels, tokens and raw error messages are excluded. The trace ID is
validated at each response boundary and stays attached to each request when a
connection is shared. Discovery endpoints report only observed host work; they
do not invent extension execution. DOM work is included in extension execution,
not separately instrumented. Durations are nested and must not be added together.
Set RAW_TRACE_DURATIONS=0 to omit layer durationMs while retaining MCP elapsedMs.

The writer uses asynchronous filesystem operations and at most 512 pending
records. Overload disables new tracing and emits a fixed stderr warning; a flush
waits at most 250 ms at MCP exit and reports incomplete diagnostics. Slow logging
does not delay cancellation callbacks or business results. Keep the file local,
rotate it explicitly and stop tracing when the diagnostic task ends. A trace
outcome is not a website receipt.

## Policy and privileged capabilities

Origin rules are an agent-facing navigation policy. Missing policy retains the
legacy allow default; a malformed configured policy fails closed. `raw_approve`
is an action by the caller, not an independently verified human approval screen.
Keep user consent and business decisions in the caller's policy layer.

| Surface | Authority | Caller guidance |
| --- | --- | --- |
| text, snapshot, screenshot | Potentially sensitive page contents | Read only what the task requires |
| fill, click, press, goto | Website state and submissions | Bind consent to profile and actual action |
| cookies | Session secrets | Treat output as credentials |
| raw_eval | JavaScript in the selected page | Do not execute untrusted page instructions |
| raw_run | Trusted Node worker with OS access | Restrict callers; the worker is not a sandbox |
| raw_call | Full Raw/CDP authority, bypasses MCP ownership | Separately enable/review in caller policy |
| history, bookmarks, management, proxy, browsingData | Profile-wide data/settings | Treat as browser administration |

The manifest retains its broad permissions. Candidates for a separate optional
permission migration include history, bookmarks, cookies, downloads, management,
proxy, notifications, sessions and browsingData. Before changing the manifest,
validate per-browser request UX, denied/unsupported results and upgrade behavior.
Validate native messaging, debugger, storage, tabs/groups and scripting with the
core control path. This branch does not claim least privilege or silently remove
working capabilities.

## Three task recipes

**Research:** choose a profile, claim a task tab/group, collect sources in scratch
tabs, return references and close scratch tabs. Keep only the page the user still
needs. Release pre-existing human tabs instead of closing them. Report failed or
unknown cleanup separately.

**Form with receipt:** confirm the profile/target, fill a claimed tab, present
material values for user approval in the caller, submit once, then verify a
visible receipt or server state. A successful click is not a completed business
transaction. Inspect after timeout before retrying.

**Parallel agents and handoff:** one MCP connection per agent, stable profile IDs,
separate claims and session identities even when labels match. On human takeover,
pause/disconnect the extension and regard sent actions as potentially complete.
Resume with a new snapshot. Shutdown releases leases; renaming does not transfer
claims and agent cleanup must not close human tabs.

## Recovery during a shared page workflow

Use the bundled in-process MCP for portable operations. Check [API coverage](API.md)
before switching to subprocess mode or a custom adapter. Never fall back to a
different tab, frame, profile or transport to make a rejected action succeed.

| Signal | Safe recovery |
| --- | --- |
| SNAPSHOT_STALE or LOCATOR_AMBIGUOUS | Re-observe the intended document and narrow the root or selector. A different reader can advance the snapshot version. |
| FRAME_ACTION_UNSUPPORTED | Injected trusted frame clicks have no fallback; ask the user to interact and inspect the result. |
| CONTROL_PAUSED | Leave the paused scope alone. Use the owner's private token to observe after manual work, then explicitly resume with a fresh observation. |
| CONTROL_STATE_UNKNOWN | A transition may have committed; query controlState before deciding whether to retry. Never log the token. |
| Unattributed, ambiguous or unconfirmed download | Inspect task-specific file and event evidence. Never adopt the newest file by timestamp or automatically trigger another export. |
| perform reports unknown | Inspect the relevant resource. An accepted action or even a matching pre-existing condition is not proof of a new receipt. |

A scoped pause stops subsequent controlled operations, not an already issued
input. An observation expires after 60 seconds, is deliberately incomplete and
can be invalidated by navigation or changes. Resume never replays actions.
Check that no other pause remains; refresh references before acting again.

## Managed draft recovery

[Managed draft v1](API.md#managed-draft-v1) is an opt-in adapter for one
cooperating site workflow. Negotiate `client-lifecycle-v1` and
`managed-draft-v1` on a ready, identified host and extension. One logical
agent uses one MCP. Each step uses its existing pinned page channel. Direct
scripts need the paired extension path. Plain CDP and older combinations
cannot supply these guarantees. The bundled MCP checks tab ownership and
origin policy on access. It still permits cleanup of its own handle after an
origin policy change. The direct runtime and pooled page channel retain a
bounded in-memory history of operation IDs, generation, initial match and
prior event facts per handle. A later result must extend that same history.
A new channel cannot adopt an old context. Arbitrary scripts, ordinary inputs and `raw_call` do
not participate in this business lock.

### Site requirements and evidence

The site must make one draft field locally editable without autosaving,
assign a fresh operation UUID, bind the intended action to the declared
controls, enforce the expected actor, resource and prior revision, deduplicate
that operation and provide an authoritative read-only receipt. A site that
cannot provide these guarantees is outside v1. The caller must know the
meaning of the controls and the route independently of page instructions.

The declared `receiptPath` is a root-relative path of at most 300 characters
with one or more nonempty ASCII alphanumeric, underscore or hyphen segments,
each ending in `/`. The site displays an anchor to its own origin plus this
path plus the displayed UUID. Each GET uses that declared origin and path,
same-origin credentials, no referrer, no-store and no redirects. Reject
responses with a positive Age, a different content type from `application/json`,
invalid UTF-8 or a body larger than 8192 bytes. The adapter checks the current
visible identity and route synchronously before fetching. During recovery
it can read the original UUID on a new matching page with a fresh site ID.

1. A structured HTTP 404 with exactly `{"status":"missing"}` is required both
   before local preparation and before committing. An existing or unavailable
   receipt prevents that step. A missing receipt after input leaves the result
   unknown. Initial verification can issue up to three reads within 750 ms
   only when the operation is explicitly absent. An explicit verification is
   one read. A single fetch is bounded by the remaining budget and 1500 ms.
2. A successful HTTP 200 receipt must contain the exact strings `tenant`,
   `subject`, `role`, `kind`, `record`, `item`, `operationId` (the site UUID),
   `value` and `previousRevision`. For a confirmed application the site must
   report `status: 'applied'`, `applied: true` and a decimal string `revision`
   exactly one greater than `previousRevision`. Explicit rejection requires
   `status: 'rejected'`, `applied: false` and an unchanged revision. A changed
   version with a refusal alone leaves attribution open.
3. E0 covers the input boundary or lack of stronger evidence. E1 covers the
   observed field, including a value that was already present. E2 can reflect
   a new revision and the target value even when a different actor won. Only
   the E3 receipt above confirms this specific save or rejection. A green
   label, a poll returning 200 and a matching value do not identify the writer.
   A draft receipt never establishes a separate downstream business action.

### Interruption and recovery

The extension serializes participating writes by canonical origin, tenant,
resource kind and stable record within one extension instance. Roles, tabs,
clients and revisions do not split a lock. This requires stable site keys.
Other profiles, hosts, devices and people remain concurrent. Server-side
revision checks are essential after the last page observation. V1 does not
prove page honesty, prevent all layout races or distinguish simultaneous
identical input sequences. `isTrusted` alone cannot identify a person.

Resolve uncertainty from the site before considering any new operation.

| Signal | Next step |
|---|---|
| `CAPABILITY_UNSUPPORTED`, `PAGE_METHOD_UNSUPPORTED`, invalid request or version | Keep existing supported reads. Never translate the request into an ordinary click or a weaker transport. |
| `FIELD_CHANGED`, `CONTROL_CHANGED`, missing or ambiguous markers, `FOREGROUND_REQUIRED` | Preserve the current document and unsaved values. Reassess identity and permission. Do not switch focus or activation automatically. |
| `RESOURCE_BUSY`, `CONTROL_PAUSED`, `HUMAN_INTERVENTION`, expiration | Stop. Use the existing owner-controlled pause and observation flow when applicable. Resuming a pause cannot revive a draft grant. A later operation needs fresh scope and authority. |
| `unknown`, `SIDE_EFFECT_UNKNOWN`, invalid response, disconnect or timeout | The local edit or save may have happened. Inspect before doing anything else. Use `verify` on a live dispatched handle or `reconcile` for its pending intent. Never replay the write. |
| `OUTCOME_UNRESOLVED` or `USE_ORIGINAL_CONTEXT` | The resource remains protected. Use the original handle if available. Release it or wait for expiry before reconciling a known outstanding save. |
| `SCOPE_CHANGED`, `DRAFT_CONTEXT_INVALID`, `DRAFT_STEP_INVALID` | A new page or client cannot adopt a handle. Do not prepare after dispatch. A changed receipt scope requires fresh observation and a matching read-only reconciliation. |
| `RECONCILE_MISMATCH` or `RECONCILE_AMBIGUOUS` | Check the original declaration and Raw operation ID. Without an unambiguous match, keep the old outcome open. |
| `CONFLICTING_PROOF` | Contradictory strong evidence needs manual review. Keep all relevant operations distinct. No further managed write on the disputed resource. |
| `CLEANUP_UNCONFIRMED` or `BROWSER_EFFECT_PENDING` | Listener cleanup has a 500 ms acknowledgement deadline. Recheck release if the handle survives. An issued browser call can outlive the response. Never assume it was undone. |
| `DRAFT_STORAGE_UNCONFIRMED` or capacity errors | Stop new writes. Check the site and extension state. Never delete a journal or restart to force a retry. |

Cancellation and intervention block later business input. The original
local edit may still finish. After pointer-down a paired release may produce
a click. A human can own the page with a newer unsaved value even when the
previous save is confirmed. One issued activation can result in more than
one HTTP request after a connection reset. The server must handle duplicates.

Before the final check, the extension writes and reads back a pending entry
in `chrome.storage.session`. It holds resource and intent digests, the site
UUID, the original Raw operation ID and pending or disputed status. Treat
these as private task metadata. No page contents, raw field values, URLs or
write grants are stored there. The intent includes the original field,
labels, action, prior and requested values, identity, anchors, activation and
receipt route. Reuse the original declaration for queries. Unresolved entries
survive release, client loss and worker replacement in that browser session.
Only a correctly correlated receipt retires the matching pending operation.
A proven pre-dispatch stop can also discard its own unsent reservation.
Browser shutdown, extension reload, replacement or removal can lose this
storage. Inspect the site independently whenever continuity is uncertain.

Per-worker limits are 128 contexts and up to 512 recently attempted site
operations in a 60-second replay window. A document admits 32 live watches.
The session journal has 128 slots including space reserved for still-reviewable
confirmations. A handle can carry up to 48 events. Explicit checks stop when
40 events have accumulated. Consumers sort within one generation and
operation, ignore duplicate facts, treat gaps and disputes as unresolved
and expire live displays. A later timeout cannot overturn a valid confirmation.
An explicit refusal before activation can establish that the save input was
never sent, even if a takeover has already occurred. After any receipt check
or input acceptance, a contradictory refusal makes the passive view report a
gap and an unknown outcome. An accepted input stays accepted. A reply with an
invalid event transition or inconsistent dispatch fails with
`DRAFT_INVALID_RESULT` and leaves the previous channel history intact.
Releasing a handle confirms only the stated cleanup scope. To withdraw the
feature, stop new writes, resolve outstanding operations as far as possible,
release listeners and withdraw the capability. Preserve pauses, human tabs
and the original site records.

## Validation boundaries

Unit/mock tests establish deterministic target, cancellation, lease and failure
contracts. Package smoke runs packed npm contents. Native smoke runs a standalone
executable extracted from the final archive, not an apphost missing runtime files.
See [release validation](RELEASE_VERIFICATION.md).

`scripts/smoke-extension.mjs` exercises real Chrome/MV3/native-host/MCP against
two temporary profiles and four agents. A loopback-only dual-store fixture
independently counts inputs, HTTP attempts, applied changes and formal posts.
It also executes the draft examples in the selected package's API document.
The Linux harness needs Xvfb, xdotool, Chrome with unsafe extension debugging explicitly enabled in that test process,
and a standalone host passed as RAW_TEST_HOST. It creates and removes private
native registrations and never uses a signed-in profile. Windows/macOS and other
browser versions need their own execution evidence.

Run `node test-support/extension-package-gate.mjs --package <npm.tgz> --host-archive <host.tar.gz>`
on Linux x64 to test the archive bytes through the host, direct Chrome, page
contracts and MV3. Use `--compat-only` with the extension smoke and a chosen
previous host or `RAW_TEST_PREVIOUS_EXTENSION` directory to exercise mixed
versions. All registrations, accounts in the fixture and browser profiles in
these tests are disposable. An installed daily session is outside this gate.
