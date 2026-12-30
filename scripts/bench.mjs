#!/usr/bin/env node
/**
 * Reproducible zero-external-network benchmark suite for raw-browser (B1-B6).
 *
 * Usage:
 *   node scripts/bench.mjs [--repo <built checkout>] [--json <out.json>]
 *
 * Isolated: uses only temp directories under os.tmpdir() and loopback sockets.
 * Never reads or modifies ~/.raw or any running user bridge/MCP process.
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { mcpClient } from "../test-support/mcp-client.mjs";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";

const repoFlag = process.argv.indexOf("--repo");
const REPO = path.resolve(repoFlag >= 0 ? process.argv[repoFlag + 1] : path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
const [{ claimTab, ownedTabIds, ownerOf, pruneRegistry, readRegistry }, { accessFor, readPermissions }, rawBridgeMod] = await Promise.all([
  import(pathToFileURL(path.join(REPO, "scripts/tab-owners.mjs"))),
  import(pathToFileURL(path.join(REPO, "scripts/permissions.mjs"))),
  import(pathToFileURL(path.join(REPO, "scripts/raw-bridge.mjs"))),
]);
const MCP_SCRIPT = path.join(REPO, "mcp", "raw-browser-mcp.mjs");
const BRIDGE_SCRIPT = path.join(REPO, "scripts", "raw-bridge.mjs");
const BRIDGE_CORE_PATH = path.join(REPO, "edge-bridge", "extension", "bridge-core.js");
const HELPERS_SOURCE = fs.readFileSync(path.join(REPO, "dist/page-helpers.js"), "utf8");
const HELPERS_VERSION = /\bHELPERS_VER\s*=\s*(['"])([^'"]+)\1/.exec(HELPERS_SOURCE)[2];
const BUILT_HOST = path.join(
  REPO,
  "edge-bridge",
  "host",
  "bin",
  "Release",
  "net9.0",
  process.platform === "win32" ? "raw-edge-bridge.exe" : "raw-edge-bridge",
);

function parseArgs() {
  const args = process.argv.slice(2);
  let jsonOut = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--json" && args[i + 1]) jsonOut = args[++i];
  }
  return { jsonOut };
}

function summarize(samplesMs, totalWallMs = null, opsCount = null) {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const n = sorted.length;
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const meanMs = n ? sum / n : 0;
  const p50Ms = n ? sorted[Math.min(n - 1, Math.max(0, Math.ceil(n * 0.5) - 1))] : 0;
  const p95Ms = n ? sorted[Math.min(n - 1, Math.max(0, Math.ceil(n * 0.95) - 1))] : 0;
  const wallMs = totalWallMs ?? sum;
  const count = opsCount ?? n;
  const opsPerSec = wallMs > 0 ? (count / wallMs) * 1000 : 0;
  return {
    count,
    sampleCount: n,
    meanMs: Number(meanMs.toFixed(3)),
    p50Ms: Number(p50Ms.toFixed(3)),
    p95Ms: Number(p95Ms.toFixed(3)),
    totalMs: Number(wallMs.toFixed(3)),
    opsPerSec: Number(opsPerSec.toFixed(2)),
  };
}

function fmtRow(name, s, extra = "") {
  const pad = (v, w) => String(v).padEnd(w);
  const rpad = (v, w) => String(v).padStart(w);
  return `${pad(name, 38)} | mean ${rpad(s.meanMs.toFixed(2), 8)}ms | p50 ${rpad(s.p50Ms.toFixed(2), 8)}ms | p95 ${rpad(s.p95Ms.toFixed(2), 8)}ms | ${rpad(s.opsPerSec.toFixed(1), 10)} ops/s${extra ? " | " + extra : ""}`;
}

/* ------------------------------------------------------------------ *
 * Lightweight RFC 6455 Mock Bridge (HTTP + WS) for B1, B2, B3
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
      if (opcode === 0x9) {
        // ping -> pong
        const pong = Buffer.concat([Buffer.from([0x8a, payload.length < 126 ? payload.length : 0]), payload.length < 126 ? payload : Buffer.alloc(0)]);
        try { socket.write(pong); } catch { /* ignore */ }
        continue;
      }
      if (opcode === 0x1) {
        onMessage(payload.toString("utf8"));
      }
    }
  });
}

