import './_setup.mjs';
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from "node:timers/promises";
import { runIsolatedPageScript } from "../mcp/page-script.mjs";
import { createPageHandleForTransport } from '../src/browser.ts';

const run = (code, opts = {}) => runIsolatedPageScript(code, { tabId: "42", methods: {}, timeoutMs: 2_000, ...opts });

function runtimeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'raw-script-runtime-'));
  const actions = [];
  const makeTransport = () => {
    const listeners = new Map();
    return {
      on(event, listener) {
        let group = listeners.get(event);
        if (!group) listeners.set(event, group = new Set());
        group.add(listener);
        return () => group.delete(listener);
      },
      emit(event, params) { for (const listener of listeners.get(event) ?? []) listener(params); },
      async send(method, params) {
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', url: 'https://fixture.local/' } } };
        if (method === 'Raw.click') actions.push(params.selector);
        return {};
      },
    };
  };
  const pageTransport = makeTransport();
  const browserTransport = makeTransport();
  const page = (signal) => createPageHandleForTransport({ pageTransport, browserTransport, targetId: '42', downloadDirectory: root, signal });
  return {
    actions, page, pageTransport,
    methods: {
      waitForDownload: (args, signal) => page(signal).waitForDownload(...args),
      waitForNavigation: (args, signal) => page(signal).waitForNavigation(...args),
      click: (args, signal) => page(signal).click(...args),
    },
    close() { fs.rmSync(root, { recursive: true, force: true }); },
  };
}

test('raw_run arms a parent-side waiter before invoking its worker-side action', async () => {
  const events = [];
  const result = await run('return await page.waitForDownload(() => page.click("export"), {filename: "receipt.csv"});', {
    methods: {
      waitForDownload: async ([action, options]) => {
        events.push('armed');
        assert.equal(options.filename, 'receipt.csv');
        await action();
        events.push('receipt');
        return { filename: 'receipt.csv', bytes: 17 };
      },
      click: async ([selector]) => { events.push(selector); },
    },
  });
  assert.deepEqual(events, ['armed', 'export', 'receipt']);
  assert.deepEqual(result.value, {filename: 'receipt.csv', bytes: 17});
});

test('raw_run callback failures reject the waiter without replaying the action', async () => {
  let clicked = 0;
  await assert.rejects(run('await page.waitForDownload(async () => { await page.click("export"); throw new Error("action failure"); });', {
    methods: {
      waitForDownload: async ([action]) => action(),
      click: async () => { clicked++; },
    },
  }), /action failure/);
  assert.equal(clicked, 1);
});

test('raw_run cancels an active worker callback and never dispatches its later steps', async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers();
  const actions = [];
  const running = run('await page.waitForDownload(async () => { await page.click("first"); await sleep(100); await page.click("late"); });', {
    signal: controller.signal,
    methods: {
      waitForDownload: async ([action]) => action(),
      click: async ([selector]) => { actions.push(selector); started.resolve(); },
    },
  });
  const checked = assert.rejects(running, {code: 'CANCELLED'});
  await started.promise;
  controller.abort();
  await checked;
  await delay(130);
  assert.deepEqual(actions, ['first']);
});

test('a caught PageHandle download timeout revokes delayed callback RPC without cancelling independent actions', async () => {
  const f = runtimeFixture();
  try {
    const result = await run(`
      let lateResult;
      try {
        await page.waitForDownload(async () => {
          await sleep(180);
          try { await page.click('late'); } catch (error) { lateResult = error.code; }
        }, { timeoutMs: 80 });
      } catch (error) { console.log(error.code); }
      await sleep(260);
      await page.click('independent');
      return lateResult;
    `, { methods: f.methods });
    assert.deepEqual(result, { logs: ['DEADLINE_EXCEEDED'], value: 'CANCELLED' });
    assert.deepEqual(f.actions, ['independent']);
  } finally { f.close(); }
});

test('a PageHandle callback timeout aborts an already admitted child RPC before its delayed input', async () => {
  const f = runtimeFixture();
  let childSignal;
  try {
    const result = await run(`
      try { await page.waitForDownload(() => page.click('slow'), { timeoutMs: 80 }); } catch {}
      await sleep(260);
      await page.click('independent');
      return 'recovered';
    `, { methods: { ...f.methods, click: async (args, signal) => {
      if (args[0] === 'slow') { childSignal = signal; await delay(180); }
      return f.page(signal).click(...args);
    } } });
    assert.equal(result.value, 'recovered');
    assert.equal(childSignal.aborted, true);
    assert.deepEqual(f.actions, ['independent']);
  } finally { f.close(); }
});

