import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { PassThrough, Writable } from "node:stream";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { createSubprocessRunner, runSubprocess } from "../mcp/subprocess.mjs";
import { mcpClient } from "../test-support/mcp-client.mjs";

function fakeChild(onInput = () => {}) {
  const child = new EventEmitter();
  child.pid = 987654321;
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.stdin = new Writable({ write(chunk, _, done) { onInput(String(chunk), child); done(); } });
  child.kills = []; child.kill = (signal) => { child.kills.push(signal); return true; };
  child.unref = () => { child.unreferenced = true; };
  return child;
}

test("Windows launch passes exact user arguments through private stdin and verifies its cleanup receipt", async () => {
  let invocation, received;
  const args = ["", 'quote"slash\\', "space value", "$(write-file evil); & echo nope", "中文"];
  const run = createSubprocessRunner({ platform: "win32", spawnProcess(file, argv, options) {
    invocation = { file, argv, options };
    return fakeChild((line, child) => {
      if (received) return;
      received = JSON.parse(line);
      setImmediate(() => {
        child.stdout.write("answer");
        child.stderr.write("warning\nRAW_SUBPROCESS_STATUS_" + received.nonce + ":17:1:1:0\n");
        child.emit("close", 17, null);
      });
    });
  } });
  const result = await run("C:\\node path\\node.exe", args, { timeoutMs: 500 });
  assert.match(invocation.file, /WindowsPowerShell.*powershell\.exe$/);
  assert.ok(invocation.argv.includes("-File"));
  for (const value of args.filter(Boolean)) assert.ok(!invocation.argv.includes(value), "no user code is shell syntax");
  assert.deepEqual(received.args, args); assert.equal(received.file, "C:\\node path\\node.exe");
  assert.equal(result.code, 17); assert.equal(result.stdout, "answer"); assert.equal(result.stderr, "warning");
  assert.equal(result.cleanupUnknown, false); assert.equal(result.started, true);
});

for (const platform of ["win32", "linux"]) test("hung " + platform + " cleanup has a bounded unknown result", async () => {
  const child = fakeChild(), signals = [];
  const run = createSubprocessRunner({ platform, spawnProcess: () => child, signalProcess: (_, signal) => signals.push(signal) });
  const result = await run("fixture", [], { timeoutMs: 5, graceMs: 1, cleanupTimeoutMs: 30 });
  assert.equal(result.reason, "timeout"); assert.equal(result.cleanupUnknown, true);
  assert.equal(result.error.code, "PROCESS_CLEANUP_UNKNOWN"); assert.equal(result.started, true);
  assert.equal(child.unreferenced, true); assert.equal(child.stdout.destroyed, true); assert.equal(child.stderr.destroyed, true);
  assert.ok(platform === "win32" ? child.kills.includes("SIGKILL") : signals.includes("SIGKILL"));
});

test("Windows missing or forged supervision receipts cannot confirm process cleanup", async () => {
  const run = createSubprocessRunner({ platform: "win32", spawnProcess() {
    const child = fakeChild();
    setImmediate(() => { child.stderr.write("\nRAW_SUBPROCESS_STATUS_00000000000000000000000000000000:0:1:1:0\n"); child.emit("close", 0, null); });
    return child;
  } });
  const result = await run("fixture", [], { timeoutMs: 500 });
  assert.equal(result.cleanupUnknown, true); assert.equal(result.error.code, "PROCESS_CLEANUP_UNKNOWN");
});

test("MCP quarantines the entire external adapter namespace after cleanup becomes unknown", { timeout: 8_000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "raw-quarantine-"));
  const preload = path.join(home, "preload.mjs"), adapter = path.join(home, "adapter.mjs"), launches = path.join(home, "launches");
  fs.writeFileSync(adapter, "throw new Error('fixture should be intercepted')");
  fs.writeFileSync(preload, [
    "import cp from 'node:child_process'; import {syncBuiltinESMExports} from 'node:module';",
    "import {EventEmitter} from 'node:events'; import {PassThrough} from 'node:stream'; import fs from 'node:fs';",
    "const original=cp.spawn; cp.spawn=(file,args,options)=>{",
    "if(args?.[0]!==process.env.RAW_CLI && !String(args?.at(-1)).endsWith('subprocess-windows.ps1'))return original(file,args,options);",
    "fs.appendFileSync(process.env.RAW_FIXTURE_LAUNCHES,'launch\\n');",
    "const c=new EventEmitter(); c.pid=987654321; c.stdin=new PassThrough(); c.stdout=new PassThrough(); c.stderr=new PassThrough(); c.kill=()=>true; c.unref=()=>{}; return c;};",
    "process.kill=()=>true; syncBuiltinESMExports();",
  ].join("\n"));
  const env = {
    ...process.env, RAW_HOME: home, RAW_CLI: adapter, RAW_MCP_TIMEOUT_MS: "10", RAW_FIXTURE_LAUNCHES: launches,
    NODE_OPTIONS: ((process.env.NODE_OPTIONS || "") + " --import=" + pathToFileURL(preload).href).trim(),
  };
  let client = mcpClient(path.resolve(import.meta.dirname, "../mcp/raw-browser-mcp.mjs"), env);
  try {
    const firstPending = client.tool("raw_eval", { tabId: "1", expression: "1+1" });
    const queuedPending = client.tool("raw_eval", { tabId: "1", expression: "2+2" });
    const [first, queued] = await Promise.all([firstPending, queuedPending]);
    assert.equal(first.isError, true); assert.match(first.text, /PROCESS_CLEANUP_UNKNOWN/);
    assert.match(first.text, /Restarting MCP alone does not confirm/);
    assert.match(queued.text, /PROCESS_CLEANUP_UNKNOWN/, "already prepared same-tab request is stopped before execution");
    for (const [tool, args] of [["raw_tabs", {}], ["raw_use", { browser: "chrome" }], ["raw_eval", { tabId: "2", expression: "1+1" }]]) {
      const result = await client.tool(tool, args);
      assert.equal(result.isError, true); assert.match(result.text, /PROCESS_CLEANUP_UNKNOWN/);
    }
    assert.match((await client.tool("raw_status")).text, /quarantined/);
    assert.equal((await client.tool("raw_approve", { origin: "https://fixture.test", scope: "session" })).isError, false);
    assert.match((await client.tool("unknown_fixture_tool")).text, /unknown tool/);
    assert.deepEqual((await client.call("ping")).result, {});
    await client.close();
    client = mcpClient(path.resolve(import.meta.dirname, "../mcp/raw-browser-mcp.mjs"), env);
    assert.match((await client.tool("raw_eval", { tabId: "2", expression: "3+3" })).text, /PROCESS_CLEANUP_UNKNOWN/, "MCP restart cannot bypass the persistent quarantine");
    assert.equal(fs.readFileSync(launches, "utf8").trim().split("\n").length, 1, "no browser adapter is launched after quarantine");
  } finally { await client.close(); fs.rmSync(home, { recursive: true, force: true }); }
});

