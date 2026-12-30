import "./_setup.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const RUNTIME = pathToFileURL(path.resolve(import.meta.dirname, "../src/browser.ts")).href;

function frame(value) {
  const body = Buffer.from(JSON.stringify(value));
  const header = body.length < 126 ? Buffer.from([0x81, body.length]) : Buffer.from([0x81, 126, body.length >> 8, body.length & 255]);
  return Buffer.concat([header, body]);
}

async function bridge(profileId, token) {
  const sockets = new Set();
  const state = { profileId, epoch: "epoch-" + profileId, ready: true, http: [], upgrades: [], commands: [], onEvaluate: null, debuggerPort: null };
  let port;
  const server = http.createServer((req, res) => {
    state.http.push({ url: req.url, token: req.headers["x-raw-bridge-token"], epoch: req.headers["x-raw-bridge-epoch"] });
    const send = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (req.headers["x-raw-bridge-token"] !== token) return send(401, {});
    if (req.headers["x-raw-bridge-epoch"] && req.headers["x-raw-bridge-epoch"] !== state.epoch) return send(409, { code: "BRIDGE_RESTARTED" });
    if (req.url === "/json/version") return send(200, {
      Browser: "RawChromeBridge/0.9.2", "Raw-Extension-Version": "0.9.2",
      "Raw-Profile-Id": state.profileId, "Raw-Bridge-Epoch": state.epoch, "Raw-Ready": state.ready,
      webSocketDebuggerUrl: "ws://127.0.0.1:" + (state.debuggerPort ?? port) + "/devtools/browser/raw?token=untrusted",
    });
    const target = { id: "1", type: "page", url: "about:blank", active: true,
      webSocketDebuggerUrl: "ws://127.0.0.1:" + (state.debuggerPort ?? port) + "/devtools/page/1?token=untrusted" };
    if (req.url === "/json/list") return send(200, [target]);
    if (req.url.startsWith("/json/new?")) return send(200, target);
    return send(404, {});
  });
  server.on("upgrade", (req, socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    state.upgrades.push(req.url);
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.searchParams.get("token") !== token || url.searchParams.get("bridgeEpoch") !== state.epoch) { socket.destroy(); return; }
    const accept = crypto.createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n");
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        const opcode = buffer[0] & 15;
        const masked = Boolean(buffer[1] & 128);
        let length = buffer[1] & 127;
        let offset = 2;
        if (length === 126) { if (buffer.length < 4) return; length = buffer.readUInt16BE(2); offset = 4; }
        if (length === 127) { if (buffer.length < 10) return; length = Number(buffer.readBigUInt64BE(2)); offset = 10; }
        if (buffer.length < offset + (masked ? 4 : 0) + length) return;
        const mask = masked ? buffer.subarray(offset, offset + 4) : null;
        offset += masked ? 4 : 0;
        const payload = Buffer.from(buffer.subarray(offset, offset + length));
        buffer = buffer.subarray(offset + length);
        if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
        if (opcode === 8) { socket.end(Buffer.from([0x88, 0])); return; }
        if (opcode !== 1) continue;
        const command = JSON.parse(payload);
        state.commands.push(command);
        if (command.method === "Runtime.evaluate" && ["first", "fixture", "second"].includes(command.params?.expression)) state.onEvaluate?.(command);
        const result = command.method === "Runtime.evaluate" ? { result: { value: "fixture-value" } } : {};
        socket.write(frame({ id: command.id, result }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = server.address().port;
  return { state, port, token, session: () => ({ pid: process.pid, port, token, profileId, bridgeEpoch: "epoch-" + profileId }),
    close: async () => { for (const socket of sockets) socket.destroy(); await new Promise((resolve) => server.close(resolve)); } };
}

function world(t, sessions, target) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "raw-runtime-target-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, "browser-profiles"));
  fs.writeFileSync(path.join(home, "chrome-bridge.json"), JSON.stringify({ port: target.port, token: "base-token" }));
  fs.writeFileSync(path.join(home, "chrome-sessions.json"), JSON.stringify({ sessions }));
  fs.writeFileSync(path.join(home, "browser-profiles/current.json"), JSON.stringify({ mode: "chrome-extension", account: target.profileId }));
  return home;
}

function run(home, script = "return await page.eval('fixture');", extraEnv = {}, mode = "run") {
  const runner = path.join(home, "runner.mjs");
  fs.writeFileSync(runner, "let runtime; let result; try { runtime = await import(" + JSON.stringify(RUNTIME) + "); " +
    (mode === "status" ? "result = { text: await runtime.browserStatus() };" :
      mode === "twice" ? "const first = await runtime.runBrowserScript(" + JSON.stringify(script) + ", { timeoutMs: 2000 }); const second = await runtime.runBrowserScript('return await page.eval(\"second\");', { timeoutMs: 2000 }); result = { first, second };" :
      "result = await runtime.runBrowserScript(" + JSON.stringify(script) + ", { timeoutMs: 2000 });") +
    " } catch (error) { result = { failed: true, text: error.message }; } finally { await runtime?.closeBrowser(); } process.stdout.write(JSON.stringify(result));");
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [runner], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env,
      RAW_HOME: home, RAW_BROWSER_EXTERNAL_BRIDGE: "1", RAW_BROWSER_BRIDGE_BROWSER: "chrome", RAW_BROWSER_ACCOUNT: "",
      RAW_BROWSER_PORT: "", RAW_BRIDGE_CONFIG: path.join(home, "chrome-bridge.json"), ...extraEnv } });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error("runtime fixture timed out: " + stderr)); }, 8000);
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code) => { clearTimeout(timer); try { assert.equal(code, 0, stderr); resolve(JSON.parse(stdout)); } catch (error) { reject(error); } });
  });
}

