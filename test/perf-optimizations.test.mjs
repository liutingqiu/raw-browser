import "./_setup.mjs";
import { mcpClient } from "../test-support/mcp-client.mjs";

import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

import { createBridgeClient, resolveBridgeConfig, resolveHelpersPath, PAGE_HELPERS_VERSION } from "../scripts/raw-bridge.mjs";
import { claimTab, ownerOf, ownedTabIds, pruneRegistry, readRegistry } from "../scripts/tab-owners.mjs";
import { accessFor, readPermissions } from "../scripts/permissions.mjs";

const REPO = path.resolve(import.meta.dirname, "..");
const MCP_SCRIPT = path.join(REPO, "mcp", "raw-browser-mcp.mjs");
const STUB_CLI = path.join(REPO, "test-support", "stub-bridge.mjs");
const BRIDGE_CORE = path.join(REPO, "edge-bridge", "extension", "bridge-core.js");
const HELPERS_SOURCE = fs.readFileSync(resolveHelpersPath(), "utf8");
const BUILT_HOST = path.join(
  REPO,
  "edge-bridge",
  "host",
  "bin",
  "Release",
  "net9.0",
  process.platform === "win32" ? "raw-edge-bridge.exe" : "raw-edge-bridge",
);

/* ------------------------------------------------------------------ *
 * Shared RFC 6455 Mock Bridge helpers
 * ------------------------------------------------------------------ */

function wsFrame(text) {
  const payload = Buffer.from(text, "utf8");
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  if (payload.length < 65536) {
    const header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(payload.length), 2);
  return Buffer.concat([header, payload]);
}

function attachWsDecoder(socket, onMessage) {
  let buf = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buf.length < offset + maskLen + len) return;
      const mask = masked ? buf.subarray(offset, offset + 4) : null;
      const payload = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len));
      buf = buf.subarray(offset + maskLen + len);
      if (mask) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      if (opcode === 0x8) {
        if (!socket.writableEnded && !socket.destroyed) {
          try { socket.end(Buffer.from([0x88, 0x00])); } catch { /* ignore */ }
        }
        return;
      }
      if (opcode === 0x1) onMessage(payload.toString("utf8"));
    }
  });
}

function createTabVm(tab, onSideEffect = () => {}) {
  const genericEl = {
    tagName: "DIV",
    innerText: `text-${tab.id}-nav${tab.navCount}`,
    textContent: `text-${tab.id}-nav${tab.navCount}`,
    outerHTML: `<div id="main">nav${tab.navCount}</div>`,
  };
  const selectEl = {
    tagName: "SELECT",
    options: [{ value: "b", label: "B", text: "B" }],
    _value: "a",
    get value() { return this._value; },
    set value(v) { onSideEffect("select"); this._value = v; },
    dispatchEvent() {},
  };
  const find = (selector) => {
    const sel = selector && typeof selector === 'object' ? selector.selector ?? selector.ref : selector;
    return sel === '#select' ? selectEl : genericEl;
  };
  const ctx = {
    location: { href: tab.url },
    document: {
      title: tab.title,
      body: { innerText: `body-${tab.id}` },
      documentElement: {
        outerHTML: `<html><body>nav${tab.navCount}</body></html>`,
        setAttribute() {},
      },
      querySelector: find,
    },
    scrollX: 0,
    scrollY: 0,
    scrollBy(_dx, dy) { ctx.scrollY += Number(dy) || 0; },
    setTimeout,
    clearTimeout,
    Event: class { constructor(type, init) { this.type = type; this.bubbles = !!init?.bubbles; } },
  };
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  return {
    ctx,
    installHelpers(ver) {
      ctx.__mai = {
        contractVersion: 2,
        find,
        rect() { return { x: 42, y: 24, w: 80, h: 20 }; },
        snapshot() { return `[0] button "Go"\nnav${tab.navCount}`; },
        snapshotData() {
          return {
            title: tab.title, url: tab.url, snapshot: this.snapshot(),
            snapshotId: `snapshot-${tab.id}-${tab.navCount}`, documentId: `document-${tab.id}-${tab.navCount}`,
            elements: [{ index: 0, tag: 'button', type: '', label: 'Go' }], truncated: false,
          };
        },
        setValue(_sel, val) { onSideEffect("fill"); return { ok: true, strategy: "input", length: String(val).length }; },
      };
      if (ver) ctx.__rawHelpersVer = ver;
    },
  };
}

function startMockBridge(token) {
  let nextTabId = 201;
  let nextGroupId = 10;
  const tabs = new Map();
  const groups = new Map();
  const openSockets = new Set();
  const stats = {
    wsConnections: 0,
    helpersInjections: 0,
    evalCalls: 0,
    inFlightEvals: 0,
    maxConcurrentEvals: 0,
    httpCalls: [],
    evalErrors: [],
    evalErrorsAfterExec: [],
    sideEffects: [],
  };

  function makeTab(id, url = "https://mock.test/") {
    const tab = { id: String(id), title: `Tab ${id}`, url, active: id === "201", windowId: 1, groupId: -1, navCount: 0 };
    tab._vm = createTabVm(tab, (kind) => stats.sideEffects.push(kind));
    tabs.set(tab.id, tab);
    return tab;
  }
  makeTab("201", "https://mock.test/one");
  makeTab("202", "https://mock.test/two");

  const server = http.createServer((req, res) => {
    stats.httpCalls.push(`${req.method} ${req.url}`);
    if (req.headers["x-raw-bridge-token"] !== token) {
      res.writeHead(401);
      res.end("unauthorized");
      return;
    }
    if (req.url === "/json/version") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ Browser: "RawChromeBridge/0.9.2", "Protocol-Version": "1.3", "Raw-Extension-Version": "0.9.2" }));
      return;
    }
    if (req.url === "/json/list") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([...tabs.values()].map(({ _vm, navCount, ...pub }) => pub)));
      return;
    }
    if (req.url?.startsWith("/json/new")) {
      const tab = makeTab(String(++nextTabId), "about:blank");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: tab.id, type: "page", title: tab.title, url: tab.url }));
      return;
    }
    if (req.url?.startsWith("/json/close/")) {
      const id = decodeURIComponent(req.url.slice("/json/close/".length));
      tabs.delete(id);
      res.writeHead(200);
      res.end("Target is closing");
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.on("upgrade", (req, socket) => {
    stats.wsConnections++;
    openSockets.add(socket);
    socket.on("close", () => openSockets.delete(socket));
    const accept = crypto
      .createHash("sha1")
      .update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const parsedUrl = new URL(req.url, "http://127.0.0.1");
    const pageMatch = /^\/devtools\/page\/([^/]+)$/.exec(parsedUrl.pathname);
    const pageTabId = pageMatch ? decodeURIComponent(pageMatch[1]) : null;

    attachWsDecoder(socket, async (raw) => {
      const msg = JSON.parse(raw);
      const { id, method, params = {} } = msg;
      const reply = (result) => {
        if (!socket.destroyed) socket.write(wsFrame(JSON.stringify({ id, result })));
      };
      if (method === "Raw.click") {
        const tab = tabs.get(pageTabId) ?? [...tabs.values()][0];
        if (!tab._vm.ctx.__mai || tab._vm.ctx.__rawHelpersVer !== params.helpersVersion) {
          if (!params.helpersSource) return reply({ helpersRequired: true });
          stats.helpersInjections++;
          tab._vm.installHelpers(params.helpersVersion);
        }
        stats.evalCalls++;
        return reply({ clicked: params.selector, at: { x: 42, y: 24 } });
      }
      if (method === "Runtime.evaluate") {
        stats.evalCalls++;
        if (stats.evalErrors.length) {
          socket.write(wsFrame(JSON.stringify({ id, error: stats.evalErrors.shift() })));
          return;
        }
        stats.inFlightEvals++;
        if (stats.inFlightEvals > stats.maxConcurrentEvals) stats.maxConcurrentEvals = stats.inFlightEvals;
        try {
          let expr = String(params.expression ?? "");
          const delayMatch = /\/\*delay:(\d+)\*\//.exec(expr);
          if (delayMatch) await new Promise((r) => setTimeout(r, Number(delayMatch[1])));
          const tab = tabs.get(pageTabId) ?? [...tabs.values()][0];
          if (expr.includes(HELPERS_SOURCE)) {
            stats.helpersInjections++;
            tab._vm.installHelpers(PAGE_HELPERS_VERSION);
            expr = expr.replace(HELPERS_SOURCE, "'ready'");
          }
          const val = await vm.runInContext(expr, tab._vm.ctx);
          if (stats.evalErrorsAfterExec.length) {
            socket.write(wsFrame(JSON.stringify({ id, error: stats.evalErrorsAfterExec.shift() })));
            return;
          }
          return reply({ result: { value: val } });
        } catch (error) {
          return reply({ exceptionDetails: { text: String(error?.message || error) } });
        } finally {
          stats.inFlightEvals--;
        }
      }
      if (method === "Page.navigate") {
        const tab = tabs.get(pageTabId);
        if (tab) {
          tab.url = String(params.url ?? "about:blank");
          tab.navCount += 1;
          tab._vm = createTabVm(tab);
        }
        reply({ frameId: "main" });
        if (!socket.destroyed) {
          socket.write(wsFrame(JSON.stringify({ method: "Page.frameNavigated", params: { frame: { id: "main", url: params.url } } })));
          socket.write(wsFrame(JSON.stringify({ method: "Page.loadEventFired", params: {} })));
        }
        return;
      }
      if (method === "Raw.findGroup") {
        const match = [...groups.values()].find((g) => g.title === params.title);
        return reply({ groupId: match ? match.id : null });
      }
      if (method === "Raw.groupTabs") {
        let gid = Number(params.groupId);
        if (!Number.isInteger(gid) || gid <= 0) {
          gid = nextGroupId++;
          groups.set(gid, { id: gid, title: params.title ?? "g" });
        }
        for (const tid of (params.tabIds ?? []).map(String)) {
          const t = tabs.get(tid);
          if (t) t.groupId = gid;
        }
        return reply({ groupId: gid });
      }
      reply({});
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        port: server.address().port,
        stats,
        simulateNavigate(tabId, newUrl) {
          const tab = tabs.get(String(tabId));
          if (!tab) return;
          tab.url = newUrl;
          tab.navCount += 1;
          tab._vm = createTabVm(tab, (kind) => stats.sideEffects.push(kind));
        },
        dropAllSockets() {
          const closing = [...openSockets].map((s) => new Promise((done) => {
            if (s.destroyed) return done();
            s.once("close", done);
            try { s.write(Buffer.from([0x88, 0x02, 0x03, 0xe8])); } catch { /* ignore */ }
            try { s.end(); } catch { /* ignore */ }
            setTimeout(() => { try { s.destroy(); } catch { /* ignore */ } done(); }, 100).unref?.();
          }));
          return Promise.all(closing);
        },
        close: () =>
          new Promise((done) => {
            for (const s of [...openSockets]) {
              try { s.destroy(); } catch { /* ignore */ }
            }
            server.close(done);
          }),
      });
    });
  });
}

