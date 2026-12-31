import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  MAINTENANCE_CAPABILITY, captureInstallBaseline, requestReadiness,
  retireInstallProfile, scanInstallReadiness, waitInstallProfiles, waitInstallRetired,
} from "../scripts/install-readiness.mjs";
import { installWithReadiness, planInstall } from "../scripts/install-edge-bridge.mjs";

const OLD_HASH = "a".repeat(64), NEW_HASH = "b".repeat(64);
const key = ({ browser, port }) => browser + ":" + port;
function ready(browser = "chrome", changes = {}) {
  return { browser, hostLive: true, nativeConnected: true, extensionHello: true,
    profileResolved: true, protocolCompatible: true, ready: true,
    capabilities: ["client-lifecycle-v1", MAINTENANCE_CAPABILITY, "maintenance-reconnect-hold-v1"],
    bridgeEpoch: "old-" + browser, profileId: "profile-" + browser,
    hostVersion: "0.9.2", extensionVersion: "0.9.2", hostArtifactSha256: OLD_HASH,
    processId: browser === "chrome" ? 11111 : 22222, ...changes };
}
function fixture(t, browsers = ["chrome"]) {
  const rawHome = fs.mkdtempSync(path.join(os.tmpdir(), "raw-install-health-"));
  t.after(() => fs.rmSync(rawHome, { recursive: true, force: true }));
  const responses = new Map();
  const ports = { chrome: 19234, edge: 19233 };
  for (const browser of browsers) {
    fs.writeFileSync(path.join(rawHome, browser + "-bridge.json"), JSON.stringify({ token: "fixture-" + browser, port: ports[browser] }), { mode: 0o600 });
    responses.set(browser + ":" + ports[browser], ready(browser));
  }
  const request = async (target, route) => {
    assert.equal(route, "/raw/health");
    const response = responses.get(key(target));
    if (response instanceof Error) throw response;
    if (!response) throw Object.assign(new Error("fixture absent"), { code: "ECONNREFUSED" });
    return response.status ? response : { status: 200, body: structuredClone(response) };
  };
  const set = (browser, value, port = ports[browser]) => responses.set(browser + ":" + port, value);
  return { rawHome, browsers, request, responses, ports, set };
}
const candidate = (browser = "chrome", changes = {}) => ready(browser, {
  bridgeEpoch: "new-" + browser, hostVersion: "0.9.3", extensionVersion: "0.9.3", hostArtifactSha256: NEW_HASH, ...changes,
});
const activation = { hostVersion: "0.9.3", hostArtifactSha256: NEW_HASH, extensionVersion: "0.9.3", timeoutMs: 0, pollMs: 0 };

test("readiness fresh installation has no fabricated ready profile", async (t) => {
  const f = fixture(t, []); let probes = 0;
  const baseline = await captureInstallBaseline({ rawHome: f.rawHome, request: async () => { probes++; throw new Error("unexpected probe"); } });
  assert.deepEqual(baseline.profiles, []); assert.equal(probes, 0);
});

for (const [label, failure, code] of [
  ["credential rejection", { status: 401, body: {} }, "BASELINE_AUTH_FAILED"],
  ["forbidden credential", { status: 403, body: {} }, "BASELINE_AUTH_FAILED"],
  ["timeout", Object.assign(new Error("fixture timeout"), { code: "HEALTH_TIMEOUT" }), "HEALTH_TIMEOUT"],
  ["malformed health", { status: 200, body: { hostLive: true } }, "HEALTH_INVALID"],
]) test("readiness baseline cannot classify " + label + " as fresh", async (t) => {
  const f = fixture(t); f.set("chrome", failure);
  await assert.rejects(captureInstallBaseline(f), { code });
});

test("readiness existing null configuration cannot masquerade as absent state", async (t) => {
  const f = fixture(t); fs.writeFileSync(path.join(f.rawHome, "chrome-bridge.json"), "null");
  await assert.rejects(captureInstallBaseline(f), { code: "BASELINE_STATE_INVALID" });
});

