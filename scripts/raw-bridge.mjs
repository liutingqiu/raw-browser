#!/usr/bin/env node
/**
 * raw-bridge - drive your own browser from any shell, without starting a full
 * agent session.
 *
 * The Edge extension bridge already speaks CDP on 127.0.0.1:9333 and the
 * extension exposes its own extension-only surfaces on top of it. This script
 * is a thin, dependency-free client for both, so any session, script or human
 * reaches the same logged-in browser the raw agent uses.
 *
 *   node raw-bridge.mjs status
 *   node raw-bridge.mjs tabs
 *   node raw-bridge.mjs goto 123 https://example.com
 *   node raw-bridge.mjs eval 123 "document.title"
 *   node raw-bridge.mjs snapshot 123
 *   node raw-bridge.mjs cookies example.com
 *   node raw-bridge.mjs call Raw.proxyGet
 *
 * Every command prints JSON, so a caller can parse it instead of scraping
 * prose. Exit code is 0 on success and 1 on any failure.
 *
 * Also exportable in-process via `createBridgeClient()` with persistent HTTP
 * keep-alive and pooled WebSocket connections for high-throughput MCP dispatch.
 *
 * Note: `cookies` and `eval` return whatever the page holds, which can include
 * live session material. That is the point of the tool, but treat the output
 * as a secret when you redirect it anywhere.
 */
import fs from "node:fs";
import nodeHttp from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AsyncLocalStorage } from "node:async_hooks";

const TRACE_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
function traceContext(trace) {
  return trace && typeof trace.id === "string" && TRACE_ID.test(trace.id) && typeof trace.onLayer === "function"
    ? { id: trace.id, timings: trace.timings === true, onLayer: trace.onLayer } : undefined;
}
function emitTrace(trace, layer, transport, durationMs) {
  if (!trace) return;
  const fields = { traceId: trace.id, layer, transport };
  if (trace.timings && Number.isFinite(durationMs) && durationMs >= 0 && durationMs <= 3_600_000) fields.durationMs = durationMs;
  try { trace.onLayer(fields); } catch { /* diagnostics never alter browser results */ }
}
function remoteTrace(trace, metadata, transport) {
  if (!trace || metadata?.traceId !== trace.id) return;
  emitTrace(trace, "host", transport, metadata.hostMs);
  if (metadata.extensionObserved === true) emitTrace(trace, "extension", transport, metadata.extensionMs);
}

const DEFAULT_TIMEOUT_MS = Number(process.env.RAW_BRIDGE_TIMEOUT_MS ?? 45_000);
const DEFAULT_IDLE_TIMEOUT_MS = Number(process.env.RAW_BRIDGE_IDLE_MS ?? 120_000);
const DEFAULT_CONNECT_TIMEOUT_MS = Number(process.env.RAW_BRIDGE_CONNECT_TIMEOUT_MS ?? 15_000);

const isChromeTarget = process.argv.includes("--chrome") ||
  stringEq(process.env.RAW_BRIDGE_BROWSER, "chrome");
function stringEq(a, b) { return typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase(); }

/* ------------------------------------------------------------------ *
 * stat-driven JSON & PID caches for config / session resolution
 *
 * Tradeoff note: internal writers use temp-file + atomic rename (new inode).
 * On filesystems where ino === 0n (FAT32/SMB) we bypass the cache to avoid
 * false hits on same-length in-place overwrites within one coarse mtime tick.
 * ------------------------------------------------------------------ */

const jsonFileCache = new Map();
const pidAliveCache = new Map();
const PID_CACHE_TTL_MS = 200;

function statFileKey(file) {
  try {
    const st = fs.statSync(file, { bigint: true });
    return { ino: st.ino, size: st.size, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs };
  } catch {
    return null;
  }
}

