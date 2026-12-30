import './_setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { setTimeout as delay } from 'node:timers/promises';
import { createPageHandleForTransport } from '../src/browser.ts';

function transport(handler = async () => ({})) {
  const listeners = new Map();
  const calls = [];
  return {
    calls,
    on(event, listener) {
      let group = listeners.get(event); if (!group) listeners.set(event, group = new Set()); group.add(listener);
      return () => group.delete(listener);
    },
    emit(event, params) { for (const listener of listeners.get(event) ?? []) listener(params); },
    count(event) { return listeners.get(event)?.size ?? 0; },
    async send(method, params, timeoutMs) { calls.push({ method, params, timeoutMs }); return await handler(method, params, timeoutMs); },
  };
}
function fixture(handler = async () => ({}), options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'raw-workflow-'));
  const frameTree = { frame: { id: 'main-frame', url: 'https://fixture.local/main' }, childFrames: [{ frame: { id: 'child-frame', url: 'https://widget.local/form', parentId: 'main-frame' } }] };
  const pageTransport = transport(async (method, params, timeoutMs) => {
    if (method === 'Page.getFrameTree') return { frameTree };
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 73 };
    return await handler(method, params, timeoutMs);
  });
  const browserTransport = transport();
  const page = createPageHandleForTransport({ pageTransport, browserTransport, targetId: '42', downloadDirectory: root, ...options });
  const download = (id, options = {}) => {
    const bytes = options.bytes ?? 'fixture';
    const file = path.join(root, options.filename ?? id + '.txt');
    fs.writeFileSync(file, bytes);
    browserTransport.emit('Browser.downloadWillBegin', { guid: id, frameId: options.frameId ?? 'main-frame', url: options.url ?? 'https://fixture.local/' + id, suggestedFilename: path.basename(file), ...options.metadata });
    browserTransport.emit('Browser.downloadProgress', { guid: id, state: 'completed', receivedBytes: Buffer.byteLength(bytes), filePath: file });
    return file;
  };
  return { root, page, pageTransport, browserTransport, frameTree, download, close() { fs.rmSync(root, { recursive: true, force: true }); } };
}

test('download waits select this tab rather than a simultaneous user download', async () => {
  const f = fixture();
  try {
    let owned;
    const result = await f.page.waitForDownload(async () => {
      f.download('human', { frameId: 'foreign-frame' });
      owned = f.download('agent', { frameId: 'child-frame', url: 'https://fixture.local/export' });
    }, { timeoutMs: 300, url: 'https://fixture.local/export', filename: /agent\.txt$/ });
    assert.equal(result.path, owned);
    assert.equal(result.frameId, 'child-frame');
    assert.equal(result.targetId, '42');
    assert.equal(result.bytes, 7);
    assert.equal(f.browserTransport.calls[0].method, 'Browser.setDownloadBehavior');
  } finally { f.close(); }
});

test('download ambiguity and missing provenance are explicit', async () => {
  const f = fixture();
  try {
    await assert.rejects(f.page.waitForDownload(async () => { f.download('a'); f.download('b'); }, { timeoutMs: 300 }), { code: 'DOWNLOAD_AMBIGUOUS' });
    await assert.rejects(f.page.waitForDownload(async () => { f.download('unscoped', { metadata: { frameId: undefined } }); }, { timeoutMs: 300 }), { code: 'DOWNLOAD_ATTRIBUTION_UNKNOWN' });
    await assert.rejects(f.page.waitForDownload({ frameId: 'foreign-frame', timeoutMs: 300 }), { code: 'FRAME_NOT_FOUND' });
  } finally { f.close(); }
});

test('download deadline includes action and prevents a late callback from sending input', async () => {
  const f = fixture();
  let lateFailure;
  try {
    await assert.rejects(f.page.waitForDownload(async () => {
      await delay(100);
      try { await f.page.click('#late'); } catch (error) { lateFailure = error.code; throw error; }
    }, { timeoutMs: 35 }), { code: 'DEADLINE_EXCEEDED' });
    await delay(110);
    assert.equal(lateFailure, 'CANCELLED');
    assert.equal(f.pageTransport.calls.some((call) => call.method === 'Raw.click'), false);
  } finally { f.close(); }
});

