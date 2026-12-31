/**
 * A CDP harness: drives a real Chrome/Edge and exposes the page to the model as
 * a JavaScript API, so a whole multi-step task can be composed in one script
 * instead of a "call → look → call" loop.
 *
 * Node's built-in fetch + WebSocket are the only transports; no npm packages.
 * The browser is launched detached with its own profile, so the session (and
 * logins) survive across runs.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";
import { isMainThread, parentPort, Worker } from "node:worker_threads";
import { recordDraftResult, type DraftHistory, type DraftRequest, type DraftResult } from './managed-draft.ts';
import { describeSceneState } from './scene-state.ts';
export { describeDraftEvents, type DraftRequest, type DraftResult, type DraftContext } from './managed-draft.ts';
import { hasManagedDraft, resolveBridgeConfig, validateBridgeTarget, type BridgeTarget, type BridgeVersion } from "../scripts/raw-bridge.mjs";
import { truncate } from "./util.ts";
import { BROWSER_PROFILE, DOWNLOAD_DIR, ensureDir } from "./paths.ts";

export type ImagePart = { mime: string; data: string };

export type PageTransport = {
  send(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<any>;
  on(event: string, listener: (params: any) => void): () => void;
  close?(): void;
};

/** Transport injection keeps MCP routing, ownership, cancellation and deadline checks in its caller. */
export function createPageHandleForTransport(options: {
  pageTransport: PageTransport;
  browserTransport?: PageTransport;
  targetId: string;
  knownTargetIds?: Set<string>;
  downloadDirectory?: string;
  externalBridge?: boolean;
  bridgeVersion?: BridgeVersion;
  draftHistory?: DraftHistory;
  signal?: AbortSignal;
}): PageHandle {
  return new PageHandle(options.pageTransport, 'ws://127.0.0.1/devtools/page/' + encodeURIComponent(options.targetId),
    options.knownTargetIds ?? new Set([options.targetId]), {
      browserTransport: options.browserTransport,
      downloadDirectory: options.downloadDirectory,
      injected: true,
      externalBridge: options.externalBridge ?? true,
      bridgeVersion: options.bridgeVersion,
      draftHistory: options.draftHistory,
      signal: options.signal,
    });
}


const EXTERNAL_BRIDGE = process.env.RAW_BROWSER_EXTERNAL_BRIDGE === "1";

/** `edge` (default) or `chrome`; selects the bridge config and default port. */
export const BRIDGE_BROWSER = (process.env.RAW_BROWSER_BRIDGE_BROWSER ?? process.env.RAW_BRIDGE_BROWSER ?? "edge").toLowerCase() === "chrome"
  ? "chrome"
  : "edge";
const BRIDGE_CONFIG_FILE = BRIDGE_BROWSER === "chrome" ? "chrome-bridge.json" : "edge-bridge.json";

/**
 * The installer writes {version, token, port} to ~/.raw/{edge,chrome}-bridge.json,
 * and the bridge host rejects unauthenticated requests. Reading that file here is
 * what makes extension mode work from a single environment variable, instead of
 * making the user copy the token across by hand.
 */
export function readBridgeConfig(
  configDir: string,
  file: string = BRIDGE_CONFIG_FILE,
): { token?: string; port?: number } {
  try {
    const filePath = path.isAbsolute(file) ? file : path.join(configDir, file);
    const raw = fs.readFileSync(filePath, "utf8").replace(/^﻿/, "");
    const parsed = JSON.parse(raw) as { token?: unknown; port?: unknown };
    return {
      token: typeof parsed.token === "string" && parsed.token.length > 0 ? parsed.token : undefined,
      port: typeof parsed.port === "number" && Number.isInteger(parsed.port) ? parsed.port : undefined,
    };
  } catch {
    return {};
  }
}

// Match the MCP and standalone bridge resolver. This immutable selection is
// retained by the runtime until closeBrowser() recreates it; config edits never
// redirect an existing page handle to a different profile.
const INITIAL_BRIDGE_TARGET = EXTERNAL_BRIDGE
  ? Object.freeze(resolveBridgeConfig({ browser: BRIDGE_BROWSER, env: process.env }))
  : null;
let verifiedBridgeTarget: BridgeTarget | null = null;
let bridgeIdentityRequest: Promise<DebuggerInfo> | null = null;
const configuredPort = process.env.RAW_BROWSER_PORT || undefined;
const PORT = INITIAL_BRIDGE_TARGET?.port ?? (configuredPort === undefined ? 9222 : Number(configuredPort));
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  throw new Error('invalid RAW_BROWSER_PORT (expected 1-65535)');
}
const BASE = 'http://127.0.0.1:' + PORT;
const HEADLESS = process.env.RAW_BROWSER_HEADLESS === "1";
const PROFILE = process.env.RAW_BROWSER_PROFILE || BROWSER_PROFILE;
const BROWSER_MARKER = path.join(PROFILE, ".raw-browser.json");
const LAUNCH_TIMEOUT_MS = Number(process.env.RAW_BROWSER_LAUNCH_TIMEOUT_MS) || 30_000;

function bridgeTargetError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(code + ": " + message), { code });
}
function isBridgeTargetError(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code;
  return typeof code === "string" && (code.startsWith("PROFILE_") || code.startsWith("BRIDGE_"));
}

async function debuggerFetch(pathname: string, init: RequestInit = {}): Promise<Response> {
  if (EXTERNAL_BRIDGE && pathname !== "/json/version") await verifyBridgeIdentity();
  const target = verifiedBridgeTarget ?? INITIAL_BRIDGE_TARGET;
  const headers = new Headers(init.headers);
  if (target) {
    headers.set("X-Raw-Bridge-Token", target.token);
    if (target.bridgeEpoch) headers.set("X-Raw-Bridge-Epoch", target.bridgeEpoch);
  }
  const response = await fetch(BASE + pathname, { ...init, headers });
  if (target && !response.ok) {
    if (response.status === 401) throw bridgeTargetError("BRIDGE_AUTH_FAILED", "the selected bridge rejected its credentials; run raw doctor");
    const body = await response.clone().json().catch(() => null) as { code?: unknown } | null;
    if (body?.code === "BRIDGE_RESTARTED") throw bridgeTargetError("BRIDGE_RESTARTED", "the selected bridge restarted; close the runtime and resolve its profile again");
  }
  return response;
}

