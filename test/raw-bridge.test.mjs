import "./_setup.mjs";

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { resolveBridgeConfig, resolveHelpersPath } from "../scripts/raw-bridge.mjs";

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

  // Unknown or dead account falls back compatibly to chrome-bridge.json.
  const fallback = resolveBridgeConfig({
    browser: "chrome",
    env: { RAW_HOME: home, RAW_BROWSER_ACCOUNT: "dead@example.com" },
  });
  assert.equal(fallback.port, 9334);
  assert.equal(fallback.token, "base-token");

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
        Browser: "RawChromeBridge/0.9.1",
        "Protocol-Version": "1.3",
        "Raw-Extension-Version": "0.9.1",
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
