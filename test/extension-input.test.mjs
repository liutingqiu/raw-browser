import "./_setup.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const source = fs.readFileSync(new URL("../edge-bridge/extension/bridge-core.js", import.meta.url), "utf8");
const turn = () => new Promise((resolve) => setImmediate(resolve));
const plain = (value) => JSON.parse(JSON.stringify(value));
const ready = () => ({ result: { value: { ok: true, code: "READY", box: { x: 24, y: 18, w: 20, h: 12 }, stableKey: "fixture-button" } } });
function world(onCommand = async () => {}, options = {}) {
  const calls = [];
  const lifecycle = [];
  const chrome = {
    tabs: {
      get: async (id) => ({ id, windowId: 1, active: false }),
      update: async () => { throw new Error("background input must never activate a tab"); },
    },
    windows: { update: async () => { throw new Error("background input must never focus a window"); } },
    debugger: {
      attach: async () => { lifecycle.push("attach"); await options.onAttach?.(); },
      detach: async () => { lifecycle.push("detach"); await options.onDetach?.(); },
      sendCommand: async ({ tabId }, method, params) => {
        calls.push({ tabId, method, params: plain(params) });
        const result = await onCommand(method, params);
        return result ?? (method === "Runtime.evaluate" ? ready() : {});
      },
    },
  };
  const context = vm.createContext({ chrome, clearTimeout, setTimeout: (fn, ms) => setTimeout(fn, ms === 5000 && options.fastDeadlines ? 15 : ms) });
  vm.runInContext(source, context);
  const bridge = context.RawEdgeBridgeCore.createBridgeExecutor(chrome);
  const command = (clientId, method, params = {}, { signal, ...extra } = {}) => bridge.execute({ op: "cdp", payload: { tabId: 11, clientId, method, params, ...extra } }, { signal });
  const click = (clientId = "A", selector = "iframe >> button", extra = {}) => command(clientId, "Raw.click", { selector, helpersVersion: "test", helpersSource: "/* locator fixture */" }, extra);
  return { bridge, calls, command, click, chrome, lifecycle };
}

test("Background click enables focus, resolves locator coordinates as renderer barrier, sends trusted protocol input and restores focus", async () => {
  const { calls, click } = world();
  assert.deepEqual(plain(await click()), { clicked: "iframe >> button", at: { x: 24, y: 18 } });
  assert.deepEqual(calls.filter((call) => call.method !== "Runtime.evaluate").map((call) => call.method), ["Emulation.setFocusEmulationEnabled", "Input.dispatchMouseEvent", "Input.dispatchMouseEvent", "Emulation.setFocusEmulationEnabled"]);
  const observations = calls.filter((call) => call.method === "Runtime.evaluate");
  assert.ok(observations.length >= 2, "trusted input requires separate stable renderer observations");
  assert.ok(calls.slice(1, calls.findIndex((call) => call.method === "Input.dispatchMouseEvent")).every((call) => call.method === "Runtime.evaluate"));
  assert.equal(calls[0].params.enabled, true);
  assert.equal(calls.at(-1).params.enabled, false);
  assert.equal(calls[1].params.expression.includes('window.__mai.find("iframe >> button",{strict:true})'), true);
  assert.equal(calls[1].params.expression.includes('window.__mai.rect(el)'), true, "existing iframe and hit testing engine must determine coordinates");
  assert.equal(calls[1].params.expression.includes('window.__mai.actionability("iframe >> button",{strict:true})'), true);
  assert.equal(calls[1].params.expression.includes('window.__mai?.contractVersion===2'), true);
  assert.deepEqual(calls.filter((call) => call.method === "Input.dispatchMouseEvent").map((call) => call.params), [
    { type: "mousePressed", x: 24, y: 18, button: "left", buttons: 1, clickCount: 1 },
    { type: "mouseReleased", x: 24, y: 18, button: "left", buttons: 0, clickCount: 1 },
  ]);
});

test("Background click preserves an explicit true focus setting made by another caller", async () => {
  const { calls, command, click } = world();
  await command("B", "Emulation.setFocusEmulationEnabled", { enabled: true });
  await click();
  assert.deepEqual(calls.filter((call) => call.method === "Emulation.setFocusEmulationEnabled").map((call) => call.params.enabled), [true, true, true]);
});

