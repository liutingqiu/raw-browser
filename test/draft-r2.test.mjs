import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { draftSpec } from '../test-support/draft-site.mjs';
import { recordDraftResult } from '../src/managed-draft.ts';

const plain = value => JSON.parse(JSON.stringify(value));
const turn = () => new Promise(resolve => setImmediate(resolve));
const spec = (overrides = {}) => ({ ...draftSpec('http://127.0.0.1:9200/draft/a/'), ...overrides });
const record842Spec = () => {
  const base = draftSpec('http://127.0.0.1:9200/draft/a/');
  return { ...base, expected: { ...base.expected, record: '842', item: '风物志' } };
};
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};
const confirm = (operationId, overrides = {}) => ({
  state: 'found',
  receipt: { ...spec().expected, operationId, value: '18', previousRevision: '18', revision: '19', status: 'applied', applied: true, ...overrides },
});
const rejection = (operationId) => ({
  state: 'found',
  receipt: { ...spec().expected, operationId, value: '18', previousRevision: '18', revision: '18', status: 'rejected', applied: false },
});

function fixture(hooks = {}) {
  let mono = 21;
  let wallOffset = 0;
  const FakeDate = hooks.wall ? { now: hooks.wall } : Object.assign(function (...args) { return new Date(...args); }, {
    now: () => Date.now() + wallOffset,
  });
  const actions = [];
  const timer = (fn, ms, ...args) => setTimeout(
    ms === 20 && hooks.stability ? async () => { await hooks.stability(); fn(); } : fn,
    hooks.delay?.(ms) ?? ms,
    ...args,
  );
  const ctx = vm.createContext({
    URL, TextEncoder, crypto: webcrypto, Date: FakeDate,
    performance: { now: () => mono }, setTimeout: timer, clearTimeout,
  });
  for (const file of ['draft-contract', 'draft-page', 'draft-proof', 'draft-pending', 'draft-control', 'bridge-core']) {
    vm.runInContext(fs.readFileSync(new URL('../edge-bridge/extension/' + file + '.js', import.meta.url), 'utf8'), ctx);
  }
  const site = new Map();
  const state = tab => {
    if (!site.has(tab)) site.set(tab, { documentId: 'doc-' + tab, operationId: webcrypto.randomUUID(), point: { x: 55, y: 22, width: 31, height: 19 } });
    return site.get(tab);
  };
  const storage = hooks.storage ?? {};
  const chrome = {
    storage: {
      session: {
        get: async key => {
          await hooks.storageRead?.(key);
          const keys = Array.isArray(key) ? key : [key];
          return Object.fromEntries(keys.map(k => [k, structuredClone(storage[k])]));
        },
        set: async values => {
          await hooks.storageWrite?.(values);
          Object.assign(storage, structuredClone(values));
        },
      },
    },
    tabs: {
      get: async id => ({ id, windowId: 1, url: 'http://127.0.0.1:9200/draft/a/', active: false }),
      query: async () => [],
    },
    debugger: {
      attach: async () => {}, detach: async () => {},
      sendCommand: async ({ tabId }, method, params) => {
        if (method === 'Runtime.evaluate') {
          return { result: { value: { url: 'http://127.0.0.1:9200/draft/a/', text: hooks.pageText ?? 'Ready', controls: [], timeOrigin: 1 } } };
        }
        actions.push([tabId, method, params?.type ?? params?.enabled]);
        await hooks.command?.(method, params, tabId);
        return {};
      },
    },
    scripting: {
      executeScript: async ({ func, args, target, world }) => {
        const tab = target.tabId, model = state(tab);
        if (func !== ctx.RawDraftPage) return [];
        assert.equal(world, 'ISOLATED');
        if (target.documentIds && target.documentIds[0] !== model.documentId) throw Error('stale main frame');
        const step = args[0].step;
        actions.push([tab, step]);
        const over = await hooks.script?.(step, model, tab, args[0]);
        const result = over ?? (step === 'clear' ? { ok: true, cleared: true } : step === 'lookup' ? { state: 'absent' }
          : { ok: true, identity: 'matched', operationId: model.operationId, point: model.point, preExisting: false });
        return [{ frameId: 0, documentId: model.documentId, result }];
      },
    },
  };
  const bridge = ctx.RawEdgeBridgeCore.createBridgeExecutor(chrome);
  bridge.setDraftAvailability(true);
  if (hooks.persistControls) bridge.setControlPersistence(hooks.persistControls);
  const run = async (clientId, tabId, params, signal) => plain(await bridge.execute({ op: 'cdp', payload: { clientId, tabId, method: 'Raw.managedDraft', params } }, { signal }));
  const browser = (clientId, method, params = {}) => bridge.execute({ op: 'browserCdp', payload: { clientId, method, params } });
  const handle = (clientId, tabId) => ({
    bind: (s = spec()) => run(clientId, tabId, { version: 1, step: 'bind', spec: s }),
    reconcile: (s = spec(), relatedOperationId) => run(clientId, tabId, { version: 1, step: 'reconcile', spec: s, ...(relatedOperationId ? { relatedOperationId } : {}) }),
    step: (contextId, step, signal) => run(clientId, tabId, { version: 1, step, contextId }, signal),
  });
  return {
    bridge, storage, actions, state, browser, handle,
    advance: ms => { mono += ms; },
    jumpWall: ms => { wallOffset += ms; },
    first: handle('a', 11), second: handle('b', 12), third: handle('b', 13),
    inputs: () => actions.filter(x => x[1] === 'Input.dispatchMouseEvent').map(x => x[2]),
  };
}