function sameStatKey(a, b) {
  return a && b && a.ino !== 0n && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function readJsonCached(file) {
  const resolved = path.resolve(file);
  const st = statFileKey(resolved);
  if (!st) {
    jsonFileCache.delete(resolved);
    return { ok: false, data: null };
  }
  if (st.ino !== 0n) {
    const cached = jsonFileCache.get(resolved);
    if (cached && sameStatKey(cached.stat, st)) return { ok: true, data: cached.data };
  }
  try {
    const data = JSON.parse(fs.readFileSync(resolved, "utf8").replace(/^\ufeff/, ""));
    if (st.ino !== 0n) jsonFileCache.set(resolved, { stat: st, data });
    else jsonFileCache.delete(resolved);
    return { ok: true, data };
  } catch {
    jsonFileCache.delete(resolved);
    return { ok: false, data: null };
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  const now = Date.now();
  const cached = pidAliveCache.get(pid);
  if (cached && now - cached.at < PID_CACHE_TTL_MS) return cached.alive;
  let alive;
  try {
    process.kill(pid, 0);
    alive = true;
  } catch (error) {
    alive = error?.code === "EPERM";
  }
  pidAliveCache.set(pid, { alive, at: now });
  if (pidAliveCache.size > 128) {
    for (const [k, v] of pidAliveCache) {
      if (now - v.at >= PID_CACHE_TTL_MS) pidAliveCache.delete(k);
    }
  }
  return alive;
}

function readConfiguredAccount(rawHome, browserKind, env = process.env) {
  const envAccount = typeof env.RAW_BROWSER_ACCOUNT === "string" ? env.RAW_BROWSER_ACCOUNT.trim() : "";
  if (envAccount) return envAccount;
  const file = path.join(rawHome, "browser-profiles", "current.json");
  const { ok, data: current } = readJsonCached(file);
  if (!ok || !current) return "";
  const mode = typeof current?.mode === "string" ? current.mode.toLowerCase() : "";
  const modeBrowser =
    mode === "chrome-extension" ? "chrome"
    : mode === "edge-extension" ? "edge"
    : mode === "extension" ? (stringEq(current?.browser, "chrome") ? "chrome" : "edge")
    : "";
  if (modeBrowser && modeBrowser !== browserKind) return "";
  if (typeof current?.account === "string" && current.account.trim()) {
    return current.account.trim();
  }
  return "";
}

function readLiveSessions(rawHome, browserKind) {
  const file = path.join(rawHome, `${browserKind}-sessions.json`);
  const { ok, data: parsed } = readJsonCached(file);
  if (!ok || !parsed) return [];
  return (Array.isArray(parsed.sessions) ? parsed.sessions : []).filter(
    (session) =>
      Number.isInteger(session?.pid) &&
      Number.isInteger(session?.port) &&
      session.port >= 1 &&
      session.port <= 65535 &&
      pidAlive(session.pid),
  );
}

function targetError(code, message) {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

/** Validate native-host hello identity before any browser command is sent. */
export function validateBridgeTarget(target, version) {
  const actualProfile = version?.["Raw-Profile-Id"] ?? "";
  const actualEpoch = version?.["Raw-Bridge-Epoch"] ?? "";
  const strict = Boolean(target.profileId || target.requestedAccount);
  if (strict && (!version?.["Raw-Extension-Version"] || version?.["Raw-Ready"] === false)) {
    throw targetError("PROFILE_NOT_READY", "the selected profile has not completed its extension handshake");
  }
  if (target.profileId && actualProfile !== target.profileId) {
    throw targetError(actualProfile ? "PROFILE_MISMATCH" : "PROFILE_NOT_READY",
      "the connected bridge does not identify the selected profile; reconnect that profile before retrying");
  }
  if (!target.profileId && target.requestedAccount &&
      target.requestedAccount !== actualProfile && !stringEq(target.requestedAccount, version?.["Raw-Account"])) {
    throw targetError("PROFILE_MISMATCH", "the connected bridge does not identify the selected account");
  }
  // Older hosts have no epoch field. Identity checks still apply to those hosts.
  if (target.bridgeEpoch && target.bridgeEpoch !== actualEpoch) {
    throw targetError("BRIDGE_RESTARTED", "the selected bridge restarted; resolve its target again before retrying");
  }
  return Object.freeze({
    ...target,
    ...(actualProfile ? { profileId: actualProfile } : {}),
    ...(actualEpoch ? { bridgeEpoch: actualEpoch } : {}),
  });
}

/** A successful legacy handshake alone cannot promise draft arbitration. */
export function hasManagedDraft(version) {
  const capabilities = version?.['Raw-Capabilities'];
  return version?.['Raw-Ready'] === true && version['Raw-Maintenance'] !== true &&
    version['Raw-Extension-Protocol'] === '1' && Array.isArray(capabilities) &&
    ['client-lifecycle-v1','managed-draft-v1'].every(item => capabilities.includes(item)) &&
    ['Raw-Profile-Id','Raw-Bridge-Epoch','Raw-Extension-Version'].every(key =>
      typeof version[key] === 'string' && version[key].trim() !== '');
}

export function resolveBridgeConfig({
  browser = isChromeTarget ? "chrome" : "edge",
  env = process.env,
} = {}) {
  const isChrome = stringEq(browser, "chrome");
  const browserKind = isChrome ? "chrome" : "edge";
  const defaultPort = isChrome ? 9334 : 9333;
  const rawHome = env.RAW_HOME || path.join(os.homedir(), ".raw");
  const configPath = env.RAW_BRIDGE_CONFIG || path.join(rawHome, `${browserKind}-bridge.json`);

  const { ok, data: parsed } = readJsonCached(configPath);
  if (!ok || !parsed || typeof parsed !== "object") {
    throw new Error(
      `no bridge config at ${configPath}. Install the extension bridge first (see scripts/install-edge-bridge.mjs).`,
    );
  }
  if (typeof parsed.token !== "string" || parsed.token.length === 0) {
    throw new Error(`bridge config at ${configPath} has no token`);
  }
  const fallbackPort = Number(parsed.port) || defaultPort;

  const configuredPort = env.RAW_BROWSER_PORT;
  let explicitPort;
  if (configuredPort !== undefined && String(configuredPort).trim() !== "") {
    const port = Number(configuredPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`invalid RAW_BROWSER_PORT "${configuredPort}" (expected 1-65535)`);
    }
    explicitPort = port;
  }

  const sessions = readLiveSessions(rawHome, browserKind);
  const wanted = readConfiguredAccount(rawHome, browserKind, env);
  const candidates = wanted
    ? sessions.filter((session) => session.profileId === wanted || stringEq(session.email, wanted))
    : explicitPort === undefined ? sessions : sessions.filter((session) => session.port === explicitPort);
  if (wanted && candidates.length === 0) {
    throw targetError("PROFILE_NOT_FOUND", "the selected browser account/profile is not connected; select a connected profile before retrying");
  }
  if (candidates.length > 1) {
    throw targetError("PROFILE_AMBIGUOUS", "several connected profiles match; select a unique profile id or port");
  }
  if (candidates.length === 1) {
    const selected = candidates[0];
    if (explicitPort !== undefined && selected.port !== explicitPort) {
      throw targetError("PROFILE_MISMATCH", "RAW_BROWSER_PORT does not belong to the selected browser account/profile");
    }
    const token =
      typeof selected.token === "string" && selected.token.length > 0 ? selected.token : parsed.token;
    return {
      token,
      port: selected.port,
      browser: browserKind,
      configPath,
      profileId: selected.profileId ?? "",
      email: selected.email ?? "",
      ...(selected.bridgeEpoch ? { bridgeEpoch: selected.bridgeEpoch } : {}),
      ...(wanted ? { requestedAccount: wanted } : {}),
    };
  }

  return { token: parsed.token, port: explicitPort ?? fallbackPort, browser: browserKind, configPath };
}

/**
 * Bare host names get https; explicit schemes are left alone. The browser
 * runtime already did this, but the bridge path sent the raw string to
 * Page.navigate, so `raw_goto example.com` failed with "invalid URL".
 */
function normalizeUrl(value) {
  const url = String(value ?? "").trim();
  if (!url) return "about:blank";
  if (url.startsWith("//")) return `https:${url}`;
  // A host:port pair is not a scheme, even though "localhost:" looks like one.
  if (/^[a-z][a-z0-9+.-]*:\d+(?:[/?#]|$)/i.test(url)) return `https://${url}`;
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return url;
  return `https://${url}`;
}

const DIST_HELPERS_PATH = new URL("../dist/page-helpers.js", import.meta.url);
const SRC_HELPERS_PATH = new URL("../src/page-helpers.js", import.meta.url);
export function resolveHelpersPath() {
  return fs.existsSync(DIST_HELPERS_PATH) ? DIST_HELPERS_PATH : SRC_HELPERS_PATH;
}
let cachedHelpersSource = null;
function getHelpersSource() {
  if (cachedHelpersSource === null) {
    cachedHelpersSource = fs.readFileSync(resolveHelpersPath(), "utf8");
  }
  return cachedHelpersSource;
}
function extractHelpersVersion(source) {
  const match = /\bHELPERS_VER\s*=\s*(['"])([^'"]+)\1/.exec(source);
  if (!match) throw new Error("page-helpers.js is missing HELPERS_VER sentinel");
  return match[2];
}
export const PAGE_HELPERS_VERSION = extractHelpersVersion(getHelpersSource());

/* Minimal key table: enough for form submission and navigation, not a full IME. */
const KEY_NAMES = {
  enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  return: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", vk: 9 },
  escape: { key: "Escape", code: "Escape", vk: 27 },
  esc: { key: "Escape", code: "Escape", vk: 27 },
  backspace: { key: "Backspace", code: "Backspace", vk: 8 },
  delete: { key: "Delete", code: "Delete", vk: 46 },
  del: { key: "Delete", code: "Delete", vk: 46 },
  space: { key: " ", code: "Space", vk: 32, text: " " },
  arrowup: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
  up: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
  down: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  left: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
  right: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
  home: { key: "Home", code: "Home", vk: 36 },
  end: { key: "End", code: "End", vk: 35 },
  pageup: { key: "PageUp", code: "PageUp", vk: 33 },
  pgup: { key: "PageUp", code: "PageUp", vk: 33 },
  pagedown: { key: "PageDown", code: "PageDown", vk: 34 },
  pgdn: { key: "PageDown", code: "PageDown", vk: 34 },
};
const MODIFIER_BITS = { alt: 1, option: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, command: 4, shift: 8 };

function keySpec(chord) {
  const raw = String(chord ?? "");
  const parts = (raw === "+" ? ["+"] : raw.split("+")).map((part) => part.trim()).filter(Boolean);
  const token = parts.pop() ?? "";
  let modifiers = 0;
  for (const part of parts) modifiers |= MODIFIER_BITS[part.toLowerCase()] ?? 0;
  const named = KEY_NAMES[token.toLowerCase()];
  if (named) {
    return { ...named, modifiers, text: (modifiers & 7) === 0 ? named.text : undefined };
  }
  if (/^[a-z]$/i.test(token)) {
    const lower = token.toLowerCase();
    const shift = (modifiers & 8) !== 0;
    const key = shift ? lower.toUpperCase() : lower;
    return {
      key,
      code: `Key${lower.toUpperCase()}`,
      vk: lower.toUpperCase().charCodeAt(0),
      modifiers,
      text: (modifiers & 7) === 0 ? key : undefined,
    };
  }
  if (/^[0-9]$/.test(token)) {
    return { key: token, code: `Digit${token}`, vk: token.charCodeAt(0), modifiers, text: (modifiers & 7) === 0 ? token : undefined };
  }
  throw new Error(`unsupported key "${chord}"`);
}

const TAB_SCOPED = new Set([
  "goto", "eval", "title", "url", "text", "html", "snapshot", "click", "fill",
  "press", "scroll", "select", "screenshot", "cookies", "proxy", "history", "frames", "notify", "page-api",
]);

/** close a WebSocket and wait for the close handshake, so process.exit()
 * does not tear down a libuv handle that is still closing. */
function closeWebSocket(socket) {
  return new Promise((resolve) => {
    if (!socket || socket.readyState === WebSocket.CLOSED) {
      resolve();
      return;
    }
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, 500);
    socket.addEventListener("close", done, { once: true });
    try {
      socket.close();
    } catch {
      done();
    }
  });
}

function makeClosedError(message = "bridge websocket closed", { beforeSend = false } = {}) {
  const err = new Error(message);
  err.code = "WS_CLOSED";
  err.beforeSend = beforeSend;
  return err;
}

/**
 * Create a reusable in-process bridge client with HTTP keep-alive and a
 * persistent WebSocket pool keyed by (port, kind, tabId).
 */
export function createBridgeClient({
  browser: initialBrowser = isChromeTarget ? "chrome" : "edge",
  env = process.env,
  timeoutMs: defaultTimeoutMs = DEFAULT_TIMEOUT_MS,
  connectTimeoutMs: configuredConnectTimeoutMs,
  background: defaultBackground = process.env.RAW_TAB_BACKGROUND === "1",
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  pooling = true,
} = {}) {
  let currentBrowser = stringEq(initialBrowser, "chrome") ? "chrome" : "edge";
  const connectTimeoutMs = Number.isFinite(configuredConnectTimeoutMs) && configuredConnectTimeoutMs > 0
    ? configuredConnectTimeoutMs
    : Math.min(defaultTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS);
  const agent = new nodeHttp.Agent({ keepAlive: Boolean(pooling), maxSockets: 32, keepAliveMsecs: 30_000 });
  const wsPool = new Map();
  const traces = new AsyncLocalStorage();

  let reaper = null;
  if (pooling && idleTimeoutMs > 0) {
    reaper = setInterval(() => {
      const now = Date.now();
      for (const [key, entry] of wsPool) {
        if (entry.inFlight === 0 && now - entry.lastUsedAt >= idleTimeoutMs) {
          wsPool.delete(key);
          void entry.close();
        }
      }
    }, Math.min(30_000, Math.max(2_000, Math.floor(idleTimeoutMs / 2))));
    reaper.unref?.();
  }

  function getConfig(browserOverride, target) {
    if (target) return target;
    const b = browserOverride ? (stringEq(browserOverride, "chrome") ? "chrome" : "edge") : currentBrowser;
    return resolveBridgeConfig({ browser: b, env });
  }

  function bridgeMeta(cfg) {
    const isChrome = cfg.browser === "chrome";
    return {
      bridgeName: isChrome ? "Chrome" : "Edge",
      installHint: `node scripts/install-edge-bridge.mjs --browser ${cfg.browser}`,
    };
  }

  function httpRequest(pathname, init = {}, ctx = {}) {
    const trace = traces.getStore();
    const cfg = getConfig(ctx.browser, ctx.target);
    const { bridgeName, installHint } = bridgeMeta(cfg);
    const reqTimeout = ctx.timeoutMs ?? defaultTimeoutMs;
    const signal = ctx.signal;

    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error("raw command cancelled"));
        return;
      }
      let settled = false;
      const finish = (err, val) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
        if (err) reject(err);
        else resolve(val);
      };

      const req = nodeHttp.request(
        {
          hostname: "127.0.0.1",
          port: cfg.port,
          path: pathname,
          method: init.method ?? "GET",
          agent,
          headers: {
            "X-Raw-Bridge-Token": cfg.token,
            ...(cfg.bridgeEpoch ? { "X-Raw-Bridge-Epoch": cfg.bridgeEpoch } : {}),
            ...(init.headers ?? {}),
            ...(trace ? { "X-Raw-Trace-Id": trace.id, "X-Raw-Trace-Timings": trace.timings ? "1" : "0" } : {}),
          },
        },
        (res) => {
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => {
            remoteTrace(trace, { traceId: res.headers["x-raw-trace-id"],
              hostMs: res.headers["x-raw-host-ms"] === undefined ? undefined : Number(res.headers["x-raw-host-ms"]),
              extensionObserved: res.headers["x-raw-extension-observed"] === "1",
              extensionMs: res.headers["x-raw-extension-ms"] === undefined ? undefined : Number(res.headers["x-raw-extension-ms"]),
            }, "http");
            const text = Buffer.concat(chunks).toString("utf8");
            const status = res.statusCode ?? 0;
            if (status < 200 || status >= 300) {
              finish(new Error(`${pathname} returned ${status}: ${text.slice(0, 200)}`));
              return;
            }
            if (!text) {
              finish(null, null);
              return;
            }
            try {
              finish(null, JSON.parse(text));
            } catch {
              finish(null, text);
            }
          });
          res.on("error", (error) => {
            const cause = error?.code ? ` (${error.code})` : "";
            finish(
              new Error(
                `cannot reach the ${bridgeName} bridge on 127.0.0.1:${cfg.port}${cause}. ` +
                  `Check that the Raw Browser Bridge extension is loaded in ${bridgeName} and its native host is installed — ` +
                  `install with: ${installHint}`,
              ),
            );
          });
        },
      );

      const onAbort = () => {
        try { req.destroy(); } catch { /* ignore */ }
        finish(new Error("raw command cancelled"));
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        try { req.destroy(); } catch { /* ignore */ }
        finish(new Error(`raw command timed out after ${reqTimeout}ms`));
      }, reqTimeout);

      req.on("error", (error) => {
        const cause = error?.code ? ` (${error.code})` : "";
        finish(
          new Error(
            `cannot reach the ${bridgeName} bridge on 127.0.0.1:${cfg.port}${cause}. ` +
              `Check that the Raw Browser Bridge extension is loaded in ${bridgeName} and its native host is installed — ` +
              `install with: ${installHint}`,
          ),
        );
      });
      req.end();
    });
  }

  function openSocket(cfg, kind, tabId, poolKey) {
    const { bridgeName, installHint } = bridgeMeta(cfg);
    const route = kind === "browser"
      ? (cfg.browser === "chrome" ? "/devtools/browser/raw-chrome" : "/devtools/browser/raw-edge")
      : `/devtools/page/${encodeURIComponent(tabId)}`;
    const url = `ws://127.0.0.1:${cfg.port}${route}?token=${encodeURIComponent(cfg.token)}`;
    const socketUrl = cfg.bridgeEpoch ? `${url}&bridgeEpoch=${encodeURIComponent(cfg.bridgeEpoch)}` : url;
    const socket = new WebSocket(socketUrl);
    let counter = 0;
    let closed = false;
    let opened = false;
    const pending = new Map();
    const listeners = new Map();

    const failAllPending = (err) => {
      for (const [id, entry] of pending) {
        pending.delete(id);
        clearTimeout(entry.timer);
        if (entry.cleanupAbort) entry.cleanupAbort();
        entry.reject(err);
      }
    };

    const evictSelf = () => {
      if (poolKey && wsPool.get(poolKey) === channel) {
        wsPool.delete(poolKey);
      }
    };

    let resolveReady;
    let rejectReady;
    const ready = new Promise((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    // Avoid unhandled rejection if a pooled socket errors while idle.
    ready.catch(() => {});

    let connectTimer = setTimeout(() => {
      if (!opened && !closed) {
        const timeoutErr = new Error(
          `the ${bridgeName} bridge on 127.0.0.1:${cfg.port} timed out opening the debugger socket after ${connectTimeoutMs}ms`,
        );
        handleCloseOrError(true, timeoutErr);
        try { socket.close(); } catch { /* ignore */ }
      }
    }, connectTimeoutMs);

    socket.addEventListener("open", () => {
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      opened = true;
      channel.opened = true;
      resolveReady();
    });

    socket.addEventListener("message", (event) => {
      let message;
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (message.method) {
        if (message.method === "Runtime.executionContextsCleared") {
          channel.helpersInstalled = false;
        } else if (message.method === "Page.frameNavigated" && !message.params?.frame?.parentId) {
          channel.helpersInstalled = false;
        }
        for (const listener of listeners.get(message.method) ?? []) {
          try {
            listener(message.params);
          } catch {
            /* one listener must not break the socket */
          }
        }
        return;
      }
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      clearTimeout(entry.timer);
      if (entry.cleanupAbort) entry.cleanupAbort();
      remoteTrace(entry.trace, message.rawTrace, "ws");
      if (message.error) entry.reject(Object.assign(new Error(message.error.message ?? JSON.stringify(message.error)), { cdpCode: message.error.code }));
      else entry.resolve(message.result);
    });

    const handleCloseOrError = (isError, customErr = null) => {
      if (closed) return;
      closed = true;
      channel.closed = true;
      channel.helpersInstalled = false;
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      evictSelf();
      const err = customErr ?? (!opened && isError
        ? new Error(
            `the ${bridgeName} bridge on 127.0.0.1:${cfg.port} refused the debugger socket; ` +
              `reload the extension or reinstall the host: ${installHint}`,
          )
        : makeClosedError());
      if (!opened) rejectReady(err);
      failAllPending(err);
    };

    socket.addEventListener("close", () => handleCloseOrError(false));
    socket.addEventListener("error", () => handleCloseOrError(true));

    const waitReady = (waitTimeoutMs, signal) => {
      if (opened) return Promise.resolve();
      if (signal?.aborted) return Promise.reject(new Error("raw command cancelled"));
      if (closed) return Promise.reject(makeClosedError("bridge websocket closed", { beforeSend: true }));
      return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (signal && onAbort) signal.removeEventListener("abort", onAbort);
          if (err) reject(err);
          else resolve();
        };
        const timer = setTimeout(() => {
          finish(new Error(`debugger socket connect timed out after ${waitTimeoutMs}ms`));
        }, waitTimeoutMs);
        const onAbort = () => finish(new Error("raw command cancelled"));
        if (signal) signal.addEventListener("abort", onAbort, { once: true });
        ready.then(() => finish(null), (err) => finish(err));
      });
    };

    const send = async (method, params = {}, sendTimeoutMs = defaultTimeoutMs, signal = null) => {
      const trace = traces.getStore();
      if (signal?.aborted) throw new Error("raw command cancelled");
      if (closed) throw makeClosedError("bridge websocket closed", { beforeSend: true });
      const effectiveTimeout = Number.isFinite(sendTimeoutMs) && sendTimeoutMs > 0 ? sendTimeoutMs : defaultTimeoutMs;
      const deadline = Date.now() + effectiveTimeout;
      await waitReady(effectiveTimeout, signal);
      if (signal?.aborted) throw new Error("raw command cancelled");
      if (closed || socket.readyState !== WebSocket.OPEN) {
        throw makeClosedError("bridge websocket closed", { beforeSend: true });
      }
      channel.lastUsedAt = Date.now();
      const id = ++counter;
      const cancelRemote = () => {
        if (socket.readyState === WebSocket.OPEN) {
          try { socket.send(JSON.stringify({ method: "Raw.cancelRequest", params: { requestId: id } })); } catch { /* connection may already be gone */ }
        }
      };
      const remaining = Math.max(1, deadline - Date.now());
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (pending.delete(id)) {
            if (cleanupAbort) cleanupAbort();
            cancelRemote();
            reject(new Error(`${method} timed out after ${effectiveTimeout}ms`));
          }
        }, remaining);

        let cleanupAbort = null;
        if (signal) {
          const onAbort = () => {
            if (pending.delete(id)) {
              clearTimeout(timer);
              cancelRemote();
              cleanupAbort?.();
              reject(new Error("raw command cancelled"));
            }
          };
          signal.addEventListener("abort", onAbort, { once: true });
          cleanupAbort = () => signal.removeEventListener("abort", onAbort);
        }

        pending.set(id, { resolve, reject, timer, cleanupAbort, trace });
        try {
          socket.send(JSON.stringify({ id, method, params, timeoutMs: remaining,
            ...(trace ? { traceId: trace.id, traceTimings: trace.timings } : {}) }));
          channel.sent++;
        } catch (error) {
          if (pending.delete(id)) {
            clearTimeout(timer);
            if (cleanupAbort) cleanupAbort();
            reject(makeClosedError(error instanceof Error ? error.message : String(error), { beforeSend: true }));
          }
        }
      });
    };

    const on = (method, listener) => {
      let set = listeners.get(method);
      if (!set) listeners.set(method, (set = new Set()));
      set.add(listener);
      return () => set.delete(listener);
    };

    const channel = {
      socket,
      ready,
      send,
      on,
      opened: false,
      closed: false,
      sent: 0,
      helpersInstalled: false,
      inFlight: 0,
      lastUsedAt: Date.now(),
      close: () => {
        closed = true;
        channel.closed = true;
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
        evictSelf();
        failAllPending(makeClosedError());
        return closeWebSocket(socket);
      },
    };

    return channel;
  }

  function evictChannel(key, channel) {
    if (key && wsPool.get(key) === channel) {
      wsPool.delete(key);
    }
    void channel.close();
  }

  function acquireChannel(kind, tabId, ctx = {}, fresh = false) {
    const cfg = getConfig(ctx.browser, ctx.target);
    const key = channelKey(cfg, kind, tabId);
    if (pooling && !fresh) {
      const existing = wsPool.get(key);
      if (
        existing &&
        !existing.closed &&
        (existing.socket.readyState === WebSocket.OPEN || existing.socket.readyState === WebSocket.CONNECTING)
      ) {
        existing.lastUsedAt = Date.now();
        return { channel: existing, reused: true, key };
      }
      if (existing) {
        wsPool.delete(key);
        void existing.close();
      }
    }
    const channel = openSocket(cfg, kind, tabId, pooling ? key : null);
    if (pooling) wsPool.set(key, channel);
    return { channel, reused: false, key };
  }

  function evictTab(tabId, ctx = {}) {
    try {
      const cfg = getConfig(ctx.browser, ctx.target);
      const key = channelKey(cfg, "page", tabId);
      const entry = wsPool.get(key);
      if (entry) {
        wsPool.delete(key);
        void entry.close();
      }
    } catch {
      /* ignore */
    }
  }

  function channelKey(cfg, kind, tabId) {
    return JSON.stringify([cfg.browser, cfg.port, cfg.profileId ?? "", cfg.bridgeEpoch ?? "", cfg.token, kind, kind === "browser" ? "" : String(tabId)]);
  }

  /** Resolve once, verify hello, then pass the immutable target to run/execute. */
  async function resolveTarget(opts = {}) {
    return traces.run(opts.trace === undefined ? traces.getStore() : traceContext(opts.trace), () => resolveTargetInternal(opts));
  }
  async function resolveTargetInternal(opts = {}) {
    const target = opts.target ?? getConfig(opts.browser);
    if (opts.browser && target.browser !== opts.browser) {
      throw targetError("PROFILE_MISMATCH", "the pinned target belongs to a different browser");
    }
    const version = await httpRequest("/json/version", {}, { ...opts, target });
    return Object.freeze({ ...validateBridgeTarget(target, version), version });
  }

  /** Run an expression, allowing top-level await and returning its value. */
  async function evaluateChannel(channel, expression, ctx = {}) {
    const wrapped = `(async () => { return (${expression}); })()`;
    const run = async (source) => channel.send(
      "Runtime.evaluate",
      {
        expression: source,
        returnByValue: true,
        awaitPromise: true,
        userGesture: true,
      },
      ctx.timeoutMs,
      ctx.signal,
    );
    let result = await run(wrapped);
    // A statement (rather than an expression) only compiles in the raw form.
    if (result?.exceptionDetails && /SyntaxError/.test(result.exceptionDetails.text ?? "")) {
      result = await run(expression);
    }
    if (result?.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "evaluation failed");
    }
    if (result?.result && "unserializableValue" in result.result && result.result.unserializableValue !== undefined) {
      return result.result.unserializableValue;
    }
    return result?.result?.value;
  }

  /** Wait for a load, or for a same-document navigation, instead of sleeping. */
  function waitForLoad(channel, timeoutMs = 15_000, signal = null) {
    let done = false;
    let resolveFn;
    let timer = null;
    let offLoad = () => {};
    let offWithin = () => {};
    const finish = () => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      offLoad();
      offWithin();
      if (signal) signal.removeEventListener("abort", finish);
      resolveFn?.();
    };
    const promise = new Promise((resolve) => {
      resolveFn = resolve;
      if (signal?.aborted) {
        done = true;
        resolve();
        return;
      }
      offLoad = channel.on("Page.loadEventFired", finish);
      offWithin = channel.on("Page.navigatedWithinDocument", finish);
      timer = setTimeout(finish, timeoutMs);
      if (signal) signal.addEventListener("abort", finish, { once: true });
    });
    return { promise, cancel: finish };
  }

  /**
   * Install the same locator/rich-editor engine the runtime uses, stamped with
   * PAGE_HELPERS_VERSION so repeat calls skip re-transmission & recompilation.
   */
  async function ensureHelpers(channel, ctx = {}) {
    const present = await channel.send(
      "Runtime.evaluate",
      {
        expression: `typeof window.__mai !== 'undefined' && window.__mai.contractVersion === 2 && globalThis.__rawHelpersVer === ${JSON.stringify(PAGE_HELPERS_VERSION)}`,
        returnByValue: true,
      },
      ctx.timeoutMs,
      ctx.signal,
    );
    if (present?.result?.value === true) {
      channel.helpersInstalled = true;
      return;
    }
    await channel.send(
      "Runtime.evaluate",
      { expression: getHelpersSource(), returnByValue: true, awaitPromise: true },
      ctx.timeoutMs,
      ctx.signal,
    );
    channel.helpersInstalled = true;
  }

  /**
   * Execute an expression that depends on `window.__mai`.
   * On a warm channel where helpers were already verified/installed, folds the
   * sentinel check and expression into a single CDP round-trip; if the document
   * navigated and dropped the helper sentinel, transparently re-injects once.
   */
  async function evalWithHelpers(channel, bodyExpr, ctx = {}, retried = false) {
    if (!channel.helpersInstalled) {
      const combined = `(() => { ${getHelpersSource()}; return (${bodyExpr}); })()`;
      const result = await channel.send(
        "Runtime.evaluate",
        { expression: combined, returnByValue: true, awaitPromise: true, userGesture: true },
        ctx.timeoutMs,
        ctx.signal,
      );
      if (result?.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "evaluation failed");
      channel.helpersInstalled = true;
      return result?.result?.value;
    }
    const verLiteral = JSON.stringify(PAGE_HELPERS_VERSION);
    const fused = `(() => { if (typeof window.__mai === 'undefined' || window.__mai.contractVersion !== 2 || globalThis.__rawHelpersVer !== ${verLiteral}) return { __rawNeedHelpers: true }; return { __rawOk: true, value: (${bodyExpr}) }; })()`;
    const r = await channel.send(
      "Runtime.evaluate",
      {
        expression: fused,
        returnByValue: true,
        awaitPromise: true,
        userGesture: true,
      },
      ctx.timeoutMs,
      ctx.signal,
    );
    if (r?.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? "evaluation failed");
    }
    const out = r?.result?.value;
    if (out && typeof out === "object" && out.__rawOk === true) {
      return out.value;
    }
    // Document navigated and dropped the helper sentinel (or mock responded directly).
    if (!retried && out && typeof out === "object" && out.__rawNeedHelpers === true) {
      channel.helpersInstalled = false;
      return await evalWithHelpers(channel, bodyExpr, ctx, true);
    }
    return out;
  }

  async function resolveTab(explicit, ctx = {}) {
    if (explicit !== undefined && explicit !== "") return String(explicit);
    const targets = await httpRequest("/json/list", {}, ctx);
    const active = targets.find((target) => target.active) ?? targets[0];
    if (!active) throw new Error("no open tab to work with");
    return String(active.id);
  }

  async function withPage(tabId, fn, ctx = {}, { idempotent = false, replay = true } = {}) {
    const resolvedId = await resolveTab(tabId, ctx);
    const attempt = async (fresh) => {
      const { channel, reused, key } = acquireChannel("page", resolvedId, ctx, fresh);
      channel.inFlight += 1;
      const sentAtStart = channel.sent;
      try {
        return await fn(channel, resolvedId);
      } catch (error) {
        // A subsequent observation may fail *before* its send, even though a
        // previous action already ran. Never replay that compound operation.
        const canRetry = replay && reused && !fresh && error?.code === "WS_CLOSED" &&
          (idempotent || (error.beforeSend === true && channel.sent === sentAtStart));
        if (canRetry) {
          evictChannel(key, channel);
          return await attempt(true);
        }
        throw error;
      } finally {
        channel.inFlight = Math.max(0, channel.inFlight - 1);
        channel.lastUsedAt = Date.now();
        if (!pooling) await channel.close();
      }
    };
    return await attempt(false);
  }

  const READONLY_BROWSER_METHODS = new Set([
    "Target.getTargets",
    "Target.getTargetInfo",
    "Browser.getVersion",
    "Browser.getWindowForTarget",
    "Browser.getWindowBounds",
    "Raw.cookiesAll",
    "Raw.cookiesGet",
    "Raw.proxyGet",
    "Raw.historySearch",
    "Raw.bookmarksList",
    "Raw.managementList",
    "Raw.frames",
    "Raw.findGroup",
  ]);

  async function callBrowser(method, params = {}, ctx = {}) {
    const idempotent = READONLY_BROWSER_METHODS.has(method);
    const attempt = async (fresh) => {
      const { channel, reused, key } = acquireChannel("browser", null, ctx, fresh);
      channel.inFlight += 1;
      try {
        return await channel.send(method, params, ctx.timeoutMs, ctx.signal);
      } catch (error) {
        const canRetry = reused && !fresh && error?.code === "WS_CLOSED" && (error.beforeSend === true || idempotent);
        if (canRetry) {
          evictChannel(key, channel);
          return await attempt(true);
        }
        throw error;
      } finally {
        channel.inFlight = Math.max(0, channel.inFlight - 1);
        channel.lastUsedAt = Date.now();
        if (!pooling) await channel.close();
      }
    };
    return await attempt(false);
  }

  async function callPage(tabId, method, params = {}, ctx = {}, opts = {}) {
    return await withPage(tabId, (channel) => channel.send(method, params, ctx.timeoutMs, ctx.signal), ctx, opts);
  }

  async function evaluate(tabId, expression, ctx = {}, opts = {}) {
    return await withPage(tabId, (channel) => evaluateChannel(channel, expression, ctx), ctx, opts);
  }

  const commands = {
    /** Same PageHandle implementation as CLI scripts, using this call's pinned transport. */
    async 'page-api'(ctx, tabId, name, rawArgs = []) {
      const { resolvePageOperation } = await import('../dist/page-operations.js');
      const method = resolvePageOperation(name);
      if (!method) throw targetError('PAGE_METHOD_UNSUPPORTED', 'unsupported tab-bound page operation: ' + name);
      const args = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs;
      if (!Array.isArray(args)) throw new Error('page-api arguments must be an array');
      const draft = method === 'managedDraft';
      if (draft) {
        if (!pooling || !tabId || !hasManagedDraft(ctx.target.version)) {
          throw targetError('CAPABILITY_UNSUPPORTED','managed draft v1 requires an explicit tab and a verified persistent bridge');
        }
        if (args.length !== 1) throw targetError('DRAFT_INVALID_REQUEST','expected one managed draft request');
      }
      const id = await resolveTab(tabId, ctx);
      return await withPage(id, async (channel) => {
        const browserChannel = draft ? undefined : acquireChannel('browser', null, ctx).channel;
        if (browserChannel) browserChannel.inFlight++;
        const deadline = Date.now() + ctx.timeoutMs;
        const unsubscribers = [];
        const transport = (socket) => ({
          send: (operation, params = {}, timeoutMs = ctx.timeoutMs) => {
            if (ctx.signal?.aborted) throw targetError('CANCELLED', 'page operation was cancelled');
            const remaining = deadline - Date.now();
            if (remaining <= 0) throw targetError('DEADLINE_EXCEEDED', 'page operation deadline exceeded');
            return socket.send(operation, params, Math.min(timeoutMs, remaining), ctx.signal);
          },
          on: (event, listener) => {
            const off = socket.on(event, listener);
            unsubscribers.push(off);
            return off;
          },
        });
        try {
          const { createPageHandleForTransport } = await import('../dist/browser.js');
          const page = createPageHandleForTransport({
            pageTransport: transport(channel), browserTransport: browserChannel && transport(browserChannel),
            bridgeVersion: ctx.target.version,
            draftHistory: draft ? channel.draftHistory ??= new Map() : undefined,
            targetId: id, externalBridge: true, signal: ctx.signal,
            downloadDirectory: env.RAW_DOWNLOAD_DIR || path.join(env.RAW_HOME || path.join(os.homedir(), '.raw'), 'downloads'),
          });
          // A detached target must fail here; never silently use the active tab.
          if (!draft) await channel.send('Page.enable', {}, Math.max(1, deadline - Date.now()), ctx.signal);
          if (method === 'frameResolve') {
            const frame = await page.frame(args[0]);
            return { id: frame.id, url: frame.url, loaderId: frame.loaderId };
          }
          if (method === 'frameOperation') {
            const [scope, operation, frameArgs = []] = args;
            if (!scope || typeof scope.id !== 'string' || typeof scope.url !== 'string') throw new Error('frame operation requires a resolved immutable descriptor');
            const frameMethod = resolvePageOperation(operation);
            if (!frameMethod || !Array.isArray(frameArgs)) throw new Error('invalid frame operation');
            const frame = await page.frame(scope);
            if (typeof frame[frameMethod] !== 'function') throw targetError('FRAME_METHOD_UNSUPPORTED', 'operation is not available in frame scope');
            return await frame[frameMethod](...frameArgs);
          }
          if (typeof page[method] !== 'function') throw targetError('PAGE_METHOD_UNSUPPORTED', 'page operation is unavailable: ' + method);
          return await page[method](...args);
        } finally {
          for (const off of unsubscribers) off();
          if (browserChannel) {
            browserChannel.inFlight = Math.max(0, browserChannel.inFlight - 1);
            browserChannel.lastUsedAt = Date.now();
            if (!pooling) await browserChannel.close();
          }
        }
      }, ctx, { replay:false });
    },
    async status(ctx) {
      const cfg = ctx.target;
      const version = cfg.version ?? await httpRequest("/json/version", {}, ctx);
      return {
        bridge: version.Browser,
        protocol: version["Protocol-Version"],
        extension: version["Raw-Extension-Version"],
        port: cfg.port,
        ...(version["Raw-Account"] ? { account: version["Raw-Account"] } : {}),
        ...(version["Raw-Profile-Id"] ? { profileId: version["Raw-Profile-Id"] } : {}),
      };
    },

    async tabs(ctx) {
      const targets = await httpRequest("/json/list", {}, ctx);
      return targets.map((target) => ({
        id: target.id,
        title: target.title,
        url: target.url,
        active: target.active === true,
        ...(target.windowId !== undefined ? { windowId: target.windowId } : {}),
        ...(target.groupId !== undefined ? { groupId: target.groupId } : {}),
        ...(target.discarded !== undefined ? { discarded: target.discarded } : {}),
        ...(typeof target.frozen === "boolean" ? { frozen: target.frozen } : {}),
        ...(typeof target.pinned === "boolean" ? { pinned: target.pinned } : {}),
        ...(typeof target.autoDiscardable === "boolean" ? { autoDiscardable: target.autoDiscardable } : {}),
        ...(typeof target.lastAccessed === "number" ? { lastAccessed: target.lastAccessed } : {}),
        ...(typeof target.restricted === "boolean" ? { restricted: target.restricted } : {}),
        ...(Array.isArray(target.missingFields) ? { missingFields: target.missingFields } : {}),
        ...(target.status !== undefined ? { status: target.status } : {}),
      }));
    },

    async new(ctx, rawUrl = "about:blank") {
      const url = normalizeUrl(rawUrl);
      const bg = ctx.background ?? defaultBackground;
      const headers = { "X-Raw-Tab-Active": bg ? "0" : "1" };
      // Open blank and navigate afterwards: creating the tab at the target URL
      // races the first evaluate ("Execution context was destroyed").
      const target = await httpRequest("/json/new?about%3Ablank", { method: "PUT", headers }, ctx);
      const id = String(target.id);
      if (url && url !== "about:blank") {
        let info = null;
        await withPage(id, async (channel) => {
          channel.helpersInstalled = false;
          await channel.send("Page.enable", {}, ctx.timeoutMs, ctx.signal);
          const loaded = waitForLoad(channel, 30_000, ctx.signal);
          try {
            const result = await channel.send("Page.navigate", { url }, 30_000, ctx.signal);
            if (result?.errorText) throw new Error(`navigation failed: ${result.errorText}`);
            await loaded.promise;
          } finally {
            loaded.cancel();
          }
          try {
            info = await evaluateChannel(channel, "({ url: location.href, title: document.title })", ctx);
          } catch {
            info = null;
          }
        }, ctx);
        return { id, url: info?.url ?? url, title: info?.title ?? "" };
      }
      return { id, url: target?.url ?? url, title: target?.title ?? "" };
    },

    async close(ctx, tabId) {
      const id = await resolveTab(tabId, ctx);
      evictTab(id, ctx);
      // the extension host exposes tab lifecycle over HTTP, not as a Raw.* method
      await httpRequest(`/json/close/${encodeURIComponent(id)}`, { method: "PUT" }, ctx);
      return { closed: id };
    },

    async goto(ctx, tabId, rawUrl) {
      const url = normalizeUrl(rawUrl);
      const id = await resolveTab(tabId, ctx);
      return await withPage(id, async (channel) => {
        channel.helpersInstalled = false;
        await channel.send("Page.enable", {}, ctx.timeoutMs, ctx.signal);
        const loaded = waitForLoad(channel, 30_000, ctx.signal);
        try {
          const result = await channel.send("Page.navigate", { url }, 30_000, ctx.signal);
          if (result?.errorText) throw new Error(`navigation failed: ${result.errorText}`);
          await loaded.promise;
        } finally {
          loaded.cancel();
        }
        const href = await evaluateChannel(channel, "location.href", ctx);
        return { tabId: id, url: href };
      }, ctx);
    },

    async eval(ctx, tabId, expression) {
      return await evaluate(await resolveTab(tabId, ctx), expression, ctx);
    },

    async title(ctx, tabId) {
      return await evaluate(await resolveTab(tabId, ctx), "document.title", ctx, { idempotent: true });
    },

    async url(ctx, tabId) {
      return await evaluate(await resolveTab(tabId, ctx), "location.href", ctx, { idempotent: true });
    },

    async text(ctx, tabId, selector) {
      if (typeof selector === 'string' && selector.trim().startsWith('{')) selector = JSON.parse(selector);
      const id = await resolveTab(tabId, ctx);
      return await withPage(id, async (channel) => {
        if (selector === undefined || selector === null) {
          return await evaluateChannel(channel, "document.body ? document.body.innerText : ''", ctx);
        }
        const expression = `(() => { const el = window.__mai.find(${JSON.stringify(selector)}); return el ? (el.innerText || el.textContent || '') : null; })()`;
        return await evalWithHelpers(channel, expression, ctx);
      }, ctx, { idempotent: true });
    },

    async html(ctx, tabId, selector) {
      if (typeof selector === 'string' && selector.trim().startsWith('{')) selector = JSON.parse(selector);
      const id = await resolveTab(tabId, ctx);
      return await withPage(id, async (channel) => {
        let value;
        if (selector === undefined || selector === null) {
          value = await evaluateChannel(channel, "document.documentElement.outerHTML", ctx);
        } else {
          const expression = `(() => { const el = window.__mai.find(${JSON.stringify(selector)}); return el ? el.outerHTML : null; })()`;
          value = await evalWithHelpers(channel, expression, ctx);
        }
        return typeof value === "string" ? value.slice(0, 50_000) : value;
      }, ctx, { idempotent: true });
    },

    /** a compact, numbered list of interactive elements plus page text */
    async snapshot(ctx, tabId, rawOptions) {
      const options = rawOptions ? (typeof rawOptions === 'string' ? JSON.parse(rawOptions) : rawOptions) : {};
      const id = await resolveTab(tabId, ctx);
      return await withPage(id, async (channel) => {
        const data = await evalWithHelpers(
          channel,
          `window.__mai.snapshotData(${JSON.stringify({scope: 'full', ...options})})`,
          ctx,
        );
        const snapshot = data?.snapshot ?? "";
        const title = data?.title ?? "";
        const url = data?.url ?? "";
        const elements = [...String(snapshot).matchAll(/^\[(\d+)\] (\w+)(?::(\w+))? "(.*)"$/gm)].map((match) => ({
          index: Number(match[1]),
          tag: match[2],
          type: match[3] ?? "",
          label: match[4],
        }));
        return { title, url, elements: data?.elements ?? elements, snapshot, ...(data?.snapshotId ? {snapshotId: data.snapshotId, documentId: data.documentId, truncated: data.truncated} : {}) };
      }, ctx, { idempotent: true });
    },

    async click(ctx, tabId, selector, rawOptions) {
      if (typeof selector === 'string' && selector.trim().startsWith('{')) selector = JSON.parse(selector);
      const options = rawOptions ? (typeof rawOptions === 'string' ? JSON.parse(rawOptions) : rawOptions) : {};
      const id = await resolveTab(tabId, ctx);
      return await withPage(id, async (channel) => {
        const click = () => channel.send("Raw.click", {
          selector, options, helpersVersion: PAGE_HELPERS_VERSION,
          ...(channel.helpersInstalled ? {} : { helpersSource: getHelpersSource() }),
        }, ctx.timeoutMs, ctx.signal);
        let result = await click();
        // The extension returns this sentinel before any input dispatch when
        // navigation dropped the locator engine; only that case is replayable.
        if (result?.helpersRequired === true) { channel.helpersInstalled = false; result = await click(); }
        if (result?.helpersRequired === true) throw new Error("page helpers could not be installed for click");
        if (JSON.stringify(result?.clicked) !== JSON.stringify(selector) || !Number.isFinite(result?.at?.x) || !Number.isFinite(result?.at?.y)) {
          throw new Error("Raw.click returned an invalid result; update the Raw host and extension together");
        }
        channel.helpersInstalled = true;
        return result;
      }, ctx);
    },

    async fill(ctx, tabId, selector, value) {
      if (typeof selector === 'string' && selector.trim().startsWith('{')) selector = JSON.parse(selector);
      const id = await resolveTab(tabId, ctx);
      return await withPage(id, async (channel) => {
        const written = await evalWithHelpers(
          channel,
          `window.__mai.setValue(${JSON.stringify(selector)}, ${JSON.stringify(value ?? "")}, { notifyChange: true })`,
          ctx,
        );
        if (!written || !written.ok) {
          throw new Error(written?.detail ?? `element not found: ${selector}`);
        }
        return { filled: selector, length: written.length, strategy: written.strategy };
      }, ctx);
    },

    async press(ctx, tabId, key) {
      const id = await resolveTab(tabId, ctx);
      const spec = keySpec(key);
      return await withPage(id, async (channel) => {
        await channel.send(
          "Input.dispatchKeyEvent",
          {
            type: spec.text ? "keyDown" : "rawKeyDown",
            key: spec.key,
            code: spec.code,
            windowsVirtualKeyCode: spec.vk,
            nativeVirtualKeyCode: spec.vk,
            modifiers: spec.modifiers,
            ...(spec.text ? { text: spec.text, unmodifiedText: spec.text } : {}),
          },
          ctx.timeoutMs,
          ctx.signal,
        );
        await channel.send(
          "Input.dispatchKeyEvent",
          {
            type: "keyUp",
            key: spec.key,
            code: spec.code,
            windowsVirtualKeyCode: spec.vk,
            nativeVirtualKeyCode: spec.vk,
            modifiers: spec.modifiers,
          },
          ctx.timeoutMs,
          ctx.signal,
        );
        return { pressed: key, tabId: id };
      }, ctx);
    },

    async scroll(ctx, tabId, dy) {
      const id = await resolveTab(tabId, ctx);
      const delta = Number(dy) || 0;
      return await withPage(id, async (channel) => {
        const scrollY = await channel.send(
          "Runtime.evaluate",
          {
            expression: `(window.scrollBy(0, ${delta}), window.scrollY)`,
            returnByValue: true,
          },
          ctx.timeoutMs,
          ctx.signal,
        );
        return { tabId: id, scrollY: scrollY?.result?.value ?? null };
      }, ctx);
    },

    async select(ctx, tabId, selector, value) {
      if (typeof selector === 'string' && selector.trim().startsWith('{')) selector = JSON.parse(selector);
      const id = await resolveTab(tabId, ctx);
      return await withPage(id, async (channel) => {
        const valueOut = await evalWithHelpers(
          channel,
          `(() => {
            const el = window.__mai.find(${JSON.stringify(selector)}, {strict: true});
            if (!el || el.tagName !== 'SELECT') return { error: 'element not found or not a select' };
            const wanted = ${JSON.stringify(String(value ?? ""))};
            const option = [...el.options].find((item) => item.value === wanted || item.label === wanted || item.text === wanted);
            if (!option) return { error: 'no matching option: ' + wanted };
            const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')?.set;
            if (setter) setter.call(el, option.value); else el.value = option.value;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            return { value: el.value, label: option.label };
          })()`,
          ctx,
        );
        if (!valueOut || valueOut.error) throw new Error(valueOut?.error ?? "could not select option");
        return { tabId: id, ...valueOut };
      }, ctx);
    },

    /** open a throwaway tab, navigate, read, and close it in one attach */
    async visit(ctx, rawUrl, expression, waitArg) {
      const url = normalizeUrl(rawUrl);
      const bg = ctx.background ?? defaultBackground;
      const headers = { "X-Raw-Tab-Active": bg ? "0" : "1" };
      const created = await httpRequest("/json/new?about%3Ablank", { method: "PUT", headers }, ctx);
      const id = String(created.id);
      try {
        let meta = { title: "", url };
        const page = await withPage(id, async (channel) => {
          channel.helpersInstalled = false;
          await channel.send("Page.enable", {}, ctx.timeoutMs, ctx.signal);
          const loaded = waitForLoad(channel, Number(waitArg) || 15_000, ctx.signal);
          try {
            const result = await channel.send("Page.navigate", { url }, 30_000, ctx.signal);
            if (result?.errorText) throw new Error(`navigation failed: ${result.errorText}`);
            await loaded.promise;
          } finally {
            loaded.cancel();
          }
          await ensureHelpers(channel, ctx);
          const out = await evaluateChannel(channel, expression || "({ title: document.title, url: location.href })", ctx);
          try {
            meta = await evaluateChannel(channel, "({ title: document.title, url: location.href })", ctx);
          } catch {
            /* keep default meta */
          }
          return out;
        }, ctx);
        return { page, browser: { title: meta?.title ?? "", url: meta?.url ?? "" } };
      } finally {
        evictTab(id, ctx);
        try {
          await httpRequest(`/json/close/${encodeURIComponent(id)}`, { method: "PUT" }, { ...ctx, signal: null, timeoutMs: 5_000 });
        } catch {
          /* a leaked tab is worth less than the answer */
        }
      }
    },

    async screenshot(ctx, tabId, target) {
      const id = await resolveTab(tabId, ctx);
      const result = await callPage(id, "Page.captureScreenshot", { format: "png", fromSurface: true }, ctx, { idempotent: true });
      const file = path.resolve(target ?? `raw-shot-${Date.now()}.png`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, Buffer.from(result.data, "base64"));
      return { saved: file, bytes: fs.statSync(file).size };
    },

    async cookies(ctx, _tabId, domain) {
      const details = domain ? { domain } : {};
      const list = await callBrowser("Raw.cookiesAll", { details }, ctx);
      return list.map((cookie) => ({ name: cookie.name, value: cookie.value, domain: cookie.domain, path: cookie.path, secure: cookie.secure, httpOnly: cookie.httpOnly, expires: cookie.expirationDate }));
    },

    async proxy(ctx, _tabId, action, mode) {
      if (action === "set") return await callBrowser("Raw.proxySet", { value: { mode } }, ctx);
      if (action === "clear") return await callBrowser("Raw.proxyClear", {}, ctx);
      return await callBrowser("Raw.proxyGet", {}, ctx);
    },

    async history(ctx, _tabId, text) {
      const items = await callBrowser("Raw.historySearch", { query: { text: text ?? "", maxResults: 50 } }, ctx);
      return items.map((item) => ({ url: item.url, title: item.title, lastVisit: item.lastVisitTime, visits: item.visitCount }));
    },

    async bookmarks(ctx) {
      return await callBrowser("Raw.bookmarksList", {}, ctx);
    },

    async extensions(ctx) {
      return await callBrowser("Raw.managementList", {}, ctx);
    },

    async frames(ctx, tabId) {
      const id = await resolveTab(tabId, ctx);
      return await callBrowser("Raw.frames", { tabId: Number(id) }, ctx);
    },

    async notify(ctx, _tabId, title, message) {
      return await callBrowser("Raw.notify", { title: title ?? "raw", message: message ?? "" }, ctx);
    },

    /** escape hatch: any Raw.* or CDP method, with a JSON params argument */
    async call(ctx, method, rawParams) {
      if (!method) throw new Error("call needs a method name");
      const params = rawParams ? (typeof rawParams === "string" ? JSON.parse(rawParams) : rawParams) : {};
      return await callBrowser(method, params, ctx);
    },
  };

  async function execute(argv, opts = {}) {
    const trace = traceContext(opts.trace);
    return traces.run(trace, async () => {
      const started = performance.now();
      try { return await executeInternal(argv, opts); }
      finally { emitTrace(trace, "bridge", "command", performance.now() - started); }
    });
  }
  async function executeInternal(argv, opts = {}) {
    let browserOverride = opts.browser;
    const filtered = [];
    for (const arg of argv) {
      if (arg === "--chrome") {
        browserOverride = "chrome";
        continue;
      }
      filtered.push(arg);
    }
    const [command, ...rest] = filtered;
    const handler = commands[command];
    if (!handler) throw new Error(`unknown command: ${command}`);
    const args = [...rest];
    let tabId;
    if (TAB_SCOPED.has(command) && args.length && /^\d+$/.test(args[0])) {
      tabId = args.shift();
    }
    const ctx = {
      browser: browserOverride ?? currentBrowser,
      timeoutMs: opts.timeoutMs ?? defaultTimeoutMs,
      signal: opts.signal ?? null,
      background: opts.background ?? defaultBackground,
    };
    const target = opts.target ?? getConfig(ctx.browser);
    ctx.target = target.profileId || target.requestedAccount || target.bridgeEpoch || opts.target
      ? await resolveTarget({ ...ctx, target })
      : Object.freeze({ ...target });
    return TAB_SCOPED.has(command)
      ? await handler(ctx, tabId, ...args)
      : await handler(ctx, ...args);
  }

  async function run(argv, opts = {}) {
    try {
      const value = await execute(argv, opts);
      let cachedText;
      return {
        ok: true,
        value,
        get text() {
          if (cachedText === undefined) cachedText = JSON.stringify(value, null, 2);
          return cachedText;
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const value = { error: message };
      if (error?.code) value.code = error.code;
      let cachedText;
      return {
        ok: false,
        value,
        get text() {
          if (cachedText === undefined) cachedText = JSON.stringify(value, null, 2);
          return cachedText;
        },
      };
    }
  }

  async function closeAllSockets() {
    const entries = [...wsPool.values()];
    wsPool.clear();
    await Promise.all(entries.map((entry) => entry.close().catch(() => {})));
  }

  function setBrowser(next) {
    const normalized = stringEq(next, "chrome") ? "chrome" : "edge";
    if (normalized !== currentBrowser) {
      currentBrowser = normalized;
      void closeAllSockets();
    }
  }

  async function close() {
    if (reaper) {
      clearInterval(reaper);
      reaper = null;
    }
    await closeAllSockets();
    agent.destroy();
  }

  return {
    run,
    execute,
    resolveTarget,
    setBrowser,
    evictTab,
    close,
    poolSize: () => wsPool.size,
  };
}

function usage() {
  console.log(`raw-bridge <command> [args]

  status                          bridge and extension version
  tabs                            list open tabs
  new [url]                       open a tab
  close [tabId]                   close a tab
  goto [tabId] <url>              navigate
  eval [tabId] <js>               run JavaScript in the page
  title | url [tabId]             page title or URL
  text [tabId] [selector]         read text
  html [tabId] [selector]         read HTML
  snapshot [tabId]                numbered elements plus page text
  click [tabId] <selector>        click an element
  fill [tabId] <selector> <value> write into a field
  press [tabId] <key>             press a key or chord (Enter, Control+a)
  scroll [tabId] [dy]             scroll the page and return scrollY
  select [tabId] <selector> <value> choose a <select> option
  visit <url> [expr] [waitMs]     open, read and close a throwaway tab
  screenshot [tabId] [file.png]   save a PNG
  cookies [domain]                list cookies (values included)
  proxy [get|set <mode>|clear]    read or switch the proxy
  history [text]                  search browsing history
  bookmarks                       bookmark tree
  extensions                      installed extensions
  frames [tabId]                  iframes, cross-origin included
  notify <title> <message>        system notification
  call <method> [jsonParams]      any Raw.* or CDP method

Tab ids come from \`tabs\`; omit one to use the active tab.
Pass --chrome (or set RAW_BRIDGE_BROWSER=chrome) for the Chrome bridge.`);
}

async function runCli() {
  const rawCliArgs = process.argv.slice(2).filter((arg) => arg !== "--chrome");
  const [command, ...args] = rawCliArgs;

  if (!command || command === "help" || command === "--help" || command === "-h") {
    usage();
    process.exit(command ? 0 : 1);
  }

  const client = createBridgeClient({
    browser: isChromeTarget ? "chrome" : "edge",
    env: process.env,
    pooling: false,
  });

  try {
    // MCP subprocess mode carries its already resolved target through a private
    // environment field, keeping tokens out of argv and preventing config drift.
    const target = process.env.RAW_MCP_TARGET_JSON ? JSON.parse(process.env.RAW_MCP_TARGET_JSON) : undefined;
    if (target && (!Number.isInteger(target.port) || typeof target.token !== "string" ||
        !["edge", "chrome"].includes(target.browser))) throw new Error("invalid pinned MCP target");
    const trace = traceContext({ id: process.env.RAW_MCP_TRACE_ID, timings: process.env.RAW_MCP_TRACE_TIMINGS === "1",
      onLayer: (fields) => {
        // This private stderr channel is consumed only by the builtin MCP CLI.
        const record = { traceId: fields.traceId, layer: fields.layer, transport: fields.transport };
        if (Number.isFinite(fields.durationMs)) record.durationMs = fields.durationMs;
        process.stderr.write("RAW_TRACE_META " + JSON.stringify(record) + "\n");
      } });
    const result = await client.execute([command, ...args], { ...(target ? { target } : {}), trace });
    console.log(JSON.stringify(result, null, 2));
    await client.close();
    process.exit(0);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith("unknown command:")) {
      console.error(`${message}\n`);
      usage();
      await client.close();
      process.exit(1);
    }
    console.log(JSON.stringify({ error: message }, null, 2));
    await client.close();
    process.exit(1);
  }
}

const invokedDirectly = process.argv[1] && (() => {
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
})();

if (invokedDirectly) {
  await runCli();
}
