#!/usr/bin/env node
/**
 * Run: node scripts/smoke-page-contracts.mjs
 * Optional: RAW_TEST_CHROME=/path/to/chrome
 * Real Chrome/CDP acceptance using only an invocation-owned temporary profile,
 * a local HTTP fixture and the page helpers. No host or extension is required.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { checkDraftPage } from '../test-support/draft-page-checks.mjs';

if (process.platform !== 'linux') throw new Error('This isolated acceptance currently requires Linux.');
const packageRoot = path.resolve(process.env.RAW_TEST_PACKAGE_ROOT || path.join(import.meta.dirname,'..'));
const helpers = fs.readFileSync(path.join(packageRoot,process.env.RAW_TEST_PACKAGE_ROOT?'dist':'src','page-helpers.js'), 'utf8');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'raw-page-contracts-'));
let chrome; let server; let rejectTransport;
const checks = [];

async function waitFor(probe, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (await probe()) return; await delay(30); }
  throw new Error('Timed out: ' + label);
}

function pipeTransport(child) {
  let sequence = 0, buffer = '', closed = false;
  const pending = new Map();
  const fail = (error) => {
    closed = true;
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(error); }
    pending.clear();
  };
  rejectTransport = fail;
  child.on('error', fail);
  child.on('exit', () => fail(new Error('Fixture Chrome exited')));
  child.stdio[4].on('error', fail);
  child.stdio[4].on('data', (chunk) => {
    buffer += chunk;
    for (;;) {
      const end = buffer.indexOf('\0'); if (end < 0) break;
      const frame = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      if (!frame) continue;
      let message;
      try { message = JSON.parse(frame); } catch { fail(new Error('Invalid fixture CDP frame')); return; }
      const entry = pending.get(message.id); if (!entry) continue;
      pending.delete(message.id); clearTimeout(entry.timer);
      if (message.error) entry.reject(new Error(message.error.message)); else entry.resolve(message.result);
    }
  });
  child.stdio[3].on('error', fail);
  return (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    if (closed) { reject(new Error('Fixture CDP transport closed')); return; }
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('Fixture CDP deadline: ' + method)); }, 10_000);
    pending.set(id, { resolve, reject, timer });
    child.stdio[3].write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0', (error) => { if (error) fail(error); });
  });
}

async function stopOwnedChrome() {
  if (!chrome || chrome.exitCode !== null || chrome.signalCode !== null) return;
  const done = new Promise((resolve) => chrome.once('exit', resolve));
  try { process.kill(-chrome.pid, 'SIGTERM'); } catch { try { chrome.kill('SIGTERM'); } catch {} }
  await Promise.race([done, delay(2500)]);
  if (chrome.exitCode === null && chrome.signalCode === null) {
    try { process.kill(-chrome.pid, 'SIGKILL'); } catch { try { chrome.kill('SIGKILL'); } catch {} }
    await Promise.race([done, delay(2500)]);
  }
  assert.ok(chrome.exitCode !== null || chrome.signalCode !== null, 'fixture Chrome shutdown confirmed');
}

const mainHtml = [
  '<!doctype html><meta charset="utf-8"><title>Raw page contracts</title>',
  '<style>body{margin:12px;font:14px sans-serif}section{display:inline-block;margin-right:12px}button{min-width:80px;height:30px}',
  '#overlay{display:none;position:fixed;inset:0;background:#eee;z-index:9999}#scroller{height:70px;width:200px;overflow:auto}',
  'table{border-collapse:collapse}td,th{padding:2px 8px}iframe{display:block;width:450px;height:90px;margin:8px 0}</style>',
  '<section id="dialog"><button id="inside">Save</button></section><button id="outside">Save</button>',
  '<button id="target">Target</button><input id="locked" disabled><input id="readonly" readonly>',
  '<div id="overlay">Overlay</div><iframe id="frame" src="/frame"></iframe>',
  '<table id="table"><tr><th>Name</th><th>Value</th></tr>',
  ...Array.from({ length: 5 }, (_, i) => '<tr><td>Row ' + i + '</td><td>' + i + '</td></tr>'),
  '</table><div id="scroller"><div style="height:600px">Long local list</div></div>',
  '<script>window.clicks=[];document.addEventListener("click",e=>clicks.push({id:e.target.id,trusted:e.isTrusted}));</script>',
].join('');

try {
  server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(req.url === '/frame'
      ? '<!doctype html><style>body{margin:8px}</style><button id="frame-btn" onclick="document.body.dataset.hit=String(event.isTrusted)">Frame save</button>'
      : mainHtml);
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const url = 'http://127.0.0.1:' + server.address().port;
  chrome = spawn(process.env.RAW_TEST_CHROME || 'google-chrome', [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-sync',
    '--disable-background-networking', '--disable-component-update', '--remote-debugging-pipe',
    '--user-data-dir=' + path.join(root, 'profile'), ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []), 'about:blank',
  ], { detached: true, stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
  chrome.stderr.resume();
  const send = pipeTransport(chrome);
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true }, sessionId);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result?.value;
  };
  const check = async (name, action) => { const started = Date.now(); await action(); checks.push({ name, passed: true, elapsedMs: Date.now() - started }); };
  const click = async (locator) => {
    const state = await evaluate('window.__mai.actionability(' + JSON.stringify(locator) + ')');
    assert.equal(state.ok, true, JSON.stringify(state));
    for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', {
      type, x: state.box.x, y: state.box.y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1,
    }, sessionId);
  };
  await send('Page.enable', {}, sessionId);
  await send('Page.navigate', { url }, sessionId);
  await waitFor(() => evaluate('document.readyState === "complete" && !!document.querySelector("#frame")?.contentDocument?.querySelector("#frame-btn")'), 'main and same-origin frame');
  await evaluate(helpers);
  assert.equal(await evaluate('window.__mai.contractVersion'), 2);

  await check('strict matching rejects duplicate buttons before input', async () => {
    await assert.rejects(evaluate('window.__mai.resolve("role=button[name=Save]", {strict:true})'), /LOCATOR_AMBIGUOUS/);
    assert.equal(await evaluate('window.clicks.length'), 0);
    await click({ selector: 'role=button[name=Save]', root: '#dialog', exact: true });
    assert.deepEqual(await evaluate('window.clicks'), [{ id: 'inside', trusted: true }]);
  });

  await check('occlusion and disabled/read-only state are observed without input', async () => {
    await evaluate('document.querySelector("#overlay").style.display="block"');
    const before = await evaluate('({scrollY, clicks:clicks.length})');
    assert.equal((await evaluate('window.__mai.actionability("#target")')).code, 'ELEMENT_OCCLUDED');
    assert.deepEqual(await evaluate('({scrollY, clicks:clicks.length})'), before);
    await evaluate('document.querySelector("#overlay").style.display="none"');
    assert.equal((await evaluate('window.__mai.actionability("#locked")')).code, 'ELEMENT_DISABLED');
    assert.equal((await evaluate('window.__mai.actionability("#readonly",{editable:true})')).code, 'ELEMENT_READ_ONLY');
  });

  await check('snapshot versions reject stale refs and numbers never retarget replacements', async () => {
    const initial = await evaluate('window.__mai.snapshotData()');
    const original = initial.elements.find((entry) => entry.label === 'Target');
    assert.ok(original);
    assert.equal(await evaluate('window.__mai.find(' + JSON.stringify({ ref: original.index, snapshotId: initial.snapshotId }) + ').id'), 'target');
    await evaluate('document.body.prepend(document.querySelector("#target"));window.__mai.snapshotData()');
    assert.equal(await evaluate('window.__mai.find(' + original.index + ').id'), 'target');
    await assert.rejects(evaluate('window.__mai.find(' + JSON.stringify(original.ref) + ')'), /SNAPSHOT_STALE/);
    await evaluate('document.querySelector("#target").outerHTML="<button id=target>Replacement</button>"');
    const later = await evaluate('window.__mai.snapshotData()');
    assert.equal(await evaluate('window.__mai.find(' + original.index + ')'), null);
    assert.notEqual(later.elements.find((entry) => entry.label === 'Replacement').index, original.index);
    await click(later.elements.find((entry) => entry.label === 'Replacement').ref);
    assert.equal((await evaluate('window.clicks')).at(-1).id, 'target');
  });

  await check('same-origin frame resolves and receives trusted input at mapped coordinates', async () => {
    assert.equal(await evaluate('window.__mai.resolve("#frame-btn",{strict:true}).ownerDocument === document.querySelector("#frame").contentDocument'), true);
    await evaluate('window.__mai.rect(window.__mai.find("#frame-btn"))');
    await click('#frame-btn');
    assert.equal(await evaluate('document.querySelector("#frame").contentDocument.body.dataset.hit'), 'true');
  });

  await check('table reads report row/column bounds and explicit truncation', async () => {
    const full = await evaluate('window.__mai.readTable("#table")');
    assert.deepEqual(full.headers, ['Name', 'Value']);
    assert.equal(full.rows.length, 5); assert.equal(full.truncated, false); assert.equal(full.renderedOnly, true);
    const short = await evaluate('window.__mai.readTable("#table",{maxRows:2,maxColumns:1})');
    assert.deepEqual(short.rows, [['Row 0'], ['Row 1']]); assert.equal(short.truncated, true);
  });

  await check('container scrolling reports movement without scrolling the whole page', async () => {
    const before = await evaluate('scrollY');
    const bottom = await evaluate('window.__mai.scrollContainer("#scroller",{dy:10000})');
    assert.equal(bottom.before.top, 0); assert.equal(bottom.after.atBottom, true); assert.ok(bottom.after.top > 0);
    assert.equal(await evaluate('scrollY'), before);
    assert.equal((await evaluate('window.__mai.scrollContainer("#scroller",{dy:-10000})')).after.top, 0);
  });

  await check('new document rejects a structured ref from an earlier document', async () => {
    const old = (await evaluate('window.__mai.snapshotData()')).elements[0].ref;
    await send('Page.navigate', { url: url + '/again' }, sessionId);
    await waitFor(() => evaluate('location.pathname === "/again" && document.readyState === "complete"'), 'new document');
    await evaluate(helpers); await evaluate('window.__mai.snapshotData()');
    await assert.rejects(evaluate('window.__mai.find(' + JSON.stringify(old) + ')'), /SNAPSHOT_STALE/);
  });
  await checkDraftPage({check, send, sessionId, evaluate, waitFor,packageRoot});
  await send('Target.closeTarget', { targetId });
  console.log(JSON.stringify({ platform: process.platform, package: process.env.RAW_TEST_PACKAGE_ROOT?'unpacked':'checkout', transport: 'real-chrome-cdp-pipe', passed: checks.length, checks }, null, 2));
} catch (error) {
  console.error(error?.stack || error);
  process.exitCode = 1;
} finally {
  rejectTransport?.(new Error('Fixture acceptance complete'));
  await stopOwnedChrome();
  if (server) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
  assert.ok(root.startsWith(path.join(os.tmpdir(), 'raw-page-contracts-')));
  fs.rmSync(root, { recursive: true, force: true });
}
