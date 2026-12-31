import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { identityBridge } from "../test-support/identity-bridge.mjs";
import { mcpClient } from "../test-support/mcp-client.mjs";

const script = path.resolve(import.meta.dirname, '../mcp/raw-browser-mcp.mjs');
async function world(subprocess = false) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'raw-mcp-target-'));
  const bridges = await Promise.all([identityBridge('profile-a'), identityBridge('profile-b')]);
  const config = path.join(home, 'browser-profiles'); fs.mkdirSync(config);
  fs.writeFileSync(path.join(home, 'chrome-bridge.json'), JSON.stringify({ token: 'fixture-token', port: bridges[0].port }));
  const select = (index) => {
    const bridge = bridges[index];
    fs.writeFileSync(path.join(home, 'chrome-sessions.json'), JSON.stringify({ sessions: [{
      pid: process.pid, port: bridge.port, profileId: bridge.state.profileId, bridgeEpoch: bridge.state.epoch,
    }] }));
    fs.writeFileSync(path.join(config, 'current.json'), JSON.stringify({ mode: 'chrome-extension', account: bridge.state.profileId }));
  };
  select(0);
  const client = mcpClient(script, { ...process.env, RAW_HOME: home, RAW_CLI: '', RAW_BROWSER_PORT: '', RAW_BROWSER_ACCOUNT: '',
    RAW_BRIDGE_BROWSER: 'chrome', RAW_MCP_SUBPROCESS: subprocess ? '1' : '0' });
  const close = async () => { await client.close(); await Promise.all(bridges.map((b) => b.close())); fs.rmSync(home, {recursive:true,force:true}); };
  try { await client.call('initialize'); }
  catch (error) { await close(); throw error; }
  return { home, bridges, client, select, close };
}

for (const subprocess of [false, true]) test('MCP pins multi-step routing and ownership to profile/epoch; subprocess=' + subprocess, { timeout: 20_000 }, async () => {
  const w = await world(subprocess);
  try {
    const { client, bridges, select } = w;
    assert.equal((await client.tool('raw_claim', { label: 'same-name', tabId: '1' })).isError, false);
    let firstRead;
    const seen = new Promise((resolve) => { firstRead = resolve; });
    bridges[0].state.onUrl = () => firstRead();
    const running = client.tool('raw_run', { code: 'const a = await page.url(); await sleep(150); return [a, await page.url()];' });
    await seen; bridges[0].state.onUrl = null;
    select(1);
    const result = await running;
    assert.equal(result.isError, false, result.text);
    assert.deepEqual(JSON.parse(result.text.slice('returned: '.length)), ['https://profile-a.test/', 'https://profile-a.test/']);
    assert.equal(bridges[1].state.calls.length, 0, 'a running script must never consult the replacement profile');
    const unowned = await client.tool('raw_run', { code: 'return await page.url()' });
    assert.equal(unowned.isError, true); assert.match(unowned.text, /no claimed tab/);
    assert.equal((await client.tool('raw_claim', { label: 'same-name', tabId: '1' })).isError, false);
    select(0);
    assert.equal((await client.tool('raw_run', { code: 'return await page.url()' })).text, 'returned: https://profile-a.test/');
    const registries = () => fs.readdirSync(w.home).filter((file) => /^tab-owners-chrome-[a-f0-9]{24}\.json$/.test(file));
    assert.equal(registries().length, 2);
    bridges[0].state.epoch = 'epoch-restarted'; select(0);
    const reused = await client.tool('raw_run', { code: 'return await page.url()' });
    assert.equal(reused.isError, true); assert.match(reused.text, /no claimed tab/);
    assert.equal(registries().length, 2, 'a read of a fresh lifetime does not write ownership');
    assert.equal((await client.tool('raw_claim', { label: 'same-name', tabId: '1' })).isError, false);
    assert.equal(registries().length, 3);
  } finally { await w.close(); }
});

