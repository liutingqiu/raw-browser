import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createTraceWriter, consumeTraceDiagnostics } from "../mcp/trace.mjs";
import { mcpClient } from "../test-support/mcp-client.mjs";
import { identityBridge } from "../test-support/identity-bridge.mjs";
import { createBridgeClient } from "../scripts/raw-bridge.mjs";
import { setTimeout as delay } from "node:timers/promises";

test("trace serializes only allowlisted metadata to a private local file", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "raw-trace-")), file = path.join(home, 'trace.jsonl');
  try {
    const writer = createTraceWriter(file), trace = writer.start('raw_eval', 'private-session');
    trace.event('running', { browser: 'chrome', profileId: 'user@fixture.test', bridgeEpoch: 'private-epoch',
      code: 'OK', token: 'super-secret', text: 'page contents', url: 'https://fixture.test/private?secret=1' });
    assert.equal(await writer.flush(), true);
    const raw = fs.readFileSync(file, 'utf8'), event = JSON.parse(raw);
    assert.equal(event.phase, 'running'); assert.equal(event.code, 'OK'); assert.equal(event.browser, 'chrome');
    for (const secret of ['private-session', 'user@', 'private-epoch', 'super-secret', 'page contents', 'fixture.test']) assert.ok(!raw.includes(secret));
    assert.match(event.profile, /^[a-f0-9]{16}$/);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("trace is disabled by default and unsafe destinations do not alter tool behavior", async () => {
  assert.equal(createTraceWriter().start('raw_eval', 'x').id, undefined);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "raw-trace-"));
  try {
    let warned = 0;
    const writer = createTraceWriter(home, { warn: () => warned++ }), trace = writer.start('raw_eval', 'x');
    trace.event('running'); trace.event('completed');
    assert.equal(await writer.flush(), false);
    assert.equal(warned, 1);
    if (process.platform !== 'win32') {
      const target = path.join(home, 'target'), link = path.join(home, 'link');
      fs.writeFileSync(target, 'unchanged', { mode: 0o600 }); fs.symlinkSync(target, link);
      const linked = createTraceWriter(link); linked.start('raw_text', 'x').event('running');
      assert.equal(await linked.flush(), false);
      assert.equal(fs.readFileSync(target, 'utf8'), 'unchanged');
    }
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("MCP trace correlates queue, target, transport and completion without page data", { timeout: 10_000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "raw-trace-mcp-"));
  const bridge = await identityBridge('trace-profile');
  const file = path.join(home, 'trace.jsonl');
  fs.writeFileSync(path.join(home, 'chrome-bridge.json'), JSON.stringify({ token: 'fixture-token', port: bridge.port }));
  const client = mcpClient(path.resolve(import.meta.dirname, '../mcp/raw-browser-mcp.mjs'), {
    ...process.env, RAW_CLI: '', RAW_HOME: home, RAW_TRACE_FILE: file, RAW_BRIDGE_BROWSER: 'chrome', RAW_BROWSER_PORT: '', RAW_BROWSER_ACCOUNT: '',
  });
  try {
    assert.equal((await client.tool('raw_claim', { tabId: '1', label: 'private-task-name' })).isError, false);
    assert.equal((await client.tool('raw_run', { code: 'return await page.url()' })).isError, false);
    await client.close();
    const raw = fs.readFileSync(file, 'utf8'), events = raw.trim().split('\n').map((line) => JSON.parse(line));
    const run = events.filter((event) => event.tool === 'raw_run');
    assert.deepEqual(run.filter((event) => event.phase !== 'layer').map((event) => event.phase), ['queued', 'target', 'running', 'transport-start', 'transport-end', 'completed']);
    assert.equal(new Set(run.map((event) => event.traceId)).size, 1);
    assert.equal(run.at(-1).code, 'OK');
    assert.ok(!raw.includes('private-task-name')); assert.ok(!raw.includes('trace-profile')); assert.ok(!raw.includes('fixture-token'));
    assert.ok(!raw.includes('https://')); assert.ok(!raw.includes('page.url'));
  } finally { await client.close(); await bridge.close(); fs.rmSync(home, { recursive: true, force: true }); }
});

function stalledIo() {
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const writes = [];
  const io = { async lstat() { return { isSymbolicLink: () => false }; }, async open() { return {
    async stat() { return { isFile: () => true, nlink: 1, mode: 0o600, uid: process.getuid?.() }; },
    async writeFile(data) { await blocked; writes.push(data); }, async close() {},
  }; } };
  return { io, release, writes };
}

