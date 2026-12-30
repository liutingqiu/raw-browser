/** Local diagnosis and explicit profile selection; never imports the browser runtime. */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveBridgeConfig, validateBridgeTarget } from "../scripts/raw-bridge.mjs";

type Browser = "edge" | "chrome";
type Issue = { code: string; message: string; path?: string; recovery?: string };
type JsonObject = Record<string, any>;
type Profile = { browser: Browser; profileId: string; pid: number; port: number; alive: boolean; selected: boolean; accountConfigured: boolean };
type Endpoint = { browser: Browser | "direct"; port: number; token?: string; bridgeEpoch?: string };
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
    const headers: Record<string, string> = {};
    if (endpoint.token) headers["X-Raw-Bridge-Token"] = endpoint.token;
    if (endpoint.bridgeEpoch) headers["X-Raw-Bridge-Epoch"] = endpoint.bridgeEpoch;
    const request = http.get({ hostname: "127.0.0.1", port: endpoint.port, path: route, headers }, (response) => {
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

export class ProfileSelectionError extends Error {
  code: string;
  recovery: string;
  constructor(code: string, message: string, recovery = "Run raw doctor and raw profiles list, repair the reported issue, then retry.") {
    super(code + ": " + message);
    this.name = "ProfileSelectionError";
    this.code = code;
    this.recovery = recovery;
  }
}

function checkedBrowser(browser: string): Browser {
  if (browser !== "chrome" && browser !== "edge") throw new ProfileSelectionError("RAW_BROWSER_INVALID", "--browser must be chrome or edge.");
  return browser;
}

type CurrentSnapshot = { bytes: Buffer; dev: number; ino: number; mtimeMs: number; raw: JsonObject } | null;

function readCurrentSnapshot(file: string): CurrentSnapshot {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) throw new Error("expected bounded regular file");
    const bytes = fs.readFileSync(file);
    const raw: unknown = JSON.parse(bytes.toString("utf8").replace(/^\ufeff/, ""));
    if (!object(raw) || (raw.mode !== undefined && !["direct", "cdp", "extension", "chrome-extension", "edge-extension"].includes(raw.mode)) ||
        (raw.account !== undefined && typeof raw.account !== "string") ||
        (raw.profile !== undefined && typeof raw.profile !== "string") ||
        (raw.browser !== undefined && typeof raw.browser !== "string") ||
        (raw.mode === "extension" && raw.browser !== "chrome" && raw.browser !== "edge")) throw new Error("invalid profile configuration");
    return { bytes, raw, dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs };
  } catch (error: any) {
    if (error?.code === "ENOENT") return null;
    throw new ProfileSelectionError("RAW_PROFILE_CONFIG_INVALID", "The existing current.json cannot be safely updated. Its contents were preserved.",
      "Repair current.json or restore a known-good backup before selecting a profile.");
  }
}

function sameCurrent(a: CurrentSnapshot, b: CurrentSnapshot): boolean {
  if (!a || !b) return a === b;
  return a.dev === b.dev && a.ino === b.ino && a.mtimeMs === b.mtimeMs && a.bytes.equals(b.bytes);
}

function writeDurable(file: string, bytes: string | Buffer) {
  const descriptor = fs.openSync(file, "wx", 0o600);
  try {
    fs.writeFileSync(descriptor, bytes);
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
  } catch (error) {
    try { fs.closeSync(descriptor); } catch { /* already closed */ }
    fs.rmSync(file, { force: true });
    throw error;
  }
}