test('download receipt never returns the newest unrelated file or inconsistent bytes', async () => {
  const f = fixture();
  try {
    fs.writeFileSync(path.join(f.root, 'unrelated.txt'), 'human document');
    await assert.rejects(f.page.waitForDownload(async () => {
      f.browserTransport.emit('Browser.downloadWillBegin', { guid: 'missing', frameId: 'main-frame', suggestedFilename: 'absent.txt' });
      f.browserTransport.emit('Browser.downloadProgress', { guid: 'missing', state: 'completed', receivedBytes: 5 });
    }, { timeoutMs: 70 }), { code: 'DOWNLOAD_FILE_UNCONFIRMED' });
    await assert.rejects(f.page.waitForDownload(async () => {
      const file = f.download('wrong-bytes');
      fs.writeFileSync(file, 'truncated');
    }, { timeoutMs: 70 }), { code: 'DOWNLOAD_FILE_UNCONFIRMED' });
  } finally { f.close(); }
});

test('perform arms response before one click and preserves structured evidence', async () => {
  let f;
  f = fixture(async (method) => {
    if (method === 'Raw.click') f.pageTransport.emit('Network.responseReceived', { requestId: 'receipt-1', response: { url: 'https://fixture.local/save', status: 201, mimeType: 'application/json' } });
    return {};
  });
  try {
    const receipt = await f.page.perform({ type: 'click', selector: '#save' }, { expect: { type: 'response', url: 'https://fixture.local/save', status: 201 }, timeoutMs: 300 });
    assert.deepEqual(receipt, { actionAccepted: true, conditionMatched: true, unknown: false, evidence: { requestId: 'receipt-1', url: 'https://fixture.local/save', status: 201, mimeType: 'application/json' } });
    assert.equal(f.pageTransport.calls.filter((call) => call.method === 'Raw.click').length, 1);
    assert.equal(f.pageTransport.count('Network.responseReceived'), 0);
  } finally { f.close(); }
});

test('perform reports unconfirmed condition without replaying a successful click', async () => {
  const f = fixture(async (method) => method === 'Runtime.evaluate' ? { result: { value: 'https://fixture.local/still-here' } } : {});
  try {
    const receipt = await f.page.perform({ type: 'click', selector: '#submit' }, { expect: { type: 'url', url: 'https://fixture.local/receipt' }, timeoutMs: 70 });
    assert.equal(receipt.actionAccepted, true);
    assert.equal(receipt.conditionMatched, false);
    assert.equal(receipt.unknown, true);
    assert.equal(receipt.error.code, 'DEADLINE_EXCEEDED');
    assert.equal(f.pageTransport.calls.filter((call) => call.method === 'Raw.click').length, 1);
  } finally { f.close(); }
});

test('perform validation never dispatches an unsupported action', async () => {
  const f = fixture();
  try {
    const result = await f.page.perform({ type: 'purchase' }, { expect: { type: 'url', url: 'https://fixture.local/' } });
    assert.equal(result.actionAccepted, false);
    assert.equal(result.unknown, false);
    assert.equal(f.pageTransport.calls.length, 0);
  } finally { f.close(); }
});

test('async response predicate is awaited and rejection is reported without leaked listeners', async () => {
  const f = fixture();
  try {
    const waiting = f.page.waitForResponse(async (event) => { await delay(5); return event.status === 201; }, { timeout: 300 });
    await delay(10);
    f.pageTransport.emit('Network.responseReceived', { response: { url: 'https://fixture.local/no', status: 400 } });
    f.pageTransport.emit('Network.responseReceived', { response: { url: 'https://fixture.local/yes', status: 201 } });
    assert.equal(await waiting, '201 https://fixture.local/yes');
    const failing = f.page.waitForResponse(async () => { throw new Error('bad predicate'); }, { timeout: 300 });
    await delay(5);
    f.pageTransport.emit('Network.responseReceived', { response: { url: 'https://fixture.local/no', status: 200 } });
    await assert.rejects(failing, /bad predicate/);
    assert.equal(f.pageTransport.count('Network.responseReceived'), 0);
  } finally { f.close(); }
});

test('cancellation during response observation setup does not attach a late event listener', async () => {
  const controller = new AbortController();
  const f = fixture(async (method) => { if (method === 'Network.enable') await delay(35); return {}; }, { signal: controller.signal });
  try {
    const waiting = f.page.waitForResponse('https://fixture.local/', { timeout: 300 });
    await delay(5); controller.abort();
    await assert.rejects(waiting, { code: 'CANCELLED' });
    await delay(45);
    assert.equal(f.pageTransport.count('Network.responseReceived'), 0);
  } finally { f.close(); }
});

