import "./_setup.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const source = fs.readFileSync(new URL("../edge-bridge/extension/bridge-core.js", import.meta.url), "utf8");
const turn = () => new Promise((resolve) => setImmediate(resolve));
function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}
const browser = (method, params = {}) => ({ op: "browserCdp", payload: { clientId: "cancel-test", method, params } });
const tab = { id: 11, windowId: 1, active: false, url: "https://fixture.invalid/" };
function world(hooks = {}) {
  const calls = [], writes = [];
  const api = (name, result, mutating = false) => async (...args) => {
    calls.push(name);
    if (mutating) writes.push(name);
    return hooks[name] ? await hooks[name](...args) : result;
  };
  const chrome = {
    tabs: {
      get: api("tabs.get", tab), query: api("tabs.query", [tab]),
      update: api("tabs.update", tab, true), create: api("tabs.create", tab, true),
      remove: api("tabs.remove", undefined, true), group: api("tabs.group", 7, true),
      ungroup: api("tabs.ungroup", undefined, true),
    },
    windows: { update: api("windows.update", {}, true), getAll: api("windows.getAll", [{ id: 1 }, { id: 2 }]), remove: api("windows.remove", undefined, true) },
    tabGroups: { update: api("tabGroups.update", {}, true) },
    proxy: { settings: { set: api("proxy.set", undefined, true), clear: api("proxy.clear", undefined, true), get: api("proxy.get", { value: { mode: "direct" } }) } },
    sessions: { restore: api("sessions.restore", { tab }, true) },
    notifications: { create: api("notifications.create", "notification", true) },
    browsingData: { remove: api("browsingData.remove", undefined, true) },
    cookies: { set: api("cookies.set", { name: "fixture" }, true), remove: api("cookies.remove", {}, true) },
    downloads: { download: api("downloads.download", 1, true), cancel: api("downloads.cancel", undefined, true) },
    management: { setEnabled: api("management.setEnabled", undefined, true) },
    scripting: { insertCSS: api("scripting.insertCSS", undefined, true), removeCSS: api("scripting.removeCSS", undefined, true) },
    runtime: { id: "raw-test-extension", getManifest: () => ({ icons: { 128: "fixture.png" } }), getURL: (value) => value },
    debugger: { attach: api("debugger.attach", undefined, true), detach: api("debugger.detach", undefined, true), sendCommand: api("debugger.command", {}, true) },
  };
  const context = vm.createContext({ chrome, setTimeout, clearTimeout });
  vm.runInContext(source, context);
  return { bridge: context.RawEdgeBridgeCore.createBridgeExecutor(chrome), calls, writes };
}

for (const [name, request, read] of [
  ["activateTab", { op: "activateTab", payload: { tabId: 11 } }, "tabs.get"],
  ["Target.activateTarget", browser("Target.activateTarget", { targetId: "11" }), "tabs.get"],
  ["Target.closeTarget", browser("Target.closeTarget", { targetId: "11" }), "tabs.get"],
  ["Raw.updateTab", browser("Raw.updateTab", { tabId: 11, update: { pinned: true } }), "tabs.get"],
  ["Raw.insertCSS", browser("Raw.insertCSS", { tabId: 11, css: "body{}" }), "tabs.get"],
  ["Raw.removeCSS", browser("Raw.removeCSS", { tabId: 11, css: "body{}" }), "tabs.get"],
  ["Raw.closeBrowser", browser("Raw.closeBrowser", { confirm: true }), "windows.getAll"],
]) {
  test("Browser API cancellation during " + name + " lookup cannot issue a later write", async () => {
    const entered = deferred(), gate = deferred();
    const { bridge, writes } = world({ [read]: async () => { entered.resolve(); return await gate.promise; } });
    const controller = new AbortController();
    const pending = bridge.execute(request, { signal: controller.signal });
    const rejected = assert.rejects(pending, (error) => /REQUEST_CANCELLED/.test(error.message) && !/SIDE_EFFECT_UNKNOWN/.test(error.message));
    await entered.promise; controller.abort(); await rejected;
    gate.resolve(read === "windows.getAll" ? [{ id: 1 }, { id: 2 }] : tab);
    await turn(); await turn();
    assert.deepEqual(writes, [], "a cancelled lookup must never resume the mutation chain");
  });
}

