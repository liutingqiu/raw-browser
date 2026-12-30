import "./_setup.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const source = fs.readFileSync(path.resolve(import.meta.dirname, '../edge-bridge/extension/popup.js'), 'utf8');
const turn = () => new Promise((resolve) => setImmediate(resolve));
function popup(sendMessage, { language = "en-US", navigatorLanguage = "en-US", languageError = false } = {}) {
  const calls = [], messages = [], timers = new Map(), lifecycle = new Map(), elements = new Map();
  let nextTimer = 0;
  for (const name of ['title', 'status', 'detail', 'identity', 'notice', 'toggle', 'retry', 'alias-form', 'alias', 'alias-label', 'alias-hint', 'alias-save', 'alias-error', 'alias-result',
    'scope-note', 'takeover-note', 'controls-heading', 'controls-summary', 'controls-list', 'controls-hint']) elements.set(name, {
    textContent: '', value: '', dataset: {}, disabled: false, listeners: new Map(),
    addEventListener(event, handler) { this.listeners.set(event, handler); },
  });
  const body = { attrs: {}, setAttribute(name, value) { this.attrs[name] = value; } };
  const document = { getElementById: (name) => elements.get(name), body, documentElement: {}, title: '' };
  vm.runInNewContext(source, {
    chrome: { i18n: { getUILanguage() { if (languageError) throw new Error('unavailable'); return language; } },
      runtime: { sendMessage(message) { calls.push(message.type); messages.push(message); return sendMessage(message); } } },
    document, navigator: { language: navigatorLanguage },
    window: { addEventListener(name, handler) { lifecycle.set(name, handler); } },
    setTimeout(handler, ms) { const id = ++nextTimer; timers.set(id, { handler, ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
  });
  return { calls, messages, timers, lifecycle, elements, body, document,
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
  assert.equal(ui.elements.get('toggle').textContent, 'Resume connection');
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
  assert.match(html, /<label id="alias-label" for="alias">/);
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
  let code = 'INVALID_ALIAS';
  const ui = popup(async (message) => message.type === 'raw-status' ? ready : { ok: false, code, message: 'internal detail must not reach UI' });
  await turn();
  ui.input('next alias');
  await ui.submit(); await turn();
  assert.equal(ui.elements.get('alias').value, 'next alias');
  assert.match(ui.elements.get('alias-error').textContent, /Use up to 32 characters/);
  assert.equal(ui.elements.get('alias-save').disabled, false);
  assert.equal(ui.elements.get('alias-result').textContent, '');
  code = 'STORAGE_UNAVAILABLE';
  await ui.submit(); await turn();
  assert.match(ui.elements.get('alias-error').textContent, /Alias saving could not be confirmed/);
  assert.equal(ui.elements.get('alias').value, 'next alias');
  ui.lifecycle.get('unload')();
});

test('Popup selects Chinese from browser UI language and localizes status, controls and alias failures', async () => {
  let status = { ...ready, controls: { available: true, clientCount: 2, tabCount: 3, clients: [{sessionId:'c1',tabCount:2},{sessionId:'c2',tabCount:1}] } };
  const ui = popup(async (message) => message.type === 'raw-status' ? status : {ok:false,code:'INVALID_ALIAS',message:'English internal detail'}, {language:'zh-TW',navigatorLanguage:'en-US'});
  await turn();
  assert.equal(ui.document.documentElement.lang, 'zh-CN');
  assert.equal(ui.document.title, 'Raw 浏览器桥接');
  assert.equal(ui.elements.get('status').textContent, '已就绪');
  assert.equal(ui.elements.get('toggle').textContent, '暂停并接管');
  assert.equal(ui.elements.get('retry').textContent, '重新检查');
  assert.equal(ui.elements.get('alias-label').textContent, '配置档别名');
  assert.equal(ui.elements.get('alias-save').textContent, '保存');
  assert.equal(ui.elements.get('controls-summary').textContent, '2 个控制连接 · 3 个受控标签页');
  assert.equal(ui.elements.get('controls-list').textContent, '会话 c1 · 2 个标签页\n会话 c2 · 1 个标签页');
  assert.match(ui.elements.get('takeover-note').textContent, /标签页会保留/);
  assert.match(ui.elements.get('takeover-note').textContent, /可能已经生效/);
  assert.match(ui.elements.get('scope-note').textContent, /不会自动重启/);
  assert.match(ui.elements.get('controls-hint').textContent, /一个 agent 可能使用多个连接/);
  ui.input('next alias'); await ui.submit(); await turn();
  assert.match(ui.elements.get('alias-error').textContent, /最多 32 个字符/);
  assert.doesNotMatch(ui.elements.get('alias-error').textContent, /English/);
  for (const [patch, expected] of [
    [{hostReady:false,code:'CAPABILITY_UNSUPPORTED'},'需要更新'],
    [{hostReady:null,code:'PROFILE_MISMATCH'},'配置档需要检查'],
    [{hostReady:null,code:'AWAITING_HOST'},'等待本机服务确认'],
    [{nativeConnected:false,code:'CONNECTING'},'正在连接本机服务'],
    [{nativeConnected:false,code:'STORAGE_UNAVAILABLE'},'扩展存储不可用'],
    [{nativeConnected:false,paused:true},'已暂停'],
  ]) {
    status = {...ready,...patch}; await ui.click('retry'); await turn();
    assert.equal(ui.elements.get('status').textContent, expected);
  }
  assert.equal(ui.elements.get('toggle').textContent, '恢复连接');
  ui.lifecycle.get('pagehide')();
});

test('Popup falls back to English when UI language is unsupported or unavailable, independent of page language', async () => {
  for (const options of [{language:'fr-FR',navigatorLanguage:'zh-CN'},{language:'',navigatorLanguage:'zh-CN'},{languageError:true,navigatorLanguage:'zh-CN'}]) {
    const ui = popup(async () => ready, options); await turn();
    assert.equal(ui.document.documentElement.lang, 'en');
    assert.equal(ui.elements.get('status').textContent, 'Ready');
    assert.equal(ui.elements.get('toggle').textContent, 'Pause and take over');
    ui.lifecycle.get('pagehide')();
  }
});

test('Popup shows attached connection counts without guessing agent identity or displaying page metadata', async () => {
  let status = {...ready, controls:{available:true,clientCount:2,tabCount:1,clients:[
    {sessionId:'c1',tabCount:1,url:'https://secret.example/path?token=secret',cookies:'private'},
    {sessionId:'c2',tabCount:1,label:'invented agent'},
  ]}};
  const ui = popup(async () => status); await turn();
  assert.equal(ui.elements.get('controls-summary').textContent, '2 control connections · 1 attached tab');
  assert.equal(ui.elements.get('controls-list').textContent, 'Session c1 · 1 tab\nSession c2 · 1 tab');
  assert.match(ui.elements.get('controls-hint').textContent, /One agent may use several connections/);
  const visible = [...ui.elements.values()].map((el)=>el.textContent).join('\n');
  assert.doesNotMatch(visible, /secret|private|invented agent/);
  status = {...ready,controls:{available:true,clientCount:0,tabCount:0,clients:[]}};
  await ui.click('retry'); await turn();
  assert.equal(ui.elements.get('controls-summary').textContent, 'No attached control connections');
  assert.equal(ui.elements.get('controls-list').textContent, '');
  status = {...ready,controls:{available:false}};
  await ui.click('retry'); await turn();
  assert.equal(ui.elements.get('controls-summary').textContent, 'Control state unavailable');
  status = {...ready,controls:{available:true,clientCount:1,tabCount:1,clients:[{sessionId:'https://sensitive/',tabCount:1}]}};
  await ui.click('retry'); await turn();
  assert.doesNotMatch(ui.elements.get('controls-list').textContent, /sensitive/);
  status = {...ready,controls:{available:true,clientCount:12,tabCount:12,clients:Array.from({length:12},(_,i)=>({sessionId:'c'+(i+1).toString(36),tabCount:1}))}};
  await ui.click('retry'); await turn();
  assert.equal(ui.elements.get('controls-list').textContent.split('\n').length, 9, 'a large connection list is bounded');
  assert.match(ui.elements.get('controls-list').textContent, /4 more connections$/);
  ui.lifecycle.get('pagehide')();
});

test('Popup localizes known errors and never renders raw runtime errors or background diagnostic data', async () => {
  const secret = 'https://private.example/?token=secret cookie=private';
  const ui = popup(async () => {throw new Error(secret);}, {language:'zh-CN'});
  await turn();
  assert.equal(ui.elements.get('status').textContent, '连接检查失败');
  assert.equal(ui.elements.get('detail').textContent, '请检查扩展后重试。');
  assert.equal(ui.elements.get('controls-summary').textContent, '暂时无法确认控制状态');
  assert.doesNotMatch([...ui.elements.values()].map((el)=>el.textContent).join('\n'), /private|secret/);
  ui.lifecycle.get('pagehide')();
});
