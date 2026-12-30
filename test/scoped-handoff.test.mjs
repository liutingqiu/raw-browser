import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { webcrypto } from "node:crypto";

const source = fs.readFileSync(new URL("../edge-bridge/extension/bridge-core.js", import.meta.url), "utf8");
const workerSource = fs.readFileSync(new URL("../edge-bridge/extension/service-worker.js", import.meta.url), "utf8");
const plain = (value) => JSON.parse(JSON.stringify(value));
const turn = () => new Promise((resolve) => setImmediate(resolve));
function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function world(hooks = {}) {
  const calls = [];
  let state = { url: "https://fixture.invalid/form", title: "Form", readyState: "complete", timeOrigin: 7, text: "Ready", controls: [] };
  const chrome = {
    tabs: {
      get: async (id) => { await hooks.tabGet?.(id); return { id, windowId: 1, active: false, url: state.url }; },
      query: async () => [{ id: 11, windowId: 1, active: false, url: state.url }],
      update: async (id, value) => { calls.push({ kind: "browser", tabId: id, method: "tabs.update", value }); return { id, windowId: 1 }; },
      remove: async (id) => { calls.push({ kind: "browser", tabId: id, method: "tabs.remove" }); },
    },
    windows: {
      update: async () => {},
      getAll: async () => await hooks.windowsGetAll?.() ?? [{ id: 1 }],
      remove: async (id) => { calls.push({ kind: "browser", method: "windows.remove", windowId: id }); await hooks.windowsRemove?.(id); },
    },
    debugger: {
      attach: async ({ tabId }) => { calls.push({ kind: "lifecycle", method: "attach", tabId }); },
      detach: async ({ tabId }) => { calls.push({ kind: "lifecycle", method: "detach", tabId }); },
      sendCommand: async ({ tabId }, method, params) => {
        calls.push({ tabId, method, params: plain(params) });
        const override = await hooks.command?.({ tabId, method, params });
        if (override !== undefined) return override;
        if (method === "Runtime.evaluate") {
          if (params.throwOnSideEffect) return { result: { value: plain(state) } };
          return { result: { value: { ok: true, code: "READY", box: { x: 24, y: 18, w: 20, h: 12 }, stableKey: "button-one" } } };
        }
        return {};
      },
    },
  };
  const context = vm.createContext({ chrome, crypto: webcrypto, setTimeout, clearTimeout });
  vm.runInContext(source, context);
  const bridge = context.RawEdgeBridgeCore.createBridgeExecutor(chrome);
  const browser = (clientId, method, params = {}, signal) => bridge.execute({ op: "browserCdp", payload: { clientId, method, params } }, { signal });
  const command = (clientId, tabId, method, params = {}, signal) => bridge.execute({ op: "cdp", payload: { clientId, tabId, method, params } }, { signal });
  const click = (clientId = "A", tabId = 11, selector = "button", options = {}, signal) => command(clientId, tabId, "Raw.click", { selector, options, helpersVersion: "0.9.2", helpersSource: "/* fixture */" }, signal);
  return { bridge, calls, browser, command, click, setState(value) { state = { ...state, ...value }; } };
}

