#!/usr/bin/env node
/**
 * Per-origin browser permissions.
 *
 * The extension bridge drives the human's real, logged-in profile, so an agent
 * should be able to answer "may I open this site?" before it navigates there.
 * The default is allow (raw stays frictionless); set `defaultAccess` to "ask"
 * or "deny" in `$RAW_HOME/permissions.json` to turn on confirmation, and pin
 * individual origins with an explicit allow/deny.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const VERSION = 1;
const DECISIONS = new Set(["allow", "ask", "deny"]);
/** stat-driven in-memory cache keyed by resolved path. */
const permissionsCache = new Map();
const configuredPolicies = new Set();

function statKey(file) {
  const st = fs.statSync(file, { bigint: true });
  return { ino: st.ino, size: st.size, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs };
}

function sameStat(a, b) {
  return a && b && a.ino !== 0n && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function clonePermissions(state) {
  const origins = {};
  for (const [origin, entry] of Object.entries(state.origins)) {
    origins[origin] = { access: entry.access, approvedAt: entry.approvedAt };
  }
  return { version: state.version, defaultAccess: state.defaultAccess, origins };
}

export function defaultPermissionsPath() {
  const home = process.env.RAW_HOME || path.join(os.homedir(), ".raw");
  return path.join(home, "permissions.json");
}

function emptyPermissions() {
  return { version: VERSION, defaultAccess: "allow", origins: {} };
}

export class PermissionsPolicyError extends Error {
  constructor(code, file, detail) {
    const resolved = path.resolve(file);
    const recovery = "Repair the permissions file or restore a known-good backup, then retry. Approval cannot replace an invalid policy.";
    super(`${code}: permissions policy at ${resolved}: ${detail}. ${recovery}`);
    this.name = "PermissionsPolicyError";
    this.code = code;
    this.path = resolved;
    this.recovery = recovery;
  }

  toJSON() {
    return { code: this.code, message: this.message, path: this.path, recovery: this.recovery };
  }
}

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalize(raw, file) {
  const invalid = (detail) => { throw new PermissionsPolicyError("RAW_PERMISSIONS_INVALID_SCHEMA", file, detail); };
  if (!record(raw)) invalid("expected a policy object");
  if (Object.keys(raw).some((key) => !["version", "defaultAccess", "origins"].includes(key))) invalid("unknown policy field");
  if (raw.version !== undefined && raw.version !== VERSION) invalid("unsupported policy version (expected 1)");
  if (!DECISIONS.has(raw.defaultAccess)) invalid("defaultAccess must be allow, ask or deny");
  if (raw.origins !== undefined && !record(raw.origins)) invalid("origins must be an object");
  const origins = {};
  if (raw.origins) {
    for (const [origin, entry] of Object.entries(raw.origins)) {
      if (originFor(origin) !== origin) invalid("origin keys must be canonical http(s) origins");
      if (!record(entry) || !DECISIONS.has(entry.access)) invalid("each origin must have allow, ask or deny access");
      if (Object.keys(entry).some((key) => !["access", "approvedAt"].includes(key))) invalid("unknown origin policy field");
      if (entry.approvedAt !== undefined && (typeof entry.approvedAt !== "number" || !Number.isFinite(entry.approvedAt) || entry.approvedAt < 0)) invalid("approvedAt must be a non-negative timestamp");
      origins[origin] = {
        access: entry.access,
        approvedAt: entry.approvedAt ?? 0,
      };
    }
  }
  return { version: VERSION, defaultAccess: raw.defaultAccess, origins };
}

function readPermissionsCached(file = defaultPermissionsPath()) {
  const resolved = path.resolve(file);
  let st;
  try {
    st = statKey(resolved);
    configuredPolicies.add(resolved);
  } catch (error) {
    permissionsCache.delete(resolved);
    if (error?.code === "ENOENT" && !configuredPolicies.has(resolved)) {
      // A dangling symlink is a configured but unavailable policy, not first use.
      try { fs.lstatSync(resolved); configuredPolicies.add(resolved); } catch (linkError) {
        if (linkError?.code === "ENOENT") return emptyPermissions();
      }
    }
    configuredPolicies.add(resolved);
    throw new PermissionsPolicyError("RAW_PERMISSIONS_UNREADABLE", resolved, "cannot read the configured policy");
  }
  if (st.ino !== 0n) {
    const cached = permissionsCache.get(resolved);
    if (cached && sameStat(cached.stat, st)) return cached.state;
  }
  try {
    let text;
    try { text = fs.readFileSync(resolved, "utf8").replace(/^\ufeff/, ""); } catch {
      throw new PermissionsPolicyError("RAW_PERMISSIONS_UNREADABLE", resolved, "cannot read the configured policy");
    }
    let parsed;
    try { parsed = JSON.parse(text); } catch {
      throw new PermissionsPolicyError("RAW_PERMISSIONS_INVALID_JSON", resolved, "invalid JSON");
    }
    const state = normalize(parsed, resolved);
    if (st.ino !== 0n) permissionsCache.set(resolved, { stat: st, state });
    else permissionsCache.delete(resolved);
    return state;
  } catch (error) {
    permissionsCache.delete(resolved);
    throw error;
  }
}

export function readPermissions(file = defaultPermissionsPath()) {
  return clonePermissions(readPermissionsCached(file));
}

/** Validate before granting even a process-local approval. Never repairs or writes. */
export function assertPermissionsHealthy(file = defaultPermissionsPath()) {
  readPermissionsCached(file);
}

function writePermissions(state, file) {
  const resolved = path.resolve(file);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const tmp = `${resolved}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, resolved);
  configuredPolicies.add(resolved);
  let st;
  try { st = statKey(resolved); } catch { /* a later read reports the failure */ }
  if (st && st.ino !== 0n) permissionsCache.set(resolved, { stat: st, state: clonePermissions(state) });
  else permissionsCache.delete(resolved);
}

/** Normalize a bare host or full URL into an http(s) origin, else null. */
export function originFor(url) {
  const text = String(url ?? "").trim();
  if (!text) return null;
  const candidate = text.startsWith("//")
    ? `https:${text}`
    : /^[a-z][a-z0-9+.-]*:\d+(?:[/?#]|$)/i.test(text)
      ? `https://${text}`
      : /^[a-z][a-z0-9+.-]*:/i.test(text)
        ? text
        : `https://${text}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.origin;
    return null;
  } catch {
    return null;
  }
}

/**
 * Decision for one URL. Non-http(s) URLs (file:, about:, data:) are outside the
 * origin model and always allowed; the caller can still refuse on its own.
 */
export function accessFor(url, { file = defaultPermissionsPath(), permissions } = {}) {
  const state = permissions === undefined ? readPermissionsCached(file) : normalize(permissions, file);
  const origin = originFor(url);
  if (!origin) return { origin: null, decision: "allow", source: "non-http" };
  const entry = state.origins[origin];
  if (entry) return { origin, decision: entry.access, source: "origin" };
  return { origin, decision: state.defaultAccess, source: "default" };
}

/** Persist an allow for one origin (`scope: "persistent"`). */
export function approveOrigin(url, { file = defaultPermissionsPath() } = {}) {
  const origin = originFor(url);
  if (!origin) throw new Error(`not an http(s) URL: ${url}`);
  const state = clonePermissions(readPermissionsCached(file));
  state.origins[origin] = { access: "allow", approvedAt: Date.now() };
  writePermissions(state, file);
  return origin;
}