test('frame reads use a selected context and navigation cannot silently target the main page', async () => {
  const f = fixture(async (method) => method === 'Runtime.evaluate' ? { result: { value: 'frame contents' } } : {});
  try {
    const child = await f.page.frame('https://widget.local/form');
    assert.equal(await child.text(), 'frame contents');
    const evaluation = f.pageTransport.calls.find((call) => call.method === 'Runtime.evaluate');
    assert.equal(evaluation.params.contextId, 73);
    f.frameTree.childFrames[0].frame.url = 'https://widget.local/replaced';
    await assert.rejects(child.text(), { code: 'FRAME_NAVIGATED' });
    await assert.rejects(f.page.frame('https://missing.local/'), { code: 'FRAME_NOT_FOUND' });
    f.frameTree.childFrames.push({ frame: { id: 'duplicate', url: f.frameTree.frame.url } });
    await assert.rejects(f.page.frame(f.frameTree.frame.url), { code: 'FRAME_AMBIGUOUS' });
  } finally { f.close(); }
});

test('fixed frame descriptors reject same-URL reloads and verify ID, URL and loader together', async () => {
  const f = fixture(async (method) => method === 'Runtime.evaluate' ? { result: { value: 'original document' } } : {});
  try {
    const node = f.frameTree.childFrames[0].frame;
    node.loaderId = 'original-loader';
    const child = await f.page.frame({ id: node.id, url: node.url, loaderId: node.loaderId });
    const descriptor = { id: child.id, url: child.url, loaderId: child.loaderId };
    assert.equal(await child.text(), 'original document');
    await assert.rejects(f.page.frame({ ...descriptor, url: 'https://widget.local/other' }), { code: 'FRAME_NAVIGATED' });
    node.loaderId = 'replacement-loader';
    const evaluations = f.pageTransport.calls.filter(({ method }) => method === 'Runtime.evaluate').length;
    await assert.rejects(child.text(), { code: 'FRAME_NAVIGATED' });
    await assert.rejects(f.page.frame(descriptor), { code: 'FRAME_NAVIGATED' });
    assert.equal(f.pageTransport.calls.filter(({ method }) => method === 'Runtime.evaluate').length, evaluations);
  } finally { f.close(); }
});

test('unavailable frame execution and trusted bridge click fail before any main-page input', async () => {
  const f = fixture();
  try {
    const child = await f.page.frame('child-frame');
    await assert.rejects(child.click('#inside'), { code: 'FRAME_ACTION_UNSUPPORTED' });
    assert.equal(f.pageTransport.calls.some((call) => call.method === 'Raw.click' || call.method.startsWith('Input.')), false);
  } finally { f.close(); }
});

test('page-scoped CDP download events preserve exact provenance without browser-facade guessing', async () => {
  const f = fixture();
  try {
    const receipt = await f.page.waitForDownload(async () => {
      // An unrelated profile-wide facade record must not become the task result.
      f.download('facade-human', { metadata: { frameId: undefined } });
      const file = path.join(f.root, 'page-download.txt');
      f.pageTransport.emit('Page.downloadWillBegin', { guid: 'cdp-page-guid', frameId: 'child-frame', url: 'https://fixture.local/scoped', suggestedFilename: 'page-download.txt' });
      fs.writeFileSync(file, 'exact page bytes');
      f.pageTransport.emit('Page.downloadProgress', { guid: 'cdp-page-guid', state: 'completed', receivedBytes: 16 });
    }, { timeoutMs: 300, url: 'https://fixture.local/scoped' });
    assert.equal(receipt.id, 'cdp-page-guid');
    assert.equal(receipt.targetId, '42');
    assert.equal(receipt.frameId, 'child-frame');
    assert.equal(receipt.path, path.join(f.root, 'page-download.txt'));
  } finally { f.close(); }
});

test('download provenance may arrive after the facade completed, without inventing an association', async () => {
  const f = fixture();
  try {
    const receipt = await f.page.waitForDownload(async () => {
      f.download('numeric-facade', { metadata: { frameId: undefined } });
      setTimeout(() => {
        f.pageTransport.emit('Page.downloadWillBegin', { guid: 'different-guid', frameId: 'main-frame', suggestedFilename: 'correct.txt', url: 'https://fixture.local/correct' });
        fs.writeFileSync(path.join(f.root, 'correct.txt'), 'correct');
        f.pageTransport.emit('Page.downloadProgress', { guid: 'different-guid', state: 'completed', receivedBytes: 7 });
      }, 25);
    }, { timeoutMs: 300 });
    assert.equal(receipt.id, 'different-guid');
    assert.equal(receipt.path, path.join(f.root, 'correct.txt'));
  } finally { f.close(); }
});

