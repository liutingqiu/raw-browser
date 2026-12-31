/** R2 co-operation stress harness on isolated Linux Chrome 159, real MV3
 * extension, self-contained native host, real MCP clients and loopback site.
 * Quantifies pre-detection capture windows, active commit races, separate
 * mousePressed/mouseReleased counts, multi-agent contention, explicit
 * pause/controlState/resume, freeze/blur, worker restart, cancel and storage
 * failure without touching daily installations or real accounts. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { draftSite, draftSpec, shop, otherShop } from './draft-site.mjs';

const hold = (target, hook, predicate) => {
  let resolveReady, release;
  const ready = new Promise(r => { resolveReady = r; });
  const gate = new Promise(r => { release = r; });
  target[hook] = async value => {
    if (!predicate(value)) return;
    target[hook] = undefined;
    resolveReady(value);
    await gate;
  };
  return { ready, release };
};

export async function exerciseR2({
  profile: initialProfile, pipe, extensionPage, waitFor, tabState,
  createClient, display, extensionId, resolveSession, part = 'all',
}) {
  const site = await draftSite();
  let profile = initialProfile;
  const popup = await extensionPage();
  const ext = (tabId, func, ...args) => popup.evaluate(
    'chrome.scripting.executeScript({target:{tabId:' + Number(tabId) + '},world:"ISOLATED",func:' + func + ',args:' + JSON.stringify(args) + '}).then(r=>r[0].result)',
  );
  const clients = [];
  const tabs = [];
  const x11 = (...args) => { assert.match(display, /^:[0-9]+$/); return execFileSync('xdotool', args, { env: { ...process.env, DISPLAY: display, WAYLAND_DISPLAY: '' }, timeout: 5000, encoding: 'utf8' }).trim(); };
  const metrics = { inputs: [], races: [], contention: null, pauseResume: null, restart: null, cancels: null };
  const checks = [];

  const check = async (name, fn) => {
    const start = performance.now();
    try { await fn(); }
    catch (error) { console.error('R2 FAILED:', name, error.message); throw error; }
    checks.push(name);
    console.log('R2 OK', name, Math.round(performance.now() - start) + 'ms');
  };

  async function ensureClient(i) {
    if (!clients[i]) clients[i] = await createClient(profile);
    return clients[i];
  }
  async function tool(i, name, args = {}) {
    const client = await ensureClient(i);
    const r = await client.tool(name, args);
    assert.equal(r.isError, false, name + ' ' + r.text.slice(0, 600));
    return r;
  }
  const run = async (i, tabId, code) => {
    const r = await tool(i, 'raw_run', { tabId, code, timeoutMs: 15000 });
    assert.match(r.text, /^returned: /);
    return JSON.parse(r.text.slice('returned: '.length));
  };
  const draft = (i, tabId, request) => run(i, tabId, 'return await page.managedDraft(' + JSON.stringify({ version: 1, ...request }) + ');');
  const step = (i, tabId, contextId, s) => draft(i, tabId, { step: s, contextId });
  const evalPage = async (i, tabId, expression) => (await tool(i, 'raw_eval', { tabId, expression })).data;
  const specFor = (log, activation = 'pointer') => ({ ...draftSpec(log.url, log.base), activation });

  async function openTab(i, log) {
    const tabId = (await tool(i, 'raw_new', { url: log.url })).data.tabId;
    tabs.push({ i, tabId });
    await waitFor(async () => (await evalPage(i, tabId, 'document.readyState === "complete" && !!window.fixture')) === true, 'r2 draft ready');
    return tabId;
  }
  async function closeTab(i, tabId, force = false) {
    await tool(i, 'raw_close', { tabId, ...(force ? { force: true } : {}) });
    const idx = tabs.findIndex(t => t.tabId === tabId);
    if (idx >= 0) tabs.splice(idx, 1);
  }
  async function settle(tabId) {
    await ext(tabId, () => new Promise(resolve => {
      let timer;
      const ac = new AbortController();
      const done = () => { clearTimeout(timer); timer = setTimeout(() => { ac.abort(); resolve(true); }, 150); };
      for (const name of ['resize', 'scroll', 'focus', 'focusin', 'selectionchange']) window.addEventListener(name, done, { capture: true, signal: ac.signal });
      done();
    }));
  }
  async function navigate(i, tabId, log) {
    await tool(i, 'raw_goto', { tabId, url: log.url });
    await waitFor(async () => (await evalPage(i, tabId, 'document.readyState === "complete" && !!window.fixture')) === true, 'r2 draft navigated');
    await settle(tabId);
  }
  async function foreground(tabId, log) {
    const upd = await popup.evaluate('chrome.tabs.update(' + Number(tabId) + ',{active:true}).then(async t=>{await chrome.windows.update(t.windowId,{focused:true});return t.active;})');
    assert.equal(upd, true);
    const winIds = await waitFor(() => {
      try { const ids = x11('search', '--onlyvisible', '--name', log.base.record).split('\n').filter(Boolean); return ids.length >= 1 ? ids : null; }
      catch { return null; }
    }, 'isolated Chrome window visible for ' + log.base.record, 5000);
    x11('windowraise', winIds[0], 'windowfocus', '--sync', winIds[0]);
    await waitFor(() => ext(tabId, expectedUrl => location.href === expectedUrl && document.visibilityState === 'visible' && document.hasFocus(), log.url), 'r2 foreground focus', 5000);
    await ext(tabId, () => new Promise(resolve => {
      let timer;
      const ac = new AbortController();
      const settled = () => { clearTimeout(timer); timer = setTimeout(() => { ac.abort(); resolve(true); }, 300); };
      for (const name of ['resize', 'focus', 'focusin', 'selectionchange', 'scroll']) window.addEventListener(name, settled, { capture: true, signal: ac.signal });
      settled();
    }));
  }
  async function pageSession(log) {
    const { targetInfos } = await pipe('Target.getTargets');
    const matches = targetInfos.filter(t => t.type === 'page' && t.url === log.url);
    assert.equal(matches.length, 1, 'unique target for ' + log.url);
    const { sessionId } = await pipe('Target.attachToTarget', { targetId: matches[0].targetId, flatten: true });
    return { targetId: matches[0].targetId, sessionId, send: (m, p) => pipe(m, p, sessionId) };
  }
  function countLedger(log) {
    const savePress = log.inputs.filter(r => r.target === 'save' && r.type === 'pointerdown').length;
    const saveRelease = log.inputs.filter(r => r.target === 'save' && r.type === 'pointerup').length;
    const saveClicks = log.inputs.filter(r => r.target === 'save' && r.type === 'click').length;
    const fieldEdits = log.inputs.filter(r => r.target === 'quantity' && r.type === 'input').length;
    return { savePress, saveRelease, saveClicks, fieldEdits, attempts: log.attempts.length, changes: log.changes.length, postings: log.postings.length, lookups: log.lookups.length };
  }
  const verifyLedgerBase = (log, { attempts = 0, applied = 0, record = log.base.record } = {}) => {
    assert.equal(log.postings.length, 0, 'formal postings must be zero');
    assert.equal(log.attempts.length, attempts, 'attempt count');
    assert.equal(log.changes.length, applied, 'applied count');
    assert.equal(log.books[otherShop].value, '12', 'other shop unchanged');
    assert.equal(log.books[shop.tenant].record, record);
    assert.equal(log.books[shop.tenant].value, applied ? '18' : '12');
    assert.equal(log.books[shop.tenant].revision, applied ? '19' : '18');
  };
  async function armCaptureProbe(tabId, eventType, targetWindow = false) {
    await ext(tabId, (type, onWindow) => {
      globalThis.__r2Fence = null;
      const target = onWindow ? window : document;
      target.addEventListener(type, event => {
        const active = [...(globalThis.__rawDraftWatches?.values() ?? [])];
        globalThis.__r2Fence = {
          type: event.type,
          trusted: event.isTrusted,
          timeMs: Math.max(0, Number((performance.now() - event.timeStamp).toFixed(4))),
          latched: active.length === 1 && active[0].intervened === true,
          visibility: document.visibilityState,
          hasFocus: document.hasFocus(),
        };
      }, { capture: true, passive: true, once: true });
    }, eventType, targetWindow);
  }
  async function prepare(i, tabId, log, activation = 'pointer') {
    const b = await draft(i, tabId, { step: 'bind', spec: specFor(log, activation) });
    assert.equal(b.identity, 'matched', JSON.stringify(b));
    const p = await step(i, tabId, b.contextId, 'prepare');
    assert.equal(p.control, 'ready', JSON.stringify(p));
    return b.contextId;
  }

  try {
    const beforeTabs = await tabState();
    const primaryLog = site.scenario();
    const tab0 = await openTab(0, primaryLog);

    // 1. Per-input takeover & lifecycle matrix with pre-detection window and press/release counts.
    if (part === 'all' || part === 'inputs') {
      const inputCases = [
        { name: 'x11-key', eventType: 'keydown', activation: 'pointer', async fire(log) {
          x11('key', 'Shift_L');
        } },
        { name: 'x11-keyup-held-across-bind', eventType: 'keyup', activation: 'pointer', holdBeforeBind: true, async fire() {
          x11('keyup', 'Shift_L');
        }, async cleanup() {
          try { x11('keyup', 'Shift_L'); } catch {}
        } },
        { name: 'x11-pointer-field', eventType: 'pointerdown', activation: 'pointer', async fire() {
          const box = await ext(tab0, () => {
            const b = document.getElementById('quantity').getBoundingClientRect();
            const border = (outerWidth - innerWidth) / 2;
            return { x: Math.round(screenX + border + b.left + b.width / 2), y: Math.round(screenY + outerHeight - innerHeight - border + b.top + b.height / 2) };
          });
          x11('mousemove', String(box.x), String(box.y), 'click', '1');
        } },
        { name: 'cdp-composition', eventType: 'compositionstart', activation: 'pointer', async fire(log, ps) {
          await ext(tab0, () => { const f = document.getElementById('quantity'); f.focus(); f.select(); });
          await ps.send('Input.imeSetComposition', { text: '二十七', selectionStart: 3, selectionEnd: 3 });
        } },
        { name: 'cdp-touch-start', eventType: 'touchstart', activation: 'pointer', touch: true, async fire(_log, ps) {
          const p = await ext(tab0, () => { const b = document.getElementById('quantity').getBoundingClientRect(); return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) }; });
          await ps.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: p.x, y: p.y, id: 1 }] });
          await ps.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        } },
        { name: 'cdp-touch-move-existing', eventType: 'touchmove', activation: 'pointer', touch: true, holdTouchBeforeBind: true, async fire(_log, ps) {
          const p = await ext(tab0, () => { const b = document.getElementById('quantity').getBoundingClientRect(); return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) }; });
          await ps.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: p.x + 30, y: p.y + 20, id: 1 }] });
          await ps.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: p.x + 50, y: p.y + 30, id: 1 }] });
          await ps.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        }, async cleanup(_log, ps) {
          await ps.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }).catch(() => {});
        } },
        { name: 'cdp-wheel', eventType: 'wheel', activation: 'pointer', async fire(_log, ps) {
          await ext(tab0, () => { document.body.style.height = '2000px'; return document.body.offsetHeight; });
          const p = await ext(tab0, () => { const b = document.getElementById('quantity').getBoundingClientRect(); return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) }; });
          await ps.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: p.x, y: p.y, deltaX: 0, deltaY: 64 });
        } },
        { name: 'window-blur-new-window', eventType: 'blur', targetWindow: true, activation: 'pointer', async fire() {
          const otherWin = await pipe('Target.createTarget', { url: 'about:blank', newWindow: true });
          return () => pipe('Target.closeTarget', { targetId: otherWin.targetId });
        } },
        { name: 'cdp-freeze-background', eventType: 'freeze', activation: 'element', hidden: true, async fire(_log, ps) {
          await ps.send('Page.setWebLifecycleState', { state: 'frozen' });
          await new Promise(r => setTimeout(r, 80));
          await ps.send('Page.setWebLifecycleState', { state: 'active' });
        } },
        { name: 'x11-contextmenu-right-click', eventType: 'contextmenu', activation: 'pointer', async fire() {
          const box = await ext(tab0, () => {
            const b = document.getElementById('quantity').getBoundingClientRect();
            const border = (outerWidth - innerWidth) / 2;
            return { x: Math.round(screenX + border + b.left + b.width / 2), y: Math.round(screenY + outerHeight - innerHeight - border + b.top + b.height / 2) };
          });
          x11('mousemove', String(box.x), String(box.y), 'click', '3');
        } },
        { name: 'paste', eventType: 'paste', activation: 'pointer', async fire() {
          await evalPage(0, tab0, 'document.dispatchEvent(new Event("paste",{bubbles:true}))');
        } },
      ];

      for (const specCase of inputCases) {
        await check('R2 takeover ' + specCase.name, async () => {
          const log = site.scenario();
          await navigate(0, tab0, log);
          const ps = await pageSession(log);
          let extraCleanup;
          try {
            if (specCase.touch) await ps.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 2 });
            if (specCase.hidden) {
              const holder = await pipe('Target.createTarget', { url: 'about:blank' });
              extraCleanup = () => pipe('Target.closeTarget', { targetId: holder.targetId });
              await waitFor(() => ext(tab0, () => document.visibilityState === 'hidden'), 'tab hidden for freeze', 5000);
            } else {
              await foreground(tab0, log);
            }
            if (specCase.holdBeforeBind) {
              x11('keydown', 'Shift_L');
              await waitFor(() => ext(tab0, () => true), 'shift held', 1000);
              await new Promise(r => setTimeout(r, 40));
            }
            if (specCase.holdTouchBeforeBind) {
              const p = await ext(tab0, () => { const b = document.getElementById('quantity').getBoundingClientRect(); return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) }; });
              await ps.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: p.x, y: p.y, id: 1 }] });
              await new Promise(r => setTimeout(r, 40));
            }
            const id = await prepare(0, tab0, log, specCase.activation);
            const lookupsBeforeFire = log.lookups.length;
            await armCaptureProbe(tab0, specCase.eventType, specCase.targetWindow === true);
            const afterFire = await specCase.fire(log, ps);
            if (typeof afterFire === 'function') extraCleanup = afterFire;
            await waitFor(() => ext(tab0, () => !!globalThis.__r2Fence), specCase.eventType + ' captured', 5000);
            const fence = await ext(tab0, () => globalThis.__r2Fence);
            assert.equal(fence.latched, true, specCase.name + ' fence must latch: ' + JSON.stringify(fence));
            if (specCase.name === 'window-blur-new-window') {
              assert.equal(fence.visibility, 'visible', 'window blur must trigger even while visibilityState stays visible');
            }
            const r = await step(0, tab0, id, 'commit');
            assert.equal(r.control, 'yielded', JSON.stringify(r));
            assert.equal(r.reason, 'HUMAN_INTERVENTION', JSON.stringify(r));
            assert.equal(r.dispatch, 'not_dispatched');
            await evalPage(0, tab0, 'fixture.flush()');
            const counts = countLedger(log);
            assert.equal(counts.savePress, 0);
            assert.equal(counts.saveRelease, 0);
            assert.equal(counts.saveClicks, 0);
            verifyLedgerBase(log);
            await step(0, tab0, id, 'release');
            metrics.inputs.push({
              mode: specCase.name, activation: specCase.activation, eventType: specCase.eventType,
              trusted: fence.trusted, captureFenceMs: fence.timeMs, visibility: fence.visibility,
              postFenceSavePress: counts.savePress, postFenceSaveRelease: counts.saveRelease,
              postFenceSaveClicks: counts.saveClicks, attempts: counts.attempts, changes: counts.changes, preflightLookups: lookupsBeforeFire, postFireLookups: counts.lookups - lookupsBeforeFire,
            });
          } finally {
            await specCase.cleanup?.(log, ps);
            if (extraCleanup) await extraCleanup().catch(() => {});
            if (specCase.touch) await ps.send('Emulation.setTouchEmulationEnabled', { enabled: false }).catch(() => {});
            await pipe('Target.detachFromTarget', { sessionId: ps.sessionId }).catch(() => {});
          }
        });
      }

      await check('R2 non-window blur from unrelated button causes no false intervention', async () => {
        const log = site.scenario();
        await navigate(0, tab0, log);
        await foreground(tab0, log);
        await evalPage(0, tab0, '(()=>{const o=document.createElement("button");o.id="other";o.textContent="Other";document.body.append(o);o.focus();return true;})()');
        const id = await prepare(0, tab0, log, 'pointer');
        const r = await step(0, tab0, id, 'commit');
        assert.equal(r.outcome, 'confirmed_applied', JSON.stringify(r));
        assert.equal(r.verification.level, 'E3');
        await evalPage(0, tab0, 'fixture.flush()');
        const counts = countLedger(log);
        assert.equal(counts.savePress, 1);
        assert.equal(counts.saveRelease, 1);
        assert.equal(counts.saveClicks, 1);
        verifyLedgerBase(log, { attempts: 1, applied: 1 });
        await step(0, tab0, id, 'release');
      });
    }

    // 2. Active race-window injection during commit across staggered delays.
    if (part === 'all' || part === 'races') {
      const delays = [0, 5, 10, 15, 20, 25, 30, 35, 45, 60];
      for (const activation of ['pointer', 'element']) {
        const summary = { activation, trials: delays.length, preventedBeforeDispatch: 0, dispatchedAndYielded: 0, completedBeforeInjection: 0, pressReleaseBalanced: 0, extraInputsAfterFence: 0, outcomes: [] };
        await check('R2 active commit race matrix (' + activation + ' x' + delays.length + ')', async () => {
          for (const waitMs of delays) {
            const log = site.scenario();
            await navigate(0, tab0, log);
            const ps = await pageSession(log);
            try {
              await foreground(tab0, log);
              const id = await prepare(0, tab0, log, activation);
              const work = step(0, tab0, id, 'commit');
              const injectTimer = (async () => {
                if (waitMs) await new Promise(r => setTimeout(r, waitMs));
                await ps.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16 });
                await ps.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16 });
              })();
              const [r] = await Promise.all([work, injectTimer]);
              await evalPage(0, tab0, 'fixture.flush()');
              const counts = countLedger(log);
              assert.equal(counts.savePress, counts.saveRelease, 'pointer press/release must stay paired at delay ' + waitMs);
              assert.ok(counts.saveClicks <= 1, 'at most one save click at delay ' + waitMs);
              assert.equal(counts.postings, 0);
              assert.ok(counts.changes <= 1);
              if (r.dispatch === 'not_dispatched') {
                assert.equal(counts.savePress, 0);
                assert.equal(counts.saveClicks, 0);
                assert.equal(counts.attempts, 0);
                assert.equal(counts.changes, 0);
                summary.preventedBeforeDispatch++;
              } else {
                assert.equal(counts.saveClicks, 1);
                assert.equal(counts.attempts, 1);
                assert.ok(['yielded', 'observing'].includes(r.control), JSON.stringify(r));
                assert.ok(['confirmed_applied', 'unknown'].includes(r.outcome), JSON.stringify(r));
                if (r.outcome === 'confirmed_applied') assert.equal(r.verification.level, 'E3');
                if (r.control === 'yielded') summary.dispatchedAndYielded++;
                else summary.completedBeforeInjection++;
              }
              summary.pressReleaseBalanced++;
              summary.outcomes.push({ waitMs, dispatch: r.dispatch, control: r.control, outcome: r.outcome, reason: r.reason ?? null, press: counts.savePress, release: counts.saveRelease, clicks: counts.saveClicks, attempts: counts.attempts, changes: counts.changes });
              await step(0, tab0, id, 'release');
            } finally {
              await pipe('Target.detachFromTarget', { sessionId: ps.sessionId }).catch(() => {});
            }
          }
          metrics.races.push(summary);
        });
      }
    }

    // 3. Multi-tab & multi-agent contention + explicit pause / controlState / resume (T03).
    if (part === 'all' || part === 'contention') {
      await check('R2 two-agent contention on 731 across 8 rounds with parallel unrelated 842', async () => {
        const otherLog = site.scenario({ record: '842', item: '风物志' });
        const tab1 = await openTab(1, primaryLog);
        const tab2 = await openTab(1, otherLog);
        let rounds = 0, loserBusy = 0, unrelatedApplied = 0;
        try {
          for (let round = 0; round < 8; round++) {
            const log = site.scenario();
            const unrel = site.scenario({ record: '842', item: '风物志' });
            await navigate(0, tab0, log);
            await navigate(1, tab1, log);
            await navigate(1, tab2, unrel);
            const [b0, b1, b2] = await Promise.all([
              draft(0, tab0, { step: 'bind', spec: specFor(log, 'element') }),
              draft(1, tab1, { step: 'bind', spec: specFor(log, 'element') }),
              draft(1, tab2, { step: 'bind', spec: specFor(unrel, 'element') }),
            ]);
            const firstIdx = round % 2;
            const secondIdx = 1 - firstIdx;
            const firstTab = firstIdx === 0 ? tab0 : tab1;
            const secondTab = secondIdx === 0 ? tab0 : tab1;
            const firstCtx = firstIdx === 0 ? b0.contextId : b1.contextId;
            const secondCtx = secondIdx === 0 ? b0.contextId : b1.contextId;
            const [pFirst, pUnrel] = await Promise.all([
              step(firstIdx, firstTab, firstCtx, 'prepare'),
              step(1, tab2, b2.contextId, 'prepare'),
            ]);
            assert.equal(pFirst.control, 'ready', JSON.stringify(pFirst));
            assert.equal(pUnrel.control, 'ready');
            const pSecond = await step(secondIdx, secondTab, secondCtx, 'prepare');
            assert.equal(pSecond.reason, 'RESOURCE_BUSY', JSON.stringify(pSecond));
            loserBusy++;
            const [cFirst, cUnrel] = await Promise.all([
              step(firstIdx, firstTab, firstCtx, 'commit'),
              step(1, tab2, b2.contextId, 'commit'),
            ]);
            assert.equal(cFirst.outcome, 'confirmed_applied');
            assert.equal(cUnrel.outcome, 'confirmed_applied');
            unrelatedApplied++;
            await Promise.all([
              evalPage(firstIdx, firstTab, 'fixture.flush()'),
              evalPage(1, tab2, 'fixture.flush()'),
            ]);
            verifyLedgerBase(log, { attempts: 1, applied: 1 });
            verifyLedgerBase(unrel, { attempts: 1, applied: 1, record: '842' });
            await Promise.all([
              step(firstIdx, firstTab, firstCtx, 'release'),
              step(secondIdx, secondTab, secondCtx, 'release'),
              step(1, tab2, b2.contextId, 'release'),
            ]);
            rounds++;
          }
          metrics.contention = { rounds, loserBusy, unrelatedApplied };
        } finally {
          await closeTab(1, tab2, true);
          await closeTab(1, tab1, true);
        }
      });

      await check('R2 explicit pause, observe, resume flow refuses wrong token and human edit', async () => {
        const log = site.scenario();
        await navigate(0, tab0, log);
        const id = await prepare(0, tab0, log, 'element');
        const pause = await run(0, tab0, 'return await page.pause("manual-check");');
        assert.equal(pause.paused, true);
        assert.equal(pause.persistence, 'session');
        const denied = await step(0, tab0, id, 'commit');
        assert.equal(denied.control, 'yielded');
        assert.equal(denied.reason, 'CONTROL_PAUSED');
        assert.equal(denied.dispatch, 'not_dispatched');
        const badToken = await clients[0].tool('raw_run', { tabId: tab0, code: 'return await page.controlState({observe:true,resumeToken:"00000000-0000-4000-8000-000000000000"});' });
        assert.equal(badToken.isError, true);
        assert.match(badToken.text, /HANDOFF_TOKEN_INVALID/);
        const obs1 = await run(0, tab0, 'return await page.controlState({observe:true,resumeToken:' + JSON.stringify(pause.resumeToken) + '});');
        const humanPs = await pageSession(log);
        try {
          await humanPs.send('Runtime.evaluate', { expression: 'fixture.edit("27")', returnByValue: true });
        } finally {
          await pipe('Target.detachFromTarget', { sessionId: humanPs.sessionId }).catch(() => {});
        }
        const staleResume = await clients[0].tool('raw_run', { tabId: tab0, code: 'return await page.resume(' + JSON.stringify(pause.resumeToken) + ',' + JSON.stringify(obs1.observationId) + ');' });
        assert.equal(staleResume.isError, true);
        assert.match(staleResume.text, /HANDOFF_STATE_CHANGED/);
        const obs2 = await run(0, tab0, 'return await page.controlState({observe:true,resumeToken:' + JSON.stringify(pause.resumeToken) + '});');
        const resumed = await run(0, tab0, 'return await page.resume(' + JSON.stringify(pause.resumeToken) + ',' + JSON.stringify(obs2.observationId) + ');');
        assert.equal(resumed.resumed, true);
        assert.equal(resumed.replayed, false);
        assert.equal((await step(0, tab0, id, 'commit')).dispatch, 'not_dispatched');
        const fresh = await draft(0, tab0, { step: 'bind', spec: specFor(log, 'element') });
        assert.equal(fresh.identity, 'mismatch');
        assert.equal(fresh.reason, 'FIELD_CHANGED');
        assert.equal((await evalPage(0, tab0, 'fixture.flush()')).value, '27');
        verifyLedgerBase(log);
        await step(0, tab0, id, 'release');
        // Tab-scoped pause isolation across two independent MCP clients.
        const unrel = site.scenario({ record: '842', item: '风物志' });
        const tab2 = await openTab(1, unrel);
        try {
          const tabPause = await run(0, tab0, 'return await page.pause("tab-only-isolation");');
          assert.equal(tabPause.scope, 'tab');
          const blockedOn0 = await draft(0, tab0, { step: 'bind', spec: specFor(log, 'element') });
          assert.equal(blockedOn0.reason, 'CONTROL_PAUSED');
          const unrelId = await prepare(1, tab2, unrel, 'element');
          assert.equal((await step(1, tab2, unrelId, 'commit')).outcome, 'confirmed_applied');
          await step(1, tab2, unrelId, 'release');
          const cObs = await run(0, tab0, 'return await page.controlState({observe:true,resumeToken:' + JSON.stringify(tabPause.resumeToken) + '});');
          await run(0, tab0, 'return await page.resume(' + JSON.stringify(tabPause.resumeToken) + ',' + JSON.stringify(cObs.observationId) + ');');
        } finally {
          await closeTab(1, tab2, true);
        }
        // Client-scoped pause via page.pause(reason, "client") isolates client 0 across its own tabs without blocking client 1.
        const unrel2 = site.scenario({ record: '842', item: '风物志' });
        const peerLog = site.scenario({ record: '843', item: '山海经' });
        const ownSecond = await openTab(0, unrel2);
        const peerTab = await openTab(1, peerLog);
        try {
          const clientPause = await run(0, tab0, 'return await page.pause("client-only","client");');
          assert.equal(clientPause.scope, 'client');
          // Raw.pause(tabId, reason, "client") pauses this client only on tab0 (not on other tabs or other clients).
          assert.equal((await draft(0, tab0, { step: 'bind', spec: specFor(log, 'element') })).reason, 'CONTROL_PAUSED');
          const ownId = await prepare(0, ownSecond, unrel2, 'element');
          assert.equal((await step(0, ownSecond, ownId, 'commit')).outcome, 'confirmed_applied');
          await step(0, ownSecond, ownId, 'release');
          const peerId = await prepare(1, peerTab, peerLog, 'element');
          assert.equal((await step(1, peerTab, peerId, 'commit')).outcome, 'confirmed_applied');
          await step(1, peerTab, peerId, 'release');
          const pObs = await run(0, tab0, 'return await page.controlState({observe:true,resumeToken:' + JSON.stringify(clientPause.resumeToken) + '});');
          await run(0, tab0, 'return await page.resume(' + JSON.stringify(clientPause.resumeToken) + ',' + JSON.stringify(pObs.observationId) + ');');
        } finally {
          await closeTab(1, peerTab, true);
          await closeTab(0, ownSecond, true);
        }
        metrics.pauseResume = { badTokenRejected: true, editRejected: true, oldHandleDead: true, fieldChangedPreserved: '27', tabPauseIsolated: true, clientPauseIsolated: true };
      });
    }

    // 4. Repeated cancellation stress.
    if (part === 'all' || part === 'cancels') {
      await check('R2 repeated MCP cancellations during preflight (5x) and in-flight save (2x)', async () => {
        let preflightCancelled = 0, saveCancelledRecovered = 0;
        for (let round = 0; round < 5; round++) {
          const log = site.scenario();
          await navigate(0, tab0, log);
          const id = await prepare(0, tab0, log, 'element');
          const held = hold(log, 'onLookup', () => true);
          const client = await ensureClient(0);
          const call = client.request('tools/call', { name: 'raw_run', arguments: { tabId: tab0, code: 'return await page.managedDraft(' + JSON.stringify({ version: 1, step: 'commit', contextId: id }) + ');', timeoutMs: 15000 } });
          try {
            await Promise.race([held.ready, call.promise.then(() => { throw new Error('preflight not held'); })]);
            client.cancel(call.id);
            const answer = await call.promise;
            assert.match(JSON.stringify(answer), /cancel/i);
          } finally { held.release(); }
          await waitFor(() => ext(tab0, () => !globalThis.__rawDraftWatches?.size), 'watch cleared after cancel', 5000);
          await evalPage(0, tab0, 'fixture.flush()');
          verifyLedgerBase(log);
          preflightCancelled++;
        }
        for (let round = 0; round < 2; round++) {
          const log = site.scenario();
          await navigate(0, tab0, log);
          const id = await prepare(0, tab0, log, 'element');
          const held = hold(log, 'onSave', () => true);
          const client = await ensureClient(0);
          const call = client.request('tools/call', { name: 'raw_run', arguments: { tabId: tab0, code: 'return await page.managedDraft(' + JSON.stringify({ version: 1, step: 'commit', contextId: id }) + ');', timeoutMs: 15000 } });
          try {
            await Promise.race([held.ready, call.promise.then(() => { throw new Error('save not held'); })]);
            client.cancel(call.id);
            const answer = await call.promise;
            assert.match(JSON.stringify(answer), /cancel/i);
          } finally { held.release(); }
          await waitFor(() => log.changes.length === 1, 'held save completes once', 5000);
          await evalPage(0, tab0, 'fixture.flush()');
          verifyLedgerBase(log, { attempts: 1, applied: 1 });
          // Original handle still exists: reconcile must refuse with USE_ORIGINAL_CONTEXT.
          const deniedReconcile = await draft(0, tab0, { step: 'reconcile', spec: specFor(log, 'element') });
          assert.equal(deniedReconcile.reason, 'USE_ORIGINAL_CONTEXT', JSON.stringify(deniedReconcile));
          const recovery = round === 0
            ? await step(0, tab0, id, 'verify')
            : (await step(0, tab0, id, 'release'), await draft(0, tab0, { step: 'reconcile', spec: specFor(log, 'element') }));
          if (round === 0) await step(0, tab0, id, 'release');
          assert.equal(recovery.outcome, 'confirmed_applied', JSON.stringify(recovery));
          assert.equal(recovery.verification.level, 'E3');
          assert.deepEqual(await popup.evaluate('chrome.storage.session.get("rawDraftPending").then(r=>r.rawDraftPending)'), []);
          saveCancelledRecovered++;
        }
        metrics.cancels = { preflightCancelled, saveCancelledRecovered };
      });
    }

    // 5. Combined worker restart preserving both Raw.pause and rawDraftPending.
    if (part === 'all' || part === 'restart') {
      await check('R2 worker restart preserves both tab pause and unresolved draft pending marker', async () => {
        const log = site.scenario({ drop: true });
        const pausedLog = site.scenario({ record: '842', item: '风物志' });
        await navigate(0, tab0, log);
        const tab1 = await openTab(0, pausedLog);
        const id = await prepare(0, tab0, log, 'element');
        const lost = await step(0, tab0, id, 'commit');
        assert.equal(lost.outcome, 'unknown');
        const pause = await run(0, tab1, 'return await page.pause("restart-pause");');
        assert.equal(pause.persistence, 'session');
        const pendingBefore = await popup.evaluate('chrome.storage.session.get("rawDraftPending").then(r=>r.rawDraftPending)');
        const pausesBefore = await popup.evaluate('chrome.storage.session.get("rawScopedControls").then(r=>r.rawScopedControls)');
        assert.equal(pendingBefore.length, 1);
        assert.equal(pausesBefore.length, 1);
        const worker = async () => (await pipe('Target.getTargets')).targetInfos.find(t => t.type === 'service_worker' && t.url === 'chrome-extension://' + extensionId + '/service-worker.js');
        const oldWorker = await worker();
        assert.ok(oldWorker);
        await clients[0].close();
        clients[0] = null;
        const stopped = await pipe('Target.closeTarget', { targetId: oldWorker.targetId });
        assert.equal(stopped.success, true);
        await waitFor(async () => (await worker())?.targetId !== oldWorker.targetId, 'old worker stopped', 6000);
        await waitFor(async () => {
          try {
            const s = await popup.evaluate('chrome.runtime.sendMessage({type:"raw-status"})');
            return s?.hostReady && s.profileId === profile.profileId && s.bridgeEpoch !== profile.bridgeEpoch;
          } catch { return false; }
        }, 'new worker and host epoch ready', 15000);
        profile = resolveSession();
        clients[0] = await createClient(profile);
        const reclaimed0 = (await tool(0, 'raw_claim', { label: 'r2-reclaim-0', tabId: String(tab0), force: true })).data.tabId;
        const reclaimed1 = (await tool(0, 'raw_claim', { label: 'r2-reclaim-1', tabId: String(tab1), force: true })).data.tabId;
        const stateAfter = await run(0, reclaimed1, 'return await page.controlState();');
        assert.equal(stateAfter.paused, true);
        const staleCtx = await clients[0].tool('raw_run', { tabId: reclaimed0, code: 'return await page.managedDraft(' + JSON.stringify({ version: 1, step: 'commit', contextId: id }) + ');' });
        assert.equal(staleCtx.isError, true);
        assert.match(staleCtx.text, /DRAFT_CONTEXT_INVALID/);
        const fresh0 = await openTab(0, log);
        const blockedBind = await draft(0, fresh0, { step: 'bind', spec: specFor(log, 'element') });
        assert.ok(blockedBind.contextId, JSON.stringify(blockedBind));
        assert.equal((await step(0, fresh0, blockedBind.contextId, 'prepare')).reason, 'OUTCOME_UNRESOLVED');
        await step(0, fresh0, blockedBind.contextId, 'release');
        log.hidden = false;
        const recovered = await draft(0, fresh0, { step: 'reconcile', spec: specFor(log, 'element') });
        assert.equal(recovered.outcome, 'confirmed_applied');
        assert.equal(recovered.relatedOperationId, lost.operationId);
        assert.deepEqual(await popup.evaluate('chrome.storage.session.get("rawDraftPending").then(r=>r.rawDraftPending)'), []);
        assert.equal((await run(0, reclaimed1, 'return await page.controlState();')).paused, true);
        const obs = await run(0, reclaimed1, 'return await page.controlState({observe:true,resumeToken:' + JSON.stringify(pause.resumeToken) + '});');
        const resumed = await run(0, reclaimed1, 'return await page.resume(' + JSON.stringify(pause.resumeToken) + ',' + JSON.stringify(obs.observationId) + ');');
        assert.equal(resumed.resumed, true);
        // Verify corrupt storage blocks writes.
        await popup.evaluate('chrome.storage.session.set({rawDraftPending:[{}]})');
        const corruptBind = await draft(0, fresh0, { step: 'bind', spec: specFor(log, 'element') });
        const corruptPrep = await step(0, fresh0, corruptBind.contextId, 'prepare');
        assert.equal(corruptPrep.reason, 'DRAFT_STORAGE_UNCONFIRMED');
        await step(0, fresh0, corruptBind.contextId, 'release');
        await popup.evaluate('chrome.storage.session.set({rawDraftPending:[]})');
        await closeTab(0, fresh0, true);
        await closeTab(0, reclaimed1, true);
        metrics.restart = { changedWorker: true, changedHost: true, pauseSurvived: true, pendingSurvived: true, recoveredE3: true, corruptBlocked: true };
      });
    }

    // Close tab0 cleanly and verify original tab set restored.
    for (const entry of [...tabs]) await closeTab(entry.i, entry.tabId, true);
    await waitFor(async () => (await tabState(profile)).length === beforeTabs.length, 'r2 tabs restored');
    return { ok: true, part, checks, metrics };
  } finally {
    await Promise.allSettled(clients.filter(Boolean).map(c => c.close()));
    await popup.close().catch(() => {});
    await site.close();
  }
}