async function verifyBridgeIdentity(): Promise<DebuggerInfo> {
  if (!INITIAL_BRIDGE_TARGET) throw new Error("bridge identity is only available in extension mode");
  if (bridgeIdentityRequest) return bridgeIdentityRequest;
  const request = (async () => {
    const response = await debuggerFetch("/json/version", { signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw bridgeTargetError("PROFILE_NOT_READY", "the selected bridge is unavailable; run raw doctor");
    const info = await response.json() as DebuggerInfo;
    if (!info || typeof info !== "object") throw bridgeTargetError("PROFILE_NOT_READY", "the selected bridge returned no identity");
    if (info["Raw-Ready"] === false) throw bridgeTargetError("PROFILE_NOT_READY", "the selected profile has not completed its extension handshake");
    const expected = verifiedBridgeTarget ?? INITIAL_BRIDGE_TARGET;
    if (expected.bridgeEpoch && info["Raw-Bridge-Epoch"] !== expected.bridgeEpoch) {
      throw bridgeTargetError("BRIDGE_RESTARTED", "the selected bridge identity changed; close the runtime and resolve its profile again");
    }
    verifiedBridgeTarget = validateBridgeTarget(expected, info);
    return info;
  })();
  bridgeIdentityRequest = request;
  try { return await request; }
  finally { if (bridgeIdentityRequest === request) bridgeIdentityRequest = null; }
}

async function debuggerSocketUrl(value: string): Promise<string> {
  if (!EXTERNAL_BRIDGE) return value;
  await verifyBridgeIdentity();
  const target = verifiedBridgeTarget!;
  const url = new URL(value);
  if (url.protocol !== "ws:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
      Number(url.port || 80) !== target.port || url.username || url.password) {
    throw bridgeTargetError("PROFILE_MISMATCH", "the selected bridge returned a debugger endpoint outside its loopback target");
  }
  // Use the resolved host and credentials rather than trusting URL query data.
  url.hostname = "127.0.0.1";
  url.searchParams.set("token", target.token);
  if (target.bridgeEpoch) url.searchParams.set("bridgeEpoch", target.bridgeEpoch);
  return url.href;
}

/* ------------------------------------------------------------------ *
 * CDP transport
 * ------------------------------------------------------------------ */

class Cdp {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private listeners = new Map<string, Set<(params: any) => void>>();
  private closeListeners = new Set<() => void>();
  closed = false;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (ev: MessageEvent) => {
      let msg: any;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      const p = msg.id ? this.pending.get(msg.id) : undefined;
      if (p) {
        this.pending.delete(msg.id);
        if (msg.error) p.reject(Object.assign(new Error(`${msg.error.message ?? "cdp error"} ${JSON.stringify(msg.error.data ?? "")}`.trim()), { cdpCode: msg.error.code }));
        else p.resolve(msg.result);
        return;
      }
      if (msg.method) {
        for (const cb of this.listeners.get(msg.method) ?? []) {
          // A user-supplied predicate must never take down the transport:
          // one throwing listener would otherwise skip every later listener.
          try {
            cb(msg.params);
          } catch {
            /* listener errors are the caller's problem, not the socket's */
          }
        }
      }
    });
    ws.addEventListener("close", () => this.markClosed());
    ws.addEventListener("error", () => this.markClosed());
  }

  private markClosed() {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) p.reject(new Error("browser connection closed"));
    this.pending.clear();
    for (const cb of this.closeListeners) cb();
    this.closeListeners.clear();
  }

  static async connect(url: string, timeoutMs = 15_000): Promise<Cdp> {
    const verifiedUrl = await debuggerSocketUrl(url);
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(verifiedUrl);
      const endpoint = (() => {
        try {
          const parsed = new URL(url);
          return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
        } catch {
          return "browser debugger";
        }
      })();
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        reject(new Error(`timed out connecting to ${endpoint}`));
      }, timeoutMs);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve(new Cdp(ws));
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error(`cannot connect to ${endpoint}`));
      });
    });
  }

  send(method: string, params: Record<string, unknown> = {}, timeoutMs = 60_000): Promise<any> {
    if (this.closed) return Promise.reject(new Error("browser connection closed"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  on(event: string, cb: (params: any) => void): () => void {
    let set = this.listeners.get(event);
    if (!set) this.listeners.set(event, (set = new Set()));
    set.add(cb);
    return () => set!.delete(cb);
  }

  onClosed(cb: () => void): () => void {
    if (this.closed) {
      cb();
      return () => {};
    }
    this.closeListeners.add(cb);
    return () => this.closeListeners.delete(cb);
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

/* ------------------------------------------------------------------ *
 * browser discovery + launch
 * ------------------------------------------------------------------ */

const CHROME_CANDIDATES = [
  process.env.RAW_BROWSER_PATH,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  path.join(os.homedir(), "AppData", "Local", "Google", "Chrome", "Application", "chrome.exe"),
  path.join(os.homedir(), "AppData", "Local", "Google", "Chrome Beta", "Application", "chrome.exe"),
  path.join(os.homedir(), "AppData", "Local", "Google", "Chrome SxS", "Application", "chrome.exe"),
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/google-chrome-beta",
  "/usr/bin/google-chrome-unstable",
  "/opt/google/chrome/chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/snap/bin/chromium",
  "/snap/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta",
  "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  path.join(os.homedir(), "Applications", "Google Chrome.app", "Contents", "MacOS", "Google Chrome"),
].filter(Boolean) as string[];

const EDGE_CANDIDATES = [
  process.env.RAW_BROWSER_PATH,
  path.join(os.homedir(), "AppData", "Local", "Microsoft", "Edge", "Application", "msedge.exe"),
  path.join(os.homedir(), "AppData", "Local", "Microsoft", "Edge Beta", "Application", "msedge.exe"),
  path.join(os.homedir(), "AppData", "Local", "Microsoft", "Edge Dev", "Application", "msedge.exe"),
  path.join(os.homedir(), "AppData", "Local", "Microsoft", "Edge SxS", "Application", "msedge.exe"),
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "/usr/bin/microsoft-edge",
  "/usr/bin/microsoft-edge-stable",
  "/usr/bin/microsoft-edge-beta",
  "/usr/bin/microsoft-edge-dev",
  "/opt/microsoft/msedge/msedge",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/Applications/Microsoft Edge Beta.app/Contents/MacOS/Microsoft Edge Beta",
  "/Applications/Microsoft Edge Dev.app/Contents/MacOS/Microsoft Edge Dev",
  "/Applications/Microsoft Edge Canary.app/Contents/MacOS/Microsoft Edge Canary",
  path.join(os.homedir(), "Applications", "Microsoft Edge.app", "Contents", "MacOS", "Microsoft Edge"),
].filter(Boolean) as string[];

export type BrowserKind = "edge" | "chrome" | "auto";

function findBrowser(preferred: BrowserKind = EXTERNAL_BRIDGE ? BRIDGE_BROWSER : "auto"): string | null {
  const candidates = preferred === "chrome"
    ? CHROME_CANDIDATES
    : preferred === "edge"
      ? EDGE_CANDIDATES
      : [...CHROME_CANDIDATES, ...EDGE_CANDIDATES];
  for (const c of candidates) {
    try {
      if (fs.statSync(c).isFile()) return c;
    } catch {
      /* keep looking */
    }
  }
  return null;
}

/**
 * Bare host names get https; anything with a scheme is left alone. The old
 * unconditional prefix turned file://, data:, about: and edge:// into
 * https://file:///... and friends.
 */
export function normalizeUrl(url: string): string {
  const value = String(url ?? "").trim();
  if (!value) return "about:blank";
  if (value.startsWith("//")) return `https:${value}`;
  // "localhost:3000" and "example.com:8080" look like a scheme to the regex
  // below but are host:port pairs, which must get https.
  if (/^[a-z][a-z0-9+.-]*:\d+(?:[/?#]|$)/i.test(value)) return `https://${value}`;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return value;
  return `https://${value}`;
}

type DebuggerInfo = BridgeVersion & { Browser?: string; webSocketDebuggerUrl?: string };

async function debuggerAlive(): Promise<DebuggerInfo | null> {
  if (EXTERNAL_BRIDGE) return verifyBridgeIdentity();
  try {
    const res = await debuggerFetch("/json/version", { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    const info = (await res.json()) as DebuggerInfo;
    return info && typeof info === "object" ? info : null;
  } catch {
    return null;
  }

}

async function launchBrowser(): Promise<void> {
  const exe = findBrowser();
  if (!exe) {
    const wanted = EXTERNAL_BRIDGE ? BRIDGE_BROWSER : "Chrome/Edge";
    throw new Error(`no ${wanted} executable found. Set RAW_BROWSER_PATH to the executable.`);
  }

  if (!EXTERNAL_BRIDGE) ensureDir(PROFILE);
  const args = EXTERNAL_BRIDGE
    // No URL: spawning against an already-running profile used to leave an
    // extra about:blank tab behind on every run.
    ? ["--profile-directory=Default"]
    : [
        `--remote-debugging-port=${PORT}`,
        `--user-data-dir=${PROFILE}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-networking",
        "--disable-features=Translate,MediaRouter",
        "--disable-popup-blocking",
        "about:blank",
      ];
  if (HEADLESS && !EXTERNAL_BRIDGE) args.unshift("--headless=new");

  const child = spawn(exe, args, { detached: true, stdio: "ignore" });
  child.unref();

  const deadline = Date.now() + LAUNCH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 400));
    const info = await debuggerAlive();
    if (info?.webSocketDebuggerUrl) {
      if (!EXTERNAL_BRIDGE) {
        fs.writeFileSync(BROWSER_MARKER, JSON.stringify({
          port: PORT,
          pid: child.pid,
          profile: PROFILE,
          webSocketDebuggerUrl: info.webSocketDebuggerUrl,
        }));
      }
      return;
    }
  }
  const seconds = Math.round(LAUNCH_TIMEOUT_MS / 1000);
  throw new Error(
    EXTERNAL_BRIDGE
      ? `${BRIDGE_BROWSER} did not expose the Raw bridge on port ${PORT} within ${seconds}s. Check that the Raw Browser Bridge extension is loaded in that browser and the native host is installed.`
      : `browser did not expose a debugger on port ${PORT} within ${seconds}s`,
  );
}

function ownsDefaultDebugger(info: DebuggerInfo): boolean {
  if (EXTERNAL_BRIDGE) {
    const prefix = BRIDGE_BROWSER === "chrome" ? "RawChromeBridge/" : "RawEdgeBridge/";
    return info.Browser?.startsWith(prefix) === true;
  }
  if (process.env.RAW_BROWSER_PORT) return true;
  try {
    const marker = JSON.parse(fs.readFileSync(BROWSER_MARKER, "utf8"));
    return marker?.port === PORT &&
      path.resolve(marker?.profile ?? "") === path.resolve(PROFILE) &&
      typeof marker?.webSocketDebuggerUrl === "string" &&
      marker.webSocketDebuggerUrl === info.webSocketDebuggerUrl;
  } catch {
    return false;
  }
}

async function ensureBrowser(): Promise<void> {
  const alive = await debuggerAlive();
  if (!alive) return launchBrowser();
  if (!ownsDefaultDebugger(alive)) {
    throw new Error(
      `debug port ${PORT} belongs to an unknown browser. Close it, or set RAW_BROWSER_PORT to a dedicated debugging port.`,
    );
  }
}

async function pickPageTarget(): Promise<string> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await debuggerFetch("/json/list", { signal: AbortSignal.timeout(5000) });
    const targets = (await res.json()) as TargetInfo[];
    const pages = targets.filter((t) => t.type === "page" && t.webSocketDebuggerUrl);
    pages.sort((a, b) => {
      const aActive = a.active ? 1 : 0;
      const bActive = b.active ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
      const aDiscarded = a.discarded ? 1 : 0;
      const bDiscarded = b.discarded ? 1 : 0;
      return aDiscarded - bDiscarded;
    });
    if (pages.length && pages[0].webSocketDebuggerUrl) return pages[0].webSocketDebuggerUrl;

    for (const method of ["PUT", "GET"]) {
      try {
        const created = await debuggerFetch("/json/new?about:blank", { method, signal: AbortSignal.timeout(5000) });
        if (created.ok) {
          const j = (await created.json()) as { webSocketDebuggerUrl?: string };
          if (j.webSocketDebuggerUrl) return j.webSocketDebuggerUrl;
        }
      } catch (error) {
        if (isBridgeTargetError(error)) throw error;
        /* try the other verb */
      }
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("no page target available in the browser");
}

/* ------------------------------------------------------------------ *
 * tab registry
 * ------------------------------------------------------------------ */

type TargetInfo = {
  id: string;
  type: string;
  title?: string;
  url: string;
  active?: boolean;
  discarded?: boolean;
  status?: string;
  windowId?: number;
  webSocketDebuggerUrl?: string;
};
type TabSelector = string | { id?: string; url?: string };

/** every page this process has a live CDP connection to */
const attached = new Set<string>();
const connections = new Set<Cdp>();

async function listTargets(): Promise<TargetInfo[]> {
  const res = await debuggerFetch("/json/list", { signal: AbortSignal.timeout(5000) });
  return (await res.json()) as TargetInfo[];
}

async function newPageTarget(url: string, active = true): Promise<TargetInfo> {
  for (const method of ["PUT", "GET"]) {
    try {
      const res = await debuggerFetch(`/json/new?${encodeURIComponent(url)}`, {
        method,
        headers: { "X-Raw-Tab-Active": active ? "1" : "0" },
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) return (await res.json()) as TargetInfo;
    } catch (error) {
      if (isBridgeTargetError(error)) throw error;
      /* try the other verb */
    }
  }
  throw new Error("could not open a new tab");
}

function targetIdFromWebSocketUrl(wsUrl: string): string {
  const match = /\/devtools\/page\/([^/?#]+)/.exec(new URL(wsUrl).pathname);
  if (!match) throw new Error("cannot determine target id from debugger URL path");
  return decodeURIComponent(match[1]);
}

async function resolvePageTarget(selector: TabSelector): Promise<TargetInfo> {
  const targets = (await listTargets()).filter((target) => target.type === "page");
  const matches = typeof selector === "string"
    ? targets.filter((target) => target.id === selector || target.url === selector)
    : targets.filter((target) =>
        (selector.id === undefined || target.id === selector.id) &&
        (selector.url === undefined || target.url === selector.url)
      );
  if (matches.length === 0) throw new Error(`no page tab matched ${JSON.stringify(selector)}`);
  if (matches.length > 1) throw new Error(`multiple page tabs matched ${JSON.stringify(selector)}; select by tab id`);
  if (!matches[0].webSocketDebuggerUrl) throw new Error(`tab ${matches[0].id} has no debugger URL`);
  return matches[0];
}

async function targetHttpAction(action: "activate" | "close", targetId: string): Promise<void> {
  let lastError = "";
  for (const method of ["PUT", "GET"]) {
    try {
      const res = await debuggerFetch(`/json/${action}/${encodeURIComponent(targetId)}`, {
        method,
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) return;
      lastError = `${res.status} ${await res.text()}`.trim();
    } catch (error) {
      if (isBridgeTargetError(error)) throw error;
      lastError = error instanceof Error ? error.message : String(error);
    }
  }
  throw new Error(`could not ${action} tab ${targetId}${lastError ? `: ${lastError}` : ""}`);
}

async function enableDomains(cdp: Cdp) {
  // Network is enabled lazily: its events are high-volume and every one of
  // them crosses the native bridge twice. Only waitForResponse/networkidle
  // need it.
  await cdp.send("Page.enable", {}, 5000);
  await cdp.send("Runtime.enable", {}, 5000);
}

async function attachPage(wsUrl: string): Promise<{ cdp: Cdp; page: PageHandle }> {
  const cdp = await Cdp.connect(wsUrl);
  await enableDomains(cdp);
  const knownTargetIds = new Set((await listTargets()).filter((target) => target.type === "page").map((target) => target.id));
  attached.add(wsUrl);
  connections.add(cdp);
  cdp.onClosed(() => {
    attached.delete(wsUrl);
    connections.delete(cdp);
  });
  return { cdp, page: new PageHandle(cdp, wsUrl, knownTargetIds) };
}

/* ------------------------------------------------------------------ *
 * run-scoped state
 * ------------------------------------------------------------------ */

/** images produced by the script currently running, attached to its tool result */
let activeImages: ImagePart[] | null = null;
const MAX_IMAGES = 4;
const NO_IMAGES = process.env.RAW_NO_IMAGES === "1";

/** set by the tool layer so page.handoff() can reach the human */
let handoffHook: ((message: string, timeoutMs: number) => Promise<string>) | null = null;
let scriptReadyHook: (() => void) | null = null;

export function setHandoffHook(fn: ((message: string, timeoutMs: number) => Promise<string>) | undefined) {
  handoffHook = fn ?? null;
}

/* ------------------------------------------------------------------ *
 * browser-level connection: downloads live in the Browser domain
 * ------------------------------------------------------------------ */

type DownloadRecord = {
  guid: string;
  url: string;
  filename: string;
  frameId?: string;
  targetId?: string;
  beganAt: number;
  state: string;
  path?: string;
  bytes: number;
  done: boolean;
};

const downloads = new Map<string, DownloadRecord>();
let browserCdp: Cdp | null = null;

async function ensureBrowserCdp(): Promise<Cdp> {
  if (browserCdp && !browserCdp.closed) return browserCdp;
  await ensureBrowser();
  const res = await debuggerFetch("/json/version", { signal: AbortSignal.timeout(5000) });
  const info = (await res.json()) as { webSocketDebuggerUrl?: string };
  if (!info.webSocketDebuggerUrl) throw new Error("browser exposed no browser-level debugger url");

  const cdp = await Cdp.connect(info.webSocketDebuggerUrl);
  connections.add(cdp);
  browserCdp = cdp;
  cdp.onClosed(() => {
    connections.delete(cdp);
    if (browserCdp === cdp) browserCdp = null;
  });

  cdp.on("Browser.downloadWillBegin", (p) => {
    downloads.set(p.guid, {
      guid: p.guid,
      beganAt: Date.now(),
      url: p.url ?? "",
      filename: p.suggestedFilename ?? "download",
      frameId: p.frameId === undefined ? undefined : String(p.frameId),
      targetId: p.targetId === undefined ? undefined : String(p.targetId),
      state: "inProgress",
      bytes: 0,
      done: false,
    });
  });
  cdp.on("Browser.downloadProgress", (p) => {
    let d = downloads.get(p.guid);
    if (!d) {
      // A progress event without a matching begin event still describes a
      // real download; synthesize the record rather than losing it.
      d = {
        guid: p.guid,
        beganAt: Date.now(),
        url: "",
        filename: p.filePath ? path.basename(p.filePath) : "download",
        state: "inProgress",
        bytes: 0,
        done: false,
      };
      downloads.set(p.guid, d);
    }
    d.state = p.state ?? d.state;
    d.bytes = p.receivedBytes ?? d.bytes;
    if (p.filePath) d.path = p.filePath;
    if (p.state === "completed" || p.state === "canceled") d.done = true;
  });

  ensureDir(DOWNLOAD_DIR);
  await cdp.send("Browser.setDownloadBehavior", {
    behavior: "allow",
    downloadPath: DOWNLOAD_DIR,
    eventsEnabled: true,
  });
  return cdp;
}

/** Resolve only the named completed download, never an unrelated newest file. */
type DownloadFileSnapshot = Map<string, string>;
function downloadFileIdentity(file: string): string | null {
  try {
    const stat = fs.statSync(file, { bigint: true });
    return stat.isFile() ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":") : null;
  } catch { return null; }
}
function snapshotDownloadFiles(directory: string): DownloadFileSnapshot {
  const files: DownloadFileSnapshot = new Map();
  try {
    for (const entry of fs.readdirSync(directory)) {
      const candidate = path.resolve(directory, entry);
      const identity = downloadFileIdentity(candidate);
      if (identity) files.set(candidate, identity);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw bridgeTargetError("DOWNLOAD_DIRECTORY_UNAVAILABLE", "the configured download directory cannot be inspected");
  }
  return files;
}
function resolveDownloadFile(d: DownloadRecord, directory = DOWNLOAD_DIR, initialFiles?: DownloadFileSnapshot, admittedAt = d.beganAt): string {
  if (!d.path && (!d.filename || path.basename(d.filename) !== d.filename || d.filename === "." || d.filename === "..")) {
    throw bridgeTargetError("DOWNLOAD_PATH_UNCONFIRMED", "the download did not provide a usable filename or path");
  }
  const candidates = d.path ? [d.path] : [path.join(directory, d.filename)];
  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    const previous = initialFiles?.get(resolved);
    // A suggested name is not an exact path when the browser may have renamed
    // a collision to "name (1)". Never return the pre-existing named file.
    if (!d.path && previous) throw bridgeTargetError("DOWNLOAD_PATH_AMBIGUOUS", "the suggested download name already existed; an exact completed file path is required");
    if (previous && downloadFileIdentity(resolved) === previous) continue;
    try {
      const stat = fs.statSync(resolved);
      if (stat.isFile() && stat.size === d.bytes && stat.mtimeMs >= admittedAt - 5) return resolved;
    } catch { /* a completed event can precede the final rename */ }
  }
  throw bridgeTargetError("DOWNLOAD_FILE_UNCONFIRMED", "the named download file is not available yet");
}

export type Locator = number | string | { selector?: number | string; root?: string; exact?: boolean; nth?: number; strict?: boolean; snapshotId?: string; ref?: number };
export type DownloadOptions = { timeoutMs?: number; url?: string | RegExp; filename?: string | RegExp; frameId?: string };
export type ReadTableOptions = { maxRows?: number; maxColumns?: number; maxCellChars?: number; maxChars?: number; includeHidden?: boolean };
export type FrameSelector = string | { id?: string; url?: string | RegExp; loaderId?: string };
export type ActionSpec = { type: "click"; selector: Locator } | { type: "fill"; selector: Locator; value: string }
  | { type: "press"; key: string } | { type: "goto"; url: string };
export type Expectation = { type: "text"; selector?: Locator; text: string; exact?: boolean }
  | { type: "url"; url: string | RegExp }
  | { type: "selector"; selector: Locator; state?: "attached" | "visible" | "hidden" | "detached" }
  | { type: "response"; url: string | RegExp; status?: number }
  | ({ type: "download" } & DownloadOptions);
export type ActionReceipt = { actionAccepted: boolean | null; conditionMatched: boolean; unknown: boolean; evidence: unknown; error?: { code: string; message: string } };

type PageOptions = { bridgeVersion?: BridgeVersion; draftHistory?: DraftHistory; browserTransport?: PageTransport; downloadDirectory?: string; injected?: boolean; externalBridge?: boolean; signal?: AbortSignal };

function matching(value: string, pattern?: string | RegExp): boolean {
  if (pattern === undefined) return true;
  if (typeof pattern === "string") return value === pattern;
  pattern.lastIndex = 0;
  return pattern.test(value);
}

/* ------------------------------------------------------------------ *
 * spaces: isolated browser contexts (own cookies, own storage)
 * ------------------------------------------------------------------ */

export class Space {
  readonly name: string;
  private contextId: string;
  private handles: PageHandle[] = [];

  constructor(name: string, contextId: string) {
    this.name = name;
    this.contextId = contextId;
  }

  get id() {
    return this.contextId;
  }

  /** a new tab inside this isolated context */
  async newPage(url = "about:blank"): Promise<PageHandle> {
    const cdp = await ensureBrowserCdp();
    const { targetId } = await cdp.send("Target.createTarget", { url, browserContextId: this.contextId });
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const targets = await listTargets();
      const t = targets.find((x) => x.id === targetId && x.webSocketDebuggerUrl);
      if (t?.webSocketDebuggerUrl) {
        const { page } = await attachPage(t.webSocketDebuggerUrl);
        this.handles.push(page);
        if (url !== "about:blank") {
          // Target.createTarget returns before the navigation starts
          const nav = Date.now() + 10_000;
          while (Date.now() < nav) {
            const href = await page.url().catch(() => "");
            if (href && href !== "about:blank") break;
            await new Promise((r) => setTimeout(r, 150));
          }
        }
        return page;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error("new page did not appear in the space");
  }

  /** the space's first page, created on demand */
  async page(): Promise<PageHandle> {
    return this.handles[0] ?? (await this.newPage());
  }

  pages(): PageHandle[] {
    return [...this.handles];
  }

  async close() {
    for (const h of this.handles) h.close();
    this.handles = [];
    // Closing a space must never launch or attach to a new browser.  During
    // shutdown the browser may already be gone, so use the existing connection
    // when available and otherwise just discard local handles.
    const cdp = browserCdp;
    if (cdp && !cdp.closed) {
      await cdp.send("Target.disposeBrowserContext", { browserContextId: this.contextId }).catch(() => {});
    }
    spaces.delete(this.name);
  }
}

const spaces = new Map<string, Space>();

export async function getSpace(name: string): Promise<Space> {
  const existing = spaces.get(name);
  if (existing) return existing;
  const cdp = await ensureBrowserCdp();
  const { browserContextId } = await cdp.send("Target.createBrowserContext", { disposeOnDetach: true });
  const space = new Space(name, browserContextId);
  spaces.set(name, space);
  return space;
}

/* ------------------------------------------------------------------ *
 * page-side helpers (installed once per page)
 * ------------------------------------------------------------------ */

const INSTALL = fs.readFileSync(new URL("./page-helpers.js", import.meta.url), "utf8");
const PAGE_HELPERS_VERSION = /\bHELPERS_VER\s*=\s*(['"])([^'"]+)\1/.exec(INSTALL)?.[2] ?? "0.9.2";

/* ------------------------------------------------------------------ *
 * key / mouse helpers
 * ------------------------------------------------------------------ */

type KeySpec = { key: string; code: string; keyCode: number; text?: string };

const NAMED_KEYS: Record<string, KeySpec> = {
  enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  return: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", keyCode: 9 },
  escape: { key: "Escape", code: "Escape", keyCode: 27 },
  esc: { key: "Escape", code: "Escape", keyCode: 27 },
  backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  delete: { key: "Delete", code: "Delete", keyCode: 46 },
  del: { key: "Delete", code: "Delete", keyCode: 46 },
  insert: { key: "Insert", code: "Insert", keyCode: 45 },
  capslock: { key: "CapsLock", code: "CapsLock", keyCode: 20 },
  arrowup: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  up: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  down: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  left: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  right: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  space: { key: " ", code: "Space", keyCode: 32, text: " " },
  spacebar: { key: " ", code: "Space", keyCode: 32, text: " " },
  pagedown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  pgdn: { key: "PageDown", code: "PageDown", keyCode: 34 },
  pageup: { key: "PageUp", code: "PageUp", keyCode: 33 },
  pgup: { key: "PageUp", code: "PageUp", keyCode: 33 },
  home: { key: "Home", code: "Home", keyCode: 36 },
  end: { key: "End", code: "End", keyCode: 35 },
  ...Object.fromEntries(
    Array.from({ length: 12 }, (_, index) => {
      const number = index + 1;
      return [`f${number}`, { key: `F${number}`, code: `F${number}`, keyCode: 111 + number }];
    }),
  ),
};

/**
 * Unshifted / shifted pairs for the US layout. The shifted spelling also
 * carries the Shift bit, so `press("!")` sends Digit1 + Shift rather than the
 * old `code: "Key!"`.
 */
const PUNCTUATION: Record<string, { code: string; keyCode: number; shifted: boolean }> = {
  "`": { code: "Backquote", keyCode: 192, shifted: false },
  "~": { code: "Backquote", keyCode: 192, shifted: true },
  "1": { code: "Digit1", keyCode: 49, shifted: false },
  "!": { code: "Digit1", keyCode: 49, shifted: true },
  "2": { code: "Digit2", keyCode: 50, shifted: false },
  "@": { code: "Digit2", keyCode: 50, shifted: true },
  "3": { code: "Digit3", keyCode: 51, shifted: false },
  "#": { code: "Digit3", keyCode: 51, shifted: true },
  "4": { code: "Digit4", keyCode: 52, shifted: false },
  "$": { code: "Digit4", keyCode: 52, shifted: true },
  "5": { code: "Digit5", keyCode: 53, shifted: false },
  "%": { code: "Digit5", keyCode: 53, shifted: true },
  "6": { code: "Digit6", keyCode: 54, shifted: false },
  "^": { code: "Digit6", keyCode: 54, shifted: true },
  "7": { code: "Digit7", keyCode: 55, shifted: false },
  "&": { code: "Digit7", keyCode: 55, shifted: true },
  "8": { code: "Digit8", keyCode: 56, shifted: false },
  "*": { code: "Digit8", keyCode: 56, shifted: true },
  "9": { code: "Digit9", keyCode: 57, shifted: false },
  "(": { code: "Digit9", keyCode: 57, shifted: true },
  "0": { code: "Digit0", keyCode: 48, shifted: false },
  ")": { code: "Digit0", keyCode: 48, shifted: true },
  "-": { code: "Minus", keyCode: 189, shifted: false },
  "_": { code: "Minus", keyCode: 189, shifted: true },
  "=": { code: "Equal", keyCode: 187, shifted: false },
  "+": { code: "Equal", keyCode: 187, shifted: true },
  "[": { code: "BracketLeft", keyCode: 219, shifted: false },
  "{": { code: "BracketLeft", keyCode: 219, shifted: true },
  "]": { code: "BracketRight", keyCode: 221, shifted: false },
  "}": { code: "BracketRight", keyCode: 221, shifted: true },
  "\\": { code: "Backslash", keyCode: 220, shifted: false },
  "|": { code: "Backslash", keyCode: 220, shifted: true },
  ";": { code: "Semicolon", keyCode: 186, shifted: false },
  ":": { code: "Semicolon", keyCode: 186, shifted: true },
  "'": { code: "Quote", keyCode: 222, shifted: false },
  '"': { code: "Quote", keyCode: 222, shifted: true },
  ",": { code: "Comma", keyCode: 188, shifted: false },
  "<": { code: "Comma", keyCode: 188, shifted: true },
  ".": { code: "Period", keyCode: 190, shifted: false },
  ">": { code: "Period", keyCode: 190, shifted: true },
  "/": { code: "Slash", keyCode: 191, shifted: false },
  "?": { code: "Slash", keyCode: 191, shifted: true },
};

const KEY_ALIASES: Record<string, string> = {
  alt: "Alt",
  option: "Alt",
  ctrl: "Control",
  control: "Control",
  cmd: "Meta",
  command: "Meta",
  meta: "Meta",
  win: "Meta",
  windows: "Meta",
  shift: "Shift",
};

const SHIFTED_BY_CODE: Record<string, string> = {};
const UNSHIFTED_BY_CODE: Record<string, string> = {};
for (const [character, spec] of Object.entries(PUNCTUATION)) {
  if (spec.shifted) SHIFTED_BY_CODE[spec.code] = character;
  else UNSHIFTED_BY_CODE[spec.code] = character;
}

export type KeyEvent = {
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  nativeVirtualKeyCode: number;
  modifiers: number;
  text?: string;
};

export function keyParams(chord: string): KeyEvent {
  const raw = String(chord ?? "");
  // A bare "+" is a key, not an empty chord.
  const parts = (raw === "+" ? ["+"] : raw.split("+")).map((part) => part.trim()).filter(Boolean);
  const token = parts.pop() ?? "";
  let modifiers = 0;
  for (const part of parts) {
    const name = KEY_ALIASES[part.toLowerCase()];
    if (name) modifiers |= MODIFIER_BITS[name.toLowerCase()] ?? 0;
  }

  const named = NAMED_KEYS[token.toLowerCase()];
  if (named) {
    return {
      key: named.key,
      code: named.code,
      windowsVirtualKeyCode: named.keyCode,
      nativeVirtualKeyCode: named.keyCode,
      modifiers,
      text: named.text && (modifiers & (1 | 2 | 4)) === 0 ? named.text : undefined,
    };
  }

  if (token.length === 1) {
    const lower = token.toLowerCase();
    if (/[a-z]/.test(lower)) {
      const shifted = (modifiers & 8) !== 0;
      const key = shifted ? lower.toUpperCase() : lower;
      return {
        key,
        code: `Key${lower.toUpperCase()}`,
        windowsVirtualKeyCode: lower.toUpperCase().charCodeAt(0),
        nativeVirtualKeyCode: lower.toUpperCase().charCodeAt(0),
        modifiers,
        text: (modifiers & (1 | 2 | 4)) === 0 ? key : undefined,
      };
    }
    const punctuation = PUNCTUATION[token];
    if (punctuation) {
      if (punctuation.shifted) modifiers |= 8;
      const shifted = (modifiers & 8) !== 0;
      const key = shifted
        ? (SHIFTED_BY_CODE[punctuation.code] ?? token)
        : (UNSHIFTED_BY_CODE[punctuation.code] ?? token);
      return {
        key,
        code: punctuation.code,
        windowsVirtualKeyCode: punctuation.keyCode,
        nativeVirtualKeyCode: punctuation.keyCode,
        modifiers,
        text: (modifiers & (1 | 2 | 4)) === 0 ? key : undefined,
      };
    }
  }

  // Unknown named key: forward it as-is rather than inventing a KeyX code.
  return {
    key: token,
    code: token.length === 1 ? `Key${token.toUpperCase()}` : token,
    windowsVirtualKeyCode: token.length === 1 ? token.toUpperCase().charCodeAt(0) : 0,
    nativeVirtualKeyCode: token.length === 1 ? token.toUpperCase().charCodeAt(0) : 0,
    modifiers,
  };
}

/* ------------------------------------------------------------------ *
 * PageHandle
 * ------------------------------------------------------------------ */

export type DialogPolicy = "auto" | "accept" | "dismiss";

/** a drag endpoint is an element locator or raw viewport coordinates */
type DragPoint = { x: number; y: number };
type DragTarget = number | string | DragPoint;

/** CDP Input.dispatchMouseEvent modifier bitmask */
const MODIFIER_BITS: Record<string, number> = {
  alt: 1,
  ctrl: 2,
  control: 2,
  meta: 4,
  command: 4,
  cmd: 4,
  shift: 8,
};

const BUTTON_BITS: Record<string, number> = { left: 1, right: 2, middle: 4 };

export function modifierMask(modifiers?: string[]): number {
  let mask = 0;
  for (const name of modifiers ?? []) mask |= MODIFIER_BITS[String(name).toLowerCase()] ?? 0;
  return mask;
}

/**
 * Rounded points from a to b, excluding the start and including the end.
 * Canvas editors judge "drag" against "click" by the distance travelled
 * between pointermove events, so teleporting to the target reads as a click.
 */
export function interpolatePath(from: DragPoint, to: DragPoint, steps: number): DragPoint[] {
  const count = Math.max(1, Math.min(Math.floor(steps), 200));
  const points: DragPoint[] = [];
  for (let i = 1; i <= count; i++) {
    points.push({
      x: Math.round(from.x + ((to.x - from.x) * i) / count),
      y: Math.round(from.y + ((to.y - from.y) * i) / count),
    });
  }
  return points;
}

function isDragPoint(target: DragTarget): target is DragPoint {
  return typeof target === "object" && target !== null && "x" in target && "y" in target;
}

function describeDragTarget(target: DragTarget): string {
  return isDragPoint(target) ? `${Math.round(target.x)},${Math.round(target.y)}` : String(target);
}

export class PageHandle {
  private cdp: PageTransport;
  private readonly sourceTransport: PageTransport;
  private readonly draftHistory: DraftHistory;
  private readonly options: PageOptions;
  private readonly operationScope = new AsyncLocalStorage<{ deadline: number; controller: AbortController }>();
  private injectedDownloads: Map<string, DownloadRecord> | null = null;
  private wsUrl: string;
  private knownTargetIds: Set<string>;
  private installed = false;
  private dialogPolicy: DialogPolicy = "auto";
  private dialogPolicyConfigured = false;
  private lastDialog: { type: string; message: string; at: number } | null = null;
  private netInFlight = 0;
  private lastNetworkAt = Date.now();
  private networkEnabled = false;
  private accessibilityEnabled = false;
  private accessibilityEnablePromise: Promise<void> | null = null;
  /** last known pointer position, so an interpolated move has an origin */
  private pointer: DragPoint | null = null;

  private chooser: { backendNodeId?: number; mode?: string } | null = null;

  constructor(cdp: PageTransport, wsUrl: string, knownTargetIds: Set<string>, options: PageOptions = {}) {
    this.options = options;
    this.sourceTransport = cdp;
    this.draftHistory = options.draftHistory ?? new Map();
    this.cdp = {
      on: (event, listener) => cdp.on(event, listener),
      close: () => cdp.close?.(),
      send: (method, params = {}, timeoutMs) => this.sendToTransport(cdp, method, params, timeoutMs),
    };
    this.wsUrl = wsUrl;
    this.knownTargetIds = knownTargetIds;
    cdp.on("Page.fileChooserOpened", (p) => {
      this.chooser = { backendNodeId: p.backendNodeId, mode: p.mode };
    });
    cdp.on("Page.javascriptDialogOpening", (p) => {
      this.lastDialog = { type: p.type, message: p.message, at: Date.now() };
      // An injected handle can be created just to observe a shared tab. Merely
      // reading it must not accept a prompt belonging to another task/user.
      if (this.options.injected && !this.dialogPolicyConfigured) return;
      // A beforeunload prompt silently accepted loses the page's unsaved work.
      const accepted = this.dialogPolicy === "auto"
        ? p.type !== "beforeunload"
        : this.dialogPolicy === "accept";
      this.cdp
        .send("Page.handleJavaScriptDialog", {
          accept: accepted,
          promptText: accepted ? "" : undefined,
        })
        .catch(() => {});
    });
    cdp.on("Network.requestWillBeSent", () => {
      this.netInFlight++;
      this.lastNetworkAt = Date.now();
    });
    // a navigation or context reset wipes window.__mai, so re-install on demand
    cdp.on("Page.frameNavigated", (p) => {
      if (!p?.frame?.parentId) this.installed = false;
    });
    cdp.on("Runtime.executionContextsCleared", () => {
      this.installed = false;
    });
    const done = () => {
      this.netInFlight = Math.max(0, this.netInFlight - 1);
      this.lastNetworkAt = Date.now();
    };
    cdp.on("Network.loadingFinished", done);
    cdp.on("Network.loadingFailed", done);
  }

  private async sendToTransport(transport: PageTransport, method: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<any> {
    const scope = this.operationScope.getStore();
    if (this.options.signal?.aborted || scope?.controller.signal.aborted) throw bridgeTargetError("CANCELLED", "page operation was cancelled");
    const remaining = scope ? scope.deadline - Date.now() : Infinity;
    if (remaining <= 0) throw bridgeTargetError("DEADLINE_EXCEEDED", "page operation deadline exceeded");
    return await transport.send(method, params, Number.isFinite(remaining) ? Math.min(timeoutMs ?? 60_000, Math.max(1, remaining)) : timeoutMs);
  }

  private async ensureNetwork(): Promise<void> {
    if (this.networkEnabled) return;
    // Bound the buffers: a long-lived tab otherwise retains every response
    // body and request header the debugger has seen.
    await this.cdp.send(
      "Network.enable",
      { maxTotalBufferSize: 20 * 1024 * 1024, maxResourceBufferSize: 5 * 1024 * 1024 },
      10_000,
    );
    this.networkEnabled = true;
  }

  private async evaluate(expression: string, timeoutMs = 30_000): Promise<any> {
    const r = await this.cdp.send(
      "Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true, userGesture: true },
      timeoutMs,
    );
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(d.exception?.description ?? d.text ?? "page evaluation failed");
    }
    // NaN/Infinity/BigInt/-0 arrive as unserializableValue rather than value.
    if (r.result && "unserializableValue" in r.result && r.result.unserializableValue !== undefined) {
      const raw = String(r.result.unserializableValue);
      if (raw === "NaN") return Number.NaN;
      if (raw === "Infinity") return Number.POSITIVE_INFINITY;
      if (raw === "-Infinity") return Number.NEGATIVE_INFINITY;
      if (raw === "-0") return -0;
      if (/n$/.test(raw)) {
        try {
          return BigInt(raw.slice(0, -1));
        } catch {
          return raw;
        }
      }
      return raw;
    }
    return r.result?.value;
  }

  private async ensureHelpers() {
    if (this.installed) {
      // cheap guard: the context may have been replaced by a same-document nav
      const alive = await this.evaluate(
        `typeof window.__mai !== 'undefined' && window.__mai.contractVersion === 2 && globalThis.__rawHelpersVer === ${JSON.stringify(PAGE_HELPERS_VERSION)}`,
      );
      if (alive) return;
      this.installed = false;
    }
    await this.evaluate(INSTALL);
    this.installed = true;
  }

  private async evaluateWithHelpers(expression: string, timeoutMs = 30_000, awaitValue = false, retried = false): Promise<any> {
    if (!this.installed) {
      const value = await this.evaluate(`(() => { ${INSTALL}; return (${expression}); })()`, timeoutMs);
      this.installed = true;
      return value;
    }
    const verLiteral = JSON.stringify(PAGE_HELPERS_VERSION);
    const fused = `(${awaitValue ? 'async ' : ''}() => { if (typeof window.__mai === 'undefined' || window.__mai.contractVersion !== 2 || globalThis.__rawHelpersVer !== ${verLiteral}) return { __rawNeedHelpers: true }; return { __rawOk: true, value: ${awaitValue ? 'await ' : ''}(${expression}) }; })()`;
    const out = await this.evaluate(fused, timeoutMs);
    if (out && typeof out === "object" && out.__rawOk === true) {
      return out.value;
    }
    if (!retried && out && typeof out === "object" && out.__rawNeedHelpers === true) {
      this.installed = false;
      return await this.evaluateWithHelpers(expression, timeoutMs, awaitValue, true);
    }
    return out;
  }

  private async elementBox(selector: Locator, forAction = true) {
    const box = await this.evaluateWithHelpers(
      `(() => { const el = window.__mai.resolve(${JSON.stringify(selector)}, {strict:true}); return el ? window.__mai.rect(el${forAction ? "" : ", false"}) : null; })()`,
    );
    if (!box) throw new Error(`element not found: ${String(selector)}`);
    return box as { x: number; y: number; w: number; h: number };
  }

  /* ---------------------------- pages ---------------------------- */

  /** open a new tab and return its own handle */
  async newTab(url = "about:blank", opts: { active?: boolean } = {}): Promise<PageHandle> {
    const target = await newPageTarget(url, opts.active !== false);
    if (!target.webSocketDebuggerUrl) throw new Error("new tab has no debugger url");
    const page = (await attachPage(target.webSocketDebuggerUrl)).page;
    if (url !== "about:blank") {
      // /json/new returns before the navigation starts; wait for it to leave about:blank
      const deadline = Date.now() + 10_000;
      let delay = 25;
      while (Date.now() < deadline) {
        const href = await page.url().catch(() => "");
        if (href && href !== "about:blank") break;
        await new Promise((r) => setTimeout(r, Math.min(delay, Math.max(1, deadline - Date.now()))));
        delay = Math.min(150, delay * 2);
      }
    }
    return page;
  }

  /** attach to one existing tab by exact target id or exact URL */
  async attachTab(selector: TabSelector): Promise<PageHandle> {
    const target = await resolvePageTarget(selector);
    return (await attachPage(target.webSocketDebuggerUrl!)).page;
  }

  /** activate and attach to one existing tab by exact target id or exact URL */
  async switchTab(selector: TabSelector): Promise<PageHandle> {
    const target = await resolvePageTarget(selector);
    await targetHttpAction("activate", target.id);
    return (await attachPage(target.webSocketDebuggerUrl!)).page;
  }

  /** activate this tab, or another tab selected by exact target id or URL */
  async activateTab(selector?: TabSelector): Promise<void> {
    const targetId = selector === undefined ? targetIdFromWebSocketUrl(this.wsUrl) : (await resolvePageTarget(selector)).id;
    await targetHttpAction("activate", targetId);
  }

  /** close the actual Edge/Chrome tab, not just this JavaScript handle */
  async closeTab(selector?: TabSelector): Promise<void> {
    const currentId = targetIdFromWebSocketUrl(this.wsUrl);
    const targetId = selector === undefined ? currentId : (await resolvePageTarget(selector)).id;
    await targetHttpAction("close", targetId);
    if (targetId === currentId) this.close();
  }

  /** restore Edge's most recently closed tab through the extension bridge */
  async restoreClosedTab(): Promise<{ tab?: TargetInfo; window?: { id?: number; tabs?: TargetInfo[] } }> {
    const res = await debuggerFetch("/json/restore", { method: "POST", signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`could not restore the most recently closed tab: ${res.status} ${await res.text()}`.trim());
    return (await res.json()) as { tab?: TargetInfo; window?: { id?: number; tabs?: TargetInfo[] } };
  }

  /** stable CDP target id for this handle */
  targetId(): string {
    return targetIdFromWebSocketUrl(this.wsUrl);
  }

  /**
   * A click that opens a new tab leaves this handle behind — call this to get a
   * handle for the popup. Only considers tabs created after this handle was made.
   * Prefer waitForPopup(action) when unrelated tabs may open concurrently.
   */
  async followPopup(opts: { timeoutMs?: number } = {}): Promise<PageHandle> {
    const deadline = Date.now() + (opts.timeoutMs ?? 8000);
    while (Date.now() < deadline) {
      const targets = await listTargets();
      const fresh = targets.filter((t) =>
        t.type === "page" &&
        t.webSocketDebuggerUrl &&
        !this.knownTargetIds.has(t.id) &&
        !attached.has(t.webSocketDebuggerUrl)
      );
      const pick = fresh[fresh.length - 1];
      if (pick?.webSocketDebuggerUrl) {
        this.knownTargetIds.add(pick.id);
        return (await attachPage(pick.webSocketDebuggerUrl)).page;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error("no new tab appeared");
  }

  /** run an action and attach only to a tab created after that action began */
  async waitForPopup(action: () => Promise<unknown>, opts: { timeoutMs?: number } = {}): Promise<PageHandle> {
    const before = new Set((await listTargets()).filter((target) => target.type === "page").map((target) => target.id));
    await action();
    const deadline = Date.now() + (opts.timeoutMs ?? 8000);
    while (Date.now() < deadline) {
      const targets = await listTargets();
      const pick = targets.find((target) =>
        target.type === "page" && target.webSocketDebuggerUrl && !before.has(target.id)
      );
      if (pick?.webSocketDebuggerUrl) {
        this.knownTargetIds.add(pick.id);
        return (await attachPage(pick.webSocketDebuggerUrl)).page;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error("no new tab appeared");
  }

  /** every open tab known to the browser */
  async tabs() {
    const targets = await listTargets();
    return targets
      .filter((t) => t.type === "page")
      .map((t) => ({
        id: t.id,
        title: t.title ?? "",
        url: t.url,
        active: t.active,
        windowId: t.windowId,
        attached: attached.has(t.webSocketDebuggerUrl ?? ""),
      }));
  }

  close() {
    if (!this.options.injected) {
      this.cdp.close?.();
      attached.delete(this.wsUrl);
      for (const connection of connections) if (connection === this.sourceTransport) connections.delete(connection);
    }
    return "tab handle closed (the tab itself stays open)";
  }

  /* ---------------------------- navigation ---------------------------- */

  /** Run an action that navigates, and wait for the resulting document. */
  async waitForNavigation(action: () => Promise<unknown>, opts: { timeoutMs?: number } = {}): Promise<unknown> {
    return await this.withDeadline(opts.timeoutMs ?? 30_000, async () => {
      const { signal } = this.operationScope.getStore()!.controller;
      await this.cdp.send("Page.enable");
      const mainId = (await this.cdp.send("Page.getFrameTree")).frameTree?.frame?.id;
      if (signal.aborted) throw bridgeTargetError("CANCELLED", "navigation wait was cancelled");
      // Ignore loads from the previous document and history events from child frames.
      let committed = false;
      let settle!: () => void;
      const loaded = new Promise<void>((resolve) => { settle = resolve; });
      const listeners: Array<() => void> = [];
      const cleanup = () => {
        for (const off of listeners.splice(0)) off();
        signal.removeEventListener("abort", cleanup);
        settle();
      };
      // A callback can outlive the deadline or never return at all.
      signal.addEventListener("abort", cleanup, { once: true });
      try {
        listeners.push(this.cdp.on("Page.frameNavigated", ({ frame }) => {
          if (frame && !frame.parentId) committed = true;
        }));
        listeners.push(this.cdp.on("Page.loadEventFired", () => { if (committed) settle(); }));
        listeners.push(this.cdp.on("Page.navigatedWithinDocument", ({ frameId }) => {
          if (mainId && frameId === mainId) settle();
        }));
        const value = await action();
        await loaded;
        if (signal.aborted) throw bridgeTargetError("CANCELLED", "navigation wait was cancelled");
        this.installed = false;
        return value;
      } finally { cleanup(); }
    });
  }

  async goto(url: string, timeoutMs = 30_000) {
    const target = normalizeUrl(url);
    this.lastNetworkAt = Date.now();
    await this.waitForNavigation(async () => {
      const r = await this.cdp.send("Page.navigate", { url: target }, timeoutMs);
      if (r.errorText) throw new Error(`navigation failed: ${r.errorText}`);
    }, {timeoutMs});
    return this.url();
  }

  async reload(timeoutMs = 30_000) {
    await this.waitForNavigation(() => this.cdp.send("Page.reload", {}), {timeoutMs});
    return this.url();
  }

  async back(timeoutMs = 30_000) {
    await this.waitForNavigation(() => this.evaluate("(history.back(), 'ok')"), { timeoutMs });
    return this.url();
  }

  url(): Promise<string> {
    return this.evaluate("location.href");
  }

  title(): Promise<string> {
    return this.evaluate("document.title");
  }

  /* ---------------------------- reading ---------------------------- */

  async snapshotData(opts: { scope?: "full" | "viewport"; root?: Locator; max?: number } = {}) {
    return this.evaluateWithHelpers(`window.__mai.snapshotData(${JSON.stringify(opts)})`);
  }

  async readTable(selector: Locator, opts: ReadTableOptions = {}) {
    return this.evaluateWithHelpers(`window.__mai.readTable(${JSON.stringify(selector)}, ${JSON.stringify(opts)})`);
  }

  async scrollContainer(selector?: Locator, opts: { x?: number; y?: number; dx?: number; dy?: number } = {}) {
    return this.evaluateWithHelpers(`window.__mai.scrollContainer(${JSON.stringify(selector)}, ${JSON.stringify(opts)})`);
  }

  async scrollInfo(selector?: Locator) {
    return this.evaluateWithHelpers(`window.__mai.scrollInfo(${JSON.stringify(selector)})`);
  }

  async snapshot(opts: { scope?: "full" | "viewport"; root?: string; max?: number } = {}): Promise<string> {
    return this.evaluateWithHelpers(`window.__mai.snapshot(${JSON.stringify(opts ?? {})})`);
  }

  text(selector?: Locator): Promise<string> {
    if (selector === undefined || selector === null) {
      return this.evaluate("document.body ? document.body.innerText : ''");
    }
    return this.evaluateWithHelpers(
      `(() => { const el = window.__mai.find(${JSON.stringify(selector)}); return el ? (el.innerText || el.textContent || '') : ''; })()`,
    );
  }

  html(selector?: Locator): Promise<string> {
    if (selector === undefined || selector === null) {
      return this.evaluate("document.documentElement.outerHTML");
    }
    return this.evaluateWithHelpers(
      `(() => { const el = window.__mai.find(${JSON.stringify(selector)}); return el ? el.outerHTML : ''; })()`,
    );
  }

  eval(js: string): Promise<any> {
    return this.ensureHelpers().then(() => this.evaluate(js));
  }

  /**
   * Subscribe to a CDP event on this tab, e.g. Page.screencastFrame or
   * Network.responseReceived. Returns an unsubscribe function. Listener
   * errors are isolated by the transport and never break later listeners.
   */
  on(event: string, cb: (params: any) => void): () => void {
    return this.cdp.on(event, cb);
  }

  /** element description for one locator, or null */
  async find(selector: Locator) {
    return this.evaluateWithHelpers(
      `(() => { const el = window.__mai.find(${JSON.stringify(selector)}); return el ? window.__mai.describe(el) : null; })()`,
    );
  }

  /** element descriptions for every match of a locator */
  async findAll(selector: Locator) {
    return this.evaluateWithHelpers(`window.__mai.findAll(${JSON.stringify(selector)}).slice(0, 50).map(window.__mai.describe)`);
  }

  /** how many elements a locator matches (any locator syntax) */
  async count(selector: Locator): Promise<number> {
    return (await this.evaluateWithHelpers(`window.__mai.findAll(${JSON.stringify(selector)}).length`)) as number;
  }

  /* ---------------------------- input ---------------------------- */

  async click(
    selector: Locator,
    opts: { double?: boolean; button?: "left" | "right" | "middle"; modifiers?: string[]; timeoutMs?: number; strict?: boolean } = {},
  ) {
    if (this.options.injected && this.options.externalBridge !== false) {
      return await this.cdp.send("Raw.click", { selector, options: opts, helpersVersion: PAGE_HELPERS_VERSION, helpersSource: INSTALL });
    }
    const box = await this.elementBox(selector);
    const button = opts.button ?? "left";
    const buttons = BUTTON_BITS[button] ?? 1;
    const modifiers = modifierMask(opts.modifiers);
    const clickCount = opts.double ? 2 : 1;
    await this.mouseMove(box.x, box.y, { modifiers: opts.modifiers });
    for (let i = 1; i <= clickCount; i++) {
      // `button` says which button this event is about; `buttons` says which
      // buttons are currently held. Canvas and drag handlers read the latter.
      await this.cdp.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: box.x,
        y: box.y,
        button,
        buttons,
        clickCount: i,
        modifiers,
      });
      await this.cdp.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: box.x,
        y: box.y,
        button,
        buttons: 0,
        clickCount: i,
        modifiers,
      });
    }
    return `clicked ${String(selector)} at ${Math.round(box.x)},${Math.round(box.y)}`;
  }

  dblclick(selector: Locator, opts: { modifiers?: string[] } = {}) {
    return this.click(selector, { double: true, modifiers: opts.modifiers });
  }

  async hover(selector: Locator, opts: { steps?: number; delay?: number } = {}) {
    const box = await this.elementBox(selector);
    await this.mouseMove(box.x, box.y, opts);
    return `hovered ${String(selector)}`;
  }

  private async resolveDragPoint(target: DragTarget): Promise<DragPoint> {
    if (isDragPoint(target)) return { x: Number(target.x), y: Number(target.y) };
    const box = await this.elementBox(target as Locator);
    return { x: box.x, y: box.y };
  }

  /** move the pointer; steps > 1 interpolates from the last known position */
  async mouseMove(x: number, y: number, opts: { steps?: number; delay?: number; modifiers?: string[] } = {}) {
    const steps = Math.max(1, Math.min(Math.floor(opts.steps ?? 1), 200));
    const delay = Math.max(0, opts.delay ?? 0);
    const modifiers = modifierMask(opts.modifiers);
    const from = this.pointer;
    if (steps === 1 || !from) {
      this.pointer = { x, y };
      await this.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, modifiers });
      return `moved to ${Math.round(x)},${Math.round(y)}`;
    }
    for (const point of interpolatePath(from, { x, y }, steps)) {
      this.pointer = point;
      await this.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y, modifiers });
      if (delay) await this.sleep(delay);
    }
    return `moved to ${Math.round(x)},${Math.round(y)} in ${steps} steps`;
  }

  /** press and hold a mouse button at a viewport point */
  async mouseDown(
    x: number,
    y: number,
    opts: { button?: "left" | "right" | "middle"; modifiers?: string[]; clickCount?: number } = {},
  ) {
    const button = opts.button ?? "left";
    this.pointer = { x, y };
    await this.cdp.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button,
      buttons: BUTTON_BITS[button] ?? 1,
      clickCount: opts.clickCount ?? 1,
      modifiers: modifierMask(opts.modifiers),
    });
    return `mouse down (${button}) at ${Math.round(x)},${Math.round(y)}`;
  }

  /** release a held mouse button at a viewport point */
  async mouseUp(
    x: number,
    y: number,
    opts: { button?: "left" | "right" | "middle"; modifiers?: string[]; clickCount?: number } = {},
  ) {
    const button = opts.button ?? "left";
    this.pointer = { x, y };
    await this.cdp.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button,
      buttons: 0,
      clickCount: opts.clickCount ?? 1,
      modifiers: modifierMask(opts.modifiers),
    });
    return `mouse up (${button}) at ${Math.round(x)},${Math.round(y)}`;
  }

  /**
   * Drag a locator or a raw viewport point onto another. Canvas editors
   * (React Flow, Konva, tldraw, Dify) decide "drag" versus "click" from how
   * far the pointer travelled between moves, so the whole path is paced
   * instead of teleporting to the target.
   */
  async dragAndDrop(
    source: DragTarget,
    target: DragTarget,
    opts: { steps?: number; delay?: number; modifiers?: string[]; dropDelay?: number } = {},
  ) {
    const a = await this.resolveDragPoint(source);
    const b = await this.resolveDragPoint(target);
    const steps = Math.max(1, Math.min(Math.floor(opts.steps ?? 12), 200));
    const delay = Math.max(0, opts.delay ?? 8);
    const modifiers = modifierMask(opts.modifiers);

    await this.mouseMove(a.x, a.y);
    await this.mouseDown(a.x, a.y, { modifiers: opts.modifiers });
    if (delay) await this.sleep(delay);

    for (const point of interpolatePath(a, b, steps)) {
      await this.cdp.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: point.x,
        y: point.y,
        button: "left",
        buttons: 1,
        modifiers,
      });
      if (delay) await this.sleep(delay);
    }
    this.pointer = b;

    if (opts.dropDelay) await this.sleep(opts.dropDelay);
    await this.mouseUp(b.x, b.y, { modifiers: opts.modifiers });
    return `dragged ${describeDragTarget(source)} → ${describeDragTarget(target)} (${steps} steps)`;
  }

  /**
   * Write text into a field. Rich editors own their own document model, so a
   * plain `el.value = x` is silently discarded there. The page-side helper
   * probes Monaco, CodeMirror 5/6 and contenteditable first, then reports
   * which strategy actually ran, so a no-op is never mistaken for a write.
   */
  async setValue(
    selector: Locator,
    value: string,
    opts: { append?: boolean; notifyChange?: boolean } = {},
  ) {
    const options = { append: opts.append === true, notifyChange: opts.notifyChange !== false };
    const res = (await this.evaluateWithHelpers(
      `window.__mai.setValue(${JSON.stringify(selector)}, ${JSON.stringify(value)}, ${JSON.stringify(options)})`,
    )) as { ok: boolean; strategy: string; detail?: string; length?: number } | null;
    if (!res || !res.ok) {
      throw new Error(`could not write into ${String(selector)}: ${res?.detail ?? "the page returned no result"}`);
    }
    return { strategy: res.strategy, length: res.length ?? String(value).length };
  }

  async fill(selector: Locator, value: string, opts: { clearFirst?: boolean } = {}) {
    const res = await this.setValue(selector, value, { append: opts.clearFirst === false });
    return `filled ${String(selector)} with "${String(value).slice(0, 60)}" via ${res.strategy}`;
  }

  /** keeps the old name working */
  type(selector: Locator, value: string) {
    return this.fill(selector, value);
  }

  async press(key: string) {
    const k = keyParams(key);
    await this.cdp.send("Input.dispatchKeyEvent", {
      type: k.text ? "keyDown" : "rawKeyDown",
      key: k.key,
      code: k.code,
      windowsVirtualKeyCode: k.windowsVirtualKeyCode,
      nativeVirtualKeyCode: k.nativeVirtualKeyCode,
      modifiers: k.modifiers,
      text: k.text,
      unmodifiedText: k.text,
    });
    await this.cdp.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: k.key,
      code: k.code,
      windowsVirtualKeyCode: k.windowsVirtualKeyCode,
      nativeVirtualKeyCode: k.nativeVirtualKeyCode,
      modifiers: k.modifiers,
    });
    return `pressed ${key}`;
  }

  async typeText(text: string, opts: { delay?: number } = {}) {
    // A single insertText is one round trip instead of two per character.
    // With a delay the caller wants real key events, so keep the old path.
    if (!opts.delay) {
      await this.cdp.send("Input.insertText", { text });
      return `typed ${text.length} chars`;
    }
    for (const ch of text) {
      await this.cdp.send("Input.dispatchKeyEvent", { type: "keyDown", text: ch, key: ch, unmodifiedText: ch });
      await this.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: ch });
      await new Promise((r) => setTimeout(r, opts.delay));
    }
    return `typed ${text.length} chars`;
  }

  async selectOption(
    selector: Locator,
    value: string | { value?: string; label?: string; index?: number },
  ) {
    const wanted = typeof value === "object" && value !== null ? value : { value: String(value) };
    const res = await this.evaluateWithHelpers(`(() => {
      const el = window.__mai.find(${JSON.stringify(selector)}, {strict:true});
      if (!el || el.tagName !== 'SELECT') return { error: 'element not found or not a select' };
      const wanted = ${JSON.stringify(wanted)};
      const options = [...el.options];
      const option = wanted.index !== undefined
        ? options[Number(wanted.index)]
        : options.find((item) => item.value === wanted.value || item.label === wanted.label || item.text === wanted.label);
      if (!option) return { error: 'no matching option' };
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')?.set;
      if (setter) setter.call(el, option.value); else el.value = option.value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { value: el.value, label: option.label };
    })()`);
    if (!res || res.error) throw new Error(res?.error ?? "could not select option");
    return `selected "${res.value}"`;
  }

  async setInputFiles(selector: Locator, files: string | string[]) {
    const list = (Array.isArray(files) ? files : [files]).map((f) => path.resolve(f));
    for (const f of list) {
      if (!fs.existsSync(f)) throw new Error(`file not found: ${f}`);
    }
    await this.ensureHelpers();
    await this.cdp.send("DOM.enable").catch(() => {});
    // Resolve through the same locator engine as every other method, then
    // describe its backend node directly. DOM.requestNode depends on a
    // frontend document mirror and can return nodeId=0 before DOM.getDocument.
    const evaluated = await this.cdp.send("Runtime.evaluate", {
      expression: `window.__mai.find(${JSON.stringify(selector)}, {strict:true})`,
      returnByValue: false,
      objectGroup: "raw-file-input",
      userGesture: true,
    });
    if (evaluated?.exceptionDetails) throw new Error(evaluated.exceptionDetails.exception?.description ?? evaluated.exceptionDetails.text ?? "file input resolution failed");
    const objectId = evaluated?.result?.objectId;
    if (!objectId) throw new Error(`element not found: ${String(selector)}`);
    try {
      const { node } = await this.cdp.send("DOM.describeNode", { objectId });
      const backendNodeId = node?.backendNodeId;
      if (!Number.isInteger(backendNodeId) || backendNodeId <= 0) throw new Error(`element not found: ${String(selector)}`);
      await this.cdp.send("DOM.setFileInputFiles", { backendNodeId, files: list });
    } finally {
      await this.cdp.send("Runtime.releaseObject", { objectId }).catch(() => {});
    }
    return `attached ${list.length} file(s) to ${String(selector)}`;
  }

  /* ---------------------------- waiting ---------------------------- */

  sleep(ms: number): Promise<void> {
    const signal = this.operationScope.getStore()?.controller.signal ?? this.options.signal;
    if (signal?.aborted) return Promise.reject(bridgeTargetError("CANCELLED", "page operation was cancelled"));
    return new Promise((resolve, reject) => {
      const abort = () => { clearTimeout(timer); reject(bridgeTargetError("CANCELLED", "page operation was cancelled")); };
      const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, Math.max(0, ms));
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  async waitForSelector(selector: Locator, opts: { timeout?: number; timeoutMs?: number; state?: "attached" | "visible" | "hidden" | "detached" } = {}) {
    const state = opts.state ?? "visible";
    const deadline = Date.now() + (opts.timeoutMs ?? opts.timeout ?? 15_000);
    let delay = 25;
    while (Date.now() < deadline) {
      const ok = await this.evaluateWithHelpers(`(() => {
        const el = window.__mai.find(${JSON.stringify(selector)});
        const state = ${JSON.stringify(state)};
        if (state === 'attached') return !!el;
        if (state === 'detached') return !el;
        if (state === 'hidden') return !el || !window.__mai.visible(el);
        return !!el && window.__mai.visible(el);
      })()`);
      if (ok) return `selector ${selector} is ${state}`;
      await new Promise((r) => setTimeout(r, Math.min(delay, Math.max(1, deadline - Date.now()))));
      delay = Math.min(150, delay * 2);
    }
    throw new Error(`timed out waiting for ${selector} to be ${state}`);
  }

  /**
   * Resolve when this page receives a network response the predicate accepts.
   * The predicate runs in the host process, so it can inspect status, url,
   * headers and resource type instead of being serialised into the page.
   */
  async waitForResponse(
    predicate: string | RegExp | ((response: { url: string; status: number; mimeType?: string; resourceType?: string; headers?: Record<string, string>; requestId?: string }) => boolean | Promise<boolean>),
    opts: { timeout?: number; resourceType?: string; status?: number } = {},
  ) {
    const timeout = opts.timeout ?? 30_000;
    return await this.withDeadline(timeout, async () => {
      await this.ensureNetwork();
      return await new Promise<string>((resolve, reject) => {
        let settled = false;
        const signal = this.operationScope.getStore()?.controller.signal;
        if (signal?.aborted) { reject(bridgeTargetError("CANCELLED", "response wait was cancelled")); return; }
        let off = () => {};
        const stop = () => { settled = true; off(); signal?.removeEventListener("abort", abort); };
        const abort = () => { stop(); reject(bridgeTargetError("CANCELLED", "response wait was cancelled")); };
        signal?.addEventListener("abort", abort, { once: true });
        off = this.cdp.on("Network.responseReceived", (event: any) => {
          void (async () => {
            const response = {
              url: String(event?.response?.url ?? ""), status: Number(event?.response?.status ?? 0),
              mimeType: event?.response?.mimeType as string | undefined, resourceType: event?.type as string | undefined,
              headers: event?.response?.headers as Record<string, string> | undefined, requestId: event?.requestId as string | undefined,
            };
            if (opts.resourceType && String(response.resourceType ?? "").toLowerCase() !== opts.resourceType.toLowerCase()) return;
            if (opts.status !== undefined && response.status !== opts.status) return;
            const accepted = typeof predicate === "function" ? await predicate(response)
              : predicate instanceof RegExp ? matching(response.url, predicate) : response.url.includes(predicate);
            if (!accepted || settled) return;
            stop(); resolve(response.status + " " + response.url);
          })().catch((error) => { if (!settled) { stop(); reject(error); } });
        });
      });
    });
  }

  /**
   * Wait for a DOM change that makes the condition true, driven by a
   * MutationObserver inside the page instead of a polling loop. Resolves as
   * soon as the mutation lands, so a slow canvas editor costs nothing.
   */
  async waitForMutation(
    selector: string,
    opts: {
      timeout?: number;
      state?: "attached" | "visible" | "hidden" | "detached";
      text?: string;
    } = {},
  ) {
    const timeout = opts.timeout ?? 20_000;
    const state = opts.state ?? "visible";
    const result = await this.evaluateWithHelpers(
      `(() => {
        const sel = ${JSON.stringify(selector)};
        const state = ${JSON.stringify(state)};
        const needle = ${JSON.stringify(opts.text ?? null)};
        const check = () => {
          const el = window.__mai.find(sel);
          if (state === 'attached') return !!el;
          if (state === 'detached') return !el;
          if (state === 'hidden') return !el || !window.__mai.visible(el);
          if (!el || !window.__mai.visible(el)) return false;
          if (needle === null) return true;
          return window.__mai.textOf(el).toLowerCase().includes(String(needle).toLowerCase());
        };
        return new Promise((resolve) => {
          if (check()) { resolve('matched'); return; }
          const root = document.documentElement || document;
          const observer = new MutationObserver(() => {
            if (!check()) return;
            observer.disconnect();
            clearTimeout(timer);
            resolve('matched');
          });
          observer.observe(root, { childList: true, subtree: true, attributes: true, characterData: true });
          const timer = setTimeout(() => { observer.disconnect(); resolve(null); }, ${timeout});
        });
      })()`,
      timeout + 5_000,
      true,
    );
    if (result !== "matched") {
      throw new Error(`timed out after ${timeout}ms waiting for ${selector} to be ${state}`);
    }
    return `selector ${selector} is ${state}`;
  }

  async waitForFunction(fnOrExpr: string, opts: { timeout?: number; polling?: number } = {}) {
    const deadline = Date.now() + (opts.timeout ?? 15_000);
    let delay = opts.polling ?? 25;
    while (Date.now() < deadline) {
      const value = await this.evaluate(`(async () => {
        let value = (${fnOrExpr});
        if (typeof value === 'function') value = value();
        return await value;
      })()`);
      if (value) return "condition met";
      await new Promise((r) => setTimeout(r, Math.min(delay, Math.max(1, deadline - Date.now()))));
      if (opts.polling === undefined) delay = Math.min(150, delay * 2);
    }
    throw new Error("timed out waiting for function");
  }

  async waitForURL(pattern: string, opts: { timeout?: number } = {}) {
    const deadline = Date.now() + (opts.timeout ?? 15_000);
    let matcher: RegExp | null = null;
    try {
      matcher = new RegExp(pattern);
    } catch {
      matcher = null;
    }
    const matches = (href: string) => href.includes(pattern) || (matcher !== null && matcher.test(href));
    let wake: (() => void) | null = null;
    const onNav = () => { wake?.(); };
    const offFrame = this.cdp.on("Page.frameNavigated", onNav);
    const offWithin = this.cdp.on("Page.navigatedWithinDocument", onNav);
    let delay = 25;
    try {
      while (Date.now() < deadline) {
        const href = await this.url();
        if (matches(href)) return href;
        const waitMs = Math.min(delay, Math.max(1, deadline - Date.now()));
        await new Promise<void>((resolve) => {
          const t = setTimeout(() => { wake = null; resolve(); }, waitMs);
          wake = () => { clearTimeout(t); wake = null; resolve(); };
        });
        delay = Math.min(150, delay * 2);
      }
    } finally {
      offFrame();
      offWithin();
    }
    throw new Error(`timed out waiting for URL matching ${pattern}`);
  }

  /** state: load | domcontentloaded | networkidle */
  async waitForLoadState(state: "load" | "domcontentloaded" | "networkidle" = "load", opts: { timeout?: number; idleMs?: number } = {}) {
    const timeout = opts.timeout ?? 20_000;
    const deadline = Date.now() + timeout;
    if (state === "networkidle") {
      await this.ensureNetwork();
      // "no new network activity for idleMs" — long-polls and analytics beacons
      // mean a real page rarely reaches zero in-flight requests.
      const idle = opts.idleMs ?? 600;
      while (Date.now() < deadline) {
        const elapsed = Date.now() - this.lastNetworkAt;
        if (elapsed >= idle) return "networkidle";
        await new Promise((r) => setTimeout(r, Math.min(50, Math.max(10, idle - elapsed))));
      }
      return `networkidle not reached within ${timeout}ms (${this.netInFlight} request(s) still in flight) — continuing`;
    }
    const ready = await this.evaluate("document.readyState");
    if (state === "domcontentloaded" && (ready === "interactive" || ready === "complete")) return ready;
    if (state === "load" && ready === "complete") return ready;
    let wake: (() => void) | null = null;
    const onReady = () => { wake?.(); };
    const offLoad = this.cdp.on("Page.loadEventFired", onReady);
    const offDom = this.cdp.on("Page.domContentEventFired", onReady);
    let delay = 25;
    try {
      while (Date.now() < deadline) {
        const r = await this.evaluate("document.readyState");
        if (r === "complete" || (state === "domcontentloaded" && r === "interactive")) return r;
        const waitMs = Math.min(delay, Math.max(1, deadline - Date.now()));
        await new Promise<void>((resolve) => {
          const t = setTimeout(() => { wake = null; resolve(); }, waitMs);
          wake = () => { clearTimeout(t); wake = null; resolve(); };
        });
        delay = Math.min(120, delay * 2);
      }
    } finally {
      offLoad();
      offDom();
    }
    throw new Error(`timed out waiting for ${state}`);
  }

  /* ---------------------------- artefacts ---------------------------- */

  /**
   * Capture the page. The PNG/JPEG is always written to disk, and is also
   * handed back to the model as an image when called from a browser script.
   */
  async screenshot(opts: {
    path?: string;
    fullPage?: boolean;
    inline?: boolean;
    format?: "png" | "jpeg";
    quality?: number;
    element?: number | string;
    clip?: { x: number; y: number; width: number; height: number; scale?: number };
  } = {}) {
    const format = opts.format ?? "png";
    let clip = opts.clip;
    if (opts.element !== undefined) {
      const box = await this.elementBox(opts.element, false);
      clip = {
        x: box.x - box.w / 2,
        y: box.y - box.h / 2,
        width: box.w,
        height: box.h,
        scale: 1,
      };
    }
    const r = await this.cdp.send("Page.captureScreenshot", {
      format,
      ...(format === "jpeg" ? { quality: Math.min(100, Math.max(1, opts.quality ?? 70)) } : {}),
      ...(clip ? { clip } : {}),
      captureBeyondViewport: opts.fullPage === true || clip !== undefined,
    });
    const data = r.data as string;
    const buffer = Buffer.from(data, "base64");
    const bytes = buffer.length;
    const file = path.resolve(
      opts.path ?? path.join(DOWNLOAD_DIR, `screenshot-${new Date().toISOString().replace(/[:.]/g, "-")}.${format === "jpeg" ? "jpg" : "png"}`),
    );
    ensureDir(path.dirname(file));
    fs.writeFileSync(file, buffer);

    const mime = format === "jpeg" ? "image/jpeg" : "image/png";
    let attached = false;
    if (activeImages && opts.inline !== false && !NO_IMAGES) {
      if (activeImages.length < MAX_IMAGES) {
        activeImages.push({ mime, data });
        attached = true;
      }
    }
    return { path: file, bytes, attached, ...(attached ? {} : { note: "image saved to disk but not attached" }) };
  }

  /* ---------------------------- downloads ---------------------------- */

  private async withDeadline<T>(timeoutMs: number, run: () => Promise<T>): Promise<T> {
    const parent = this.operationScope.getStore();
    if (this.options.signal?.aborted || parent?.controller.signal.aborted) throw bridgeTargetError("CANCELLED", "page operation was cancelled");
    const deadline = Math.min(parent?.deadline ?? Infinity, Date.now() + Math.max(1, timeoutMs));
    const controller = new AbortController();
    const abort = () => controller.abort();
    this.options.signal?.addEventListener("abort", abort, { once: true });
    parent?.controller.signal.addEventListener("abort", abort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await this.operationScope.run({ deadline, controller }, () => Promise.race([
        Promise.resolve().then(run),
        new Promise<never>((_resolve, reject) => {
          const fail = () => reject(bridgeTargetError("CANCELLED", "page operation was cancelled"));
          controller.signal.addEventListener("abort", fail, { once: true });
          timer = setTimeout(() => {
            reject(bridgeTargetError("DEADLINE_EXCEEDED", "page operation deadline exceeded"));
            controller.abort();
          }, Math.max(1, deadline - Date.now()));
        }),
      ]));
    } finally {
      clearTimeout(timer);
      this.options.signal?.removeEventListener("abort", abort);
      parent?.controller.signal.removeEventListener("abort", abort);
      controller.abort();
    }
  }

  private async downloadRecords(): Promise<Map<string, DownloadRecord>> {
    if (!this.options.injected) { await ensureBrowserCdp(); return downloads; }
    if (this.injectedDownloads) return this.injectedDownloads;
    const transport = this.options.browserTransport;
    if (!transport) throw bridgeTargetError("CAPABILITY_UNSUPPORTED", "download events require the supplied browser transport");
    const records = new Map<string, DownloadRecord>();
    this.injectedDownloads = records;
    const begin = (event: any, sourceTarget?: string) => {
      if (event?.guid === undefined) return;
      const guid = String(event.guid);
      const previous = records.get(guid);
      const targetId = sourceTarget ?? (event.targetId === undefined ? undefined : String(event.targetId));
      const frameId = event.frameId === undefined ? undefined : String(event.frameId);
      records.set(guid, {
        guid, beganAt: previous?.beganAt ?? Date.now(), url: event.url ?? previous?.url ?? "",
        filename: event.suggestedFilename ?? previous?.filename ?? "download",
        frameId: frameId ?? previous?.frameId,
        targetId: targetId ?? previous?.targetId,
        state: previous?.state ?? "inProgress", bytes: previous?.bytes ?? 0, done: previous?.done ?? false,
        path: previous?.path,
      });
    };
    const progress = (event: any) => {
      const record = records.get(String(event.guid));
      if (!record) return; // Missing begin cannot establish ownership or a file identity.
      record.state = event.state ?? record.state;
      record.bytes = event.receivedBytes ?? record.bytes;
      if (event.filePath) record.path = event.filePath;
      if (event.state === "completed" || event.state === "canceled") record.done = true;
    };
    transport.on("Browser.downloadWillBegin", (event) => begin(event));
    transport.on("Browser.downloadProgress", progress);
    // Page events travel on the already fixed tab transport. Their CDP GUID
    // and frameId are preserved; the profile-wide chrome.downloads facade's
    // numeric IDs are never correlated by time, URL or filename guesses.
    this.cdp.on("Page.downloadWillBegin", (event) => begin(event, this.targetId()));
    this.cdp.on("Page.downloadProgress", progress);
    // The bridge uses this to subscribe; direct CDP receives no profile setting change here.
    if (this.options.externalBridge !== false) await this.sendToTransport(transport, "Browser.setDownloadBehavior", { eventsEnabled: true });
    return records;
  }

  async downloads() {
    const records = await this.downloadRecords();
    const frameIds = await this.ownFrameIds();
    return [...records.values()].filter((d) => d.targetId === this.targetId() || (d.frameId && frameIds.has(d.frameId))).map((d) => ({
      id: d.guid, url: d.url, filename: d.filename, frameId: d.frameId, targetId: d.targetId,
      state: d.state, bytes: d.bytes,
      path: d.done && d.state === "completed" ? resolveDownloadFile(d, this.options.downloadDirectory) : undefined,
    }));
  }

  private async ownFrameIds(): Promise<Set<string>> {
    const { frameTree } = await this.cdp.send("Page.getFrameTree");
    const ids = new Set<string>();
    const visit = (node: any) => {
      if (!node?.frame?.id) return;
      ids.add(String(node.frame.id));
      for (const child of node.childFrames ?? []) visit(child);
    };
    visit(frameTree);
    return ids;
  }

  /** Arm before the action, and match only this tab's frames plus explicit filters. */
  async waitForDownload(actionOrOpts: (() => Promise<unknown>) | DownloadOptions = {}, maybeOpts: DownloadOptions = {}) {
    const action = typeof actionOrOpts === "function" ? actionOrOpts : undefined;
    const opts = typeof actionOrOpts === "function" ? maybeOpts : actionOrOpts;
    let lastProblem: Error | undefined;
    return await this.withDeadline(opts.timeoutMs ?? 60_000, async () => {
      const records = await this.downloadRecords();
      const frameIds = await this.ownFrameIds();
      if (opts.frameId && !frameIds.has(opts.frameId)) throw bridgeTargetError("FRAME_NOT_FOUND", "the requested download frame is not in this tab");
      const before = new Set(records.keys());
      const admittedAt = Date.now();
      const initialFiles = snapshotDownloadFiles(this.options.downloadDirectory ?? DOWNLOAD_DIR);
      if (action) await action();
      for (;;) {
        const fresh = [...records.values()].filter((d) => !before.has(d.guid) && matching(d.url, opts.url) && matching(d.filename, opts.filename));
        const candidates = fresh.filter((d) =>
          opts.frameId ? d.frameId === opts.frameId : d.targetId === this.targetId() || Boolean(d.frameId && frameIds.has(d.frameId)));
        if (candidates.length > 1) throw bridgeTargetError("DOWNLOAD_AMBIGUOUS", "multiple downloads match this tab and filters; specify URL, filename or frameId");
        if (candidates.length) lastProblem = undefined;
        const done = candidates[0];
        if (done?.done) {
          if (done.state === "canceled") throw bridgeTargetError("DOWNLOAD_CANCELLED", "the matching download was cancelled");
          try {
            const file = resolveDownloadFile(done, this.options.downloadDirectory, initialFiles, admittedAt);
            return { id: done.guid, path: file, filename: path.basename(file), bytes: done.bytes, url: done.url, frameId: done.frameId, targetId: this.targetId() };
          } catch (error) {
            if ((error as { code?: string }).code !== "DOWNLOAD_FILE_UNCONFIRMED") throw error;
            lastProblem = error as Error;
          }
        }
        if (!candidates.length && fresh.some((d) => d.done && !d.frameId && !d.targetId)) {
          lastProblem = bridgeTargetError("DOWNLOAD_ATTRIBUTION_UNKNOWN", "download events lack the originating tab/frame; update the bridge before claiming this file");
        }
        await this.sleep(25);
      }
    }).catch((error) => {
      if ((error as { code?: string }).code === "DEADLINE_EXCEEDED" && lastProblem) throw lastProblem;
      throw error;
    });
  }

  /** Opt-in, top-document draft protocol. No fallback to unguarded input. */
  async managedDraft(request: DraftRequest): Promise<DraftResult> {
    if (request?.version !== 1 || ('spec' in request && request.spec?.version !== 1)) {
      throw bridgeTargetError('DRAFT_UNSUPPORTED_VERSION','a managed draft v1 request is required');
    }
    if (!['bind','prepare','commit','verify','release','reconcile'].includes(request.step)) {
      throw bridgeTargetError('DRAFT_INVALID_REQUEST','unsupported draft step');
    }
    const version = this.options.injected ? this.options.bridgeVersion : EXTERNAL_BRIDGE ? await verifyBridgeIdentity() : undefined;
    if (this.options.externalBridge === false || !hasManagedDraft(version)) {
      throw bridgeTargetError('CAPABILITY_UNSUPPORTED','managed draft v1 requires a ready extension, profile and host epoch');
    }
    const now = performance.now();
    for (const [id, record] of this.draftHistory) if (record.until <= now) this.draftHistory.delete(id);
    if ('contextId' in request && !this.draftHistory.has(request.contextId)) {
      throw bridgeTargetError('DRAFT_CONTEXT_INVALID','observe the selected page again on this channel');
    }
    const result = await this.cdp.send('Raw.managedDraft', request) as DraftResult;
    if (!recordDraftResult(request,result,this.draftHistory)) {
      throw bridgeTargetError('DRAFT_INVALID_RESULT','unrecognized draft response. Inspect before any further action');
    }
    return result;
  }

  /** Run one action and verify a declared browser observation; never replay the action. */
  async perform(action: ActionSpec, opts: { expect: Expectation; timeoutMs?: number }): Promise<ActionReceipt> {
    let actionAccepted: boolean | null = false;
    let actionStarted = false;
    try {
      if ((opts && Object.hasOwn(opts, 'verification')) || (action && Object.hasOwn(action, 'verification'))) {
        throw bridgeTargetError('DRAFT_STRONG_MODE_REQUIRED','use managedDraft for correlated site proof');
      }
      if (!opts?.expect || !["click", "fill", "press", "goto"].includes(action?.type)) throw bridgeTargetError("INVALID_ACTION", "a supported action and expectation are required");
      return await this.withDeadline(opts.timeoutMs ?? 30_000, async () => {
        const runAction = async () => {
          actionStarted = true;
          actionAccepted = null;
          if (action.type === "click") await this.click(action.selector);
          else if (action.type === "fill") await this.fill(action.selector, action.value);
          else if (action.type === "press") await this.press(action.key);
          else await this.goto(action.url);
          actionAccepted = true;
        };
        const expectation = opts.expect;
        let evidence: unknown;
        if (expectation.type === "download") {
          evidence = await this.waitForDownload(runAction, { ...expectation, timeoutMs: opts.timeoutMs ?? expectation.timeoutMs ?? 30_000 });
        } else if (expectation.type === "response") {
          await this.ensureNetwork();
          let response: unknown;
          const off = this.cdp.on("Network.responseReceived", (event) => {
            const info = event.response;
            if (info && matching(String(info.url ?? ""), expectation.url) && (expectation.status === undefined || info.status === expectation.status)) {
              response = { requestId: event.requestId, url: info.url, status: info.status, mimeType: info.mimeType };
            }
          });
          try {
            await runAction();
            while (!response) { await this.sleep(25); await this.cdp.send("Runtime.evaluate", { expression: "true", returnByValue: true }); }
            evidence = response;
          } finally { off(); }
        } else {
          if (!["text", "url", "selector"].includes(expectation.type)) throw bridgeTargetError("INVALID_EXPECTATION", "unsupported expectation type");
          await runAction();
          for (;;) {
            if (expectation.type === "url") {
              const url = await this.url();
              if (matching(url, expectation.url)) { evidence = { url }; break; }
            } else if (expectation.type === "text") {
              const text = await this.text(expectation.selector);
              if (expectation.exact ? text === expectation.text : text.includes(expectation.text)) { evidence = { text: truncate(text, 6000), selector: expectation.selector }; break; }
            } else if (expectation.type === "selector") {
              const found = await this.find(expectation.selector);
              const state = expectation.state ?? "visible";
              const matched = state === "attached" ? Boolean(found) : state === "detached" ? !found : state === "hidden" ? !found || !found.visible : Boolean(found?.visible);
              if (matched) { evidence = { selector: expectation.selector, state }; break; }
            }
            await this.sleep(25);
          }
        }
        return { actionAccepted, conditionMatched: true, unknown: false, evidence };
      });
    } catch (error) {
      const failure = error as Error & { code?: string };
      return { actionAccepted, conditionMatched: false, unknown: actionStarted, evidence: null,
        error: { code: failure.code ?? "ACTION_OR_CONDITION_FAILED", message: failure.message } };
    }
  }

  /**
   * Arm file-chooser interception, then have the script click something that
   * opens a native picker. Must be called BEFORE the click.
   */
  async waitForFileChooser(opts: { timeoutMs?: number } = {}) {
    await this.cdp.send("Page.setInterceptFileChooserDialog", { enabled: true }).catch(() => {});
    await this.cdp.send("DOM.enable").catch(() => {});
    const deadline = Date.now() + (opts.timeoutMs ?? 15_000);
    while (Date.now() < deadline) {
      if (this.chooser) {
        const pending = this.chooser;
        this.chooser = null;
        return {
          mode: pending.mode,
          setFiles: async (files: string | string[]) => {
            const list = (Array.isArray(files) ? files : [files]).map((f) => path.resolve(f));
            for (const f of list) if (!fs.existsSync(f)) throw new Error(`file not found: ${f}`);
            await this.cdp.send("DOM.setFileInputFiles", { backendNodeId: pending.backendNodeId, files: list });
            return `attached ${list.length} file(s)`;
          },
        };
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error("no file chooser opened in time");
  }

  /* ---------------------------- human in the loop ---------------------------- */

  /**
   * Ask the person at the keyboard to do something in the browser (log in,
   * solve a captcha) and wait for them to confirm.
   */
  async handoff(message: string, opts: { timeoutMs?: number } = {}) {
    const timeoutMs = opts.timeoutMs ?? 300_000;
    if (!handoffHook) return "no interactive user available — continuing without help";
    return handoffHook(message, timeoutMs);
  }

  /** Pause writes to this tab (or only this client) while the person completes a manual step. */
  pause(reason = "manual handoff", scope: "tab" | "client" = "tab") {
    if (scope !== "tab" && scope !== "client") throw bridgeTargetError("HANDOFF_SCOPE_INVALID", "scope must be tab or client");
    const params = { tabId: Number(this.targetId()), reason, scope };
    // Client-scoped pauses must bind to this page transport's own clientId
    // rather than the separate pooled browser WebSocket identity.
    if (scope === "client") return this.cdp.send("Raw.pause", params);
    return this.browserCdpSend("Raw.pause", params);
  }

  /** Read-only L0-L3 scene summary. Never collects passwords, draft text, cookies, or upload values. */
  async describeScene(opts: { documentEpoch?: string; pageType?: string; recordId?: string | null; revision?: string | number | null; allowedFilterKeys?: string[] } = {}) {
    const raw = (await this.eval(`(() => {
      const scrollable = [];
      scrollable.push({ key: "window", scrollLeft: Math.round(scrollX), scrollTop: Math.round(scrollY), maxScrollTop: Math.max(0, document.documentElement.scrollHeight - innerHeight) });
      for (const el of document.querySelectorAll("*")) {
        if (scrollable.length >= 16) break;
        const st = getComputedStyle(el);
        if ((st.overflowY === "auto" || st.overflowY === "scroll") && el.scrollHeight > el.clientHeight) {
          scrollable.push({ key: el.id ? "#" + el.id : el.tagName.toLowerCase(), scrollLeft: Math.round(el.scrollLeft), scrollTop: Math.round(el.scrollTop), maxScrollTop: Math.max(0, el.scrollHeight - el.clientHeight) });
        }
      }
      let dirty = 0, hasFile = false;
      for (const el of document.querySelectorAll("input, textarea, select")) {
        if (el instanceof HTMLInputElement && el.type === "file") { hasFile = true; continue; }
        if (el instanceof HTMLInputElement && el.type === "password") { if (el.defaultValue !== el.value) dirty++; continue; }
        if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) { if (el.checked !== el.defaultChecked) dirty++; continue; }
        if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) { if (el.value !== el.defaultValue) dirty++; }
      }
      const active = document.activeElement;
      const editorActive = !!active && (active.isContentEditable || active.matches("input,textarea,select,[role=textbox]"));
      const headings = Array.from(document.querySelectorAll("h1,h2,h3")).slice(0, 24).map(h => (h.textContent || "").trim()).filter(Boolean);
      return { url: location.href, title: document.title, headings, scrollChain: scrollable, dirtyFieldCount: dirty, hasUnsavedDraft: dirty > 0, editorActive, fileControlPresent: hasFile, unknownRegions: [] };
    })()`)) as Record<string, any>;
    return describeSceneState({
      capturedAt: Date.now(),
      url: String(raw?.url ?? ""),
      documentEpoch: opts.documentEpoch ?? "",
      pageType: opts.pageType,
      title: typeof raw?.title === "string" ? raw.title : "",
      headings: Array.isArray(raw?.headings) ? raw.headings : [],
      recordId: opts.recordId ?? null,
      revision: opts.revision ?? null,
      scrollChain: Array.isArray(raw?.scrollChain) ? raw.scrollChain : [],
      allowedFilterKeys: opts.allowedFilterKeys ?? [],
      draftSignals: {
        hasUnsavedDraft: raw?.hasUnsavedDraft === true,
        dirtyFieldCount: Number(raw?.dirtyFieldCount) || 0,
        editorActive: raw?.editorActive === true,
        fileControlPresent: raw?.fileControlPresent === true,
      },
      unknownRegions: Array.isArray(raw?.unknownRegions) ? raw.unknownRegions : [],
    });
  }

  controlState(opts: { resumeToken?: string; observe?: boolean } = {}) {
    return this.browserCdpSend("Raw.controlState", { tabId: Number(this.targetId()), resumeToken: opts.resumeToken, observe: opts.observe });
  }

  resume(resumeToken: string, observationId: string) {
    return this.browserCdpSend("Raw.resume", { tabId: Number(this.targetId()), resumeToken, observationId });
  }

  /* ---------------------------- dialogs ---------------------------- */

  setDialogPolicy(policy: DialogPolicy) {
    if (!["auto", "accept", "dismiss"].includes(policy)) throw bridgeTargetError("INVALID_DIALOG_POLICY", "expected auto, accept or dismiss");
    this.dialogPolicyConfigured = true;
    this.dialogPolicy = policy;
    return `dialogs will use policy ${policy}`;
  }

  dialog() {
    return this.lastDialog;
  }

  /** fetch from inside the page, so the profile's cookies authenticate it */
  async fetch(url: string, opts: { method?: string; headers?: Record<string, string>; body?: string; saveAs?: string } = {}) {
    const expression = `(async () => {
      const res = await fetch(${JSON.stringify(url)}, {
        method: ${JSON.stringify(opts.method ?? "GET")},
        headers: ${JSON.stringify(opts.headers ?? {})},
        body: ${opts.body ? JSON.stringify(opts.body) : "undefined"},
        credentials: 'include',
      });
      const buffer = await res.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      if (bytes.length > 20 * 1024 * 1024) throw new Error('response exceeded 20 MB');
      const contentType = res.headers.get('content-type') || '';
      const textual = !contentType || /^(text\\/|application\\/(json|xml|javascript|x-www-form-urlencoded)|[^;]+\\+(json|xml))/i.test(contentType);
      let text;
      let base64;
      if (textual) {
        text = new TextDecoder().decode(bytes);
      } else {
        let binary = '';
        for (let i = 0; i < bytes.length; i += 0x8000) {
          binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        }
        base64 = btoa(binary);
      }
      return { status: res.status, contentType, text, base64, bytes: bytes.length };
    })()`;
    const out = (await this.evaluate(expression, 60_000)) as {
      status: number;
      contentType: string;
      text?: string;
      base64?: string;
      bytes: number;
    };
    if (opts.saveAs) {
      const file = path.resolve(opts.saveAs);
      ensureDir(path.dirname(file));
      fs.writeFileSync(file, out.base64 !== undefined ? Buffer.from(out.base64, "base64") : out.text ?? "");
      return { status: out.status, contentType: out.contentType, path: file, bytes: out.bytes };
    }
    if (out.base64 !== undefined) {
      return { status: out.status, contentType: out.contentType, base64: out.base64, bytes: out.bytes };
    }
    return { status: out.status, contentType: out.contentType, text: truncate(out.text ?? "", 20_000), bytes: out.bytes };
  }

  scroll(dy = 800) {
    return this.evaluate(`(window.scrollBy(0, ${Number(dy) || 0}), window.scrollY)`);
  }

  /** raw CDP escape hatch */
  cdpSend(method: string, params: Record<string, unknown> = {}): Promise<any> {
    if (method === "Accessibility.disable") {
      this.accessibilityEnabled = false;
      this.accessibilityEnablePromise = null;
    }
    return this.cdp.send(method, params);
  }

  /* ---------------- extension bridge surfaces ---------------- *
   * Proxy configuration, browsing data, history, bookmarks, extension
   * management and system notifications sit above the debugging protocol,
   * so CDP has no equivalent for any of them. Each call needs the Edge
   * extension bridge; the error says so instead of failing obscurely.
   * ---------------------------------------------------------- */

  private async bridgeOnly(method: string, params: Record<string, unknown> = {}): Promise<any> {
    if (!(this.options.externalBridge ?? EXTERNAL_BRIDGE)) {
      throw new Error(
        `${method} needs the browser extension bridge. Start the bridge host and set RAW_BROWSER_EXTERNAL_BRIDGE=1 — plain CDP has no equivalent.`,
      );
    }
    return await this.browserCdpSend(method, params);
  }

  /** the current proxy configuration */
  async proxy(): Promise<{ value: any; levelOfControl?: string }> {
    return await this.bridgeOnly("Raw.proxyGet");
  }

  /** switch the browser proxy; pass { mode: "direct" } to stop using one */
  async setProxy(value: Record<string, unknown>, opts: { scope?: string } = {}) {
    return await this.bridgeOnly("Raw.proxySet", { value, scope: opts.scope });
  }

  /** hand proxy control back to the operating system */
  async clearProxy(opts: { scope?: string } = {}) {
    return await this.bridgeOnly("Raw.proxyClear", { scope: opts.scope });
  }

  /** show a system notification — useful for reporting a long task from a background run */
  async notify(title: string, message: string, opts: { silent?: boolean } = {}) {
    return await this.bridgeOnly("Raw.notify", { title, message, silent: opts.silent });
  }

  /** search the profile's browsing history */
  async history(query: { text?: string; maxResults?: number; startTime?: number; endTime?: number } = {}) {
    return await this.bridgeOnly("Raw.historySearch", { query });
  }

  /** read the bookmark tree */
  async bookmarks() {
    return await this.bridgeOnly("Raw.bookmarksList");
  }

  /** list every installed extension with its enabled state */
  async extensions() {
    return await this.bridgeOnly("Raw.managementList");
  }

  /**
   * Clear browsing data. Destructive by nature, so nothing is removed unless
   * it is named here: a call with no true flag is rejected rather than
   * quietly wiping the profile.
   */
  async clearBrowsingData(
    dataTypes: {
      cache?: boolean;
      cacheStorage?: boolean;
      cookies?: boolean;
      downloads?: boolean;
      fileSystems?: boolean;
      formData?: boolean;
      history?: boolean;
      indexedDB?: boolean;
      localStorage?: boolean;
      passwords?: boolean;
      pluginData?: boolean;
      serviceWorkers?: boolean;
      webSQL?: boolean;
    },
    opts: { since?: number; origins?: string[] } = {},
  ) {
    const options: Record<string, unknown> = {};
    if (opts.since !== undefined) options.since = opts.since;
    if (opts.origins !== undefined) options.origins = opts.origins;
    return await this.bridgeOnly("Raw.clearBrowsingData", { dataTypes, options });
  }

  /** every cookie in the profile, optionally filtered by domain, url, name or path */
  async cookies(
    details: { domain?: string; url?: string; name?: string; path?: string; secure?: boolean; session?: boolean } = {},
  ) {
    return await this.bridgeOnly("Raw.cookiesAll", { details });
  }

  /** one cookie, or null when it does not exist */
  async cookie(details: { url: string; name: string }) {
    return await this.bridgeOnly("Raw.cookiesGet", { details });
  }

  /** create or overwrite a cookie */
  async setCookie(details: {
    url: string;
    name: string;
    value: string;
    domain?: string;
    path?: string;
    secure?: boolean;
    httpOnly?: boolean;
    sameSite?: string;
    expirationDate?: number;
  }) {
    return await this.bridgeOnly("Raw.cookiesSet", { details });
  }

  /** delete one cookie */
  async removeCookie(details: { url: string; name: string }) {
    return await this.bridgeOnly("Raw.cookiesRemove", { details });
  }

  /** change tab properties: pinned, muted, url, autoDiscardable, active */
  async updateTab(
    update: { pinned?: boolean; muted?: boolean; url?: string; autoDiscardable?: boolean; active?: boolean },
    opts: { tabId?: number } = {},
  ) {
    const tabId = opts.tabId ?? Number(this.targetId());
    return await this.bridgeOnly("Raw.updateTab", { tabId, update });
  }

  /** start a download in the browser itself, so it uses the profile's own download settings */
  async download(url: string, opts: { filename?: string; saveAs?: boolean } = {}) {
    return await this.bridgeOnly("Raw.download", {
      options: { url, filename: opts.filename, saveAs: opts.saveAs === true },
    });
  }

  /** cancel a download by the id reported by page.downloads() */
  async cancelDownload(id: number | string) {
    if (this.options.externalBridge ?? EXTERNAL_BRIDGE) return await this.bridgeOnly("Raw.cancelDownload", { id });
    const cdp = await ensureBrowserCdp();
    return await cdp.send("Browser.cancelDownload", { guid: String(id) });
  }

  /** enable or disable another installed extension */
  async setExtensionEnabled(id: string, enabled = true) {
    return await this.bridgeOnly("Raw.setExtensionEnabled", { id, enabled });
  }

  /** every frame in a tab, including cross-origin iframes, with its URL */
  async frames(opts: { tabId?: number } = {}) {
    if (EXTERNAL_BRIDGE && !this.options.injected) {
      const tabId = opts.tabId ?? Number(this.targetId());
      return await this.bridgeOnly("Raw.frames", { tabId });
    }
    const { frameTree } = (await this.cdp.send("Page.getFrameTree")) as {
      frameTree?: { frame: { id: string; parentId?: string; url: string }; childFrames?: any[] };
    };
    const out: Array<{ frameId: string; parentFrameId: string | null; url: string; errorOccurred: boolean }> = [];
    const visit = (node: any, parent: string | null) => {
      if (!node?.frame) return;
      out.push({
        frameId: node.frame.id,
        parentFrameId: parent,
        url: node.frame.url ?? "",
        errorOccurred: false,
      });
      for (const child of node.childFrames ?? []) visit(child, node.frame.id);
    };
    if (frameTree) visit(frameTree, null);
    return out;
  }

  /** Select an exact CDP frame ID or URL; ambiguity and OOPIF capability failures are explicit. */
  async frame(selector: FrameSelector): Promise<FrameHandle> {
    const frames = await this.frameTreeRecords();
    const selectedId = typeof selector === "object" ? selector.id : undefined;
    const knownId = selectedId === undefined ? undefined : frames.find((item) => item.id === selectedId);
    if (knownId && typeof selector === "object" && (
      (selector.url !== undefined && !matching(knownId.url, selector.url)) ||
      (selector.loaderId !== undefined && knownId.loaderId !== selector.loaderId)
    )) throw bridgeTargetError("FRAME_NAVIGATED", "the selected frame document changed; select it again before continuing");
    const selected = frames.filter((item) => typeof selector === "string"
      ? item.id === selector || item.url === selector
      : (selector.id !== undefined || selector.url !== undefined) &&
        (selector.id === undefined || item.id === selector.id) &&
        (selector.url === undefined || matching(item.url, selector.url)) &&
        (selector.loaderId === undefined || item.loaderId === selector.loaderId));
    if (selected.length !== 1) throw bridgeTargetError(selected.length ? "FRAME_AMBIGUOUS" : "FRAME_NOT_FOUND", "select exactly one frame by its ID or URL");
    return new FrameHandle(this, selected[0].id, selected[0].url, selected[0].loaderId);
  }

  private async frameTreeRecords(): Promise<Array<{ id: string; url: string; parentId?: string; loaderId?: string }>> {
    const { frameTree } = await this.cdp.send("Page.getFrameTree");
    const frames: Array<{ id: string; url: string; parentId?: string; loaderId?: string }> = [];
    const visit = (node: any) => {
      if (!node?.frame?.id) return;
      frames.push({ id: String(node.frame.id), url: String(node.frame.url ?? ""), parentId: node.frame.parentId,
        loaderId: node.frame.loaderId === undefined ? undefined : String(node.frame.loaderId) });
      for (const child of node.childFrames ?? []) visit(child);
    };
    visit(frameTree);
    return frames;
  }

  /** Internal frame RPC used by FrameHandle; every call rechecks the frame identity. */
  async evaluateFrame(frameId: string, expectedUrl: string, expression: string, returnByValue = true, expectedLoaderId?: string): Promise<any> {
    const frame = (await this.frameTreeRecords()).find((item) => item.id === frameId);
    if (!frame) throw bridgeTargetError("FRAME_NOT_FOUND", "the selected frame was removed");
    if (frame.url !== expectedUrl || (expectedLoaderId !== undefined && frame.loaderId !== expectedLoaderId)) {
      throw bridgeTargetError("FRAME_NAVIGATED", "the selected frame document changed; select it again before continuing");
    }
    let executionContextId: number;
    try {
      ({ executionContextId } = await this.cdp.send("Page.createIsolatedWorld", { frameId, worldName: "raw-frame-operations-v1" }));
    } catch {
      throw bridgeTargetError("FRAME_CONTEXT_UNAVAILABLE", "the selected frame has no execution context on this transport; OOPIF routing is not available");
    }
    if (!Number.isInteger(executionContextId)) throw bridgeTargetError("FRAME_CONTEXT_UNAVAILABLE", "the selected frame has no execution context on this transport");
    const currentFrame = (await this.frameTreeRecords()).find((item) => item.id === frameId);
    if (!currentFrame) throw bridgeTargetError("FRAME_NOT_FOUND", "the selected frame was removed");
    if (currentFrame.url !== expectedUrl || (expectedLoaderId !== undefined && currentFrame.loaderId !== expectedLoaderId)) {
      throw bridgeTargetError("FRAME_NAVIGATED", "the selected frame document changed while selecting its execution context");
    }
    const result = await this.cdp.send("Runtime.evaluate", {
      expression: "(async () => { " + INSTALL + "; return (" + expression + "); })()",
      contextId: executionContextId, returnByValue, awaitPromise: true, userGesture: true,
    });
    if (result.exceptionDetails) throw bridgeTargetError("FRAME_EVALUATION_FAILED", result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "frame evaluation failed");
    if (returnByValue) return result.result?.value;
    return result.result;
  }

  async clickFrame(frameId: string, expectedUrl: string, selector: Locator, expectedLoaderId?: string): Promise<unknown> {
    if (this.options.injected && this.options.externalBridge !== false) {
      throw bridgeTargetError("FRAME_ACTION_UNSUPPORTED", "trusted background frame clicks require a frame-aware extension bridge; use frame read/fill or the direct runtime");
    }
    const observed = await this.evaluateFrame(frameId, expectedUrl,
      `window.__mai.actionability(${JSON.stringify(selector)}, {strict:true})`, true, expectedLoaderId);
    if (!observed?.ok) throw bridgeTargetError(observed?.code ?? "ELEMENT_NOT_ACTIONABLE", "frame element is not actionable");
    const object = await this.evaluateFrame(frameId, expectedUrl, `window.__mai.resolve(${JSON.stringify(selector)}, {strict:true})`, false, expectedLoaderId);
    if (!object?.objectId) throw bridgeTargetError("ELEMENT_NOT_FOUND", "frame element is unavailable");
    try {
      const { quads } = await this.cdp.send("DOM.getContentQuads", { objectId: object.objectId });
      const quad: number[] | undefined = quads?.[0];
      if (!quad || quad.length !== 8) throw bridgeTargetError("FRAME_GEOMETRY_UNAVAILABLE", "frame target has no viewport quadrilateral");
      const x = (quad[0] + quad[2] + quad[4] + quad[6]) / 4;
      const y = (quad[1] + quad[3] + quad[5] + quad[7]) / 4;
      const hit = await this.cdp.send("DOM.getNodeForLocation", { x: Math.round(x), y: Math.round(y), includeUserAgentShadowDOM: true });
      if (hit.frameId !== frameId) throw bridgeTargetError("ELEMENT_OCCLUDED", "another frame or overlay covers the requested frame target");
      // Recheck identity after geometry resolution, before the one input sequence.
      await this.evaluateFrame(frameId, expectedUrl, "true", true, expectedLoaderId);
      await this.mouseMove(x, y);
      await this.mouseDown(x, y);
      await this.mouseUp(x, y);
      return { clicked: selector, frameId, at: { x, y } };
    } finally { await this.cdp.send("Runtime.releaseObject", { objectId: object.objectId }).catch(() => {}); }
  }

  /**
   * A compact accessibility tree. Complex widgets expose roles and names here
   * that are far more stable than CSS classes.
   */
  async axSnapshot(opts: { max?: number; interestingOnly?: boolean } = {}) {
    if (!this.accessibilityEnabled) {
      if (!this.accessibilityEnablePromise) {
        const pending = this.cdp.send("Accessibility.enable").then(() => {
          if (this.accessibilityEnablePromise === pending) {
            this.accessibilityEnabled = true;
            this.accessibilityEnablePromise = null;
          }
        }).catch((error) => {
          if (this.accessibilityEnablePromise === pending) {
            this.accessibilityEnablePromise = null;
          }
          throw error;
        });
        this.accessibilityEnablePromise = pending;
      }
      await this.accessibilityEnablePromise;
    }
    const { nodes } = (await this.cdp.send("Accessibility.getFullAXTree", {}, 30_000)) as { nodes?: any[] };
    const max = Math.trunc(Math.max(1, Math.min(Number(opts.max) || 500, 5000)));
    const interest = opts.interestingOnly !== false;
    const out = [];
    for (const node of nodes ?? []) {
      if (node.ignored || (interest && node.role?.value === "generic")) continue;
      out.push({
        role: node.role?.value ?? "",
        name: node.name?.value ?? "",
        description: node.description?.value ?? "",
        value: node.value?.value,
        nodeId: node.nodeId,
      });
      if (out.length >= max) break;
    }
    return out;
  }

  /** inject a stylesheet into a tab (this tab by default) */
  async insertCSS(css: string, opts: { tabId?: number; allFrames?: boolean } = {}) {
    const tabId = opts.tabId ?? Number(this.targetId());
    return await this.bridgeOnly("Raw.insertCSS", { tabId, css, allFrames: opts.allFrames });
  }

  /** remove a stylesheet previously added by insertCSS */
  async removeCSS(css: string, opts: { tabId?: number; allFrames?: boolean } = {}) {
    const tabId = opts.tabId ?? Number(this.targetId());
    return await this.bridgeOnly("Raw.removeCSS", { tabId, css, allFrames: opts.allFrames });
  }

  /** raw browser-level CDP escape hatch (Target.*, Browser.*, or a session command) */
  async browserCdpSend(method: string, params: Record<string, unknown> = {}): Promise<any> {
    if (this.options.injected) {
      if (!this.options.browserTransport) throw bridgeTargetError("CAPABILITY_UNSUPPORTED", "browser operation requires the supplied browser transport");
      return await this.sendToTransport(this.options.browserTransport, method, params);
    }
    return (await ensureBrowserCdp()).send(method, params);
  }
}

/* ------------------------------------------------------------------ *
 * session
 * ------------------------------------------------------------------ */

type Session = { cdp: Cdp; page: PageHandle };
let session: Session | null = null;

/** An explicit, immutable frame selection. It never redirects operations to the main document. */
export class FrameHandle {
  private page: PageHandle;
  readonly id: string;
  readonly url: string;
  /** Absent only when this transport cannot expose same-URL document identity. */
  readonly loaderId?: string;
  constructor(page: PageHandle, id: string, url: string, loaderId?: string) { this.page = page; this.id = id; this.url = url; this.loaderId = loaderId; }
  eval(expression: string) { return this.page.evaluateFrame(this.id, this.url, expression, true, this.loaderId); }
  snapshot(opts: { scope?: "full" | "viewport"; root?: Locator; max?: number } = {}) {
    return this.eval(`window.__mai.snapshot(${JSON.stringify(opts)})`);
  }
  snapshotData(opts: { scope?: "full" | "viewport"; root?: Locator; max?: number } = {}) {
    return this.eval(`window.__mai.snapshotData(${JSON.stringify(opts)})`);
  }
  text(selector?: Locator) {
    return this.eval(selector === undefined ? "document.body?.innerText ?? ''" : `(() => { const el=window.__mai.find(${JSON.stringify(selector)}); return el?.innerText ?? el?.textContent ?? ''; })()`);
  }
  html(selector?: Locator) {
    return this.eval(selector === undefined ? "document.documentElement.outerHTML" : `window.__mai.find(${JSON.stringify(selector)})?.outerHTML ?? ''`);
  }
  click(selector: Locator) { return this.page.clickFrame(this.id, this.url, selector, this.loaderId); }
  async fill(selector: Locator, value: string) {
    const result = await this.eval(`window.__mai.setValue(${JSON.stringify(selector)}, ${JSON.stringify(value)})`);
    if (!result?.ok) throw bridgeTargetError("FRAME_INPUT_FAILED", result?.detail ?? "frame input could not be confirmed");
    return result;
  }
  readTable(selector: Locator, opts: ReadTableOptions = {}) {
    return this.eval(`window.__mai.readTable(${JSON.stringify(selector)}, ${JSON.stringify(opts)})`);
  }
  scrollContainer(selector?: Locator, opts: { dx?: number; dy?: number } = {}) {
    return this.eval(`window.__mai.scrollContainer(${JSON.stringify(selector)}, ${JSON.stringify(opts)})`);
  }
}

async function ensureSession(): Promise<Session> {
  if (session && !session.cdp.closed) return session;
  session = null;

  await ensureBrowser();

  // Try candidate targets in priority order (active & non-discarded first)
  let candidates: string[] = [];
  try {
    const res = await debuggerFetch("/json/list", { signal: AbortSignal.timeout(5000) });
    const targets = (await res.json()) as TargetInfo[];
    const pages = targets.filter((t) => t.type === "page" && t.webSocketDebuggerUrl);
    pages.sort((a, b) => {
      const aActive = a.active ? 1 : 0;
      const bActive = b.active ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
      const aDiscarded = a.discarded ? 1 : 0;
      const bDiscarded = b.discarded ? 1 : 0;
      return aDiscarded - bDiscarded;
    });
    candidates = pages.map((p) => p.webSocketDebuggerUrl as string);
  } catch (error) {
    if (isBridgeTargetError(error)) throw error;
    /* fallback to pickPageTarget below */
  }

  for (const wsUrl of candidates) {
    try {
      session = await attachPage(wsUrl);
      return session;
    } catch (error) {
      if (isBridgeTargetError(error)) throw error;
      // Tab may be frozen, sleeping, or detached; try next candidate
    }
  }

  const wsUrl = await pickPageTarget();
  session = await attachPage(wsUrl);
  return session;
}

function describeBridgeProfile(): string {
  const target = verifiedBridgeTarget ?? INITIAL_BRIDGE_TARGET;
  return (target?.profileId ? 'profile ' + target.profileId : 'legacy identity (not reported)') + ' on ' + PORT;
}

async function browserStatusLocal(): Promise<string> {
  const alive = await debuggerAlive();
  const owned = alive ? ownsDefaultDebugger(alive) : false;
  return [
    `debugger: ${alive ? `running on port ${PORT} (${alive.Browser ?? "browser"})` : "not running"}`,
    `attach: ${alive ? (owned ? "will reuse the running browser" : "refused: the running browser is not owned by raw") : "will launch on first use"}`,
    `bridge: ${EXTERNAL_BRIDGE ? `${BRIDGE_BROWSER} extension (${BRIDGE_CONFIG_FILE})` : "off (direct CDP)"}`,
    `profile: ${EXTERNAL_BRIDGE ? describeBridgeProfile() : PROFILE}`,
    `mode: ${HEADLESS ? "headless" : "headful"}`,
    `binary: ${findBrowser() ?? "not found (set RAW_BROWSER_PATH)"}`,
  ].join("\n");
}

async function closeBrowserLocal() {
  await Promise.all([...spaces.values()].map((space) => space.close().catch(() => {})));
  for (const cdp of connections) cdp.close();
  connections.clear();
  attached.clear();
  spaces.clear();
  browserCdp = null;
  session = null;
}

/**
 * Run a model-authored script with `page` in scope.
 * The script runs in Node (helpers) — use page.eval() for in-page JavaScript.
 */
async function runBrowserScriptLocal(
  script: string,
  opts: { timeoutMs?: number; space?: string } = {},
): Promise<{ text: string; images?: ImagePart[]; failed?: boolean }> {
  if (EXTERNAL_BRIDGE) await verifyBridgeIdentity();
  let page: PageHandle;
  if (opts.space) {
    page = await (await getSpace(opts.space)).page();
  } else {
    page = (await ensureSession()).page;
  }
  scriptReadyHook?.();

  const images: ImagePart[] = [];
  activeImages = images;

  const logs: string[] = [];
  const capture = {
    log: (...a: unknown[]) => logs.push(a.map(fmt).join(" ")),
    error: (...a: unknown[]) => logs.push(a.map(fmt).join(" ")),
    warn: (...a: unknown[]) => logs.push(a.map(fmt).join(" ")),
    info: (...a: unknown[]) => logs.push(a.map(fmt).join(" ")),
  };

  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
    ...args: string[]
  ) => (...args: unknown[]) => Promise<unknown>;

  const fn = new AsyncFunction("page", "space", "sleep", "console", script);
  const timeout = opts.timeoutMs ?? 180_000;
  let timer: NodeJS.Timeout | undefined;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`script exceeded ${timeout}ms`)), timeout);
  });

  const finish = (text: string, failed = false) => ({
    text: truncate(text, 24_000),
    images: images.length ? images : undefined,
    ...(failed ? { failed: true as const } : {}),
  });

  try {
    const value = await Promise.race([
      fn(page, getSpace, (ms: number) => new Promise((r) => setTimeout(r, ms)), capture),
      guard,
    ]);
    const parts: string[] = [];
    if (logs.length) parts.push(logs.join("\n"));
    if (value !== undefined) parts.push(`returned: ${fmt(value)}`);
    if (!parts.length) parts.push("(script produced no output — use console.log to report results)");
    return finish(parts.join("\n"));
  } catch (err) {
    // Keep whatever the script logged, and any screenshots it took, so the model
    // can see how far it got instead of losing the whole run.
    const detail = err instanceof Error ? err.message : String(err);
    const head = logs.length ? `${logs.join("\n")}\n\n` : "";
    return finish(`Error: ${head}script failed — ${detail}`, true);
  } finally {
    activeImages = null;
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------ *
 * Isolated script runtime
 * ------------------------------------------------------------------ */

type WorkerRequest =
  | { id: number; kind: "run"; script: string; opts: { timeoutMs?: number; space?: string } }
  | { id: number; kind: "status" }
  | { id: number; kind: "close" }
  | { id: number; kind: "handoff-result"; value: string };

type WorkerRequestWithoutId = WorkerRequest extends infer Request
  ? Request extends { id: number }
    ? Omit<Request, "id">
    : never
  : never;

type WorkerReply =
  | { id: number; kind: "result"; value: unknown }
  | { id: number; kind: "error"; error: string }
  | { id: number; kind: "ready" }
  | { id: number; kind: "handoff"; message: string; timeoutMs: number };

let runtimeWorker: Worker | null = null;
let runtimeId = 0;
const runtimePending = new Map<
  number,
  { resolve: (value: any) => void; reject: (err: Error) => void; ready: () => void }
>();

function stopRuntime(reason?: Error) {
  const worker = runtimeWorker;
  runtimeWorker = null;
  if (worker) void worker.terminate();
  if (reason) {
    for (const pending of runtimePending.values()) pending.reject(reason);
  }
  runtimePending.clear();
}

function ensureRuntime(): Worker {
  if (runtimeWorker) return runtimeWorker;
  const worker = new Worker(new URL(import.meta.url), {
    execArgv: import.meta.url.endsWith(".ts")
      ? process.execArgv.filter((arg) => [
        "--experimental-strip-types", "--no-experimental-strip-types",
        "--experimental-transform-types", "--no-warnings",
      ].includes(arg))
      : [],
  });
  runtimeWorker = worker;
  worker.unref();
  worker.on("message", async (reply: WorkerReply) => {
    if (reply.kind === "handoff") {
      let value = "no human handoff handler is available";
      try {
        if (handoffHook) value = await handoffHook(reply.message, reply.timeoutMs);
      } catch (err) {
        value = `handoff failed: ${err instanceof Error ? err.message : String(err)}`;
      }
      worker.postMessage({ id: reply.id, kind: "handoff-result", value } satisfies WorkerRequest);
      return;
    }
    const pending = runtimePending.get(reply.id);
    if (!pending) return;
    if (reply.kind === "ready") {
      pending.ready();
      return;
    }
    runtimePending.delete(reply.id);
    if (reply.kind === "error") pending.reject(new Error(reply.error));
    else pending.resolve(reply.value);
    if (runtimePending.size === 0) worker.unref();
  });
  worker.on("error", (err) => stopRuntime(err));
  worker.on("exit", (code) => {
    if (runtimeWorker === worker) stopRuntime(code ? new Error(`browser runtime exited with code ${code}`) : undefined);
  });
  return worker;
}

function runtimeRequest<T>(request: WorkerRequestWithoutId, timeoutMs: number, startupMs = 0, signal?: AbortSignal): Promise<T> {
  const worker = ensureRuntime();
  worker.ref();
  const id = ++runtimeId;
  return new Promise<T>((resolve, reject) => {
    let timer: NodeJS.Timeout;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      runtimePending.delete(id);
      cleanup();
      const err = new Error("browser operation was cancelled");
      reject(err);
      stopRuntime(err);
    };
    const arm = (ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        runtimePending.delete(id);
        const err = new Error(`browser operation exceeded ${timeoutMs}ms and was terminated`);
        reject(err);
        stopRuntime(err);
      }, ms);
    };
    arm(timeoutMs + startupMs);
    runtimePending.set(id, {
      resolve: (value) => {
        cleanup();
        resolve(value);
      },
      reject: (err) => {
        cleanup();
        reject(err);
      },
      ready: () => arm(timeoutMs + 500),
    });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.postMessage({ ...request, id });
  });
}

