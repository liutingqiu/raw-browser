import "./_setup.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const source = fs.readFileSync(path.resolve(import.meta.dirname, '../edge-bridge/extension/popup.js'), 'utf8');
const turn = () => new Promise((resolve) => setImmediate(resolve));
function popup(sendMessage) {
  const calls = [], messages = [], timers = new Map(), lifecycle = new Map(), elements = new Map();
  let nextTimer = 0;
  for (const name of ['status', 'detail', 'identity', 'notice', 'toggle', 'retry', 'alias-form', 'alias', 'alias-save', 'alias-error', 'alias-result']) elements.set(name, {
    textContent: '', value: '', dataset: {}, disabled: false, listeners: new Map(),
    addEventListener(event, handler) { this.listeners.set(event, handler); },
  });
  const body = { attrs: {}, setAttribute(name, value) { this.attrs[name] = value; } };
  vm.runInNewContext(source, {
    chrome: { runtime: { sendMessage(message) { calls.push(message.type); messages.push(message); return sendMessage(message); } } },
    document: { getElementById: (name) => elements.get(name), body },
    window: { addEventListener(name, handler) { lifecycle.set(name, handler); } },
    setTimeout(handler, ms) { const id = ++nextTimer; timers.set(id, { handler, ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
  });
  return { calls, messages, timers, lifecycle, elements, body,
    click(name) { return elements.get(name).listeners.get('click')(); },
    input(value) { elements.get('alias').value = value; elements.get('alias').listeners.get('input')(); },
    submit() { return elements.get('alias-form').listeners.get('submit')({ preventDefault() {} }); },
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
  assert.match(html, /<label for="alias">/);
  assert.match(html, /aria-describedby="alias-hint alias-error"/);
  assert.match(html, /id="alias-save" type="submit"/);
});

test('Popup preserves unsaved alias through polling and confirms serialized saves and clearing', async () => {
  let status = { ...ready };
  let release;
  const ui = popup((message) => {
    if (message.type === 'raw-status') return Promise.resolve(status);
    return new Promise((resolve) => { release = resolve; });
  });
  await turn();
  assert.equal(ui.elements.get('alias').value, 'Work');
  assert.equal(ui.elements.get('alias-save').disabled, true);
  ui.input('Personal 🦊');
  assert.equal(ui.elements.get('alias-save').disabled, false);
  await ui.click('retry'); await turn();
  assert.equal(ui.elements.get('alias').value, 'Personal 🦊', 'polling must preserve unsaved text');
  const saving = ui.submit();
  await ui.submit(); await ui.click('toggle');
  assert.equal(ui.messages.filter((message) => message.type === 'raw-set-alias').length, 1);
  assert.equal(ui.messages.find((message) => message.type === 'raw-set-alias').alias, 'Personal 🦊');
  assert.equal(ui.elements.get('alias-save').textContent, 'Saving…');
  assert.equal(ui.elements.get('alias').disabled, true);
  status.profileAlias = 'Personal 🦊';
  release({ ok: true, alias: 'Personal 🦊' });
  await saving; await turn();
  assert.equal(ui.elements.get('alias-result').textContent, 'Alias saved in this profile.');
  assert.equal(ui.elements.get('alias-save').disabled, true);
  assert.equal(ui.elements.get('identity').textContent, 'Chrome · Personal 🦊');
  ui.input('');
  const clearing = ui.submit();
  status.profileAlias = ''; release({ ok: true, alias: '' });
  await clearing; await turn();
  assert.equal(ui.elements.get('alias-result').textContent, 'Alias cleared.');
  assert.equal(ui.elements.get('alias').value, '');
  assert.match(ui.elements.get('identity').textContent, /Profile opaque-p/);
  ui.lifecycle.get('pagehide')();
});

test('Popup retains an unsaved alias after validation or storage errors and permits retry', async () => {
  let error = 'Use up to 32 characters without control characters.';
  const ui = popup(async (message) => message.type === 'raw-status' ? ready : { ok: false, message: error });
  await turn();
  ui.input('next alias');
  await ui.submit(); await turn();
  assert.equal(ui.elements.get('alias').value, 'next alias');
  assert.equal(ui.elements.get('alias-error').textContent, error);
  assert.equal(ui.elements.get('alias-save').disabled, false);
  assert.equal(ui.elements.get('alias-result').textContent, '');
  error = 'Alias saving could not be confirmed.';
  await ui.submit(); await turn();
  assert.equal(ui.elements.get('alias-error').textContent, error);
  assert.equal(ui.elements.get('alias').value, 'next alias');
  ui.lifecycle.get('unload')();
});
