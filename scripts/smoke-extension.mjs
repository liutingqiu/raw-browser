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
import { inflateSync } from "node:zlib";
import { mcpClient } from "../test-support/mcp-client.mjs";
import { exerciseRestart } from '../test-support/draft-restart.mjs';
import { exerciseVersions } from '../test-support/draft-compatibility.mjs';
import { exerciseManagedDrafts } from '../test-support/draft-extension.mjs';
import { exerciseR2 } from '../test-support/draft-r2.mjs';
import { exerciseRealInstallTransaction } from "../test-support/extension-install-transaction.mjs";

if (process.platform !== 'linux') throw new Error('This isolated extension smoke currently requires Linux/Xvfb.');
const host = process.env.RAW_TEST_HOST;
if (!host || !fs.existsSync(host)) throw new Error('Set RAW_TEST_HOST to a self-contained native host executable.');
const repo = path.resolve(import.meta.dirname, '..');
const packageRoot = path.resolve(process.env.RAW_TEST_PACKAGE_ROOT || repo);
for (const file of ['mcp/raw-browser-mcp.mjs', 'scripts/raw-bridge.mjs', 'dist/page-helpers.js', 'edge-bridge/extension/manifest.json']) {
  assert.equal(fs.existsSync(path.join(packageRoot, file)), true, 'Missing acceptance package file: ' + file);
}
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'raw-extension-e2e-'));
const rawHome = path.join(root, 'raw'); fs.mkdirSync(rawHome, { mode: 0o700 });
const stableHost = path.join(rawHome, 'edge-bridge/current/raw-chrome-bridge');
fs.mkdirSync(path.dirname(stableHost), { recursive: true, mode: 0o700 });
fs.copyFileSync(host, stableHost); fs.chmodSync(stableHost, 0o700);
const traceFile = path.join(rawHome, 'private-trace.jsonl');
const compatibilityOnly = process.argv.includes('--compat-only');
const recoveryOnly = process.argv.includes('--recovery-only');
const measureOnly = process.argv.includes('--measure-only');
const r2Only = process.argv.includes('--r2-only');
const r3Only = process.argv.includes('--r3-only');
const r456Only = process.argv.includes('--r456-only');
assert.ok([compatibilityOnly,recoveryOnly,measureOnly,r2Only,r3Only,r456Only].filter(Boolean).length <= 1);
const selectedExtension = compatibilityOnly && process.env.RAW_TEST_PREVIOUS_EXTENSION || path.join(packageRoot,'edge-bridge/extension');
const extension = path.join(root, 'extension'); fs.cpSync(selectedExtension, extension, { recursive: true });
const manifest = JSON.parse(fs.readFileSync(path.join(extension, 'manifest.json'), 'utf8'));
const extensionId = crypto.createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex').slice(0, 32)
  .split('').map((c) => String.fromCharCode(97 + Number.parseInt(c, 16))).join('');
const token = crypto.randomBytes(32).toString('hex');
const free = http.createServer(); await new Promise((r) => free.listen(0, '127.0.0.1', r));
const port = free.address().port; await new Promise((r) => free.close(r));
fs.writeFileSync(path.join(rawHome, 'chrome-bridge.json'), JSON.stringify({ token, port }), { mode: 0o600 });
const browsers = []; const clients = []; const controls = []; const homes = []; const profileOrder = []; let displayServer; let fixture;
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
  return (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('CDP pipe deadline: ' + method)); }, 10_000);
    pending.set(id, {resolve,reject,timer});
    child.stdio[3].write(JSON.stringify({id,method,params,...(sessionId ? {sessionId} : {})}) + '\0');
  });
}