function createMockTabContext(tab) {
  const selectEl = {
    tagName: "SELECT",
    value: "opt1",
    options: [
      { value: "opt1", label: "Option 1", text: "Option 1" },
      { value: "opt2", label: "Option 2", text: "Option 2" },
    ],
    dispatchEvent() { return true; },
  };
  const genericEl = {
    tagName: "DIV",
    innerText: `Hello from tab ${tab.id}`,
    textContent: `Hello from tab ${tab.id}`,
    outerHTML: `<div id="main">Hello from tab ${tab.id}</div>`,
    getBoundingClientRect() { return { x: 100, y: 80, width: 120, height: 32 }; },
    dispatchEvent() { return true; },
  };
  const attrs = new Map();
  const ctx = {
    location: { href: tab.url },
    document: {
      title: tab.title,
      readyState: "complete",
      body: { innerText: `Body text for tab ${tab.id}` },
      documentElement: {
        outerHTML: `<html><body><div id="main">Hello from tab ${tab.id}</div></body></html>`,
        setAttribute(k, v) { attrs.set(k, String(v)); },
        getAttribute(k) { return attrs.get(k) ?? null; },
      },
      querySelector(sel) { return String(sel).includes("select") ? selectEl : genericEl; },
    },
    Event: class Event { constructor(type, opts) { this.type = type; this.bubbles = Boolean(opts?.bubbles); } },
    getComputedStyle() { return { visibility: "visible", display: "block", opacity: "1" }; },
    scrollX: 0,
    scrollY: 0,
    scrollBy(dx, dy) { ctx.scrollX += Number(dx) || 0; ctx.scrollY += Number(dy) || 0; },
    scrollTo(x, y) { ctx.scrollX = Number(x) || 0; ctx.scrollY = Number(y) || 0; },
    setTimeout,
    clearTimeout,
  };
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  return {
    ctx,
    installMockHelpers(ver) {
      ctx.__mai = {
        find(sel) { return String(sel).includes("select") ? selectEl : genericEl; },
        findAll(sel) { return [String(sel).includes("select") ? selectEl : genericEl]; },
        rect() { return { x: 120, y: 90, w: 120, h: 32 }; },
        visible() { return true; },
        textOf(el) { return el.innerText || el.textContent || ""; },
        snapshot() { return `[0] button "Submit"\n[1] input:text "Search"\nBody text for tab ${tab.id}`; },
        setValue(_sel, val) { return { ok: true, strategy: "input", length: String(val ?? "").length }; },
      };
      if (ver) ctx.__rawHelpersVer = ver;
    },
  };
}

function startMockBridge(token) {
  let nextTabId = 101;
  let nextGroupId = 50;
  const tabs = new Map();
  const groups = new Map(); // groupId -> { id, title, windowId, color }
  const openSockets = new Set();

  const metrics = {
    httpRequests: 0,
    wsConnections: 0,
    cdpCommands: 0,
    evalCalls: 0,
    evalBytes: 0,
    helpersInjections: 0,
  };

  function resetMetrics() {
    metrics.httpRequests = 0;
    metrics.wsConnections = 0;
    metrics.cdpCommands = 0;
    metrics.evalCalls = 0;
    metrics.evalBytes = 0;
    metrics.helpersInjections = 0;
  }

  function addTab(url = "https://bench.example/", active = false) {
    const id = String(nextTabId++);
    const tab = {
      id,
      title: `Bench Tab ${id}`,
      url,
      active,
      windowId: 1,
      groupId: -1,
      discarded: false,
      status: "complete",
    };
    tab._vm = createMockTabContext(tab);
    tabs.set(id, tab);
    return tab;
  }

  addTab("https://human.example/", true);

  const server = http.createServer((req, res) => {
    metrics.httpRequests++;
    if (req.headers["x-raw-bridge-token"] !== token) {
      res.writeHead(401);
      res.end("unauthorized");
      return;
    }
    const urlPath = req.url || "/";
    if (urlPath === "/json/version") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        Browser: "RawChromeBridge/0.9.2",
        "Protocol-Version": "1.3",
        "Raw-Extension-Version": "0.9.2",
        "Raw-Profile-Id": "benchmark-profile",
        "Raw-Bridge-Epoch": "benchmark-lifetime",
        "Raw-Ready": true,
        "Raw-Capabilities": ["client-lifecycle-v1"],
      }));
      return;
    }
    if (urlPath === "/json/list") {
      const list = [...tabs.values()].map(({ _vm, ...pub }) => pub);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(list));
      return;
    }
    if (urlPath.startsWith("/json/new")) {
      const tab = addTab("about:blank", req.headers["x-raw-tab-active"] !== "0");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: tab.id, type: "page", title: tab.title, url: tab.url }));
      return;
    }
    if (urlPath.startsWith("/json/close/")) {
      const id = decodeURIComponent(urlPath.slice("/json/close/".length));
      tabs.delete(id);
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("Target is closing");
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  server.on("upgrade", (req, socket) => {
    metrics.wsConnections++;
    openSockets.add(socket);
    socket.on("close", () => openSockets.delete(socket));
    const key = req.headers["sec-websocket-key"];
    const accept = crypto
      .createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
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
      metrics.cdpCommands++;
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      const { id, method, params = {} } = msg;
      const sendReply = (result) => {
        if (!socket.destroyed) socket.write(wsFrame(JSON.stringify({ id, result })));
      };
      const sendErr = (message) => {
        if (!socket.destroyed) socket.write(wsFrame(JSON.stringify({ id, error: { code: -32000, message } })));
      };

      try {
        if (method === "Raw.click") {
          const tab = tabs.get(pageTabId) ?? [...tabs.values()][0];
          if (!tab) return sendErr("tab not found");
          if (!tab._vm.ctx.__mai || tab._vm.ctx.__rawHelpersVer !== params.helpersVersion) {
            if (!params.helpersSource) return sendReply({ helpersRequired: true });
            metrics.helpersInjections++;
            tab._vm.installMockHelpers(params.helpersVersion);
          }
          metrics.evalCalls++;
          return sendReply({ clicked: params.selector, at: { x: 120, y: 90 } });
        }
        if (method === "Runtime.evaluate") {
          metrics.evalCalls++;
          let expr = String(params.expression ?? "");
          metrics.evalBytes += Buffer.byteLength(expr);
          const tab = tabs.get(pageTabId) ?? [...tabs.values()][0];
          if (!tab) return sendErr("tab not found");

          const delayMatch = /\/\*delay:(\d+)\*\//.exec(expr);
          if (delayMatch) {
            await new Promise((r) => setTimeout(r, Number(delayMatch[1])));
          }

          if (expr.includes(HELPERS_SOURCE)) {
            metrics.helpersInjections++;
            tab._vm.installMockHelpers(HELPERS_VERSION);
            expr = expr.replace(HELPERS_SOURCE, "'ready'");
          }

          try {
            const val = await vm.runInContext(expr, tab._vm.ctx);
            return sendReply({ result: { type: typeof val, value: val } });
          } catch (error) {
            return sendReply({
              exceptionDetails: {
                text: error instanceof SyntaxError ? `SyntaxError: ${error.message}` : String(error?.message || error),
                exception: { description: String(error?.message || error) },
              },
            });
          }
        }
        if (method === "Page.enable") return sendReply({});
        if (method === "Page.navigate") {
          const tab = tabs.get(pageTabId);
          if (tab) {
            tab.url = String(params.url ?? "about:blank");
            tab._vm = createMockTabContext(tab);
          }
          sendReply({ frameId: "main" });
          if (!socket.destroyed) {
            socket.write(wsFrame(JSON.stringify({ method: "Page.loadEventFired", params: { timestamp: Date.now() } })));
          }
          return;
        }
        if (method === "Input.dispatchMouseEvent" || method === "Input.dispatchKeyEvent") {
          return sendReply({});
        }
        if (method === "Raw.findGroup") {
          const title = String(params.title ?? "");
          const win = params.windowId;
          const match = [...groups.values()].find((g) => g.title === title && (win === undefined || g.windowId === win));
          return sendReply({ groupId: match ? match.id : null });
        }
        if (method === "Raw.groupTabs") {
          const ids = (params.tabIds ?? []).map(String);
          let gid = Number(params.groupId);
          if (!Number.isInteger(gid) || gid <= 0) {
            gid = nextGroupId++;
            groups.set(gid, { id: gid, title: String(params.title ?? "group"), windowId: 1, color: params.color ?? "blue" });
          }
          for (const tid of ids) {
            const t = tabs.get(tid);
            if (t) t.groupId = gid;
          }
          return sendReply({ groupId: gid });
        }
        if (method === "Raw.ungroupTabs") {
          for (const tid of (params.tabIds ?? []).map(String)) {
            const t = tabs.get(tid);
            if (t) t.groupId = -1;
          }
          return sendReply({ ok: true });
        }
        return sendReply({});
      } catch (error) {
        sendErr(String(error?.message ?? error));
      }
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        port: server.address().port,
        metrics,
        resetMetrics,
        close: () =>
          new Promise((done) => {
            for (const s of openSockets) {
              try { s.destroy(); } catch { /* ignore */ }
            }
            server.close(done);
          }),
      });
    });
  });
}