function spawnMcp(home, extraEnv = {}) {
  return mcpClient(MCP_SCRIPT, { ...process.env, HOME: home, USERPROFILE: home, RAW_HOME: home,
    RAW_BRIDGE_BROWSER: "chrome", ...extraEnv });
}

/* ------------------------------------------------------------------ *
 * 1. Bridge WS pool reuse, auto-reconnect, & page-helpers sentinel
 * ------------------------------------------------------------------ */

test("Perf/Bridge: persistent WS pool reuses sockets, auto-reconnects after drop, and caches page-helpers with nav re-injection", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "raw-perf-pool-"));
  const token = "pool-token";
  const mock = await startMockBridge(token);
  fs.writeFileSync(path.join(home, "chrome-bridge.json"), JSON.stringify({ version: 1, token, port: mock.port }));

  const client = createBridgeClient({
    browser: "chrome",
    env: { ...process.env, RAW_HOME: home, RAW_BRIDGE_BROWSER: "chrome" },
  });

  try {
    // First call injects page-helpers.js once and opens 1 WS connection.
    const t1 = await client.run(["text", "201", "#main"]);
    assert.equal(t1.ok, true);
    assert.equal(t1.value, "text-201-nav0");
    assert.equal(mock.stats.wsConnections, 1);
    assert.equal(mock.stats.helpersInjections, 1);
    const evalsAfterFirst = mock.stats.evalCalls;
    assert.equal(evalsAfterFirst, 1, "cold helper install and operation share one Runtime.evaluate");

    // Repeated helper-using calls reuse the same WS socket AND hit the in-page sentinel (1 eval per op, 0 re-injections).
    const t2 = await client.run(["text", "201", "#main"]);
    const s1 = await client.run(["snapshot", "201"]);
    const c1 = await client.run(["click", "201", "#main"]);
    const f1 = await client.run(["fill", "201", "#input", "abc"]);
    assert.equal(t2.ok, true);
    assert.equal(s1.ok, true);
    assert.equal(c1.ok, true);
    assert.equal(f1.ok, true);
    assert.equal(mock.stats.wsConnections, 1, "pooled page WS must be reused");
    assert.equal(mock.stats.helpersInjections, 1, "page-helpers.js must not be re-injected on same document");
    assert.equal(mock.stats.evalCalls - evalsAfterFirst, 4, "each warm helper op should take exactly 1 Runtime.evaluate");

    // Simulate out-of-band page navigation (destroying window.__mai without Page.enable event).
    mock.simulateNavigate("201", "https://mock.test/after-nav");
    const t3 = await client.run(["text", "201", "#main"]);
    assert.equal(t3.ok, true);
    assert.equal(t3.value, "text-201-nav1");
    assert.equal(mock.stats.helpersInjections, 2, "must automatically re-inject page-helpers after navigation");
    assert.equal(mock.stats.evalCalls - evalsAfterFirst - 4, 2, "stale guard plus one fused reinstall");

    // Verify sentinel version constant matches.
    const ver = await client.run(["eval", "201", "globalThis.__rawHelpersVer"]);
    assert.equal(ver.ok, true);
    assert.equal(ver.value, PAGE_HELPERS_VERSION);

    // Drop the underlying WebSocket from the server side; next call must auto-reconnect cleanly.
    await mock.dropAllSockets();
    await new Promise((r) => setTimeout(r, 80));
    const afterDrop = await client.run(["eval", "201", "21 * 2"]);
    assert.equal(afterDrop.ok, true, afterDrop.text);
    assert.equal(afterDrop.value, 42);
    assert.equal(mock.stats.wsConnections, 2, "must transparently reconnect after socket drop");
  } finally {
    await client.close();
    await mock.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * 2. MCP in-process fast path, multi-tab concurrency, & RAW_CLI fallback
 * ------------------------------------------------------------------ */

test("Bridge never replays mutating actions after -32000 missing-context errors and still refreshes on sentinel loss", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "raw-context-retry-"));
  const mock = await startMockBridge("context-token");
  fs.writeFileSync(path.join(home, "chrome-bridge.json"), JSON.stringify({ token: "context-token", port: mock.port }));
  const client = createBridgeClient({ browser: "chrome", env: { ...process.env, RAW_HOME: home } });
  try {
    assert.equal((await client.run(["fill", "201", "#input", "warm"])).ok, true);
    mock.stats.sideEffects.length = 0;
    const missing = { code: -32000, message: "Cannot find context with specified id" };
    // Simulate Chromium returning -32000 missing-context AFTER the script/microtasks already mutated the page.
    mock.stats.evalErrorsAfterExec.push(missing);
    let before = mock.stats.evalCalls;
    assert.equal((await client.run(["fill", "201", "#input", "once-only"])).ok, false);
    assert.equal(mock.stats.evalCalls - before, 1, "fill must not replay after missing-context error");
    assert.deepEqual(mock.stats.sideEffects, ["fill"], "fill side effect must run strictly once");

    mock.stats.sideEffects.length = 0;
    mock.stats.evalErrorsAfterExec.push(missing);
    before = mock.stats.evalCalls;
    assert.equal((await client.run(["select", "201", "#select", "b"])).ok, false);
    assert.equal(mock.stats.evalCalls - before, 1, "select must not replay after missing-context error");
    assert.deepEqual(mock.stats.sideEffects, ["select"], "select side effect must run strictly once");

    mock.stats.evalErrors.push({ code: -32000, message: "Execution context was destroyed." });
    before = mock.stats.evalCalls;
    assert.equal((await client.run(["fill", "201", "#input", "ambiguous"])).ok, false);
    assert.equal(mock.stats.evalCalls - before, 1);

    // Clean sentinel-based re-injection after navigation still succeeds in one retry.
    mock.simulateNavigate("201", "https://mock.test/after-nav");
    mock.stats.sideEffects.length = 0;
    assert.equal((await client.run(["fill", "201", "#input", "after-nav"])).ok, true);
    assert.deepEqual(mock.stats.sideEffects, ["fill"], "sentinel recovery runs side effect strictly once");
  } finally {
    await client.close();
    await mock.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Perf/MCP: in-process fast path runs distinct tabs concurrently while keeping RAW_CLI subprocess fallback intact", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "raw-perf-mcp-"));
  const token = "mcp-perf-token";
  const mock = await startMockBridge(token);
  fs.writeFileSync(path.join(home, "chrome-bridge.json"), JSON.stringify({ version: 1, token, port: mock.port }));

  const mcp = spawnMcp(home);
  try {
    await mcp.call("initialize", { protocolVersion: "2024-11-05" });
    await mcp.tool("raw_claim", { label: "worker", tabId: "201" });
    await mcp.tool("raw_claim", { label: "worker", tabId: "202" });

    // Confirm both page sockets are ready before timing concurrent dispatch.
    for (const tabId of ["201", "202"]) {
      const warm = await mcp.tool("raw_eval", { tabId, expression: JSON.stringify(tabId) });
      assert.equal(warm.isError, false, warm.text);
      assert.equal(warm.text, tabId);
    }
    const warmConnections = mock.stats.wsConnections;

    // Fire two 80ms evals concurrently on two different tabs.
    // Under a global serial queue this would take >= 160ms with maxConcurrentEvals === 1.
    // With per-tab concurrent scheduling + in-process pool, both run simultaneously (~85ms, maxConcurrentEvals === 2).
    mock.stats.maxConcurrentEvals = 0;
    const t0 = performance.now();
    const [r1, r2] = await Promise.all([
      mcp.tool("raw_eval", { tabId: "201", expression: "/*delay:80*/ 'tab-201'" }),
      mcp.tool("raw_eval", { tabId: "202", expression: "/*delay:80*/ 'tab-202'" }),
    ]);
    const elapsed = performance.now() - t0;

    assert.equal(r1.isError, false, r1.text);
    assert.equal(r2.isError, false, r2.text);
    assert.equal(r1.text, "tab-201");
    assert.equal(r2.text, "tab-202");
    assert.equal(mock.stats.maxConcurrentEvals, 2, "distinct tabs must execute truly concurrently");
    assert.ok(elapsed < 150, `expected concurrent execution < 150ms, took ${elapsed.toFixed(1)}ms`);
    assert.equal(mock.stats.wsConnections, warmConnections, "concurrent evals must reuse both page sockets");

    // Verify per-tab FIFO serialization: two ops on the SAME tab must not overlap.
    mock.stats.maxConcurrentEvals = 0;
    const [s1, s2] = await Promise.all([
      mcp.tool("raw_eval", { tabId: "201", expression: "/*delay:40*/ (window.__seq = (window.__seq || 0) + 1)" }),
      mcp.tool("raw_eval", { tabId: "201", expression: "(window.__seq = (window.__seq || 0) + 1)" }),
    ]);
    assert.equal(s1.text, "1");
    assert.equal(s2.text, "2");
    assert.equal(mock.stats.maxConcurrentEvals, 1, "same-tab ops must remain strictly serialized");

    // Verify in-process WS pool reuse inside MCP across consecutive raw_run steps.
    const wsBefore = mock.stats.wsConnections;
    const ran = await mcp.tool("raw_run", {
      tabId: "201",
      code: "const a = await page.text('#main'); const b = await page.eval('1+1'); return a + ':' + b;",
    });
    assert.equal(ran.isError, false, ran.text);
    assert.match(ran.text, /text-201-nav0:2/);
    assert.equal(mock.stats.wsConnections, wsBefore, "raw_run should reuse already-pooled WS connection");
  } finally {
    await mcp.close();
    await mock.close();
  }

  // Verify subprocess fallback when RAW_CLI points to an external stub script.
  const stubState = path.join(home, "stub-tabs.json");
  fs.writeFileSync(
    stubState,
    JSON.stringify({
      nextId: 1,
      nextGroupId: 50,
      tabs: [{ id: "777", url: "https://stub.test/", title: "stub", active: true, windowId: 1, groupId: -1 }],
    }),
  );
  const stubMcp = spawnMcp(home, { RAW_BRIDGE_BROWSER: "edge", RAW_CLI: STUB_CLI, STUB_TABS: stubState });
  try {
    await stubMcp.call("initialize", { protocolVersion: "2024-11-05" });
    const tabs = await stubMcp.tool("raw_tabs");
    assert.equal(tabs.isError, false, tabs.text);
    assert.ok(JSON.parse(tabs.text).some((t) => t.id === "777"), "overridden RAW_CLI must use subprocess fallback");
  } finally {
    await stubMcp.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * 3. stat-driven caches invalidate immediately after external writes
 * ------------------------------------------------------------------ */

test("Perf/StateCache: tab-owners, permissions, and bridge config caches invalidate immediately on external process writes", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "raw-perf-cache-"));
  try {
    const ownersFile = path.join(home, "tab-owners-chrome.json");
    const permsFile = path.join(home, "permissions.json");
    const bridgeFile = path.join(home, "chrome-bridge.json");
    const sessionsFile = path.join(home, "chrome-sessions.json");

    // 1. tab-owners cache + external process atomic write
    claimTab("agent-a", "10", { file: ownersFile });
    assert.equal(ownerOf("10", { file: ownersFile }), "agent-a");
    // Warm cache read
    assert.deepEqual(ownedTabIds("agent-a", { file: ownersFile }), ["10"]);
    // No-op prune leaves state intact
    pruneRegistry(["10"], { file: ownersFile });
    assert.equal(ownerOf("10", { file: ownersFile }), "agent-a");

    // External process updates tab-owners.json via atomic rename
    const extOwner = spawnSync(
      process.execPath,
      [
        "-e",
        `const fs = require('node:fs');
         const file = process.argv[1];
         const tmp = file + '.ext.tmp';
         fs.writeFileSync(tmp, JSON.stringify({
           version: 1,
           owners: { 'agent-b': { label: 'agent-b', tabs: ['10', '11'], updatedAt: Date.now() } },
           tabs: { '10': 'agent-b', '11': 'agent-b' },
           groups: {}
         }));
         fs.renameSync(tmp, file);`,
        ownersFile,
      ],
      { encoding: "utf8" },
    );
    assert.equal(extOwner.status, 0, extOwner.stderr);
    assert.equal(ownerOf("10", { file: ownersFile }), "agent-b", "owner cache must refresh immediately after external write");
    assert.deepEqual(readRegistry(ownersFile).owners["agent-b"].tabs, ["10", "11"]);

    // 2. permissions cache + external process write
    fs.writeFileSync(permsFile, JSON.stringify({ version: 1, defaultAccess: "allow", origins: {} }));
    assert.equal(accessFor("https://ext.test/", { file: permsFile }).decision, "allow");

    const extPerm = spawnSync(
      process.execPath,
      [
        "-e",
        `const fs = require('node:fs');
         const file = process.argv[1];
         const tmp = file + '.ext.tmp';
         fs.writeFileSync(tmp, JSON.stringify({
           version: 1,
           defaultAccess: 'ask',
           origins: { 'https://ext.test': { access: 'deny', approvedAt: Date.now() } }
         }));
         fs.renameSync(tmp, file);`,
        permsFile,
      ],
      { encoding: "utf8" },
    );
    assert.equal(extPerm.status, 0, extPerm.stderr);
    assert.equal(accessFor("https://ext.test/", { file: permsFile }).decision, "deny", "permissions cache must refresh immediately");
    assert.equal(readPermissions(permsFile).defaultAccess, "ask");

    // 3. resolveBridgeConfig cache + external process session update
    fs.writeFileSync(bridgeFile, JSON.stringify({ version: 1, token: "tok-1", port: 9334 }));
    fs.writeFileSync(
      sessionsFile,
      JSON.stringify({ sessions: [{ pid: process.pid, port: 9335, profileId: "p1", email: "a@test" }] }),
    );
    assert.equal(resolveBridgeConfig({ browser: "chrome", env: { RAW_HOME: home } }).port, 9335);

    const extSess = spawnSync(
      process.execPath,
      [
        "-e",
        `const fs = require('node:fs');
         const file = process.argv[1];
         const tmp = file + '.ext.tmp';
         fs.writeFileSync(tmp, JSON.stringify({
           sessions: [{ pid: Number(process.argv[2]), port: 9340, profileId: 'p1', email: 'a@test', token: 'tok-2' }]
         }));
         fs.renameSync(tmp, file);`,
        sessionsFile,
        String(process.pid),
      ],
      { encoding: "utf8" },
    );
    assert.equal(extSess.status, 0, extSess.stderr);
    const updated = resolveBridgeConfig({ browser: "chrome", env: { RAW_HOME: home } });
    assert.equal(updated.port, 9340, "sessions cache must refresh immediately after external write");
    assert.equal(updated.token, "tok-2");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * 4. Extension non-blocking coalesced overlay & quiet methods
 * ------------------------------------------------------------------ */

test("Perf/Extension: bridge-core throttles repeat overlay refreshes off critical path and cleans up on detach", async () => {
  const source = fs.readFileSync(BRIDGE_CORE, "utf8");
  const ctx = vm.createContext({
    navigator: { userAgent: "Mock Chrome", userAgentData: { brands: [{ brand: "Chrome", version: "140" }] } },
    setTimeout,
    clearTimeout,
    Date,
  });
  vm.runInContext(source, ctx, { filename: "bridge-core.js" });
  const { createBridgeExecutor } = ctx.RawEdgeBridgeCore;

  let execCalls = 0;
  const chromeApi = {
    tabs: {
      async get(tabId) {
        return { id: Number(tabId), title: "T", url: "https://a.test/", active: true, windowId: 1 };
      },
      async query() {
        return [{ id: 11, title: "T", url: "https://a.test/", active: true, windowId: 1 }];
      },
    },
    debugger: {
      async attach() {},
      async detach() {},
      async sendCommand(_target, method) {
        return { ok: true, method };
      },
    },
    scripting: {
      async insertCSS() {},
      async removeCSS() {},
      async executeScript() {
        execCalls++;
        await new Promise((r) => setTimeout(r, 25));
        return [{ result: null }];
      },
    },
  };

  const bridge = createBridgeExecutor(chromeApi);
  // First command injects CSS + glow once.
  await bridge.execute({ op: "cdp", payload: { tabId: 11, method: "Page.enable" } });
  const afterFirst = execCalls;
  assert.ok(afterFirst >= 2, "first attach should run initial overlay sync + glow");

  // 10 rapid commands should NOT block on the 25ms executeScript IPC!
  const t0 = performance.now();
  for (let i = 0; i < 10; i++) {
    await bridge.execute({ op: "cdp", payload: { tabId: 11, method: "Runtime.evaluate", params: { expression: "1" } } });
  }
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 40, `10 rapid CDP commands must not block on 25ms executeScript (took ${elapsed.toFixed(1)}ms)`);
  assert.equal(execCalls, afterFirst, "rapid commands inside throttle window must coalesce instead of firing 40 executeScripts");

  // Wait past the 350ms throttle window: the single coalesced trailing refresh fires!
  await new Promise((r) => setTimeout(r, 420));
  assert.ok(execCalls > afterFirst, "coalesced trailing overlay refresh should fire after throttle window");
  assert.ok(execCalls <= afterFirst + 2, `expected at most 1 coalesced refresh (2 calls), got ${execCalls - afterFirst}`);

  // Detach cleans up cleanly without leaking pending timers.
  await bridge.execute({ op: "detachTab", payload: { tabId: 11 } });
});

/* ------------------------------------------------------------------ *
 * 5. C# Native Host: non-HoL concurrent dispatch & EOF fail-fast
 * ------------------------------------------------------------------ */

function nativeFrame(message) {
  const payload = Buffer.from(JSON.stringify(message));
  const size = Buffer.alloc(4);
  size.writeInt32LE(payload.length, 0);
  return Buffer.concat([size, payload]);
}

async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitForHostPort(child, root, token) {
  const sessions = path.join(root, "chrome-sessions.json");
  const deadline = Date.now() + 15_000;
  let lastError;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`native host exited before it was ready (${child.exitCode ?? child.signalCode})`);
    }
    try {
      // The configured port is a starting point. Use the port this host claimed.
      const { sessions: entries } = JSON.parse(fs.readFileSync(sessions, "utf8"));
      const port = entries.find((entry) => entry.pid === child.pid)?.port;
      if (port) {
        const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
          headers: { "X-Raw-Bridge-Token": token },
          signal: AbortSignal.timeout(1000),
        });
        await response.text();
        if (response.ok) return port;
        lastError = new Error(`HTTP ${response.status} from native host on port ${port}`);
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("native host did not become ready within 15 seconds", { cause: lastError });
}