test("tab handoff blocks writes and arbitrary eval while preserving read-only and other-tab work", async () => {
  const w = world();
  const pause = await w.browser("browser-A", "Raw.pause", { tabId: 11, reason: "Complete two-factor authentication" });
  assert.equal(pause.paused, true);
  assert.equal(pause.requiresObservation, true);
  assert.equal(pause.scope, "tab");
  for (const [method, params] of [
    ["Input.dispatchKeyEvent", { type: "keyDown", key: "Enter" }],
    ["Runtime.evaluate", { expression: "submit()" }],
    ["Page.navigate", { url: "https://fixture.invalid/next" }],
  ]) await assert.rejects(w.command("page-B", 11, method, params), /CONTROL_PAUSED/);
  await w.command("page-B", 11, "Page.captureScreenshot");
  await w.command("page-B", 11, "Runtime.evaluate", { expression: "document.title", throwOnSideEffect: true });
  await w.command("page-B", 12, "Input.dispatchKeyEvent", { type: "keyDown", key: "Enter" });
  await assert.rejects(w.browser("browser-B", "Target.closeTarget", { targetId: "11" }), /CONTROL_PAUSED/);
  await assert.rejects(w.browser("browser-B", "Raw.updateTab", { update: { url: "https://fixture.invalid/next" } }), /CONTROL_PAUSED/);
  const state = plain(await w.browser("browser-B", "Raw.controlState", { tabId: 11 }));
  assert.equal(JSON.stringify(state).includes(pause.resumeToken), false, "public state must not expose another caller's resume capability");
  assert.equal(w.calls.some((entry) => entry.tabId === 11 && (entry.method === "Page.navigate" || entry.method === "Input.dispatchKeyEvent")), false);
});

test("resume requires a private token and fresh matching observation; it never replays actions", async () => {
  const w = world();
  const pause = await w.browser("browser-A", "Raw.pause", { tabId: 11 });
  await assert.rejects(w.browser("browser-B", "Raw.resume", { tabId: 11, resumeToken: "foreign" }), /HANDOFF_TOKEN_INVALID/);
  await assert.rejects(w.browser("browser-A", "Raw.resume", { tabId: 11, resumeToken: pause.resumeToken }), /HANDOFF_OBSERVATION_REQUIRED/);
  const observed = await w.browser("browser-A", "Raw.controlState", { tabId: 11, resumeToken: pause.resumeToken, observe: true });
  assert.equal(observed.snapshot.text, "Ready");
  assert.equal(observed.completePageState, false);
  w.setState({ text: "User changed this form" });
  await assert.rejects(w.browser("browser-A", "Raw.resume", { tabId: 11, resumeToken: pause.resumeToken, observationId: observed.observationId }), /HANDOFF_STATE_CHANGED/);
  const fresh = await w.browser("browser-A", "Raw.controlState", { tabId: 11, resumeToken: pause.resumeToken, observe: true });
  const result = await w.browser("replacement-browser-socket", "Raw.resume", { tabId: 11, resumeToken: pause.resumeToken, observationId: fresh.observationId });
  assert.equal(result.resumed, true);
  assert.equal(result.paused, false);
  assert.equal(result.requiresFreshSnapshot, true);
  assert.equal(result.replayed, false);
  assert.equal(w.calls.some((entry) => entry.method?.startsWith("Input.")), false);
  await w.command("page-A", 11, "Input.dispatchKeyEvent", { type: "keyDown", key: "Enter" });
});

test("one caller cannot resume another caller's independent pause on the same page", async () => {
  const w = world();
  const a = await w.browser("A", "Raw.pause", { tabId: 11 });
  const b = await w.browser("B", "Raw.pause", { tabId: 11 });
  const observed = await w.browser("B", "Raw.controlState", { tabId: 11, resumeToken: b.resumeToken, observe: true });
  const resumed = await w.browser("B", "Raw.resume", { tabId: 11, resumeToken: b.resumeToken, observationId: observed.observationId });
  assert.equal(resumed.paused, true);
  assert.equal(resumed.pauses.length, 1);
  assert.equal(resumed.pauses[0].pauseId, a.pauseId);
  await assert.rejects(w.command("B", 11, "Input.dispatchKeyEvent"), /CONTROL_PAUSED/);
});

test("client pause affects only its actual transport identity and ends on client release", async () => {
  const w = world();
  let persisted = false;
  w.bridge.setControlPersistence(async () => { persisted = true; });
  const pause = await w.browser("A", "Raw.pause", { tabId: 11, scope: "client" });
  assert.equal(pause.persistence, "memory");
  assert.equal(persisted, false, "transport-scoped pauses never claim durable persistence");
  await assert.rejects(w.command("A", 11, "Input.dispatchKeyEvent"), /CONTROL_PAUSED/);
  await w.command("B", 11, "Input.dispatchKeyEvent");
  await w.bridge.releaseClient("A");
  assert.equal((await w.browser("A", "Raw.controlState", { tabId: 11 })).paused, false);
});