export async function browserStatus(): Promise<string> {
  if (!isMainThread) return browserStatusLocal();
  return runtimeRequest<string>({ kind: "status" }, 15_000);
}

export async function closeBrowser() {
  if (!isMainThread) {
    await closeBrowserLocal();
    return;
  }
  if (!runtimeWorker) return;
  try {
    await runtimeRequest({ kind: "close" }, 5000);
  } finally {
    stopRuntime();
  }
}

export async function runBrowserScript(
  script: string,
  opts: { timeoutMs?: number; space?: string; signal?: AbortSignal } = {},
): Promise<{ text: string; images?: ImagePart[]; failed?: boolean }> {
  const { signal, ...workerOpts } = opts;
  if (!isMainThread) return runBrowserScriptLocal(script, workerOpts);
  const timeout = opts.timeoutMs ?? 180_000;
  try {
    return await runtimeRequest({ kind: "run", script, opts: workerOpts }, timeout, 35_000, signal);
  } catch (err) {
    return { text: `Error: script failed — ${err instanceof Error ? err.message : String(err)}`, failed: true };
  }
}

if (!isMainThread && parentPort) {
  const handoffs = new Map<number, (value: string) => void>();
  let handoffId = 0;
  setHandoffHook((message, timeoutMs) =>
    new Promise<string>((resolve) => {
      const id = ++handoffId;
      handoffs.set(id, resolve);
      parentPort!.postMessage({ id, kind: "handoff", message, timeoutMs } satisfies WorkerReply);
    }),
  );
  let chain: Promise<void> = Promise.resolve();
  const handle = async (request: WorkerRequest): Promise<void> => {
    try {
      let value: unknown;
      if (request.kind === "run") {
        scriptReadyHook = () => parentPort!.postMessage({ id: request.id, kind: "ready" } satisfies WorkerReply);
        try {
          value = await runBrowserScriptLocal(request.script, request.opts);
        } finally {
          scriptReadyHook = null;
        }
      }
      else if (request.kind === "status") value = await browserStatusLocal();
      else if (request.kind === "close") {
        await closeBrowserLocal();
        value = undefined;
      }
      parentPort!.postMessage({ id: request.id, kind: "result", value } satisfies WorkerReply);
    } catch (err) {
      parentPort!.postMessage({
        id: request.id,
        kind: "error",
        error: err instanceof Error ? (err.stack ?? err.message) : String(err),
      } satisfies WorkerReply);
    }
  };
  parentPort.on("message", (request: WorkerRequest) => {
    if (request.kind === "handoff-result") {
      const resolve = handoffs.get(request.id);
      handoffs.delete(request.id);
      resolve?.(request.value);
      return;
    }
    // One script at a time: `session`, `activeImages` and `scriptReadyHook`
    // are process-global, so concurrent runs would mix screenshots and pages.
    chain = chain.then(() => handle(request));
  });
}

function fmt(v: unknown): string {
  if (typeof v === "string") return v;
  if (v === undefined) return "undefined";
  try {
    return JSON.stringify(v, null, 1) ?? String(v);
  } catch {
    return String(v);
  }
}