test('pre-existing suggested names and unchanged explicit paths are never claimed as fresh downloads', async () => {
  const f = fixture();
  try {
    const original = path.join(f.root, 'same.txt');
    fs.writeFileSync(original, 'old file');
    await assert.rejects(f.page.waitForDownload(async () => {
      fs.writeFileSync(path.join(f.root, 'same (1).txt'), 'new file');
      f.pageTransport.emit('Page.downloadWillBegin', { guid: 'collision', frameId: 'main-frame', suggestedFilename: 'same.txt' });
      f.pageTransport.emit('Page.downloadProgress', { guid: 'collision', state: 'completed', receivedBytes: 8 });
    }, { timeoutMs: 300 }), { code: 'DOWNLOAD_PATH_AMBIGUOUS' });
    await assert.rejects(f.page.waitForDownload(async () => {
      f.browserTransport.emit('Browser.downloadWillBegin', { guid: 'stale-explicit', frameId: 'main-frame', suggestedFilename: 'same.txt' });
      f.browserTransport.emit('Browser.downloadProgress', { guid: 'stale-explicit', state: 'completed', receivedBytes: 8, filePath: original });
    }, { timeoutMs: 70 }), { code: 'DOWNLOAD_FILE_UNCONFIRMED' });
  } finally { f.close(); }
});

test('an injected observation does not answer dialogs until the caller explicitly sets a policy', async () => {
  const f = fixture();
  try {
    f.pageTransport.emit('Page.javascriptDialogOpening', { type: 'confirm', message: 'another task prompt' });
    await delay(0);
    assert.equal(f.page.dialog().message, 'another task prompt');
    assert.equal(f.pageTransport.calls.some((call) => call.method === 'Page.handleJavaScriptDialog'), false);
    f.page.setDialogPolicy('dismiss');
    f.pageTransport.emit('Page.javascriptDialogOpening', { type: 'confirm', message: 'explicitly handled' });
    await delay(0);
    const responses = f.pageTransport.calls.filter((call) => call.method === 'Page.handleJavaScriptDialog');
    assert.equal(responses.length, 1);
    assert.equal(responses[0].params.accept, false);
    assert.throws(() => f.page.setDialogPolicy('unknown'), { code: 'INVALID_DIALOG_POLICY' });
  } finally { f.close(); }
});

test('manual control methods always target this tab through the browser transport', async () => {
  const f = fixture();
  try {
    await f.page.pause('Complete login');
    await f.page.controlState({ resumeToken: 'private-token', observe: true, tabId: 999, scope: 'client' });
    await f.page.resume('private-token', 'fresh-observation');
    assert.deepEqual(f.browserTransport.calls.map(({ method, params }) => ({ method, params })), [
      { method: 'Raw.pause', params: { tabId: 42, reason: 'Complete login', scope: 'tab' } },
      { method: 'Raw.controlState', params: { tabId: 42, resumeToken: 'private-token', observe: true } },
      { method: 'Raw.resume', params: { tabId: 42, resumeToken: 'private-token', observationId: 'fresh-observation' } },
    ]);
    assert.equal(f.pageTransport.calls.length, 0);
  } finally { f.close(); }
});

test('already cancelled workflows and late browser RPCs never send commands', async () => {
  const controller = new AbortController();
  controller.abort();
  const cancelled = fixture(undefined, { signal: controller.signal });
  try {
    await assert.rejects(cancelled.page.waitForDownload({ timeoutMs: 100 }), { code: 'CANCELLED' });
    await assert.rejects(cancelled.page.pause(), { code: 'CANCELLED' });
    assert.equal(cancelled.browserTransport.calls.length, 0);
    assert.equal(cancelled.pageTransport.calls.length, 0);
  } finally { cancelled.close(); }
  const f = fixture();
  let lateFailure;
  try {
    await assert.rejects(f.page.waitForDownload(async () => {
      await delay(65);
      try { await f.page.pause(); } catch (error) { lateFailure = error.code; throw error; }
    }, { timeoutMs: 25 }), { code: 'DEADLINE_EXCEEDED' });
    await delay(80);
    assert.equal(lateFailure, 'CANCELLED');
    assert.equal(f.browserTransport.calls.some(({ method }) => method === 'Raw.pause'), false);
  } finally { f.close(); }
});