test('slow diagnostics leave cancellation live and flush has a bounded deadline', async () => {
  const stalled = stalledIo(), warnings = [];
  const writer = createTraceWriter('fixture', { io: stalled.io, warn: (message) => warnings.push(message) });
  const trace = writer.start('raw_click', 'x');
  trace.event('running');
  const controller = new AbortController();
  const cancel = delay(20).then(() => { controller.abort(); trace.event('cancel-requested'); });
  await cancel;
  assert.equal(controller.signal.aborted, true);
  assert.equal(stalled.writes.length, 0, 'a pending write must not stall cancel timers');
  assert.equal(await writer.flush(20), false);
  assert.ok(warnings.some((message) => message.includes('incomplete')));
  stalled.release();
  assert.equal(await writer.flush(), true);
  assert.deepEqual(stalled.writes.map((line) => JSON.parse(line).phase), ['running', 'cancel-requested']);
});

test('trace overload is bounded and explicitly disables incomplete diagnostics', async () => {
  const stalled = stalledIo(), warnings = [];
  const writer = createTraceWriter('fixture', { io: stalled.io, maxPendingRecords: 2, warn: (message) => warnings.push(message) });
  const trace = writer.start('raw_click', 'x');
  for (let i = 0; i < 1000; i++) trace.event('running');
  assert.equal(warnings.length, 1); assert.match(warnings[0], /queue limit.*dropped/);
  assert.equal(writer.start('raw_click', 'x').id, undefined);
  stalled.release(); assert.equal(await writer.flush(), false);
  assert.equal(stalled.writes.length, 2);
});

test('existing trace links are rejected before open even without a platform no-follow flag', async () => {
  let opened = false;
  const writer = createTraceWriter('fixture-link', { io: {
    async lstat() { return { isSymbolicLink: () => true }; },
    async open() { opened = true; throw new Error('must not open a link'); },
  } });
  writer.start('raw_click', 'x').event('running');
  assert.equal(await writer.flush(), false);
  assert.equal(opened, false);
});

test('layer metadata requires a matching random trace ID, allowlists fields, and supports no timings', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'raw-trace-layer-')), file = path.join(home, 'trace.jsonl');
  try {
    const writer = createTraceWriter(file, { durations: false }), trace = writer.start('raw_eval', 'x');
    trace.layer({ traceId: 'wrong', layer: 'host', transport: 'http' });
    trace.layer({ traceId: trace.id, layer: 'user-url', transport: 'ws' });
    const stderr = consumeTraceDiagnostics('business error\nRAW_TRACE_META ' + JSON.stringify({ traceId: trace.id, layer: 'host', transport: 'http', durationMs: 5, token: 'secret' }) + '\n', trace);
    assert.equal(stderr, 'business error\n');
    assert.equal(await writer.flush(), true);
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(record.layer, 'host'); assert.equal(record.durationMs, undefined); assert.equal(record.token, undefined);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('pooled WS trace correlates out-of-order replies per request and ignores mismatched echoes', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'raw-trace-pool-')), bridge = await identityBridge('trace-pool');
  fs.writeFileSync(path.join(home, 'chrome-bridge.json'), JSON.stringify({ token: 'fixture-token', port: bridge.port }));
  const client = createBridgeClient({ browser: 'chrome', env: { RAW_HOME: home, RAW_BRIDGE_BROWSER: 'chrome' } });
  const first = [], second = [], completed = [];
  const a = '12345678-1234-4234-8234-123456789abc', b = '12345678-1234-4234-8234-123456789abd';
  try {
    bridge.state.traceEcho = true;
    const target = await client.resolveTarget();
    bridge.state.responseDelay = (message) => message.params?.expression === 'slow' ? 80 : 0;
    await Promise.all([
      client.execute(['call', 'Runtime.evaluate', '{"expression":"slow"}'], { target, trace: { id: a, timings: true, onLayer: (entry) => first.push(entry) } }).then(() => completed.push(a)),
      client.execute(['call', 'Runtime.evaluate', '{"expression":"fast"}'], { target, trace: { id: b, timings: true, onLayer: (entry) => second.push(entry) } }).then(() => completed.push(b)),
    ]);
    assert.deepEqual(completed, [b, a]); assert.equal(client.poolSize(), 1);
    for (const [entries, id] of [[first, a], [second, b]]) {
      assert.ok(entries.every((entry) => entry.traceId === id));
      assert.ok(entries.some((entry) => entry.layer === 'host' && entry.transport === 'http'));
      assert.ok(entries.some((entry) => entry.layer === 'extension' && entry.transport === 'ws' && entry.durationMs === 1));
      assert.ok(entries.some((entry) => entry.layer === 'bridge'));
      assert.ok(!entries.some((entry) => entry.layer === 'extension' && entry.transport === 'http'), 'version readiness is host-only');
    }
    const mismatch = []; bridge.state.traceEcho = a;
    await client.execute(['call', 'Runtime.evaluate', '{}'], { target, trace: { id: b, timings: false, onLayer: (entry) => mismatch.push(entry) } });
    assert.ok(!mismatch.some((entry) => entry.transport === 'ws'));
    const before = bridge.state.calls.length;
    await client.execute(['call', 'Runtime.evaluate', '{}'], { target });
    assert.ok(bridge.state.calls.slice(before).every((call) => call.traceId === undefined), 'disabled tracing adds no request metadata');
  } finally { await client.close(); await bridge.close(); fs.rmSync(home, { recursive: true, force: true }); }
});