test("readiness an existing null session registry is invalid rather than empty", async (t) => {
  const f = fixture(t); fs.writeFileSync(path.join(f.rawHome, "chrome-sessions.json"), "null");
  await assert.rejects(captureInstallBaseline(f), { code: "BASELINE_STATE_INVALID" });
});

test("readiness legacy ready bridge without maintenance identity remains untouched", async (t) => {
  const f = fixture(t); f.set("chrome", ready("chrome", { capabilities: ["client-lifecycle-v1"] }));
  await assert.rejects(captureInstallBaseline(f), { code: "ACTIVATION_REQUIRES_RECONNECT" });
});

test("readiness a live host without a ready extension cannot be treated as a fresh install", async (t) => {
  const f = fixture(t); f.set("chrome", ready("chrome", { ready: false, nativeConnected: false, extensionHello: false }));
  await assert.rejects(captureInstallBaseline(f), { code: "ACTIVATION_REQUIRES_RECONNECT" });
});

test("readiness exact candidate verifies every affected browser profile", async (t) => {
  const f = fixture(t, ["edge", "chrome"]), baseline = await captureInstallBaseline(f);
  f.set("edge", candidate("edge")); f.set("chrome", candidate());
  const profiles = await waitInstallProfiles(baseline, { ...activation, request: f.request });
  assert.deepEqual(profiles.map((profile) => profile.browser).sort(), ["chrome", "edge"]);
});

for (const [label, changes, reason] of [
  ["wrong profile", { profileId: "another-profile" }, "PROFILE_NOT_READY"],
  ["old epoch", { bridgeEpoch: "old-chrome" }, "EPOCH_UNCHANGED"],
  ["host liveness only", { ready: false, nativeConnected: false, extensionHello: false, profileResolved: false, protocolCompatible: false }, "PROFILE_NOT_READY"],
  ["missing native connection", { nativeConnected: undefined }, "PROFILE_NOT_READY"],
  ["missing extension hello", { extensionHello: undefined }, "PROFILE_NOT_READY"],
  ["missing resolved profile", { profileResolved: undefined }, "PROFILE_NOT_READY"],
  ["incompatible protocol", { protocolCompatible: false }, "PROFILE_NOT_READY"],
  ["missing lifecycle capability", { capabilities: [MAINTENANCE_CAPABILITY] }, "PROFILE_NOT_READY"],
  ["missing maintenance retirement capability", { capabilities: ["client-lifecycle-v1", "maintenance-reconnect-hold-v1"] }, "MAINTENANCE_UNSUPPORTED"],
  ["missing reconnect hold capability", { capabilities: ["client-lifecycle-v1", MAINTENANCE_CAPABILITY] }, "MAINTENANCE_UNSUPPORTED"],
  ["missing candidate process identity", { processId: undefined }, "MAINTENANCE_UNSUPPORTED"],
  ["invalid candidate process identity", { processId: 0 }, "MAINTENANCE_UNSUPPORTED"],
  ["wrong host version", { hostVersion: "0.9.2" }, "HOST_ARTIFACT_MISMATCH"],
  ["same-version wrong artifact", { hostArtifactSha256: OLD_HASH }, "HOST_ARTIFACT_MISMATCH"],
  ["missing artifact identity", { hostArtifactSha256: undefined }, "HOST_ARTIFACT_MISMATCH"],
  ["incompatible extension", { extensionVersion: "0.9.2" }, "EXTENSION_VERSION_MISMATCH"],
]) test("readiness candidate rejects " + label + " before commit", async (t) => {
  const f = fixture(t), baseline = await captureInstallBaseline(f); f.set("chrome", candidate("chrome", changes));
  await assert.rejects(waitInstallProfiles(baseline, { ...activation, request: f.request }), (error) => error.code === "ACTIVATION_FAILED" && error.message.includes(reason));
});

test("readiness one recovered browser cannot substitute for another affected browser", async (t) => {
  const f = fixture(t, ["edge", "chrome"]), baseline = await captureInstallBaseline(f);
  f.set("chrome", candidate()); f.set("edge", ready("edge"));
  await assert.rejects(waitInstallProfiles(baseline, { ...activation, request: f.request }), { code: "ACTIVATION_FAILED" });
});