test("Windows Job supervision drains descendants even when the target parent already exited", { skip: process.platform !== "win32", timeout: 10_000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "raw-job-orphan-")), marker = path.join(home, "late");
  const parent = path.join(home, "parent.mjs"), descendant = path.join(home, "descendant.cjs");
  fs.writeFileSync(descendant, "setTimeout(()=>require('fs').writeFileSync(process.env.RAW_FIXTURE_MARKER,'late'),700);setInterval(()=>{},1000)");
  fs.writeFileSync(parent, "import {spawn} from 'node:child_process';spawn(process.execPath,[process.env.RAW_FIXTURE_DESCENDANT],{stdio:['ignore','inherit','inherit']});process.exit(0)");
  try {
    const result = await runSubprocess(process.execPath, [parent], { timeoutMs: 12_000,
      env: { ...process.env, RAW_FIXTURE_MARKER: marker, RAW_FIXTURE_DESCENDANT: descendant } });
    assert.equal(result.code, 0); assert.equal(result.error, undefined); assert.equal(result.cleanupUnknown, false);
    await delay(900); assert.equal(fs.existsSync(marker), false);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("Windows native argument quoting preserves empty values, quotes and trailing backslashes", { skip: process.platform !== "win32", timeout: 10_000 }, async () => {
  const args = ["", 'a"b', "C:\\dir with space\\", "$(echo no); & echo no", "中文"];
  const result = await runSubprocess(process.execPath, ["-e", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", ...args], { timeoutMs: 6_000 });
  assert.equal(result.error, undefined); assert.equal(result.code, 0); assert.deepEqual(JSON.parse(result.stdout), args);
});

for (const force of [false, true]) test("Windows Job stops an already running descendant; force-supervisor-exit=" + force, { skip: process.platform !== "win32", timeout: 15_000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "raw-job-ready-"));
  const parent = path.join(home, "parent.mjs"), descendant = path.join(home, "descendant.cjs");
  const ready = path.join(home, "ready"), parentPid = path.join(home, "parent-pid"), marker = path.join(home, "late");
  fs.writeFileSync(descendant, "require('fs').writeFileSync(process.env.RAW_FIXTURE_READY,String(process.pid));setTimeout(()=>require('fs').writeFileSync(process.env.RAW_FIXTURE_MARKER,'late'),1000);setInterval(()=>{},1000)");
  fs.writeFileSync(parent, "import fs from 'node:fs';import {spawn} from 'node:child_process';fs.writeFileSync(process.env.RAW_FIXTURE_PARENT_PID,String(process.pid));spawn(process.execPath,[process.env.RAW_FIXTURE_DESCENDANT],{stdio:['ignore','inherit','inherit']});setInterval(()=>{},1000)");
  let supervisor;
  const controller = new AbortController();
  const run = createSubprocessRunner({ spawnProcess(file, args, options) { supervisor = spawn(file, args, options); return supervisor; } });
  const running = run(process.execPath, [parent], { timeoutMs: 10_000, signal: controller.signal,
    env: { ...process.env, RAW_FIXTURE_READY: ready, RAW_FIXTURE_PARENT_PID: parentPid, RAW_FIXTURE_MARKER: marker, RAW_FIXTURE_DESCENDANT: descendant } });
  try {
    const deadline = Date.now() + 7_000;
    while (!fs.existsSync(ready) && Date.now() < deadline) await delay(20);
    assert.equal(fs.existsSync(ready), true, "descendant must execute and acknowledge readiness before cancellation");
    if (force) supervisor.kill("SIGKILL"); else controller.abort();
    const result = await running;
    assert.equal(result.cleanupUnknown, force, "abrupt supervisor exit has no authenticated cleanup receipt");
    if (!force) assert.equal(result.reason, "cancelled");
    await delay(1_300); assert.equal(fs.existsSync(marker), false, "kernel Job cleanup prevents delayed actions");
  } finally {
    supervisor?.kill("SIGKILL");
    for (const file of [ready, parentPid]) if (fs.existsSync(file)) { try { process.kill(Number(fs.readFileSync(file, "utf8")), "SIGKILL"); } catch {} }
    await running;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