test('a completed PageHandle navigation call revokes its callback timers while the script continues', async () => {
  const f = runtimeFixture();
  try {
    const result = await run(`
      let lateResult;
      await page.waitForNavigation(async () => {
        setTimeout(() => page.click('late-navigation').catch((error) => { lateResult = error.code; }), 110);
        await page.click('navigation');
        return 'action returned';
      }, { timeoutMs: 1_000 });
      await sleep(170);
      await page.click('independent');
      return lateResult;
    `, { methods: { ...f.methods, click: async (args, signal) => {
      const result = await f.page(signal).click(...args);
      if (args[0] === 'navigation') f.pageTransport.emit('Page.navigatedWithinDocument', { frameId: 'main', url: 'https://fixture.local/receipt' });
      return result;
    } } });
    assert.equal(result.value, 'CANCELLED');
    assert.deepEqual(f.actions, ['navigation', 'independent']);
  } finally { f.close(); }
});

test('raw_run frame proxies resolve once and retain the descriptor while page predicates remain expressions', async () => {
  const calls = [];
  const resolutions = [];
  const result = await run('await page.waitForFunction(() => document.readyState === "complete"); const frame = page.frame({id: "frame-2"}); await frame.text("#receipt"); return await frame.fill("#value", "saved");', {
    methods: {
      waitForFunction: async ([expression]) => { assert.equal(typeof expression, 'string'); assert.match(expression, /document.readyState/); },
      frameResolve: async ([scope]) => { resolutions.push(scope); return { id: 'frame-2', url: 'https://widget.local/original', loaderId: 'document-1' }; },
      frameOperation: async (args) => { calls.push(args); return 'saved'; },
    },
  });
  assert.deepEqual(resolutions, [{ id: 'frame-2' }]);
  assert.deepEqual(calls, [
    [{ id: 'frame-2', url: 'https://widget.local/original', loaderId: 'document-1' }, 'text', ['#receipt']],
    [{ id: 'frame-2', url: 'https://widget.local/original', loaderId: 'document-1' }, 'fill', ['#value', 'saved']],
  ]);
  assert.equal(result.value, 'saved');
});

test("raw_run worker forwards page calls and returns bounded logs and values", async () => {
  const calls = [];
  const result = await run('console.log("hello", 7); return [page.tabId, await page.fill("#name", "张三")];', {
    methods: { fill: async (args) => { calls.push(args); return "filled"; } },
  });
  assert.deepEqual(calls, [["#name", "张三"]]);
  assert.deepEqual(result, { logs: ["hello 7"], value: ["42", "filled"] });
  assert.deepEqual((await run('for (let i=0;i<100;i++) console.log("abcdefgh");', { maxLogChars: 20 })).logs, ["abcdefgh", "abcdefgh", "ab"]);
});

test("raw_run CPU loop is terminated while the caller event loop remains responsive", async () => {
  let heartbeat = false;
  const pulse = setTimeout(() => { heartbeat = true; }, 20);
  try {
    await assert.rejects(run('for (;;) {}', { timeoutMs: 150 }), { code: "DEADLINE_EXCEEDED" });
    assert.equal(heartbeat, true);
    assert.equal((await run("return 7")).value, 7);
  } finally { clearTimeout(pulse); }
});

test("raw_run cancellation terminates execution and aborts the pending page call", async () => {
  const controller = new AbortController();
  let rpcSignal;
  await assert.rejects(run('await page.click("submit"); await page.click("later");', {
    signal: controller.signal,
    methods: { click: async (_args, signal) => {
      rpcSignal = signal;
      controller.abort();
      await new Promise((resolve) => setTimeout(resolve, 20));
      return "sent";
    } },
  }), { code: "CANCELLED" });
  assert.equal(rpcSignal.aborted, true);
});

test("raw_run cannot schedule a later browser operation after it returns", async () => {
  const calls = [];
  await run('setTimeout(() => page.click("late"), 40); return "done";', {
    methods: { click: async (args) => { calls.push(args); } },
  });
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(calls, []);
});