function applyProfileSelection(file: string, before: CurrentSnapshot, browser: Browser, profileId: string) {
  const directory = path.dirname(file);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const lock = file + ".lock";
  let locked = false;
  const suffix = crypto.randomUUID();
  const temporary = file + ".new-" + suffix;
  let backup: string | null = null;
  let applied = false;
  try {
    try { writeDurable(lock, String(process.pid)); locked = true; }
    catch (error: any) {
      if (error?.code === "EEXIST") throw new ProfileSelectionError("RAW_PROFILE_SELECTION_BUSY", "Another selection owns the current.json lock.", "Wait for that command, or inspect and remove a stale current.json.lock after confirming it is unused.");
      throw error;
    }
    if (!sameCurrent(before, readCurrentSnapshot(file))) throw new ProfileSelectionError("RAW_PROFILE_CONFIG_CHANGED", "current.json changed during validation; retry selection.");
    if (before) {
      backup = file + ".backup-" + suffix;
      writeDurable(backup, before.bytes);
    }
    const next = { ...(before?.raw ?? {}), mode: browser + "-extension", account: profileId };
    writeDurable(temporary, JSON.stringify(next, null, 2) + "\n");
    if (!sameCurrent(before, readCurrentSnapshot(file))) throw new ProfileSelectionError("RAW_PROFILE_CONFIG_CHANGED", "current.json changed before the atomic update; retry selection.");
    fs.renameSync(temporary, file);
    applied = true;
    // Directory syncing is supported on Unix; Windows ignores this durability hint.
    let descriptor: number | undefined;
    try { descriptor = fs.openSync(directory, "r"); fs.fsyncSync(descriptor); } catch { /* platform-dependent */ }
    finally { if (descriptor !== undefined) { try { fs.closeSync(descriptor); } catch { /* durability hint only */ } } }
    return backup;
  } finally {
    try {
      fs.rmSync(temporary, { force: true });
      if (locked) fs.rmSync(lock, { force: true });
    } catch (error) {
      if (error instanceof Error) Object.assign(error, { applied });
      throw error;
    }
  }
}

/** Validate one live modern bridge; write only current.json on explicit apply. */
export async function selectProfile(rawHome: string, options: { browser: string; profileId: string; dryRun?: boolean }, env: NodeJS.ProcessEnv = process.env) {
  const browser = checkedBrowser(options.browser);
  const profileId = options.profileId;
  if (!/^[a-zA-Z0-9._:-]{1,128}$/.test(profileId)) throw new ProfileSelectionError("RAW_PROFILE_ID_INVALID", "--profile-id must be a profile identifier from raw profiles list.");
  const file = path.join(rawHome, "browser-profiles", "current.json");
  const before = readCurrentSnapshot(file);
  const issues: Issue[] = [];
  const sessions = readJson(path.join(rawHome, browser + "-sessions.json"), issues);
  if (issues.length || !sessions || !Array.isArray(sessions.sessions) || sessions.sessions.length > MAX_ENDPOINTS) {
    throw new ProfileSelectionError("RAW_SESSIONS_INVALID", "A bounded, readable live-session registry is required for selection.");
  }
  // A malformed registry must never turn a duplicate live identity into a unique one.
  if (sessions.sessions.some((session: unknown) => !object(session) || !Number.isInteger(session.pid) || session.pid <= 0 ||
      !validPort(session.port) || (session.profileId !== undefined && (typeof session.profileId !== "string" || !/^[a-zA-Z0-9._:-]{0,128}$/.test(session.profileId))) ||
      (session.token !== undefined && !validToken(session.token)) || (session.bridgeEpoch !== undefined && (typeof session.bridgeEpoch !== "string" || !/^[a-zA-Z0-9._:-]{0,128}$/.test(session.bridgeEpoch))))) {
    throw new ProfileSelectionError("RAW_SESSIONS_INVALID", "A live-session registry entry is invalid; no selection was changed.");
  }
  const target = resolveBridgeConfig({ browser, env: { ...env, RAW_HOME: rawHome, RAW_BROWSER_ACCOUNT: profileId, RAW_BROWSER_PORT: undefined } });
  if (!validToken(target.token)) throw new ProfileSelectionError("RAW_BRIDGE_CONFIG_INVALID", "The selected bridge credentials are invalid; restore its configuration.");
  const endpoint: Endpoint = { browser, port: target.port, token: target.token, bridgeEpoch: target.bridgeEpoch };
  const version = await requestLocal(endpoint, "/json/version");
  if (version.statusCode === 409) throw new ProfileSelectionError("BRIDGE_RESTARTED", "The bridge lifecycle changed before selection; retry.");
  if (version.status !== "reachable" || version.statusCode !== 200 || !version.data) {
    throw new ProfileSelectionError("PROFILE_NOT_READY", "The selected profile did not return an authenticated bridge identity.");
  }
  const verified = validateBridgeTarget(target, version.data);
  if (!verified.bridgeEpoch || version.data["Raw-Ready"] !== true) {
    throw new ProfileSelectionError("PROFILE_NOT_READY", "Profile selection requires a ready host with lifecycle identity.", "Upgrade the native host and reconnect the intended profile, then retry.");
  }
  const health = await requestLocal({ ...endpoint, bridgeEpoch: verified.bridgeEpoch }, "/raw/health");
  if (health.statusCode === 409) throw new ProfileSelectionError("BRIDGE_RESTARTED", "The bridge lifecycle changed during selection; retry.");
  const value = health.data;
  if (health.status !== "reachable" || health.statusCode !== 200 || !value ||
      ["hostLive", "nativeConnected", "extensionHello", "profileResolved", "protocolCompatible", "ready"].some((field) => value[field] !== true)) {
    throw new ProfileSelectionError("PROFILE_NOT_READY", "The selected profile has not passed the host, extension and protocol readiness checks.");
  }
  if (value.profileId !== profileId) throw new ProfileSelectionError("PROFILE_MISMATCH", "Health and hello do not identify the same selected profile.");
  if (value.bridgeEpoch !== verified.bridgeEpoch) throw new ProfileSelectionError("BRIDGE_RESTARTED", "The bridge lifecycle changed during selection; retry.");
  const dryRun = options.dryRun === true;
  const backup = dryRun ? null : applyProfileSelection(file, before, browser, profileId);
  return { version: 1, ok: true, dryRun, readOnly: dryRun, applied: !dryRun, browser, profileId, port: target.port,
    identityVerified: true, readiness: "bridge-ready", configFile: file, backup,
    changes: { mode: browser + "-extension", account: profileId },
    environmentOverrides: { account: Boolean(env.RAW_BROWSER_ACCOUNT?.trim()), port: Boolean(env.RAW_BROWSER_PORT?.trim()) },
    nextAction: dryRun ? "Repeat without --dry-run to apply this verified selection." : "New commands will use this profile unless environment overrides are set. Existing runtimes keep their current target; close them before switching." };
}

