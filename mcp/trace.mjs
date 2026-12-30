import crypto from "node:crypto";
import fs from "node:fs";

const phases = new Set(["queued", "target", "running", "transport-start", "transport-end", "cancel-requested", "completed"]);
const codes = new Set(["OK", "FAILED", "CANCELLED", "DEADLINE_EXCEEDED", "PROFILE_NOT_FOUND", "PROFILE_AMBIGUOUS", "PROFILE_MISMATCH", "PROFILE_NOT_READY", "BRIDGE_RESTARTED", "PROTOCOL_UNSUPPORTED", "CAPABILITY_UNSUPPORTED", "SIDE_EFFECT_UNKNOWN"]);
const hash = (value) => typeof value === "string" && value ? crypto.createHash("sha256").update(value).digest("hex").slice(0, 16) : undefined;

export function traceResultCode(text, failed) {
  if (!failed) return "OK";
  for (const code of codes) if (code !== "OK" && code !== "FAILED" && String(text).includes(code)) return code;
  return /cancelled/i.test(String(text)) ? "CANCELLED" : /timed? ?out|exceeded/i.test(String(text)) ? "DEADLINE_EXCEEDED" : "FAILED";
}

/** Opt-in local metadata only. Never serialize arguments, results or errors. */
export function createTraceWriter(file, { warn = () => {} } = {}) {
  let disabled = !file;
  return {
    start(tool, sessionId) {
      if (disabled) return { id: undefined, event() {} };
      const traceId = crypto.randomUUID();
      const started = performance.now();
      const safeTool = typeof tool === "string" && /^raw_[a-z_]{1,32}$/.test(tool) ? tool : "unknown";
      return { id: traceId, event(phase, fields = {}) {
        if (disabled || !phases.has(phase)) return;
        const record = { version: 1, time: new Date().toISOString(), traceId, session: hash(sessionId), tool: safeTool,
          phase, elapsedMs: Math.round((performance.now() - started) * 1000) / 1000 };
        if (fields.browser === "chrome" || fields.browser === "edge") record.browser = fields.browser;
        if (fields.profileId) record.profile = hash(fields.profileId);
        if (fields.bridgeEpoch) record.epoch = hash(fields.bridgeEpoch);
        if (codes.has(fields.code)) record.code = fields.code;
        if (typeof fields.sideEffectUnknown === "boolean") record.sideEffectUnknown = fields.sideEffectUnknown;
        if (Number.isFinite(fields.durationMs) && fields.durationMs >= 0) record.durationMs = Math.round(fields.durationMs * 1000) / 1000;
        let fd;
        try {
          fd = fs.openSync(file, fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0), 0o600);
          const stat = fs.fstatSync(fd);
          if (!stat.isFile() || stat.nlink !== 1 || (process.platform !== "win32" && ((stat.mode & 0o077) || stat.uid !== process.getuid()))) throw new Error("unsafe trace destination");
          fs.writeSync(fd, JSON.stringify(record) + "\n");
        } catch {
          disabled = true;
          warn("Raw metadata tracing disabled: use a private, writable regular file. Browser results are unaffected.");
        } finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* diagnostics must not change a browser result */ } } }
      } };
    },
  };
}