function domFixture() {
  const state = { matched: [], events: [] };
  const document = {
    body: { innerText: 'entire document' }, documentElement: { outerHTML: '<html>entire document</html>' },
    querySelectorAll(selector) { return selector === 'iframe,frame' ? [] : state.matched; },
    getElementById() { return null; },
  };
  const window = { document, frameElement: null };
  document.defaultView = window;
  const context = vm.createContext({ window, document, location: { href: 'https://fixture.local/' }, Event: class { constructor(type) { this.type = type; } } });
  const f = fixture(async (method, params) => {
    if (method !== 'Runtime.evaluate') return {};
    try {
      const value = await vm.runInContext(params.expression, context);
      return { result: params.returnByValue === false && value ? { objectId: 'selected-node' } : { value } };
    } catch (error) {
      return { exceptionDetails: { exception: { description: error.message } } };
    }
  });
  const element = () => ({
    nodeType: 1, tagName: 'SELECT', ownerDocument: document, isConnected: true,
    innerText: 'selected element', textContent: 'selected element', outerHTML: '<select>selected element</select>',
    getAttribute() { return null; }, options: [{ value: 'next', label: 'Next' }],
    dispatchEvent(event) { state.events.push(event.type); },
  });
  return { ...f, state, element };
}

test('ambiguous select and upload locators fail before mutating either matched element', async () => {
  const f = domFixture();
  try {
    f.state.matched = [f.element(), f.element()];
    await assert.rejects(f.page.selectOption('select', 'next'), /LOCATOR_AMBIGUOUS/);
    const file = path.join(f.root, 'upload.txt'); fs.writeFileSync(file, 'fixture');
    await assert.rejects(f.page.setInputFiles('input[type=file]', file), /LOCATOR_AMBIGUOUS/);
    assert.equal(f.state.events.length, 0);
    assert.equal(f.pageTransport.calls.some(({ method }) => method === 'DOM.requestNode' || method === 'DOM.setFileInputFiles'), false);
  } finally { f.close(); }
});

test('numeric reference zero remains element-scoped for both text and html', async () => {
  const f = domFixture();
  try {
    f.state.matched = [f.element()];
    await f.page.eval('window.__rawSnapshotStateV1.refs.set(0, document.querySelectorAll("select")[0]); true');
    assert.equal(await f.page.text(0), 'selected element');
    assert.equal(await f.page.html(0), '<select>selected element</select>');
    assert.equal(await f.page.text(), 'entire document');
  } finally { f.close(); }
});

test('waitForSelector accepts timeoutMs and gives it precedence over timeout', async () => {
  const f = domFixture();
  try {
    const began = Date.now();
    await assert.rejects(f.page.waitForSelector('#absent', { timeoutMs: 30, timeout: 400 }), /timed out waiting/);
    assert.ok(Date.now() - began < 250, 'timeoutMs must bound the compatibility API');
  } finally { f.close(); }
});

test('navigation deadline covers its callback and releases listeners without a load', async () => {
  const f = fixture();
  try {
    const baseline = f.pageTransport.count('Page.frameNavigated');
    await assert.rejects(f.page.waitForNavigation(() => new Promise(() => {}), {timeoutMs: 30}), {code:'DEADLINE_EXCEEDED'});
    assert.equal(f.pageTransport.count('Page.frameNavigated'), baseline);
    assert.equal(f.pageTransport.count('Page.loadEventFired'), 0);
    assert.equal(f.pageTransport.count('Page.navigatedWithinDocument'), 0);
    await assert.rejects(f.page.waitForNavigation(async () => {
      f.pageTransport.emit('Page.navigatedWithinDocument', {frameId:'child-frame'});
      f.pageTransport.emit('Page.frameNavigated', {frame: {id:'child-frame', parentId:'main-frame'}});
      f.pageTransport.emit('Page.loadEventFired', {});
    }, {timeoutMs: 30}), {code:'DEADLINE_EXCEEDED'});
    const value = await f.page.waitForNavigation(async () => {
      f.pageTransport.emit('Page.navigatedWithinDocument', {frameId:'main-frame', url:'https://fixture.local/#receipt'});
      return 'navigated';
    }, {timeoutMs: 300});
    assert.equal(value, 'navigated');
    assert.equal(f.pageTransport.count('Page.loadEventFired'), 0);
  } finally { f.close(); }
});
