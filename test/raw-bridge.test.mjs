import "./_setup.mjs";

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { createBridgeClient, resolveBridgeConfig, resolveHelpersPath } from "../scripts/raw-bridge.mjs";

const repo = path.resolve(import.meta.dirname, "..");
const BRIDGE_CLI = path.join(repo, "scripts", "raw-bridge.mjs");

function makeHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "raw-bridge-test-"));
}

function runBridge(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BRIDGE_CLI, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => {
      let json = null;
      try { json = JSON.parse(stdout); } catch { /* leave null */ }
      resolve({ code, stdout, stderr, json });
    });
  });
}

test("raw-bridge: resolveHelpersPath prefers dist/page-helpers.js when built", () => {
  const helpersUrl = resolveHelpersPath();
  assert.ok(helpersUrl.pathname.endsWith("/dist/page-helpers.js"), helpersUrl.href);
  assert.equal(fs.existsSync(helpersUrl), true);
});

test("raw-bridge: resolveBridgeConfig honors RAW_HOME, sessions.json, RAW_BROWSER_ACCOUNT and current.json", () => {
  const home = makeHome();
  fs.writeFileSync(
    path.join(home, "chrome-bridge.json"),
    JSON.stringify({ version: 1, token: "base-token", port: 9334 }),
  );
  fs.writeFileSync(
    path.join(home, "chrome-sessions.json"),
    JSON.stringify({
      sessions: [
        { pid: 999_999_999, port: 9339, profileId: "dead-prof", email: "dead@example.com" },
        { pid: process.pid, port: 9335, profileId: "prof-a", email: "work@example.com" },
        { pid: process.pid, port: 9336, profileId: "prof-b", email: "personal@example.com", token: "profile-token" },
      ],
    }),
  );

  // Explicit RAW_BROWSER_ACCOUNT matches email and profileId, honoring per-session token if present.
  const byEmail = resolveBridgeConfig({
    browser: "chrome",
    env: { RAW_HOME: home, RAW_BROWSER_ACCOUNT: "personal@example.com" },
  });
  assert.equal(byEmail.port, 9336);
  assert.equal(byEmail.token, "profile-token");

  const byProfileId = resolveBridgeConfig({
    browser: "chrome",
    env: { RAW_HOME: home, RAW_BROWSER_ACCOUNT: "prof-a" },
  });
  assert.equal(byProfileId.port, 9335);
  assert.equal(byProfileId.token, "base-token");

  // A disconnected explicit account must never fall back to another profile.
  assert.throws(() => resolveBridgeConfig({
    browser: "chrome",
    env: { RAW_HOME: home, RAW_BROWSER_ACCOUNT: "dead@example.com" },
  }), { code: "PROFILE_NOT_FOUND" });

  // current.json account applies when mode matches browser.
  fs.mkdirSync(path.join(home, "browser-profiles"), { recursive: true });
  fs.writeFileSync(
    path.join(home, "browser-profiles", "current.json"),
    JSON.stringify({ mode: "chrome-extension", account: "work@example.com" }),
  );
  const fromCurrent = resolveBridgeConfig({
    browser: "chrome",
    env: { RAW_HOME: home },
  });
  assert.equal(fromCurrent.port, 9335);

  // Edge ignores a chrome-extension current.json account and uses its own bridge config.
  fs.writeFileSync(
    path.join(home, "edge-bridge.json"),
    JSON.stringify({ version: 1, token: "edge-token", port: 9333 }),
  );
  const edgeResolved = resolveBridgeConfig({
    browser: "edge",
    env: { RAW_HOME: home },
  });
  assert.equal(edgeResolved.port, 9333);
  assert.equal(edgeResolved.token, "edge-token");
});