/** Produce a concrete installation plan without running the installer or writing files. */
export async function setupPlan(rawHome: string, options: { browser?: string; mode?: string; dryRun?: boolean; platform?: NodeJS.Platform }, env: NodeJS.ProcessEnv = process.env) {
  const mode = options.mode || (options.browser ? "extension" : "choose");
  if (!["choose", "extension", "direct"].includes(mode)) throw new ProfileSelectionError("RAW_SETUP_MODE_INVALID", "--mode must be extension or direct.");
  if (mode === "choose") return {
    version: 1, ok: true, mode, dryRun: options.dryRun === true, readOnly: true, applied: false, browser: null,
    choices: [
      { mode: "extension", title: "Use an existing signed-in browser", command: ["raw", "setup", "--mode", "extension", "--browser", "chrome", "--dry-run"] },
      { mode: "direct", title: "Use an independent test browser", command: ["raw", "setup", "--mode", "direct", "--dry-run"] },
    ], steps: [], issues: [] as Issue[], installerCommand: null, installerPreviewCommand: null,
    nextAction: "Choose extension or direct mode. This command made no changes.",
  };
  if (mode === "direct") {
    if (options.browser) throw new ProfileSelectionError("RAW_SETUP_OPTION_INVALID", "--browser chrome|edge applies to extension mode. Direct mode uses a dedicated test profile.");
    const issues: Issue[] = [];
    const file = path.join(rawHome, "browser-profiles", "current.json");
    const existing = readJson(file, issues);
    const profile = path.join(path.resolve(rawHome), "browser-profiles", "direct-test");
    return { version: 1, ok: issues.length === 0, mode, dryRun: options.dryRun === true, readOnly: true, applied: false, browser: null,
      configHome: path.resolve(rawHome), configurationProposal: { path: file, value: { mode: "direct", profile }, existingPreserved: existing !== null || fs.existsSync(file) },
      steps: [
        { id: "dedicated-profile", status: fs.existsSync(profile) ? "present-unverified" : "planned", path: profile, action: "A separate test profile can keep its own future logins. Setup does not start it or reuse a signed-in browser." },
        { id: "select-direct", status: existing?.mode === "direct" && existing.profile === profile ? "configured-unverified" : "manual-review", path: file, action: "Review the configuration proposal. Back up the current selection before applying it yourself; setup never overwrites it." },
        { id: "read-only-check", status: "waiting", action: "After reviewing and applying the selection, use raw doctor --json, then explicitly start a read-only task in the dedicated profile." },
        { id: "mcp", status: "unsupported-in-direct-mode", action: "The bundled raw-mcp uses an extension bridge. Use the raw CLI/JavaScript API for direct mode, or choose extension mode for MCP." },
      ], issues, installerCommand: null, installerPreviewCommand: null,
      nextAction: "Review the direct configuration proposal. No browser, installer, client configuration or selection was changed.",
    };
  }
  const browser = checkedBrowser(options.browser || "");
  const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const installer = path.join(packageRoot, "scripts", "install-edge-bridge.mjs");
  const home = path.basename(path.resolve(rawHome)) === ".raw" ? path.dirname(path.resolve(rawHome)) : env.HOME || env.USERPROFILE || os.homedir();
  type InstallPlan = { rawHome: string; current: string; edgeHost: string; chromeHost: string; edgeConfig: string; chromeConfig: string; edgeManifest: string; chromeManifest: string; extensionPath: string; browserDirs: { edge: string | null; chrome: string | null } };
  const moduleUrl = new URL("../scripts/install-edge-bridge.mjs", import.meta.url).href;
  const installerModule = await import(moduleUrl) as { planInstall(options: { home: string; browser: Browser }): InstallPlan; HOST_NAME: string };
  const plan = installerModule.planInstall({ home, browser });
  const issues: Issue[] = [];
  const configFile = path.join(rawHome, browser + "-bridge.json");
  const config = readJson(configFile, issues);
  const configValid = Boolean(config && validPort(config.port) && validToken(config.token));
  if (config && !configValid) issues.push({ code: "RAW_BRIDGE_CONFIG_INVALID", message: "The bridge configuration needs a valid token and port.", path: configFile, recovery: "Restore it or run the installer explicitly; setup never replaces it." });
  const current = currentConfig(rawHome, issues);
  const hostFile = browser === "chrome" ? plan.chromeHost : plan.edgeHost;
  const hostManifest = browser === "chrome" ? plan.chromeManifest : plan.edgeManifest;
  const registrationDirectory = plan.browserDirs[browser];
  const registration = registrationDirectory ? path.join(registrationDirectory, installerModule.HOST_NAME + ".json")
    : "HKCU\\Software\\" + (browser === "chrome" ? "Google\\Chrome" : "Microsoft\\Edge") + "\\NativeMessagingHosts\\" + installerModule.HOST_NAME;
  const policyFile = env.RAW_PERMISSIONS_FILE || path.join(rawHome, "permissions.json");
  let policyStatus = fs.existsSync(policyFile) ? "valid" : "default-allow";
  try {
    const policyUrl = new URL("../scripts/permissions.mjs", import.meta.url).href;
    const policy = await import(policyUrl) as { assertPermissionsHealthy(file: string): void };
    policy.assertPermissionsHealthy(policyFile);
  } catch (error: any) {
    policyStatus = "invalid";
    issues.push({ code: typeof error?.code === "string" ? error.code : "RAW_PERMISSIONS_UNREADABLE", message: "Repair the permissions policy before browser actions. Setup preserves it.", recovery: "Restore a valid policy; setup does not approve or replace policy files." });
  }
  if (path.resolve(rawHome) !== path.resolve(plan.rawHome)) issues.push({ code: "RAW_INSTALL_HOME_MISMATCH", message: "RAW_HOME uses a custom directory; the installer writes to the displayed installation home.", recovery: "Review both paths and use a matching installation home before running the installer." });
  const listing = listProfiles(rawHome, env);
  for (const issue of listing.issues) {
    if (!issues.some((entry) => entry.code === issue.code && entry.path === issue.path)) issues.push(issue);
  }
  const connected = listing.profiles.filter((profile) => profile.browser === browser && profile.alive);
  const steps = [
    { id: "native-host", status: fs.existsSync(hostFile) ? "present-unverified" : "missing", path: hostFile, action: "Install a verified native-host release with the installer." },
    { id: "host-manifest", status: fs.existsSync(hostManifest) ? "present-unverified" : "missing", path: hostManifest, action: "The installer writes the browser-specific native messaging manifest." },
    { id: "browser-registration", status: registrationDirectory ? fs.existsSync(registration) ? "present-unverified" : "missing" : "not-inspected", path: registration, action: "The installer registers the native host for this browser." },
    { id: "bridge-config", status: config ? configValid ? "valid" : "invalid" : "missing", path: configFile, action: "Keep existing credentials; the installer creates missing bridge configuration." },
    { id: "extension", status: fs.existsSync(path.join(plan.extensionPath, "manifest.json")) ? "bundled" : "missing", path: plan.extensionPath, action: "Open " + browser + "://extensions, enable developer mode and load this unpacked extension in the intended profile." },
    { id: "connect-profile", status: connected.length ? "registered-unverified" : "waiting", action: "Reconnect from the extension popup, then run raw doctor and raw profiles list." },
    { id: "select-profile", status: current.browser === browser && connected.some((profile) => profile.selected) ? "configured-unverified" : "waiting", action: "Run raw profiles select --browser " + browser + " --profile-id ID --dry-run, then repeat without --dry-run." },
    { id: "mcp-config", status: "manual-review", action: "Run raw mcp-config --browser " + browser + " --profile-id ID --agent NAME. Supply --client-config PATH to inspect only that client for duplicate Raw definitions before adding one entry for this logical agent." },
    { id: "permissions", status: policyStatus, action: policyStatus === "default-allow" ? "No policy file is configured; the existing default allows origins. Review per-origin permissions for this browser profile." : "Review per-origin permissions for this real browser profile." },
  ];
  const installerCommand = [process.execPath, installer, "--browser", browser];
  if ((options.platform || process.platform) !== "win32") installerCommand.push("--home", home);
  return { version: 1, ok: issues.length === 0, mode, dryRun: options.dryRun === true, readOnly: true, applied: false, browser,
    configHome: path.resolve(rawHome), installationHome: plan.rawHome, steps, issues,
    profiles: connected.map(({ browser: kind, profileId, port }) => ({ browser: kind, profileId, port })),
    installerCommand, installerPreviewCommand: [...installerCommand, "--dry-run"],
    nextAction: "Setup only prepares a plan. Review the installer preview, then run the displayed installer explicitly to install or repair the bridge." };
}