function createMcpClient(home, extraEnv = {}) {
  const client = mcpClient(MCP_SCRIPT, {
    ...process.env, HOME: home, USERPROFILE: home, RAW_HOME: home, RAW_BRIDGE_BROWSER: "chrome",
    RAW_CLI: "", RAW_BROWSER_ACCOUNT: "", RAW_BROWSER_PORT: "", ...extraEnv,
  }, { timeoutMs: 30_000 });
  return {
    call: async (method, params) => {
      const message = await client.call(method, params);
      if (message.error) throw new Error(message.error.message);
      return message.result;
    },
    tool: async (name, args) => {
      const message = await client.call("tools/call", { name, arguments: args });
      if (message.error) throw new Error(message.error.message);
      if (message.result?.isError) throw new Error('MCP tool ' + name + ' failed: ' + message.result.content?.[0]?.text);
      return message.result;
    },
    close: client.close,
  };
}

/* ------------------------------------------------------------------ *
 * B1 & B2: MCP single-tool dispatch + raw_run + multi-tab concurrency
 * ------------------------------------------------------------------ */

async function benchB1B2() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "raw-bench-mcp-"));
  const token = "bench-token-1";
  const mock = await startMockBridge(token);
  fs.writeFileSync(
    path.join(home, "chrome-bridge.json"),
    JSON.stringify({ version: 1, token, port: mock.port }),
  );
  const mcp = createMcpClient(home);

  try {
    await mcp.call("initialize", { protocolVersion: "2024-11-05" });
    const claimRes = await mcp.tool("raw_claim", { label: "bench", group: "bench-grp", url: "https://bench.example/" });
    const tabId = JSON.parse(claimRes.content[0].text).tabId;

    // Warmup 2 calls
    await mcp.tool("raw_tabs");
    await mcp.tool("raw_text", { tabId, selector: "#main" });

    // B1: single-tool dispatch across 6 core tools
    mock.resetMetrics();
    const N_PER_TOOL = 20;
    const toolDefs = [
      ["raw_tabs", {}],
      ["raw_text", { tabId, selector: "#main" }],
      ["raw_snapshot", { tabId }],
      ["raw_click", { tabId, selector: "#main" }],
      ["raw_eval", { tabId, expression: "1 + 1" }],
      ["raw_group", { group: "bench-grp" }],
    ];
    const b1PerTool = {};
    const b1All = [];
    const b1WallStart = performance.now();
    for (const [name, args] of toolDefs) {
      const samples = [];
      for (let i = 0; i < N_PER_TOOL; i++) {
        const t0 = performance.now();
        await mcp.tool(name, args);
        const dt = performance.now() - t0;
        samples.push(dt);
        b1All.push(dt);
      }
      b1PerTool[name] = summarize(samples);
    }
    const b1WallMs = performance.now() - b1WallStart;
    if (mock.metrics.evalCalls !== N_PER_TOOL * 4) throw new Error("B1 did not execute all expected page operations");
    const b1Aggregate = {
      ...summarize(b1All, b1WallMs, b1All.length),
      wsConnections: mock.metrics.wsConnections,
      httpRequests: mock.metrics.httpRequests,
      evalCalls: mock.metrics.evalCalls,
      helpersInjections: mock.metrics.helpersInjections,
    };

    // B2a: 20-step sequential raw_run workflow (5 runs)
    mock.resetMetrics();
    const RUN_ITERS = 5;
    const b2aSamples = [];
    const script20 = `
      let acc = 0;
      for (let i = 0; i < 4; i++) {
        await page.text("#main");
        await page.snapshot();
        await page.click("#main");
        await page.fill("#input", "hello");
        acc += await page.eval("1 + 1");
      }
      return acc;
    `;
    const b2aStart = performance.now();
    for (let i = 0; i < RUN_ITERS; i++) {
      const t0 = performance.now();
      const result = await mcp.tool("raw_run", { tabId, code: script20 });
      if (!result.content?.some((entry) => /returned: 8(?:\s|$)/.test(entry.text ?? ""))) {
        throw new Error("B2 script did not return its expected page evaluation total");
      }
      b2aSamples.push(performance.now() - t0);
    }
    const b2aWall = performance.now() - b2aStart;
    const b2a = {
      ...summarize(b2aSamples, b2aWall, RUN_ITERS * 20),
      runs: RUN_ITERS,
      stepsPerRun: 20,
      wsConnections: mock.metrics.wsConnections,
      helpersInjections: mock.metrics.helpersInjections,
    };

    // B2b: Multi-tab concurrent tool calls (4 tabs x 2 concurrent 15ms calls = 8 calls/batch, 3 batches)
    const tabIds = [tabId];
    for (let i = 0; i < 3; i++) {
      const r = await mcp.tool("raw_new", { url: `https://bench.example/tab-${i + 2}` });
      tabIds.push(JSON.parse(r.content[0].text).tabId);
    }

    const B2B_BATCHES = 10;
    const b2bSamples = [];
    const b2bStart = performance.now();
    for (let b = 0; b < B2B_BATCHES; b++) {
      const t0 = performance.now();
      await Promise.all(
        tabIds.flatMap((tid) => [
          mcp.tool("raw_eval", { tabId: tid, expression: "/*delay:15*/ 1 + 1" }),
          mcp.tool("raw_eval", { tabId: tid, expression: "/*delay:15*/ 2 + 2" }),
        ]),
      );
      b2bSamples.push(performance.now() - t0);
    }
    const b2bWall = performance.now() - b2bStart;
    const b2b = {
      ...summarize(b2bSamples, b2bWall, B2B_BATCHES * 8),
      batches: B2B_BATCHES,
      callsPerBatch: 8,
    };

    // B2c: Multi-tab concurrent zero-delay burst (4 tabs x 4 calls = 16 calls/batch, 20 batches)
    const B2C_BATCHES = 20;
    const b2cSamples = [];
    const b2cStart = performance.now();
    for (let b = 0; b < B2C_BATCHES; b++) {
      const t0 = performance.now();
      await Promise.all(
        tabIds.flatMap((tid) => [
          mcp.tool("raw_eval", { tabId: tid, expression: "1 + 1" }),
          mcp.tool("raw_text", { tabId: tid, selector: "#main" }),
          mcp.tool("raw_click", { tabId: tid, selector: "#main" }),
          mcp.tool("raw_eval", { tabId: tid, expression: "2 + 2" }),
        ]),
      );
      b2cSamples.push(performance.now() - t0);
    }
    const b2cWall = performance.now() - b2cStart;
    const b2c = {
      ...summarize(b2cSamples, b2cWall, B2C_BATCHES * 16),
      batches: B2C_BATCHES,
      callsPerBatch: 16,
    };

    return { B1_aggregate: b1Aggregate, B1_per_tool: b1PerTool, B2a_raw_run_20steps: b2a, B2b_multitab_15ms: b2b, B2c_multitab_burst: b2c };
  } finally {
    await mcp.close();
    await mock.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

/* ------------------------------------------------------------------ *
 * B3: Bridge / CDP round-trip & repeated page-helpers calls
 * ------------------------------------------------------------------ */

function runBridgeCli(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BRIDGE_SCRIPT, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...env },
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("Benchmark bridge CLI deadline exceeded"));
    }, 30_000);
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`raw-bridge failed (${code}): ${stdout || stderr}`));
      else resolve(stdout);
    });
  });
}

