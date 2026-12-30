/** Trusted script runner. A worker is a deadline boundary, not a sandbox. */
import { parentPort, workerData } from "node:worker_threads";
import { AsyncLocalStorage } from 'node:async_hooks';

let nextId = 0;
let nextCallbackId = 0;
const pending = new Map();
const callbacks = new Map();
const callbackScopes = new Map();
const callbackContext = new AsyncLocalStorage();
let acceptingCalls = true;
const page = { tabId: workerData.tabId };
function encodeArgument(value) {
  if (typeof value === 'function') {
    const id = ++nextCallbackId;
    callbacks.set(id, value);
    return { __rawCallback: id };
  }
  if (Array.isArray(value)) return value.map(encodeArgument);
  if (value && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, encodeArgument(item)]));
  }
  return value;
}
function remoteCall(name, args) {
  return new Promise((resolve, reject) => {
    if (!acceptingCalls) { reject(new Error("raw_run script has already returned")); return; }
    const scope = callbackContext.getStore();
    if (scope && !scope.active) { reject(Object.assign(new Error('raw_run callback scope is no longer available'), { code: 'CANCELLED' })); return; }
    const id = ++nextId;
    pending.set(id, { resolve, reject, scopeId: scope?.id });
    try { parentPort.postMessage({ type: "call", id, method: name, args: encodeArgument(args), scopeId: scope?.id }); }
    catch (error) { pending.delete(id); reject(error); }
  });
}
for (const name of workerData.methods) {
  page[name] = (...args) => {
    // Page predicates run in the page, not in the Node callback channel.
    if (name === 'waitForFunction' && typeof args[0] === 'function') args[0] = `(${args[0].toString()})()`;
    return remoteCall(name, args);
  };
}
if (workerData.methods.includes('frameResolve') && workerData.methods.includes('frameOperation')) {
  page.frame = (scope) => {
    // Resolve once at selection time; later methods must keep the original URL
    // rather than silently selecting a newly navigated document with this ID.
    const descriptor = remoteCall('frameResolve', [scope]).then((value) => {
      if (!value || typeof value.id !== 'string' || typeof value.url !== 'string' ||
        (value.loaderId !== undefined && typeof value.loaderId !== 'string')) throw new Error('invalid raw_run frame descriptor');
      return Object.freeze({ id: value.id, url: value.url, ...(value.loaderId === undefined ? {} : { loaderId: value.loaderId }) });
    });
    return Object.freeze(Object.fromEntries(
      ['snapshot', 'snapshotData', 'text', 'html', 'eval', 'click', 'fill', 'scrollContainer', 'readTable']
        .map((method) => [method, async (...args) => remoteCall('frameOperation', [await descriptor, method, args])]),
    ));
  };
}
Object.freeze(page);
parentPort.on("message", async (message) => {
  if (message?.type === 'callback-cancel') {
    const scope = callbackScopes.get(message.scopeId);
    if (scope) scope.active = false;
    callbackScopes.delete(message.scopeId);
    for (const [id, entry] of pending) {
      if (entry.scopeId !== message.scopeId) continue;
      pending.delete(id);
      entry.reject(Object.assign(new Error('raw_run callback scope is no longer available'), { code: 'CANCELLED' }));
    }
    return;
  }
  if (message?.type === 'callback') {
    const callback = callbacks.get(message.callbackId);
    const scope = { id: message.scopeId, active: true };
    callbackScopes.set(scope.id, scope);
    try {
      if (!acceptingCalls || !callback) throw new Error('raw_run callback is no longer available');
      const value = await callbackContext.run(scope, () => callback(...message.args));
      parentPort.postMessage({ type: 'callback-result', id: message.id, ok: true, value });
    } catch (error) {
      parentPort.postMessage({ type: 'callback-result', id: message.id, ok: false, error: String(error?.message ?? error) });
    }
    return;
  }
  const entry = pending.get(message?.id);
  if (!entry) return;
  pending.delete(message.id);
  if (message.ok) entry.resolve(message.value);
  else entry.reject(Object.assign(new Error(message.error || "page operation failed"), message.errorCode ? { code: message.errorCode } : {}));
});
const logs = [];
let logChars = 0;
const format = (value) => {
  if (typeof value === "string") return value;
  try { return JSON.stringify(value) ?? String(value); } catch { return String(value); }
};
const log = (...args) => {
  if (logChars >= workerData.maxLogChars) return;
  const text = args.map(format).join(" ").slice(0, workerData.maxLogChars - logChars);
  logs.push(text);
  logChars += text.length + 1;
};
const consoleProxy = Object.freeze({ log, info: log, warn: log, error: log });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
const unhandled = new Map();
process.on("unhandledRejection", (error, promise) => unhandled.set(promise, error));
process.on("rejectionHandled", (promise) => unhandled.delete(promise));
try {
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const value = await new AsyncFunction("page", "sleep", "console", workerData.code)(page, sleep, consoleProxy);
  acceptingCalls = false;
  // Let already-rejected promises report unhandled rejections before success.
  // Calls whose replies have not arrived remain visible in pendingIds even if
  // the parent has already received their terminal browser result.
  await new Promise((resolve) => setImmediate(resolve));
  if (unhandled.size > 0) throw unhandled.values().next().value;
  parentPort.postMessage({ type: "done", logs, value, pendingIds: [...pending.keys()] });
} catch (error) {
  acceptingCalls = false;
  parentPort.postMessage({ type: "failed", error: String(error?.message ?? error) });
}