function verifyPng(bytes) {
  assert.deepEqual(bytes.subarray(0, 8), Buffer.from([137,80,78,71,13,10,26,10]), 'screenshot PNG signature');
  const chunks = []; let offset = 8;
  while (offset < bytes.length) {
    const length = bytes.readUInt32BE(offset);
    assert.ok(offset + 12 + length <= bytes.length, 'PNG chunk stays within file');
    chunks.push({ type: bytes.toString('ascii', offset + 4, offset + 8), data: bytes.subarray(offset + 8, offset + 8 + length) });
    offset += 12 + length;
  }
  assert.equal(chunks[0].type, 'IHDR');
  assert.equal(chunks.at(-1).type, 'IEND');
  const header = chunks[0].data, width = header.readUInt32BE(0), height = header.readUInt32BE(4);
  assert.ok(width > 0 && height > 0 && width <= 4096 && height <= 4096, 'PNG has bounded nonzero dimensions');
  assert.equal(header[8], 8, 'PNG uses 8-bit samples');
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[header[9]];
  assert.ok(channels, 'PNG has a supported grayscale or RGB color type');
  assert.equal(header[12], 0, 'PNG is noninterlaced');
  const stride = width * channels + 1;
  const raw = inflateSync(Buffer.concat(chunks.filter((chunk) => chunk.type === 'IDAT').map((chunk) => chunk.data)), { maxOutputLength: stride * height });
  assert.equal(raw.length, stride * height, 'PNG image data matches dimensions');
  for (let row = 0; row < height; row++) assert.ok(raw[row * stride] <= 4, 'PNG scanline uses a valid filter');
  return { width, height, bytes: bytes.length };
}

