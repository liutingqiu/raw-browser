/**
 * Integration smoke test for the native bridge host.
 *
 * Starts a renamed copy of the built host so it cannot retire the user's live
 * bridge, feeds it a fake native `hello`, and checks the HTTP facade. Both
 * browser modes are covered with their own config file and port.
 *
 *   node scripts/smoke-bridge.mjs
 */
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const expectedVersion = process.env.RAW_EXPECTED_VERSION || JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8")).version;
const buildDir = path.join(repo, "edge-bridge", "host", "bin", "Release", "net9.0");
const hostName = process.platform === "win32" ? "raw-edge-bridge.exe" : "raw-edge-bridge";
const builtHost = process.env.RAW_BRIDGE_HOST
  ? path.resolve(process.env.RAW_BRIDGE_HOST)
  : path.join(buildDir, hostName);

if (!fs.existsSync(builtHost)) {
  console.error(`bridge host not built: ${builtHost}\nrun: dotnet publish edge-bridge/host/RawEdgeBridge.csproj -c Release`);
  process.exit(1);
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

function request(port, pathname, { token, headers = {}, method = "GET", body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: pathname, method, headers: { ...(token ? { "X-Raw-Bridge-Token": token } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers } },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { body += chunk; });
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
      },
    );
    req.setTimeout(5_000, () => req.destroy(new Error("host HTTP probe timed out")));
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

async function waitFor(fn, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw last ?? new Error("condition not met");
}

function frame(message) {
  const payload = Buffer.from(JSON.stringify(message));
  const size = Buffer.alloc(4);
  size.writeInt32LE(payload.length, 0);
  return Buffer.concat([size, payload]);
}