function workerWorld(t, sessionState = {}, hooks = {}) {
  const timers = new Set(), ports = [];
  const event = () => {
    const listeners = [];
    return { addListener(fn) { listeners.push(fn); }, emit: (...args) => Promise.all(listeners.map(fn => fn(...args))) };
  };
  const site = new Map();
  const state = tab => {
    if (!site.has(tab)) site.set(tab, { documentId: 'doc-' + tab, operationId: webcrypto.randomUUID(), point: { x: 55, y: 22, width: 31, height: 19 } });
    return site.get(tab);
  };
  const chrome = {
    tabs: {
      get: async id => ({ id, windowId: 1, active: false, url: 'http://127.0.0.1:9200/draft/a/' }),
      query: async () => [],
      onCreated: event(), onUpdated: event(), onRemoved: event(),
    },
    debugger: {
      attach: async () => {}, detach: async () => {},
      sendCommand: async ({ tabId }, method, params) => {
        if (method === 'Runtime.evaluate') {
          return { result: { value: { url: 'http://127.0.0.1:9200/draft/a/', text: 'Ready', controls: [], timeOrigin: 1 } } };
        }
        await hooks.command?.(method, params, tabId);
        return {};
      },
      onEvent: event(), onDetach: event(),
    },
    downloads: { onCreated: event(), onChanged: event() },
    alarms: { create() {}, onAlarm: event() },
    storage: {
      local: { get: async defaults => ({ ...defaults, profileId: 'test-profile' }), set: async () => {} },
      session: {
        get: async keys => {
          await hooks.get?.(keys);
          const stored = plain(sessionState);
          if (typeof keys === 'string') return { [keys]: stored[keys] };
          if (Array.isArray(keys)) return Object.fromEntries(keys.map(k => [k, stored[k]]));
          return stored;
        },
        set: async value => {
          await hooks.set?.(plain(value));
          Object.assign(sessionState, plain(value));
        },
      },
    },
    scripting: {
      executeScript: async ({ args, target, world }) => {
        assert.equal(world, 'ISOLATED');
        const model = state(target.tabId);
        const step = args[0].step;
        const over = await hooks.script?.(step, model, target.tabId, args[0]);
        const result = over ?? (step === 'clear' ? { ok: true, cleared: true } : step === 'lookup' ? { state: 'absent' }
          : { ok: true, identity: 'matched', operationId: model.operationId, point: model.point, preExisting: false });
        return [{ frameId: 0, documentId: model.documentId, result }];
      },
    },
    runtime: {
      id: 'test-extension', getManifest: () => ({ version: '0.9.2' }),
      onMessage: event(), onInstalled: event(), onStartup: event(),
      connectNative() {
        const port = { onMessage: event(), onDisconnect: event(), messages: [], disconnect() {}, postMessage(message) { this.messages.push(plain(message)); } };
        ports.push(port); return port;
      },
    },
  };
  const context = vm.createContext({
    chrome, crypto: webcrypto, URL, TextEncoder, performance: { now: () => Date.now() },
    navigator: { userAgent: 'Mock Chrome' }, importScripts() {}, AbortController,
    setTimeout(fn, ms) { const timer = setTimeout(fn, ms === 2500 ? 40 : ms); timers.add(timer); return timer; },
    clearTimeout(timer) { clearTimeout(timer); timers.delete(timer); },
  });
  t.after(() => { for (const timer of timers) clearTimeout(timer); });
  for (const file of ['draft-contract', 'draft-page', 'draft-proof', 'draft-pending', 'draft-control', 'bridge-core', 'service-worker']) {
    vm.runInContext(fs.readFileSync(new URL('../edge-bridge/extension/' + file + '.js', import.meta.url), 'utf8'), context);
  }
  const bridge = vm.runInContext('bridge', context);
  const run = async (clientId, tabId, params) => plain(await bridge.execute({ op: 'cdp', payload: { clientId, tabId, method: 'Raw.managedDraft', params } }));
  const browser = (clientId, method, params = {}) => bridge.execute({ op: 'browserCdp', payload: { clientId, method, params } });
  const ready = async (epoch = 'epoch-1') => {
    await turn();
    ports[0].onMessage.emit({ kind: 'helloAck', ready: true, protocolVersion: '1', profileId: 'test-profile', bridgeEpoch: epoch, capabilities: ['client-lifecycle-v1', 'managed-draft-v1'] });
    await turn();
  };
  return { bridge, chrome, context, ports, run, browser, ready, sessionState, state };
}