test("pause during renderer preparation prevents pending and queued clicks from sending input", async () => {
  const entered = deferred(), gate = deferred();
  let held = false;
  const w = world({ command: async ({ method, params }) => {
    if (method === "Runtime.evaluate" && !params.throwOnSideEffect && !held) { held = true; entered.resolve(); await gate.promise; }
  } });
  const first = w.click("page-A");
  const firstRejected = assert.rejects(first, /CONTROL_PAUSED/);
  await entered.promise;
  const queued = w.click("page-B");
  const queuedRejected = assert.rejects(queued, /CONTROL_PAUSED/);
  const pause = await w.browser("browser-A", "Raw.pause", { tabId: 11 });
  assert.equal(pause.sideEffectUnknown, true, "already-dispatched preparation is reported conservatively");
  gate.resolve();
  await Promise.all([firstRejected, queuedRejected]);
  assert.equal(w.calls.some((entry) => entry.method?.startsWith("Input.")), false);
  assert.equal(w.calls.filter((entry) => entry.method === "Emulation.setFocusEmulationEnabled").at(-1).params.enabled, false);
});

test("in-flight mouse down is reported and its matching up finishes after pause", async () => {
  const entered = deferred(), gate = deferred();
  const w = world({ command: async ({ method, params }) => {
    if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") { entered.resolve(); await gate.promise; }
  } });
  const clicking = w.click();
  await entered.promise;
  const pause = await w.browser("browser-A", "Raw.pause", { tabId: 11 });
  assert.equal(pause.sideEffectUnknown, true);
  assert.equal(pause.pending.some((entry) => entry.method === "Input.dispatchMouseEvent"), true);
  await assert.rejects(w.browser("browser-A", "Raw.controlState", { tabId: 11, resumeToken: pause.resumeToken, observe: true }), /HANDOFF_IN_FLIGHT/);
  await assert.rejects(w.browser("browser-A", "Raw.resume", { tabId: 11, resumeToken: pause.resumeToken }), /HANDOFF_IN_FLIGHT/);
  gate.resolve(); await clicking;
  assert.deepEqual(w.calls.filter((entry) => entry.method === "Input.dispatchMouseEvent").map((entry) => entry.params.type), ["mousePressed", "mouseReleased"]);
});

test("persisted tab pauses survive executor replacement and failed storage cannot release them", async () => {
  const first = world();
  let saved;
  first.bridge.setControlPersistence(async (records) => { saved = plain(records); });
  const pause = await first.browser("browser-A", "Raw.pause", { tabId: 11 });
  assert.equal(pause.persistence, "session");
  assert.equal(pause.persisted, true);
  const second = world();
  second.bridge.restoreControlState(saved);
  second.bridge.setControlPersistence(async () => { throw new Error("storage write failed"); });
  await assert.rejects(second.command("new-page-A", 11, "Input.dispatchKeyEvent"), /CONTROL_PAUSED/);
  const observed = await second.browser("new-browser-A", "Raw.controlState", { tabId: 11, resumeToken: pause.resumeToken, observe: true });
  await assert.rejects(second.browser("new-browser-A", "Raw.resume", { tabId: 11, resumeToken: pause.resumeToken, observationId: observed.observationId }), /HANDOFF_STORAGE_UNCONFIRMED/);
  await assert.rejects(second.command("new-page-A", 11, "Input.dispatchKeyEvent"), /CONTROL_PAUSED/);
  assert.equal((await second.browser("new-browser-A", "Raw.controlState", { tabId: 11 })).persisted, false);
  assert.throws(() => second.bridge.restoreControlState([{ scope: "tab", tabId: 11, token: "" }]), /HANDOFF_RECOVERY_REQUIRED/);
  await assert.rejects(second.command("new-page-A", 12, "Input.dispatchKeyEvent"), /HANDOFF_RECOVERY_REQUIRED/);
});

