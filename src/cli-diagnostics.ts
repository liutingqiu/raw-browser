/** Read-only local diagnostics. This module never imports the browser runtime. */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

type Browser = "edge" | "chrome";
type Issue = { code: string; message: string; path?: string; recovery?: string };
type JsonObject = Record<string, any>;
type Profile = { browser: Browser; profileId: string; pid: number; port: number; alive: boolean; selected: boolean; accountConfigured: boolean };
type Endpoint = { browser: Browser | "direct"; port: number; token?: string };
const MAX_CONFIG_BYTES = 1024 * 1024;
const MAX_ENDPOINTS = 32;
const PROBE_TIMEOUT_MS = 500;

function object(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readJson(file: string, issues: Issue[]): JsonObject | null {
  let text: string;
  try {
    if (fs.statSync(file).size > MAX_CONFIG_BYTES) throw new Error("too large");
    text = fs.readFileSync(file, "utf8").replace(/^\ufeff/, "");
  } catch (error: any) {
    if (error?.code === "ENOENT") return null;
    issues.push({ code: "RAW_CONFIG_UNREADABLE", message: "Cannot read local configuration.", path: file, recovery: "Check file type, size and read permissions." });
    return null;
  }
  try {
    const value: unknown = JSON.parse(text);
    if (!object(value)) throw new Error("expected object");
    return value;
  } catch {
    issues.push({ code: "RAW_CONFIG_INVALID", message: "Expected a JSON object.", path: file, recovery: "Repair the file or restore a known-good backup." });
    return null;
  }
}

function validPort(port: unknown): port is number {
  return typeof port === "number" && Number.isInteger(port) && port > 0 && port <= 65535;
}

function validToken(token: unknown): token is string {
  return typeof token === "string" && /^[\x21-\x7e]{1,4096}$/.test(token);
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error: any) { return error?.code === "EPERM"; }
}

function currentConfig(rawHome: string, issues: Issue[]) {
  const file = path.join(rawHome, "browser-profiles", "current.json");
  const raw = readJson(file, issues);
  let mode = typeof raw?.mode === "string" ? raw.mode : "direct";
  if (mode === "extension") mode = raw?.browser === "chrome" ? "chrome-extension" : "edge-extension";
  if (raw && ((raw.mode !== undefined && typeof raw.mode !== "string") || !["direct", "cdp", "edge-extension", "chrome-extension"].includes(mode) || (raw.account !== undefined && typeof raw.account !== "string"))) {
    issues.push({ code: "RAW_PROFILE_CONFIG_INVALID", message: "Invalid browser mode or account selector.", path: file, recovery: "Use direct, edge-extension or chrome-extension mode and a string account selector." });
    mode = "unknown";
  }
  const browser: Browser | null = mode === "edge-extension" ? "edge" : mode === "chrome-extension" ? "chrome" : null;
  return { configured: raw !== null, mode, browser, account: typeof raw?.account === "string" ? raw.account.trim() : "" };
}

