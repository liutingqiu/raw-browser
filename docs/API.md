# Scripting API

A `raw` CLI script runs in a worker thread with four names in scope:

| Name | What it is |
|---|---|
| `page` | a `PageHandle` for the current tab |
| `space` | `space(name)` → an isolated browser context (direct CDP mode only) |
| `sleep` | `sleep(ms)` → a promise |
| `console` | `log` / `info` / `warn` / `error`, collected into the tool result |

The script may use top-level `await`. Its return value is printed after any
`console.log` output. The worker is terminated when the script exceeds
`--timeout-ms`, including CPU-bound loops.

```js
await page.goto('https://example.com');
console.log(await page.title());
return { title: await page.title() };
```

This reference describes the source in this checkout. It does not establish
that an installed extension, native host, MCP process or release has been
upgraded. The extension workflow operates on the selected real browser
profile and reuses its existing login state. The worker bounds execution
time; it is not a security sandbox.

The MCP `raw_run` tool provides a smaller, tab-bound proxy rather than the
entire `PageHandle` below. See [MCP portable page API](#mcp-portable-page-api)
for its exact surface and transport limitations. In particular, `space` is
not a `raw_run` global.

## Locators

Every method that takes a selector accepts the same locator syntax:

| Locator | Example | Notes |
|---|---|---|
| Snapshot index | `12` or `'#12'` | refers to the numbered element from `page.snapshot()` |
| CSS | `'button.primary'`, `'css=#export'` | crosses open shadow roots and same-origin iframes |
| XPath | `'xpath=//button[text()="Save"]'` | evaluated in the top document and same-origin frames |
| Text | `'text=Export CSV'`, `':has-text("Export")'` | case-insensitive substring; shortest matches are ordered first and strict writes reject ambiguity |
| ARIA role | `'role=button'`, `'role=button[name="Export"]'` | `button`, `link`, `textbox`, `checkbox`, `combobox`, or any `[role=…]` |
| Structured locator | `{ selector: 'role=button', root: '#export', exact: true, nth: 0, strict: true }` | optional scope, exact text/name matching, zero-based match index and ambiguity checking |
| Versioned snapshot ref | `{ ref: 12, snapshotId: 'document:sequence' }` | use the `ref` object returned by `snapshotData()` |

Locator resolution never mutates the page: snapshot indices live in a
JavaScript `Map`, not in `data-*` attributes, so a snapshot cannot trigger the
page's own `MutationObserver`s.

Mutating element operations such as click, fill, select and file attachment
default to strict resolution: several matches fail with
`LOCATOR_AMBIGUOUS` instead of silently changing the first element. Narrow
the locator with `root`, `exact` or an explicit `nth`. Reads may return the
first match unless `strict: true` is requested. Invalid locator objects fail
with `LOCATOR_INVALID`.

Snapshot refs keep node identity within their document: moving an element
does not change its ref, and a detached element is not replaced by a new
node at the same ref. A mismatched `snapshotId` fails with
`SNAPSHOT_STALE`. Bare numbers carry no snapshot version; prefer
`snapshotData().elements[i].ref` when a document or a snapshot may change.
Ref `0` is a valid element target, including in `text(0)` and `html(0)`.

## Page and tabs

| Method | Description |
|---|---|
| `page.newTab(url?, { active? })` | open a tab and return its own `PageHandle` |
| `page.attachTab(selector)` | attach to an existing tab by exact target id or exact URL |
| `page.switchTab(selector)` | activate and attach to an existing tab |
| `page.activateTab(selector?)` | bring this tab (or another) to the front |
| `page.closeTab(selector?)` | close the real browser tab |
| `page.restoreClosedTab()` | restore the most recently closed tab (bridge mode) |
| `page.followPopup({ timeoutMs? })` | attach to a tab created after this handle |
| `page.waitForPopup(action, { timeoutMs? })` | run an action, attach only to a tab it creates |
| `page.tabs()` | list `{ id, title, url, active, windowId, attached }` |
| `page.targetId()` | stable CDP target id |
| `page.close()` | close the handle, leave the tab open |

## Navigation

| Method | Description |
|---|---|
| `page.goto(url, timeoutMs?)` | navigate and wait for load or same-document navigation |
| `page.reload(timeoutMs?)` | reload and wait |
| `page.back(timeoutMs?)` | history back and wait |
| `page.url()` / `page.title()` | current URL / title |
| `page.waitForNavigation(action, { timeoutMs? })` | arm the load listener, then run the action |
| `page.waitForLoadState('load' \| 'domcontentloaded' \| 'networkidle', { timeout?, idleMs? })` | wait for a document state |

`goto` preserves `file:`, `data:`, `about:`, `edge:` and `chrome:` URLs and adds
`https://` only to bare host names.

## Reading

| Method | Description |
|---|---|
| `page.snapshot({ scope?, root?, max? })` | numbered interactive elements plus visible text |
| `page.snapshotData({ scope?, root?, max? })` | structured snapshot and versioned refs; see below |
| `page.text(selector?)` | `innerText` of an element or the body |
| `page.html(selector?)` | `outerHTML` of an element or the document |
| `page.eval(js)` | evaluate a JavaScript expression in the page |
| `page.find(selector)` | describe one element (`tag`, `text`, `value`, `href`, `box`) |
| `page.findAll(selector)` | describe every match (max 50) |
| `page.count(selector)` | number of matches |
| `page.axSnapshot({ max?, interestingOnly? })` | accessibility tree from CDP |
| `page.frames({ tabId? })` | every frame in a tab, including cross-origin frames (bridge mode) |
| `page.readTable(selector, options?)` | bounded rows from the currently rendered DOM |
| `page.scrollInfo(selector?)` | current scroll position, dimensions and edge flags |

`snapshotData()` returns:

```js
{
  snapshotId, documentId, title, url, truncated, snapshot,
  elements: [
    { index, tag, type, label, ref: { ref: index, selector: index, snapshotId } }
  ]
}
```

`snapshot` is the same formatted text returned by `snapshot()`. The default
interactive-element limit is 400, bounded to 1–2000. `truncated` records
the interactive-element limit; the visible body-text excerpt is separately
limited to 6000 characters. This is an observation of the DOM, not a complete
page or application-state export.

`readTable(selector, { maxRows?, maxColumns?, maxCellChars?, maxChars?,
includeHidden? })` returns `{ headers, rows, observedRows, truncated,
renderedOnly: true }`. `headers` is a string array and `rows` is an array of
string arrays. It reads HTML table cells and ARIA row/cell roles, normalizes
whitespace, and uses the first all-header row as `headers`. Defaults are
100 data rows, 50 columns, 1000 characters per cell and 100000 cell-text
characters. Hidden rows are skipped unless `includeHidden: true`.
`observedRows` counts matching DOM rows visited, including the header;
it is not the total row count of a server-side or virtualized dataset.
Rows outside the current DOM require scrolling or pagination and another
read. `maxCells` is not a supported option.

`scrollInfo(selector?)` returns
`{ top, left, width, height, scrollWidth, scrollHeight, atTop, atBottom,
atLeft, atRight }`. Omit the selector for the document scrolling element.
`scrollContainer(selector?, { dx?, dy? })` scrolls that exact container and
returns `{ before, after }`, each with the `scrollInfo` shape. Deltas are
relative; `dy` defaults to 800. It does not wait for virtualized rows,
infinite loading or network requests to settle.

## Input

| Method | Description |
|---|---|
| `page.click(selector, { double?, button?, modifiers?, timeoutMs?, strict? })` | trusted mouse input; the extension path waits for a usable, stable, unobscured target within its deadline |
| `page.dblclick(selector, { modifiers? })` | double click |
| `page.hover(selector, { steps?, delay? })` | move the real pointer onto an element |
| `page.mouseMove(x, y, { steps?, delay?, modifiers? })` | move to viewport coordinates |
| `page.mouseDown(x, y, { button?, modifiers? })` / `page.mouseUp(...)` | hold / release a button |
| `page.dragAndDrop(source, target, { steps?, delay?, modifiers?, dropDelay? })` | paced drag path for canvas editors |
| `page.setValue(selector, value, { append?, notifyChange? })` | write into native inputs, contenteditable, Monaco, CodeMirror 5/6 and React-controlled fields |
| `page.fill(selector, value, { clearFirst? })` | `setValue` with a readable result |
| `page.type(selector, value)` | alias of `fill` |
| `page.press(key)` | a key or chord: `Enter`, `Control+A`, `Meta+Shift+P` |
| `page.typeText(text, { delay? })` | type into the focused element; `delay` sends real key events |
| `page.selectOption(selector, value \| { value?, label?, index? })` | select an `<option>` and dispatch `input` + `change` |
| `page.setInputFiles(selector, file \| files[])` | attach files to a file input |
| `page.scroll(dy?)` | scroll the window, returns `scrollY` |
| `page.scrollContainer(selector?, { dx?, dy? })` | scroll a selected container and return its before/after position |

The extension click path enforces strict matching even if a caller supplies
`strict: false`; use a scoped locator or explicit `nth` to choose a target.
Its `timeoutMs` bounds action preparation as well as dispatch. The direct
runtime click path does not provide the extension's preparation wait.

## Waiting

| Method | Description |
|---|---|
| `page.sleep(ms)` | pause the script |
| `page.waitForSelector(selector, { timeout?, timeoutMs?, state? })` | `attached`, `visible`, `hidden`, `detached`; `timeoutMs` takes precedence over `timeout` |
| `page.waitForMutation(selector, { timeout?, state?, text? })` | `MutationObserver`-backed wait |
| `page.waitForFunction(fnOrExpr, { timeout?, polling? })` | await a predicate; async predicates are awaited |
| `page.waitForURL(pattern, { timeout? })` | string substring or regular-expression text; pass a string |
| `page.waitForResponse(url \| RegExp \| predicate, { timeout?, resourceType?, status? })` | wait for a matching network response |
| `page.waitForLoadState(...)` | see Navigation |

Response predicates may be asynchronous. A response wait removes its event
listener after success, predicate failure, cancellation or timeout.

## Frames

On a full `PageHandle`, select a frame by exact CDP frame ID or exact URL,
or provide a descriptor:

```js
const frame = await page.frame({ id: 'cdp-frame-id', url: 'https://widget.example/form' });
console.log(await frame.text());
const fixed = { id: frame.id, url: frame.url, loaderId: frame.loaderId };
// A full PageHandle can validate all fields again before later work:
const sameDocument = await page.frame(fixed);
```

`page.frame(string | { id?, url?, loaderId? })` requires exactly one match.
`url` also accepts a RegExp in object form. All supplied descriptor fields
must match; an ID does not override a mismatched URL or loader. A full
`FrameHandle` exposes readonly `id`, `url` and optional `loaderId`. Each
operation rechecks the original ID, URL and, when available, loader ID.
`FRAME_NAVIGATED` therefore also covers a same-URL reload with a different
loader. A transport that omits `loaderId` can check ID/URL only and cannot
prove that a same-URL document is unchanged.

The frame methods are exactly `eval`, `snapshot`, `snapshotData`, `text`,
`html`, `click`, `fill`, `readTable` and `scrollContainer`. Reads and fill
execute in a context created for that frame. Frame removal, ambiguous
selection and unavailable contexts fail explicitly with `FRAME_NOT_FOUND`,
`FRAME_AMBIGUOUS` and `FRAME_CONTEXT_UNAVAILABLE`; an unavailable OOPIF
context never falls back to the main document.

Trusted frame click is currently unsupported through the injected extension
bridge, including bundled MCP `raw_run`, and returns
`FRAME_ACTION_UNSUPPORTED` before sending main-page input. The direct
runtime has a separate guarded CDP click path. Frame fill updates the
selected control through the helper; it does not imply trusted key input.
The MCP frame proxy offers the same method names and keeps its resolved
descriptor, including `loaderId` when present, for later calls. It does not
expose the full handle's `id`/`url`/`loaderId` properties. Use
`page.frames()` to inspect available frames, then
`const frame = page.frame('exact-frame-id')` and `await frame.text()`.

## Downloads and files

| Method | Description |
|---|---|
| `page.waitForDownload(action, { timeoutMs?, url?, filename?, frameId? })` | arm observation before the action; return an attributed and locally confirmed file |
| `page.waitForDownload({ timeoutMs?, url?, filename?, frameId? })` | observe only new downloads after the wait starts |
| `page.downloads()` | full runtime only: observed records attributable to this tab; not exposed in `raw_run` |
| `page.download(url, { filename?, saveAs? })` | full runtime only: start a profile-wide browser download (bridge mode) |
| `page.cancelDownload(id)` | full runtime only: direct CDP takes its GUID; bridge mode takes a numeric browser download ID |
| `page.waitForFileChooser({ timeoutMs? })` | intercept the picker, then `setFiles(path \| paths[])` |

Always prefer the action form:

```js
const file = await page.waitForDownload(() => page.click('#export'), { timeoutMs: 20_000 });
```

The successful receipt is
`{ id, path, filename, bytes, url, frameId, targetId }`. `url` and `filename`
filters accept exact strings or RegExp values; `frameId` must belong to the
selected tab. The action and the subsequent wait share the timeout, whose
default is 60000 ms. The callback runs once. A wait only considers new
download records, and chooses by observed tab/frame provenance rather than
the most recent file or download in the profile.

The injected runtime preserves Page CDP GUIDs and frame IDs. Profile-wide
`chrome.downloads` numeric IDs are not associated with those GUIDs by URL,
filename or timing guesses. A successful receipt needs both a completed
event and a named file whose size equals the event's received bytes and
whose modification time is fresh for the wait. Before running the callback,
the wait records existing files in the configured directory and rejects an
unchanged existing explicit path.

Extension mode retains the user's browser download settings. Set
`RAW_DOWNLOAD_DIR` for the host/MCP process to the browser's actual output
directory when it differs from the runtime default. The bundled page API
uses `RAW_DOWNLOAD_DIR` or `$RAW_HOME/downloads` (normally
`~/.raw/downloads`). The full runtime also preserves an existing legacy
`codex-browser-downloads` directory when applicable. An exact completed
event path is used when supplied; otherwise only the suggested filename in
the configured directory is checked. This API does not redirect real
profile downloads to that directory. Direct runtime download setup may set
its own download path.

| Failure | Meaning |
|---|---|
| `DOWNLOAD_AMBIGUOUS` | several new downloads match the tab and filters; narrow them |
| `DOWNLOAD_ATTRIBUTION_UNKNOWN` | events never established tab/frame origin before the deadline |
| `DOWNLOAD_PATH_AMBIGUOUS` | the suggested filename existed before the action and no exact final path identifies the renamed result |
| `DOWNLOAD_FILE_UNCONFIRMED` | the named file, freshness or byte count could not be confirmed before the deadline |
| `DOWNLOAD_PATH_UNCONFIRMED` | no usable exact path or suggested filename |
| `DOWNLOAD_CANCELLED` | the matching download was canceled |
| `DEADLINE_EXCEEDED` | the action or wait exceeded its deadline without a more specific file problem |

A browser may rename a collision to `name (1)`. The wait deliberately does
not guess that name or search for the newest file. Page CDP GUIDs in receipts
are not interchangeable with numeric IDs from profile-wide download
management. `download`, `downloads` and `cancelDownload` are not in the
portable `raw_run` API; use the attributed `waitForDownload` flow there.

## Action receipts

`page.perform(action, { expect, timeoutMs? })` sends one supported action
and waits for a declared observation. It does not retry the action:

```js
const result = await page.perform(
  { type: 'click', selector: { selector: 'role=button[name="Save"]', exact: true } },
  { expect: { type: 'text', selector: '#status', text: 'Saved', exact: true }, timeoutMs: 10000 },
);
return result;
```

Actions are `{ type: 'click', selector }`, `{ type: 'fill', selector, value }`,
`{ type: 'press', key }` and `{ type: 'goto', url }`. Expectations are:

| Expectation | Match |
|---|---|
| `{ type: 'text', selector?, text, exact? }` | exact text when requested, otherwise substring |
| `{ type: 'url', url }` | exact string or RegExp |
| `{ type: 'selector', selector, state? }` | attached/visible/hidden/detached, default visible |
| `{ type: 'response', url, status? }` | response URL as exact string or RegExp, optionally status |
| `{ type: 'download', url?, filename?, frameId?, timeoutMs? }` | attributed file confirmation above |

Response and download observations are armed before the action. The default
outer timeout is 30000 ms and includes both action and observation. The result is:

```js
{
  actionAccepted: true,      // false: not started; null: started, no confirmed action result
  conditionMatched: true,
  unknown: false,
  evidence: { /* matched text, URL, selector state, response or download receipt */ },
  // error: { code, message } // present on failure
}
```

A successful input call is not proof that the site completed the operation.
A match can predate the action or come from unrelated page activity. Compare
the previous value and check a unique receipt for the intended resource when
available. A match alone is not a causal guarantee.
On timeout or failure after starting the action, `unknown: true` records that
side effects may have happened. The method returns this structured failure
instead of throwing it. Inspect the current page before deciding what to do
next; cancellation and timeout cannot undo an already accepted website action.

The legacy `perform` result describes an observation. This build rejects a
`verification` option on the action or options with `DRAFT_STRONG_MODE_REQUIRED`
before input. Older clients may ignore unfamiliar options. Use the negotiated
entry point below when site attribution is required.

## Managed draft v1

`page.managedDraft(request)` handles one explicitly authorized text field and
one draft-save action on a cooperating site's top document. It is available
in a direct script using the paired extension bridge and in bundled, in-process
`raw_run` on an owned tab. Use the same profile, client and tab for all steps.
The caller must independently obtain permission for the exact site, actor,
record, revision, change, save and deadline. A matching page, claimed tab or
returned handle cannot grant permission.

### Site declaration

Use this declaration with **one** of the three script bodies below. The
synthetic example deliberately selects a site that accepts an untrusted
native button activation. The placeholder origin and path must come from
the authorized task. Keep the declaration private to that task.

```js
const spec = {
  version: 1, origin: 'https://draft.example', receiptPath: '/draft/demo/receipts/',
  expected: {
    tenant: '河岸书店', subject: 'actor-5', role: 'clerk', kind: '入库草稿',
    record: '731', item: '潮汐图册', revision: '18',
  },
  anchors: {
    tenant: '#tenant', subject: '#subject', role: '#role', kind: '#kind',
    record: '#record', item: '#item', revision: '#revision',
  },
  field: '#quantity', fieldText: '册数', before: '12', value: '18',
  button: '#save', buttonText: '保存草稿', request: '#operation', receipt: '#receipt',
  activation: 'element', skipIfSatisfied: true, ttlMs: 30000,
};
```

- The origin must be canonical HTTPS. Loopback HTTP is supported for tests.
  Each selector is a distinct exact ID (`#` followed by a letter or underscore,
  then up to 95 letters, digits, underscores or hyphens, all ASCII).
- All seven identity values are required, trimmed, nonempty strings up to 160
  UTF-16 code units. The revision is a nonnegative decimal string of at most
  15 digits with no redundant leading zero. The same text limits apply to
  the labels and value. The prior value may be empty.
- Provide plain visible text markers, a plain `input[type=text]` with one
  native label, a plain `button[type=button]`, a site-issued UUID v4 in
  `request` and an anchor in `receipt` linking to that operation. The field
  label and button text must match. Indirect or conflicting accessible names,
  hidden identity text, ambiguous selectors and unsupported layout stop the
  operation. The adapter rechecks the document, original nodes, identity,
  value, geometry, visibility and competing input. It never scrolls to repair
  a mismatch. Use a site where editing the field cannot itself submit a write.
- `activation` defaults to `pointer`. It requires an already visible, focused
  page at commit and sends one trusted press and its paired release. An
  explicitly chosen `element` calls the native button once in place and can
  work in the background. It cannot satisfy a trusted-user gesture requirement.
  There is no focus emulation, tab switch or automatic change of activation.
- `ttlMs` is an integer from 1 to 60000, default 30000. The lifetime starts
  at the extension and is separate from transport and worker deadlines.
  `skipIfSatisfied` defaults to false. When explicitly enabled, a matching
  identity and an already matching field can return `alreadySatisfied: true`
  at bind with E1, no handle, no input and no receipt query. This says nothing
  about whether the value is saved on the server.

### Read-only binding

`bind` observes and starts a short-lived listener. It does not edit the
field, take a write lease or contact the receipt endpoint. Always release
a live handle once the observation is finished.

```js
const bound = await page.managedDraft({ version: 1, step: 'bind', spec });
const released = bound.contextId
  ? await page.managedDraft({ version: 1, step: 'release', contextId: bound.contextId })
  : bound;
return { identity: bound.identity, dispatch: bound.dispatch, cleanup: released.cleanup };
```

### One authorized draft save

Run only with prior authorization. `prepare` can change the local field and
send one untrusted input event without moving focus. `commit` requires the
prepared lease and checks the site again. Capture the result before releasing
the handle. A cleanup failure needs independent attention.

```js
const bound = await page.managedDraft({ version: 1, step: 'bind', spec });
const step = step => page.managedDraft({ version: 1, step, contextId: bound.contextId });
let result = bound;
let cleanup = bound.cleanup;
if (bound.contextId) {
  try {
    result = await step('prepare');
    if (result.control === 'ready') result = await step('commit');
  } finally {
    try { cleanup = (await step('release')).cleanup; }
    catch { cleanup = 'unconfirmed'; }
  }
}
return {
  operationId: result.operationId, controlAtStep: result.control, draft: result.draft,
  dispatch: result.dispatch, outcome: result.outcome, level: result.verification.level,
  reason: result.reason, alreadySatisfied: result.alreadySatisfied, cleanup,
};
```

A thrown error, cancellation or missing reply can leave the local edit or
save uncertain. Preserve the page and inspect the site. Never repeat the
script to recover a receipt. While the original handle is valid,
`{ version: 1, step: 'verify', contextId }` makes a read-only check for a
possible save. After release, expiry or disconnect use reconciliation.

### Reconcile an unresolved save

Supply `originalOperationId` from the earlier Raw result and the same site
specification in a freshly authorized, matching tab. This ID is distinct
from the site's UUID. `relatedOperationId` can be omitted if exactly one
matching pending intent exists. A new request cannot resume the old lease.

```js
const checked = await page.managedDraft({
  version: 1, step: 'reconcile', spec, relatedOperationId: originalOperationId,
});
return {
  relatedOperationId: checked.relatedOperationId, outcome: checked.outcome,
  level: checked.verification.level, reason: checked.reason,
};
```

Reconciliation has its own operation ID, no write handle and no field edit.
Only a result with the intended `relatedOperationId` describes that original
operation. A refused or unmatched query cannot settle the original outcome.
See [recovery and evidence limits](RELIABILITY.md#managed-draft-recovery).

### Result fields

| Field | Interpretation |
|---|---|
| `version`, `epoch`, `operationId` | Protocol 1, worker generation and short-lived Raw operation ID |
| `contextId` | Opaque live handle for the same client, tab, document and generation. Keep it private. |
| `identity` | `matched`, `mismatch`, `ambiguous` or `unknown` at the relevant check. Only a match can admit an edit. |
| `control` | `observing`, `ready`, `blocked`, `yielded` or `released`. A human can take over even after a successful save. |
| `draft` | Local field state reported by the adapter as `untouched`, `prepared` or `uncertain`. A person can subsequently change it. |
| `dispatch` | Save input was `not_dispatched`, `possibly_dispatched` or `accepted`. Keep this separate from the field edit. |
| `outcome` | `not_dispatched`, `unknown`, `confirmed_applied` or `confirmed_not_applied` for the save |
| `verification` | `required: 'E3'`, observed `level` and `preExisting` for the target field at bind |
| `cleanup` | Document listener only, one of `not_required`, `active`, `confirmed` or `unconfirmed` |
| `events`, `reason` | Bounded factual history and an optional reason code. Neither authorizes more input. |

The full runtime exports `describeDraftEvents({ operationId, epoch }, events)`
for passive consumers. It returns an immutable summary with sequence coverage,
gap, active, prepared, yielded, released, reconciling, dispatch and outcome facts. It
accepts no page handle and cannot issue a command. Do not publish the spec,
context handle, original page data or underlying site receipts with events.

## Screenshots

```js
const shot = await page.screenshot({
  path: 'out.png',        // default: ~/.raw/downloads/screenshot-*.png
  fullPage: false,
  format: 'png',          // or 'jpeg'
  quality: 70,            // jpeg only
  element: '#chart',      // element clip
  clip: { x, y, width, height, scale }, // viewport clip
  inline: false,          // don't attach to the tool result
});
```

`format`, `quality`, `element` and `clip` are optional. `inline: false` avoids
the 4-image tool-result limit when capturing many frames.

## Browser surfaces

These use the extension bridge's full browser authority and throw
`requires the extension bridge` in direct CDP mode.

| Method | Description |
|---|---|
| `page.cookies(details?)` / `page.cookie(details)` | list / read cookies |
| `page.setCookie(details)` / `page.removeCookie(details)` | write / delete a cookie |
| `page.proxy()` / `page.setProxy(value, { scope? })` / `page.clearProxy({ scope? })` | read / set / clear proxy settings |
| `page.history({ text?, maxResults?, startTime?, endTime? })` | search browser history |
| `page.bookmarks()` | list bookmarks |
| `page.extensions()` | list installed extensions |
| `page.setExtensionEnabled(id, enabled?)` | enable/disable an extension (never itself) |
| `page.clearBrowsingData({ cookies?, cache?, history?, … }, { since?, origins? })` | clear named data types only |
| `page.updateTab(update, { tabId? })` | update tab properties |
| `page.notify(title, message, { silent? })` | desktop notification |
| `page.insertCSS(css, { tabId?, allFrames? })` / `page.removeCSS(...)` | inject / remove CSS |

## Dialogs, handoff, escape hatches

| Method | Description |
|---|---|
| `page.setDialogPolicy('auto' \| 'accept' \| 'dismiss')` | full runtime, handle-local policy; `auto` accepts everything except `beforeunload` |
| `page.dialog()` | full runtime, handle-local last dialog `{ type, message, at }` |
| `page.handoff(message, { timeoutMs? })` | full runtime: invoke an installed interactive hook; not a control lock |
| `page.pause(reason?)` | extension: pause writes to this exact tab and return a private `resumeToken` |
| `page.controlState({ resumeToken?, observe? })` | extension: read pause state; with token + `observe: true` take a bounded fresh observation |
| `page.resume(resumeToken, observationId)` | extension: recheck observed state and remove that token's pause |
| `page.fetch(url, { method?, headers?, body?, saveAs? })` | page-context fetch with the profile's cookies |
| `page.cdpSend(method, params)` | raw page-scoped CDP |
| `page.browserCdpSend(method, params)` | raw browser-scoped CDP |
| `page.on(event, listener)` | subscribe to a CDP event; returns an unsubscribe function |

An injected handle may exist only to read a shared page, so it records dialogs
without answering them until `setDialogPolicy` is explicitly called on that
same handle. The full non-injected runtime retains its default `auto`
behavior. `dialog` and `setDialogPolicy` are not exposed through `raw_run`:
portable calls use temporary handles and do not preserve this local policy
or last-dialog state. `handoff` also requires a host hook; without one it
returns a no-interactive-user message and does not pause browser writes.

For a manual step, keep the pause token private and use a separate call after
the person finishes:

```js
// First raw_run call: retain the returned token for this task.
return await page.pause('Complete login in this tab');
```

```js
// Later raw_run call, after the user finishes:
const observed = await page.controlState({ resumeToken: savedToken, observe: true });
const resumed = await page.resume(savedToken, observed.observationId);
return { observed, resumed };
```

`savedToken` in the second snippet is a placeholder for the first result's
`resumeToken`; variables do not persist between `raw_run` workers. The
wrappers always target the page's tab and use tab scope, so page and browser
transport identities cannot accidentally produce a narrower client-only
pause. Other tabs continue working. A tab pause blocks queued and later
automation writes, including arbitrary page evaluation. An already
dispatched command may still finish; `pending` and `sideEffectUnknown`
report that boundary. The dedicated `controlState({ observe: true })` path
provides observation while paused; ordinary helper-based reads may be
rejected because they evaluate or install code.

Observation returns `observationId`, `snapshot`,
`observationExpiresInMs: 60000`, `observationBounds` and
`completePageState: false`. It covers URL, title, readiness, time origin,
up to 6000 body-text characters and 100 input/textarea/select controls with
up to 256 value characters each; password values are redacted. It does not
prove all application, frame or network state unchanged. A navigation,
changed observed state or expired observation requires another observation;
in-flight writes must settle first (`HANDOFF_IN_FLIGHT`).

Resume verifies the token, observation ID and current bounded state. It never
replays previous actions and returns `replayed: false` and
`requiresFreshSnapshot: true`. Removing one token's pause may leave the tab
paused by another caller; check `paused`. Refresh your page/frame refs and
choose the next action explicitly. Tab pauses use extension-session storage
when available; inspect `persistence`/`persisted`. If durable resume cleanup
is unconfirmed, `resumePersistence: 'unconfirmed'` and
`restartMayRequireResume: true` mean a restarted extension may conservatively
restore the pause. Storage restoration failures require recovery before
automation resumes.

## Isolated spaces

`--space <name>` (CLI) or `space('<name>')` (script) creates a browser context
with its own cookies, cache and storage:

```js
const isolated = await space('checkout-test').page();
await isolated.goto('https://example.com');
// … other spaces do not see these cookies
```

Spaces need `Target.createBrowserContext`, so they are available in direct CDP
mode only.

## Errors and results

Most methods throw on failure; `perform` returns a structured action receipt.
A thrown error ends the script, keeps everything
logged so far, and returns a non-zero exit status from the CLI. Results are
truncated to 24 000 characters; use `page.text(selector)` or
`page.snapshot({ root })` to narrow large reads.

## MCP portable page API

Bundled `raw_run` binds `page` to the selected agent-owned tab. It shares
the maintained operations in `src/page-operations.js` with the runtime,
passing structured locators, options and supported callbacks without
stringifying them. Its globals are `page`, `sleep` and collected `console`;
top-level `await` and `return` work. The whole worker and its issued calls
share a deadline (default 120000 ms, bounded to 100–600000 ms), and issued
calls are drained before completion. Timeout/cancellation stops later RPCs
and terminates the worker; it cannot roll back accepted browser effects.
An uncertain mutating failure carries `SIDE_EFFECT_UNKNOWN`.

The portable registry is:

| Kind | Methods |
|---|---|
| Read / inspect | `url`, `title`, `text`, `html`, `snapshot`, `snapshotData`, `find`, `findAll`, `count`, `axSnapshot`, `frames`, `readTable`, `scrollInfo`, `screenshot` |
| Input / page effects | `eval`, `click`, `dblclick`, `hover`, `mouseMove`, `mouseDown`, `mouseUp`, `dragAndDrop`, `setValue`, `fill`, `type`, `press`, `typeText`, `selectOption`, `setInputFiles`, `scroll`, `scrollContainer`, `fetch` |
| Navigation / waiting | `goto`, `reload`, `back`, `waitForSelector`, `waitForMutation`, `waitForFunction`, `waitForURL`, `waitForResponse`, `waitForLoadState`, `waitForDownload`, `waitForNavigation` |
| Verified action / manual control | `perform`, `managedDraft`, `pause`, `controlState`, `resume` |
| Frame proxy | `page.frame(scope)`, backed by `frameResolve` and `frameOperation` RPC |
| Compatibility aliases | `select` → `selectOption`; `waitFor` → `waitForSelector` |

The registry's read/write classification describes routing and effect
tracking, not a read-only security boundary for JavaScript. `raw_run` itself
requires a writable owned tab, and `eval`/`waitForFunction` are treated as
potential writes. Action callbacks are supported for waits such as
`waitForDownload`/`waitForNavigation`, and response predicates may be async.
Calls issued by a callback after its owning wait has ended are rejected.

The proxy does not expose dialog state/policy, `handoff`, browser history,
cookies, proxy settings, bookmarks, extension management, browsing-data
deletion, profile-wide download start/list/cancel, `on`, raw CDP send methods,
or full-runtime tab/space lifecycle methods. Use explicit MCP tab tools for
ownership and lifecycle. A listed full-runtime method elsewhere in this file
does not imply it exists on `raw_run`'s `page`.

An external CLI adapter or explicit `RAW_MCP_SUBPROCESS=1` retains the smaller compatibility set: `url`,
`title`, `text`, `html`, `eval`, `snapshot`, `goto`, `click`, `fill`, `press`,
`scroll`, `select`, `screenshot` and `waitFor`. Added portable operations
require the bundled in-process bridge and otherwise fail with
`PAGE_METHOD_UNSUPPORTED`. These adapters are not guaranteed to preserve
the extended structured-locator/options contract.

## MCP tab ownership

Several agents can share one browser without fighting over tabs. Each MCP
process is one agent, identified by its immutable session ID. The label is
only a display name; an identical label does not confer ownership.
Agent tabs open in the background, so the human keeps focus, and every claimed
tab is automatically placed in a Chrome tab group named after the task (the
`group` parameter; default: the label), even when it is the only tab. End a
task with `raw_group { close: true }` or `raw_close` for the tabs you no longer
need, especially when several agents run in parallel. Ownership is stored
in `$RAW_HOME/tab-owners-<browser>.json` and shared by every process.

| Tool | Parameters | What it does |
|---|---|---|
| `raw_claim` | `label`?, `group`?, `tabId`?, `url`?, `force`? | Open a tab (or take `tabId`) and claim it; it joins the `group` task group (default: the label) |
| `raw_release` | `tabId`? | Give a tab back without closing it |
| `raw_close` | `tabId`?, `force`? | Close a tab and release it; another agent's tab needs `force: true` |
| `raw_clone` | `tabId`?, `url`? | Copy a tab's URL and scroll position (or an explicit `url`) into a new tab this agent owns |
| `raw_group` | `group`?, `color`?, `close`?, `ungroup`? | Regroup a task's tabs, ungroup them, or close the whole group |

Target resolution:

1. an explicit `tabId` is honoured — agents cooperate by reading it, and the
   result carries a `[note: tab ... belongs to "..."]` line when it is someone
   else's. Read tools (`raw_text`, `raw_html`, `raw_snapshot`, `raw_screenshot`,
   `raw_frames`) work on any tab; anything that can change the page
   (`click`, `fill`, `press`, `select`, `scroll`, `eval`, `goto`) is refused on
   a foreign tab and points at `raw_clone`;
2. otherwise the agent's current tab, or its first owned tab;
3. otherwise `raw_goto` opens a new tab rather than touching the human's active
   tab, and other tools return "you have no claimed tab".

`raw_tabs` is read-only: it annotates each tab with `owner` and `owned` and
never changes the current target. `raw_call` is a trusted escape hatch and is
not ownership-checked, so agents should not use it to reach foreign tabs.

### Additional browser tools

| Tool | Parameters | What it does |
|---|---|---|
| `raw_press` | `key`, `tabId`? | `Enter`, `Tab`, `Escape`, arrows, letters, or a chord like `Control+a` |
| `raw_select` | `selector`, `value`, `tabId`? | Choose a `<select>` option by value or label |
| `raw_scroll` | `dy`?, `tabId`? | Scroll and return the new `scrollY` |
| `raw_wait` | `selector`, `state`?, `timeoutMs`?, `tabId`? | Wait for attached/visible/hidden/detached |
| `raw_run` | `code`, `timeoutMs`?, `tabId`? | Run a snippet with `page` bound to the agent's tab |

## MCP origin permissions

`$RAW_HOME/permissions.json` controls navigation:

```json
{ "defaultAccess": "allow", "origins": { "https://github.com": { "access": "allow" } } }
```

`allow` (default), `ask` and `deny`; an origin entry wins over the default.
With `ask`, navigation fails with the origin and the human approves through
`raw_approve { "origin": "...", "scope": "session" | "persistent" }`. Non-http
schemes (`file:`, `about:`, `data:`) are outside the origin model.