test("navigation invalidates a handoff observation even when its visible text is identical", async () => {
  const w = world();
  const pause = await w.browser("browser-A", "Raw.pause", { tabId: 11 });
  const observed = await w.browser("browser-A", "Raw.controlState", { tabId: 11, resumeToken: pause.resumeToken, observe: true });
  w.bridge.noteNavigated(11);
  await assert.rejects(w.browser("browser-A", "Raw.resume", { tabId: 11, resumeToken: pause.resumeToken, observationId: observed.observationId }), /HANDOFF_OBSERVATION_REQUIRED/);
});

test("click waits through missing and moving targets, forwards structured locators and dispatches once", async () => {
  let observations = 0;
  const w = world({ command: async ({ method, params }) => {
    if (method !== "Runtime.evaluate" || params.throwOnSideEffect) return;
    observations++;
    return { result: { value: observations === 1 ? { ok: false, code: "ELEMENT_NOT_FOUND" } : {
      ok: true, box: { x: observations === 2 ? 50 : 24, y: 18, w: 20, h: 12 }, stableKey: observations === 2 ? "moving" : "stable",
    } } };
  } });
  const locator = { selector: "text=Save", root: "#modal", exact: true, snapshotId: "fixture:1" };
  const result = plain(await w.click("A", 11, locator, { stableMs: 16, timeoutMs: 1000 }));
  assert.deepEqual(result.clicked, locator);
  assert.ok(observations >= 4);
  assert.equal(w.calls.find((entry) => entry.method === "Runtime.evaluate").params.expression.includes('"snapshotId":"fixture:1"'), true);
  assert.equal(w.calls.find((entry) => entry.method === "Runtime.evaluate").params.expression.includes("contractVersion===2"), true);
  assert.deepEqual(w.calls.filter((entry) => entry.method === "Input.dispatchMouseEvent").map((entry) => entry.params.type), ["mousePressed", "mouseReleased"]);
});

for (const code of ["LOCATOR_AMBIGUOUS", "SNAPSHOT_STALE"]) test("click refuses " + code + " before input without retry", async () => {
  let observations = 0;
  const w = world({ command: async ({ method }) => {
    if (method === "Runtime.evaluate") { observations++; return { result: { value: { ok: false, code, detail: "narrow or refresh target" } } }; }
  } });
  await assert.rejects(w.click(), new RegExp(code));
  assert.equal(observations, 1);
  assert.equal(w.calls.some((entry) => entry.method === "Input.dispatchMouseEvent"), false);
});

test("click readiness deadline sends no input and cancellation interrupts a preparation wait", async () => {
  const w = world({ command: async ({ method }) => method === "Runtime.evaluate" ? { result: { value: { ok: false, code: "ELEMENT_DISABLED" } } } : undefined });
  await assert.rejects(w.click("A", 11, "button", { timeoutMs: 70, stableMs: 16 }), /ACTION_TIMEOUT/);
  assert.equal(w.calls.some((entry) => entry.method === "Input.dispatchMouseEvent"), false);
  const controller = new AbortController();
  const pending = w.click("A", 11, "button", { timeoutMs: 1000 }, controller.signal);
  const rejected = assert.rejects(pending, /REQUEST_CANCELLED/);
  await turn(); controller.abort(); await rejected;
});

test("pause arriving during browser tab lookup fences the eventual mutation", async () => {
  const entered = deferred(), gate = deferred();
  const w = world({ tabGet: async () => { entered.resolve(); await gate.promise; } });
  const closing = w.browser("A", "Target.closeTarget", { targetId: "11" });
  const rejected = assert.rejects(closing, /CONTROL_PAUSED/);
  await entered.promise;
  await w.browser("B", "Raw.pause", { tabId: 11 });
  gate.resolve(); await rejected;
  assert.equal(w.calls.some((entry) => entry.method === "tabs.remove"), false);
});

