import crypto from "node:crypto";
import fs from "node:fs";

const phases = new Set(["queued", "target", "running", "transport-start", "transport-end", "cancel-requested", "completed", "layer"]);
const layers = new Set(["bridge", "host", "extension"]);
const transports = new Set(["command", "http", "ws"]);
const codes = new Set(["OK", "FAILED", "CANCELLED", "DEADLINE_EXCEEDED", "PROFILE_NOT_FOUND", "PROFILE_AMBIGUOUS", "PROFILE_MISMATCH", "PROFILE_NOT_READY", "BRIDGE_RESTARTED", "PROTOCOL_UNSUPPORTED", "CAPABILITY_UNSUPPORTED", "SIDE_EFFECT_UNKNOWN"]);
const hash = (value) => typeof value === "string" && value ? crypto.createHash("sha256").update(value).digest("hex").slice(0, 16) : undefined;

export function traceResultCode(text, failed) {
  if (!failed) return "OK";
  for (const code of codes) if (code !== "OK" && code !== "FAILED" && String(text).includes(code)) return code;
  return /cancelled/i.test(String(text)) ? "CANCELLED" : /timed? ?out|exceeded/i.test(String(text)) ? "DEADLINE_EXCEEDED" : "FAILED";
}

/** Opt-in local metadata only. Never serialize arguments, results or errors. */
export function createTraceWriter(file, { warn = () => {}, durations = process.env.RAW_TRACE_DURATIONS !== "0",
  maxPendingRecords = 512, io = fs.promises } = {}) {
  let disabled = !file, failed = false, active = false;
  const queue = [], waiters = new Set();
  const limit = Number.isInteger(maxPendingRecords) && maxPendingRecords > 0 ? Math.min(maxPendingRecords, 4096) : 512;
  const warning = (message) => { try { warn(message); } catch { /* diagnostics never change results */ } };
  const settle = () => { if (!active && !queue.length) { for (const done of waiters) done(!failed); waiters.clear(); } };
  async function pump() {
    if (active) return;
    active = true;
    let handle;
    try {
      // No synchronous filesystem I/O on the deadline/cancellation event loop.
      // Windows has no O_NOFOLLOW; reject a pre-existing link before opening.
      // Parent directories and same-user replacement races remain trusted.
      try {
        if ((await io.lstat(file)).isSymbolicLink()) throw new Error("unsafe trace destination");
      } catch (error) { if (error?.code !== "ENOENT") throw error; }
      handle = await io.open(file, fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_WRONLY |
        (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0), 0o600);
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || (process.platform !== "win32" &&
          ((stat.mode & 0o077) || stat.uid !== process.getuid()))) throw new Error("unsafe trace destination");
      while (queue.length) { await handle.writeFile(queue[0]); queue.shift(); }
    } catch {
      disabled = failed = true; queue.length = 0;
      warning("Raw metadata tracing disabled: use a private, writable regular file. Browser results are unaffected.");
    } finally {
      try { await handle?.close(); } catch { failed = disabled = true; warning("Raw metadata tracing disabled: closing the diagnostic file failed."); }
      active = false;
      if (queue.length) void pump(); else settle();
    }
  }
  return {
    flush(timeoutMs = 250) {
      if (!active && !queue.length) return Promise.resolve(!failed);
      return new Promise((resolve) => {
        const done = (ok) => { clearTimeout(timer); waiters.delete(done); resolve(ok); };
        const timer = setTimeout(() => {
          warning("Raw metadata trace flush timed out; diagnostics may be incomplete. Browser results are unaffected.");
          done(false);
        }, Math.max(1, Math.min(Number(timeoutMs) || 250, 5000)));
        waiters.add(done);
      });
    },
    start(tool, sessionId) {
      if (disabled) return { id: undefined, timings: false, event() {}, layer() {} };
      const traceId = crypto.randomUUID();
      const started = performance.now();
      const safeTool = typeof tool === "string" && /^raw_[a-z_]{1,32}$/.test(tool) ? tool : "unknown";
      const trace = { id: traceId, timings: Boolean(durations), layer(fields) {
        if (fields?.traceId === traceId) trace.event("layer", fields);
      }, event(phase, fields = {}) {
        if (disabled || !phases.has(phase)) return;
        if (phase === "layer" && (!layers.has(fields.layer) || !transports.has(fields.transport))) return;
        const record = { version: 1, time: new Date().toISOString(), traceId, session: hash(sessionId), tool: safeTool,
          phase, elapsedMs: Math.round((performance.now() - started) * 1000) / 1000 };
        if (fields.browser === "chrome" || fields.browser === "edge") record.browser = fields.browser;
        if (fields.profileId) record.profile = hash(fields.profileId);
        if (fields.bridgeEpoch) record.epoch = hash(fields.bridgeEpoch);
        if (codes.has(fields.code)) record.code = fields.code;
        if (typeof fields.sideEffectUnknown === "boolean") record.sideEffectUnknown = fields.sideEffectUnknown;
        if (phase === "layer") { record.layer = fields.layer; record.transport = fields.transport; }
        if (durations && Number.isFinite(fields.durationMs) && fields.durationMs >= 0 && fields.durationMs <= 3_600_000) record.durationMs = Math.round(fields.durationMs * 1000) / 1000;
        if (queue.length >= limit) {
          failed = disabled = true;
          warning("Raw metadata tracing disabled: diagnostic queue limit reached; subsequent records were dropped. Browser results are unaffected.");
          return;
        }
        queue.push(JSON.stringify(record) + "\n");
        void pump();
      } };
      return trace;
    },
  };
}

/** Private builtin CLI side channel, kept separate from business stdout. */
export function consumeTraceDiagnostics(stderr, trace) {
  return String(stderr || "").split("\n").filter((line) => {
    if (!line.startsWith("RAW_TRACE_META ")) return true;
    if (line.length <= 1024) {
      try { trace?.layer(JSON.parse(line.slice("RAW_TRACE_META ".length))); } catch { /* diagnostics never affect the tool result */ }
    }
    return false;
  }).join("\n");
}
