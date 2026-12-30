import "./_setup.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const extensionDir = path.resolve(import.meta.dirname, "../edge-bridge/extension");
const coreSource = fs.readFileSync(path.join(extensionDir, "bridge-core.js"), "utf8");
const workerSource = fs.readFileSync(path.join(extensionDir, "service-worker.js"), "utf8");
const plain = (value) => JSON.parse(JSON.stringify(value));
const turn = () => new Promise((resolve) => setImmediate(resolve));
function event() {
  const listeners = [];
  return { addListener: (fn) => listeners.push(fn), emit: (...args) => Promise.all(listeners.map((fn) => fn(...args))) };
}

function world(withWorker = false, options = {}) {
  const tabs = [
    { id: 11, windowId: 1, url: "https://one.invalid/", title: "one", active: true },
    { id: 21, windowId: 1, url: "https://two.invalid/", title: "two", active: false },
  ];
  const calls = { attach: [], detach: [], commands: [], ports: [], fetches: [] };
  const sessionState = {};
  const chrome = {
    tabs: {
      query: async () => tabs.map((tab) => ({ ...tab })),
      get: async (id) => {
        const tab = tabs.find((item) => item.id === Number(id));
        if (!tab) throw new Error("missing test tab");
        return { ...tab };
      },
      onCreated: event(), onUpdated: event(), onRemoved: event(),
    },
    debugger: {
      attach: async ({ tabId }) => { calls.attach.push(tabId); },
      detach: async ({ tabId }) => { calls.detach.push(tabId); },
      sendCommand: async ({ tabId }, method) => { calls.commands.push({ tabId, method }); return { method }; },
      onEvent: event(), onDetach: event(),
    },
    downloads: {
      onCreated: event(), onChanged: event(),
      search: async ({ id }) => [{ id, state: "complete", filename: "test.txt" }],
    },
    alarms: { create() {}, onAlarm: event() },
    storage: { local: {
      get(defaults, callback) {
        if (options.storageGet) return options.storageGet(defaults, callback);
        const state = { ...defaults, profileId: "test-profile" };
        if (callback) callback(state);
        else return Promise.resolve(state);
      },
      set: options.storageSet || (async () => {}),
    } },
    runtime: {
      id: "test-extension", getManifest: () => ({ version: "test" }),
      onMessage: event(), onInstalled: event(), onStartup: event(),
      connectNative() {
        const port = { onMessage: event(), onDisconnect: event(), messages: [], disconnect() {}, postMessage(message) { this.messages.push(plain(message)); } };
        calls.ports.push(port);
        return port;
      },
    },
  };
  if (options.session) chrome.storage.session = {
    get: options.sessionGet || (async () => ({ ...sessionState })),
    set: options.sessionSet || (async (value) => { Object.assign(sessionState, plain(value)); }),
  };
  const context = vm.createContext({
    chrome,
    navigator: { userAgent: "Mock Chrome" },
    crypto: { randomUUID: () => "test-profile" },
    fetch: async (url) => { calls.fetches.push(url); throw new Error("network must not be used for identity"); },
    setTimeout: (fn, ms) => {
      const timer = setTimeout(fn, options.fastDeadlines && ms === 2500 ? 15 : ms);
      // Short renderer-stability waits are part of the pending request. Only
      // background reconnect/maintenance deadlines should let this fixture exit.
      if (ms > 50) timer.unref();
      return timer;
    },
    clearTimeout, AbortController,
  });
  vm.runInContext(coreSource, context);
  let bridge;
  if (withWorker) {
    context.importScripts = () => {};
    vm.runInContext(workerSource, context);
    bridge = vm.runInContext("bridge", context);
  } else bridge = context.RawEdgeBridgeCore.createBridgeExecutor(chrome);
  return { chrome, calls, context, bridge, tabs, sessionState };
}

const browser = (bridge, clientId, method, params = {}, extra = {}) =>
  bridge.execute({ op: "browserCdp", payload: { clientId, method, params, ...extra } });