test("resume rechecks page state after storage preparation before committing", async () => {
  const w = world();
  let writes = 0;
  w.bridge.setControlPersistence(async () => { if (++writes === 2) w.setState({ text: "Changed while saving" }); });
  const pause = await w.browser("A", "Raw.pause", { tabId: 11 });
  const observation = await w.browser("A", "Raw.controlState", { tabId: 11, resumeToken: pause.resumeToken, observe: true });
  await assert.rejects(w.browser("A", "Raw.resume", { tabId: 11, resumeToken: pause.resumeToken, observationId: observation.observationId }), /HANDOFF_STATE_CHANGED/);
  await assert.rejects(w.command("A", 11, "Input.dispatchKeyEvent"), /CONTROL_PAUSED/);
  assert.equal(writes, 2, "a failed state check never dispatches durable deletion");
});

function workerWorld(t, sessionState = {}, hooks = {}) {
  const timers = new Set(), ports = [];
  const event = () => {
    const listeners = [];
    return { addListener(fn) { listeners.push(fn); }, emit: (...args) => Promise.all(listeners.map((fn) => fn(...args))) };
  };
  const chrome = {
    tabs: {
      get: async (id) => ({ id, windowId: 1, active: false }), query: async () => [],
      onCreated: event(), onUpdated: event(), onRemoved: event(),
    },
    debugger: {
      attach: async () => {}, detach: async () => {},
      sendCommand: async (_target, method) => method === "Runtime.evaluate"
        ? { result: { value: { url: "https://fixture.invalid", text: "Ready", controls: [], timeOrigin: 1 } } } : {},
      onEvent: event(), onDetach: event(),
    },
    downloads: { onCreated: event(), onChanged: event() },
    alarms: { create() {}, onAlarm: event() },
    storage: {
      local: { get: async (defaults) => ({ ...defaults, profileId: "test-profile" }), set: async () => {} },
      session: {
        get: async (keys) => {
          await hooks.get?.(keys);
          const stored = plain(sessionState);
          return hooks.readback ? await hooks.readback(stored, keys) : stored;
        },
        set: async (value) => { await hooks.set?.(plain(value)); Object.assign(sessionState, plain(value)); },
      },
    },
    runtime: {
      id: "test-extension", getManifest: () => ({ version: "test" }),
      onMessage: event(), onInstalled: event(), onStartup: event(),
      connectNative() {
        const port = { onMessage: event(), onDisconnect: event(), messages: [], disconnect() {}, postMessage(message) { this.messages.push(plain(message)); } };
        ports.push(port); return port;
      },
    },
  };
  const context = vm.createContext({
    chrome, crypto: webcrypto, navigator: { userAgent: "Mock Chrome" }, importScripts() {}, AbortController,
    setTimeout(fn, ms) { const timer = setTimeout(fn, ms === 2500 ? 40 : ms); timers.add(timer); return timer; },
    clearTimeout(timer) { clearTimeout(timer); timers.delete(timer); },
  });
  t.after(() => { for (const timer of timers) clearTimeout(timer); });
  vm.runInContext(source, context);
  vm.runInContext(workerSource, context);
  const bridge = vm.runInContext("bridge", context);
  const browser = (method, params = {}) => bridge.execute({ op: "browserCdp", payload: { clientId: "A", method, params } });
  return { bridge, chrome, context, ports, browser, sessionState };
}