async function benchB3() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "raw-bench-b3-"));
  const token = "bench-token-b3";
  const mock = await startMockBridge(token);
  fs.writeFileSync(
    path.join(home, "chrome-bridge.json"),
    JSON.stringify({ version: 1, token, port: mock.port }),
  );
  const env = { HOME: home, USERPROFILE: home, RAW_HOME: home, RAW_BRIDGE_BROWSER: "chrome" };

  try {
    // Prepare executor: after optimization, raw-bridge exports createBridgeClient (persistent in-process).
    // Before optimization, callers had to spawn raw-bridge CLI per invocation.
    const hasClient = typeof rawBridgeMod.createBridgeClient === "function";
    const client = hasClient ? rawBridgeMod.createBridgeClient({ browser: "chrome", env: { ...process.env, ...env } }) : null;

    const invoke = async (argv) => {
      if (!client) return await runBridgeCli(["--chrome", ...argv], env);
      const result = await client.run(argv);
      if (!result.ok) throw new Error(`${argv[0]} failed: ${result.text}`);
    };

    const ops = [
      ["text", "101", "#main"],
      ["html", "101", "#main"],
      ["snapshot", "101"],
      ["click", "101", "#main"],
      ["fill", "101", "#input", "hello"],
      ["select", "101", "select#choice", "opt2"],
    ];

    // Warmup one full cycle
    await invoke(ops[0]);
    const coldEvalCalls = mock.metrics.evalCalls;
    const coldEvalBytes = mock.metrics.evalBytes;
    for (const argv of ops.slice(1)) await invoke(argv);

    mock.resetMetrics();
    const CYCLES = 10;
    const samples = [];
    const wallStart = performance.now();
    for (let c = 0; c < CYCLES; c++) {
      for (const argv of ops) {
        const t0 = performance.now();
        await invoke(argv);
        samples.push(performance.now() - t0);
      }
    }
    const wallMs = performance.now() - wallStart;
    if (client) await client.close();
    if (mock.metrics.evalCalls !== CYCLES * ops.length) throw new Error("B3 did not execute all expected page operations");

    return {
      B3_bridge_helpers_loop: {
        mode: hasClient ? "in-process-pooled" : "cli-spawn",
        ...summarize(samples, wallMs, samples.length),
        wsConnections: mock.metrics.wsConnections,
        evalCalls: mock.metrics.evalCalls,
        evalBytes: mock.metrics.evalBytes,
        coldEvalCalls,
        coldEvalBytes,
        helpersInjections: mock.metrics.helpersInjections,
      },
    };
  } finally {
    await mock.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

/* ------------------------------------------------------------------ *
 * B4: State & file-lock hot path I/O
 * ------------------------------------------------------------------ */

function benchB4() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "raw-bench-b4-"));
  try {
    const ownersFile = path.join(home, "tab-owners-chrome.json");
    const permsFile = path.join(home, "permissions.json");
    for (let i = 1; i <= 10; i++) claimTab(`agent-${i % 3}`, String(100 + i), { file: ownersFile });
    fs.writeFileSync(
      permsFile,
      JSON.stringify({
        version: 1,
        defaultAccess: "ask",
        origins: {
          "https://a.example": { access: "allow", approvedAt: Date.now() },
          "https://b.example": { access: "deny", approvedAt: Date.now() },
        },
      }),
    );
    fs.writeFileSync(
      path.join(home, "chrome-bridge.json"),
      JSON.stringify({ version: 1, token: "tok-b4", port: 9334 }),
    );
    fs.writeFileSync(
      path.join(home, "chrome-sessions.json"),
      JSON.stringify({
        sessions: [
          { pid: process.pid, port: 9334, profileId: "prof-1", email: "user@example.com" },
        ],
      }),
    );
    fs.mkdirSync(path.join(home, "browser-profiles"), { recursive: true });
    fs.writeFileSync(
      path.join(home, "browser-profiles", "current.json"),
      JSON.stringify({ mode: "chrome-extension", account: "user@example.com" }),
    );

    const N_READ = 2000;
    const ownerSamples = [];
    const ownerStart = performance.now();
    for (let i = 0; i < N_READ; i++) {
      const t0 = performance.now();
      ownerOf("101", { file: ownersFile });
      ownedTabIds("agent-1", { file: ownersFile });
      readRegistry(ownersFile);
      ownerSamples.push(performance.now() - t0);
    }
    const ownerWall = performance.now() - ownerStart;

    const N_PRUNE = 300;
    const validIds = Array.from({ length: 10 }, (_, i) => String(101 + i));
    const pruneSamples = [];
    const pruneStart = performance.now();
    for (let i = 0; i < N_PRUNE; i++) {
      const t0 = performance.now();
      pruneRegistry(validIds, { file: ownersFile });
      pruneSamples.push(performance.now() - t0);
    }
    const pruneWall = performance.now() - pruneStart;

    const permSamples = [];
    const permStart = performance.now();
    for (let i = 0; i < N_READ; i++) {
      const t0 = performance.now();
      accessFor("https://a.example/page", { file: permsFile });
      readPermissions(permsFile);
      permSamples.push(performance.now() - t0);
    }
    const permWall = performance.now() - permStart;

    const N_CFG = 1500;
    const cfgEnv = { RAW_HOME: home };
    const cfgSamples = [];
    const cfgStart = performance.now();
    for (let i = 0; i < N_CFG; i++) {
      const t0 = performance.now();
      rawBridgeMod.resolveBridgeConfig({ browser: "chrome", env: cfgEnv });
      cfgSamples.push(performance.now() - t0);
    }
    const cfgWall = performance.now() - cfgStart;

    return {
      B4a_tab_owners_reads: summarize(ownerSamples, ownerWall, N_READ * 3),
      B4b_tab_owners_noop_prune: summarize(pruneSamples, pruneWall, N_PRUNE),
      B4c_permissions_reads: summarize(permSamples, permWall, N_READ * 2),
      B4d_resolve_bridge_config: summarize(cfgSamples, cfgWall, N_CFG),
    };
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

/* ------------------------------------------------------------------ *
 * B5: C# Native Host concurrent WS dispatch & EOF fail-fast
 * ------------------------------------------------------------------ */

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

function nativeFrame(message) {
  const payload = Buffer.from(JSON.stringify(message));
  const size = Buffer.alloc(4);
  size.writeInt32LE(payload.length, 0);
  return Buffer.concat([size, payload]);
}

async function spawnHostInstance(port, token) {
  if (!fs.existsSync(BUILT_HOST)) {
    throw new Error(`Built C# host missing at ${BUILT_HOST}; run dotnet build first`);
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "raw-bench-host-"));
  const exeName = `raw-chrome-bridge-bench${process.platform === "win32" ? ".exe" : ""}`;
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
    env: {
      ...process.env,
      RAW_HOME: root,
      RAW_BRIDGE_LOG: "0",
      RAW_BRIDGE_BROWSER: "chrome",
      DOTNET_ROLL_FORWARD: "Major",
    },
  });
  let startError;
  let stderr = "";
  child.once("error", (error) => { startError = error; });
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-4000); });

  // Wait for HTTP ready
  const deadline = Date.now() + 20_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (startError || child.exitCode !== null) break;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
        headers: { "X-Raw-Bridge-Token": token },
        signal: AbortSignal.timeout(1000),
      });
      if (res.ok) { ready = true; break; }
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 50));
  }
  if (!ready) {
    try { child.kill(); } catch {}
    await new Promise((resolve) => {
      if (child.exitCode !== null || startError) return resolve();
      const timer = setTimeout(resolve, 2000);
      child.once("exit", () => { clearTimeout(timer); resolve(); });
    });
    fs.rmSync(root, { recursive: true, force: true });
    throw new Error(`Benchmark host did not become ready: ${startError?.message ?? stderr}`);
  }

  child.stdin.write(nativeFrame({
    kind: "hello",
    extensionId: "bench",
    version: "0.9.2",
    protocolVersion: "1",
    profileId: "benchmark-profile",
    capabilities: ["client-lifecycle-v1"],
    userAgent: "RawBench/1",
  }));

  let outBuf = Buffer.alloc(0);
  const handlers = new Set();
  child.stdout.on("data", (chunk) => {
    outBuf = Buffer.concat([outBuf, chunk]);
    while (outBuf.length >= 4) {
      const len = outBuf.readInt32LE(0);
      if (outBuf.length < 4 + len) break;
      const msg = JSON.parse(outBuf.subarray(4, 4 + len).toString("utf8"));
      outBuf = outBuf.subarray(4 + len);
      for (const h of handlers) h(msg);
    }
  });

  const replyNative = (requestId, result) => {
    if (!child.stdin.destroyed && child.stdin.writable) {
      child.stdin.write(nativeFrame({ kind: "response", requestId, ok: true, result }));
    }
  };

  const cleanup = async () => {
    try { child.stdin.end(); } catch { /* ignore */ }
    try { child.kill(); } catch { /* ignore */ }
    await new Promise((r) => {
      if (child.exitCode !== null) return r();
      const t = setTimeout(r, 2000);
      child.once("exit", () => { clearTimeout(t); r(); });
    });
    fs.rmSync(root, { recursive: true, force: true });
  };

  return { child, onNative: (fn) => handlers.add(fn), replyNative, cleanup };
}

