import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

export const MAINTENANCE_CAPABILITY = "host-maintenance-retire-v1";
const HASH = /^[a-f0-9]{64}$/;
const BROWSERS = ["edge", "chrome"];
const MAX_STATE_BYTES = 1024 * 1024;
const ABSENT = Symbol("absent");

export function installError(code, message) {
  return Object.assign(new Error(code + ": " + message), { code });
}

function readJson(file, optional = false) {
  let fd;
  try {
    try { fd = fs.openSync(file, "r"); } catch (error) { if (optional && error.code === "ENOENT") return ABSENT; throw error; }
    const buffer = Buffer.alloc(MAX_STATE_BYTES + 1);
    const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0);
    if (bytes > MAX_STATE_BYTES) throw new Error("oversized state");
    return JSON.parse(buffer.subarray(0, bytes).toString("utf8").replace(/^﻿/, ""));
  } catch { throw installError("BASELINE_STATE_INVALID", "repair the existing bridge configuration/session state before installing"); }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

/** Direct loopback HTTP deliberately ignores proxy configuration. */
export function requestReadiness(target, route, { method = "GET", body, timeoutMs = 1000 } = {}) {
  return new Promise((resolve, reject) => {
    let deadlineTimer;
    const done = (error, value) => { clearTimeout(deadlineTimer); if (error) reject(error); else resolve(value); };
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const headers = { "X-Raw-Bridge-Token": target.token, ...(payload === undefined ? {} : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }) };
    if (method !== "GET") headers["X-Raw-Bridge-Epoch"] = target.bridgeEpoch;
    const request = http.request({ host: "127.0.0.1", port: target.port, path: route, method, headers, agent: false }, (response) => {
      const chunks = []; let bytes = 0;
      response.on("data", (chunk) => {
        bytes += chunk.length;
        if (bytes > 64 * 1024) request.destroy(installError("HEALTH_INVALID", "bridge health response is too large"));
        else chunks.push(chunk);
      });
      response.on("error", (error) => done(error));
      response.on("end", () => {
        try { done(null, { status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }); }
        catch { done(installError("HEALTH_INVALID", "bridge returned an invalid health response")); }
      });
    });
    request.on("error", (error) => done(error));
    deadlineTimer = setTimeout(() => request.destroy(installError("HEALTH_TIMEOUT", "bridge health did not answer within its deadline")), timeoutMs);
    request.end(payload);
  });
}

function targets(rawHome, browser) {
  const config = readJson(path.join(rawHome, browser + "-bridge.json"), true);
  if (config === ABSENT) return [];
  if (!config || Array.isArray(config) || typeof config !== "object" || typeof config.token !== "string" || !config.token || !Number.isInteger(config.port) || config.port < 1 || config.port > 65535) {
    throw installError("BASELINE_STATE_INVALID", "repair the existing bridge configuration before installing");
  }
  const sessions = readJson(path.join(rawHome, browser + "-sessions.json"), true);
  if (sessions !== ABSENT && (!sessions || !Array.isArray(sessions.sessions) || sessions.sessions.length > 64)) throw installError("BASELINE_STATE_INVALID", "invalid bridge session registry");
  const ports = new Set([config.port]);
  for (const session of sessions === ABSENT ? [] : sessions.sessions) {
    if (!session || !Number.isInteger(session.port) || session.port < 1 || session.port > 65535) throw installError("BASELINE_STATE_INVALID", "invalid bridge session port");
    ports.add(session.port);
  }
  return [...ports].map((port) => ({ browser, port, token: config.token }));
}