test("worker restores scoped pauses before native reconnection and persists committed resume", async (t) => {
  const stored = {};
  const first = workerWorld(t, stored);
  await turn();
  const pause = await first.browser("Raw.pause", { tabId: 11 });
  assert.equal(pause.persistence, "session");
  assert.equal(stored.rawScopedControls.length, 1);
  const gate = deferred();
  let readStarted = false;
  const restarted = workerWorld(t, stored, { get: async (keys) => {
    if (Array.isArray(keys)) { readStarted = true; await gate.promise; }
  } });
  await turn();
  assert.equal(readStarted, true);
  assert.equal(restarted.ports.length, 0, "no host may admit commands before paused controls restore");
  gate.resolve(); await turn();
  assert.equal(restarted.ports.length, 1);
  await assert.rejects(restarted.bridge.execute({ op: "cdp", payload: { clientId: "B", tabId: 11, method: "Input.dispatchKeyEvent" } }), /CONTROL_PAUSED/);
  const observation = await restarted.browser("Raw.controlState", { tabId: 11, resumeToken: pause.resumeToken, observe: true });
  const resumed = await restarted.browser("Raw.resume", { tabId: 11, resumeToken: pause.resumeToken, observationId: observation.observationId });
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.resumePersistence, "session");
  assert.equal(resumed.restartMayRequireResume, false);
  assert.deepEqual(stored.rawScopedControls, []);
  const third = workerWorld(t, stored);
  await turn();
  assert.equal((await third.browser("Raw.controlState", { tabId: 11 })).paused, false);
});

test("worker fails closed on malformed persisted controls and removes human-closed tab pauses", async (t) => {
  const malformed = workerWorld(t, { rawScopedControls: [{ token: "invalid" }] });
  await turn();
  assert.equal(malformed.ports.length, 0);
  assert.equal(vm.runInContext("connectionCode", malformed.context), "STORAGE_UNAVAILABLE");
  const w = workerWorld(t);
  await turn();
  await w.browser("Raw.pause", { tabId: 11 });
  await w.chrome.tabs.onRemoved.emit(11);
  await turn();
  assert.deepEqual(w.sessionState.rawScopedControls, []);
});

test("late durable cleanup cannot turn a reported failed resume into an unlock", async (t) => {
  const cleanup = deferred();
  let writes = 0;
  const stored = {};
  const w = workerWorld(t, stored, { set: async () => { if (++writes === 3) await cleanup.promise; } });
  await turn();
  const pause = await w.browser("Raw.pause", { tabId: 11 });
  const observation = await w.browser("Raw.controlState", { tabId: 11, resumeToken: pause.resumeToken, observe: true });
  const resumed = await w.browser("Raw.resume", { tabId: 11, resumeToken: pause.resumeToken, observationId: observation.observationId });
  assert.equal(resumed.resumed, true, "live resume committed; persistence cleanup is explicitly uncertain");
  assert.equal(resumed.resumePersistence, "unconfirmed");
  assert.equal(resumed.restartMayRequireResume, true);
  const conservativeRestart = workerWorld(t, plain(stored));
  await turn();
  assert.equal((await conservativeRestart.browser("Raw.controlState", { tabId: 11 })).paused, true);
  cleanup.resolve(); await turn();
  assert.deepEqual(stored.rawScopedControls, []);
});

test("a tab pause arriving during global window lookup prevents browser shutdown", async () => {
  const entered = deferred(), gate = deferred();
  const w = world({ windowsGetAll: async () => { entered.resolve(); await gate.promise; return [{ id: 1 }]; } });
  const closing = w.browser("A", "Raw.closeBrowser", { confirm: true });
  const rejected = assert.rejects(closing, /CONTROL_PAUSED/);
  await entered.promise;
  await w.browser("B", "Raw.pause", { tabId: 11 });
  gate.resolve(); await rejected;
  assert.equal(w.calls.some((entry) => entry.method === "windows.remove"), false);
});