test('MCP rejects a target restart in the middle of a script and never falls back', { timeout: 20_000 }, async () => {
  const w = await world();
  try {
    assert.equal((await w.client.tool('raw_claim', { label: 'worker', tabId: '1' })).isError, false);
    let resolveRead; const seen = new Promise((resolve) => { resolveRead = resolve; });
    w.bridges[0].state.onUrl = () => resolveRead();
    const running = w.client.tool('raw_run', { code: 'await page.eval("true"); await page.url(); await sleep(150); return await page.url();' });
    await seen; w.bridges[0].state.onUrl = null;
    w.bridges[0].state.epoch = 'new-lifetime';
    const result = await running;
    assert.equal(result.isError, true); assert.match(result.text, /BRIDGE_RESTARTED/); assert.match(result.text, /SIDE_EFFECT_UNKNOWN/);
    assert.equal(w.bridges[1].state.calls.length, 0);
  } finally { await w.close(); }
});

test('MCP CPU loops, cancellation and script stdout leave JSON-RPC responsive', { timeout: 20_000 }, async () => {
  const w = await world();
  try {
    assert.equal((await w.client.tool('raw_claim', { label: 'worker', tabId: '1' })).isError, false);
    const looping = w.client.tool('raw_run', { code: 'for (;;) {}', timeoutMs: 180 });
    await delay(30); assert.deepEqual((await w.client.call('ping')).result, {});
    assert.match((await looping).text, /exceeded/);
    const cancelled = w.client.request('tools/call', { name: 'raw_run', arguments: {
      code: 'await page.eval("true"); await sleep(5000); return await page.url();',
    } });
    await delay(100); w.client.cancel(cancelled.id);
    const result = await cancelled.promise;
    assert.equal(result.result.isError, true); assert.match(result.result.content[0].text, /cancelled/);
    assert.match(result.result.content[0].text, /SIDE_EFFECT_UNKNOWN/);
    const stdout = await w.client.tool('raw_run', { code: 'process.stdout.write("not JSON\\n"); return 7;' });
    assert.equal(stdout.isError, false); assert.equal(stdout.text, 'returned: 7');
    const before = w.bridges[0].state.calls.length;
    const later = await w.client.tool('raw_run', { code: 'setTimeout(() => page.eval("late"), 80); return 1;' });
    assert.equal(later.isError, false); const after = w.bridges[0].state.calls.length;
    await delay(150); assert.equal(w.bridges[0].state.calls.length, after); assert.ok(after > before);
  } finally { await w.close(); }
});

test('MCP does not modify ownership or approve a broken configured policy', { timeout: 20_000 }, async () => {
  const w = await world();
  try {
    fs.writeFileSync(path.join(w.home, 'browser-profiles', 'current.json'), JSON.stringify({ mode:'chrome-extension', account:'missing' }));
    const result = await w.client.tool('raw_claim', { label:'worker', tabId:'1' });
    assert.equal(result.isError, true); assert.match(result.text, /PROFILE_NOT_FOUND/);
    assert.equal(fs.readdirSync(w.home).some((file) => file.startsWith('tab-owners-')), false);
    fs.writeFileSync(path.join(w.home, 'permissions.json'), '{broken');
    const approval = await w.client.tool('raw_approve', { origin:'https://fixture.test', scope:'session' });
    assert.equal(approval.isError, true); assert.match(approval.text, /PERMISSIONS_/);
    assert.equal(fs.readFileSync(path.join(w.home, 'permissions.json'), 'utf8'), '{broken');
  } finally { await w.close(); }
});