for (const subprocess of [false, true]) test('MCP builtin trace includes bridge/host/extension metadata (' + (subprocess ? 'subprocess' : 'in-process') + ')', { timeout: 15000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'raw-trace-full-')), bridge = await identityBridge('private-profile');
  const file = path.join(home, 'trace.jsonl');
  bridge.state.traceEcho = true;
  fs.writeFileSync(path.join(home, 'chrome-bridge.json'), JSON.stringify({ token: 'fixture-token', port: bridge.port }));
  const client = mcpClient(path.resolve(import.meta.dirname, '../mcp/raw-browser-mcp.mjs'), {
    ...process.env, RAW_CLI: '', RAW_HOME: home, RAW_TRACE_FILE: file, RAW_BRIDGE_BROWSER: 'chrome', RAW_BROWSER_PORT: '', RAW_BROWSER_ACCOUNT: '',
    RAW_MCP_SUBPROCESS: subprocess ? '1' : '0',
  });
  try {
    assert.equal((await client.tool('raw_claim', { tabId: '1', label: 'private-label' })).isError, false);
    assert.equal((await client.tool('raw_run', { code: 'return await page.url()' })).isError, false);
    await client.close();
    const raw = fs.readFileSync(file, 'utf8'), events = raw.trim().split('\n').map(JSON.parse);
    const run = events.filter((entry) => entry.tool === 'raw_run');
    assert.equal(new Set(run.map((entry) => entry.traceId)).size, 1);
    for (const layer of ['bridge', 'host', 'extension']) assert.ok(run.some((entry) => entry.layer === layer), layer);
    for (const secret of ['private-profile', 'private-label', 'fixture-token', 'https://', 'page.url', 'RAW_TRACE_META']) assert.ok(!raw.includes(secret), secret);
  } finally { await client.close(); await bridge.close(); fs.rmSync(home, { recursive: true, force: true }); }
});

test('pooled bridge sends a per-request cancel frame on abort and deadline, without closing sibling traffic', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'raw-control-cancel-')), bridge = await identityBridge('cancel-fixture');
  fs.writeFileSync(path.join(home, 'chrome-bridge.json'), JSON.stringify({ token: 'fixture-token', port: bridge.port }));
  const client = createBridgeClient({ browser: 'chrome', env: { RAW_HOME: home } });
  try {
    const target = await client.resolveTarget();
    bridge.state.responseDelay = (message) => message.params?.expression === 'stall' ? 120 : 0;
    for (const mode of ['abort', 'deadline']) {
      const controller = new AbortController();
      const result = client.execute(['call', 'Runtime.evaluate', '{"expression":"stall"}'], { target, signal: controller.signal, timeoutMs: mode === 'deadline' ? 25 : 500 });
      if (mode === 'abort') {
        while (!bridge.state.calls.some((entry) => entry.method === 'Runtime.evaluate')) await delay(2);
        controller.abort();
      }
      await assert.rejects(result, /cancelled|timed out/);
      for (let tries = 0; !bridge.state.calls.some((entry) => entry.method === 'Raw.cancelRequest') && tries < 50; tries++) await delay(2);
      const cancel = bridge.state.calls.find((entry) => entry.method === 'Raw.cancelRequest');
      assert.ok(Number.isInteger(cancel?.params.requestId));
      assert.equal((await client.execute(['call', 'Runtime.evaluate', '{}'], { target })).result.value, true);
      assert.equal(client.poolSize(), 1);
      bridge.state.calls.length = 0;
    }
  } finally { await client.close(); await bridge.close(); fs.rmSync(home, { recursive: true, force: true }); }
});