function pageHarness() {
  const listeners = new Map();
  const makeBox = (x, y, w, h) => ({ x, y, left: x, top: y, right: x + w, bottom: y + h, width: w, height: h });
  const makeNode = (tag, attrs = {}) => ({
    tagName: tag, innerText: '', textContent: '', value: '', children: [], childNodes: [],
    parentElement: null, hidden: false, inert: false, type: '', readOnly: false, maxLength: -1,
    href: '', labels: [], scrollLeft: 0, scrollTop: 0, style: {},
    ...attrs,
    hasAttribute(name) { return Object.hasOwn(this.attrs ?? {}, name); },
    getAttribute(name) { return this.attrs?.[name] ?? null; },
    matches(sel) {
      if (sel === ':disabled') return this.disabled === true;
      return false;
    },
    closest() { return null; },
    contains(other) { return other === this; },
    dispatchEvent() { return true; },
    getBoundingClientRect() { return this.box ?? makeBox(10, 10, 60, 24); },
  });
  class FakeInput {}
  class FakeButton {}
  class FakeAnchor {}
  class FakeInputEvent { constructor(type, init = {}) { this.type = type; Object.assign(this, init); } }
  const field = makeNode('INPUT', { type: 'text', value: '12', box: makeBox(20, 40, 80, 24) });
  Object.setPrototypeOf(field, FakeInput.prototype);
  const labelText = { nodeType: 3, data: '册数' };
  const label = makeNode('LABEL', { innerText: '册数', control: field, children: [field], childNodes: [labelText], box: makeBox(10, 200, 40, 24) });
  field.labels = [label];
  const button = makeNode('BUTTON', { type: 'button', innerText: '保存草稿', textContent: '保存草稿', box: makeBox(120, 40, 80, 24) });
  Object.setPrototypeOf(button, FakeButton.prototype);
  const operationId = webcrypto.randomUUID();
  const receiptHref = 'http://127.0.0.1:9200/draft/a/receipts/' + operationId;
  const anchorNodes = {};
  const s = spec();
  let ay = 10;
  for (const [k, v] of Object.entries(s.expected)) {
    anchorNodes[s.anchors[k]] = makeNode('DIV', { innerText: v, textContent: v, box: makeBox(10, ay, 80, 20) });
    ay += 24;
  }
  const fieldY = ay + 10;
  field.box = makeBox(60, fieldY, 80, 24);
  button.box = makeBox(160, fieldY, 80, 24);
  label.box = makeBox(10, fieldY, 40, 24);
  const requestNode = makeNode('DIV', { innerText: operationId, textContent: operationId, box: makeBox(10, fieldY + 34, 180, 20) });
  const receiptNode = makeNode('A', { innerText: '核对', textContent: '核对', href: receiptHref, box: makeBox(10, fieldY + 64, 120, 20) });
  Object.setPrototypeOf(receiptNode, FakeAnchor.prototype);
  const bySel = { ...anchorNodes, '#quantity': field, '#save': button, '#operation': requestNode, '#receipt': receiptNode };
  const doc = {
    readyState: 'complete', visibilityState: 'visible', activeElement: null,
    scrollingElement: { scrollLeft: 0, scrollTop: 0 },
    hasFocus: () => true,
    getSelection: () => ({ isCollapsed: true }),
    querySelectorAll: sel => (bySel[sel] ? [bySel[sel]] : []),
    elementFromPoint: (x, y) => {
      for (const n of [...Object.values(bySel), label]) {
        const b = n.getBoundingClientRect();
        if (x >= b.left && x <= b.right && y >= b.top && y <= b.bottom) return n;
      }
      return null;
    },
    createRange: () => ({
      node: null,
      selectNodeContents(n) { this.node = n; },
      getClientRects() { return [this.node === labelText ? label.getBoundingClientRect() : (this.node?.getBoundingClientRect?.() ?? makeBox(10, 10, 40, 16))]; },
    }),
  };
  const win = {
    innerWidth: 1024, innerHeight: 768,
    addEventListener(name, fn, opts) {
      const list = listeners.get(name) ?? [];
      list.push({ fn, opts });
      listeners.set(name, list);
      opts?.signal?.addEventListener?.('abort', () => {
        const current = listeners.get(name) ?? [];
        listeners.set(name, current.filter(x => x.fn !== fn));
      }, { once: true });
    },
  };
  win.top = win;
  const ctx = vm.createContext({
    window: win, document: doc, location: { origin: s.origin, href: 'http://127.0.0.1:9200/draft/a/' },
    innerWidth: 1024, innerHeight: 768,
    HTMLInputElement: FakeInput, HTMLButtonElement: FakeButton, HTMLAnchorElement: FakeAnchor,
    InputEvent: FakeInputEvent, Node: { TEXT_NODE: 3 },
    MutationObserver: class { observe() {} disconnect() {} },
    getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1', fontSize: '14px', color: 'rgb(0, 0, 0)' }),
    performance: { now: () => 100 }, Date, AbortController, setTimeout, clearTimeout,
  });
  vm.runInContext(fs.readFileSync(new URL('../edge-bridge/extension/draft-page.js', import.meta.url), 'utf8'), ctx);
  const run = (step, over = {}) => ctx.RawDraftPage({ step, spec: s, watchId: 'w', ttlMs: 5000, wallStart: Date.now() - 1000, wallEnd: Date.now() + 5000, ...over });
  const dispatch = (name, event = {}) => {
    for (const item of [...(listeners.get(name) ?? [])]) item.fn({ type: name, target: doc, ...event });
  };
  return { win, doc, button, field, run, dispatch, listeners };
}