test("global in-flight shutdown is reported on every tab and a later pause stops subsequent windows", async () => {
  const entered = deferred(), gate = deferred();
  const w = world({
    windowsGetAll: async () => [{ id: 1 }, { id: 2 }],
    windowsRemove: async (id) => { if (id === 1) { entered.resolve(); await gate.promise; } },
  });
  const closing = w.browser("A", "Raw.closeBrowser", { confirm: true });
  const rejected = assert.rejects(closing, /CONTROL_PAUSED.*SIDE_EFFECT_UNKNOWN/);
  await entered.promise;
  const pause = await w.browser("B", "Raw.pause", { tabId: 22 });
  assert.equal(pause.sideEffectUnknown, true);
  assert.equal(pause.pending.some((effect) => effect.method === "Raw.closeBrowser"), true);
  await assert.rejects(w.browser("B", "Raw.controlState", { tabId: 22, resumeToken: pause.resumeToken, observe: true }), /HANDOFF_IN_FLIGHT/);
  gate.resolve(); await rejected;
  assert.deepEqual(w.calls.filter((entry) => entry.method === "windows.remove").map((entry) => entry.windowId), [1]);
});

test("a repeated pause cannot report success while its previous pause is resuming", async () => {
  const entered = deferred(), gate = deferred();
  let writes = 0;
  const w = world();
  w.bridge.setControlPersistence(async () => { if (++writes === 2) { entered.resolve(); await gate.promise; } });
  const pause = await w.browser("A", "Raw.pause", { tabId: 11 });
  const observation = await w.browser("A", "Raw.controlState", { tabId: 11, resumeToken: pause.resumeToken, observe: true });
  const resuming = w.browser("A", "Raw.resume", { tabId: 11, resumeToken: pause.resumeToken, observationId: observation.observationId });
  await entered.promise;
  await assert.rejects(w.browser("A", "Raw.pause", { tabId: 11, reason: "pause again" }), /HANDOFF_RESUME_PENDING/);
  gate.resolve();
  assert.equal((await resuming).resumed, true);
  const renewed = await w.browser("A", "Raw.pause", { tabId: 11 });
  assert.equal(renewed.paused, true);
  assert.notEqual(renewed.pauseId, pause.pauseId);
});

test("cancellation after live resume commit reports uncertain control state and never replays it", async () => {
  const entered = deferred(), gate = deferred();
  let writes = 0;
  const w = world();
  w.bridge.setControlPersistence(async () => { if (++writes === 3) { entered.resolve(); await gate.promise; } });
  const pause = await w.browser("A", "Raw.pause", { tabId: 11 });
  const observation = await w.browser("A", "Raw.controlState", { tabId: 11, resumeToken: pause.resumeToken, observe: true });
  const controller = new AbortController();
  const resuming = w.browser("A", "Raw.resume", { tabId: 11, resumeToken: pause.resumeToken, observationId: observation.observationId }, controller.signal);
  const rejected = assert.rejects(resuming, /REQUEST_CANCELLED.*CONTROL_STATE_UNKNOWN.*SIDE_EFFECT_UNKNOWN/);
  await entered.promise; controller.abort(); gate.resolve(); await rejected;
  assert.equal((await w.browser("A", "Raw.controlState", { tabId: 11 })).paused, false);
  await assert.rejects(w.browser("A", "Raw.resume", { tabId: 11, resumeToken: pause.resumeToken, observationId: observation.observationId }), /HANDOFF_TOKEN_INVALID/);
  assert.equal(w.calls.some((entry) => entry.method?.startsWith("Input.")), false);
});

test("cancellation after pause admission exposes its committed state and same-client retry recovers its token", async () => {
  const entered = deferred(), gate = deferred();
  const w = world();
  w.bridge.setControlPersistence(async () => { entered.resolve(); await gate.promise; });
  const controller = new AbortController();
  const pausing = w.browser("A", "Raw.pause", { tabId: 11 }, controller.signal);
  const rejected = assert.rejects(pausing, /REQUEST_CANCELLED.*CONTROL_STATE_UNKNOWN.*SIDE_EFFECT_UNKNOWN/);
  await entered.promise; controller.abort(); gate.resolve(); await rejected;
  assert.equal((await w.browser("A", "Raw.controlState", { tabId: 11 })).paused, true);
  const recovered = await w.browser("A", "Raw.pause", { tabId: 11 });
  assert.equal(typeof recovered.resumeToken, "string");
  assert.equal(recovered.paused, true);
});