async function runMode({ kind, port, token, versionField, maintenance = false }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `raw-bridge-smoke-${kind}-`));
  const smokeName = `raw-${kind}-bridge-smoke${process.platform === "win32" ? ".exe" : ""}`;
  const exe = path.join(root, smokeName);
  const sourceDir = path.dirname(builtHost);
  const sourceName = path.basename(builtHost);
  const sourceStem = sourceName.replace(/\.exe$/i, "");
  const files = fs.readdirSync(sourceDir).filter((file) =>
    file.startsWith(sourceStem) && fs.statSync(path.join(sourceDir, file)).isFile()
  );
  for (const file of files) {
    const source = path.join(sourceDir, file);
    const target = path.join(root, file === sourceName ? smokeName : file);
    fs.copyFileSync(source, target);
    if (file === sourceName) {
      try { fs.chmodSync(target, 0o755); } catch { /* Windows */ }
    }
  }
  if (!fs.existsSync(exe)) throw new Error(`could not stage the bridge host from ${builtHost}`);
  const configName = kind === "chrome" ? "chrome-bridge.json" : "edge-bridge.json";
  fs.writeFileSync(path.join(root, configName), JSON.stringify({ version: 1, token, port }));

  const child = spawn(exe, [], {
    cwd: root,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, RAW_HOME: root, RAW_BRIDGE_LOG: "0" },
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const nativeMessages = [], sockets = [], timers = new Set();
  let holdAck = "mismatch";
  let seenCreateUrl = null, outBuf = Buffer.alloc(0);
  const respond = (message, result) => {
    const response = { kind: "response", requestId: message.requestId, ok: true, result };
    if (message.traceId) response.rawTrace = { traceId: message.traceId,
      ...(message.traceTimings ? { durationMs: message.payload?.params?.expression === "fast" ? 2 : 7 } : {}) };
    if (!child.stdin.destroyed) child.stdin.write(frame(response));
  };
  child.stdout.on("data", (chunk) => {
    outBuf = Buffer.concat([outBuf, chunk]);
    while (outBuf.length >= 4) {
      const len = outBuf.readInt32LE(0);
      if (outBuf.length < 4 + len) break;
      const message = JSON.parse(outBuf.subarray(4, 4 + len).toString("utf8"));
      outBuf = outBuf.subarray(4 + len);
      nativeMessages.push(message);
      if (message.kind === "maintenanceHold") {
        child.stdin.write(frame({ kind: "maintenanceHoldAck", requestId: message.requestId,
          bridgeEpoch: holdAck === "mismatch" ? "wrong-epoch" : message.bridgeEpoch, profileId: message.profileId, ok: true }));
      }
      if (message.kind !== "request") continue;
      if (message.op === "createTab") {
        seenCreateUrl = message.payload?.url ?? "";
        if (seenCreateUrl === "https://hold.invalid/") continue;
        respond(message, { id: "42", title: "new", url: seenCreateUrl });
      } else if (message.op === "cdp" || message.op === "browserCdp") {
        const marker = message.payload?.params?.expression;
        if (marker === "hold") continue;
        const timer = setTimeout(() => {
          timers.delete(timer); respond(message, { marker });
        }, marker === "slow" ? 120 : 0);
        timers.add(timer);
      } else respond(message, message.op === "listTabs" ? [] : {});
    }
  });
  const connect = async (route) => {
    const ws = new WebSocket("ws://127.0.0.1:" + port + route + "?token=" + encodeURIComponent(token));
    sockets.push(ws);
    const replies = [];
    ws.addEventListener("message", (event) => replies.push(JSON.parse(event.data)));
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("host WebSocket open timed out")), 5000);
      ws.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("host WebSocket open failed")); }, { once: true });
    });
    return { ws, replies, send(value) { ws.send(JSON.stringify(value)); }, reply(id) {
      return waitFor(() => replies.find((value) => value.id === id), 5000);
    } };
  };

  try {
    let version;
    try {
      version = await waitFor(async () => {
        const response = await request(port, "/json/version", { token });
        if (response.status !== 200) return null;
        return JSON.parse(response.body);
      });
    } catch (error) {
      const detail = stderr.trim() ? `\nhost stderr:\n${stderr.trim()}` : "";
      throw new Error(`${error?.message ?? error}${detail}`);
    }
    if (version.Browser !== versionField + expectedVersion) {
      throw new Error(`unexpected Browser field: ${version.Browser}`);
    }

    const beforeHello = await request(port, "/raw/health", { token });
    const waiting = JSON.parse(beforeHello.body);
    if (beforeHello.status !== 503 || waiting.ready || waiting.extensionHello || waiting.code !== "EXTENSION_NOT_CONNECTED") {
      throw new Error("host liveness was incorrectly reported as extension readiness");
    }
    if (!version["Raw-Bridge-Epoch"] || version["Raw-Ready"] !== false) throw new Error("missing bridge epoch/readiness");
    const privateHealth = await request(port, "/raw/health");
    if (privateHealth.status !== 401) throw new Error("health endpoint is not authenticated");

    child.stdin.write(frame({
      kind: "hello",
      extensionId: "smoke",
      profileId: "smoke-profile-" + kind,
      email: "private-smoke@example.invalid",
      version: "0.5.0",
      protocolVersion: "1",
      capabilities: ["client-lifecycle-v1", ...(maintenance ? ["maintenance-reconnect-hold-v1"] : [])],
      userAgent: `RawSmoke/${kind}`,
    }));
    const withHello = await waitFor(async () => {
      const response = await request(port, "/json/version", { token });
      const value = JSON.parse(response.body);
      return value["User-Agent"] === `RawSmoke/${kind}` ? value : null;
    });
    if (withHello["Raw-Extension-Version"] !== "0.5.0") throw new Error("hello version was not recorded");
    const healthy = await request(port, "/raw/health", { token });
    const ready = JSON.parse(healthy.body);
    if (healthy.status !== 200 || !ready.ready || !ready.protocolCompatible || !ready.profileResolved || ready.debuggerReady !== null) {
      throw new Error("extension readiness states are incorrect");
    }
    if (ready.bridgeEpoch !== version["Raw-Bridge-Epoch"] || withHello["Raw-Ready"] !== true) throw new Error("bridge identity changed within host lifetime");
    if (healthy.body.includes("private-smoke") || healthy.body.includes(token)) throw new Error("health leaked a secret or account label");
    const sessions = JSON.parse(fs.readFileSync(path.join(root, kind + "-sessions.json"), "utf8"));
    if (sessions.sessions[0]?.bridgeEpoch !== ready.bridgeEpoch) throw new Error("session epoch was not persisted");
    assert.equal(ready.browser, kind);
    assert.equal(ready.processId, child.pid);
    assert.equal(ready.hostArtifactSha256, createHash("sha256").update(fs.readFileSync(exe)).digest("hex"));
    assert.ok(ready.capabilities.includes("host-maintenance-retire-v1"));

    if (maintenance) {
      assert.ok(ready.capabilities.includes("maintenance-reconnect-hold-v1"));
      await waitFor(() => nativeMessages.find((message) => message.kind === "helloAck" && message.capabilities.includes("maintenance-reconnect-hold-v1")));
      const route = "/raw/maintenance/retire", epochHeaders = { "X-Raw-Bridge-Epoch": ready.bridgeEpoch };
      const body = { profileId: ready.profileId, holdMs: 10_000 };
      const retire = (options = {}) => request(port, route, { token, headers: epochHeaders, method: "POST", body, ...options });
      assert.equal((await retire({ token: undefined })).status, 401);
      assert.equal((await retire({ token: "wrong" })).status, 401);
      assert.equal((await request(port, route + "?token=" + token, { method: "POST", headers: epochHeaders, body })).status, 401);
      assert.equal((await retire({ headers: {} })).status, 400);
      assert.equal((await request(port, route + "?bridgeEpoch=" + ready.bridgeEpoch, { token, method: "POST", body })).status, 400);
      assert.equal((await retire({ headers: { "X-Raw-Bridge-Epoch": "old" } })).status, 409);
      assert.equal(JSON.parse((await retire({ body: { ...body, profileId: "other-profile" } })).body).code, "PROFILE_MISMATCH");
      assert.equal((await retire({ body: { ...body, holdMs: 10_001 } })).status, 400);
      assert.equal((await request(port, route, { token, headers: epochHeaders })).status, 405);
      assert.equal(nativeMessages.filter((message) => message.kind === "maintenanceHold").length, 0);

      const client = await connect("/devtools/browser/" + (kind === "chrome" ? "raw-chrome" : "raw-edge"));
      client.send({ id: 91, method: "Runtime.evaluate", params: { expression: "hold" } });
      const held = await waitFor(() => nativeMessages.find((message) => message.kind === "request" && message.payload?.params?.expression === "hold"));
      const busy = await retire();
      assert.equal(busy.status, 409); assert.equal(JSON.parse(busy.body).code, "INSTALL_BUSY");
      assert.equal(JSON.parse((await request(port, "/raw/health", { token })).body).maintenance, false);
      respond(held, { marker: "released" }); await client.reply(91);

      const failed = retire();
      await waitFor(() => nativeMessages.find((message) => message.kind === "maintenanceHold"));
      const during = await request(port, "/raw/health", { token });
      assert.equal(during.status, 503); assert.equal(JSON.parse(during.body).code, "HOST_MAINTENANCE");
      assert.equal(JSON.parse((await request(port, "/json/version", { token })).body)["Raw-Maintenance"], true);
      const actionCount = nativeMessages.filter((message) => message.kind === "request").length;
      assert.equal((await request(port, "/json/new?about:blank", { token })).status, 503);
      client.send({ id: 92, method: "Runtime.evaluate", params: { expression: "blocked" } });
      assert.match((await client.reply(92)).error.message, /HOST_MAINTENANCE/);
      assert.equal(nativeMessages.filter((message) => message.kind === "request").length, actionCount);
      const rejectedHold = await failed;
      assert.equal(rejectedHold.status, 503); assert.equal(JSON.parse(rejectedHold.body).code, "MAINTENANCE_HOLD_FAILED");
      assert.ok(nativeMessages.some((message) => message.kind === "maintenanceRelease"));
      assert.equal(JSON.parse((await request(port, "/raw/health", { token })).body).ready, true);
      client.send({ id: 93, method: "Runtime.evaluate", params: { expression: "after-failed-hold" } });
      assert.equal((await client.reply(93)).result.marker, "after-failed-hold");
      holdAck = "correct";
      const success = await retire();
      assert.equal(success.status, 202);
      assert.deepEqual(JSON.parse(success.body), { code: "HOST_RETIRING", bridgeEpoch: ready.bridgeEpoch, profileId: ready.profileId, holdMs: 10_000 });
      await waitFor(() => child.exitCode !== null, 5000);
      assert.ok(!nativeMessages.some((message) => message.kind === "request" && ["closeTab", "stopBrowser"].includes(message.op)));
      console.log(`${kind} maintenance retirement smoke passed on ${port}`);
      return;
    }

    const protocol = await request(port, "/json/protocol", { token });
    if (protocol.status !== 200 || !JSON.parse(protocol.body).version) throw new Error("/json/protocol is missing");

    const unauthorized = await request(port, "/json/version");
    if (unauthorized.status !== 401) throw new Error(`unauthorized request returned ${unauthorized.status}`);

    const badHost = await request(port, "/json/version", { token, headers: { Host: "evil.example" } });
    if (badHost.status !== 400) throw new Error(`non-loopback Host returned ${badHost.status}`);

    // Tracing is per request and opt-in. Discovery is host-only.
    const plainVersion = await request(port, "/json/version", { token });
    assert.equal(plainVersion.headers["x-raw-trace-id"], undefined);
    const discoveryTrace = randomUUID();
    const tracedVersion = await request(port, "/json/version", { token, headers: {
      "X-Raw-Trace-Id": discoveryTrace, "X-Raw-Trace-Timings": "1",
    } });
    assert.equal(tracedVersion.headers["x-raw-trace-id"], discoveryTrace);
    assert.equal(tracedVersion.headers["x-raw-extension-observed"], "0");
    assert.ok(Number(tracedVersion.headers["x-raw-host-ms"]) >= 0);
    assert.equal(tracedVersion.headers["x-raw-extension-ms"], undefined);
    const invalidTrace = await request(port, "/json/version", { token, headers: { "X-Raw-Trace-Id": "private-page-content" } });
    assert.equal(invalidTrace.headers["x-raw-trace-id"], undefined);

    // The auth query is never a part of the created page URL.
    const created = await request(port, "/json/new?https%3A%2F%2Fexample.com%2Fpath&token=" + encodeURIComponent(token));
    assert.equal(created.status, 200);
    assert.equal(seenCreateUrl, "https://example.com/path");
    const httpTrace = randomUUID();
    const createdBlank = await request(port, "/json/new?token=" + encodeURIComponent(token), { headers: {
      "X-Raw-Trace-Id": httpTrace, "X-Raw-Trace-Timings": "1",
    } });
    assert.equal(createdBlank.status, 200);
    assert.equal(seenCreateUrl, "about:blank");
    assert.equal(createdBlank.headers["x-raw-trace-id"], httpTrace);
    assert.equal(createdBlank.headers["x-raw-extension-observed"], "1");
    assert.equal(Number(createdBlank.headers["x-raw-extension-ms"]), 7);
    assert.equal(nativeMessages.find((message) => message.traceId === httpTrace)?.traceTimings, true);

    // Reordered replies on one socket must retain their own trace identity.
    const browserRoute = "/devtools/browser/" + (kind === "chrome" ? "raw-chrome" : "raw-edge");
    for (const route of [browserRoute, "/devtools/page/42"]) {
      const client = await connect(route);
      const slow = randomUUID(), fast = randomUUID(), noTiming = randomUUID();
      client.send({ id: 1, method: "Runtime.evaluate", params: { expression: "slow" }, traceId: slow, traceTimings: true });
      client.send({ id: 2, method: "Runtime.evaluate", params: { expression: "fast" }, traceId: fast, traceTimings: true });
      const [a, b] = await Promise.all([client.reply(1), client.reply(2)]);
      assert.deepEqual(client.replies.filter((value) => value.id === 1 || value.id === 2).map((value) => value.id), [2, 1]);
      for (const [reply, id, marker, ms] of [[a, slow, "slow", 7], [b, fast, "fast", 2]]) {
        assert.equal(reply.error, undefined);
        assert.equal(reply.result.marker, marker);
        assert.equal(reply.rawTrace.traceId, id);
        assert.equal(reply.rawTrace.extensionObserved, true);
        assert.equal(reply.rawTrace.extensionMs, ms);
        assert.ok(reply.rawTrace.hostMs >= 0);
      }
      client.send({ id: 3, method: "Runtime.evaluate", params: {}, traceId: noTiming, traceTimings: false });
      assert.deepEqual((await client.reply(3)).rawTrace, { traceId: noTiming, extensionObserved: true });
      client.send({ id: 4, method: "Runtime.evaluate", params: {} });
      assert.equal((await client.reply(4)).rawTrace, undefined);
      assert.equal(nativeMessages.find((message) => message.kind === "request" && message.traceId === noTiming)?.traceTimings, false);

      const cancelTrace = randomUUID();
      client.send({ id: 5, method: "Runtime.evaluate", params: { expression: "hold" }, traceId: cancelTrace });
      const held = await waitFor(() => nativeMessages.find((message) => message.kind === "request" && message.traceId === cancelTrace), 5000);
      client.send({ method: "Raw.cancelRequest", params: { requestId: 5 } });
      await waitFor(() => nativeMessages.find((message) => message.kind === "cancel" && message.requestId === held.requestId), 5000);
      client.send({ id: 6, method: "Runtime.evaluate", params: { expression: "survivor" } });
      assert.equal((await client.reply(6)).result.marker, "survivor");
      client.ws.close();
    }

    // An HTTP disconnect reaches its own native request too.
    const aborted = http.request({ host: "127.0.0.1", port,
      path: "/json/new?https%3A%2F%2Fhold.invalid%2F", headers: { "X-Raw-Bridge-Token": token } });
    aborted.on("error", () => {});
    aborted.setTimeout(5000, () => aborted.destroy(new Error("HTTP cancel smoke timed out")));
    aborted.end();
    try {
      const held = await waitFor(() => nativeMessages.find((message) => message.kind === "request" && message.payload?.url === "https://hold.invalid/"), 5000);
      aborted.destroy();
      await waitFor(() => nativeMessages.find((message) => message.kind === "cancel" && message.requestId === held.requestId), 5000);
    } finally { aborted.destroy(); }

    child.stdin.write(frame({ kind: "hello", protocolVersion: "999", profileId: "smoke-profile-" + kind }));
    await waitFor(async () => {
      const incompatible = await request(port, "/raw/health", { token });
      const state = JSON.parse(incompatible.body);
      return incompatible.status === 503 && !state.ready && state.code === "PROTOCOL_UNSUPPORTED";
    });
    const rejected = await request(port, "/json/new?about:blank", { token });
    if (rejected.status < 400) throw new Error("incompatible extension accepted a browser action");
    console.log(`${kind} host smoke passed on ${port}`);
  } finally {
    sockets.forEach((ws) => ws.close());
    timers.forEach((timer) => clearTimeout(timer));
    try { child.stdin.end(); } catch { /* already closed */ }
    try { child.kill(); } catch { /* already gone */ }
    await new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      const timer = setTimeout(resolve, 2_000);
      child.once("exit", () => { clearTimeout(timer); resolve(); });
    });
    if (stderr.trim()) console.error(stderr.trim());
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        fs.rmSync(root, { recursive: true, force: true });
        break;
      } catch (error) {
        if (attempt === 19) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }
}

await runMode({ kind: "edge", port: await freePort(), token: "smoke-edge-token", versionField: "RawEdgeBridge/" });
await runMode({ kind: "chrome", port: await freePort(), token: "smoke-chrome-token", versionField: "RawChromeBridge/" });
await runMode({ kind: "chrome", port: await freePort(), token: "smoke-maintenance-token", versionField: "RawChromeBridge/", maintenance: true });
console.log("bridge host smoke passed");
