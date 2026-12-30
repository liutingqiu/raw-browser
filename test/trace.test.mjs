import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createTraceWriter } from "../mcp/trace.mjs";
import { mcpClient } from "../test-support/mcp-client.mjs";
import { identityBridge } from "../test-support/identity-bridge.mjs";

test("trace serializes only allowlisted metadata to a private local file", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "raw-trace-")), file = path.join(home, 'trace.jsonl');
  try {
    const trace = createTraceWriter(file).start('raw_eval', 'private-session');
    trace.event('running', { browser: 'chrome', profileId: 'user@fixture.test', bridgeEpoch: 'private-epoch',
      code: 'OK', token: 'super-secret', text: 'page contents', url: 'https://fixture.test/private?secret=1' });
    const raw = fs.readFileSync(file, 'utf8'), event = JSON.parse(raw);
    assert.equal(event.phase, 'running'); assert.equal(event.code, 'OK'); assert.equal(event.browser, 'chrome');
    for (const secret of ['private-session', 'user@', 'private-epoch', 'super-secret', 'page contents', 'fixture.test']) assert.ok(!raw.includes(secret));
    assert.match(event.profile, /^[a-f0-9]{16}$/);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("trace is disabled by default and unsafe destinations do not alter tool behavior", () => {
  assert.equal(createTraceWriter().start('raw_eval', 'x').id, undefined);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "raw-trace-"));
  try {
    let warned = 0;
    const trace = createTraceWriter(home, { warn: () => warned++ }).start('raw_eval', 'x');
    trace.event('running'); trace.event('completed');
    assert.equal(warned, 1);
    if (process.platform !== 'win32') {
      const target = path.join(home, 'target'), link = path.join(home, 'link');
      fs.writeFileSync(target, 'unchanged', { mode: 0o600 }); fs.symlinkSync(target, link);
      createTraceWriter(link).start('raw_text', 'x').event('running');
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
    const raw = fs.readFileSync(file, 'utf8'), events = raw.trim().split('\n').map((line) => JSON.parse(line));
    const run = events.filter((event) => event.tool === 'raw_run');
    assert.deepEqual(run.map((event) => event.phase), ['queued', 'target', 'running', 'transport-start', 'transport-end', 'completed']);
    assert.equal(new Set(run.map((event) => event.traceId)).size, 1);
    assert.equal(run.at(-1).code, 'OK');
    assert.ok(!raw.includes('private-task-name')); assert.ok(!raw.includes('trace-profile')); assert.ok(!raw.includes('fixture-token'));
    assert.ok(!raw.includes('https://')); assert.ok(!raw.includes('page.url'));
  } finally { await client.close(); await bridge.close(); fs.rmSync(home, { recursive: true, force: true }); }
});
