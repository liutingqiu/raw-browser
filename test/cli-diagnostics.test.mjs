import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/browser-cli.ts", import.meta.url));
const { doctor, listProfiles } = await import("../src/cli-diagnostics.ts");

function home(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "raw-doctor-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function write(root, name, data) {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data));
}

function snapshot(root) {
  const files = {};
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else files[path.relative(root, file)] = fs.readFileSync(file, "utf8");
    }
  }
  walk(root);
  return files;
}

function run(root, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--no-warnings", cli, ...args], {
      env: { ...process.env, RAW_HOME: root, HOME: root, USERPROFILE: root, RAW_PERMISSIONS_FILE: path.join(root, "permissions.json"), RAW_BROWSER_PATH: path.join(root, "must-not-launch"), RAW_BROWSER_ACCOUNT: "", RAW_BRIDGE_CONFIG: "", RAW_BROWSER_PORT: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error("CLI timed out")); }, 5_000);
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}

async function server(t, handle) {
  const instance = http.createServer(handle);
  await new Promise((resolve) => instance.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { instance.closeAllConnections(); instance.close(resolve); }));
  return instance.address().port;
}

function extension(root, port, extra = {}) {
  write(root, "browser-profiles/current.json", { mode: "chrome-extension", account: "private-account@example.test" });
  write(root, "chrome-bridge.json", { token: "secret-bridge-token", port });
  write(root, "chrome-sessions.json", { sessions: [{ pid: process.pid, port, profileId: "profile-1", email: "private-account@example.test", token: "secret-session-token", ...extra }] });
}

const healthy = { hostLive: true, nativeConnected: true, extensionHello: true, profileResolved: true, protocolCompatible: true, ready: true, debuggerReady: null };

test("CLI: help and unknown-command usage work before loading broken browser configuration", async (t) => {
  const root = home(t);
  write(root, "browser-profiles/current.json", "{broken");
  write(root, "permissions.json", "private-invalid-content");
  const before = snapshot(root);
  for (const args of [["--help"], ["help"], ["profiles", "--help"]]) {
    const result = await run(root, args);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /raw doctor/);
    assert.equal(result.stderr, "");
  }
  const unknown = await run(root, ["unknown-command"]);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown command/);
  assert.doesNotMatch(unknown.stderr, /invalid browser profile/);
  assert.deepEqual(snapshot(root), before);
});

test("CLI: doctor reports bad policy as structured JSON without reading it into the response", async (t) => {
  const root = home(t);
  write(root, "browser-profiles/current.json", { mode: "chrome-extension" });
  write(root, "permissions.json", "{private-invalid-content");
  const before = snapshot(root);
  const result = await run(root, ["doctor", "--json"]);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stderr, "");
  const data = JSON.parse(result.stdout);
  assert.equal(data.readOnly, true);
  assert.equal(data.permissions.status, "invalid");
  assert.ok(data.issues.some((issue) => issue.code === "RAW_PERMISSIONS_INVALID_JSON" && issue.recovery));
  assert.doesNotMatch(result.stdout, /private-invalid-content/);
  assert.deepEqual(snapshot(root), before);
});

test("CLI: profiles list only reads registries, masks account/token and preserves stale entries", async (t) => {
  const root = home(t);
  extension(root, 12345);
  const registry = JSON.parse(fs.readFileSync(path.join(root, "chrome-sessions.json"), "utf8"));
  registry.sessions.push({ pid: 2147483647, port: 12346, profileId: "stale-profile" });
  write(root, "chrome-sessions.json", registry);
  const before = snapshot(root);
  const result = await run(root, ["profiles", "list", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.equal(data.profiles[0].selected, true);
  assert.equal(data.profiles[0].profileId, "profile-1");
  assert.equal(data.profiles[1].alive, false);
  assert.doesNotMatch(result.stdout + result.stderr, /secret-|private-account/);
  assert.deepEqual(snapshot(root), before);
});

test("Doctor: layered health uses only bounded authenticated local GET and never returns secrets", async (t) => {
  const root = home(t);
  const requests = [];
  const port = await server(t, (req, res) => {
    requests.push({ route: req.url, method: req.method, token: req.headers["x-raw-bridge-token"] });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ...healthy, account: "private-account@example.test", token: "secret-bridge-token", webSocketDebuggerUrl: "ws://secret-session-token" }));
  });
  extension(root, port);
  const before = snapshot(root);
  const result = await run(root, ["doctor", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.equal(data.probes[0].ready, true);
  assert.equal(data.probes[0].debuggerReady, null);
  assert.deepEqual(requests, [{ route: "/raw/health", method: "GET", token: "secret-session-token" }]);
  assert.doesNotMatch(result.stdout + result.stderr, /secret-|private-account|webSocketDebuggerUrl/);
  assert.deepEqual(snapshot(root), before);
});

test("Doctor: reachable host with incomplete extension health is not ready", async (t) => {
  const root = home(t);
  const port = await server(t, (_req, res) => {
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ ...healthy, ready: false, extensionHello: false, profileResolved: false }));
  });
  extension(root, port);
  const result = await doctor(root, {});
  assert.equal(result.ok, false);
  assert.equal(result.probes[0].status, "reachable");
  assert.equal(result.probes[0].ready, false);
  assert.ok(result.issues.some((issue) => issue.code === "RAW_BRIDGE_NOT_READY"));
});

test("Doctor: a legacy 200 version response leaves readiness explicitly unknown", async (t) => {
  const root = home(t);
  const routes = [];
  const port = await server(t, (req, res) => {
    routes.push(req.url);
    if (req.url === "/raw/health") { res.writeHead(404); res.end(); return; }
    res.writeHead(200);
    res.end(JSON.stringify({ Browser: "RawChromeBridge/0.9.1", "Raw-Extension-Version": "0.9.1" }));
  });
  extension(root, port);
  const result = await doctor(root, {});
  assert.deepEqual(routes, ["/raw/health", "/json/version"]);
  assert.equal(result.probes[0].ready, null);
  assert.equal(result.probes[0].readiness, "legacy-unknown");
  assert.ok(result.issues.some((issue) => issue.code === "RAW_HEALTH_LEGACY"));
});

test("Doctor: hung local endpoint times out; duplicate profiles and bad session ports are reported", async (t) => {
  const root = home(t);
  const port = await server(t, () => {});
  extension(root, port);
  const started = performance.now();
  const result = await doctor(root, {});
  assert.equal(result.probes[0].status, "timeout");
  assert.ok(performance.now() - started < 2000);
  write(root, "chrome-sessions.json", { sessions: [{ pid: process.pid, port, profileId: "p" }, { pid: process.pid, port, profileId: "p" }, { pid: process.pid, port: 0 }] });
  const listing = listProfiles(root, {});
  assert.ok(listing.issues.some((issue) => issue.code === "RAW_DUPLICATE_PROFILE"));
  assert.ok(listing.issues.some((issue) => issue.code === "RAW_SESSION_INVALID"));
});
