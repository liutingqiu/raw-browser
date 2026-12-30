import { test } from "node:test";
import assert from "node:assert/strict";
import { runIsolatedPageScript } from "../mcp/page-script.mjs";

const run = (code, opts = {}) => runIsolatedPageScript(code, { tabId: "42", methods: {}, timeoutMs: 2_000, ...opts });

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