test("readiness discovers a restarted profile on its new registered port", async (t) => {
  const f = fixture(t), baseline = await captureInstallBaseline(f), port = f.ports.chrome + 5;
  f.responses.clear(); f.set("chrome", candidate(), port);
  fs.writeFileSync(path.join(f.rawHome, "chrome-sessions.json"), JSON.stringify({ sessions: [{ port }] }));
  const [profile] = await waitInstallProfiles(baseline, { ...activation, request: f.request });
  assert.equal(profile.port, port); assert.equal(profile.profileId, "profile-chrome");
});

test("readiness duplicate live profile identities cannot silently choose a candidate", async (t) => {
  const f = fixture(t), baseline = await captureInstallBaseline(f), port = f.ports.chrome + 1;
  f.set("chrome", candidate()); f.set("chrome", candidate("chrome", { bridgeEpoch: "duplicate-chrome" }), port);
  fs.writeFileSync(path.join(f.rawHome, "chrome-sessions.json"), JSON.stringify({ sessions: [{ port }] }));
  await assert.rejects(scanInstallReadiness(f), { code: "PROFILE_AMBIGUOUS" });
  await assert.rejects(waitInstallProfiles(baseline, { ...activation, request: f.request }), (error) => error.code === "ACTIVATION_FAILED" && error.message.includes("PROFILE_AMBIGUOUS"));
});

test("readiness recovery confirms the exact old artifact after the candidate failed", async (t) => {
  const f = fixture(t), baseline = await captureInstallBaseline(f);
  f.set("chrome", ready("chrome", { bridgeEpoch: "restored-chrome" }));
  const [profile] = await waitInstallProfiles(baseline, { phase: "recovery", request: f.request, excludedEpochs: ["new-chrome"], timeoutMs: 0 });
  assert.equal(profile.hostArtifactSha256, OLD_HASH); assert.equal(profile.bridgeEpoch, "restored-chrome");
});

test("readiness recovery permits an untouched baseline epoch only when it was never retired", async (t) => {
  const f = fixture(t), baseline = await captureInstallBaseline(f);
  assert.equal((await waitInstallProfiles(baseline, { phase: "recovery", request: f.request, retired: [], timeoutMs: 0 }))[0].bridgeEpoch, "old-chrome");
  await assert.rejects(waitInstallProfiles(baseline, { phase: "recovery", request: f.request, retired: ["old-chrome"], timeoutMs: 0 }), (error) => error.code === "RECOVERY_REQUIRED" && error.message.includes("EPOCH_UNCHANGED"));
});

for (const [label, health] of [
  ["candidate epoch", ready("chrome", { bridgeEpoch: "new-chrome" })],
  ["candidate artifact", candidate()],
  ["hostLive without handshake", ready("chrome", { bridgeEpoch: "restored-chrome", extensionHello: false })],
  ["wrong restored extension", ready("chrome", { bridgeEpoch: "restored-chrome", extensionVersion: "0.9.3" })],
]) test("readiness recovery requires retained-snapshot handling for " + label, async (t) => {
  const f = fixture(t), baseline = await captureInstallBaseline(f); f.set("chrome", health);
  await assert.rejects(waitInstallProfiles(baseline, { phase: "recovery", request: f.request, excludedEpochs: ["new-chrome"], timeoutMs: 0 }), { code: "RECOVERY_REQUIRED" });
});

test("readiness retire receipt binds the exact profile, epoch and bounded hold", async () => {
  const profile = ready(), calls = [];
  const result = await retireInstallProfile(profile, { holdMs: 5000, request: async (target, route, options) => {
    calls.push({ target, route, options });
    return { status: 202, body: { code: "HOST_RETIRING", bridgeEpoch: target.bridgeEpoch, profileId: target.profileId, holdMs: 5000 } };
  } });
  assert.equal(calls.length, 1); assert.equal(calls[0].route, "/raw/maintenance/retire");
  assert.equal(calls[0].options.method, "POST"); assert.deepEqual(calls[0].options.body, { profileId: profile.profileId, holdMs: 5000 });
  assert.ok(result.activationDeadline >= Date.now() + 4500);
});