test("Runtime bridge selection rejects missing, ambiguous and port-conflicting profiles before transport", async (t) => {
  const a = await bridge("a", "token-a"); t.after(a.close);
  const b = await bridge("b", "token-b"); t.after(b.close);
  const sessions = [a.session(), { ...b.session(), email: "shared@example.invalid" }, { ...a.session(), email: "shared@example.invalid" }];
  const home = world(t, sessions, a.session());
  for (const [extra, code] of [
    [{ RAW_BROWSER_ACCOUNT: "missing", RAW_BROWSER_PORT: String(a.port) }, "PROFILE_NOT_FOUND"],
    [{ RAW_BROWSER_ACCOUNT: "shared@example.invalid" }, "PROFILE_AMBIGUOUS"],
    [{ RAW_BROWSER_ACCOUNT: "b", RAW_BROWSER_PORT: String(a.port) }, "PROFILE_MISMATCH"],
  ]) {
    const result = await run(home, undefined, extra);
    assert.equal(result.failed, true); assert.match(result.text, new RegExp(code));
  }
  assert.equal(a.state.http.length + b.state.http.length, 0);
});

test("Runtime validates profile handshake and readiness before listing or attaching tabs", async (t) => {
  const a = await bridge("a", "token-a"); t.after(a.close);
  const home = world(t, [a.session()], a.session());
  a.state.profileId = "different";
  const mismatch = await run(home);
  assert.equal(mismatch.failed, true); assert.match(mismatch.text, /PROFILE_MISMATCH/);
  a.state.profileId = "a"; a.state.ready = false;
  const notReady = await run(home);
  assert.equal(notReady.failed, true); assert.match(notReady.text, /PROFILE_NOT_READY/);
  assert.ok(a.state.http.every((request) => request.url === "/json/version"));
  assert.equal(a.state.upgrades.length, 0);
});

test("Runtime pins profile, session credentials and epoch across config changes and all transports", async (t) => {
  const a = await bridge("a", "session-token-a"); t.after(a.close);
  const b = await bridge("b", "session-token-b"); t.after(b.close);
  const home = world(t, [a.session(), b.session()], a.session());
  a.state.onEvaluate = () => fs.writeFileSync(path.join(home, "browser-profiles/current.json"), JSON.stringify({ mode: "chrome-extension", account: "b" }));
  const result = await run(home, "await page.eval('first'); await page.newTab(); return await page.eval('second');");
  assert.equal(result.failed, undefined, result.text);
  assert.match(result.text, /fixture-value/);
  assert.equal(b.state.http.length + b.state.upgrades.length, 0);
  assert.ok(a.state.http.some((request) => request.url.startsWith("/json/new?")));
  assert.ok(a.state.http.every((request) => request.token === a.token && request.epoch === "epoch-a"));
  assert.ok(a.state.upgrades.length >= 2);
  for (const value of a.state.upgrades) {
    const url = new URL(value, "http://fixture");
    assert.equal(url.searchParams.get("token"), a.token);
    assert.equal(url.searchParams.get("bridgeEpoch"), "epoch-a");
  }
});

test("Runtime refuses host restart before a later HTTP mutation or reused-session script", async (t) => {
  const a = await bridge("a", "token-a"); t.after(a.close);
  const home = world(t, [a.session()], a.session());
  a.state.onEvaluate = () => { a.state.epoch = "epoch-restarted"; };
  const result = await run(home, "await page.eval('first'); await page.newTab();");
  assert.equal(result.failed, true); assert.match(result.text, /BRIDGE_RESTARTED/);
  assert.equal(a.state.http.some((request) => request.url.startsWith("/json/new?")), false);
  a.state.epoch = "epoch-a"; a.state.commands.length = 0;
  const twice = await run(home, undefined, {}, "twice");
  assert.equal(twice.first.failed, undefined);
  assert.equal(twice.second.failed, true); assert.match(twice.second.text, /BRIDGE_RESTARTED/);
  assert.equal(a.state.commands.filter((command) => command.method === "Runtime.evaluate" && command.params?.expression === "fixture").length, 1);
});

test("Runtime rejects an off-target debugger URL without leaking credentials or reaching that host", async (t) => {
  const a = await bridge("a", "private-token-a"); t.after(a.close);
  const b = await bridge("b", "private-token-b"); t.after(b.close);
  const home = world(t, [a.session()], a.session());
  a.state.debuggerPort = b.port;
  const result = await run(home);
  assert.equal(result.failed, true); assert.match(result.text, /PROFILE_MISMATCH/);
  assert.equal(result.text.includes(a.token), false);
  assert.equal(b.state.http.length + b.state.upgrades.length, 0);
});