function inventory(rawHome: string, env: NodeJS.ProcessEnv) {
  const issues: Issue[] = [];
  const current = currentConfig(rawHome, issues);
  const profiles: Profile[] = [];
  const endpoints: Endpoint[] = [];
  for (const browser of ["edge", "chrome"] as const) {
    const configFile = env.RAW_BRIDGE_CONFIG && current.browser === browser ? env.RAW_BRIDGE_CONFIG : path.join(rawHome, `${browser}-bridge.json`);
    const config = readJson(configFile, issues);
    const baseToken = validToken(config?.token) ? config.token : undefined;
    if (config && (!baseToken || !validPort(config.port))) {
      issues.push({ code: "RAW_BRIDGE_CONFIG_INVALID", message: `${browser} bridge needs a token and a port between 1 and 65535.`, path: configFile, recovery: "Restore the bridge configuration or rerun its installer." });
    }
    if (!config && current.browser === browser && !issues.some((issue) => issue.path === configFile)) {
      issues.push({ code: "RAW_BRIDGE_CONFIG_MISSING", message: `${browser} extension mode has no bridge configuration.`, path: configFile, recovery: "Install the bridge before selecting extension mode." });
    }
    const sessionsFile = path.join(rawHome, `${browser}-sessions.json`);
    const registry = readJson(sessionsFile, issues);
    if (registry && (!Array.isArray(registry.sessions) || registry.sessions.length > MAX_ENDPOINTS)) {
      issues.push({ code: "RAW_SESSIONS_INVALID", message: "Expected a bounded sessions array.", path: sessionsFile, recovery: "Restore the sessions registry or restart the affected bridge." });
      continue;
    }
    const selector = env.RAW_BROWSER_ACCOUNT?.trim() || current.account;
    for (const session of registry?.sessions ?? []) {
      if (!object(session) || !Number.isInteger(session.pid) || session.pid <= 0 || !validPort(session.port) || (session.profileId !== undefined && (typeof session.profileId !== "string" || !/^[a-zA-Z0-9._:-]{0,128}$/.test(session.profileId))) || (session.token !== undefined && !validToken(session.token))) {
        issues.push({ code: "RAW_SESSION_INVALID", message: "A session has an invalid PID, port or profile identifier.", path: sessionsFile });
        continue;
      }
      const isAlive = alive(session.pid);
      const profileId = session.profileId || "";
      const matches = !!selector && (profileId === selector || (typeof session.email === "string" && session.email.toLowerCase() === selector.toLowerCase()));
      profiles.push({ browser, profileId, pid: session.pid, port: session.port, alive: isAlive, selected: current.browser === browser && isAlive && matches, accountConfigured: !!session.email });
      const token = typeof session.token === "string" && session.token ? session.token : baseToken;
      if (isAlive && token) endpoints.push({ browser, port: session.port, token });
    }
    const live = profiles.filter((profile) => profile.browser === browser && profile.alive);
    if (current.browser === browser) {
      if (!selector && live.length === 1) live[0].selected = true;
      if ((!selector && live.length > 1) || (selector && !live.some((profile) => profile.selected))) {
        issues.push({ code: "RAW_PROFILE_SELECTION_REQUIRED", message: "The configured profile is ambiguous or is not connected.", recovery: "Use raw profiles list, then configure the intended profile ID explicitly." });
      }
    }
    const ids = new Set<string>();
    for (const profile of live) {
      if (profile.profileId && ids.has(profile.profileId)) issues.push({ code: "RAW_DUPLICATE_PROFILE", message: `${browser} has multiple live sessions for one profile.`, path: sessionsFile, recovery: "Restart the affected profile bridge and inspect its host processes." });
      ids.add(profile.profileId);
    }
    if (baseToken && validPort(config?.port) && !endpoints.some((endpoint) => endpoint.browser === browser && endpoint.port === config.port)) endpoints.push({ browser, port: config.port, token: baseToken });
  }
  const publicCurrent = { configured: current.configured, mode: current.mode, accountConfigured: !!(env.RAW_BROWSER_ACCOUNT?.trim() || current.account) };
  return { current: publicCurrent, profiles, issues, endpoints };
}

/** Enumerates registries and checks PIDs only; never prunes, launches or selects. */
export function listProfiles(rawHome: string, env: NodeJS.ProcessEnv = process.env) {
  const { current, profiles, issues } = inventory(rawHome, env);
  return { version: 1, ok: issues.length === 0, current, profiles, issues };
}

type ProbeResult = { browser: string; port: number; status: string; readiness?: string; ready?: boolean | null; nativeConnected?: boolean; extensionHello?: boolean; profileResolved?: boolean; protocolCompatible?: boolean; debuggerReady?: null };

function requestLocal(endpoint: Endpoint, route: string) {
  return new Promise<{ status: string; statusCode?: number; data?: JsonObject }>((resolve) => {
    let done = false;
    const finish = (status: string, details = {}) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ status, ...details });
    };
    // Fixed loopback address and route; no redirects, proxy, page listing or WS.
    const request = http.get({ hostname: "127.0.0.1", port: endpoint.port, path: route, headers: endpoint.token ? { "X-Raw-Bridge-Token": endpoint.token } : {} }, (response) => {
      let text = "";
      let bytes = 0;
      response.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 32 * 1024) { finish("invalid-response"); request.destroy(); }
        else text += chunk;
      });
      response.on("error", () => finish("unreachable"));
      response.on("end", () => {
        const statusCode = response.statusCode;
        if (statusCode !== 200 && statusCode !== 503) return finish(statusCode === 401 ? "unauthorized" : "http-error", { statusCode });
        try {
          const value: unknown = JSON.parse(text);
          if (!object(value)) return finish("invalid-response");
          finish("reachable", { statusCode, data: value });
        } catch { finish("invalid-response"); }
      });
    });
    const timer = setTimeout(() => { finish("timeout"); request.destroy(); }, PROBE_TIMEOUT_MS);
    request.on("error", () => finish("unreachable"));
  });
}