test("Client lifecycle: same-tab leases share attachment, foreign session reuse is refused, and detach only releases its caller", async () => {
  const { bridge, calls } = world();
  const attached = await browser(bridge, "A", "Target.attachToTarget", { targetId: "11" });
  await assert.rejects(browser(bridge, "B", "Runtime.evaluate", { expression: "1" }, { sessionId: attached.sessionId }), /not attached to this client/);
  await browser(bridge, "B", "Target.attachToTarget", { targetId: "11" });
  assert.deepEqual(calls.attach, [11]);
  assert.deepEqual(plain(bridge.attachedClientIds(11)).sort(), ["A", "B"]);
  await browser(bridge, "B", "Runtime.evaluate", { expression: "1" }, { sessionId: attached.sessionId });
  await browser(bridge, "B", "Target.detachFromTarget", { sessionId: attached.sessionId });
  assert.deepEqual(calls.detach, []);
  assert.deepEqual(plain(bridge.attachedClientIds(11)), ["A"]);
  await assert.rejects(browser(bridge, "B", "Runtime.evaluate", {}, { sessionId: attached.sessionId }), /not attached to this client/);
  await bridge.execute({ op: "releaseClient", payload: { clientId: "A" } });
  assert.deepEqual(calls.detach, [11]);
  assert.equal(bridge.isAttached(11), false);
  await bridge.execute({ op: "releaseClient", payload: { clientId: "A" } });
  assert.deepEqual(calls.detach, [11]);
});

test("Client lifecycle: discover/auto-attach flags are independent and disabling auto keeps explicit leases", async () => {
  const { bridge, calls } = world();
  await browser(bridge, "A", "Target.setDiscoverTargets", { discover: true });
  await browser(bridge, "B", "Target.setDiscoverTargets", { discover: true });
  await browser(bridge, "B", "Target.setDiscoverTargets", { discover: false });
  assert.deepEqual(plain(bridge.discoverClientIds()), ["A"]);
  await browser(bridge, "A", "Target.setAutoAttach", { autoAttach: true });
  await browser(bridge, "B", "Target.setAutoAttach", { autoAttach: true });
  await bridge.ensureAttached(11, "A", "auto");
  await bridge.ensureAttached(11, "B", "auto");
  await browser(bridge, "B", "Target.attachToTarget", { targetId: "11" });
  await browser(bridge, "A", "Target.setAutoAttach", { autoAttach: false });
  assert.deepEqual(plain(bridge.autoAttachClientIds()), ["B"]);
  assert.deepEqual(plain(bridge.attachedClientIds(11)), ["B"]);
  assert.deepEqual(calls.detach, []);
  await browser(bridge, "B", "Target.setAutoAttach", { autoAttach: false });
  assert.deepEqual(plain(bridge.attachedClientIds(11)), ["B"], "explicit attachment survives disabling auto-attach");
  await bridge.releaseAllClients();
  assert.deepEqual(calls.detach, [11]);
  assert.deepEqual(plain(bridge.discoverClientIds()), []);
  assert.deepEqual(plain(bridge.autoAttachClientIds()), []);
});

test("Client lifecycle: disconnect during pending attach cannot resurrect a released client or detach the next owner", async () => {
  const { bridge, calls, chrome } = world();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let started;
  const attaching = new Promise((resolve) => { started = resolve; });
  chrome.debugger.attach = async ({ tabId }) => { calls.attach.push(tabId); started(); await gate; };
  const a = bridge.execute({ op: "cdp", payload: { clientId: "A", tabId: 11, method: "Page.enable" } });
  const rejection = assert.rejects(a, /released while attaching/);
  await attaching;
  const gone = bridge.releaseClient("A");
  const b = bridge.execute({ op: "cdp", payload: { clientId: "B", tabId: 11, method: "Page.enable" } });
  release();
  await Promise.all([rejection, gone, b]);
  assert.deepEqual(calls.attach, [11, 11]);
  assert.deepEqual(calls.detach, [11]);
  assert.deepEqual(plain(bridge.attachedClientIds(11)), ["B"]);
  assert.deepEqual(calls.commands, [{ tabId: 11, method: "Page.enable" }]);
  await bridge.releaseAllClients();
});

