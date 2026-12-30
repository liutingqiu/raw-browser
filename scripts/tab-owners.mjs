#!/usr/bin/env node
/**
 * Tab ownership registry shared by every agent process.
 *
 * The browser is one profile with one set of tabs, but several agents may drive
 * it. This file records which agent owns which tab, so an agent can only act on
 * tabs it claimed and never silently takes over the page a human is reading.
 *
 * Storage: a small JSON file under RAW_HOME, guarded by a lock file and
 * written atomically. Reads are tolerant: a corrupt file becomes an empty
 * registry instead of blocking every agent.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const VERSION = 2;
const MAX_LABEL = 32;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
/** stat-driven in-memory cache keyed by absolute file path. */
const registryCache = new Map();

function cloneState(state) {
  const owners = {};
  for (const [label, entry] of Object.entries(state.owners)) {
    owners[label] = { ...entry, tabs: [...entry.tabs] };
  }
  return {
    version: state.version,
    owners,
    tabs: { ...state.tabs },
    groups: { ...state.groups },
  };
}

function statKey(file) {
  try {
    const st = fs.statSync(file, { bigint: true });
    return { ino: st.ino, size: st.size, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs };
  } catch {
    return null;
  }
}

function sameStat(a, b) {
  // On filesystems with ino === 0n (e.g. FAT32/SMB), bypass cache to avoid
  // false hits on same-size in-place overwrites within one coarse mtime tick.
  return a && b && a.ino !== 0n && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

export function defaultRegistryPath() {
  const home = process.env.RAW_HOME || path.join(os.homedir(), ".raw");
  return path.join(home, "tab-owners.json");
}

/** A label is what the page banner shows; keep it short and printable. */
export function sanitizeLabel(raw, fallback = "agent") {
  const text = String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim();
  return (text.slice(0, MAX_LABEL) || fallback).trim();
}

function emptyState() {
  return { version: VERSION, owners: {}, tabs: {}, groups: {} };
}

function normalizeState(raw) {
  if (!raw || typeof raw !== "object") return emptyState();
  const owners = raw.owners && typeof raw.owners === "object" ? raw.owners : {};
  const tabs = raw.tabs && typeof raw.tabs === "object" ? raw.tabs : {};
  const groups = raw.groups && typeof raw.groups === "object" ? raw.groups : {};
  const cleanOwners = {};
  for (const [key, entry] of Object.entries(owners)) {
    if (!entry || typeof entry !== "object") continue;
    const list = Array.isArray(entry.tabs) ? entry.tabs.filter((id) => typeof id === "string") : [];
    cleanOwners[key] = {
      label: sanitizeLabel(entry.label ?? key),
      ...(typeof entry.sessionId === "string" && entry.sessionId ? { sessionId: entry.sessionId } : {}),
      tabs: [...new Set(list)],
      updatedAt: Number(entry.updatedAt) || 0,
    };
  }
  const cleanTabs = {};
  for (const [tabId, owner] of Object.entries(tabs)) {
    if (typeof tabId === "string" && typeof owner === "string" && cleanOwners[owner]) {
      cleanTabs[tabId] = owner;
    }
  }
  const cleanGroups = {};
  for (const [tabId, group] of Object.entries(groups)) {
    if (typeof tabId === "string" && typeof group === "string" && cleanTabs[tabId]) cleanGroups[tabId] = group;
  }
  return { version: VERSION, owners: cleanOwners, tabs: cleanTabs, groups: cleanGroups };
}

/** Legacy callers keep label keys; MCP callers use an immutable session identity. */
function ownerKey(label, sessionId) {
  if (sessionId === undefined) return sanitizeLabel(label);
  if (typeof sessionId !== "string" || !sessionId || sessionId.length > 128 || /[\u0000-\u001f\u007f]/.test(sessionId)) {
    throw new Error("invalid tab owner session id");
  }
  return `@session:${sessionId}`;
}

function readRegistryCached(file = defaultRegistryPath()) {
  const resolved = path.resolve(file);
  const st = statKey(resolved);
  if (!st) {
    registryCache.delete(resolved);
    return emptyState();
  }
  if (st.ino !== 0n) {
    const cached = registryCache.get(resolved);
    if (cached && sameStat(cached.stat, st)) return cached.state;
  }
  try {
    const text = fs.readFileSync(resolved, "utf8").replace(/^\ufeff/, "");
    const state = normalizeState(JSON.parse(text));
    if (st.ino !== 0n) registryCache.set(resolved, { stat: st, state });
    else registryCache.delete(resolved);
    return state;
  } catch {
    registryCache.delete(resolved);
    return emptyState();
  }
}

export function readRegistry(file = defaultRegistryPath()) {
  return cloneState(readRegistryCached(file));
}

function writeRegistry(state, file) {
  const resolved = path.resolve(file);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const tmp = `${resolved}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, resolved);
  const st = statKey(resolved);
  if (st && st.ino !== 0n) registryCache.set(resolved, { stat: st, state: cloneState(state) });
  else registryCache.delete(resolved);
}

function sleepSync(ms) {
  Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

/** Serialize read-modify-write across processes. */
function withLock(file, fn) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lock = `${file}.lock`;
  const deadline = Date.now() + 5000;
  let backoff = 1;
  for (;;) {
    let fd;
    try {
      fd = fs.openSync(lock, "wx");
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > 5000) fs.rmSync(lock, { force: true });
      } catch {
        /* the holder just released it */
      }
      if (Date.now() > deadline) throw new Error("timed out waiting for the tab ownership registry");
      sleepSync(backoff);
      backoff = Math.min(20, backoff * 2);
      continue;
    }
    try {
      return fn();
    } finally {
      try {
        fs.closeSync(fd);
      } catch {
        /* already closed */
      }
      try {
        fs.rmSync(lock, { force: true });
      } catch {
        /* already gone */
      }
    }
  }
}

function detachTab(state, tabId) {
  const owner = state.tabs[tabId];
  delete state.tabs[tabId];
  delete state.groups[tabId];
  if (!owner) return;
  const entry = state.owners[owner];
  if (!entry) return;
  entry.tabs = entry.tabs.filter((id) => id !== tabId);
  entry.updatedAt = Date.now();
  if (entry.tabs.length === 0) delete state.owners[owner];
}

/**
 * Claim one tab for `label`. A tab owned by another agent is refused unless
 * `force` is set (an explicit takeover), which is what a human would expect a
 * "take over this tab" button to do.
 */
export function claimTab(label, tabId, { file = defaultRegistryPath(), force = false, sessionId } = {}) {
  const displayLabel = sanitizeLabel(label);
  const owner = ownerKey(label, sessionId);
  const id = String(tabId);
  if (!id) throw new Error("claimTab needs a tab id");
  return withLock(file, () => {
    const state = cloneState(readRegistryCached(file));
    const current = state.tabs[id];
    if (current && current !== owner) {
      if (!force) throw new Error(`tab ${id} is controlled by "${state.owners[current]?.label ?? current}"`);
      detachTab(state, id);
    }
    state.tabs[id] = owner;
    const entry = state.owners[owner] ?? { label: displayLabel, tabs: [], updatedAt: 0 };
    entry.label = displayLabel;
    if (sessionId !== undefined) entry.sessionId = sessionId;
    if (!entry.tabs.includes(id)) entry.tabs.push(id);
    entry.updatedAt = Date.now();
    state.owners[owner] = entry;
    writeRegistry(state, file);
    return state;
  });
}

/** Give a tab back to the unowned pool; it stays open. */
export function releaseTab(label, tabId, { file = defaultRegistryPath(), sessionId } = {}) {
  const owner = ownerKey(label, sessionId);
  const id = String(tabId);
  return withLock(file, () => {
    const state = cloneState(readRegistryCached(file));
    const current = state.tabs[id];
    if (current && current !== owner) throw new Error(`tab ${id} is controlled by "${state.owners[current]?.label ?? current}"`);
    if (!current && !(id in state.groups)) return state;
    detachTab(state, id);
    writeRegistry(state, file);
    return state;
  });
}

/** Forget a tab regardless of who owns it (used when it was closed). */
export function forgetTab(tabId, { file = defaultRegistryPath() } = {}) {
  const id = String(tabId);
  return withLock(file, () => {
    const state = cloneState(readRegistryCached(file));
    if (!state.tabs[id] && !(id in state.groups)) return state;
    detachTab(state, id);
    writeRegistry(state, file);
    return state;
  });
}

/** Drop every tab of one agent (used when it renames itself or shuts down). */
export function releaseAll(label, { file = defaultRegistryPath(), sessionId } = {}) {
  const owner = ownerKey(label, sessionId);
  return withLock(file, () => {
    const state = cloneState(readRegistryCached(file));
    const tabs = state.owners[owner]?.tabs ?? [];
    if (tabs.length === 0 && !state.owners[owner]) return state;
    for (const id of [...tabs]) detachTab(state, id);
    writeRegistry(state, file);
    return state;
  });
}

/** Move an agent's tabs to a new label, so renaming keeps its pages. */
export function renameOwner(fromLabel, toLabel, { file = defaultRegistryPath(), tabIds, sessionId } = {}) {
  const from = sanitizeLabel(fromLabel);
  const to = sanitizeLabel(toLabel);
  const filter = tabIds === undefined ? null : new Set([...tabIds].map(String));
  return withLock(file, () => {
    const state = cloneState(readRegistryCached(file));
    if (sessionId !== undefined) {
      const entry = state.owners[ownerKey(fromLabel, sessionId)];
      if (!entry || entry.label === to) return state;
      entry.label = to;
      entry.updatedAt = Date.now();
      writeRegistry(state, file);
      return state;
    }
    if (from === to) return state;
    const entry = state.owners[from];
    if (!entry) return state;
    const toMove = filter ? entry.tabs.filter((id) => filter.has(id)) : [...entry.tabs];
    if (toMove.length === 0) return state;
    const remaining = filter ? entry.tabs.filter((id) => !filter.has(id)) : [];
    const target = state.owners[to] ?? { label: to, tabs: [], updatedAt: 0 };
    for (const id of toMove) {
      state.tabs[id] = to;
      if (!target.tabs.includes(id)) target.tabs.push(id);
    }
    target.updatedAt = Date.now();
    state.owners[to] = target;
    if (remaining.length > 0) {
      entry.tabs = remaining;
      entry.updatedAt = Date.now();
    } else {
      delete state.owners[from];
    }
    writeRegistry(state, file);
    return state;
  });
}

/** Forget tabs that no longer exist in the browser. */
export function pruneRegistry(validTabIds, { file = defaultRegistryPath() } = {}) {
  const valid = new Set([...validTabIds].map(String));
  // Lock-free fast path: skip creating/deleting the lock file when nothing is stale.
  const snapshot = readRegistryCached(file);
  let hasStale = false;
  for (const id of Object.keys(snapshot.tabs)) {
    if (!valid.has(id)) {
      hasStale = true;
      break;
    }
  }
  if (!hasStale) return cloneState(snapshot);

  return withLock(file, () => {
    const state = cloneState(readRegistryCached(file));
    let changed = false;
    for (const id of Object.keys(state.tabs)) {
      if (!valid.has(id)) {
        detachTab(state, id);
        changed = true;
      }
    }
    if (changed) writeRegistry(state, file);
    return state;
  });
}

/** Remember the task group a tab belongs to (set by the MCP layer). */
export function setTabGroup(tabId, group, { file = defaultRegistryPath() } = {}) {
  const id = String(tabId);
  const name = String(group ?? "").trim();
  const current = readRegistryCached(file);
  if (!current.tabs[id]) return cloneState(current);
  if (name ? current.groups[id] === name : !(id in current.groups)) return cloneState(current);
  return withLock(file, () => {
    const state = cloneState(readRegistryCached(file));
    if (!state.tabs[id]) return state;
    if (name) {
      if (state.groups[id] === name) return state;
      state.groups[id] = name;
    } else {
      if (!(id in state.groups)) return state;
      delete state.groups[id];
    }
    writeRegistry(state, file);
    return state;
  });
}

export function groupOf(tabId, { file = defaultRegistryPath() } = {}) {
  return readRegistryCached(file).groups[String(tabId)] ?? null;
}

export function ownerOf(tabId, { file = defaultRegistryPath() } = {}) {
  const state = readRegistryCached(file);
  const key = state.tabs[String(tabId)];
  return key ? state.owners[key]?.label ?? key : null;
}

/** Null denotes a legacy label owner; it never identifies a new MCP session. */
export function ownerSessionOf(tabId, { file = defaultRegistryPath() } = {}) {
  const state = readRegistryCached(file);
  const key = state.tabs[String(tabId)];
  return key ? state.owners[key]?.sessionId ?? null : null;
}

export function ownedTabIds(label, { file = defaultRegistryPath(), sessionId } = {}) {
  const state = readRegistryCached(file);
  return [...(state.owners[ownerKey(label, sessionId)]?.tabs ?? [])];
}