for (const [label, fields] of [
  ["wrong profile", { profileId: "another" }], ["wrong epoch", { bridgeEpoch: "another" }],
  ["unbounded hold", { holdMs: 10001 }], ["zero hold", { holdMs: 0 }],
]) test("readiness retire rejects " + label + " receipt", async () => {
  const profile = ready();
  await assert.rejects(retireInstallProfile(profile, { request: async () => ({ status: 202, body: { code: "HOST_RETIRING", bridgeEpoch: profile.bridgeEpoch, profileId: profile.profileId, holdMs: 5000, ...fields } }) }), { code: "RETIRE_NOT_CONFIRMED" });
});

test("readiness retirement requires both the old epoch and its exact process to disappear", async () => {
  const profile = { ...ready(), token: "fixture-token", port: 19234 };
  const gone = async () => { throw Object.assign(new Error("absent"), { code: "ECONNREFUSED" }); };
  await waitInstallRetired([profile], { request: gone, processAlive: () => false, timeoutMs: 0 });
  await assert.rejects(waitInstallRetired([profile], { request: gone, processAlive: () => true, timeoutMs: 0 }), { code: "RETIRE_NOT_CONFIRMED" });
  await assert.rejects(waitInstallRetired([profile], { request: async () => ({ status: 200, body: profile }), processAlive: () => false, timeoutMs: 0 }), { code: "RETIRE_NOT_CONFIRMED" });
});

test("readiness health deadline is total wall time even when a peer keeps sending bytes", { timeout: 2000 }, async (t) => {
  let interval;
  const server = http.createServer((request, response) => {
    response.writeHead(200, { "Content-Type": "application/json" }); response.write(" " );
    interval = setInterval(() => response.write(" "), 5);
    response.on("close", () => clearInterval(interval));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { clearInterval(interval); server.closeAllConnections(); server.close(); });
  const pending = requestReadiness({ port: server.address().port, token: "fixture-secret" }, "/raw/health", { timeoutMs: 25 }).then(() => "unexpected-success", (error) => error.code);
  const result = await Promise.race([pending, delay(120).then(() => "deadline-not-enforced")]);
  server.closeAllConnections();
  await pending;
  assert.equal(result, "HEALTH_TIMEOUT");
});

function transactionFixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "raw-install-ready-transaction-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const plan = planInstall({ platform: process.platform === "darwin" ? "darwin" : "linux", home, browser: "chrome", repoRoot: path.resolve(import.meta.dirname, "..") });
  const staged = path.join(home, "new-trusted-host"), oldHost = "old-host-fixture", newHost = "new-host-fixture";
  fs.writeFileSync(staged, newHost);
  const artifact = crypto.createHash("sha256").update(newHost).digest("hex");
  const oldArtifact = crypto.createHash("sha256").update(oldHost).digest("hex");
  const originals = new Map([
    [plan.edgeHost, oldHost], [plan.chromeHost, oldHost],
    [plan.edgeConfig, JSON.stringify({ token: "fixture-edge", port: 19233 })],
    [plan.chromeConfig, JSON.stringify({ token: "fixture-chrome", port: 19234 })],
    [plan.edgeManifest, "old-edge-manifest"], [plan.chromeManifest, "old-chrome-manifest"],
    [path.join(plan.browserDirs.chrome, "com.raw.edge_bridge.json"), "old-registration"],
    [path.join(plan.rawHome, "browser-profiles", "current.json"), JSON.stringify({ mode: "chrome-extension", account: "profile-chrome" })],
  ]);
  for (const [file, text] of originals) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode: 0o600 }); }
  const old = ready("chrome", { hostArtifactSha256: oldArtifact });
  const current = candidate("chrome", { hostVersion: plan.version, extensionVersion: plan.version, hostArtifactSha256: artifact });
  let state = "baseline", retirable = null, restores = true;
  const events = [];
  const absent = () => { throw Object.assign(new Error("fixture absent"), { code: "ECONNREFUSED" }); };
  const request = async (target, route, options) => {
    if (target.browser === "edge") return absent();
    if (route === "/raw/maintenance/retire") {
      events.push("retire:" + target.bridgeEpoch);
      retirable = target.bridgeEpoch;
      state = target.bridgeEpoch === old.bridgeEpoch ? "baseline-retired" : "candidate-retired";
      return { status: 202, body: { code: "HOST_RETIRING", bridgeEpoch: target.bridgeEpoch, profileId: target.profileId, holdMs: options.body.holdMs } };
    }
    assert.equal(route, "/raw/health");
    if (retirable === target.bridgeEpoch) return absent();
    const bytes = fs.readFileSync(plan.chromeHost, "utf8");
    if (state === "baseline") return { status: 200, body: old };
    if (bytes === newHost && state !== "candidate-retired") { events.push("candidate-health"); return { status: 200, body: current }; }
    if (bytes === oldHost && state === "candidate-retired" && restores) {
      for (const [file, text] of originals) assert.equal(fs.readFileSync(file, "utf8"), text, "health recovery must follow persistent restoration");
      events.push("recovered-health"); return { status: 200, body: { ...old, bridgeEpoch: "restored-chrome" } };
    }
    return absent();
  };
  const checkpoint = (stage) => {
    if (stage === "profile") { retirable = null; state = "candidate"; }
  };
  const readiness = { request, processAlive: () => false, timeoutMs: 0, pollMs: 0 };
  const assertRestored = () => { for (const [file, text] of originals) assert.equal(fs.readFileSync(file, "utf8"), text, file); };
  return { home, plan, staged, originals, events, readiness, checkpoint, assertRestored,
    failRecovery() { restores = false; }, resumeOldHost() { state = "candidate-retired"; retirable = null; } };
}