type ClientServer = { name: string; command?: string; args?: string[]; env?: Record<string, string>; enabled?: boolean; cwd?: string };
type ClientParse = { entries: ClientServer[]; complete: boolean };

function jsonClientConfig(text: string): ClientParse {
  const value: unknown = JSON.parse(text);
  if (!object(value)) return { entries: [], complete: false };
  const maps = [value.mcpServers, value.mcp_servers].filter((entry) => entry !== undefined);
  if (!maps.length || maps.some((entry) => !object(entry))) return { entries: [], complete: false };
  const entries: ClientServer[] = [];
  let complete = true;
  for (const servers of maps) for (const [name, raw] of Object.entries(servers as JsonObject)) {
    if (!object(raw) || typeof raw.command !== "string" || (raw.args !== undefined && (!Array.isArray(raw.args) || raw.args.some((arg: unknown) => typeof arg !== "string"))) ||
        (raw.env !== undefined && (!object(raw.env) || Object.values(raw.env).some((entry) => typeof entry !== "string"))) ||
        (raw.enabled !== undefined && typeof raw.enabled !== "boolean") || (raw.disabled !== undefined && typeof raw.disabled !== "boolean") ||
        (raw.cwd !== undefined && typeof raw.cwd !== 'string')) { complete = false; continue; }
    entries.push({ name, command: raw.command, args: raw.args || [], env: raw.env || {}, enabled: raw.enabled !== false && raw.disabled !== true, cwd: raw.cwd });
  }
  // JSON.parse discards repeated members. Refuse a definitive result when keys
  // repeat, even in an unrelated object, rather than overlook an overwritten server.
  const frames: Set<string>[] = [];
  const token = /"(?:[^"\\]|\\.)*"|[{}\[\]:,]/g;
  let match: RegExpExecArray | null;
  while ((match = token.exec(text))) {
    if (match[0] === "{") frames.push(new Set());
    else if (match[0] === "}") frames.pop();
    else if (match[0].startsWith('"') && /^\s*:/.test(text.slice(token.lastIndex))) {
      const key = JSON.parse(match[0]); const frame = frames.at(-1);
      if (frame?.has(key)) complete = false;
      frame?.add(key);
    }
  }
  return { entries, complete };
}