test("raw_run page errors are reported, and pre-cancelled scripts never start", async () => {
  await assert.rejects(run('await page.text();', { methods: { text: async () => { throw new Error("page gone"); } } }), /page gone/);
  await assert.rejects(run('throw new Error("must not run")', { signal: AbortSignal.abort() }), { code: "CANCELLED" });
});

test("raw_run drains every issued page call before reporting success", async () => {
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const started = Promise.withResolvers();
  const signals = [];
  let settled = false;
  const running = run('page.click("first"); page.fill("second", "value"); return "done";', {
    methods: {
      click: (_args, signal) => { signals.push(signal); return first.promise; },
      fill: (_args, signal) => { signals.push(signal); started.resolve(); return second.promise; },
    },
  }).finally(() => { settled = true; });
  await started.promise;
  await delay(30);
  assert.equal(settled, false);
  assert.equal(signals.some((signal) => signal.aborted), false);
  second.resolve("filled");
  await delay(20);
  assert.equal(settled, false, "one completed call must not release another pending call");
  first.resolve("clicked");
  assert.deepEqual(await running, { logs: [], value: "done" });
});

test("raw_run reports rejected unawaited page calls, including immediately settled replies", async () => {
  await assert.rejects(run('Promise.reject(new Error("unhandled script promise")); return "done";'), /unhandled script promise/);
  for (const code of ['page.click("submit"); return "done";', 'page.click("submit"); await sleep(40); return "done";']) {
    await assert.rejects(run(code, {
      methods: { click: async () => { throw new Error("submission refused"); } },
    }), /submission refused/);
  }
  const started = Promise.withResolvers();
  const rejected = Promise.withResolvers();
  const running = run('page.text(); page.click("submit"); return "done";', {
    methods: {
      text: () => new Promise(() => {}),
      click: () => { started.resolve(); return rejected.promise; },
    },
  });
  const checked = assert.rejects(running, /late refusal/);
  await started.promise;
  await delay(30);
  rejected.reject(new Error("late refusal"));
  await checked;
});

test("raw_run preserves errors handled by the script", async () => {
  const result = await run('try { await page.click("submit"); } catch (error) { console.log(error.message); } return "recovered";', {
    methods: { click: async () => { throw new Error("expected refusal"); } },
  });
  assert.deepEqual(result, { logs: ["expected refusal"], value: "recovered" });
  assert.equal((await run('return await page.click("submit").catch(() => "recovered");', {
    methods: { click: async () => { throw new Error("expected refusal"); } },
  })).value, "recovered");
  assert.equal((await run('const pending = page.click("submit"); await sleep(40); return await pending.catch(() => "recovered later");', {
    methods: { click: async () => { throw new Error("expected refusal"); } },
  })).value, "recovered later");
});

test("raw_run drain keeps the original deadline and aborts pending calls on timeout", async () => {
  let rpcSignal;
  await assert.rejects(run('page.click("submit"); return "done";', {
    timeoutMs: 250,
    methods: { click: (_args, signal) => { rpcSignal = signal; return new Promise(() => {}); } },
  }), { code: "DEADLINE_EXCEEDED" });
  assert.equal(rpcSignal.aborted, true);
});

test("raw_run drain remains cancellable after the script body has returned", async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers();
  let rpcSignal;
  const running = run('page.click("submit"); return "done";', {
    signal: controller.signal,
    methods: { click: (_args, signal) => { rpcSignal = signal; started.resolve(); return new Promise(() => {}); } },
  });
  const checked = assert.rejects(running, { code: "CANCELLED" });
  await started.promise;
  await delay(40);
  assert.equal(rpcSignal.aborted, false);
  controller.abort();
  await checked;
  assert.equal(rpcSignal.aborted, true);
});

test("raw_run stops timers and promise continuations from issuing new calls while draining", async () => {
  const started = Promise.withResolvers();
  const released = Promise.withResolvers();
  const calls = [];
  const running = run('page.text().then(() => page.click("continuation")); setTimeout(() => page.click("timer"), 40); return "done";', {
    methods: {
      text: () => { calls.push("text"); started.resolve(); return released.promise; },
      click: ([selector]) => { calls.push(selector); },
    },
  });
  await started.promise;
  await delay(90);
  assert.deepEqual(calls, ["text"]);
  released.resolve("read");
  assert.equal((await running).value, "done");
  await delay(40);
  assert.deepEqual(calls, ["text"]);
});