function openHostWs(port, token, tabId = "101") {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/devtools/page/${tabId}?token=${encodeURIComponent(token)}`);
    let nextId = 1;
    const pending = new Map();
    let opened = false;
    const fail = (error) => {
      clearTimeout(openTimer);
      for (const p of pending.values()) { clearTimeout(p.timer); p.reject(error); }
      pending.clear();
      if (!opened) reject(error);
    };
    const openTimer = setTimeout(() => {
      fail(new Error("Benchmark host WebSocket open deadline exceeded"));
      try { ws.close(); } catch {}
    }, 5000);
    ws.addEventListener("message", (ev) => {
      let msg;
      try { msg = JSON.parse(String(ev.data)); } catch {
        fail(new Error("Benchmark host sent invalid JSON"));
        try { ws.close(); } catch {}
        return;
      }
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result);
    });
    ws.addEventListener("close", () => {
      fail(new Error("Benchmark host WebSocket closed"));
    });
    ws.addEventListener("open", () => {
      opened = true;
      clearTimeout(openTimer);
      resolve({
        ws,
        send(method, params = {}, timeoutMs = 15_000) {
          const id = nextId++;
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              pending.delete(id);
              rej(new Error(`Benchmark host RPC ${method} exceeded ${timeoutMs + 1000}ms`));
            }, timeoutMs + 1000);
            pending.set(id, { resolve: res, reject: rej, timer });
            try { ws.send(JSON.stringify({ id, method, params, timeoutMs })); } catch (error) {
              clearTimeout(timer);
              pending.delete(id);
              rej(error);
            }
          });
        },
        close() { fail(new Error("Benchmark connection closed")); try { ws.close(); } catch {} },
      });
    });
    ws.addEventListener("error", () => fail(new Error("Benchmark host WebSocket error")));
  });
}

async function benchB5() {
  const token = "bench-host-token";
  const port = await freePort();
  const host = await spawnHostInstance(port, token);

  host.onNative((msg) => {
    if (msg.kind !== "request") return;
    const delayMs = Number(msg.payload?.params?.delayMs ?? 0);
    if (delayMs < 0) return; // never reply (EOF test)
    if (delayMs === 0) {
      host.replyNative(msg.requestId, { ok: true, id: msg.payload?.params?.seq ?? 0 });
    } else {
      setTimeout(() => {
        host.replyNative(msg.requestId, { ok: true, delayed: delayMs });
      }, delayMs);
    }
  });

  let b5a, b5b, b5c;
  try {
    // B5a: HoL blocking on 1 WS (1 slow 200ms request + 10 fast 0ms requests, 3 rounds)
    const conn = await openHostWs(port, token, "101");
    await conn.send("Runtime.evaluate", { delayMs: 0 }); // warmup

    const fastLatencies = [];
    const holStart = performance.now();
    for (let r = 0; r < 3; r++) {
      const slow = conn.send("Runtime.evaluate", { delayMs: 200 });
      const fasts = Array.from({ length: 10 }, (_, idx) => {
        const t0 = performance.now();
        return conn.send("Runtime.evaluate", { delayMs: 0, seq: idx }).then(() => {
          fastLatencies.push(performance.now() - t0);
        });
      });
      await Promise.all([slow, ...fasts]);
    }
    const holWall = performance.now() - holStart;
    b5a = summarize(fastLatencies, holWall, fastLatencies.length);

    // B5b: Single WS concurrent burst (20 requests x 15ms each, 10 rounds)
    const B5B_ROUNDS = 10;
    const b5bSamples = [];
    const b5bStart = performance.now();
    for (let r = 0; r < B5B_ROUNDS; r++) {
      const t0 = performance.now();
      await Promise.all(
        Array.from({ length: 20 }, (_, i) => conn.send("Runtime.evaluate", { delayMs: 15, seq: i })),
      );
      b5bSamples.push(performance.now() - t0);
    }
    const b5bWall = performance.now() - b5bStart;
    b5b = summarize(b5bSamples, b5bWall, B5B_ROUNDS * 20);
    conn.close();

    // B5c: 4 WS connections x 10 concurrent 10ms requests (10 rounds)
    const B5C_ROUNDS = 10;
    const conns = await Promise.all([1, 2, 3, 4].map((i) => openHostWs(port, token, String(100 + i))));
    const b5cSamples = [];
    const b5cStart = performance.now();
    for (let r = 0; r < B5C_ROUNDS; r++) {
      const t0 = performance.now();
      await Promise.all(
        conns.flatMap((c) =>
          Array.from({ length: 10 }, (_, i) => c.send("Runtime.evaluate", { delayMs: 10, seq: i })),
        ),
      );
      b5cSamples.push(performance.now() - t0);
    }
    const b5cWall = performance.now() - b5cStart;
    b5c = summarize(b5cSamples, b5cWall, B5C_ROUNDS * 40);
    for (const c of conns) c.close();
  } finally {
    await host.cleanup();
  }

  // B5d: Native EOF fail-fast on an in-flight never-answered request
  const port2 = await freePort();
  const host2 = await spawnHostInstance(port2, token);
  let eofFailMs;
  try {
    const conn = await openHostWs(port2, token, "101");
    const inflight = conn.send("Runtime.evaluate", { delayMs: -1 }, 5000);
    await new Promise((r) => setTimeout(r, 40)); // ensure host sent request to native stdout
    const t0 = performance.now();
    host2.child.stdin.end(); // simulate extension disconnect EOF
    try {
      await Promise.race([
        inflight,
        new Promise((_, rej) => setTimeout(() => rej(new Error("bench cap 5000ms")), 5000)),
      ]);
    } catch {
      /* expected rejection */
    }
    eofFailMs = Number((performance.now() - t0).toFixed(3));
    conn.close();
  } finally {
    await host2.cleanup();
  }

  return {
    B5a_host_single_ws_hol_fast_ms: b5a,
    B5b_host_single_ws_20x15ms: b5b,
    B5c_host_4ws_40x10ms: b5c,
    B5d_host_eof_failfast: summarize([eofFailMs], eofFailMs, 1),
  };
}

/* ------------------------------------------------------------------ *
 * B6: Extension command path overlay overhead (bridge-core.js)
 * ------------------------------------------------------------------ */

async function benchB6() {
  const coreSource = fs.readFileSync(BRIDGE_CORE_PATH, "utf8");
  const context = vm.createContext({
    navigator: { userAgent: "Bench Edge", userAgentData: { brands: [{ brand: "Microsoft Edge", version: "140" }] } },
    setTimeout,
    clearTimeout,
    Date,
  });
  vm.runInContext(coreSource, context, { filename: "bridge-core.js" });
  const { createBridgeExecutor } = context.RawEdgeBridgeCore;

  async function runWithExecuteScriptLatency(execLatencyMs) {
    let executeScriptCalls = 0;
    let insertCssCalls = 0;
    let debuggerCommandCalls = 0;
    const chromeApi = {
      tabs: {
        async get(tabId) {
          return { id: Number(tabId), title: "Bench", url: "https://bench.example/", active: true, windowId: 1 };
        },
        async query() {
          return [{ id: 11, title: "Bench", url: "https://bench.example/", active: true, windowId: 1 }];
        },
      },
      debugger: {
        async attach() {},
        async detach() {},
        async sendCommand(_target, method) {
          debuggerCommandCalls++;
          return { ok: true, method };
        },
      },
      scripting: {
        async insertCSS() {
          insertCssCalls++;
          if (execLatencyMs > 0) await new Promise((r) => setTimeout(r, execLatencyMs));
        },
        async removeCSS() {},
        async executeScript() {
          executeScriptCalls++;
          if (execLatencyMs > 0) await new Promise((r) => setTimeout(r, execLatencyMs));
          return [{ result: null }];
        },
      },
    };

    const bridge = createBridgeExecutor(chromeApi);
    // Initial attach command
    const payload = { tabId: 11, clientId: "benchmark-agent" };
    const initial = await bridge.execute({ op: "cdp", payload: { ...payload, method: "Page.enable" } });
    if (initial?.method !== "Page.enable" || debuggerCommandCalls !== 1 || executeScriptCalls < 2 || insertCssCalls !== 1) {
      throw new Error("B6 initial attach/overlay did not execute the intended work");
    }
    // Let any initial background overlay settle
    await new Promise((r) => setTimeout(r, 20));
    executeScriptCalls = 0;
    insertCssCalls = 0;
    debuggerCommandCalls = 0;

    const N = 40;
    const samples = [];
    const wallStart = performance.now();
    for (let i = 0; i < N; i++) {
      const method = i % 5 === 0 ? "Page.captureScreenshot" : "Runtime.evaluate";
      const t0 = performance.now();
      const result = await bridge.execute({ op: "cdp", payload: { ...payload, method, params: { expression: "1+1" } } });
      if (result?.ok !== true || result.method !== method) throw new Error(`B6 ${method} did not execute`);
      samples.push(performance.now() - t0);
    }
    const wallMs = performance.now() - wallStart;
    await new Promise((r) => setTimeout(r, 20));
    if (debuggerCommandCalls !== N) throw new Error(`B6 expected ${N} debugger commands, got ${debuggerCommandCalls}`);
    const result = {
      ...summarize(samples, wallMs, N),
      executeScriptCalls,
      insertCssCalls,
      debuggerCommandCalls,
      executeScriptPerCmd: Number((executeScriptCalls / N).toFixed(2)),
    };
    await bridge.execute({ op: "releaseClient", payload: { clientId: payload.clientId } });
    return result;
  }

  return {
    B6a_ext_cdp_5ms_ipc: await runWithExecuteScriptLatency(5),
    B6b_ext_cdp_0ms_cpu: await runWithExecuteScriptLatency(0),
  };
}

/* ------------------------------------------------------------------ *
 * Main
 * ------------------------------------------------------------------ */

async function main() {
  const { jsonOut } = parseArgs();
  console.log("Running raw-browser benchmark suite (B1-B6)...");
  const startedAt = new Date().toISOString();

  const b12 = await benchB1B2();
  const b3 = await benchB3();
  const b4 = benchB4();
  const b5 = await benchB5();
  const b6 = await benchB6();

  const results = {
    startedAt,
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    ...b12,
    ...b3,
    ...b4,
    ...b5,
    ...b6,
  };

  console.log("\n=== Benchmark Results ===");
  console.log(fmtRow("B1 MCP Single-Tool (aggregate)", results.B1_aggregate, `ws=${results.B1_aggregate.wsConnections} evals=${results.B1_aggregate.evalCalls} inject=${results.B1_aggregate.helpersInjections}`));
  for (const [tool, stats] of Object.entries(results.B1_per_tool)) {
    console.log(fmtRow(`  B1.${tool}`, stats));
  }
  console.log(fmtRow("B2a MCP raw_run (20 steps/run)", results.B2a_raw_run_20steps, `ws=${results.B2a_raw_run_20steps.wsConnections} inject=${results.B2a_raw_run_20steps.helpersInjections}`));
  console.log(fmtRow("B2b MCP 4-tab conc (8x15ms)", results.B2b_multitab_15ms));
  console.log(fmtRow("B2c MCP 4-tab burst (16x0ms)", results.B2c_multitab_burst));
  console.log(fmtRow(`B3 Bridge helpers (${results.B3_bridge_helpers_loop.mode})`, results.B3_bridge_helpers_loop, `ws=${results.B3_bridge_helpers_loop.wsConnections} evals=${results.B3_bridge_helpers_loop.evalCalls} bytes=${results.B3_bridge_helpers_loop.evalBytes}`));
  console.log(fmtRow("B4a tab-owners hot reads", results.B4a_tab_owners_reads));
  console.log(fmtRow("B4b tab-owners no-op prune", results.B4b_tab_owners_noop_prune));
  console.log(fmtRow("B4c permissions hot reads", results.B4c_permissions_reads));
  console.log(fmtRow("B4d resolveBridgeConfig", results.B4d_resolve_bridge_config));
  console.log(fmtRow("B5a Host 1-WS HoL fast latency", results.B5a_host_single_ws_hol_fast_ms));
  console.log(fmtRow("B5b Host 1-WS 20x15ms batch", results.B5b_host_single_ws_20x15ms));
  console.log(fmtRow("B5c Host 4-WS 40x10ms batch", results.B5c_host_4ws_40x10ms));
  console.log(fmtRow("B5d Host native EOF fail-fast", results.B5d_host_eof_failfast));
  console.log(fmtRow("B6a Ext warm quiet CDP (5ms execIPC)", results.B6a_ext_cdp_5ms_ipc, `CDP=${results.B6a_ext_cdp_5ms_ipc.debuggerCommandCalls} execScript=${results.B6a_ext_cdp_5ms_ipc.executeScriptCalls} (${results.B6a_ext_cdp_5ms_ipc.executeScriptPerCmd}/cmd)`));
  console.log(fmtRow("B6b Ext warm quiet CDP (0ms execIPC)", results.B6b_ext_cdp_0ms_cpu, `CDP=${results.B6b_ext_cdp_0ms_cpu.debuggerCommandCalls} execScript=${results.B6b_ext_cdp_0ms_cpu.executeScriptCalls} (${results.B6b_ext_cdp_0ms_cpu.executeScriptPerCmd}/cmd)`));

  if (jsonOut) {
    fs.mkdirSync(path.dirname(path.resolve(jsonOut)), { recursive: true });
    fs.writeFileSync(jsonOut, JSON.stringify(results, null, 2) + "\n");
    console.log(`\nSaved JSON results to ${jsonOut}`);
  }
}

await main();