function tomlClientConfig(text: string): ClientParse {
  const entries: ClientServer[] = [];
  let current: ClientServer | undefined;
  let environment = false;
  let complete = true;
  const sections = new Set<string>();
  const fields = new Set<string>();
  const scalar = (value: string): unknown => /^'[^']*'$/.test(value) ? value.slice(1, -1) : JSON.parse(value);
  for (const source of text.split(/\r?\n/)) {
    const line = source.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      const section = /^\[mcp_servers\.([A-Za-z0-9_-]+)(\.env)?\]$/.exec(line);
      // Other table grammars (quoted/dotted names, arrays of tables, etc.) are
      // outside this deliberately limited parser; never claim a full judgment.
      if (!section) { complete = false; current = undefined; continue; }
      if (sections.has(line)) complete = false;
      sections.add(line); environment = Boolean(section[2]);
      current = entries.find((entry) => entry.name === section[1]);
      if (!current) { current = { name: section[1], env: {}, args: [], enabled: true }; entries.push(current); }
      continue;
    }
    if (!current) {
      // Permit simple unrelated root settings, but not unknown/multiline syntax.
      const setting = /^([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(line);
      if (!setting || setting[1] === 'mcp_servers') complete = false;
      else { try { scalar(setting[2]); } catch { complete = false; } }
      continue;
    }
    const field = /^([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(line);
    if (!field) { complete = false; continue; }
    const key = current.name + '/' + environment + '/' + field[1];
    if (fields.has(key)) complete = false;
    fields.add(key);
    try {
      const value = scalar(field[2]);
      if (environment) { if (typeof value !== 'string') throw new Error(); current.env![field[1]] = value; }
      else if (field[1] === 'command' && typeof value === 'string') current.command = value;
      else if (field[1] === 'args' && Array.isArray(value) && value.every((entry) => typeof entry === 'string')) current.args = value;
      else if (field[1] === 'cwd' && typeof value === 'string') current.cwd = value;
      else if (field[1] === 'enabled' && typeof value === 'boolean') current.enabled = value;
      else if (field[1] === 'disabled' && typeof value === 'boolean') current.enabled = !value;
      else if (!['startup_timeout_sec', 'tool_timeout_sec'].includes(field[1]) || typeof value !== 'number') complete = false;
    } catch { complete = false; }
  }
  return { entries, complete: complete && sections.size > 0 && entries.every((entry) => typeof entry.command === 'string') };
}

function commandIdentity(entry: ClientServer) {
  const basename = (name: string) => path.win32.basename(path.posix.basename(name)).toLowerCase().replace(/\.(exe|cmd)$/i, '');
  const command = basename(entry.command || '');
  const args = entry.args || [];
  const script = args.filter((arg) => arg !== '--no-warnings')[0];
  const builtin = command === 'raw-mcp' || (['node', 'nodejs'].includes(command) && script !== undefined && basename(script) === 'raw-browser-mcp.mjs');
  const named = /^raw(?:$|[-_])/i.test(entry.name);
  if (!builtin && !named) return null;
  // Never expose arbitrary command arguments or environment values: clients may
  // keep credentials there. Different targets are not exact duplicates.
  const env = entry.env || {};
  const target = [env.RAW_HOME || '<inherited>', env.RAW_BRIDGE_BROWSER || env.RAW_BROWSER_BRIDGE || '<inherited>', env.RAW_BROWSER_ACCOUNT || '<inherited>', env.RAW_BROWSER_PORT || '', env.RAW_BRIDGE_CONFIG || ''];
  const normalizedCommand = ['node', 'nodejs'].includes(command) ? 'node' : entry.command;
  return { builtin, signature: JSON.stringify([[normalizedCommand, args.filter((arg) => arg !== '--no-warnings'), entry.cwd || ''], ...target,
    env.RAW_CLI || '', env.RAW_NODE || '', env.RAW_MCP_SUBPROCESS || '0']),
    browser: ['chrome', 'edge'].includes(env.RAW_BRIDGE_BROWSER) ? env.RAW_BRIDGE_BROWSER : null, profileConfigured: Boolean(env.RAW_BROWSER_ACCOUNT) };
}

/** Inspect only explicitly named client files. Never count, stop or remove processes. */
export function inspectMcpClients(files: string[], proposed?: ClientServer) {
  if (files.length > 16) throw new ProfileSelectionError('RAW_MCP_CONFIG_LIMIT', 'Inspect at most 16 explicitly named client configuration files at once.');
  return files.map((requested) => {
    const file = path.resolve(requested);
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) throw new Error();
      const text = fs.readFileSync(file, 'utf8').replace(/^\ufeff/, '');
      const parsed = path.extname(file).toLowerCase() === '.json' ? jsonClientConfig(text)
        : path.extname(file).toLowerCase() === '.toml' ? tomlClientConfig(text) : { entries: [], complete: false };
      const raw = parsed.entries.map((entry) => ({ entry, identity: commandIdentity(entry) })).filter((item) => item.identity);
      const groups = new Map<string, string[]>();
      for (const { entry, identity } of raw) {
        if (entry.enabled === false) continue;
        const group = groups.get(identity!.signature) || []; group.push(entry.name); groups.set(identity!.signature, group);
      }
      return { path: file, status: parsed.complete ? 'inspected' : 'cannot-determine',
        rawDefinitions: raw.map(({ entry, identity }) => ({ name: entry.name, enabled: entry.enabled !== false, recognizedCommand: identity!.builtin, browser: identity!.browser, profileConfigured: identity!.profileConfigured })),
        equivalentDefinitions: parsed.complete ? [...groups.values()].filter((names) => names.length > 1) : [],
        multipleRawDefinitions: raw.filter(({ entry }) => entry.enabled !== false).length > 1,
        proposedNameExists: parsed.complete && proposed ? parsed.entries.some((entry) => entry.name === proposed.name) : null,
        equivalentToProposed: parsed.complete && proposed ? raw.filter(({ entry, identity }) => entry.enabled !== false && identity!.signature === commandIdentity(proposed)?.signature).map(({ entry }) => entry.name) : [],
        nextAction: parsed.complete ? 'Review definitions by logical agent and target. Multiple agents can intentionally have separate entries; no file or process was changed.'
          : 'Only JSON mcpServers/mcp_servers and simple TOML mcp_servers tables are supported. Unknown or duplicate syntax prevents a complete judgment; inspect this file manually.' };
    } catch {
      return { path: file, status: 'cannot-determine', rawDefinitions: [], equivalentDefinitions: [], multipleRawDefinitions: false, proposedNameExists: null, equivalentToProposed: [],
        nextAction: 'Cannot safely parse this bounded regular configuration file. Its contents were not changed or included in this report.' };
    }
  });
}