test("Click failures restore focus and expose an uncertain side effect instead of replaying input", async () => {
  const { calls, click } = world(async (method, params) => {
    if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") throw new Error("down rejected");
  });
  await assert.rejects(click(), /down rejected; SIDE_EFFECT_UNKNOWN/);
  assert.deepEqual(calls.filter((call) => call.method === "Input.dispatchMouseEvent").map((call) => call.params.type), ["mousePressed"]);
  assert.equal(calls.at(-1).method, "Emulation.setFocusEmulationEnabled");
  assert.equal(calls.at(-1).params.enabled, false);
});

test("Focus restoration failure never reports a successful click", async () => {
  const { click } = world(async (method, params) => {
    if (method === "Emulation.setFocusEmulationEnabled" && params.enabled === false) throw new Error("restore denied");
  });
  await assert.rejects(click(), /FOCUS_RESTORE_FAILED: restore denied; SIDE_EFFECT_UNKNOWN/);
});

test("Explicit focus changes and clicks share one tab queue without restoring over a concurrent caller", async () => {
  let release, entered;
  const gate = new Promise((resolve) => { release = resolve; });
  const started = new Promise((resolve) => { entered = resolve; });
  const { calls, command, click } = world(async (method) => {
    if (method === "Runtime.evaluate") { entered(); await gate; }
  });
  await command("B", "Runtime.enable");
  const pending = click();
  await started;
  const explicit = command("B", "Emulation.setFocusEmulationEnabled", { enabled: true });
  await turn();
  assert.equal(calls.filter((call) => call.method === "Emulation.setFocusEmulationEnabled").length, 1);
  release(); await Promise.all([pending, explicit]);
  assert.deepEqual(calls.filter((call) => call.method === "Emulation.setFocusEmulationEnabled").map((call) => call.params.enabled), [true, false, true]);
  await click();
  assert.equal(calls.at(-1).params.enabled, true);
});

test("Missing helpers returns a no-input sentinel and still restores focus", async () => {
  const { calls, click } = world(async (method) => method === "Runtime.evaluate" ? { result: { value: { helpersRequired: true } } } : undefined);
  assert.deepEqual(plain(await click()), { helpersRequired: true });
  assert.equal(calls.some((call) => call.method === "Input.dispatchMouseEvent"), false);
  assert.equal(calls.at(-1).params.enabled, false);
});

test("Disconnect after mouse down completes its matching up and restores focus before releasing the tab", async () => {
  let release, entered;
  const gate = new Promise((resolve) => { release = resolve; });
  const started = new Promise((resolve) => { entered = resolve; });
  const { bridge, calls, click } = world(async (method, params) => {
    if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") { entered(); await gate; }
  });
  const pending = click(); await started;
  const departing = bridge.releaseClient("A");
  release(); await Promise.all([pending, departing]);
  assert.deepEqual(calls.filter((call) => call.method === "Input.dispatchMouseEvent").map((call) => call.params.type), ["mousePressed", "mouseReleased"]);
  assert.equal(calls.at(-1).params.enabled, false);
  assert.equal(bridge.isAttached(11), false);
});

test("Control snapshot counts attached clients and tabs and omits released clients", async () => {
  const { bridge, command } = world();
  await command("A", "Runtime.enable");
  await command("B", "Runtime.enable");
  assert.deepEqual(plain(bridge.controlSnapshot()), { clientCount: 2, tabCount: 1, clients: [{ id: "A", tabIds: [11] }, { id: "B", tabIds: [11] }] });
  await bridge.releaseClient("A");
  assert.deepEqual(plain(bridge.controlSnapshot()), { clientCount: 1, tabCount: 1, clients: [{ id: "B", tabIds: [11] }] });
});

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}
const inputTypes = (calls) => calls.filter((call) => call.method === "Input.dispatchMouseEvent").map((call) => call.params.type);

test("Already cancelled input never attaches or creates a client lease", async () => {
  const { bridge, click, calls, lifecycle } = world();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(click("A", "button", { signal: controller.signal }), /REQUEST_CANCELLED/);
  assert.deepEqual(calls, []);
  assert.deepEqual(lifecycle, []);
  assert.deepEqual(plain(bridge.controlSnapshot()), { clientCount: 0, tabCount: 0, clients: [] });
});