test('a later deny revokes session approval before any navigation', { timeout: 20_000 }, async () => {
  const w = await world();
  try {
    const policy = path.join(w.home, 'permissions.json');
    fs.writeFileSync(policy, JSON.stringify({defaultAccess:'ask',origins:{}}));
    assert.equal((await w.client.tool('raw_approve', {origin:'https://fixture.test',scope:'session'})).isError, false);
    fs.writeFileSync(policy, JSON.stringify({defaultAccess:'ask',origins:{'https://fixture.test':{access:'deny'}}}));
    const result = await w.client.tool('raw_new', {url:'https://fixture.test/'});
    assert.equal(result.isError, true); assert.match(result.text, /blocked/);
    const approval = await w.client.tool('raw_approve', {origin:'https://fixture.test',scope:'session'});
    assert.equal(approval.isError, true); assert.match(approval.text, /cannot override deny/);
    assert.equal(w.bridges[0].state.calls.some((call) => call.path?.startsWith('/json/new')), false);
  } finally { await w.close(); }
});

for (const subprocess of [false,true]) test('managed draft preserves ownership and refuses weak MCP modes with readable legacy pages, subprocess='+subprocess,async () => {
  const w = await world(subprocess);
  try {
    const client = w.client;
    assert.equal((await client.tool('raw_claim',{label:'worker',tabId:'1'})).isError,false);
    const code = "return await page.managedDraft({version:1,step:'bind',spec:{version:1,origin:'https://profile-a.test'}})";
    const weak = await client.tool('raw_run',{code});
    assert.equal(weak.isError,true);
    assert.match(weak.text,subprocess ? /PAGE_METHOD_UNSUPPORTED/ : /CAPABILITY_UNSUPPORTED/);
    const read = await client.tool('raw_run',{code:'return await page.url()'});
    assert.equal(read.text,'returned: https://profile-a.test/');
    assert.equal(w.bridges[0].state.calls.some(c=>c.method==='Raw.managedDraft' || c.method==='Raw.click'),false);
  } finally { await w.close(); }
});

test('a new origin denial blocks prepare and commit even after the original managed binding',async () => {
  const w = await world();
  try {
    const client=w.client, state=w.bridges[0].state;
    state.version={'Raw-Extension-Protocol':'1','Raw-Capabilities':['client-lifecycle-v1','managed-draft-v1']};
    const epoch=crypto.randomUUID(),operationId=crypto.randomUUID(),contextId=crypto.randomUUID();
    const expiresAt=Date.now()+30000;
    state.draft=({step})=>({version:1,operationId,epoch,identity:'matched',draft:'untouched',
      ...(step==='release'?{control:'released',cleanup:'confirmed'}:{contextId,control:'observing',cleanup:'active'}),
      dispatch:'not_dispatched',outcome:'not_dispatched',verification:{level:'E1',required:'E3',preExisting:false},
      events:(step==='release'?['proposed','bound','released']:['proposed','bound']).map((phase,i)=>({phase,seq:i+1,elapsedMs:i,operationId,epoch,...(i?{}:{ttlMs:30000,expiresAt})}))});
    const spec=(await import('../test-support/draft-site.mjs')).draftSpec('https://profile-a.test/draft/one/');
    const run=request=>client.tool('raw_run',{code:'return await page.managedDraft('+JSON.stringify(request)+')'});
    assert.equal((await client.tool('raw_claim',{label:'worker',tabId:'1'})).isError,false);
    const b=await run({version:1,step:'bind',spec});
    assert.equal(b.isError,false,b.text);
    fs.writeFileSync(path.join(w.home,'permissions.json'),JSON.stringify({defaultAccess:'allow',origins:{[spec.origin]:{access:'deny'}}}));
    for (const step of ['prepare','commit','verify']) assert.match((await run({version:1,step,contextId})).text,/blocked/);
    assert.match((await run({version:1,step:'reconcile',spec})).text,/blocked/);
    assert.equal(state.calls.filter(c=>c.method==='Raw.managedDraft').length,1);
    assert.equal((await run({version:1,step:'release',contextId})).isError,false);
    assert.match((await run({version:1,step:'commit',contextId})).text,/DRAFT_CONTEXT_INVALID/);
    assert.deepEqual(state.calls.filter(c=>c.method==='Raw.managedDraft').map(c=>c.params.step),['bind','release']);
  } finally { await w.close(); }
});