test("raw-bridge CLI: tabs preserves windowId, groupId, discarded and status and uses sessions.json", async () => {
  const home = makeHome();
  const token = "mock-token-123";
  const server = http.createServer((req, res) => {
    if (req.headers["x-raw-bridge-token"] !== token) {
      res.writeHead(401);
      res.end("unauthorized");
      return;
    }
    if (req.url === "/json/version") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        Browser: "RawChromeBridge/0.9.2",
        "Protocol-Version": "1.3",
        "Raw-Extension-Version": "0.9.2",
        "Raw-Account": "work@example.com",
        "Raw-Profile-Id": "prof-a",
      }));
      return;
    }
    if (req.url === "/json/list") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([
        {
          id: "101",
          title: "Grouped Tab",
          url: "https://example.com/",
          active: true,
          windowId: 7,
          groupId: 42,
          discarded: false,
          status: "complete",
        },
        {
          id: "102",
          title: "Ungrouped Tab",
          url: "https://example.org/",
          active: false,
          windowId: 7,
          groupId: -1,
          discarded: true,
          status: "unloaded",
        },
      ]));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    fs.writeFileSync(
      path.join(home, "chrome-bridge.json"),
      JSON.stringify({ version: 1, token, port: 9334 }),
    );
    fs.writeFileSync(
      path.join(home, "chrome-sessions.json"),
      JSON.stringify({
        sessions: [{ pid: process.pid, port, profileId: "prof-a", email: "work@example.com" }],
      }),
    );

    const statusRes = await runBridge(["--chrome", "status"], {
      RAW_HOME: home,
      RAW_BROWSER_ACCOUNT: "work@example.com",
    });
    assert.equal(statusRes.code, 0, statusRes.stdout + statusRes.stderr);
    assert.equal(statusRes.json.port, port);
    assert.equal(statusRes.json.account, "work@example.com");
    assert.equal(statusRes.json.profileId, "prof-a");

    const tabsRes = await runBridge(["--chrome", "tabs"], {
      RAW_HOME: home,
      RAW_BROWSER_ACCOUNT: "work@example.com",
    });
    assert.equal(tabsRes.code, 0, tabsRes.stdout + tabsRes.stderr);
    assert.deepEqual(tabsRes.json, [
      {
        id: "101",
        title: "Grouped Tab",
        url: "https://example.com/",
        active: true,
        windowId: 7,
        groupId: 42,
        discarded: false,
        status: "complete",
      },
      {
        id: "102",
        title: "Ungrouped Tab",
        url: "https://example.org/",
        active: false,
        windowId: 7,
        groupId: -1,
        discarded: true,
        status: "unloaded",
      },
    ]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

async function targetFixture(t, { profileId = 'profile-a', epoch, onVersion } = {}) {
  const home = makeHome();
  const requests = [];
  const hello = {
    Browser: 'RawChromeBridge/test',
    'Raw-Extension-Version': 'test',
    'Raw-Profile-Id': profileId,
    'Raw-Account': 'work@example.test',
    ...(epoch ? { 'Raw-Bridge-Epoch': epoch } : {}),
  };
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, epoch: req.headers['x-raw-bridge-epoch'] });
    if (req.headers['x-raw-bridge-token'] !== 'fixture-token') {
      res.writeHead(401).end();
      return;
    }
    res.setHeader('content-type', 'application/json');
    if (req.url === '/json/version') {
      onVersion?.();
      res.end(JSON.stringify(hello));
    } else if (req.url?.startsWith('/json/new')) {
      res.end(JSON.stringify({ id: '1', url: 'about:blank', title: 'Fixture' }));
    } else {
      res.writeHead(404).end();
    }
  });
  const upgrades = [];
  server.on('upgrade', (req, socket) => { upgrades.push(req.url); socket.destroy(); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  fs.writeFileSync(path.join(home, 'chrome-bridge.json'), JSON.stringify({ token: 'fixture-token', port }));
  function sessions(entries) {
    fs.writeFileSync(path.join(home, 'chrome-sessions.json'), JSON.stringify({
      sessions: entries.map((entry) => ({ pid: process.pid, port, profileId: 'profile-a', email: 'work@example.test', ...entry })),
    }));
  }
  const clients = [];
  function client(extraEnv = {}) {
    const result = createBridgeClient({ browser: 'chrome', env: { RAW_HOME: home, ...extraEnv }, timeoutMs: 1000 });
    clients.push(result);
    return result;
  }
  t.after(async () => {
    await Promise.all(clients.map((item) => item.close()));
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
  });
  return { home, port, requests, upgrades, hello, sessions, client };
}

test('target selection rejects missing accounts before contacting even an explicit port', async (t) => {
  const fixture = await targetFixture(t);
  fixture.sessions([{ profileId: 'profile-a' }]);
  const client = fixture.client({ RAW_BROWSER_ACCOUNT: 'missing', RAW_BROWSER_PORT: String(fixture.port) });
  const result = await client.run(['new', 'about:blank']);
  assert.equal(result.ok, false);
  assert.equal(result.value.code, 'PROFILE_NOT_FOUND');
  assert.deepEqual(fixture.requests, []);
  fixture.sessions([]);
  assert.equal((await client.run(['new', 'about:blank'])).value.code, 'PROFILE_NOT_FOUND');
  assert.deepEqual(fixture.requests, []);
});

test('target selection rejects duplicate accounts and requires disambiguation for several profiles', async (t) => {
  const fixture = await targetFixture(t);
  fixture.sessions([{ profileId: 'profile-a' }, { profileId: 'profile-b', port: fixture.port + 1 }]);
  for (const extraEnv of [{}, { RAW_BROWSER_ACCOUNT: 'WORK@example.test' }]) {
    const result = await fixture.client(extraEnv).run(['new', 'about:blank']);
    assert.equal(result.value.code, 'PROFILE_AMBIGUOUS');
  }
  assert.deepEqual(fixture.requests, []);
  const byId = fixture.client({ RAW_BROWSER_ACCOUNT: 'profile-a' });
  assert.equal((await byId.run(['new', 'about:blank'])).ok, true);
});

test('an explicit port must agree with the selected account', async (t) => {
  const fixture = await targetFixture(t);
  fixture.sessions([{ port: fixture.port + 1 }]);
  const result = await fixture.client({ RAW_BROWSER_ACCOUNT: 'profile-a', RAW_BROWSER_PORT: String(fixture.port) })
    .run(['new', 'about:blank']);
  assert.equal(result.value.code, 'PROFILE_MISMATCH');
  assert.deepEqual(fixture.requests, []);
});

test('stale profile routing cannot send HTTP mutations or open page sockets on the wrong host', async (t) => {
  const fixture = await targetFixture(t, { profileId: 'profile-b' });
  fixture.sessions([{ profileId: 'profile-a' }]);
  const client = fixture.client({ RAW_BROWSER_ACCOUNT: 'profile-a' });
  for (const command of [['new', 'about:blank'], ['eval', '1', 'globalThis.mutated = true']]) {
    const result = await client.run(command);
    assert.equal(result.value.code, 'PROFILE_MISMATCH');
  }
  assert.deepEqual(fixture.requests.map((entry) => entry.url), ['/json/version', '/json/version']);
  assert.deepEqual(fixture.upgrades, []);
});

test('a selected profile must complete hello before browser actions', async (t) => {
  const fixture = await targetFixture(t);
  fixture.sessions([{}]);
  fixture.hello['Raw-Extension-Version'] = null;
  const result = await fixture.client().run(['new', 'about:blank']);
  assert.equal(result.value.code, 'PROFILE_NOT_READY');
  assert.deepEqual(fixture.requests.map((entry) => entry.url), ['/json/version']);
});

test('a command pins its route even if the sessions file changes during hello', async (t) => {
  let first;
  const second = await targetFixture(t, { profileId: 'profile-b' });
  first = await targetFixture(t, { onVersion: () => first.sessions([{ profileId: 'profile-b', port: second.port }]) });
  first.sessions([{}]);
  const result = await first.client().run(['new', 'about:blank']);
  assert.equal(result.ok, true, result.text);
  assert.deepEqual(first.requests.map((entry) => entry.url), ['/json/version', '/json/new?about%3Ablank']);
  assert.deepEqual(second.requests, []);
});

test('a caller can pin a verified target across commands while each command rechecks hello', async (t) => {
  const fixture = await targetFixture(t, { epoch: 'epoch-a' });
  fixture.sessions([{}]);
  const client = fixture.client();
  const target = await client.resolveTarget();
  assert.equal(Object.isFrozen(target), true);
  assert.equal(target.profileId, 'profile-a');
  assert.equal(target.bridgeEpoch, 'epoch-a');
  fixture.sessions([{ port: fixture.port + 1, profileId: 'profile-b' }]);
  assert.equal((await client.run(['new', 'about:blank'], { target })).ok, true);
  assert.equal(fixture.requests.at(-1).epoch, 'epoch-a');
  fixture.hello['Raw-Bridge-Epoch'] = 'epoch-b';
  const result = await client.run(['new', 'about:blank'], { target });
  assert.equal(result.value.code, 'BRIDGE_RESTARTED');
  assert.equal(fixture.requests.filter((entry) => entry.url.startsWith('/json/new')).length, 1);
});

test('legacy single hosts work without profile, readiness, or epoch fields', async (t) => {
  const fixture = await targetFixture(t);
  delete fixture.hello['Raw-Profile-Id'];
  delete fixture.hello['Raw-Extension-Version'];
  assert.equal((await fixture.client().run(['new', 'about:blank'])).ok, true);
});

test('old hosts with a verified profile need no new readiness or epoch fields', async (t) => {
  const fixture = await targetFixture(t);
  fixture.sessions([{}]);
  const result = await fixture.client({ RAW_BROWSER_ACCOUNT: 'profile-a' }).run(['new', 'about:blank']);
  assert.equal(result.ok, true, result.text);
});


test('a previously observed epoch cannot disappear during target validation', async (t) => {
  const fixture = await targetFixture(t, { epoch: 'known-epoch' });
  fixture.sessions([{}]);
  const client = fixture.client();
  const target = await client.resolveTarget();
  delete fixture.hello['Raw-Bridge-Epoch'];
  const result = await client.run(['new', 'about:blank'], { target });
  assert.equal(result.value.code, 'BRIDGE_RESTARTED');
  assert.equal(fixture.requests.some((entry) => entry.url.startsWith('/json/new')), false);
});