for (const [name, targetKind] of [
  ['blur', 'window'], ['resume', 'document'], ['keyup', 'document'],
  ['touchmove', 'document'], ['touchend', 'document'], ['touchcancel', 'document'],
  ['pointercancel', 'document'], ['dragstart', 'document'], ['drop', 'document'],
  ['paste', 'document'], ['cut', 'document'], ['contextmenu', 'document'],
]) {
  test('draft-page treats ' + name + ' during active watch as human intervention', () => {
    const h = pageHarness();
    assert.equal(h.run('bind').ok, true);
    assert.equal(h.run('prepare').ok, true);
    assert.equal(h.run('inspect').ok, true);
    h.dispatch(name, { target: targetKind === 'window' ? h.win : h.doc });
    const after = h.run('inspect');
    assert.equal(after.ok, false, name + ' should revoke prepared draft');
    assert.equal(after.reason, 'HUMAN_INTERVENTION', name);
    assert.equal(h.run('clear').cleared, true);
  });
}

test('draft-page ignores non-window element blur while still rejecting window blur', () => {
  const h = pageHarness();
  const other = { tagName: 'BUTTON', id: 'other' };
  assert.equal(h.run('bind').ok, true);
  assert.equal(h.run('prepare').ok, true);
  h.dispatch('blur', { target: other });
  assert.equal(h.run('inspect').ok, true, 'blurring another element must not falsely latch');
  h.dispatch('blur', { target: h.win });
  assert.equal(h.run('inspect').reason, 'HUMAN_INTERVENTION');
  assert.equal(h.run('clear').cleared, true);
});

