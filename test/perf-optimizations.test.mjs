import "./_setup.mjs";

import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import vm from "node:vm";

import { createBridgeClient, resolveBridgeConfig, PAGE_HELPERS_VERSION } from "../scripts/raw-bridge.mjs";
import { claimTab, ownerOf, ownedTabIds, pruneRegistry, readRegistry } from "../scripts/tab-owners.mjs";
import { accessFor, readPermissions } from "../scripts/permissions.mjs";

const REPO = path.resolve(import.meta.dirname, "..");
const MCP_SCRIPT = path.join(REPO, "mcp", "raw-browser-mcp.mjs");
const STUB_CLI = path.join(REPO, "test-support", "stub-bridge.mjs");
const BRIDGE_CORE = path.join(REPO, "edge-bridge", "extension", "bridge-core.js");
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
        try { socket.end(Buffer.from([0x88, 0x00])); } catch { /* ignore */ }
        return;
      }
      if (opcode === 0x1) onMessage(payload.toString("utf8"));
    }
  });
}

function createTabVm(tab) {
  const genericEl = {
    tagName: "DIV",
    innerText: `text-${tab.id}-nav${tab.navCount}`,
    textContent: `text-${tab.id}-nav${tab.navCount}`,
    outerHTML: `<div id="main">nav${tab.navCount}</div>`,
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
    },
    scrollX: 0,
    scrollY: 0,
    scrollBy(_dx, dy) { ctx.scrollY += Number(dy) || 0; },
    setTimeout,
    clearTimeout,
  };
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  return {
    ctx,
    installHelpers(ver) {
      ctx.__mai = {
        find() { return genericEl; },
        rect() { return { x: 42, y: 24, w: 80, h: 20 }; },
        snapshot() { return `[0] button "Go"\nnav${tab.navCount}`; },
        setValue(_sel, val) { return { ok: true, strategy: "input", length: String(val).length }; },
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
  };

  function makeTab(id, url = "https://mock.test/") {
    const tab = { id: String(id), title: `Tab ${id}`, url, active: id === "201", windowId: 1, groupId: -1, navCount: 0 };
    tab._vm = createTabVm(tab);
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
      res.end(JSON.stringify({ Browser: "RawChromeBridge/0.9.1", "Protocol-Version": "1.3", "Raw-Extension-Version": "0.9.1" }));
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
      if (method === "Runtime.evaluate") {
        stats.evalCalls++;
        stats.inFlightEvals++;
        if (stats.inFlightEvals > stats.maxConcurrentEvals) stats.maxConcurrentEvals = stats.inFlightEvals;
        try {
          const expr = String(params.expression ?? "");
          const delayMatch = /\/\*delay:(\d+)\*\//.exec(expr);
          if (delayMatch) await new Promise((r) => setTimeout(r, Number(delayMatch[1])));
          const tab = tabs.get(pageTabId) ?? [...tabs.values()][0];
          if (expr.length > 4000 && expr.includes("__mai")) {
            stats.helpersInjections++;
            const verMatch =
              /__rawHelpersVer\s*=\s*(['"])([^'"]+)\1/.exec(expr) ??
              /HELPERS_VER\s*=\s*(['"])([^'"]+)\1/.exec(expr);
            tab._vm.installHelpers(verMatch ? verMatch[2] : undefined);
            return reply({ result: { value: "ready" } });
          }
          const val = await vm.runInContext(expr, tab._vm.ctx);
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
          tab._vm = createTabVm(tab);
        },
        dropAllSockets() {
          for (const s of [...openSockets]) {
            try { s.destroy(); } catch { /* ignore */ }
          }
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
  const child = spawn(process.execPath, [MCP_SCRIPT], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, HOME: home, USERPROFILE: home, RAW_HOME: home, RAW_BRIDGE_BROWSER: "chrome", ...extraEnv },
  });
  const rl = readline.createInterface({ input: child.stdout });
  let nextId = 1;
  const pending = new Map();
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.id && pending.has(msg.id)) {
      const fn = pending.get(msg.id);
      pending.delete(msg.id);
      fn(msg);
    }
  });
  const call = (method, params = {}) =>
    new Promise((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  const tool = async (name, args = {}) => {
    const res = await call("tools/call", { name, arguments: args });
    return { isError: res.result?.isError, text: res.result?.content?.[0]?.text ?? "" };
  };
  const close = async () => {
    try { child.stdin.end(); } catch { /* ignore */ }
    await new Promise((r) => {
      if (child.exitCode !== null) return r();
      const t = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } r(); }, 1000);
      child.once("exit", () => { clearTimeout(t); r(); });
    });
  };
  return { call, tool, close };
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

    // Verify sentinel version constant matches.
    const ver = await client.run(["eval", "201", "globalThis.__rawHelpersVer"]);
    assert.equal(ver.ok, true);
    assert.equal(ver.value, PAGE_HELPERS_VERSION);

    // Drop the underlying WebSocket from the server side; next call must auto-reconnect cleanly.
    mock.dropAllSockets();
    await new Promise((r) => setTimeout(r, 30));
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

test(
  "Perf/Host: single WebSocket dispatches concurrently without HoL blocking, tolerates malformed JSON, and fails fast on EOF",
  { skip: !fs.existsSync(BUILT_HOST) ? "C# host not built" : false },
  async () => {
    const port = await freePort();
    const token = "host-perf-test-token";
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "raw-host-perf-"));
    const exeName = `raw-chrome-bridge-test${process.platform === "win32" ? ".exe" : ""}`;
    const exe = path.join(root, exeName);
    const srcDir = path.dirname(BUILT_HOST);
    const srcName = path.basename(BUILT_HOST);
    const srcStem = srcName.replace(/\.exe$/i, "");
    for (const file of fs.readdirSync(srcDir)) {
      if (!file.startsWith(srcStem)) continue;
      const s = path.join(srcDir, file);
      if (!fs.statSync(s).isFile()) continue;
      const t = path.join(root, file === srcName ? exeName : file);
      fs.copyFileSync(s, t);
      if (file === srcName) {
        try { fs.chmodSync(t, 0o755); } catch { /* Windows */ }
      }
    }
    fs.writeFileSync(path.join(root, "chrome-bridge.json"), JSON.stringify({ version: 1, token, port }));

    const child = spawn(exe, [], {
      cwd: root,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, RAW_HOME: root, RAW_BRIDGE_LOG: "0", RAW_BRIDGE_BROWSER: "chrome", DOTNET_ROLL_FORWARD: "Major" },
    });

    try {
      // Wait for HTTP ready
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        try {
          const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
            headers: { "X-Raw-Bridge-Token": token },
            signal: AbortSignal.timeout(1000),
          });
          if (res.ok) break;
        } catch { /* retry */ }
        await new Promise((r) => setTimeout(r, 50));
      }

      child.stdin.write(nativeFrame({ kind: "hello", extensionId: "test", version: "0.9.1", protocolVersion: "1", userAgent: "Test/1" }));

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
          if (delayMs < 0) continue; // intentionally drop for EOF test
          const respond = () => {
            if (!child.stdin.destroyed && child.stdin.writable) {
              child.stdin.write(nativeFrame({ kind: "response", requestId: msg.requestId, ok: true, result: { tag: msg.payload?.params?.tag ?? "" } }));
            }
          };
          if (delayMs === 0) respond();
          else setTimeout(respond, delayMs);
        }
      });

      const ws = new WebSocket(`ws://127.0.0.1:${port}/devtools/page/101?token=${encodeURIComponent(token)}`);
      await new Promise((res, rej) => {
        ws.addEventListener("open", res, { once: true });
        ws.addEventListener("error", rej, { once: true });
      });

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

      const send = (id, method, params) =>
        new Promise((resolve, reject) => {
          pending.set(id, { resolve, reject });
          ws.send(JSON.stringify({ id, method, params }));
        });

      // 1. Send malformed JSON + wrong-typed field; connection must stay alive and keep serving.
      ws.send("{not-valid-json");
      ws.send(JSON.stringify({ id: 999, method: 12345 }));

      // 2. HoL test: slow 250ms request followed immediately by 5 fast 0ms requests on the SAME WS.
      const slowStart = performance.now();
      const slowPromise = send(1, "Runtime.evaluate", { delayMs: 250, tag: "slow" });
      const fastPromises = [2, 3, 4, 5, 6].map((id) =>
        send(id, "Runtime.evaluate", { delayMs: 0, tag: `fast-${id}` }).then((res) => ({
          tag: res.tag,
          elapsed: performance.now() - slowStart,
        })),
      );

      const fastResults = await Promise.all(fastPromises);
      for (const r of fastResults) {
        assert.ok(r.elapsed < 150, `fast request ${r.tag} was HoL-blocked (${r.elapsed.toFixed(1)}ms)`);
      }
      const slowRes = await slowPromise;
      assert.equal(slowRes.tag, "slow");

      // 3. EOF fail-fast test: send an unanswered request, close host stdin, verify rapid failure (< 500ms).
      const hanging = send(7, "Runtime.evaluate", { delayMs: -1, tag: "hang" });
      await new Promise((r) => setTimeout(r, 30));
      const eofStart = performance.now();
      child.stdin.end();
      await assert.rejects(hanging, /closed/i);
      const eofMs = performance.now() - eofStart;
      assert.ok(eofMs < 500, `pending request should fail fast on native EOF, took ${eofMs.toFixed(1)}ms`);

      ws.close();
    } finally {
      try { child.stdin.end(); } catch { /* ignore */ }
      try { child.kill(); } catch { /* ignore */ }
      await new Promise((r) => {
        if (child.exitCode !== null) return r();
        const t = setTimeout(r, 2000);
        child.once("exit", () => { clearTimeout(t); r(); });
      });
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
