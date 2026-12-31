import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mcpClient } from '../test-support/mcp-client.mjs';
import { PageHandle } from '../src/browser.ts';
import { PAGE_OPERATIONS, resolvePageOperation } from '../src/page-operations.js';

const root = fileURLToPath(new URL('../', import.meta.url));

function makeManyTabsCli(tabCount) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'raw-many-tabs-'));
  const stateFile = path.join(dir, 'state.json');
  const cli = path.join(dir, 'cli.mjs');
  fs.writeFileSync(stateFile, JSON.stringify({ tabCount }));
  fs.writeFileSync(cli, `
    const tabs = Array.from({ length: ${tabCount} }, (_, i) => ({
      id: String(i + 1),
      title: "Very Long Synthetic Tab Title Number " + i + " for 20KB Truncation Check",
      url: "http://127.0.0.1:9200/orders/item-" + i + "/detail/view?token=SECRET_" + i + "&extra=0123456789abcdef0123456789abcdef",
      active: i === ${tabCount - 1},
      discarded: i < 15,
      frozen: false,
      status: "complete",
      windowId: 1,
      groupId: -1,
      restricted: false,
      missingFields: ["lastAccessed"],
    }));
    const cmd = process.argv[2];
    if (cmd === "tabs") console.log(JSON.stringify(tabs));
    else if (cmd === "status") console.log(JSON.stringify({ bridge: "Mock", protocol: "1.3", extension: "0.9.2", port: 9999 }));
    else console.log("{}");
  `);
  return { dir, cli, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('raw_tabs unfiltered output remains valid JSON and preserves owned/active tabs past 20KB', async () => {
  const mock = makeManyTabsCli(90);
  const client = mcpClient(path.join(root, 'mcp/raw-browser-mcp.mjs'), {
    ...process.env, RAW_HOME: mock.dir, RAW_CLI: mock.cli, RAW_MCP_SUBPROCESS: '1',
    RAW_PERMISSIONS_FILE: path.join(mock.dir, 'permissions.json'),
  }, { timeoutMs: 30_000 });
  try {
    await client.call('initialize');
    const claim = await client.tool('raw_claim', { label: 'gap', tabId: '77' });
    assert.equal(claim.isError, false, claim.text);
    const res = await client.tool('raw_tabs');
    assert.equal(res.isError, false, res.text);
    assert.ok(res.text.length <= 20_000, 'raw_tabs output must stay within 20KB');
    const parsed = JSON.parse(res.text);
    assert.equal(parsed.truncated, true);
    assert.equal(parsed.totalTabs, 90);
    assert.ok(parsed.returnedTabs < 90 && parsed.returnedTabs > 0);
    assert.equal(parsed.omittedTabs, 90 - parsed.returnedTabs);
    assert.ok(parsed.tabs.some(t => t.id === '77' && t.owned === true), 'owned tab must be kept');
    assert.ok(parsed.tabs.some(t => t.id === '90' && t.active === true), 'active tab must be kept');
  } finally {
    await client.close();
    mock.cleanup();
  }
});

test('PageHandle.pause supports explicit client scope and rejects invalid scope', async () => {
  const browserSent = [], pageSent = [];
  const fakePage = Object.create(PageHandle.prototype);
  fakePage.targetId = () => '42';
  fakePage.cdp = { send: async (method, params) => { pageSent.push({ method, params }); return { paused: true, scope: params.scope }; } };
  fakePage.browserCdpSend = async (method, params) => { browserSent.push({ method, params }); return { paused: true, scope: params.scope }; };
  assert.equal((await fakePage.pause('tab-step')).scope, 'tab');
  assert.equal(browserSent.length, 1);
  assert.equal((await fakePage.pause('client-step', 'client')).scope, 'client');
  assert.deepEqual(pageSent[0], { method: 'Raw.pause', params: { tabId: 42, reason: 'client-step', scope: 'client' } });
  assert.equal(browserSent.length, 1, 'client pause must not go over the separate browser channel');
  assert.throws(() => fakePage.pause('bad', 'window'), /HANDOFF_SCOPE_INVALID/);
});

test('PageHandle.describeScene is registered as read-only and redacts secrets', async () => {
  assert.equal(resolvePageOperation('describeScene'), 'describeScene');
  assert.equal(PAGE_OPERATIONS.describeScene, 'read');
  const fakePage = Object.create(PageHandle.prototype);
  fakePage.eval = async () => ({
    url: 'http://127.0.0.1:9200/orders/731?session=SECRET',
    title: '入库草稿 731',
    headings: ['基础信息'],
    scrollChain: [{ key: 'window', scrollLeft: 0, scrollTop: 50, maxScrollTop: 400 }],
    dirtyFieldCount: 1,
    hasUnsavedDraft: true,
    editorActive: false,
    fileControlPresent: true,
    unknownRegions: [],
  });
  const described = await fakePage.describeScene({ documentEpoch: 'd1', recordId: '731' });
  assert.equal(described.schema, 'raw-scene-v1');
  assert.equal(described.L0.canonicalPath, '/orders/731');
  assert.equal(JSON.stringify(described).includes('SECRET'), false);
  assert.equal(described.L3.hasUnsavedDraft, true);
  assert.equal(described.L3.fileControlPresent, true);
});
