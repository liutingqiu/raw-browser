import { Worker } from "node:worker_threads";

/** Execute trusted code outside the MCP event loop; terminate on any terminal result. */
export function runIsolatedPageScript(code, { tabId, methods, timeoutMs, signal, maxLogChars = 100_000 }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error("raw_run cancelled"), { code: "CANCELLED" }));
      return;
    }
    const controller = new AbortController();
    const worker = new Worker(new URL("./page-script-worker.mjs", import.meta.url), {
      stdout: true, stderr: true,
      workerData: { code: String(code), tabId, methods: Object.keys(methods), maxLogChars },
      // User --eval/--input-type flags must not leak into a file-based worker.
      execArgv: process.execArgv.filter((arg) => !arg.startsWith("--input-type")),
    });
    // Keep trusted script writes away from the JSON-RPC transport.
    worker.stdout.resume();
    worker.stderr.resume();
    let settled = false;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      controller.abort();
      // Stop CPU loops and unawaited timers before reporting completion.
      worker.terminate().catch(() => {}).finally(() => error ? reject(error) : resolve(result));
    };
    const onAbort = () => finish(Object.assign(new Error("raw_run cancelled"), { code: "CANCELLED" }));
    const timer = setTimeout(() => finish(Object.assign(
      new Error("raw_run exceeded " + timeoutMs + "ms"), { code: "DEADLINE_EXCEEDED" },
    )), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.on("error", (error) => finish(error));
    worker.on("exit", (code) => {
      if (!settled) finish(new Error("raw_run worker exited before returning a result (" + code + ")"));
    });
    worker.on("message", (message) => {
      if (settled) return;
      if (message?.type === "done") { finish(null, { logs: message.logs, value: message.value }); return; }
      if (message?.type === "failed") { finish(new Error(message.error)); return; }
      if (message?.type !== "call") return;
      const method = Object.hasOwn(methods, message.method) ? methods[message.method] : null;
      if (typeof method !== "function" || !Array.isArray(message.args)) {
        finish(new Error("invalid raw_run page operation"));
        return;
      }
      Promise.resolve().then(() => {
        if (settled || controller.signal.aborted) throw new Error("raw_run cancelled before page operation");
        return method(message.args, controller.signal);
      }).then(
        (value) => {
          if (!settled) {
            try { worker.postMessage({ id: message.id, ok: true, value }); }
            catch (error) { finish(error); }
          }
        },
        (error) => {
          if (!settled) {
            try { worker.postMessage({ id: message.id, ok: false, error: String(error?.message ?? error) }); }
            catch (error) { finish(error); }
          }
        },
      );
    });
  });
}