async function probe(endpoint: Endpoint): Promise<ProbeResult> {
  const base = { browser: endpoint.browser, port: endpoint.port };
  if (endpoint.browser === "direct") {
    const result = await requestLocal(endpoint, "/json/version");
    return { ...base, status: result.status === "reachable" && typeof result.data?.Browser !== "string" ? "invalid-response" : result.status };
  }
  const health = await requestLocal(endpoint, "/raw/health");
  if (health.statusCode === 404 || health.statusCode === 405) {
    const legacy = await requestLocal(endpoint, "/json/version");
    const status = legacy.status === "reachable" && typeof legacy.data?.Browser !== "string" ? "invalid-response" : legacy.status;
    return { ...base, status, readiness: "legacy-unknown", ready: null, debuggerReady: null };
  }
  if (health.status !== "reachable") return { ...base, status: health.status };
  const value = health.data!;
  const fields = ["nativeConnected", "extensionHello", "profileResolved", "protocolCompatible", "ready"];
  if (value.hostLive !== true || fields.some((key) => typeof value[key] !== "boolean") || (value.ready && fields.slice(0, 4).some((key) => !value[key]))) return { ...base, status: "invalid-response" };
  return { ...base, status: "reachable", readiness: value.ready ? "bridge-ready" : "not-ready", ready: value.ready, nativeConnected: value.nativeConnected, extensionHello: value.extensionHello, profileResolved: value.profileResolved, protocolCompatible: value.protocolCompatible, debuggerReady: null };
}

/** Bounded GET health/version probes only; no debugger attach or browser launch. */
export async function doctor(rawHome: string, env: NodeJS.ProcessEnv = process.env) {
  const { current, profiles, issues, endpoints } = inventory(rawHome, env);
  let permissions: { status: string; defaultAccess?: string; originCount?: number } = { status: "invalid" };
  try {
    // Lazy script import avoids importing the browser runtime or creating storage.
    const permissionsUrl = new URL("../scripts/permissions.mjs", import.meta.url).href;
    const policy = await import(permissionsUrl);
    const state = policy.readPermissions(env.RAW_PERMISSIONS_FILE || path.join(rawHome, "permissions.json"));
    permissions = { status: "valid", defaultAccess: state.defaultAccess, originCount: Object.keys(state.origins).length };
  } catch (error: any) {
    issues.push({ code: typeof error?.code === "string" ? error.code : "RAW_PERMISSIONS_UNREADABLE", message: "Permissions policy is unavailable; browser actions must wait for repair.", path: typeof error?.path === "string" ? error.path : undefined, recovery: typeof error?.recovery === "string" ? error.recovery : "Repair or restore the permissions policy." });
  }
  if (current.mode === "direct" || current.mode === "cdp") {
    const port = env.RAW_BROWSER_PORT === undefined ? 9222 : Number(env.RAW_BROWSER_PORT);
    if (validPort(port)) endpoints.push({ browser: "direct", port });
    else issues.push({ code: "RAW_PORT_INVALID", message: "RAW_BROWSER_PORT must be an integer between 1 and 65535." });
  }
  const unique = [...new Map(endpoints.map((endpoint) => [`${endpoint.browser}:${endpoint.port}`, endpoint])).values()];
  if (unique.length > MAX_ENDPOINTS) issues.push({ code: "RAW_PROBE_LIMIT", message: "Too many local endpoints; diagnosis was limited to 32 ports." });
  const probes: Awaited<ReturnType<typeof probe>>[] = [];
  const queue = unique.slice(0, MAX_ENDPOINTS);
  await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
    for (let endpoint = queue.shift(); endpoint; endpoint = queue.shift()) probes.push(await probe(endpoint));
  }));
  probes.sort((a, b) => a.browser.localeCompare(b.browser) || a.port - b.port);
  for (const result of probes) {
    const selectedBrowser = `${result.browser}-extension` === current.mode;
    const liveProfiles = profiles.filter((profile) => profile.browser === result.browser && profile.alive);
    const required = selectedBrowser && (!liveProfiles.length || liveProfiles.some((profile) => profile.selected && profile.port === result.port));
    if (required && result.status !== "reachable") issues.push({ code: "RAW_BRIDGE_UNAVAILABLE", message: `${result.browser} bridge on local port ${result.port} is ${result.status}.`, recovery: "Check the browser extension and its native host; doctor does not start them." });
    if (required && result.status === "reachable" && result.ready !== true) issues.push({ code: result.ready === null ? "RAW_HEALTH_LEGACY" : "RAW_BRIDGE_NOT_READY", message: result.ready === null ? `${result.browser} host uses legacy health discovery; full readiness is unknown.` : `${result.browser} host is live but the extension/profile/protocol chain is not ready.`, recovery: result.ready === null ? "Upgrade the host to obtain layered readiness diagnostics." : "Check the intended browser profile, extension connection and host protocol versions." });
  }
  return { version: 1, ok: issues.length === 0, readOnly: true, current, permissions, profiles, probes, issues };
}