async function health(target, request) {
  let response;
  try { response = await request(target, "/raw/health"); }
  catch (error) { if (error.code === "ECONNREFUSED") return null; throw error; }
  if (response.status === 404) {
    // Legacy discovery can establish a live baseline, never an upgrade permit.
    response = await request(target, "/json/version");
    const version = response.body;
    if (response.status !== 200 || !/^Raw(?:Edge|Chrome)Bridge\//.test(version?.Browser || "")) throw installError("HEALTH_INVALID", "an existing endpoint cannot be identified as a Raw bridge");
    return { ...target, hostLive: true, ready: version["Raw-Ready"] === true || Boolean(version["Raw-Extension-Version"] && version["Raw-Profile-Id"]),
      profileId: version["Raw-Profile-Id"] || "", bridgeEpoch: version["Raw-Bridge-Epoch"] || "",
      hostVersion: version.Browser.split("/")[1], extensionVersion: version["Raw-Extension-Version"] || "", capabilities: [] };
  }
  if (response.status === 401 || response.status === 403) throw installError("BASELINE_AUTH_FAILED", "an existing bridge rejected its configured credential; installation has not been activated");
  const value = response.body;
  if (![200, 503].includes(response.status) || !value || value.hostLive !== true || typeof value.ready !== "boolean" || (value.browser && value.browser !== target.browser)) {
    throw installError("HEALTH_INVALID", "an existing endpoint did not provide matching Raw health");
  }
  return { ...value, ...target };
}

export async function scanInstallReadiness({ rawHome, browsers = BROWSERS, request = requestReadiness } = {}) {
  const wanted = browsers.flatMap((browser) => { if (!BROWSERS.includes(browser)) throw new Error("invalid browser"); return targets(rawHome, browser); });
  const observations = (await Promise.all(wanted.map((target) => health(target, request)))).filter(Boolean);
  const identities = new Set();
  for (const profile of observations.filter((item) => item.ready)) {
    if (!profile.profileId || !profile.bridgeEpoch) throw installError("ACTIVATION_REQUIRES_RECONNECT", "a live legacy bridge has no stable identity; explicitly stop the browser and retry");
    const key = profile.browser + ":" + profile.profileId;
    if (identities.has(key)) throw installError("PROFILE_AMBIGUOUS", "more than one live bridge identifies the same browser profile");
    identities.add(key);
  }
  return observations;
}

export async function captureInstallBaseline(options) {
  const observed = await scanInstallReadiness(options);
  if (observed.some((profile) => !profile.ready)) throw installError("ACTIVATION_REQUIRES_RECONNECT", "an existing host has not completed a safe maintenance handshake; explicitly stop that browser before retrying");
  const profiles = observed;
  for (const profile of profiles) {
    if (!profile.capabilities?.includes(MAINTENANCE_CAPABILITY) || !profile.capabilities.includes("maintenance-reconnect-hold-v1") || !HASH.test(profile.hostArtifactSha256 || "") || !Number.isInteger(profile.processId) || profile.processId <= 0) {
      throw installError("ACTIVATION_REQUIRES_RECONNECT", "a ready bridge cannot perform a verified maintenance reconnect; explicitly stop the browser, then retry (the installation will remain pending until the extension reconnects)");
    }
  }
  return { version: 1, rawHome: options.rawHome, browsers: options.browsers || BROWSERS, profiles };
}

/** Do not miss a profile that started while the installer was obtaining holds. */
export async function assertInstallQuiescent(baseline, options = {}) {
  const observed = await scanInstallReadiness({ ...baseline, ...options });
  if (observed.length) throw installError("ACTIVATION_RACED", "a bridge appeared after the maintenance baseline; no files may be changed until all affected profiles can be accounted for");
}

export async function retireInstallProfile(profile, { request = requestReadiness, holdMs = 10000 } = {}) {
  const requestedAt = Date.now();
  const response = await request(profile, "/raw/maintenance/retire", { method: "POST", body: { profileId: profile.profileId, holdMs }, timeoutMs: 2000 });
  const receipt = response.body;
  if (response.status !== 202 || receipt?.code !== "HOST_RETIRING" || receipt.bridgeEpoch !== profile.bridgeEpoch || receipt.profileId !== profile.profileId || !Number.isInteger(receipt.holdMs) || receipt.holdMs < 1000 || receipt.holdMs > 10000) {
    throw installError(receipt?.code === "INSTALL_BUSY" ? "INSTALL_BUSY" : "RETIRE_NOT_CONFIRMED", "the exact bridge did not acknowledge its bounded maintenance reconnect");
  }
  return { ...profile, activationDeadline: requestedAt + receipt.holdMs };
}

export async function waitInstallProfiles(baseline, { phase = "candidate", hostVersion, hostArtifactSha256, extensionVersion, retired = baseline.profiles.map((profile) => profile.bridgeEpoch), excludedEpochs = [], timeoutMs = 18000, pollMs = 50, request = requestReadiness } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastCode = "PROFILE_NOT_READY";
  do {
    try {
      const observations = await scanInstallReadiness({ ...baseline, request });
      const found = [];
      for (const previous of baseline.profiles) {
        const current = observations.find((item) => item.browser === previous.browser && item.profileId === previous.profileId);
        const expectedHost = phase === "recovery" ? previous.hostVersion : hostVersion;
        const expectedHash = phase === "recovery" ? previous.hostArtifactSha256 : hostArtifactSha256;
        const expectedExtension = phase === "recovery" ? previous.extensionVersion : extensionVersion;
        if (!current || !current.ready || current.nativeConnected !== true || current.extensionHello !== true || current.profileResolved !== true || current.protocolCompatible !== true || !current.capabilities?.includes("client-lifecycle-v1")) throw installError("PROFILE_NOT_READY", "the expected profile has not completed its native handshake");
        if (!current.bridgeEpoch || (retired.includes(previous.bridgeEpoch) && current.bridgeEpoch === previous.bridgeEpoch) || excludedEpochs.includes(current.bridgeEpoch)) throw installError("EPOCH_UNCHANGED", "a retired or candidate bridge epoch cannot satisfy activation/recovery");
        if (current.hostVersion !== expectedHost || !HASH.test(expectedHash || "") || current.hostArtifactSha256 !== expectedHash) throw installError("HOST_ARTIFACT_MISMATCH", "the running host is not the exact expected artifact");
        if (!expectedExtension || current.extensionVersion !== expectedExtension) throw installError("EXTENSION_VERSION_MISMATCH", "reload a compatible extension before attempting this upgrade");
        if (phase !== "recovery" && (!current.capabilities.includes(MAINTENANCE_CAPABILITY) || !current.capabilities.includes("maintenance-reconnect-hold-v1") || !Number.isInteger(current.processId) || current.processId <= 0)) throw installError("MAINTENANCE_UNSUPPORTED", "the candidate cannot support verified rollback");
        found.push(current);
      }
      return found;
    } catch (error) { lastCode = error.code || "HEALTH_UNAVAILABLE"; }
    if (Date.now() >= deadline) break;
    await delay(Math.min(pollMs, Math.max(1, deadline - Date.now())));
  } while (Date.now() <= deadline);
  throw installError(phase === "recovery" ? "RECOVERY_REQUIRED" : "ACTIVATION_FAILED", "health confirmation failed (" + lastCode + "); " + (phase === "recovery" ? "inspect the retained recovery snapshot before retrying" : "the candidate cannot be committed"));
}

export async function waitInstallRetired(profiles, { timeoutMs = 2000, pollMs = 25, request = requestReadiness, processAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code !== "ESRCH"; } } } = {}) {
  const deadline = Date.now() + timeoutMs;
  do {
    let allGone = true;
    for (const profile of profiles) {
      const current = await health(profile, request).catch(() => undefined);
      if (current?.bridgeEpoch === profile.bridgeEpoch || processAlive(profile.processId)) allGone = false;
    }
    if (allGone) return;
    if (Date.now() >= deadline) break;
    await delay(pollMs);
  } while (Date.now() <= deadline);
  throw installError("RETIRE_NOT_CONFIRMED", "the retired native host did not exit before the activation window");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const chunks = []; let size = 0;
    for await (const chunk of process.stdin) { size += chunk.length; if (size > MAX_STATE_BYTES) throw new Error("oversized request"); chunks.push(chunk); }
    const { operation, options, profile, profiles, baseline } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    let result;
    if (operation === "baseline") result = await captureInstallBaseline(options);
    else if (operation === "retire") result = await retireInstallProfile(profile, options);
    else if (operation === "retired") result = await waitInstallRetired(profiles, options);
    else if (operation === "quiescent") result = await assertInstallQuiescent(baseline, options);
    else if (operation === "verify") result = await waitInstallProfiles(baseline, options);
    else if (operation === "scan") result = await scanInstallReadiness(options);
    else throw new Error("invalid operation");
    process.stdout.write(JSON.stringify({ ok: true, result: result ?? null }) + "\n");
  } catch (error) { process.stdout.write(JSON.stringify({ ok: false, code: error.code || "READINESS_FAILED", message: error.message }) + "\n"); process.exitCode = 1; }
}
