import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runSubprocess } from "../mcp/subprocess.mjs";
import { mcpClient } from "../test-support/mcp-client.mjs";

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "raw-subprocess-"));
  const script = path.join(home, "cli.mjs");
  fs.writeFileSync(script, `
    import fs from 'node:fs';
    import { spawn } from 'node:child_process';
    process.on('SIGTERM', () => {});
    if (process.env.RAW_FIXTURE_DESCENDANT === '1') {
      spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{}); setTimeout(()=>require('fs').writeFileSync(process.env.RAW_FIXTURE_MARKER,'late'),700); setInterval(()=>{},1000)"], {stdio:'ignore'});
    }
    fs.writeFileSync(process.env.RAW_FIXTURE_READY, String(process.pid));
    setTimeout(() => fs.writeFileSync(process.env.RAW_FIXTURE_MARKER, 'late'), 700);
    setInterval(() => {}, 1000);
  `);
  return { home, script, marker: path.join(home, "marker"), ready: path.join(home, "ready"),
    close: () => fs.rmSync(home, { recursive: true, force: true }) };
}
const envFor = (f) => ({ ...process.env, RAW_FIXTURE_MARKER: f.marker, RAW_FIXTURE_READY: f.ready });
async function ready(f) {
  const deadline = Date.now() + (process.platform === "win32" ? 6_000 : 3_000);
  while (!fs.existsSync(f.ready)) {
    if (Date.now() > deadline) throw new Error("fixture did not start");
    await delay(10);
  }
}

test("subprocess captures output and reports spawn failure without hanging", async () => {
  const startupBudget = process.platform === "win32" ? 6_000 : 2_000;
  const result = await runSubprocess(process.execPath, ['-e', 'process.stdout.write("ok")'], { timeoutMs: startupBudget });
  assert.equal(result.code, 0); assert.equal(result.stdout, "ok");
  const failed = await runSubprocess(path.join(os.tmpdir(), 'raw-missing-command'), [], { timeoutMs: startupBudget });
  assert.equal(failed.error.code, "ENOENT"); assert.equal(failed.started, false);
  assert.equal((await runSubprocess(process.execPath, ['-e', 'throw 1'], { signal: AbortSignal.abort() })).started, false);
});

test("subprocess timeout escalates ignored TERM and waits for exit before replying", { timeout: 5_000 }, async () => {
  const f = fixture();
  try {
    const result = await runSubprocess(process.execPath, [f.script], { timeoutMs: 250, env: envFor(f) });
    assert.equal(result.reason, "timeout");
    if (process.platform !== "win32") assert.equal(result.exitSignal, "SIGKILL");
    await delay(800); assert.equal(fs.existsSync(f.marker), false, "no delayed action after timeout reply");
  } finally { f.close(); }
});

test("subprocess cancellation stops ordinary descendants before releasing the request", { timeout: process.platform === "win32" ? 12_000 : 5_000 }, async () => {
  const f = fixture(), controller = new AbortController();
  try {
    const running = runSubprocess(process.execPath, [f.script], { timeoutMs: process.platform === "win32" ? 8_000 : 3_000, signal: controller.signal,
      env: { ...envFor(f), RAW_FIXTURE_DESCENDANT: '1' } });
    await ready(f); controller.abort();
    assert.equal((await running).reason, "cancelled");
    await delay(800); assert.equal(fs.existsSync(f.marker), false, "descendant must not act after cancellation");
  } finally { f.close(); }
});

for (const cancel of [false, true]) test("MCP external CLI terminal result waits for termination; cancel=" + cancel, { timeout: process.platform === "win32" ? 12_000 : 6_000 }, async () => {
  const f = fixture();
  const client = mcpClient(path.resolve(import.meta.dirname, '../mcp/raw-browser-mcp.mjs'), {
    ...envFor(f), RAW_HOME: f.home, RAW_CLI: f.script, RAW_MCP_TIMEOUT_MS: cancel ? (process.platform === "win32" ? '8000' : '3000') : '250',
  });
  try {
    const request = client.request('tools/call', { name: 'raw_tabs', arguments: {} });
    if (cancel) { await ready(f); client.cancel(request.id); }
    const response = (await request.promise).result;
    assert.equal(response.isError, true);
    assert.match(response.content[0].text, cancel ? /CANCELLED/ : /DEADLINE_EXCEEDED/);
    // A cold Windows supervisor can receive cancellation before target creation.
    if (process.platform !== "win32" || cancel || fs.existsSync(f.ready)) assert.match(response.content[0].text, /SIDE_EFFECT_UNKNOWN/);
    assert.deepEqual((await client.call('ping')).result, {});
    await delay(800); assert.equal(fs.existsSync(f.marker), false);
  } finally { await client.close(); f.close(); }
});

for (const cancel of [false, true]) test("raw_run keeps its queue slot while aborted external page RPC terminates; cancel=" + cancel, { timeout: process.platform === "win32" ? 20_000 : 7_000 }, async () => {
  const f = fixture();
  fs.writeFileSync(f.script, `
    import fs from 'node:fs';
    const cmd = process.argv.slice(2).filter(v => v !== '--edge' && v !== '--chrome')[0];
    if (cmd === 'click') {
      process.on('SIGTERM', () => setTimeout(() => fs.appendFileSync(process.env.RAW_FIXTURE_MARKER, 'action'), 50));
      fs.writeFileSync(process.env.RAW_FIXTURE_READY, String(process.pid));
      setInterval(() => {}, 1000);
    } else process.stdout.write(JSON.stringify(cmd === 'tabs' ? [{id:'1',windowId:1}] : cmd === 'call' ? {groupId:1} : true));
  `);
  const client = mcpClient(path.resolve(import.meta.dirname, '../mcp/raw-browser-mcp.mjs'), {
    ...envFor(f), RAW_HOME: f.home, RAW_CLI: f.script, RAW_MCP_TIMEOUT_MS: process.platform === "win32" ? '8000' : '3000',
  });
  try {
    assert.equal((await client.tool('raw_claim', {tabId:'1',label:'fixture'})).isError, false);
    const request = client.request('tools/call', {name:'raw_run',arguments:{code:'await page.click("#apply");',timeoutMs:process.platform === "win32" ? 5000 : cancel ? 3000 : 350}});
    await ready(f);
    if (cancel) client.cancel(request.id);
    const response = (await request.promise).result;
    assert.equal(response.isError, true);
    assert.match(response.content[0].text, /cancelled|exceeded|timed out/);
    assert.match(response.content[0].text, /SIDE_EFFECT_UNKNOWN/);
    // Cancellation cannot undo an action during the termination grace period.
    // It must finish that cleanup before replying or admitting the next call.
    const before = fs.existsSync(f.marker) ? fs.readFileSync(f.marker, 'utf8') : '';
    if (process.platform !== 'win32') assert.ok(before.length > 0, 'fixture acted during TERM grace, before reply');
    await delay(250);
    assert.equal(fs.existsSync(f.marker) ? fs.readFileSync(f.marker, 'utf8') : '', before, 'no action after raw_run terminal reply');
    assert.equal((await client.tool('raw_run', {code:'return 42'})).isError, false);
  } finally { await client.close(); f.close(); }
});