test("Worker lifecycle: replay, new tabs, generic events and downloads are scoped, and native disconnect releases all leases", async () => {
  const { bridge, chrome, calls, context, tabs } = world(true);
  await turn();
  const port = calls.ports[0];
  let next = 0;
  const invoke = async (clientId, method, params) => {
    const requestId = "request-" + (++next);
    await context.handleNativeMessage({ kind: "request", requestId, op: "browserCdp", payload: { clientId, method, params } }, port);
    const response = port.messages.find((message) => message.requestId === requestId && message.kind === "response");
    assert.equal(response?.ok, true, JSON.stringify(response));
  };
  await invoke("A", "Target.setDiscoverTargets", { discover: true });
  await invoke("B", "Target.setDiscoverTargets", { discover: true });
  let replay = port.messages.filter((message) => message.method === "Target.targetCreated");
  assert.deepEqual(replay.map((message) => message.clientId), ["A", "A", "B", "B"]);
  await invoke("B", "Target.setDiscoverTargets", { discover: false });
  await invoke("A", "Target.setAutoAttach", { autoAttach: true });
  const attachedReplay = port.messages.filter((message) => message.method === "Target.attachedToTarget");
  assert.deepEqual(attachedReplay.map((message) => message.clientId), ["A", "A"]);
  port.messages.length = 0;
  const newTab = { id: 33, windowId: 1, url: "https://new.invalid/" };
  tabs.push(newTab);
  await chrome.tabs.onCreated.emit(newTab);
  const created = port.messages.find((message) => message.method === "Target.targetCreated");
  assert.deepEqual(created.clientIds, ["A"]);
  assert.equal(port.messages.find((message) => message.method === "Target.attachedToTarget").clientId, "A");
  await bridge.execute({ op: "cdp", payload: { clientId: "page-C", tabId: 11, method: "Page.enable" } });
  port.messages.length = 0;
  await chrome.debugger.onEvent.emit({ tabId: 11 }, "Runtime.consoleAPICalled", { type: "log" });
  assert.deepEqual(port.messages[0].clientIds.sort(), ["A", "page-C"]);
  await invoke("A", "Target.setAutoAttach", { autoAttach: false });
  assert.deepEqual(plain(bridge.attachedClientIds(11)), ["page-C"]);
  await invoke("B", "Browser.setDownloadBehavior", { behavior: "default", eventsEnabled: true });
  port.messages.length = 0;
  await chrome.downloads.onCreated.emit({ id: 1, url: "https://download.invalid/test" });
  assert.deepEqual(port.messages[0].clientIds, ["B"]);
  await port.onDisconnect.emit();
  await turn(); await turn();
  assert.deepEqual(plain(bridge.discoverClientIds()), []);
  assert.deepEqual(plain(bridge.attachedClientIds(11)), []);
  assert.equal(bridge.isAttached(11), false);
  assert.ok(calls.detach.includes(11));
  const before = calls.attach.length;
  await chrome.tabs.onCreated.emit({ id: 44, windowId: 1, url: "https://after.invalid/" });
  assert.equal(calls.attach.length, before);
});

function statusOf(chrome) {
  return messageOf(chrome, { type: "raw-status" });
}
function messageOf(chrome, message) {
  return new Promise((resolve) => { void chrome.runtime.onMessage.emit(message, {}, resolve); });
}

test("Worker readiness: identity stays local, native liveness is not readiness, and hello acknowledgement is capability checked", async () => {
  const { chrome, calls, context } = world(true);
  await turn(); await turn();
  const port = calls.ports[0];
  const hello = port.messages.find((message) => message.kind === "hello");
  assert.deepEqual(hello.capabilities, ["client-lifecycle-v1"]);
  assert.equal(hello.email, undefined);
  assert.deepEqual(calls.fetches, []);
  const waiting = await statusOf(chrome);
  assert.equal(waiting.nativeConnected, true);
  assert.equal(waiting.helloSent, true);
  assert.equal(waiting.hostReady, null);
  assert.equal(waiting.debuggerReady, null);
  await context.handleNativeMessage({ kind: "helloAck", ready: true, protocolVersion: "1", bridgeEpoch: "test-epoch", profileId: "test-profile" }, port);
  assert.equal((await statusOf(chrome)).code, "CAPABILITY_UNSUPPORTED");
  await context.handleNativeMessage({ kind: "helloAck", ready: true, protocolVersion: "1", bridgeEpoch: "test-epoch", profileId: "test-profile", capabilities: ["client-lifecycle-v1"] }, port);
  assert.equal((await statusOf(chrome)).hostReady, true);
  assert.equal((await statusOf(chrome)).code, "READY");
  await context.handleNativeMessage({ kind: "helloAck", ready: true, protocolVersion: "1", bridgeEpoch: "test-epoch", profileId: "another-profile", capabilities: ["client-lifecycle-v1"] }, port);
  assert.equal((await statusOf(chrome)).code, "PROFILE_MISMATCH");
  await port.onDisconnect.emit();
  assert.equal((await statusOf(chrome)).hostReady, null);
  assert.equal((await statusOf(chrome)).nativeConnected, false);
  await context.handleNativeMessage({ kind: "request", requestId: "late", op: "cdp", payload: { clientId: "old", tabId: 11, method: "Page.enable" } }, port);
  assert.deepEqual(calls.commands, [], "departed native-port messages must not resurrect client leases");
});