for (const [phase, jump] of [
  ['before-commit', 40_000], ['before-commit', -5_000],
  ['between-press-and-release', 40_000], ['verify', 40_000],
]) {
  test('suspended monotonic clock with wall jump ' + jump + ' at ' + phase + ' fails closed', async () => {
    let jumped = false;
    const w = fixture({
      command: async (_, p) => {
        if (phase === 'between-press-and-release' && p.type === 'mousePressed' && !jumped) {
          jumped = true; w.jumpWall(jump);
        }
      },
      script: async (step, model) => {
        if (phase === 'verify' && step === 'lookup' && model && jumped === false && w.inputs().length === 2) {
          jumped = true; w.jumpWall(jump);
          return confirm(model.operationId);
        }
      },
    });
    const b = await w.first.bind();
    await w.first.step(b.contextId, 'prepare');
    if (phase === 'before-commit') {
      w.jumpWall(jump);
      const r = await w.first.step(b.contextId, 'commit');
      assert.equal(r.dispatch, 'not_dispatched');
      assert.equal(r.reason, 'EXPIRED');
      assert.deepEqual(w.inputs(), []);
    } else {
      const r = await w.first.step(b.contextId, 'commit');
      assert.equal(r.outcome, 'unknown');
      assert.equal(r.reason, 'EXPIRED');
      assert.deepEqual(w.inputs(), ['mousePressed', 'mouseReleased'], 'matching release must finish even after wall expiry');
      assert.equal(w.storage.rawDraftPending.length, 1);
      assert.equal(w.storage.rawDraftPending[0][4], 'pending');
    }
    await w.bridge.releaseAllClients();
  });
}

test('tab pause while mousePressed is in-flight fences resume, keeps business lease and finishes matching release', async () => {
  const gate = deferred();
  const pressStarted = deferred();
  const w = fixture({
    command: async (_, p) => {
      if (p.type === 'mousePressed') { pressStarted.resolve(); await gate.promise; }
    },
  });
  const b = await w.first.bind();
  await w.first.step(b.contextId, 'prepare');
  const commit = w.first.step(b.contextId, 'commit');
  await pressStarted.promise;
  const paused = await w.browser('human', 'Raw.pause', { tabId: 11, scope: 'tab', reason: 'takeover' });
  assert.equal(paused.paused, true);
  assert.equal(paused.sideEffectUnknown, true);
  await assert.rejects(w.browser('human', 'Raw.controlState', { tabId: 11, resumeToken: paused.resumeToken, observe: true }), /HANDOFF_IN_FLIGHT/);
  const other = await w.second.bind();
  assert.equal((await w.second.step(other.contextId, 'prepare')).reason, 'RESOURCE_BUSY');
  const unrelated = await w.third.bind(record842Spec());
  assert.equal((await w.third.step(unrelated.contextId, 'prepare')).control, 'ready');
  await w.third.step(unrelated.contextId, 'release');
  gate.resolve();
  const r = await commit;
  assert.equal(r.control, 'yielded');
  assert.equal(r.reason, 'CONTROL_PAUSED');
  assert.deepEqual(w.inputs(), ['mousePressed', 'mouseReleased']);
  const other2 = await w.second.bind();
  const otherAfter = await w.second.step(other2.contextId, 'prepare');
  assert.equal(otherAfter.reason, 'OUTCOME_UNRESOLVED');
  await w.second.step(other2.contextId, 'release');
  const obs = await w.browser('human', 'Raw.controlState', { tabId: 11, resumeToken: paused.resumeToken, observe: true });
  const resumed = await w.browser('human', 'Raw.resume', { tabId: 11, resumeToken: paused.resumeToken, observationId: obs.observationId });
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.replayed, false);
  await w.bridge.releaseAllClients();
});

