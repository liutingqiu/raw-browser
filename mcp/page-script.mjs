import { Worker } from "node:worker_threads";

/** Execute trusted code outside the MCP event loop; drain issued calls after the script returns. */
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
    let returned;
    let termination;
    const calls = new Map();
    const callbacks = new Map();
    const callbackScopes = new Map();
    let nextCallbackId = 0;
    const cancelled = (message = 'raw_run callback scope is no longer available') => Object.assign(new Error(message), { code: 'CANCELLED' });
    const stopWorker = () => termination ??= worker.terminate().catch(() => {});
    const revokeScope = (id) => {
      const scope = callbackScopes.get(id);
      if (!scope) return;
      callbackScopes.delete(id);
      scope.owner.scopes.delete(id);
      scope.controller.abort();
      const callback = callbacks.get(id);
      callbacks.delete(id);
      callback?.reject(cancelled());
      if (!settled && !returned) {
        try { worker.postMessage({ type: 'callback-cancel', scopeId: id }); }
        catch (error) { finish(error); }
      }
    };
    const closeCall = (call) => {
      call.parentSignal.removeEventListener('abort', call.abort);
      for (const id of [...call.scopes]) revokeScope(id);
      call.controller.abort();
    };
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      controller.abort();
      for (const callback of callbacks.values()) callback.reject(error ?? new Error('raw_run finished before callback completion'));
      callbacks.clear();
      // Stop CPU loops and unawaited timers before reporting completion.
      stopWorker().finally(() => error ? reject(error) : resolve(result));
    };
    const drain = () => {
      if (settled || !returned) return;
      let waiting = false;
      for (const id of returned.pendingIds) {
        const call = calls.get(id);
        if (call.status === "rejected") { finish(call.error); return; }
        if (call.status === "pending") waiting = true;
      }
      if (!waiting) finish(null, { logs: returned.logs, value: returned.value });
    };
    const onAbort = () => finish(Object.assign(new Error("raw_run cancelled"), { code: "CANCELLED" }));
    const timer = setTimeout(() => finish(Object.assign(
      new Error("raw_run exceeded " + timeoutMs + "ms"), { code: "DEADLINE_EXCEEDED" },
    )), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.on("error", (error) => finish(error));
    worker.on("exit", (code) => {
      if (!settled && !returned) finish(new Error("raw_run worker exited before returning a result (" + code + ")"));
    });
    worker.on("message", (message) => {
      if (settled || returned) return;
      if (message?.type === 'callback-result') {
        const callback = callbacks.get(message.id);
        if (!callback) return;
        callbacks.delete(message.id);
        message.ok ? callback.resolve(message.value) : callback.reject(new Error(message.error || 'page callback failed'));
        return;
      }
      if (message?.type === "done") {
        if (!Array.isArray(message.pendingIds) || message.pendingIds.some((id) => !calls.has(id))) {
          finish(new Error("invalid raw_run pending page operations"));
          return;
        }
        returned = message;
        // Close script ingress immediately, but keep the original deadline and
        // abort listener while accepted browser operations reach a result.
        stopWorker();
        drain();
        return;
      }
      if (message?.type === "failed") { finish(new Error(message.error)); return; }
      if (message?.type !== "call") return;
      const method = Object.hasOwn(methods, message.method) ? methods[message.method] : null;
      if (typeof method !== "function" || !Array.isArray(message.args)) {
        finish(new Error("invalid raw_run page operation"));
        return;
      }
      const scopeId = message.scopeId;
      const parentScope = scopeId == null ? null : callbackScopes.get(scopeId);
      const parentSignal = parentScope?.controller.signal ?? controller.signal;
      const call = { status: "pending", controller: new AbortController(), parentSignal, scopes: new Set() };
      call.abort = () => call.controller.abort();
      parentSignal.addEventListener('abort', call.abort, { once: true });
      if (parentSignal.aborted) call.abort();
      calls.set(message.id, call);
      let onCallAbort;
      const operation = Promise.resolve().then(() => {
        if (settled || call.controller.signal.aborted || (scopeId != null && (!parentScope || !callbackScopes.has(scopeId)))) {
          throw cancelled('raw_run cancelled before page operation');
        }
        const decode = (value) => {
          if (Array.isArray(value)) return value.map(decode);
          if (value && Object.getPrototypeOf(value) === Object.prototype) {
            if (Object.keys(value).length === 1 && Number.isInteger(value.__rawCallback) && value.__rawCallback > 0) {
              return (...args) => new Promise((resolve, reject) => {
                if (settled || returned || call.status !== 'pending' || call.controller.signal.aborted) { reject(cancelled()); return; }
                const id = ++nextCallbackId;
                callbackScopes.set(id, { owner: call, controller: new AbortController() });
                call.scopes.add(id);
                callbacks.set(id, { resolve, reject });
                try { worker.postMessage({ type: 'callback', id, scopeId: id, callbackId: value.__rawCallback, args }); }
                catch (error) { revokeScope(id); reject(error); }
              });
            }
            return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, decode(item)]));
          }
          return value;
        };
        return method(decode(message.args), call.controller.signal);
      });
      const aborted = new Promise((_resolve, reject) => {
        onCallAbort = () => reject(cancelled('raw_run page operation was cancelled'));
        call.controller.signal.addEventListener('abort', onCallAbort, { once: true });
        if (call.controller.signal.aborted) onCallAbort();
      });
      Promise.race([operation, aborted]).then(
        (value) => {
          call.status = "fulfilled";
          call.controller.signal.removeEventListener('abort', onCallAbort);
          closeCall(call);
          if (!settled && !returned) {
            try { worker.postMessage({ id: message.id, ok: true, value }); }
            catch (error) { finish(error); }
          }
          drain();
        },
        (error) => {
          call.status = "rejected";
          call.error = error instanceof Error ? error : new Error(String(error?.message ?? error));
          call.controller.signal.removeEventListener('abort', onCallAbort);
          closeCall(call);
          if (!settled && !returned) {
            try { worker.postMessage({ id: message.id, ok: false, error: String(error?.message ?? error), errorCode: error?.code }); }
            catch (error) { finish(error); }
          }
          drain();
        },
      );
    });
  });
}