test("Cancelled queued input rejects promptly and never resurrects its client lease", async () => {
  const gate = deferred(), entered = deferred();
  const { bridge, click, calls } = world(async (method) => {
    if (method === "Runtime.evaluate") { entered.resolve(); await gate.promise; }
  });
  const first = click();
  await entered.promise;
  const controller = new AbortController();
  const queued = click("B", "button", { signal: controller.signal });
  const rejected = assert.rejects(queued, /REQUEST_CANCELLED/);
  controller.abort();
  await rejected;
  assert.deepEqual(plain(bridge.attachedClientIds(11)), ["A"]);
  gate.resolve(); await first; await turn();
  assert.deepEqual(inputTypes(calls), ["mousePressed", "mouseReleased"]);
  assert.deepEqual(plain(bridge.attachedClientIds(11)), ["A"]);
});

test("Cancel during the renderer barrier sends zero input and waits for old settlement plus detach before reuse", async () => {
  const gate = deferred(), entered = deferred();
  let first = true;
  const { click, command, calls, lifecycle } = world(async (method) => {
    if (method === "Runtime.evaluate" && first) { first = false; entered.resolve(); await gate.promise; }
  });
  const controller = new AbortController();
  const pending = click("A", "button", { signal: controller.signal });
  const rejected = assert.rejects(pending, /REQUEST_CANCELLED/);
  await entered.promise;
  controller.abort(); await rejected;
  assert.deepEqual(inputTypes(calls), []);
  await assert.rejects(command("B", "Runtime.enable"), /DEBUGGER_QUARANTINED/);
  assert.deepEqual(lifecycle, ["attach", "detach"]);
  gate.resolve(); await turn(); await turn();
  assert.deepEqual(inputTypes(calls), [], "late coordinates must not dispatch the cancelled click");
  assert.deepEqual(lifecycle, ["attach", "detach", "detach"]);
  await click("B");
  assert.deepEqual(inputTypes(calls), ["mousePressed", "mouseReleased"]);
});

test("Cancel after down waits for matching up and focus restoration, then reports uncertain side effects", async () => {
  const gate = deferred(), entered = deferred();
  const { click, calls, lifecycle } = world(async (method, params) => {
    if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") { entered.resolve(); await gate.promise; }
  });
  const controller = new AbortController();
  let finished = false;
  const pending = click("A", "button", { signal: controller.signal }).finally(() => { finished = true; });
  const rejected = assert.rejects(pending, /REQUEST_CANCELLED.*SIDE_EFFECT_UNKNOWN/);
  await entered.promise;
  controller.abort(); await turn();
  assert.equal(finished, false, "the worker must not finish while a held button still needs its matching release");
  gate.resolve(); await rejected;
  assert.deepEqual(inputTypes(calls), ["mousePressed", "mouseReleased"]);
  assert.equal(calls.at(-1).params.enabled, false);
  assert.deepEqual(lifecycle, ["attach"]);
});

test("Renderer timeout quarantines its generation; late success cannot restore focus or continue input", async () => {
  const gate = deferred(), entered = deferred();
  let first = true;
  const { click, command, calls, lifecycle } = world(async (method) => {
    if (method === "Runtime.evaluate" && first) { first = false; entered.resolve(); await gate.promise; }
  });
  const pending = click("A", "button", { timeoutMs: 15 });
  const rejected = assert.rejects(pending, /Runtime.evaluate timed out.*DEBUGGER_QUARANTINED/);
  await entered.promise; await rejected;
  await assert.rejects(command("B", "Runtime.enable"), /DEBUGGER_QUARANTINED/);
  assert.deepEqual(inputTypes(calls), []);
  assert.equal(calls.filter((call) => call.method === "Emulation.setFocusEmulationEnabled").length, 1);
  gate.resolve(); await turn(); await turn();
  assert.equal(calls.length, 2, "retired generation must not dispatch restoration or input after late resolution");
  assert.deepEqual(lifecycle, ["attach", "detach", "detach"]);
  await click("B");
  assert.deepEqual(inputTypes(calls), ["mousePressed", "mouseReleased"]);
});

test("A failed recovery detach keeps the tab explicitly blocked after the old command settles", async () => {
  const gate = deferred();
  const { click, command, calls, lifecycle } = world(async (method) => {
    if (method === "Runtime.evaluate") await gate.promise;
  }, { onDetach: async () => { throw new Error("detach denied"); } });
  await assert.rejects(click("A", "button", { timeoutMs: 15 }), /timed out/);
  gate.resolve(); await turn(); await turn();
  await assert.rejects(command("B", "Runtime.enable"), /DEBUGGER_QUARANTINED/);
  assert.deepEqual(lifecycle, ["attach", "detach"]);
  assert.deepEqual(inputTypes(calls), []);
});