for (const [name, request, write, result] of [
  ["activateTab", { op: "activateTab", payload: { tabId: 11 } }, "tabs.update", tab],
  ["Raw.groupTabs", browser("Raw.groupTabs", { tabIds: [11], title: "fixture" }), "tabs.group", 7],
  ["Raw.closeBrowser", browser("Raw.closeBrowser", { confirm: true }), "windows.remove", undefined],
  ["Raw.proxySet", browser("Raw.proxySet", { value: { mode: "direct" } }), "proxy.set", undefined],
  ["Raw.proxyClear", browser("Raw.proxyClear"), "proxy.clear", undefined],
]) {
  test("Browser API cancellation after " + name + " dispatch reports unknown and stops subsequent steps", async () => {
    const entered = deferred(), gate = deferred();
    const { bridge, calls, writes } = world({ [write]: async () => { entered.resolve(); return await gate.promise; } });
    const controller = new AbortController();
    const pending = bridge.execute(request, { signal: controller.signal });
    const rejected = assert.rejects(pending, /REQUEST_CANCELLED.*SIDE_EFFECT_UNKNOWN/);
    await entered.promise; controller.abort(); await rejected;
    const count = calls.length;
    gate.resolve(result); await turn(); await turn();
    assert.equal(calls.length, count, "late completion must not resume the cancelled multi-step API");
    assert.deepEqual(writes, [write]);
  });
}

test("Cancellation during proxy readback retains the uncertainty of the earlier dispatched write", async () => {
  const entered = deferred(), gate = deferred();
  const { bridge, writes } = world({ "proxy.get": async () => { entered.resolve(); return await gate.promise; } });
  const controller = new AbortController();
  const pending = bridge.execute(browser("Raw.proxySet", { value: { mode: "direct" } }), { signal: controller.signal });
  const rejected = assert.rejects(pending, /REQUEST_CANCELLED.*SIDE_EFFECT_UNKNOWN/);
  await entered.promise; controller.abort(); await rejected;
  gate.resolve({ value: { mode: "direct" } }); await turn();
  assert.deepEqual(writes, ["proxy.set"]);
});

for (const [name, request, write] of [
  ["createTab", { op: "createTab", payload: { url: "about:blank" } }, "tabs.create"],
  ["closeTab", { op: "closeTab", payload: { tabId: 11 } }, "tabs.remove"],
  ["restoreClosedTab", { op: "restoreClosedTab", payload: {} }, "sessions.restore"],
  ["Target.createTarget", browser("Target.createTarget", { url: "about:blank" }), "tabs.create"],
  ["Browser.setWindowBounds", browser("Browser.setWindowBounds", { windowId: 1, bounds: { width: 800 } }), "windows.update"],
  ["Browser.cancelDownload", browser("Browser.cancelDownload", { guid: 1 }), "downloads.cancel"],
  ["Raw.notify", browser("Raw.notify", { title: "fixture" }), "notifications.create"],
  ["Raw.clearBrowsingData", browser("Raw.clearBrowsingData", { dataTypes: { cache: true } }), "browsingData.remove"],
  ["Raw.cookiesSet", browser("Raw.cookiesSet", { details: { url: "https://fixture.invalid", name: "fixture" } }), "cookies.set"],
  ["Raw.cookiesRemove", browser("Raw.cookiesRemove", { details: { url: "https://fixture.invalid", name: "fixture" } }), "cookies.remove"],
  ["Raw.ungroupTabs", browser("Raw.ungroupTabs", { tabIds: [11] }), "tabs.ungroup"],
  ["Raw.download", browser("Raw.download", { options: { url: "https://fixture.invalid/file" } }), "downloads.download"],
  ["Raw.cancelDownload", browser("Raw.cancelDownload", { id: 1 }), "downloads.cancel"],
  ["Raw.setExtensionEnabled", browser("Raw.setExtensionEnabled", { id: "fixture-extension", enabled: false }), "management.setEnabled"],
]) {
  test("Dispatched " + name + " cannot report successful cancellation or resume after a late browser response", async () => {
    const entered = deferred(), gate = deferred();
    const { bridge, calls, writes } = world({ [write]: async () => { entered.resolve(); return await gate.promise; } });
    const controller = new AbortController();
    const pending = bridge.execute(request, { signal: controller.signal });
    const rejected = assert.rejects(pending, /REQUEST_CANCELLED.*SIDE_EFFECT_UNKNOWN/);
    await entered.promise; controller.abort(); await rejected;
    gate.resolve(tab); await turn(); await turn();
    assert.deepEqual(writes, [write]);
    assert.deepEqual(calls, [write]);
  });
}

test("A browser mutation rejection remains uncertain rather than claiming it had no effects", async () => {
  const { bridge } = world({ "downloads.download": async () => { throw new Error("browser response lost"); } });
  await assert.rejects(bridge.execute(browser("Raw.download", { options: { url: "https://fixture.invalid/file" } })), /browser response lost.*SIDE_EFFECT_UNKNOWN/);
});