test('client-scoped pause isolates only the paused client and keeps unrelated client usable', async () => {
  const w = fixture();
  const a = await w.first.bind();
  await w.first.step(a.contextId, 'prepare');
  const paused = await w.browser('a', 'Raw.pause', { tabId: 11, scope: 'client' });
  assert.equal(paused.paused, true);
  const afterPause = await w.first.step(a.contextId, 'commit');
  assert.equal(afterPause.control, 'yielded');
  assert.equal(afterPause.dispatch, 'not_dispatched');
  const other = await w.third.bind(record842Spec());
  assert.equal((await w.third.step(other.contextId, 'prepare')).control, 'ready');
  await w.third.step(other.contextId, 'release');
  await w.bridge.releaseAllClients();
});

test('pause storage failure keeps pause active and blocks resume until storage recovers', async () => {
  let failStorage = true;
  const w = fixture({
    persistControls: async () => { if (failStorage) throw new Error('storage down'); },
  });
  const a = await w.first.bind();
  await w.first.step(a.contextId, 'prepare');
  const paused = await w.browser('manual', 'Raw.pause', { tabId: 11 });
  assert.equal(paused.paused, true);
  assert.equal(paused.persistence, 'unconfirmed');
  const blocked = await w.first.step(a.contextId, 'commit');
  assert.equal(blocked.control, 'yielded');
  assert.equal(blocked.dispatch, 'not_dispatched');
  const obs = await w.browser('manual', 'Raw.controlState', { tabId: 11, resumeToken: paused.resumeToken, observe: true });
  await assert.rejects(w.browser('manual', 'Raw.resume', { tabId: 11, resumeToken: paused.resumeToken, observationId: obs.observationId }), /HANDOFF_STORAGE_UNCONFIRMED/);
  failStorage = false;
  const resumed = await w.browser('manual', 'Raw.resume', { tabId: 11, resumeToken: paused.resumeToken, observationId: obs.observationId });
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.resumePersistence, 'session');
  await w.bridge.releaseAllClients();
});

for (const failOn of ['retire', 'dispute']) {
  test('draft ledger failure on ' + failOn + ' preserves honest facts, validates in caller and blocks next write', async () => {
    let confirmedOnce = false, failWrite = false;
    const w = fixture({
      storageWrite: async values => {
        if (failWrite && values.rawDraftPending) throw new Error('disk full');
      },
      script: async (step, model) => {
        if (step !== 'lookup') return undefined;
        if (w.inputs().length < 2) return { state: 'absent' };
        if (failOn === 'retire') { failWrite = true; return confirm(model.operationId); }
        if (!confirmedOnce) { confirmedOnce = true; return confirm(model.operationId); }
        failWrite = true; return rejection(model.operationId);
      },
    });
    const history = new Map();
    const bindReq = { version: 1, step: 'bind', spec: spec() };
    const b = await w.first.bind();
    assert.equal(recordDraftResult(bindReq, b, history), true);
    const p = await w.first.step(b.contextId, 'prepare');
    assert.equal(recordDraftResult({ version: 1, step: 'prepare', contextId: b.contextId }, p, history), true);
    const c = await w.first.step(b.contextId, 'commit');
    assert.equal(recordDraftResult({ version: 1, step: 'commit', contextId: b.contextId }, c, history), true);
    const final = failOn === 'retire' ? c : await w.first.step(b.contextId, 'verify');
    if (failOn === 'dispute') assert.equal(recordDraftResult({ version: 1, step: 'verify', contextId: b.contextId }, final, history), true);
    assert.equal(final.control, 'blocked');
    assert.equal(final.reason, 'DRAFT_STORAGE_UNCONFIRMED');
    assert.equal(final.outcome, failOn === 'retire' ? 'confirmed_applied' : 'unknown');
    if (failOn === 'dispute') assert.ok(final.events.some(e => e.reason === 'CONFLICTING_PROOF'));
    const next = await w.second.bind();
    assert.equal((await w.second.step(next.contextId, 'prepare')).reason, 'DRAFT_STORAGE_UNCONFIRMED');
    await w.bridge.releaseAllClients();
  });
}