test("Worker identity storage has a deadline and failed pause persistence has an actionable result", async () => {
  const { chrome, calls } = world(true, {
    fastDeadlines: true,
    storageGet: (defaults) => "paused" in defaults ? Promise.resolve({ paused: false }) : new Promise(() => {}),
    storageSet: async () => { throw new Error("storage denied"); },
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  const state = await statusOf(chrome);
  assert.equal(state.code, "PROFILE_UNRESOLVED");
  assert.equal(state.helloSent, false);
  assert.equal(calls.ports[0].messages.some((message) => message.kind === "hello"), false);
  const result = await new Promise((resolve) => { void chrome.runtime.onMessage.emit({ type: "raw-disconnect" }, {}, resolve); });
  assert.equal(result.ok, false);
  assert.equal(result.code, "STORAGE_UNAVAILABLE");
  assert.equal(result.paused, true);
  assert.equal((await statusOf(chrome)).code, "PAUSED");
});

test("Worker local alias validates the schema, supports Unicode and clearing, and never changes profile or uses network", async () => {
  const writes = [];
  const { chrome, calls } = world(true, { storageSet: async (value) => { writes.push(plain(value)); } });
  await turn(); await turn();
  const alias = "🦊".repeat(32);
  assert.deepEqual(plain(await messageOf(chrome, { type: "raw-set-alias", alias: "  " + alias + "  " })), { ok: true, alias });
  assert.equal((await statusOf(chrome)).profileAlias, alias);
  for (const invalid of [
    { alias: 3 }, { alias: null }, {}, { alias: "🦊".repeat(33) },
    { alias: "bad\nalias" }, { alias: "bad\u0085alias" }, { alias: "bad\u2028alias" }, { alias: "fine", profileId: "other" },
  ]) {
    const result = await messageOf(chrome, { type: "raw-set-alias", ...invalid });
    assert.equal(result.ok, false);
    assert.equal(result.code, "INVALID_ALIAS");
  }
  assert.equal(writes.length, 1, "invalid requests must not write storage");
  assert.deepEqual(plain(await messageOf(chrome, { type: "raw-set-alias", alias: "   " })), { ok: true, alias: "" });
  assert.deepEqual(writes, [{ profileAlias: alias }, { profileAlias: "" }]);
  assert.equal((await statusOf(chrome)).profileId, "test-profile");
  assert.equal(calls.ports.length, 1);
  assert.deepEqual(calls.fetches, []);
});

test("Worker alias saves serialize through an unconfirmed timeout, and late writes cannot overtake newer requests", async () => {
  const writes = [], releases = [];
  const { chrome } = world(true, {
    fastDeadlines: true,
    storageSet: (value) => new Promise((resolve) => { writes.push(plain(value)); releases.push(resolve); }),
  });
  await turn(); await turn();
  const first = messageOf(chrome, { type: "raw-set-alias", alias: "first" });
  await new Promise((resolve) => setTimeout(resolve, 30));
  const timeout = await first;
  assert.equal(timeout.ok, false);
  assert.equal(timeout.code, "STORAGE_UNAVAILABLE");
  assert.equal(timeout.unknown, true);
  assert.equal((await statusOf(chrome)).profileAlias, "");
  const second = messageOf(chrome, { type: "raw-set-alias", alias: "second" });
  await turn();
  assert.deepEqual(writes, [{ profileAlias: "first" }]);
  releases[0](); await turn();
  assert.deepEqual(writes, [{ profileAlias: "first" }, { profileAlias: "second" }]);
  releases[1]();
  assert.deepEqual(plain(await second), { ok: true, alias: "second" });
  assert.equal((await statusOf(chrome)).profileAlias, "second");
});

test("Worker alias persistence failures retain the previous alias and the queue can recover while paused", async () => {
  let denied = true;
  const { chrome, calls } = world(true, {
    storageGet: async (defaults) => ({ ...defaults, paused: true, profileId: "test-profile", profileAlias: "Original" }),
    storageSet: async () => { if (denied) throw new Error("storage denied"); },
  });
  await turn(); await turn();
  assert.equal((await statusOf(chrome)).profileAlias, "Original");
  const failure = await messageOf(chrome, { type: "raw-set-alias", alias: "Changed" });
  assert.equal(failure.ok, false);
  assert.equal(failure.code, "STORAGE_UNAVAILABLE");
  assert.equal((await statusOf(chrome)).profileAlias, "Original");
  denied = false;
  assert.equal((await messageOf(chrome, { type: "raw-set-alias", alias: "Changed" })).ok, true);
  const state = await statusOf(chrome);
  assert.equal(state.profileAlias, "Changed");
  assert.equal(state.paused, true);
  assert.equal(state.profileId, "test-profile");
  assert.equal(calls.ports.length, 0);
  assert.deepEqual(calls.fetches, []);
});

test("Worker control status counts attached connections and distinct tabs without disclosing client ids or page data", async () => {
  const { chrome, bridge, calls, tabs, context } = world(true);
  await turn(); await turn();
  const clientA = "agent-a-with-private-token-https://secret.invalid/path";
  const clientB = "agent-b-cookie=private";
  await browser(bridge, clientA, "Target.attachToTarget", {targetId:"11"});
  await browser(bridge, clientA, "Target.attachToTarget", {targetId:"21"});
  await browser(bridge, clientB, "Target.attachToTarget", {targetId:"11"});
  await browser(bridge, "discovery-only", "Target.setDiscoverTargets", {discover:true});
  const controls = plain((await statusOf(chrome)).controls);
  assert.equal(controls.available, true);
  assert.equal(controls.clientCount, 2);
  assert.equal(controls.tabCount, 2, "a shared tab is counted once");
  assert.deepEqual(controls.clients.map((client)=>client.tabCount).sort(), [1,2]);
  for (const client of controls.clients) {
    assert.match(client.sessionId, /^c[0-9a-z]+$/);
    assert.deepEqual(Object.keys(client).sort(), ["sessionId", "tabCount"]);
  }
  assert.equal(new Set(controls.clients.map((client)=>client.sessionId)).size, 2);
  assert.doesNotMatch(JSON.stringify(controls), /private|secret|cookie|token|https|one.invalid|two.invalid|discovery-only/);
  assert.deepEqual(plain((await statusOf(chrome)).controls), controls, "polling keeps local session references stable");
  const sharedSession = controls.clients.find((client)=>client.tabCount === 1).sessionId;
  await bridge.releaseClient(clientA);
  assert.deepEqual(plain((await statusOf(chrome)).controls), {available:true,clientCount:1,tabCount:1,clients:[{sessionId:sharedSession,tabCount:1}]});
  const originalTabs = plain(tabs);
  const oldPort = calls.ports[0];
  assert.equal((await messageOf(chrome, {type:"raw-disconnect"})).ok, true);
  await turn(); await turn();
  assert.deepEqual(plain((await statusOf(chrome)).controls), {available:true,clientCount:0,tabCount:0,clients:[]});
  assert.deepEqual(plain(tabs), originalTabs, "pause releases control without closing tabs");
  assert.equal(bridge.isAttached(11), false);
  assert.equal(bridge.isAttached(21), false);
  await context.handleNativeMessage({kind:"request",requestId:"after-pause",op:"cdp",payload:{clientId:clientB,tabId:11,method:"Page.enable"}}, oldPort);
  assert.deepEqual(plain((await statusOf(chrome)).controls).clients, [], "old native port cannot regain control");
  await messageOf(chrome, {type:"raw-reconnect"});
  await browser(bridge, clientB, "Target.attachToTarget", {targetId:"11"});
  const resumed = plain((await statusOf(chrome)).controls);
  assert.equal(resumed.clientCount, 1);
  assert.notEqual(resumed.clients[0].sessionId, sharedSession, "a new native lifetime gets a new local reference");
  assert.deepEqual(calls.fetches, []);
  await bridge.releaseAllClients();
});

test("Worker pause prevents pending attachment from starting a command and preserves the browser tabs", async () => {
  const { chrome, bridge, calls, tabs } = world(true);
  await turn(); await turn();
  const started = Promise.withResolvers();
  const released = Promise.withResolvers();
  chrome.debugger.attach = async ({tabId}) => {calls.attach.push(tabId);started.resolve();await released.promise;};
  const running = bridge.execute({op:"cdp",payload:{clientId:"pending-client",tabId:11,method:"Page.enable"}});
  const rejected = assert.rejects(running, /released while attaching/);
  await started.promise;
  assert.deepEqual(plain((await statusOf(chrome)).controls), {available:true,clientCount:0,tabCount:0,clients:[]});
  const before = plain(tabs);
  await messageOf(chrome, {type:"raw-disconnect"});
  released.resolve(); await rejected;
  assert.deepEqual(calls.commands, [], "the released pending attachment never dispatches its command");
  assert.deepEqual(plain(tabs), before);
  assert.deepEqual(plain((await statusOf(chrome)).controls), {available:true,clientCount:0,tabCount:0,clients:[]});
  assert.deepEqual(calls.fetches, []);
});

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}
const clickRequest = (requestId) => ({ kind: "request", requestId, op: "cdp", payload: { clientId: "cancel-client", tabId: 11, method: "Raw.click", params: { selector: "button", helpersVersion: "test" } } });
const nativeResponse = (port, requestId) => port.messages.filter((message) => message.kind === "response" && message.requestId === requestId);

test("Worker cancellation reaches pending extension input, duplicate ids do not replace it, and completed ids are cleaned up", async () => {
  const { chrome, context, calls } = world(true);
  await turn();
  const port = calls.ports[0];
  const gate = deferred(), entered = deferred();
  chrome.debugger.sendCommand = async ({ tabId }, method, params) => {
    calls.commands.push({ tabId, method });
    if (method === "Runtime.evaluate") { entered.resolve(); await gate.promise; return { result: { value: { ok: true, code: "READY", box: { x: 24, y: 18, w: 20, h: 12 }, stableKey: "fixture-button" } } }; }
    return {};
  };
  const request = clickRequest("cancel-native");
  const pending = context.handleNativeMessage(request, port);
  await entered.promise;
  await context.handleNativeMessage({ ...request, payload: { ...request.payload, method: "Runtime.enable" } }, port);
  assert.deepEqual(calls.commands.map((call) => call.method), ["Emulation.setFocusEmulationEnabled", "Runtime.evaluate"]);
  await context.handleNativeMessage({ kind: "cancel", requestId: request.requestId }, port);
  await pending;
  const responses = nativeResponse(port, request.requestId);
  assert.equal(responses.length, 1);
  assert.equal(responses[0].ok, false);
  assert.match(responses[0].error, /REQUEST_CANCELLED/);
  assert.equal(calls.commands.some((call) => call.method.startsWith("Input.")), false);
  gate.resolve(); await turn(); await turn();
  await context.handleNativeMessage({ ...request, payload: { ...request.payload, method: "Runtime.enable" } }, port);
  assert.equal(nativeResponse(port, request.requestId).length, 2);
  assert.equal(nativeResponse(port, request.requestId)[1].ok, true);
  assert.equal(calls.commands.some((call) => call.method.startsWith("Input.")), false);
});

test("Worker ignores stale-port cancel frames and still completes the current port's click", async () => {
  const { chrome, context, calls } = world(true);
  await turn();
  const port = calls.ports[0];
  const gate = deferred(), entered = deferred();
  const inputs = [];
  chrome.debugger.sendCommand = async (_target, method, params) => {
    if (method === "Runtime.evaluate") { entered.resolve(); await gate.promise; return { result: { value: { ok: true, code: "READY", box: { x: 24, y: 18, w: 20, h: 12 }, stableKey: "fixture-button" } } }; }
    if (method.startsWith("Input.")) inputs.push(params.type);
    return {};
  };
  const pending = context.handleNativeMessage(clickRequest("stale-cancel"), port);
  await entered.promise;
  await context.handleNativeMessage({ kind: "cancel", requestId: "stale-cancel" }, {});
  gate.resolve(); await pending;
  assert.equal(nativeResponse(port, "stale-cancel")[0].ok, true);
  assert.deepEqual(inputs, ["mousePressed", "mouseReleased"]);
});

test("Native disconnect aborts outstanding input and suppresses departed-port responses", async () => {
  const { bridge, chrome, context, calls } = world(true);
  await turn();
  const oldPort = calls.ports[0];
  const gate = deferred(), entered = deferred();
  const inputs = [];
  chrome.debugger.sendCommand = async (_target, method, params) => {
    if (method === "Runtime.evaluate") { entered.resolve(); await gate.promise; return { result: { value: { ok: true, code: "READY", box: { x: 24, y: 18, w: 20, h: 12 }, stableKey: "fixture-button" } } }; }
    if (method.startsWith("Input.")) inputs.push(params.type);
    return {};
  };
  const pending = context.handleNativeMessage(clickRequest("departed"), oldPort);
  await entered.promise;
  await oldPort.onDisconnect.emit(); await pending;
  gate.resolve(); await turn(); await turn();
  assert.deepEqual(inputs, []);
  assert.deepEqual(nativeResponse(oldPort, "departed"), []);
  assert.deepEqual(plain(bridge.controlSnapshot()), { clientCount: 0, tabCount: 0, clients: [] });
  context.connect(); await turn();
  const newPort = calls.ports.at(-1);
  assert.notEqual(newPort, oldPort);
  const request = clickRequest("departed");
  await context.handleNativeMessage({ ...request, payload: { ...request.payload, method: "Runtime.enable" } }, newPort);
  assert.equal(nativeResponse(newPort, "departed")[0].ok, true);
});

test("Worker trace echo validates the id, includes only opt-in duration, and also covers failures", async () => {
  const { context, calls } = world(true);
  await turn();
  const port = calls.ports[0];
  const traceId = "8d8a27e1-4ec3-42e7-865c-7dfc8d4f3202";
  const invoke = async (requestId, extra) => {
    await context.handleNativeMessage({ kind: "request", requestId, op: "listTabs", payload: { clientId: "trace-client" }, ...extra }, port);
    return nativeResponse(port, requestId)[0];
  };
  const normal = await invoke("trace-default", { traceId });
  assert.deepEqual(normal.rawTrace, { traceId });
  const timed = await invoke("trace-timed", { traceId, traceTimings: true });
  assert.deepEqual(Object.keys(timed.rawTrace).sort(), ["durationMs", "traceId"]);
  assert.equal(Number.isFinite(timed.rawTrace.durationMs), true);
  assert.ok(timed.rawTrace.durationMs >= 0);
  const failed = await invoke("trace-failed", { traceId, traceTimings: true, op: "unsupported-test-operation" });
  assert.equal(failed.ok, false);
  assert.equal(failed.rawTrace.traceId, traceId);
  assert.equal(Number.isFinite(failed.rawTrace.durationMs), true);
  assert.deepEqual((await invoke("trace-no-flag", { traceId, traceTimings: "true" })).rawTrace, { traceId });
  for (const [index, invalid] of ["", "https://private.invalid/secret", traceId + "\n", traceId.replaceAll("-", "")].entries()) {
    assert.equal((await invoke("trace-invalid-" + index, { traceId: invalid, traceTimings: true })).rawTrace, undefined);
  }
  assert.equal((await invoke("trace-none", {})).rawTrace, undefined);
});

async function maintenanceReady(state) {
  await turn(); await turn();
  const port = state.calls.ports[0];
  await state.context.handleNativeMessage({ kind: 'helloAck', ready: true, protocolVersion: '1', bridgeEpoch: 'test-epoch',
    profileId: 'test-profile', capabilities: ['client-lifecycle-v1', 'host-maintenance-retire-v1', 'maintenance-reconnect-hold-v1'] }, port);
  return port;
}
const holdMessage = (holdMs = 200) => ({ kind: 'maintenanceHold', requestId: 'a'.repeat(32),
  bridgeEpoch: 'test-epoch', profileId: 'test-profile', holdMs });

test('Worker maintenance: persists hold before ACK, fences actions and all reconnect paths, then automatically reconnects', async () => {
  let releaseStorage; const writes = [];
  const state = world(true, { session: true, sessionSet: async (value) => { writes.push(plain(value));
    if (value.rawMaintenanceHold) await new Promise((resolve) => { releaseStorage = resolve; }); } });
  const port = await maintenanceReady(state);
  assert.ok(port.messages.find((message) => message.kind === 'hello').capabilities.includes('maintenance-reconnect-hold-v1'));
  const preparing = state.context.handleNativeMessage(holdMessage(), port); await turn();
  assert.equal(port.messages.some((message) => message.kind === 'maintenanceHoldAck'), false);
  assert.equal(writes[0].rawMaintenanceHold.profileId, 'test-profile');
  await state.context.handleNativeMessage({ kind: 'request', requestId: 'blocked', op: 'listTabs' }, port);
  assert.match(port.messages.find((message) => message.requestId === 'blocked').error, /HOST_MAINTENANCE/);
  releaseStorage(); await preparing;
  assert.equal(port.messages.find((message) => message.kind === 'maintenanceHoldAck').ok, true);
  await port.onDisconnect.emit();
  await state.chrome.alarms.onAlarm.emit({ name: 'raw-bridge-keepalive' });
  await messageOf(state.chrome, { type: 'raw-reconnect' });
  assert.equal(state.calls.ports.length, 1);
  assert.equal((await statusOf(state.chrome)).code, 'HOST_MAINTENANCE');
  await new Promise((resolve) => setTimeout(resolve, 240));
  assert.equal(state.calls.ports.length, 2);
  assert.equal(writes.at(-1).rawMaintenanceHold, null);
});

test('Worker maintenance: startup storage restoration gates alarm, startup and popup reconnect before a persisted hold is read', async () => {
  let readSession;
  const state = world(true, { session: true, sessionGet: () => new Promise((resolve) => { readSession = resolve; }) });
  await turn();
  await state.chrome.alarms.onAlarm.emit({ name: 'raw-bridge-keepalive' });
  void state.chrome.runtime.onStartup.emit();
  await messageOf(state.chrome, { type: 'raw-reconnect' });
  assert.equal(state.calls.ports.length, 0, 'no native executable can load before stored hold is known');
  readSession({ rawMaintenanceHold: { requestId: 'a'.repeat(32), profileId: 'test-profile', bridgeEpoch: 'old-epoch', holdUntil: Date.now() + 120 } });
  await turn(); await turn();
  assert.equal(state.calls.ports.length, 0);
  await state.chrome.alarms.onAlarm.emit({ name: 'raw-bridge-keepalive' });
  assert.equal(state.calls.ports.length, 0);
  await new Promise((resolve) => setTimeout(resolve, 160));
  assert.equal(state.calls.ports.length, 1);
});

test('Worker maintenance: storage failure fails closed and a later reconnect retries bootstrap', async () => {
  let denied = true;
  const state = world(true, { session: true, sessionGet: async () => { if (denied) throw new Error('storage denied'); return {}; } });
  await turn(); await turn();
  assert.equal(state.calls.ports.length, 0);
  assert.equal((await statusOf(state.chrome)).code, 'STORAGE_UNAVAILABLE');
  await state.chrome.alarms.onAlarm.emit({ name: 'raw-bridge-keepalive' });
  assert.equal(state.calls.ports.length, 0);
  denied = false; await messageOf(state.chrome, { type: 'raw-reconnect' }); await turn(); await turn();
  assert.equal(state.calls.ports.length, 1);
});

test('Worker maintenance: bad identity and cancelled underlying browser mutations cannot receive an idle hold ACK', async () => {
  const state = world(true, { session: true }); const port = await maintenanceReady(state);
  for (const extra of [{ bridgeEpoch: 'wrong' }, { profileId: 'wrong' }, { holdMs: 10001 }]) {
    await state.context.handleNativeMessage({ ...holdMessage(), ...extra }, port);
    assert.equal(port.messages.at(-1).ok, false);
  }
  let finish; state.chrome.tabs.create = () => new Promise((resolve) => { finish = resolve; });
  const action = state.context.handleNativeMessage({ kind: 'request', requestId: 'cancelled', op: 'createTab', payload: { url: 'about:blank' } }, port);
  await turn(); await state.context.handleNativeMessage({ kind: 'cancel', requestId: 'cancelled' }, port); await action;
  assert.equal(state.bridge.maintenanceIdle(), false);
  await state.context.handleNativeMessage(holdMessage(), port);
  assert.equal(port.messages.at(-1).code, 'INSTALL_BUSY');
  finish({ id: 99, url: 'about:blank' }); await turn();
  await state.context.handleNativeMessage(holdMessage(), port);
  assert.equal(port.messages.at(-1).ok, true);
  await state.context.handleNativeMessage({ ...holdMessage(), kind: 'maintenanceRelease' }, port);
  assert.equal((await statusOf(state.chrome)).maintenance, false);
});

test('Worker maintenance: an expired slow hold cannot clear a newer acknowledged persisted hold', async () => {
  let releaseFirst; const persisted = {}; const writes = [];
  const state = world(true, { session: true, sessionSet: async (value) => {
    writes.push(plain(value));
    if (writes.length === 1) await new Promise((resolve) => { releaseFirst = resolve; });
    Object.assign(persisted, plain(value));
  } });
  const port = await maintenanceReady(state);
  const oldHold = state.context.handleNativeMessage(holdMessage(1), port);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const nextMessage = { ...holdMessage(10000), requestId: 'b'.repeat(32) };
  const nextHold = state.context.handleNativeMessage(nextMessage, port); await turn();
  releaseFirst(); await Promise.all([oldHold, nextHold]); await turn();
  assert.equal(port.messages.find((message) => message.kind === 'maintenanceHoldAck' && message.requestId === nextMessage.requestId).ok, true);
  assert.equal(persisted.rawMaintenanceHold.requestId, nextMessage.requestId, 'a late old catch must not enqueue a clear after the new hold');
  const restarted = world(true, { session: true, sessionGet: async () => plain(persisted) });
  await turn(); await turn();
  await restarted.chrome.alarms.onAlarm.emit({ name: 'raw-bridge-keepalive' });
  assert.equal(restarted.calls.ports.length, 0, 'worker restart still observes the newer acknowledged hold');
  await state.context.handleNativeMessage({ ...nextMessage, kind: 'maintenanceRelease' }, port);
});
