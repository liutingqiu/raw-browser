/** Real Chrome -> MV3 extension -> self-contained native host -> MCP acceptance.
 * Linux only. All profiles, native registrations, config and pages are temporary.
 * RAW_TEST_HOST must name a built self-contained executable; nothing is installed.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { mcpClient } from "../test-support/mcp-client.mjs";

if (process.platform !== 'linux') throw new Error('This isolated extension smoke currently requires Linux/Xvfb.');
const host = process.env.RAW_TEST_HOST;
if (!host || !fs.existsSync(host)) throw new Error('Set RAW_TEST_HOST to a self-contained native host executable.');
const repo = path.resolve(import.meta.dirname, '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'raw-extension-e2e-'));
const rawHome = path.join(root, 'raw'); fs.mkdirSync(rawHome, { mode: 0o700 });
const extension = path.join(root, 'extension'); fs.cpSync(path.join(repo, 'edge-bridge/extension'), extension, { recursive: true });
const manifest = JSON.parse(fs.readFileSync(path.join(extension, 'manifest.json'), 'utf8'));
const extensionId = crypto.createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex').slice(0, 32)
  .split('').map((c) => String.fromCharCode(97 + Number.parseInt(c, 16))).join('');
const token = crypto.randomBytes(32).toString('hex');
const free = http.createServer(); await new Promise((r) => free.listen(0, '127.0.0.1', r));
const port = free.address().port; await new Promise((r) => free.close(r));
fs.writeFileSync(path.join(rawHome, 'chrome-bridge.json'), JSON.stringify({ token, port }), { mode: 0o600 });
const browsers = []; const clients = []; let displayServer; let fixture;
const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
async function waitFor(probe, description, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const value = await probe(); if (value) return value; await delay(100); }
  throw new Error('Timed out: ' + description);
}
function cdpPipe(child) {
  let seq = 0; let buffer = ''; const pending = new Map();
  child.stdio[4].on('data', (data) => {
    buffer += data;
    for (;;) {
      const end = buffer.indexOf('\0'); if (end < 0) break;
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      if (!line) continue;
      const message = JSON.parse(line); const entry = pending.get(message.id);
      if (!entry) continue; pending.delete(message.id); clearTimeout(entry.timer);
      message.error ? entry.reject(new Error(message.error.message)) : entry.resolve(message.result);
    }
  });
  return (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('CDP pipe deadline: ' + method)); }, 10_000);
    pending.set(id, {resolve,reject,timer});
    child.stdio[3].write(JSON.stringify({id,method,params}) + '\0');
  });
}
async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill(); } catch {} }
  await Promise.race([new Promise((r) => child.once('exit', r)), delay(3_000)]);
  if (child.exitCode === null && child.signalCode === null) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
  }
}
try {
  displayServer = spawn(process.env.RAW_TEST_XVFB || 'Xvfb', ['-displayfd', '3', '-screen', '0', '1280x900x24', '-nolisten', 'tcp'],
    { detached: true, stdio: ['ignore', 'ignore', 'pipe', 'pipe'] });
  let displayText = ''; displayServer.stdio[3].on('data', (b) => { displayText += b; });
  displayServer.on('error', () => {});
  const display = await waitFor(() => /^\d+\s*$/.test(displayText) && ':' + displayText.trim(), 'isolated X display');
  const fixtureHtml = '<!doctype html><title>Raw isolated acceptance</title><label>Name<input id="name"></label>' +
    '<button id="apply">Apply</button><p id="result">Local fixture only</p>' +
    '<script>window.fixtureEvents=[];for(const type of ["pointerdown","mousedown","pointerup","mouseup","click"])' +
    'document.addEventListener(type,event=>fixtureEvents.push({type,target:event.target.id,trusted:event.isTrusted,x:event.clientX,y:event.clientY,at:performance.now(),visibility:document.visibilityState,focus:document.hasFocus()}),true);' +
    'document.querySelector("#apply").addEventListener("click",()=>{document.body.dataset.value=document.querySelector("#name").value;document.querySelector("#result").textContent=document.body.dataset.value;});</script>' ;
  fixture = http.createServer((_req, res) => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(fixtureHtml); });
  await new Promise((r) => fixture.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + fixture.address().port;
  for (let i = 0; i < 2; i++) {
    const home = path.join(root, 'home-' + i); fs.mkdirSync(home);
    const nativeDir = path.join(home, '.config/google-chrome/NativeMessagingHosts'); fs.mkdirSync(nativeDir, { recursive: true });
    const launcher = path.join(home, 'raw-test-native');
    fs.writeFileSync(launcher, '#!/bin/sh\nexport RAW_HOME=' + quote(rawHome) + '\nexport RAW_BRIDGE_BROWSER=chrome\nexec ' + quote(path.resolve(host)) + ' "$@"\n', { mode: 0o700 });
    const nativeManifest = JSON.stringify({
      name: 'com.raw.edge_bridge', description: 'Isolated Raw acceptance host', path: launcher, type: 'stdio',
      allowed_origins: ['chrome-extension://' + extensionId + '/'],
    });
    for (const dir of [nativeDir, path.join(home, 'profile/NativeMessagingHosts')]) {
      fs.mkdirSync(dir, {recursive:true});
      fs.writeFileSync(path.join(dir, 'com.raw.edge_bridge.json'), nativeManifest);
    }
    const child = spawn(process.env.RAW_TEST_CHROME || 'google-chrome', [
      '--ozone-platform=x11', '--no-sandbox', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-sync',
      '--disable-background-networking', '--disable-component-update', '--password-store=basic',
      '--enable-unsafe-extension-debugging', '--user-data-dir=' + path.join(home, 'profile'), '--remote-debugging-pipe', 'about:blank',
    ], { detached: true, stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], env: {
      ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), DISPLAY: display, WAYLAND_DISPLAY: '', RAW_HOME: rawHome,
    } });
    let errors = ''; child.stderr.on('data', (b) => { errors = (errors + b).slice(-3_000); });
    child.on('error', () => {}); browsers.push(child);
    const pipe = cdpPipe(child);
    const loaded = await pipe('Extensions.loadUnpacked', { path: extension });
    assert.equal(loaded.id, extensionId, 'loaded extension identity must match native registration');
    const session = await waitFor(async () => {
      if (child.exitCode !== null) throw new Error('Test Chrome exited: ' + errors);
      let sessions;
      try { sessions = JSON.parse(fs.readFileSync(path.join(rawHome, 'chrome-sessions.json'), 'utf8')).sessions; } catch { return null; }
      const ready = [];
      for (const item of sessions) {
        if (!item.profileId) continue;
        try {
          const response = await fetch('http://127.0.0.1:' + item.port + '/raw/health', {
            headers: { 'X-Raw-Bridge-Token': token }, signal: AbortSignal.timeout(500),
          });
          const health = await response.json(); if (health.ready) ready.push({ ...item, health });
        } catch {}
      }
      return ready.length === i + 1 ? ready : null;
    }, 'real extension/native hello for profile ' + i, 45_000);
    assert.equal(session.length, i + 1);
  }
  const sessions = JSON.parse(fs.readFileSync(path.join(rawHome, 'chrome-sessions.json'), 'utf8')).sessions;
  assert.equal(sessions.length, 2); assert.notEqual(sessions[0].profileId, sessions[1].profileId);
  const tabState = async (session) => {
    const response = await fetch('http://127.0.0.1:' + session.port + '/json/list', {
      headers: { 'X-Raw-Bridge-Token': token }, signal: AbortSignal.timeout(2_000),
    });
    assert.equal(response.ok, true);
    return await response.json();
  };
  const owned = [];
  for (let i = 0; i < 4; i++) {
    const profile = sessions[Math.floor(i / 2)];
    const client = mcpClient(path.join(repo, 'mcp/raw-browser-mcp.mjs'), {
      ...process.env, RAW_HOME: rawHome, RAW_BRIDGE_BROWSER: 'chrome', RAW_BROWSER_ACCOUNT: profile.profileId,
      RAW_BROWSER_PORT: '', RAW_CLI: '', RAW_MCP_SUBPROCESS: '0', RAW_PERMISSIONS_FILE: path.join(rawHome, 'permissions.json'),
    }, { timeoutMs: 20_000 });
    clients.push(client); await client.call('initialize');
    const claim = await client.tool('raw_claim', { label: 'fixture-agent', group: 'acceptance', url });
    assert.equal(claim.isError, false, claim.text); owned.push(claim.data.tabId);
  }
  const before = await Promise.all(sessions.map(tabState));
  for (const tabs of before) for (const tab of tabs.filter((item) => item.url.startsWith(url))) {
    assert.equal(tab.active, false, 'fixture tabs must start in the background');
  }
  const receipts = await Promise.allSettled(clients.map(async (client, i) => {
    const run = await client.tool('raw_run', { code: 'await page.waitFor("#name"); await page.fill("#name", "agent-' + i + '"); return await page.click("#apply");' });
    assert.equal(run.isError, false, run.text);
    try {
      await waitFor(async () => {
        const receipt = await client.tool('raw_eval', { expression: 'document.body.dataset.value' });
        assert.equal(receipt.isError, false, receipt.text);
        return receipt.text === 'agent-' + i;
      }, 'fixture click receipt for agent ' + i, 3_000);
      const receipt = await client.tool('raw_eval', { expression: '({events:window.fixtureEvents,visibility:document.visibilityState})' });
      assert.equal(receipt.isError, false, receipt.text);
      assert.deepEqual(receipt.data.events.map((event) => event.type), ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']);
      assert.equal(receipt.data.events.every((event) => event.trusted === true && event.target === 'apply'), true, 'click must dispatch trusted events at the button');
      assert.equal(receipt.data.visibility, 'hidden', 'temporary focus emulation must be restored');
    } catch (error) {
      const details = await client.tool('raw_eval', {expression: '(()=>{const button=document.querySelector("#apply"),r=button.getBoundingClientRect(),hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);return {name:document.querySelector("#name").value,receipt:document.body.dataset.value,button:r.toJSON(),hit:hit?.outerHTML,visibility:document.visibilityState,focus:document.hasFocus(),active:document.activeElement?.outerHTML,viewport:{width:innerWidth,height:innerHeight,dpr:devicePixelRatio},events:window.fixtureEvents};})()'});
      throw new Error(error.message + '; dispatch=' + run.text + '; diagnostics=' + details.text);
    }
  }));
  const failures = receipts.filter((result) => result.status === 'rejected');
  if (failures.length) throw new AggregateError(failures.map((result) => result.reason), 'Fixture receipts missing');
  const after = await Promise.all(sessions.map(tabState));
  for (let i = 0; i < sessions.length; i++) {
    assert.deepEqual(after[i].filter((tab) => tab.active).map((tab) => tab.id), before[i].filter((tab) => tab.active).map((tab) => tab.id), 'background clicks must not activate another tab');
  }
  for (const [owner, other] of [[0,1],[2,3]]) {
    const blocked = await clients[other].tool('raw_fill', { tabId: owned[owner], selector: '#name', text: 'must-not-change' });
    assert.equal(blocked.isError, true); assert.match(blocked.text, /read-only/);
    const intact = await clients[owner].tool('raw_eval', { expression: 'document.body.dataset.value' });
    assert.equal(intact.text, 'agent-' + owner);
  }
  await clients[0].close();
  const survivor = await clients[1].tool('raw_eval', { expression: 'document.body.dataset.value' });
  assert.equal(survivor.text, 'agent-1', 'disconnecting one agent must not detach another');
  for (let i = 1; i < clients.length; i++) assert.equal((await clients[i].tool('raw_close', { tabId: owned[i] })).isError, false);
  console.log(JSON.stringify({ ok: true, chain: 'MCP -> HTTP/WS -> native host -> MV3 -> local fixture', profiles: 2, agents: 4,
    checks: ['hello readiness', 'same-label isolation', 'parallel trusted click/receipt', 'background tab unchanged', 'focus emulation restored', 'foreign-write rejection', 'disconnect survivor', 'confirmed closure'] }));
} finally {
  await Promise.allSettled(clients.map((client) => client.close()));
  await Promise.allSettled(browsers.map(stop)); await stop(displayServer);
  if (fixture) { fixture.closeAllConnections(); await new Promise((r) => fixture.close(r)); }
  fs.rmSync(root, { recursive: true, force: true });
}