test("A hung recovery detach does not hang new requests or permit a fresh attachment", async () => {
  const gate = deferred(), detachGate = deferred();
  const { click, command, lifecycle } = world(async (method) => {
    if (method === "Runtime.evaluate") await gate.promise;
  }, { onDetach: async () => { await detachGate.promise; } });
  await assert.rejects(click("A", "button", { timeoutMs: 15 }), /timed out/);
  gate.resolve(); await turn();
  await assert.rejects(command("B", "Runtime.enable"), /DEBUGGER_QUARANTINED/);
  assert.deepEqual(lifecycle, ["attach", "detach"]);
  detachGate.resolve(); await turn(); await turn();
  await command("B", "Runtime.enable");
  assert.deepEqual(lifecycle, ["attach", "detach", "detach", "attach"]);
});

test("A timed-out mouse down is never followed by late mouse up or focus restoration in the retired generation", async () => {
  const gate = deferred();
  let first = true;
  const { click, command, calls } = world(async (method, params) => {
    if (first && method === "Input.dispatchMouseEvent" && params.type === "mousePressed") { first = false; await gate.promise; }
  });
  await assert.rejects(click("A", "button", { timeoutMs: 100 }), /timed out.*SIDE_EFFECT_UNKNOWN/);
  await assert.rejects(command("B", "Runtime.enable"), /DEBUGGER_QUARANTINED/);
  gate.resolve(); await turn(); await turn();
  assert.deepEqual(inputTypes(calls), ["mousePressed"]);
  assert.equal(calls.at(-1).method, "Input.dispatchMouseEvent");
  await click("B");
  assert.deepEqual(inputTypes(calls), ["mousePressed", "mousePressed", "mouseReleased"]);
});

test("Attach timeout blocks reuse until the late attach settles and a final detach is confirmed", async () => {
  const gate = deferred();
  let first = true;
  const { command, lifecycle, calls } = world(undefined, { fastDeadlines: true, onAttach: async () => {
    if (first) { first = false; await gate.promise; }
  } });
  await assert.rejects(command("A", "Runtime.enable"), /debugger attach timed out/);
  await assert.rejects(command("B", "Runtime.enable"), /DEBUGGER_QUARANTINED/);
  assert.deepEqual(calls, []);
  gate.resolve(); await turn(); await turn();
  assert.deepEqual(lifecycle, ["attach", "detach", "detach"]);
  await command("B", "Runtime.enable");
  assert.deepEqual(calls.map((call) => call.method), ["Runtime.enable"]);
});

test("An external detach invalidates an in-flight click chain before it can send input", async () => {
  const gate = deferred(), entered = deferred();
  const { bridge, click, calls } = world(async (method) => {
    if (method === "Runtime.evaluate") { entered.resolve(); await gate.promise; }
  });
  const pending = click();
  const rejected = assert.rejects(pending, /DEBUGGER_QUARANTINED/);
  await entered.promise;
  bridge.noteDetached(11);
  await rejected;
  gate.resolve(); await turn(); await turn();
  assert.deepEqual(inputTypes(calls), []);
});

test("Recovery accepts Chrome's authoritative already-detached result after old commands settle", async () => {
  const gate = deferred();
  let first = true, detaches = 0;
  const { click, command, lifecycle } = world(async (method) => {
    if (method === "Runtime.evaluate" && first) { first = false; await gate.promise; }
  }, { onDetach: async () => {
    if (++detaches > 1) throw new Error("Debugger is not attached to the tab with id: 11.");
  } });
  await assert.rejects(click("A", "button", { timeoutMs: 15 }), /timed out/);
  gate.resolve(); await turn(); await turn();
  await command("B", "Runtime.enable");
  assert.deepEqual(lifecycle, ["attach", "detach", "detach", "attach"]);
});

test("Cancellation during focus restoration still reports uncertain completion after releasing the button", async () => {
  const entered = deferred(), gate = deferred();
  const { click, calls } = world(async (method, params) => {
    if (method === "Emulation.setFocusEmulationEnabled" && params.enabled === false) { entered.resolve(); await gate.promise; }
  });
  const controller = new AbortController();
  const pending = click("A", "button", { signal: controller.signal });
  const rejected = assert.rejects(pending, /REQUEST_CANCELLED.*SIDE_EFFECT_UNKNOWN/);
  await entered.promise;
  controller.abort(); gate.resolve(); await rejected;
  assert.deepEqual(inputTypes(calls), ["mousePressed", "mouseReleased"]);
});