async function extensionPage(index) {
  const pipe = controls[index];
  const { targetId } = await pipe('Target.createTarget', { url: 'chrome-extension://' + extensionId + '/popup.html', background: true });
  const { sessionId } = await pipe('Target.attachToTarget', { targetId, flatten: true });
  await waitFor(async () => {
    const probe = await pipe('Runtime.evaluate', { expression: 'typeof chrome !== "undefined" && chrome.runtime?.id', returnByValue: true }, sessionId);
    return probe.result?.value === extensionId;
  }, 'extension popup context');
  return {
    async evaluate(expression) {
      const response = await pipe('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
      assert.equal(response.exceptionDetails, undefined, JSON.stringify(response.exceptionDetails));
      return response.result.value;
    },
    close: () => pipe('Target.closeTarget', { targetId }),
  };
}
async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill(); } catch {} }
  await Promise.race([new Promise((r) => child.once('exit', r)), delay(3_000)]);
  if (child.exitCode === null && child.signalCode === null) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
  }
}
async function runAcceptance() {
  // The same nominal version can describe several local builds. Identify
  // the actual input bytes for each isolated run without logging any paths.
  const digest = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  console.log('Draft build',JSON.stringify({
    distribution:process.env.RAW_TEST_PACKAGE_ROOT ? 'unpacked' : 'checkout',
    runtime:digest(path.join(packageRoot,'dist/managed-draft.js')),
    extension:digest(path.join(extension,'bridge-core.js')),
    host:digest(stableHost),
  }));
  const launchedAt = performance.now();
  displayServer = spawn(process.env.RAW_TEST_XVFB || 'Xvfb', ['-displayfd', '3', '-screen', '0', '1280x900x24', '-nolisten', 'tcp'],
    { detached: true, stdio: ['ignore', 'ignore', 'pipe', 'pipe'] });
  let displayText = ''; displayServer.stdio[3].on('data', (b) => { displayText += b; });
  displayServer.on('error', () => {});
  const display = await waitFor(() => /^\d+\s*$/.test(displayText) && ':' + displayText.trim(), 'isolated X display');
  const fixtureHtml = '<!doctype html><title>Raw isolated acceptance</title><label>Name<input id="name"></label>' +
    '<button id="apply">Apply</button><p id="result">Local fixture only</p><a id="download" href="/download" download>Download local receipt</a>' +
    '<input id="upload" type="file"><button class="duplicate">Repeated</button><button class="duplicate">Repeated</button>' +
    '<table id="records"><tr><th>Name</th><th>State</th></tr><tr><td>Fixture</td><td>Ready</td></tr></table>' +
    '<div id="scroller" style="height:40px;overflow:auto"><div style="height:300px">Container contents</div></div>' +
    '<iframe src="/frame" title="Local widget"></iframe>' +
    '<script>window.fixtureEvents=[];for(const type of ["pointerdown","mousedown","pointerup","mouseup","click"])' +
    'document.addEventListener(type,event=>fixtureEvents.push({type,target:event.target.id,trusted:event.isTrusted,x:event.clientX,y:event.clientY,at:performance.now(),visibility:document.visibilityState,focus:document.hasFocus()}),true);' +
    'document.querySelector("#apply").addEventListener("click",()=>{document.body.dataset.value=document.querySelector("#name").value;document.querySelector("#result").textContent=document.body.dataset.value;});</script>' ;
  const downloadBytes = Buffer.from('Raw isolated fixture receipt\n');
  fixture = http.createServer((req, res) => {
    const requestUrl = new URL(req.url, 'http://fixture.invalid');
    if (requestUrl.pathname === '/download') {
      const filename = requestUrl.searchParams.has('task') ? 'raw-task-receipt.txt' : 'raw-acceptance.txt';
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename=' + filename, 'Content-Length': downloadBytes.length });
      res.end(downloadBytes); return;
    }
    if (requestUrl.pathname === '/frame') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end('<!doctype html><title>Widget</title><label>Widget<input id="widget"></label><p id="frame-receipt">Frame ready</p>'); return;
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(fixtureHtml);
  });
  await new Promise((r) => fixture.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + fixture.address().port;
  const profileCount = compatibilityOnly || recoveryOnly || measureOnly ? 1 : 2;
  for (let i = 0; i < profileCount; i++) {
    const home = path.join(root, 'home-' + i); fs.mkdirSync(home); homes.push(home);
    const downloadDir = path.join(home, 'Downloads'); fs.mkdirSync(downloadDir);
    const defaultProfile = path.join(home, 'profile/Default'); fs.mkdirSync(defaultProfile, { recursive: true });
    fs.writeFileSync(path.join(defaultProfile, 'Preferences'), JSON.stringify({ download: { default_directory: downloadDir, prompt_for_download: false } }));
    const nativeDir = path.join(home, '.config/google-chrome/NativeMessagingHosts'); fs.mkdirSync(nativeDir, { recursive: true });
    const launcher = path.join(home, 'raw-test-native');
    fs.writeFileSync(launcher, '#!/bin/sh\nexport RAW_HOME=' + quote(rawHome) + '\nexport RAW_BRIDGE_BROWSER=chrome\nexec ' + quote(stableHost) + ' "$@"\n', { mode: 0o700 });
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
      '--enable-unsafe-extension-debugging', '--user-data-dir=' + path.join(home, 'profile'), '--remote-debugging-pipe', url + '/human',
    ], { detached: true, stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], env: {
      ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), DISPLAY: display, WAYLAND_DISPLAY: '', RAW_HOME: rawHome,
    } });
    let errors = ''; child.stderr.on('data', (b) => { errors = (errors + b).slice(-3_000); });
    child.on('error', () => {}); browsers.push(child);
    const pipe = cdpPipe(child);
    controls.push(pipe);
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
    profileOrder.push(session.find((item) => !profileOrder.includes(item.profileId)).profileId);
  }
  let sessions = JSON.parse(fs.readFileSync(path.join(rawHome, 'chrome-sessions.json'), 'utf8')).sessions;
  sessions.sort((a,b) => profileOrder.indexOf(a.profileId) - profileOrder.indexOf(b.profileId));
  assert.equal(sessions.length, profileCount);
  assert.equal(new Set(sessions.map(item=>item.profileId)).size,profileCount);
  const tabState = async (session) => {
    const response = await fetch('http://127.0.0.1:' + session.port + '/json/list', {
      headers: { 'X-Raw-Bridge-Token': token }, signal: AbortSignal.timeout(2_000),
    });
    assert.equal(response.ok, true);
    return await response.json();
  };
  const owned = [];
  const createClient = async (profile, mode='bundled') => {
    const client = mcpClient(path.join(packageRoot, 'mcp/raw-browser-mcp.mjs'), {
      ...process.env, RAW_HOME: rawHome, RAW_BRIDGE_BROWSER: 'chrome', RAW_BROWSER_ACCOUNT: profile.profileId,
      RAW_BROWSER_PORT: '', RAW_BRIDGE_CONFIG:path.join(rawHome,'chrome-bridge.json'),
      RAW_CLI: mode==='external' ? path.join(repo,'test-support/draft-legacy-adapter.mjs') : path.join(packageRoot,'scripts/raw-bridge.mjs'),
      RAW_TEST_LEGACY_CLI: path.join(packageRoot,'scripts/raw-bridge.mjs'), RAW_MCP_SUBPROCESS: mode==='subprocess' ? '1' : '0',
      RAW_PERMISSIONS_FILE: path.join(rawHome, 'permissions.json'), RAW_MCP_TIMEOUT_MS: '5000', RAW_BRIDGE_CONNECT_TIMEOUT_MS: '1000',
      RAW_DOWNLOAD_DIR: path.join(homes[profileOrder.indexOf(profile.profileId)], 'Downloads'),
      RAW_TRACE_FILE: !measureOnly && clients.length === 0 ? traceFile : '', RAW_TRACE_DURATIONS: '1',
    }, { timeoutMs: 20_000 });
    clients.push(client); await client.call('initialize'); return client;
  };
  const checkVersions = () => exerciseVersions({profile:sessions[0],pipe:controls[0],waitFor,tabState,createClient,
    packageRoot,rawHome,weak:compatibilityOnly,token});
  const restart = () => exerciseRestart({profile:sessions[0],pipe:controls[0],extensionPage:()=>extensionPage(0),
    waitFor,tabState,createClient,extensionId,resolveSession:()=>JSON.parse(fs.readFileSync(path.join(rawHome,'chrome-sessions.json'),'utf8')).sessions
      .find(item=>item.profileId===profileOrder[0])});
  if (r456Only) {
    const { exerciseR456 } = await import('../test-support/r456-verify.mjs');
    const report = await exerciseR456({
      profile: sessions[0], waitFor, tabState: () => tabState(sessions[0]), createClient,
      packageRoot, downloadDir: path.join(homes[0], 'Downloads'),
    });
    console.log('R456_REPORT ' + JSON.stringify(report));
    return;
  }
  if (r3Only) {
    const { exerciseR3 } = await import('../test-support/r3-verify.mjs');
    const report = await exerciseR3({
      profile: sessions[0], extensionPage: () => extensionPage(0), waitFor,
      tabState: () => tabState(sessions[0]), createClient, packageRoot,
    });
    console.log('R3_REPORT ' + JSON.stringify(report));
    return;
  }
  if (r2Only) {
    const mode = process.argv.find(a => a.startsWith('--r2-part='))?.slice(10) ?? 'all';
    const report = await exerciseR2({
      profile: sessions[0], pipe: controls[0], extensionPage: () => extensionPage(0),
      waitFor, tabState: (p = sessions[0]) => tabState(p), createClient, packageRoot, rawHome,
      display, extensionId, part: mode,
      resolveSession: () => JSON.parse(fs.readFileSync(path.join(rawHome, 'chrome-sessions.json'), 'utf8')).sessions.find(item => item.profileId === profileOrder[0]),
    });
    console.log('R2_REPORT ' + JSON.stringify(report));
    return;
  }
  if (measureOnly) {
    const startupMs=performance.now()-launchedAt;
    const {measureDrafts}=await import('../test-support/draft-measure.mjs');
    const mode=process.argv.find(arg=>arg.startsWith('--load='))?.slice(7) ?? 'static';
    return measureDrafts({mode,startupMs,profile:sessions[0],pipe:controls[0],extensionPage:()=>extensionPage(0),
      tabState:()=>tabState(sessions[0]),waitFor,createClient,packageRoot});
  }
  if (recoveryOnly) {await restart();return;}
  if (compatibilityOnly) {
    const routes = await checkVersions();
    console.log(JSON.stringify({ok:true,compatibilityOnly:true,routes}));
    return;
  }
  for (let i = 0; i < 4; i++) {
    const profile = sessions[Math.floor(i / 2)];
    const client = await createClient(profile);
    const claim = await client.tool('raw_claim', { label: 'fixture-agent', group: 'acceptance', url });
    assert.equal(claim.isError, false, claim.text); owned.push(claim.data.tabId);
  }
  const before = await Promise.all(sessions.map(tabState));
  const humans = before.map((tabs) => tabs.find((item) => item.url === url + '/human'));
  assert.equal(humans.every(Boolean), true, 'each profile has a pre-existing local human fixture tab');
  for (const tabs of before) for (const tab of tabs.filter((item) => item.url === url + '/')) {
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

  // Shared runtime contracts travel through real MCP, native host and MV3.
  const runValue = async (client, code) => {
    const result = await client.tool('raw_run', { code, timeoutMs: 15000 });
    assert.equal(result.isError, false, result.text);
    assert.match(result.text, /^returned: /);
    return JSON.parse(result.text.slice('returned: '.length));
  };
  const uploadFile = path.join(root, 'fixture-upload.txt'); fs.writeFileSync(uploadFile, 'local upload fixture');
  const shared = await runValue(clients[1],
    'const old = await page.snapshotData(); await page.snapshotData();' +
    'let stale=false, ambiguous=false;' +
    'try { await page.click(old.elements[0].ref); } catch(e) { stale=e.message.includes("SNAPSHOT_STALE"); }' +
    'try { await page.click(".duplicate"); } catch(e) { ambiguous=e.message.includes("LOCATOR_AMBIGUOUS"); }' +
    'await page.setInputFiles("#upload", ' + JSON.stringify(uploadFile) + ');' +
    'const table=await page.readTable("#records",{maxRows:1});' +
    'const scroll=await page.scrollContainer("#scroller",{dy:60});' +
    'const frame=page.frame(' + JSON.stringify(url + '/frame') + ');' +
    'await frame.fill("#widget","frame-value"); const frameText=await frame.text("#frame-receipt");' +
    'await page.fill("#name","second-receipt"); const before=await page.text("#result");' +
    'const receipt=await page.perform({type:"click",selector:"#apply"},{expect:{type:"text",selector:"#result",text:"second-receipt",exact:true},timeoutMs:3000});' +
    'return {stale,ambiguous,table,scroll,frameText,before,receipt,files:await page.eval(' + JSON.stringify('document.querySelector("#upload").files.length') + ')};');
  assert.equal(shared.stale, true); assert.equal(shared.ambiguous, true); assert.equal(shared.files, 1);
  assert.equal(shared.table.rows.some((row) => row.includes('Fixture')), true);
  assert.equal(shared.scroll.after.top, 60); assert.equal(shared.frameText, 'Frame ready');
  assert.equal(shared.before, 'agent-1');
  assert.equal(shared.receipt.actionAccepted, true); assert.equal(shared.receipt.conditionMatched, true);
  assert.equal(shared.receipt.evidence.text, 'second-receipt');
  const scopedPause = await runValue(clients[1], 'return await page.pause("Local manual review");');
  assert.equal(scopedPause.paused, true); assert.equal(scopedPause.persistence, 'session');
  const refused = await clients[1].tool('raw_click', {selector:'#apply'});
  assert.equal(refused.isError, true); assert.match(refused.text, /CONTROL_PAUSED/);
  const unrelated = await clients[0].tool('raw_click', {selector:'#apply'});
  assert.equal(unrelated.isError, false, unrelated.text);
  const observed = await runValue(clients[1], 'return await page.controlState({resumeToken:' + JSON.stringify(scopedPause.resumeToken) + ',observe:true});');
  assert.equal(observed.completePageState, false); assert.ok(observed.observationId);
  const scopedResume = await runValue(clients[1], 'return await page.resume(' + JSON.stringify(scopedPause.resumeToken) + ',' + JSON.stringify(observed.observationId) + ');');
  assert.equal(scopedResume.resumed, true); assert.equal(scopedResume.paused, false); assert.equal(scopedResume.replayed, false);
  await clients[2].tool('raw_eval', {expression:'document.querySelector("#download").href=' + JSON.stringify(url + '/download?task=1')});
  const taskDownload = await runValue(clients[2], 'return await page.waitForDownload(() => page.click("#download"), {timeoutMs:10000,filename:"raw-task-receipt.txt"});');
  assert.equal(String(taskDownload.targetId), String(owned[2])); assert.ok(taskDownload.frameId);
  assert.equal(taskDownload.bytes, downloadBytes.length);
  assert.deepEqual(fs.readFileSync(taskDownload.path), downloadBytes);
  await clients[2].tool('raw_eval', {expression:'document.querySelector("#download").href=' + JSON.stringify(url + '/download')});

  // Form recipe: a trusted click is followed by its fixture receipt and an
  // actual decodable screenshot, never by a real account transaction.
  const screenshotFile = path.join(root, 'receipt.png');
  const shot = await clients[1].call('tools/call', { name: 'raw_screenshot', arguments: { out: screenshotFile } });
  assert.equal(shot.result?.isError, false, JSON.stringify(shot));
  const png = fs.readFileSync(screenshotFile);
  const screenshot = verifyPng(png);
  const inline = shot.result.content.find((item) => item.type === 'image');
  assert.equal(inline?.mimeType, 'image/png');
  assert.deepEqual(Buffer.from(inline.data, 'base64'), png, 'MCP inline screenshot matches its saved artifact');
  const downloaded = await clients[2].tool('raw_click', { selector: '#download' });
  assert.equal(downloaded.isError, false, downloaded.text);
  const downloadFile = path.join(homes[1], 'Downloads/raw-acceptance.txt');
  await waitFor(() => fs.existsSync(downloadFile), 'local fixture download completion', 15_000);
  assert.deepEqual(fs.readFileSync(downloadFile), downloadBytes);

  const draftChecks = await exerciseManagedDrafts({ clients:clients.slice(2,4), pipe:controls[1],
    extensionPage:() => extensionPage(1), waitFor, tabState:()=>tabState(sessions[1]), human:humans[1],
    display, packageRoot, profile:sessions[1], rawHome, originalIds:owned.slice(2,4) });

  // Research recipe: scratch visit closes itself, while a released result page
  // stays available until explicitly closed later. Pre-existing human tabs stay.
  const researchBefore = await tabState(sessions[1]);
  const research = await clients[3].tool('raw_visit', { url: url + '/research', expression: '({title:document.title,ref:location.href})' });
  assert.equal(research.isError, false, research.text);
  assert.equal(research.data.page.ref, url + '/research');
  const researchAfter = await tabState(sessions[1]);
  assert.deepEqual(researchAfter.map((tab) => tab.id).sort(), researchBefore.map((tab) => tab.id).sort(), 'research scratch tab is closed');
  const kept = await clients[3].tool('raw_release', { tabId: owned[3] });
  assert.equal(kept.isError, false, kept.text);
  const keptTabs = await clients[3].tool('raw_tabs');
  const keptPage = keptTabs.data.find((tab) => String(tab.id) === String(owned[3]));
  assert.equal(keptPage?.owned, false, 'released result remains open without its former claim');

  await clients[0].close();
  const traceText = fs.readFileSync(traceFile, 'utf8');
  const traceEvents = traceText.trim().split('\n').map((line) => JSON.parse(line));
  const tracedRun = traceEvents.filter((entry) => entry.tool === 'raw_run');
  assert.equal(new Set(tracedRun.map((entry) => entry.traceId)).size, 1, 'one real MCP call keeps its random trace identity across all layers');
  for (const layer of ['bridge', 'host', 'extension']) {
    assert.equal(tracedRun.some((entry) => entry.phase === 'layer' && entry.layer === layer && Number.isFinite(entry.durationMs)), true, 'real trace observed layer: ' + layer);
  }
  const traceKeys = new Set(['version', 'time', 'traceId', 'session', 'tool', 'phase', 'elapsedMs', 'browser', 'profile', 'epoch', 'code', 'sideEffectUnknown', 'layer', 'transport', 'durationMs']);
  assert.equal(traceEvents.every((entry) => Object.keys(entry).every((key) => traceKeys.has(key))), true, 'real trace contains only allowlisted metadata');
  for (const secret of [token, url, 'fixture-agent', 'agent-0', 'document.body', 'fixtureEvents', '#apply', sessions[0].profileId]) {
    assert.equal(traceText.includes(secret), false, 'real trace excludes fixture data and credentials');
  }
  if (process.platform !== 'win32') assert.equal(fs.statSync(traceFile).mode & 0o777, 0o600);
  const survivor = await clients[1].tool('raw_eval', { expression: 'document.body.dataset.value' });
  assert.equal(survivor.text, 'second-receipt', 'disconnecting one agent must not detach another');
  for (const i of [0,1]) {
    const closed = await clients[1].tool('raw_close', { tabId: owned[i], ...(i === 0 ? { force: true } : {}) });
    assert.equal(closed.isError, false, closed.text);
    assert.equal(String(closed.data.closed), String(owned[i]));
  }

  // Handoff recipe: exercise the same extension messages as the popup, refuse
  // new Raw actions while paused, and reconnect with a fresh snapshot.
  const popup = await extensionPage(1);
  try {
    const downloadState = await popup.evaluate('chrome.downloads.search({state:"complete"})');
    assert.equal(downloadState.some((item) => item.url === url + '/download' && item.filename === downloadFile), true, 'browser confirms local download completion');
    const paused = await popup.evaluate('chrome.runtime.sendMessage({type:"raw-disconnect"})');
    assert.equal(paused.ok, true);
    assert.equal(paused.paused, true);
    const pausedStatus = await popup.evaluate('chrome.runtime.sendMessage({type:"raw-status"})');
    assert.equal(pausedStatus.nativeConnected, false);
    const blocked = await clients[2].tool('raw_fill', { selector: '#name', text: 'must-not-run-while-paused' });
    assert.equal(blocked.isError, true, blocked.text);
    const human = await popup.evaluate('chrome.scripting.executeScript({target:{tabId:' + Number(owned[2]) + '},world:"MAIN",func:()=>{const name=document.querySelector("#name");const previous=name.value;name.value="human-reviewed";document.querySelector("#result").textContent="Human review checkpoint";return {previous,current:name.value};}})');
    assert.equal(human[0].result.previous, 'agent-2', 'paused action did not alter the fixture');
    assert.equal(human[0].result.current, 'human-reviewed');
    await Promise.all([clients[2].close(), clients[3].close()]);
    const resumed = await popup.evaluate('chrome.runtime.sendMessage({type:"raw-reconnect"})');
    assert.equal(resumed.ok, true);
    await waitFor(async () => (await popup.evaluate('chrome.runtime.sendMessage({type:"raw-status"})')).hostReady === true, 'resumed profile hello', 15_000);
    const previousEpoch = sessions[1].bridgeEpoch;
    sessions[1] = JSON.parse(fs.readFileSync(path.join(rawHome, 'chrome-sessions.json'), 'utf8')).sessions.find((item) => item.profileId === profileOrder[1]);
    assert.ok(sessions[1], 'resumed profile keeps its stable identity');
    assert.notEqual(sessions[1].bridgeEpoch, previousEpoch, 'reconnection uses a new host epoch');
    const replacement = await createClient(sessions[1]);
    const snapshot = await replacement.tool('raw_snapshot', { tabId: owned[2] });
    assert.equal(snapshot.isError, false, snapshot.text);
    assert.match(snapshot.text, /Human review checkpoint/, 'new snapshot observes the human takeover before any new action');
    for (const i of [2,3]) {
      const closed = await replacement.tool('raw_close', { tabId: owned[i], force: true });
      assert.equal(closed.isError, false, closed.text);
      assert.equal(String(closed.data.closed), String(owned[i]));
    }
  } finally { await popup.close(); }
  const finalTabs = await Promise.all(sessions.map(tabState));
  for (let i = 0; i < sessions.length; i++) {
    assert.equal(finalTabs[i].some((tab) => tab.id === humans[i].id && tab.url === url + '/human'), true, 'pre-existing human fixture tab remains open');
    assert.equal(finalTabs[i].some((tab) => owned.slice(i * 2, i * 2 + 2).map(String).includes(String(tab.id))), false, 'explicitly closed task tabs are absent');
  }
  await Promise.all(clients.map((client) => client.close()));
  const routes = await checkVersions();
  sessions[0] = await restart();
  const maintenanceProfile = sessions[0];
  const fetchHealth = async (session) => {
    const response = await fetch('http://127.0.0.1:' + session.port + '/raw/health', {
      headers: { 'X-Raw-Bridge-Token': token }, signal: AbortSignal.timeout(1000),
    });
    assert.equal(response.status, 200); return await response.json();
  };
  const maintenanceBaseline = await waitFor(async () => {
    const state = await fetchHealth(maintenanceProfile);
    return state.inflightOperations === 0 ? state : null;
  }, 'idle native host before real maintenance');
  assert.ok(maintenanceBaseline.capabilities.includes('host-maintenance-retire-v1'));
  assert.ok(maintenanceBaseline.capabilities.includes('maintenance-reconnect-hold-v1'));
  const stableHash = crypto.createHash('sha256').update(fs.readFileSync(stableHost)).digest('hex');
  assert.equal(maintenanceBaseline.hostArtifactSha256, stableHash);
  const maintenancePopup = await extensionPage(0);
  const holdMs = 5000, holdStarted = Date.now();
  const retirement = await fetch('http://127.0.0.1:' + maintenanceProfile.port + '/raw/maintenance/retire', {
    method: 'POST', headers: { 'X-Raw-Bridge-Token': token, 'X-Raw-Bridge-Epoch': maintenanceBaseline.bridgeEpoch, 'Content-Type': 'application/json' },
    body: JSON.stringify({ profileId: maintenanceProfile.profileId, holdMs }), signal: AbortSignal.timeout(2000),
  });
  assert.equal(retirement.status, 202, await retirement.clone().text());
  assert.equal((await retirement.json()).code, 'HOST_RETIRING');
  try {
    await waitFor(async () => !(await maintenancePopup.evaluate('chrome.runtime.sendMessage({type:"raw-status"})')).nativeConnected, 'retired native port disconnects');
    const held = await maintenancePopup.evaluate('chrome.runtime.sendMessage({type:"raw-status"})');
    assert.equal(held.code, 'HOST_MAINTENANCE'); assert.equal(held.maintenance, true);
    await maintenancePopup.evaluate('chrome.runtime.sendMessage({type:"raw-reconnect"})');
    while (Date.now() < holdStarted + 1500) {
      const state = await maintenancePopup.evaluate('chrome.runtime.sendMessage({type:"raw-status"})');
      assert.equal(state.nativeConnected, false, 'manual reconnect cannot load an executable during the maintenance hold');
      await delay(100);
    }
    await waitFor(async () => (await maintenancePopup.evaluate('chrome.runtime.sendMessage({type:"raw-status"})')).hostReady === true, 'bounded maintenance hold reconnects automatically', 12000);
  } finally { await maintenancePopup.close(); }
  sessions = JSON.parse(fs.readFileSync(path.join(rawHome, 'chrome-sessions.json'), 'utf8')).sessions;
  const reconnected = sessions.find((session) => session.profileId === maintenanceProfile.profileId);
  assert.ok(reconnected);
  const reconnectedHealth = await fetchHealth(reconnected);
  assert.notEqual(reconnectedHealth.bridgeEpoch, maintenanceBaseline.bridgeEpoch);
  assert.equal(reconnectedHealth.hostArtifactSha256, stableHash);
  assert.equal(reconnectedHealth.profileId, maintenanceBaseline.profileId);
  assert.equal((await tabState(reconnected)).some((tab) => tab.id === humans[0].id && tab.url === url + '/human'), true, 'retiring a native host preserves human tabs');
  await exerciseRealInstallTransaction({ root, rawHome, packageRoot, host, stableHost, token, profileOrder, homes, extensionId });
  console.log(JSON.stringify({ ok: true, chain: 'MCP -> HTTP/WS -> native host -> MV3 -> local fixture', profiles: 2, agents: 4,
    package: process.env.RAW_TEST_PACKAGE_ROOT ? 'unpacked' : 'checkout', screenshot, draftChecks, routes,
    recipes: ['research/scratch/release/close', 'form/trusted click/receipt/screenshot/download', 'shared locators/upload/table/container/frame/postcondition', 'scoped pause/observe/resume', 'attributed page download', 'parallel agents/pause/human takeover/resume snapshot'],
    checks: ['hello readiness', 'same-label isolation', 'parallel trusted click/receipt', 'background tab unchanged', 'focus emulation restored', 'private metadata trace', 'foreign-write rejection', 'disconnect survivor', 'worker restart and unresolved save', 'corrupt storage blocked', 'paused writes refused', 'human tabs preserved', 'confirmed closure', 'maintenance hold/ACK/reconnect', 'real installer upgrade/rollback'] }));
}
try {
  await runAcceptance();
} finally {
  await Promise.allSettled(clients.map((client) => client.close()));
  await Promise.allSettled(browsers.map(stop)); await stop(displayServer);
  if (fixture) { fixture.closeAllConnections(); await new Promise((r) => fixture.close(r)); }
  fs.rmSync(root, { recursive: true, force: true });
}
