import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { createCleanupQuarantine } from "../mcp/quarantine.mjs";
import { mcpClient } from "../test-support/mcp-client.mjs";

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "raw-quarantine-store-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return { home, store: createCleanupQuarantine(home) };
}

test("quarantine survives a new MCP instance without storing a profile identifier", (t) => {
  const { home, store } = fixture(t), namespace = "chrome:user@example.test:private-profile";
  assert.equal(store.check(namespace).blocked, false);
  assert.equal(store.mark(namespace).persisted, true);
  assert.equal(createCleanupQuarantine(home).check(namespace).blocked, true);
  assert.equal(createCleanupQuarantine(home).check("another-profile").blocked, false);
  const text = fs.readFileSync(store.file, "utf8");
  assert.ok(!text.includes("chrome")); assert.ok(!text.includes("user@")); assert.ok(!text.includes("private-profile"));
  if (process.platform !== "win32") assert.equal(fs.statSync(store.file).mode & 0o777, 0o600);
});

for (const kind of ["empty", "partial", "invalid", "oversized"]) test("existing " + kind + " quarantine state fails closed", (t) => {
  const { home, store } = fixture(t);
  fs.writeFileSync(store.file, kind === "empty" ? "" : kind === "partial" ? '{"version":1' : kind === "oversized" ? Buffer.alloc(65537, 120) : '{}\n', { mode: 0o600 });
  const fresh = createCleanupQuarantine(home);
  assert.equal(fresh.check("any-profile").blocked, true);
  assert.equal(fresh.status().fault, true);
  fresh.mark("another-profile");
  assert.equal(createCleanupQuarantine(home).check("unrelated-profile").blocked, true, "appending cannot heal an unknown earlier record");
  fresh.clear({ acknowledgeProcessesStopped: true });
  assert.equal(createCleanupQuarantine(home).check("any-profile").blocked, false);
});

test("unsafe quarantine destination is rejected without modifying its target", { skip: process.platform === "win32" }, (t) => {
  const { home, store } = fixture(t), target = path.join(home, "outside");
  fs.writeFileSync(target, "unchanged", { mode: 0o600 }); fs.symlinkSync(target, store.file);
  assert.equal(store.check("profile").blocked, true); assert.equal(store.mark("profile").persisted, false);
  assert.throws(() => store.clear({ acknowledgeProcessesStopped: true }), /unsafe/);
  assert.equal(fs.readFileSync(target, "utf8"), "unchanged");
});

test("independent processes append complete quarantine records without losing other namespaces", async (t) => {
  const { home, store } = fixture(t), url = pathToFileURL(path.resolve(import.meta.dirname, "../mcp/quarantine.mjs")).href;
  assert.equal(store.mark("seed").persisted, true);
  const mark = (namespace) => new Promise((resolve, reject) => {
    const code = "import {createCleanupQuarantine} from " + JSON.stringify(url) + ";if(!createCleanupQuarantine(process.env.RAW_HOME).mark(" + JSON.stringify(namespace) + ").persisted)process.exitCode=1;";
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], { env: { ...process.env, RAW_HOME: home }, stdio: "ignore" });
    child.on("error", reject); child.on("close", (code) => code === 0 ? resolve() : reject(new Error("writer failed: " + code)));
  });
  await Promise.all([mark("one"), mark("two"), mark("three"), mark("four")]);
  const fresh = createCleanupQuarantine(home);
  assert.equal(fresh.status().fault, false); assert.equal(fresh.status().entries, 5);
  for (const namespace of ["one", "two", "three", "four"]) assert.equal(fresh.check(namespace).blocked, true);
});

test("manual clearing requires explicit process-stopped acknowledgement and affected MCP restart", (t) => {
  const { home, store } = fixture(t); store.mark("profile");
  const script = path.resolve(import.meta.dirname, "../mcp/quarantine.mjs");
  const options = { env: { ...process.env, RAW_HOME: home }, encoding: "utf8" };
  const denied = spawnSync(process.execPath, [script, "--clear"], options);
  assert.equal(denied.status, 1); assert.match(denied.stderr, /acknowledge-processes-stopped/); assert.equal(fs.existsSync(store.file), true);
  const cleared = spawnSync(process.execPath, [script, "--clear", "--acknowledge-processes-stopped"], options);
  assert.equal(cleared.status, 0, cleared.stderr); assert.equal(fs.existsSync(store.file), false);
  assert.equal(store.check("profile").blocked, true, "live MCP keeps its local quarantine");
  assert.equal(createCleanupQuarantine(home).check("profile").blocked, false, "new MCP can resume only after explicit clearing");
});

test("malformed persistent quarantine rejects actions but leaves MCP local health diagnostics available", { timeout: 5_000 }, async (t) => {
  const { home, store } = fixture(t); fs.writeFileSync(store.file, "torn", { mode: 0o600 });
  const client = mcpClient(path.resolve(import.meta.dirname, "../mcp/raw-browser-mcp.mjs"), { ...process.env, RAW_HOME: home, RAW_CLI: "", RAW_MCP_SUBPROCESS: "", RAW_BRIDGE_BROWSER: "chrome", RAW_BROWSER_ACCOUNT: "", RAW_BROWSER_PORT: "" });
  try {
    const rejected = await client.tool("raw_eval", { tabId: "1", expression: "1+1" });
    assert.equal(rejected.isError, true); assert.match(rejected.text, /PROCESS_CLEANUP_UNKNOWN/);
    const status = await client.tool("raw_status");
    assert.equal(status.isError, true); assert.match(status.text, /record is invalid or unreadable/);
    assert.deepEqual((await client.call("ping")).result, {});
  } finally { await client.close(); }
});