test("readiness transaction retains its snapshot until exact candidate health has passed", async (t) => {
  const f = transactionFixture(t); let observedReadiness = false;
  const result = await installWithReadiness(f.plan, f.staged, { readiness: f.readiness, verifyTimeoutMs: 0, checkpoint(stage) {
    f.checkpoint(stage);
    if (stage === "readiness") {
      observedReadiness = true;
      assert.equal(fs.readdirSync(f.plan.installRoot).filter((name) => name.startsWith(".rollback-")).length, 1);
      assert.equal(fs.existsSync(path.join(f.plan.installRoot, ".install.lock")), true);
      assert.ok(f.events.includes("candidate-health"));
    }
  } });
  assert.equal(observedReadiness, true); assert.equal(result.Ready, true);
  assert.equal(fs.readdirSync(f.plan.installRoot).some((name) => name.startsWith(".rollback-") || name === ".install.lock"), false);
});

test("readiness transaction reports rollback only after files and old profile health recover", async (t) => {
  const f = transactionFixture(t);
  await assert.rejects(installWithReadiness(f.plan, f.staged, { readiness: f.readiness, verifyTimeoutMs: 0, checkpoint(stage) {
    f.checkpoint(stage); if (stage === "readiness") throw new Error("fixture commit failure");
  } }), { code: "UPGRADE_ROLLED_BACK" });
  f.assertRestored(); assert.ok(f.events.includes("recovered-health"));
  assert.equal(fs.readdirSync(f.plan.installRoot).some((name) => name.startsWith(".rollback-") || name === ".install.lock"), false);
});

test("readiness transaction retains recovery snapshot and lock when old health does not return", async (t) => {
  const f = transactionFixture(t); f.failRecovery();
  await assert.rejects(installWithReadiness(f.plan, f.staged, { readiness: f.readiness, verifyTimeoutMs: 0, checkpoint(stage) {
    f.checkpoint(stage); if (stage === "readiness") throw new Error("fixture commit failure");
  } }), { code: "RECOVERY_REQUIRED" });
  f.assertRestored();
  const snapshots = fs.readdirSync(f.plan.installRoot).filter((name) => name.startsWith(".rollback-"));
  assert.equal(snapshots.length, 1); assert.equal(fs.existsSync(path.join(f.plan.installRoot, ".install.lock")), true);
  const status = JSON.parse(fs.readFileSync(path.join(f.plan.installRoot, snapshots[0], "recovery-status.json"), "utf8"));
  assert.equal(status.code, "RECOVERY_REQUIRED");
});

