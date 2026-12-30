import "./_setup.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const source = fs.readFileSync(path.resolve(import.meta.dirname, '../edge-bridge/extension/popup.js'), 'utf8');
const turn = () => new Promise((resolve) => setImmediate(resolve));
function popup(sendMessage) {
  const calls = [], timers = new Map(), lifecycle = new Map(), elements = new Map();
  let nextTimer = 0;
  for (const name of ['status', 'detail', 'identity', 'notice', 'toggle', 'retry']) elements.set(name, {
    textContent: '', dataset: {}, disabled: false, listeners: new Map(),
    addEventListener(event, handler) { this.listeners.set(event, handler); },
  });
  const body = { attrs: {}, setAttribute(name, value) { this.attrs[name] = value; } };
  vm.runInNewContext(source, {
    chrome: { runtime: { sendMessage(message) { calls.push(message.type); return sendMessage(message); } } },
    document: { getElementById: (name) => elements.get(name), body },
    window: { addEventListener(name, handler) { lifecycle.set(name, handler); } },
    setTimeout(handler, ms) { const id = ++nextTimer; timers.set(id, { handler, ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
  });
  return { calls, timers, lifecycle, elements, body,
    click(name) { return elements.get(name).listeners.get('click')(); },
  };
}
const ready = { nativeConnected: true, helloSent: true, hostReady: true, paused: false,
  profileId: 'opaque-profile-id', profileAlias: 'Work', browser: 'Chrome', version: 'test', protocolVersion: '1', code: 'READY' };

test('Popup distinguishes native liveness from readiness and shows local profile identity', async () => {
  let status = { ...ready, hostReady: null, code: 'AWAITING_HOST', profileAlias: '' };
  const ui = popup(async () => status);
  await turn();
  assert.equal(ui.elements.get('status').textContent, 'Waiting for host confirmation');
  assert.match(ui.elements.get('identity').textContent, /Profile opaque-p/);
  assert.doesNotMatch(ui.elements.get('identity').textContent, /@/);
  assert.equal(ui.elements.get('toggle').disabled, false);
  assert.equal(ui.body.attrs['aria-busy'], 'false');
  status = ready; await ui.click('retry'); await turn();
  assert.equal(ui.elements.get('status').textContent, 'Ready');
  assert.match(ui.elements.get('detail').textContent, /checked separately for each tab/);
  assert.equal(ui.elements.get('identity').textContent, 'Chrome · Work');
  status = { ...ready, hostReady: false, code: 'CAPABILITY_UNSUPPORTED' };
  await ui.click('retry'); await turn();
  assert.equal(ui.elements.get('status').textContent, 'Update required');
  ui.lifecycle.get('pagehide')();
  assert.equal(ui.timers.size, 0);
});

test('Popup times out a stalled worker, permits retry and cancels polling when closed', async () => {
  let stalled = true;
  const ui = popup(() => stalled ? new Promise(() => {}) : Promise.resolve(ready));
  assert.equal(ui.elements.get('toggle').disabled, true);
  const timeout = [...ui.timers.values()].find((timer) => timer.ms === 3000);
  timeout.handler(); await turn();
  assert.equal(ui.elements.get('status').textContent, 'Connection check failed');
  assert.match(ui.elements.get('detail').textContent, /timed out/);
  assert.equal(ui.elements.get('retry').disabled, false);
  stalled = false; await ui.click('retry'); await turn();
  assert.equal(ui.elements.get('status').textContent, 'Ready');
  assert.equal([...ui.timers.values()].filter((timer) => timer.ms === 2000).length, 1);
  ui.lifecycle.get('pagehide')();
  assert.equal(ui.timers.size, 0);
  const calls = ui.calls.length;
  await ui.click('retry'); await turn();
  assert.equal(ui.calls.length, calls);
});

test('Popup control is serialized and failed pause persistence stays visible', async () => {
  let release;
  let status = ready;
  const ui = popup((message) => {
    if (message.type === 'raw-status') return Promise.resolve(status);
    return new Promise((resolve) => { release = resolve; });
  });
  await turn();
  const changing = ui.click('toggle');
  await ui.click('toggle');
  assert.equal(ui.calls.filter((type) => type === 'raw-disconnect').length, 1);
  assert.equal(ui.elements.get('retry').disabled, true);
  status = { ...ready, paused: true, nativeConnected: false, hostReady: null };
  release({ ok: false, code: 'STORAGE_UNAVAILABLE', paused: true });
  await changing; await turn();
  assert.equal(ui.elements.get('status').textContent, 'Paused');
  assert.equal(ui.elements.get('toggle').textContent, 'Reconnect');
  assert.match(ui.elements.get('notice').textContent, /pause preference could not be saved/);
  ui.lifecycle.get('unload')();
});

test('Popup has accessible status, error and keyboard controls', () => {
  const html = fs.readFileSync(path.resolve(import.meta.dirname, '../edge-bridge/extension/popup.html'), 'utf8');
  assert.match(html, /lang="en"/);
  assert.match(html, /role="status" aria-live="polite"/);
  assert.match(html, /role="alert"/);
  assert.match(html, /button:focus-visible/);
  assert.match(html, /id="retry" type="button"/);
});