test("worker invalidates paused observations on child-frame and same-document navigation", async (t) => {
  const w = workerWorld(t);
  await turn();
  const pause = await w.browser("Raw.pause", { tabId: 11 });
  for (const method of ["Page.frameNavigated", "Page.navigatedWithinDocument"]) {
    const observation = await w.browser("Raw.controlState", { tabId: 11, resumeToken: pause.resumeToken, observe: true });
    await w.chrome.debugger.onEvent.emit({ tabId: 11 }, method, { frame: { id: "child", parentId: "main" } });
    await assert.rejects(w.browser("Raw.resume", { tabId: 11, resumeToken: pause.resumeToken, observationId: observation.observationId }), /HANDOFF_OBSERVATION_REQUIRED/);
  }
});

test("navigation while observing rejects the snapshot instead of attaching its new revision to old state", async () => {
  const entered = deferred(), gate = deferred();
  const w = world({ command: async ({ method, params }) => {
    if (method === "Runtime.evaluate" && params.throwOnSideEffect) { entered.resolve(); await gate.promise; }
  } });
  const pause = await w.browser("A", "Raw.pause", { tabId: 11 });
  const observing = w.browser("A", "Raw.controlState", { tabId: 11, resumeToken: pause.resumeToken, observe: true });
  const rejected = assert.rejects(observing, /HANDOFF_STATE_CHANGED/);
  await entered.promise; w.bridge.noteNavigated(11); gate.resolve(); await rejected;
  assert.equal(w.calls.some((entry) => entry.method === "Page.enable"), true, "paused observation subscribes to frame-navigation events");
});

test("worker confirms scoped controls when storage reorders object keys recursively", async (t) => {
  const reorder = (value) => Array.isArray(value) ? value.map(reorder) : value && typeof value === "object"
    ? Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, reorder(item)])) : value;
  const w = workerWorld(t, {}, { readback: (stored) => reorder(stored) });
  await turn();
  const pause = await w.browser("Raw.pause", { tabId: 11 });
  assert.equal(pause.persistence, "session");
  assert.equal(pause.persisted, true);
  assert.equal(w.sessionState.rawScopedControls[0].token, pause.resumeToken);
  const observation = await w.browser("Raw.controlState", { tabId: 11, resumeToken: pause.resumeToken, observe: true });
  const resumed = await w.browser("Raw.resume", { tabId: 11, resumeToken: pause.resumeToken, observationId: observation.observationId });
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.resumePersistence, "session");
  assert.deepEqual(w.sessionState.rawScopedControls, []);
});

for (const mutation of ["changed field", "missing field", "extra field", "array order"]) {
  test("worker rejects scoped-control readback with " + mutation, async (t) => {
    let corrupt = false;
    const w = workerWorld(t, {}, { readback: (stored, keys) => {
      if (!corrupt || keys !== "rawScopedControls" || !stored.rawScopedControls?.length) return stored;
      if (mutation === "changed field") stored.rawScopedControls[0].reason = "different reason";
      if (mutation === "missing field") delete stored.rawScopedControls[0].createdAt;
      if (mutation === "extra field") stored.rawScopedControls[0].unexpected = true;
      if (mutation === "array order") stored.rawScopedControls.reverse();
      return stored;
    } });
    await turn();
    if (mutation === "array order") assert.equal((await w.browser("Raw.pause", { tabId: 12 })).persistence, "session");
    corrupt = true;
    const pause = await w.browser("Raw.pause", { tabId: 11 });
    assert.equal(pause.persistence, "unconfirmed");
    assert.equal(pause.persisted, false);
    assert.equal(pause.paused, true);
    await assert.rejects(w.bridge.execute({ op: "cdp", payload: { clientId: "A", tabId: 11, method: "Input.dispatchKeyEvent" } }), /CONTROL_PAUSED/);
  });
}