test("readiness recovery never retires an unrelated profile running the same candidate artifact", async (t) => {
  const f = transactionFixture(t), originalRequest = f.readiness.request;
  let unrelatedProbes = 0, unrelatedRetires = 0;
  const unrelatedPort = 19239;
  f.readiness.request = async (target, route, options) => {
    if (target.port === unrelatedPort || target.profileId === "unrelated-profile") {
      if (route === "/raw/maintenance/retire") { unrelatedRetires++; throw new Error("unrelated profile must remain untouched"); }
      unrelatedProbes++;
      return { status: 200, body: candidate("chrome", { profileId: "unrelated-profile", bridgeEpoch: "unrelated-epoch",
        hostVersion: f.plan.version, extensionVersion: f.plan.version,
        hostArtifactSha256: crypto.createHash("sha256").update(fs.readFileSync(f.staged)).digest("hex") }) };
    }
    return originalRequest(target, route, options);
  };
  await assert.rejects(installWithReadiness(f.plan, f.staged, { readiness: f.readiness, verifyTimeoutMs: 0, checkpoint(stage) {
    f.checkpoint(stage);
    if (stage === "profile") fs.writeFileSync(path.join(f.plan.rawHome, "chrome-sessions.json"), JSON.stringify({ sessions: [{ port: unrelatedPort }] }));
    if (stage === "readiness") throw new Error("fixture commit failure");
  } }), { code: "UPGRADE_ROLLED_BACK" });
  assert.ok(unrelatedProbes > 0); assert.equal(unrelatedRetires, 0); f.assertRestored();
});

for (const resumes of [true, false]) test("readiness a lost retire receipt requires actual old health recovery; resumes=" + resumes, async (t) => {
  const f = transactionFixture(t), originalRequest = f.readiness.request;
  let activationWrites = 0;
  f.readiness.request = async (target, route, options) => {
    const response = await originalRequest(target, route, options);
    if (route === "/raw/maintenance/retire") {
      if (resumes) f.resumeOldHost();
      throw Object.assign(new Error("retire receipt was lost after the host acted"), { code: "HEALTH_TIMEOUT" });
    }
    return response;
  };
  await assert.rejects(installWithReadiness(f.plan, f.staged, { readiness: f.readiness, verifyTimeoutMs: 0, checkpoint() { activationWrites++; } }), { code: resumes ? "UPGRADE_ROLLED_BACK" : "RECOVERY_REQUIRED" });
  f.assertRestored(); assert.equal(activationWrites, 0, "no persistent writes begin before retirement is confirmed");
  const retained = fs.readdirSync(f.plan.installRoot).some((name) => name.startsWith(".rollback-"));
  assert.equal(retained, !resumes); assert.equal(fs.existsSync(path.join(f.plan.installRoot, ".install.lock")), !resumes);
  if (resumes) assert.ok(f.events.includes("recovered-health"));
});

test("readiness committed cleanup failure cannot roll back a healthy candidate using a deleted snapshot", async (t) => {
  const f = transactionFixture(t), remove = fs.rmSync;
  let injected = false;
  fs.rmSync = function (target, options) {
    const norm = (p) => process.platform === "win32" ? path.resolve(String(p)).toLowerCase() : path.resolve(String(p));
    if (!injected && norm(path.dirname(String(target))) === norm(f.plan.installRoot) && path.basename(String(target)).startsWith(".rollback-")) {
      injected = true;
      remove.call(this, target, options);
      throw Object.assign(new Error("fixture post-commit cleanup failure"), { code: "EIO" });
    }
    return remove.call(this, target, options);
  };
  try {
    await assert.rejects(installWithReadiness(f.plan, f.staged, { readiness: f.readiness, verifyTimeoutMs: 0, checkpoint: f.checkpoint }), { code: "COMMITTED_CLEANUP_REQUIRED" });
  } finally { fs.rmSync = remove; }
  assert.equal(injected, true);
  assert.equal(fs.readFileSync(f.plan.chromeHost, "utf8"), fs.readFileSync(f.staged, "utf8"));
  assert.equal(f.events.some((event) => event === "retire:new-chrome"), false, "committed candidate is never retired by cleanup failure");
});