test('mouseReleased timeout keeps outcome unknown, pending stored and lease held until settlement', async () => {
  const releaseGate = deferred();
  const w = fixture({
    delay: ms => ms === 1000 ? 30 : ms,
    command: async (_, p) => { if (p.type === 'mouseReleased') await releaseGate.promise; },
  });
  const b = await w.first.bind();
  await w.first.step(b.contextId, 'prepare');
  const r = await w.first.step(b.contextId, 'commit');
  assert.equal(r.dispatch, 'possibly_dispatched');
  assert.equal(r.outcome, 'unknown');
  assert.deepEqual(w.inputs(), ['mousePressed', 'mouseReleased']);
  const second = await w.second.bind();
  assert.equal((await w.second.step(second.contextId, 'prepare')).reason, 'RESOURCE_BUSY');
  releaseGate.resolve();
  await turn(); await turn();
  assert.equal(w.storage.rawDraftPending.length, 1);
  const second2 = await w.second.bind();
  assert.equal((await w.second.step(second2.contextId, 'prepare')).reason, 'OUTCOME_UNRESOLVED');
  await w.second.step(second2.contextId, 'release');
  await w.bridge.releaseAllClients();
});

test('worker restart preserves both tab pause and unresolved draft pending marker independently', async t => {
  const stored = {};
  const answers = new Map();
  const first = workerWorld(t, stored, {
    script: async (step, model, _tab, args) => step === 'lookup' ? (answers.get(args.operationId) ?? { state: 'absent' }) : undefined,
  });
  await first.ready('epoch-1');
  const b = await first.run('a', 11, { version: 1, step: 'bind', spec: spec() });
  assert.equal((await first.run('a', 11, { version: 1, step: 'prepare', contextId: b.contextId })).control, 'ready');
  const committed = await first.run('a', 11, { version: 1, step: 'commit', contextId: b.contextId });
  assert.equal(committed.outcome, 'unknown');
  const pause = await first.browser('human', 'Raw.pause', { tabId: 11, scope: 'tab' });
  assert.equal(pause.persistence, 'session');
  assert.equal(stored.rawScopedControls.length, 1);
  assert.equal(stored.rawDraftPending.length, 1);

  const second = workerWorld(t, stored, {
    script: async (step, _model, _tab, args) => step === 'lookup' ? (answers.get(args.operationId) ?? { state: 'absent' }) : undefined,
  });
  await second.ready('epoch-2');
  const pausedBind = await second.run('a', 11, { version: 1, step: 'bind', spec: spec() });
  assert.equal(pausedBind.control, 'yielded');
  assert.equal(pausedBind.reason, 'CONTROL_PAUSED');
  assert.equal(pausedBind.dispatch, 'not_dispatched');
  await assert.rejects(second.run('a', 11, { version: 1, step: 'commit', contextId: b.contextId }), /DRAFT_CONTEXT_INVALID/);
  const tab12 = await second.run('b', 12, { version: 1, step: 'bind', spec: spec() });
  assert.equal((await second.run('b', 12, { version: 1, step: 'prepare', contextId: tab12.contextId })).reason, 'OUTCOME_UNRESOLVED');
  await second.run('b', 12, { version: 1, step: 'release', contextId: tab12.contextId });
  const opId = stored.rawDraftPending[0][2];
  answers.set(opId, confirm(opId));
  const recovered = await second.run('b', 12, { version: 1, step: 'reconcile', spec: spec() });
  assert.equal(recovered.outcome, 'confirmed_applied');
  assert.equal(recovered.relatedOperationId, committed.operationId);
  assert.deepEqual(stored.rawDraftPending, []);
  assert.equal((await second.browser('human', 'Raw.controlState', { tabId: 11 })).paused, true);
});