/** Generate a fragment; the server name never becomes the agent session identity. */
export function mcpConfigPlan(rawHome: string, options: { browser: string; profileId: string; agent: string; format?: string; clientConfigs?: string[] }) {
  const browser = checkedBrowser(options.browser);
  if (!/^[a-zA-Z0-9._:-]{1,128}$/.test(options.profileId)) throw new ProfileSelectionError('RAW_PROFILE_ID_INVALID', '--profile-id must be a stable local identifier, not an account email.');
  if (!/^[a-zA-Z0-9_-]{1,48}$/.test(options.agent)) throw new ProfileSelectionError('RAW_AGENT_NAME_INVALID', '--agent must contain 1–48 letters, numbers, underscores or hyphens.');
  const format = options.format || 'json';
  if (!['json', 'toml'].includes(format)) throw new ProfileSelectionError('RAW_MCP_FORMAT_INVALID', '--format must be json or toml.');
  const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const name = 'raw-' + options.agent;
  const definition = { command: process.execPath, args: [path.join(packageRoot, 'mcp', 'raw-browser-mcp.mjs')], env: {
    RAW_HOME: path.resolve(rawHome), RAW_BRIDGE_BROWSER: browser, RAW_BROWSER_ACCOUNT: options.profileId,
    RAW_BROWSER_PORT: '', RAW_BRIDGE_CONFIG: '', RAW_CLI: '', RAW_MCP_SUBPROCESS: '0',
  } };
  const config = { mcpServers: { [name]: definition } };
  const toml = '[mcp_servers.' + name + ']\ncommand = ' + JSON.stringify(definition.command) + '\nargs = ' + JSON.stringify(definition.args) +
    '\n\n[mcp_servers.' + name + '.env]\n' + Object.entries(definition.env).map(([key, value]) => key + ' = ' + JSON.stringify(value)).join('\n') + '\n';
  return { version: 1, ok: true, readOnly: true, applied: false, browser, profileId: options.profileId, logicalAgent: options.agent, serverName: name,
    identity: 'Each logical agent needs one MCP connection. Start a separate process per agent; its immutable session UUID is generated at startup and is never copied from this name.',
    format, config, configurationText: format === 'toml' ? toml : JSON.stringify(config, null, 2) + '\n', inspections: inspectMcpClients(options.clientConfigs || [], { name, ...definition }),
    nextAction: 'Review this fragment, verify the selected profile with raw doctor, then add exactly one definition for this logical agent to the intended client yourself. No files or services were changed.' };
}
