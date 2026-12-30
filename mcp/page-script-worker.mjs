/** Trusted script runner. A worker is a deadline boundary, not a sandbox. */
import { parentPort, workerData } from "node:worker_threads";

let nextId = 0;
const pending = new Map();
let acceptingCalls = true;
const page = { tabId: workerData.tabId };
for (const name of workerData.methods) {
  page[name] = (...args) => new Promise((resolve, reject) => {
    if (!acceptingCalls) { reject(new Error("raw_run script has already returned")); return; }
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    try { parentPort.postMessage({ type: "call", id, method: name, args }); }
    catch (error) { pending.delete(id); reject(error); }
  });
}
Object.freeze(page);
parentPort.on("message", (message) => {
  const entry = pending.get(message?.id);
  if (!entry) return;
  pending.delete(message.id);
  if (message.ok) entry.resolve(message.value);
  else entry.reject(new Error(message.error || "page operation failed"));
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
