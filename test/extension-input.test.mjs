import "./_setup.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const source = fs.readFileSync(new URL("../edge-bridge/extension/bridge-core.js", import.meta.url), "utf8");
const turn = () => new Promise((resolve) => setImmediate(resolve));
const plain = (value) => JSON.parse(JSON.stringify(value));
function world(onCommand = async () => {}) {
  const calls = [];
  const chrome = {
    tabs: {
      get: async (id) => ({ id, windowId: 1, active: false }),
      update: async () => { throw new Error("background input must never activate a tab"); },
    },
    windows: { update: async () => { throw new Error("background input must never focus a window"); } },
    debugger: {
      attach: async () => {}, detach: async () => {},
      sendCommand: async ({ tabId }, method, params) => {
        calls.push({ tabId, method, params: plain(params) });
        const result = await onCommand(method, params);
        return result ?? (method === "Runtime.evaluate" ? { result: { value: { x: 24, y: 18 } } } : {});
      },
    },
  };
  const context = vm.createContext({ chrome, setTimeout, clearTimeout });
  vm.runInContext(source, context);
  const bridge = context.RawEdgeBridgeCore.createBridgeExecutor(chrome);
  const command = (clientId, method, params = {}) => bridge.execute({ op: "cdp", payload: { tabId: 11, clientId, method, params } });
  const click = (clientId = "A", selector = "iframe >> button") => command(clientId, "Raw.click", { selector, helpersVersion: "test", helpersSource: "/* locator fixture */" });
  return { bridge, calls, command, click };
}

test("Background click enables focus, resolves locator coordinates as renderer barrier, sends trusted protocol input and restores focus", async () => {
  const { calls, click } = world();
  assert.deepEqual(plain(await click()), { clicked: "iframe >> button", at: { x: 24, y: 18 } });
  assert.deepEqual(calls.map((call) => call.method), ["Emulation.setFocusEmulationEnabled", "Runtime.evaluate", "Input.dispatchMouseEvent", "Input.dispatchMouseEvent", "Emulation.setFocusEmulationEnabled"]);
  assert.equal(calls[0].params.enabled, true);
  assert.equal(calls.at(-1).params.enabled, false);
  assert.equal(calls[1].params.expression.includes('window.__mai.find("iframe >> button")'), true);
  assert.equal(calls[1].params.expression.includes('window.__mai.rect(el)'), true, "existing iframe and hit testing engine must determine coordinates");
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