async function openHostWebSocket(port, token) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/devtools/page/101?token=${encodeURIComponent(token)}`);
  const listeners = new AbortController();
  const { signal } = listeners;
  let timer;
  try {
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { signal });
      ws.addEventListener("error", (event) => {
        reject(new Error(`native host WebSocket handshake failed on port ${port}`, { cause: event.error ?? event.message }));
      }, { signal });
      ws.addEventListener("close", (event) => {
        reject(new Error(`native host WebSocket closed during handshake on port ${port} (${event.code})`));
      }, { signal });
      timer = setTimeout(() => reject(new Error(`native host WebSocket handshake timed out on port ${port}`)), 5_000);
    });
    return ws;
  } catch (error) {
    ws.close();
    throw error;
  } finally {
    clearTimeout(timer);
    listeners.abort();
  }
}

function startHost(root, name, token, port) {
  const exeName = `raw-chrome-bridge-${name}${process.platform === "win32" ? ".exe" : ""}`;
  const exe = path.join(root, exeName);
  const srcDir = path.dirname(BUILT_HOST);
  const srcName = path.basename(BUILT_HOST);
  const srcStem = srcName.replace(/\.exe$/i, "");
  for (const file of fs.readdirSync(srcDir)) {
    if (!file.startsWith(srcStem)) continue;
    const source = path.join(srcDir, file);
    if (!fs.statSync(source).isFile()) continue;
    fs.copyFileSync(source, path.join(root, file === srcName ? exeName : file));
  }
  if (process.platform !== "win32") fs.chmodSync(exe, 0o755);
  const config = path.join(root, "chrome-bridge.json");
  fs.writeFileSync(config, JSON.stringify({ version: 1, token, port }));
  const child = spawn(exe, [], {
    cwd: root,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, RAW_HOME: root, RAW_BRIDGE_CONFIG: config, RAW_BRIDGE_LOG: "0", RAW_BRIDGE_BROWSER: "chrome", DOTNET_ROLL_FORWARD: "Major" },
  });
  child.stderr.setEncoding("utf8");
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const started = once(child, "spawn");
  const exited = new Promise((resolve) => child.once("close", resolve));
  const ready = async () => {
    try {
      await started;
      return await waitForHostPort(child, root, token);
    } catch (error) {
      throw new Error(`native host ${name} failed to start${stderr.trim() ? `\n${stderr.trim()}` : ""}`, { cause: error });
    }
  };
  return { child, ready, exited };
}

async function stopHost(host) {
  if (!host) return;
  host.child.kill("SIGKILL");
  await host.exited;
}

async function waitForHostExit(host) {
  let timer;
  try {
    return await Promise.race([
      host.exited,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("native host did not exit within 3 seconds of stdin EOF")), 3_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test(
  "Perf/Host: single WebSocket dispatches concurrently without HoL blocking, tolerates malformed JSON, and fails fast on EOF",
  { skip: !fs.existsSync(BUILT_HOST) ? "C# host not built" : false, timeout: 30_000 },
  async () => {
    const token = "host-perf-test-token";
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "raw-host-perf-"));
    const occupied = net.createServer();
    const occupiedSockets = new Set();
    occupied.on("connection", (socket) => {
      occupiedSockets.add(socket);
      socket.on("close", () => occupiedSockets.delete(socket));
    });
    let host;
    let ws;
    try {
      await new Promise((resolve, reject) => {
        occupied.once("error", reject);
        occupied.listen(0, "127.0.0.1", resolve);
      });
      const configuredPort = occupied.address().port;
      host = startHost(root, "test", token, configuredPort);
      const { child } = host;
      const port = await host.ready();
      assert.notEqual(port, configuredPort, "native host must fall back when the configured port is occupied");

      child.stdin.write(nativeFrame({ kind: "hello", extensionId: "test", version: "0.9.2", protocolVersion: "1", profileId: "test-profile", capabilities: ["client-lifecycle-v1"], userAgent: "Test/1" }));
      child.stdin.write(nativeFrame([])); // wrong JSON root must not poison pooled buffers
      child.stdin.write(nativeFrame(null));

      const nativeRequests = new EventEmitter();
      let outBuf = Buffer.alloc(0);
      child.stdout.on("data", (chunk) => {
        outBuf = Buffer.concat([outBuf, chunk]);
        while (outBuf.length >= 4) {
          const len = outBuf.readInt32LE(0);
          if (outBuf.length < 4 + len) break;
          const msg = JSON.parse(outBuf.subarray(4, 4 + len).toString("utf8"));
          outBuf = outBuf.subarray(4 + len);
          if (msg.kind !== "request") continue;
          const delayMs = Number(msg.payload?.params?.delayMs ?? 0);
          if (delayMs < 0) {
            nativeRequests.emit("unanswered");
            continue;
          }
          const respond = () => {
            if (!child.stdin.destroyed && child.stdin.writable) {
              child.stdin.write(nativeFrame({ kind: "response", requestId: msg.requestId, ok: true, result: { tag: msg.payload?.params?.tag ?? "" } }));
            }
          };
          if (delayMs === 0) respond();
          else setTimeout(respond, delayMs);
        }
      });

      ws = await openHostWebSocket(port, token);

      const pending = new Map();
      ws.addEventListener("message", (ev) => {
        const msg = JSON.parse(String(ev.data));
        const p = pending.get(msg.id);
        if (!p) return;
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message));
        else p.resolve(msg.result);
      });
      ws.addEventListener("close", () => {
        for (const p of pending.values()) p.reject(new Error("ws closed"));
        pending.clear();
      });
      ws.addEventListener("error", () => {
        for (const p of pending.values()) p.reject(new Error("ws error"));
        pending.clear();
      });

      const send = (id, method, params) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => { pending.delete(id); reject(new Error("host WS reply deadline: " + method)); }, 5_000);
          const entry = {
            resolve(value) { clearTimeout(timer); resolve(value); },
            reject(error) { clearTimeout(timer); reject(error); },
          };
          pending.set(id, entry);
          try { ws.send(JSON.stringify({ id, method, params })); }
          catch (error) { pending.delete(id); entry.reject(error); }
        });

      // 1. Send malformed JSON + wrong-typed field; connection must stay alive and keep serving.
      ws.send("{not-valid-json");
      ws.send(JSON.stringify({ id: 999, method: 12345 }));

      // More than one 64 KB receive buffer: exercise fragmented WS assembly,
      // UTF-8 boundaries, pooled native payloads, and a smaller following frame.
      const largeTag = "fragment-中😀".repeat(12000);
      assert.equal((await send(1000, "Runtime.evaluate", { tag: largeTag })).tag, largeTag);
      assert.equal((await send(1001, "Runtime.evaluate", { tag: "small" })).tag, "small");

      // 2. HoL test: slow 250ms request followed immediately by 5 fast 0ms requests on the SAME WS.
      const slowStart = performance.now();
      const slowPromise = send(1, "Runtime.evaluate", { delayMs: 250, tag: "slow" });
      const fastPromises = [2, 3, 4, 5, 6].map((id) =>
        send(id, "Runtime.evaluate", { delayMs: 0, tag: `fast-${id}` }).then((res) => ({
          tag: res.tag,
          elapsed: performance.now() - slowStart,
        })),
      );

      const [slowRes, fastResults] = await Promise.all([slowPromise, Promise.all(fastPromises)]);
      for (const r of fastResults) {
        assert.ok(r.elapsed < 150, `fast request ${r.tag} was HoL-blocked (${r.elapsed.toFixed(1)}ms)`);
      }
      assert.equal(slowRes.tag, "slow");

      // 3. EOF fail-fast test: send an unanswered request, close host stdin, verify rapid failure (< 500ms).
      const requested = once(nativeRequests, "unanswered", { signal: AbortSignal.timeout(5_000) });
      const hanging = send(7, "Runtime.evaluate", { delayMs: -1, tag: "hang" });
      await Promise.race([requested, hanging.then(() => assert.fail("native request answered before EOF"))]);
      const eofStart = performance.now();
      child.stdin.end();
      await assert.rejects(hanging, /closed|ws error/i);
      const eofMs = performance.now() - eofStart;
      assert.ok(eofMs < 500, `pending request should fail fast on native EOF, took ${eofMs.toFixed(1)}ms`);
    } finally {
      ws?.close();
      for (const socket of occupiedSockets) socket.destroy();
      if (occupied.listening) await new Promise((resolve) => occupied.close(resolve));
      await stopHost(host);
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "Perf/NativeHost: EOF mid-payload returns pooled buffer cleanly and fails pending requests fast",
  { skip: !fs.existsSync(BUILT_HOST) ? "C# host not built" : false, timeout: 30_000 },
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "raw-perf-native-half-eof-"));
    const token = "native-half-eof-token";
    let host;
    let ws;
    try {
      host = startHost(root, "half-eof", token, await freePort());
      const { child } = host;
      const port = await host.ready();
      child.stdin.write(nativeFrame({ kind: "hello", extensionId: "test", version: "0.9.2", protocolVersion: "1", profileId: "test-profile", capabilities: ["client-lifecycle-v1"], userAgent: "Test/1" }));
      ws = await openHostWebSocket(port, token);
      const pending = new Promise((resolve, reject) => {
        ws.addEventListener("message", (ev) => {
          const msg = JSON.parse(String(ev.data));
          if (msg.error) reject(new Error(msg.error.message));
          else resolve(msg.result);
        });
        ws.addEventListener("close", () => reject(new Error("ws closed")));
      });
      const requested = once(child.stdout, "data", { signal: AbortSignal.timeout(5_000) });
      ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: "1" } }));
      await Promise.race([requested, pending.then(() => assert.fail("native request answered before EOF"))]);
      // Write a 4-byte native frame header claiming 128 bytes, send only 12 bytes, then close stdin (mid-payload EOF).
      const header = Buffer.alloc(4);
      header.writeInt32LE(128, 0);
      const partial = Buffer.from('{"kind":"res', "utf8");
      const eofStart = performance.now();
      child.stdin.write(Buffer.concat([header, partial]));
      child.stdin.end();
      await assert.rejects(pending, /closed/i);
      const eofMs = performance.now() - eofStart;
      assert.ok(eofMs < 500, `mid-payload native EOF should fail fast, took ${eofMs.toFixed(1)}ms`);
      ws.close();
      const exitCode = await waitForHostExit(host);
      assert.equal(exitCode, 0, `native host must exit cleanly on mid-payload EOF, got ${exitCode}`);
    } finally {
      ws?.close();
      await stopHost(host);
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);


/* ------------------------------------------------------------------ *
 * 6. Round-2 Adversarial Review Regression Suite (P0-1..P2-8)
 * ------------------------------------------------------------------ */

test("Review/P0-1: openSocket handshake timeout evicts dead socket and AbortSignal cancels await ready without killing healthy socket", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "raw-p01-"));
  const token = "p01-token";

  // 1) Hanging TCP/upgrade server (accepts TCP + HTTP Upgrade, never sends 101).
  const hangingSockets = new Set();
  const hangServer = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end("[]");
  });
  hangServer.on("upgrade", (_req, socket) => {
    hangingSockets.add(socket);
    // Intentionally never complete the WebSocket handshake.
  });
  await new Promise((r) => hangServer.listen(0, "127.0.0.1", r));
  const hangPort = hangServer.address().port;

  fs.writeFileSync(path.join(home, "chrome-bridge.json"), JSON.stringify({ version: 1, token, port: hangPort }));
  const client = createBridgeClient({
    browser: "chrome",
    env: { ...process.env, RAW_HOME: home, RAW_BRIDGE_BROWSER: "chrome" },
    connectTimeoutMs: 180,
    timeoutMs: 2_000,
  });

  try {
    // AbortSignal cancels a caller stuck in await ready promptly (< 120ms), before connectTimeoutMs.
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 40);
    const t0 = performance.now();
    const cancelled = await client.run(["eval", "201", "1+1"], { signal: ac.signal });
    const cancelMs = performance.now() - t0;
    assert.equal(cancelled.ok, false);
    assert.match(cancelled.value.error, /cancelled/i);
    assert.ok(cancelMs < 150, `AbortSignal should cancel during await ready quickly, took ${cancelMs.toFixed(1)}ms`);

    // Second caller hits connectTimeoutMs and evicts the dead CONNECTING socket from wsPool.
    const t1 = performance.now();
    const timedOut = await client.run(["eval", "201", "1+1"]);
    const timeoutMs = performance.now() - t1;
    assert.equal(timedOut.ok, false);
    assert.match(timedOut.value.error, /timed out/i);
    assert.ok(timeoutMs < 400, `connectTimeoutMs should fail promptly, took ${timeoutMs.toFixed(1)}ms`);
    assert.equal(client.poolSize(), 0, "timed-out socket must be evicted from wsPool");
  } finally {
    await client.close();
    for (const s of hangingSockets) { try { s.destroy(); } catch { /* ignore */ } }
    await new Promise((r) => hangServer.close(r));
  }

  // 2) Slow-opening healthy server (completes 101 after 90ms): cancelling caller 1 must NOT kill socket for caller 2.
  const slowSockets = new Set();
  const slowServer = http.createServer((_req, res) => { res.writeHead(200); res.end("[]"); });
  slowServer.on("upgrade", (req, socket) => {
    slowSockets.add(socket);
    const accept = crypto
      .createHash("sha1")
      .update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    setTimeout(() => {
      if (socket.destroyed) return;
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      attachWsDecoder(socket, (raw) => {
        const msg = JSON.parse(raw);
        socket.write(wsFrame(JSON.stringify({ id: msg.id, result: { result: { value: "healthy-ok" } } })));
      });
    }, 90);
  });
  await new Promise((r) => slowServer.listen(0, "127.0.0.1", r));
  fs.writeFileSync(path.join(home, "chrome-bridge.json"), JSON.stringify({ version: 1, token, port: slowServer.address().port }));

  const client2 = createBridgeClient({
    browser: "chrome",
    env: { ...process.env, RAW_HOME: home, RAW_BRIDGE_BROWSER: "chrome" },
    connectTimeoutMs: 2_000,
  });
  try {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 20);
    const p1 = client2.run(["eval", "201", "'c1'"], { signal: ac.signal });
    const p2 = client2.run(["eval", "201", "'c2'"]);
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.ok, false);
    assert.match(r1.value.error, /cancelled/i);
    assert.equal(r2.ok, true, r2.text);
    assert.equal(r2.value, "healthy-ok");
  } finally {
    await client2.close();
    for (const s of slowSockets) { try { s.destroy(); } catch { /* ignore */ } }
    await new Promise((r) => slowServer.close(r));
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Review/P0-2 & P2-4: MCP preserves implicit/explicit FIFO, raw_approve+raw_goto order, raw_visit barrier wait, and raw_wait cancellation", { timeout: 20_000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "raw-p02-"));
  const token = "p02-token";
  const mock = await startMockBridge(token);
  fs.writeFileSync(path.join(home, "chrome-bridge.json"), JSON.stringify({ version: 1, token, port: mock.port }));
  fs.writeFileSync(path.join(home, "edge-bridge.json"), JSON.stringify({ version: 1, token, port: mock.port }));
  fs.writeFileSync(
    path.join(home, "permissions.json"),
    JSON.stringify({ version: 1, defaultAccess: "ask", origins: {} }),
  );

  const client = mcpClient(MCP_SCRIPT, {
    ...process.env, HOME: home, USERPROFILE: home, RAW_HOME: home, RAW_BRIDGE_BROWSER: "chrome",
  }, { timeoutMs: 5_000 });
  const sendRpc = client.request;
  const callTool = async (name, args = {}) => {
    const { promise } = sendRpc("tools/call", { name, arguments: args });
    const msg = await promise;
    return { isError: msg.result?.isError, text: msg.result?.content?.[0]?.text ?? "" };
  };

  try {
    await sendRpc("initialize", { protocolVersion: "2024-11-05" }).promise;
    const claimed = await callTool("raw_claim", { label: "fifo", tabId: "201" });
    assert.equal(claimed.isError, false, claimed.text);

    // 1. Implicit tabId followed immediately by explicit tabId="201" must keep strict FIFO order!
    const [imp, exp] = await Promise.all([
      callTool("raw_eval", { expression: "/*delay:50*/ (window.__ord = (window.__ord || '') + 'A')" }),
      callTool("raw_eval", { tabId: "201", expression: "(window.__ord = (window.__ord || '') + 'B')" }),
    ]);
    assert.equal(imp.isError, false, imp.text);
    assert.equal(exp.isError, false, exp.text);
    assert.equal(imp.text, "A", "omitted tabId call must execute BEFORE later explicit tabId call");
    assert.equal(exp.text, "AB");

    // 2. Pipelined raw_approve + raw_goto on ask-mode origin must never race.
    const [appRes, gotoRes] = await Promise.all([
      callTool("raw_approve", { origin: "https://approved.example", scope: "session" }),
      callTool("raw_goto", { tabId: "201", url: "https://approved.example/page" }),
    ]);
    assert.equal(appRes.isError, false, appRes.text);
    assert.equal(gotoRes.isError, false, `raw_goto raced ahead of raw_approve: ${gotoRes.text}`);

    // 3. In-flight raw_visit must complete BEFORE exclusive raw_use switches browser & closes sockets.
    const [visitRes, useRes] = await Promise.all([
      callTool("raw_visit", { url: "https://approved.example/visit", expression: "/*delay:60*/ 'visit-ok'" }),
      callTool("raw_use", { browser: "edge" }),
    ]);
    assert.equal(visitRes.isError, false, `raw_use interrupted in-flight raw_visit: ${visitRes.text}`);
    assert.match(visitRes.text, /visit-ok/);
    assert.equal(useRes.isError, false, useRes.text);
    await callTool("raw_use", { browser: "chrome" });
    await callTool("raw_claim", { label: "fifo", tabId: "201" });

    // 4. P2-4: notifications/cancelled aborts raw_wait immediately instead of waiting timeoutMs.
    const waitStart = performance.now();
    const waitReq = sendRpc("tools/call", {
      name: "raw_wait",
      arguments: { tabId: "201", selector: "#never-exists", state: "detached", timeoutMs: 10_000 },
    });
    // Wait for element that is always present -> waitForSelector keeps polling because genericEl exists.
    setTimeout(() => client.cancel(waitReq.id), 60);
    const waitReply = await waitReq.promise;
    const waitElapsed = performance.now() - waitStart;
    assert.equal(waitReply.result?.isError, true);
    assert.match(waitReply.result?.content?.[0]?.text ?? "", /cancelled/i);
    assert.ok(waitElapsed < 600, `raw_wait should cancel immediately, took ${waitElapsed.toFixed(1)}ms`);
  } finally {
    await client.close();
    await mock.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Review/P1-3: visit closes temp tab even when aborted, goto cancels waitForLoad on errorText, and non-idempotent click does not replay on mid-flight drop", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "raw-p13-"));
  const token = "p13-token";
  let closedIds = [];
  let clickDownCount = 0;
  let dropNextClickRelease = false;
  const openSockets = new Set();

  const server = http.createServer((req, res) => {
    if (req.url === "/json/list") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([{ id: "301", title: "T", url: "https://a.test/", active: true, windowId: 1, groupId: -1 }]));
      return;
    }
    if (req.url?.startsWith("/json/new")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "399", type: "page", title: "", url: "about:blank" }));
      return;
    }
    if (req.url?.startsWith("/json/close/")) {
      closedIds.push(decodeURIComponent(req.url.slice("/json/close/".length)));
      res.writeHead(200);
      res.end("Target is closing");
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.on("upgrade", (req, socket) => {
    openSockets.add(socket);
    socket.on("close", () => openSockets.delete(socket));
    const accept = crypto
      .createHash("sha1")
      .update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    attachWsDecoder(socket, (raw) => {
      const msg = JSON.parse(raw);
      const { id, method, params = {} } = msg;
      if (method === "Page.enable") {
        socket.write(wsFrame(JSON.stringify({ id, result: {} })));
        return;
      }
      if (method === "Page.navigate") {
        if (String(params.url).includes("fail-nav")) {
          socket.write(wsFrame(JSON.stringify({ id, result: { errorText: "net::ERR_NAME_NOT_RESOLVED" } })));
          return;
        }
        // Slow navigation for visit cancel test: never fire loadEventFired.
        socket.write(wsFrame(JSON.stringify({ id, result: { frameId: "f1" } })));
        return;
      }
      if (method === "Runtime.evaluate") {
        const expr = String(params.expression ?? "");
        if (expr.includes("typeof window.__mai")) {
          socket.write(wsFrame(JSON.stringify({ id, result: { result: { value: true } } })));
          return;
        }
        if (expr.includes("window.__mai.rect")) {
          socket.write(wsFrame(JSON.stringify({ id, result: { result: { value: { __rawOk: true, value: { x: 10, y: 20 } } } } })));
          return;
        }
        socket.write(wsFrame(JSON.stringify({ id, result: { result: { value: "ok" } } })));
        return;
      }
      if (method === "Raw.click") {
        clickDownCount++;
        if (dropNextClickRelease) {
          dropNextClickRelease = false;
          socket.destroy();
          return;
        }
        socket.write(wsFrame(JSON.stringify({ id, result: { clicked: params.selector, at: { x: 10, y: 20 } } })));
      }
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  fs.writeFileSync(path.join(home, "chrome-bridge.json"), JSON.stringify({ version: 1, token, port: server.address().port }));

  const client = createBridgeClient({
    browser: "chrome",
    env: { ...process.env, RAW_HOME: home, RAW_BRIDGE_BROWSER: "chrome" },
  });

  try {
    // 1. Cancelled visit MUST still close the temporary tab 399 even though ctx.signal is aborted.
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    await client.run(["visit", "https://slow.example/", "document.title", "15000"], { signal: ac.signal });
    assert.ok(closedIds.includes("399"), `cancelled visit leaked temp tab; closedIds=${JSON.stringify(closedIds)}`);

    // 2. Navigation errorText cleanly rejects and cancels waitForLoad without hanging.
    const navFail = await client.run(["goto", "301", "https://fail-nav.example/"]);
    assert.equal(navFail.ok, false);
    assert.match(navFail.value.error, /ERR_NAME_NOT_RESOLVED/);

    // 3. Mid-flight disconnect during click MUST NOT replay mousePressed a second time.
    // Warm up channel on 301 first so it is reused.
    const warm = await client.run(["eval", "301", "1"]);
    assert.equal(warm.ok, true);
    dropNextClickRelease = true;
    clickDownCount = 0;
    const clickRes = await client.run(["click", "301", "#btn"]);
    assert.equal(clickRes.ok, false);
    assert.equal(clickDownCount, 1, "non-idempotent click must not replay after mousePressed was already sent");
  } finally {
    await client.close();
    for (const s of openSockets) { try { s.destroy(); } catch { /* ignore */ } }
    await new Promise((r) => server.close(r));
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Review/P1-4: tabGroupCache deletes stale entry on group drift, scopes by windowId, and raw_group verifies live Chrome state", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "raw-p14-"));
  const token = "p14-token";
  let nextGroupId = 70;
  const tabs = [
    { id: "401", title: "Win1", url: "https://a.test/", active: true, windowId: 1, groupId: -1 },
    { id: "402", title: "Win2", url: "https://b.test/", active: false, windowId: 2, groupId: -1 },
  ];
  const groups = new Map();
  let groupTabsCalls = [];
  const openSockets = new Set();

  const server = http.createServer((req, res) => {
    if (req.url === "/json/list") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(tabs));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
  server.on("upgrade", (req, socket) => {
    openSockets.add(socket);
    socket.on("close", () => openSockets.delete(socket));
    const accept = crypto
      .createHash("sha1")
      .update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    attachWsDecoder(socket, (raw) => {
      const msg = JSON.parse(raw);
      const { id, method, params = {} } = msg;
      if (method === "Raw.findGroup") {
        const match = [...groups.values()].find((g) => g.title === params.title && g.windowId === params.windowId);
        socket.write(wsFrame(JSON.stringify({ id, result: { groupId: match ? match.id : null } })));
        return;
      }
      if (method === "Raw.groupTabs") {
        groupTabsCalls.push(params);
        let gid = Number(params.groupId);
        if (!Number.isInteger(gid) || gid <= 0) {
          gid = nextGroupId++;
          const first = tabs.find((t) => t.id === String(params.tabIds[0]));
          groups.set(gid, { id: gid, title: params.title ?? "g", windowId: first?.windowId ?? 1 });
        }
        for (const tid of params.tabIds.map(String)) {
          const t = tabs.find((item) => item.id === tid);
          if (t) t.groupId = gid;
        }
        socket.write(wsFrame(JSON.stringify({ id, result: { groupId: gid } })));
        return;
      }
      socket.write(wsFrame(JSON.stringify({ id, result: { result: { value: "ok" } } })));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  fs.writeFileSync(path.join(home, "chrome-bridge.json"), JSON.stringify({ version: 1, token, port: server.address().port }));

  const mcp = spawnMcp(home, { RAW_MCP_GROUP_CACHE_TTL_MS: "100" });
  try {
    await mcp.call("initialize", { protocolVersion: "2024-11-05" });

    // 1. Claim tab 401 (window 1) in group "work" -> creates group 70 in window 1.
    const c1 = await mcp.tool("raw_claim", { label: "w", group: "work", tabId: "401" });
    assert.equal(c1.isError, false, c1.text);
    const gidWin1 = JSON.parse(c1.text).group.groupId;

    // 2. Claim tab 402 (window 2) in group "work" -> MUST NOT reuse window 1's groupId!
    const c2 = await mcp.tool("raw_claim", { label: "w", group: "work", tabId: "402" });
    assert.equal(c2.isError, false, c2.text);
    const gidWin2 = JSON.parse(c2.text).group.groupId;
    assert.notEqual(gidWin2, gidWin1, "window 2 tab must not reuse window 1 groupId");

    // 3. Simulate user manually moving tab 401 into a foreign group 999 in Chrome UI.
    tabs[0].groupId = 999;
    await mcp.tool("raw_tabs");
    // Now user ungroups tab 401 completely (-1).
    tabs[0].groupId = -1;
    // Explicit raw_group MUST check live browser state and actually call Raw.groupTabs to re-group!
    const callsBefore = groupTabsCalls.length;
    const reg = await mcp.tool("raw_group", { group: "work" });
    assert.equal(reg.isError, false, reg.text);
    assert.ok(groupTabsCalls.length > callsBefore, "explicit raw_group must re-group when browser tab was ungrouped externally");
    assert.ok(tabs[0].groupId > 0, "tab 401 must be grouped again in live browser state");
  } finally {
    await mcp.close();
    for (const s of openSockets) { try { s.destroy(); } catch { /* ignore */ } }
    await new Promise((r) => server.close(r));
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Review/P1-5 & P2-7: extension tabOverlayEpoch blocks stale inject across detach/navigation and keeps screenshots clean", async () => {
  const source = fs.readFileSync(BRIDGE_CORE, "utf8");
  const ctx = vm.createContext({
    navigator: { userAgent: "Mock Chrome", userAgentData: { brands: [{ brand: "Chrome", version: "140" }] } },
    setTimeout,
    clearTimeout,
    Date,
  });
  vm.runInContext(source, ctx, { filename: "bridge-core.js" });
  const { createBridgeExecutor } = ctx.RawEdgeBridgeCore;

  let releaseInsertCss;
  let glowShowCalls = 0;
  let insertCssCalls = 0;
  let holdNextInsertCss = false;
  const dispatchedExpressions = [];

  const chromeApi = {
    tabs: {
      async get(tabId) { return { id: Number(tabId), title: "T", url: "https://a.test/", active: true, windowId: 1 }; },
      async query() { return [{ id: 11, title: "T", url: "https://a.test/", active: true, windowId: 1 }]; },
    },
    debugger: {
      async attach() {},
      async detach() {},
      async sendCommand(_target, method, params) {
        if (method === "Runtime.evaluate") dispatchedExpressions.push(params.expression);
        return { ok: true, method };
      },
    },
    scripting: {
      async insertCSS() {
        insertCssCalls++;
        if (holdNextInsertCss) {
          holdNextInsertCss = false;
          await new Promise((r) => { releaseInsertCss = r; });
        }
      },
      async removeCSS() {},
      async executeScript(inj) {
        if (inj.func?.name === "agentGlowShow") glowShowCalls++;
        return [{ result: null }];
      },
    },
  };

  const bridge = createBridgeExecutor(chromeApi);

  // 1. P2-7: Page.captureScreenshot as VERY FIRST command must NOT inject CSS or glow.
  await bridge.execute({ op: "cdp", payload: { tabId: 11, method: "Page.captureScreenshot" } });
  assert.equal(insertCssCalls, 0, "Page.captureScreenshot must never trigger initial CSS injection");
  assert.equal(glowShowCalls, 0, "Page.captureScreenshot must never trigger initial glow injection");

  // 2. P1-5: Start a command whose insertCSS hangs; trigger noteNavigated mid-await -> stale continuation MUST NOT inject glow or mark glowCssTabs!
  holdNextInsertCss = true;
  const firstCmd = bridge.execute({ op: "cdp", payload: { tabId: 11, method: "Runtime.evaluate", params: { expression: "1" } } });
  await new Promise((r) => setTimeout(r, 20));
  bridge.noteNavigated(11);
  releaseInsertCss();
  await firstCmd;
  assert.equal(glowShowCalls, 0, "stale refreshOverlay after navigation must NOT call agentGlowShow");

  // Next command on the new document MUST re-inject CSS (proving stale continuation did NOT poison glowCssTabs).
  const cssBefore = insertCssCalls;
  await bridge.execute({ op: "cdp", payload: { tabId: 11, method: "Runtime.evaluate", params: { expression: "2" } } });
  assert.equal(insertCssCalls, cssBefore + 1, "post-navigation command must inject CSS cleanly");
  assert.equal(glowShowCalls, 1);

  // 3. Detach mid-insertCSS after another navigation must NOT leave glow behind.
  bridge.noteNavigated(11);
  holdNextInsertCss = true;
  const cmdBeforeDetach = bridge.execute({ op: "cdp", payload: { tabId: 11, method: "Runtime.evaluate", params: { expression: "3" } } });
  await new Promise((r) => setTimeout(r, 20));
  const detachPromise = bridge.execute({ op: "detachTab", payload: { tabId: 11 } });
  // Releasing a lease also cancels work that has not reached debugger.sendCommand.
  const cancelled = assert.rejects(cmdBeforeDetach, /not attached to this client|released/);
  releaseInsertCss();
  await Promise.all([cancelled, detachPromise]);
  assert.equal(glowShowCalls, 1, "detached tab must never receive late agentGlowShow");
  assert.deepEqual(dispatchedExpressions, ["1", "2"], "detached command must not be sent after its lease was released");
});

test("Review/P1-6, P2-1 & P2-3: check-versions covers page-helpers.js, strict sentinel upgrades legacy tabs, and state caches isolate mutations", async () => {
  // 1. P1-6: check-versions.mjs parses HELPERS_VER from src/page-helpers.js and passes.
  const chk = spawnSync(process.execPath, [path.join(REPO, "scripts", "check-versions.mjs")], { encoding: "utf8" });
  assert.equal(chk.status, 0, chk.stdout + chk.stderr);
  const checkSrc = fs.readFileSync(path.join(REPO, "scripts", "check-versions.mjs"), "utf8");
  assert.match(checkSrc, /src\/page-helpers\.js/);

  // 2. P2-1: Mutating returned objects from readRegistry / readPermissions must NOT corrupt internal caches.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "raw-p21-"));
  try {
    const ownersFile = path.join(dir, "tab-owners.json");
    const permsFile = path.join(dir, "permissions.json");
    claimTab("alpha", "10", { file: ownersFile });
    const reg = readRegistry(ownersFile);
    reg.tabs["10"] = "corrupted";
    reg.owners.alpha.tabs.push("999");
    assert.equal(ownerOf("10", { file: ownersFile }), "alpha", "mutating readRegistry output must not corrupt cache");
    assert.deepEqual(ownedTabIds("alpha", { file: ownersFile }), ["10"]);

    fs.writeFileSync(permsFile, JSON.stringify({ version: 1, defaultAccess: "allow", origins: { "https://a.test": { access: "deny", approvedAt: 1 } } }));
    const perm = readPermissions(permsFile);
    perm.defaultAccess = "deny";
    perm.origins["https://a.test"].access = "allow";
    assert.equal(accessFor("https://a.test/", { file: permsFile }).decision, "deny", "mutating readPermissions output must not corrupt cache");
    assert.equal(accessFor("https://other.test/", { file: permsFile }).decision, "allow");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 3. P2-3: A legacy tab having window.__mai WITHOUT globalThis.__rawHelpersVer must trigger re-injection!
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "raw-p23-"));
  const token = "p23-token";
  const mock = await startMockBridge(token);
  fs.writeFileSync(path.join(home, "chrome-bridge.json"), JSON.stringify({ version: 1, token, port: mock.port }));
  const client = createBridgeClient({ browser: "chrome", env: { ...process.env, RAW_HOME: home, RAW_BRIDGE_BROWSER: "chrome" } });
  try {
    // Seed a legacy window.__mai with NO __rawHelpersVer on tab 201.
    await client.run(["eval", "201", "(window.__mai = { find: () => ({ innerText: 'legacy' }) }, delete globalThis.__rawHelpersVer, 'seeded')"]);
    assert.equal(mock.stats.helpersInjections, 0);
    const textRes = await client.run(["text", "201", "#main"]);
    assert.equal(textRes.ok, true, textRes.text);
    assert.equal(mock.stats.helpersInjections, 1, "legacy tab without __rawHelpersVer must be re-injected and upgraded");
  } finally {
    await client.close();
    await mock.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test(
  "Review/P1-1 & P1-2: C# host cancels in-flight waits cleanly on abrupt WS disconnect and rejects post-EOF requests immediately",
  { skip: !fs.existsSync(BUILT_HOST) ? "C# host not built" : false, timeout: 30_000 },
  async () => {
    const token = "host-p11-token";
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "raw-host-p11-"));
    let host;
    let ws;
    try {
      host = startHost(root, "p11", token, await freePort());
      const { child } = host;
      const port = await host.ready();

      child.stdin.write(nativeFrame({ kind: "hello", extensionId: "test", version: "0.9.2", protocolVersion: "1", profileId: "test-profile", capabilities: ["client-lifecycle-v1"] }));

      // Close the socket with a 60s native request still in flight.
      ws = await openHostWebSocket(port, token);
      const requested = once(child.stdout, "data", { signal: AbortSignal.timeout(5_000) });
      ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: "1" }, timeoutMs: 60_000 }));
      await requested;
      const closed = once(ws, "close", { signal: AbortSignal.timeout(5_000) });
      ws.close();
      await closed;

      // Verify host responds cleanly on HTTP and exits quickly on stdin EOF (not stuck 60s on ws1's abandoned worker!).
      const ver = await fetch(`http://127.0.0.1:${port}/json/version`, {
        headers: { "X-Raw-Bridge-Token": token },
        signal: AbortSignal.timeout(5_000),
      });
      await ver.text();
      assert.equal(ver.status, 200);

      const exitStart = performance.now();
      child.stdin.end();
      await waitForHostExit(host);
      const exitMs = performance.now() - exitStart;
      assert.ok(exitMs < 2_500, `host should exit promptly after EOF without waiting 60s, took ${exitMs.toFixed(1)}ms`);
    } finally {
      ws?.close();
      await stopHost(host);
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
