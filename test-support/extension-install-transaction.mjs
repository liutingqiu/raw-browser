import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

/** Real native reconnection, using only the smoke harness's isolated homes. */
export async function exerciseRealInstallTransaction({ root, rawHome, packageRoot, host, stableHost, token, profileOrder }) {
  const { planInstall, installWithReadiness } = await import(pathToFileURL(path.join(packageRoot, "scripts/install-edge-bridge.mjs")).href);
  const { captureInstallBaseline } = await import(pathToFileURL(path.join(packageRoot, "scripts/install-readiness.mjs")).href);
  const plan = planInstall({ platform: "linux", home: root, browser: "chrome", repoRoot: packageRoot });
  Object.assign(plan, {
    rawHome, installRoot: path.join(rawHome, "edge-bridge"),
    current: path.join(rawHome, "edge-bridge/current"), previous: path.join(rawHome, "edge-bridge/previous"),
    edgeHost: path.join(rawHome, "edge-bridge/current/raw-edge-bridge"), chromeHost: stableHost,
    edgeConfig: path.join(rawHome, "edge-bridge.json"), chromeConfig: path.join(rawHome, "chrome-bridge.json"),
    edgeManifest: path.join(rawHome, "edge-bridge/com.raw.edge_bridge.edge.json"),
    chromeManifest: path.join(rawHome, "edge-bridge/com.raw.edge_bridge.chrome.json"),
    browserDirs: { edge: path.join(root, "installer-registration/edge"), chrome: path.join(root, "installer-registration/chrome") },
  });
  // The installer touches both browser configs. Keep its unused Edge probe
  // away from this machine's actual default loopback bridge ports as well.
  const unusedEdge = http.createServer();
  await new Promise((resolve) => unusedEdge.listen(0, "127.0.0.1", resolve));
  const edgePort = unusedEdge.address().port;
  await new Promise((resolve) => unusedEdge.close(resolve));
  fs.writeFileSync(plan.edgeConfig, JSON.stringify({ token: crypto.randomBytes(32).toString("hex"), port: edgePort }), { mode: 0o600, flag: "wx" });
  const original = fs.readFileSync(host);
  const hash = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
  const originalHash = hash(original);
  // ELF permits trailing bytes: this is the exact same runtime/version with
  // a different artifact identity, making version-only activation insufficient.
  const candidate = Buffer.concat([original, Buffer.from("\nRaw isolated transaction candidate\n")]);
  const candidateHash = hash(candidate);
  assert.notEqual(candidateHash, originalHash);
  const staged = path.join(root, "installer-candidate");
  fs.writeFileSync(staged, candidate, { mode: 0o700, flag: "wx" });
  let baseline; const idleDeadline = Date.now() + 5000;
  do {
    baseline = await captureInstallBaseline({ rawHome });
    if (baseline.profiles.every((profile) => profile.inflightOperations === 0)) break;
    assert.ok(Date.now() < idleDeadline, "all test clients must finish native cleanup before installer maintenance");
    await delay(50);
  } while (true);
  assert.equal(baseline.profiles.length, profileOrder.length);
  assert.deepEqual(baseline.profiles.map((profile) => profile.profileId).sort(), [...profileOrder].sort());
  assert.equal(baseline.profiles.every((profile) => profile.hostArtifactSha256 === originalHash), true, "baseline records the exact original executable");
  const configBefore = fs.readFileSync(plan.chromeConfig, "utf8");
  const upgraded = await installWithReadiness(plan, staged, { verifyTimeoutMs: 25000 });
  assert.equal(upgraded.Ready, true); assert.equal(upgraded.InstallationStatus, "ready");
  const committed = await captureInstallBaseline({ rawHome });
  for (const profile of committed.profiles) {
    const old = baseline.profiles.find((item) => item.profileId === profile.profileId);
    assert.ok(old); assert.notEqual(profile.bridgeEpoch, old.bridgeEpoch);
    assert.equal(profile.hostVersion, old.hostVersion, "same-version upgrades still verify artifact identity");
    assert.equal(profile.hostArtifactSha256, candidateHash, "candidate health proves the actual changed executable");
  }
  assert.equal(fs.readFileSync(plan.chromeConfig, "utf8"), configBefore, "upgrade preserves the original token/config bytes");
  assert.equal(JSON.parse(configBefore).token, token);
  const candidateEpochs = []; let reachedReady = false;
  await assert.rejects(installWithReadiness(plan, host, { verifyTimeoutMs: 25000, checkpoint(stage) {
    if (stage !== "readiness") return;
    reachedReady = true;
    const sessions = JSON.parse(fs.readFileSync(path.join(rawHome, "chrome-sessions.json"), "utf8")).sessions;
    candidateEpochs.push(...sessions.filter((item) => profileOrder.includes(item.profileId)).map((item) => item.bridgeEpoch));
    assert.equal(fs.readdirSync(plan.installRoot).filter((name) => name.startsWith(".rollback-")).length, 1, "rollback snapshot remains until readiness commit");
    throw new Error("isolated readiness commit failure");
  } }), { code: "UPGRADE_ROLLED_BACK" });
  assert.equal(reachedReady, true, "the real candidate passed full readiness before the failure was injected");
  const recovered = await captureInstallBaseline({ rawHome });
  for (const profile of recovered.profiles) {
    assert.equal(profile.hostArtifactSha256, candidateHash, "rollback restores the previously committed changed artifact");
    assert.equal(candidateEpochs.includes(profile.bridgeEpoch), false, "rollback confirms a new actual native connection");
    assert.equal(committed.profiles.some((previous) => previous.bridgeEpoch === profile.bridgeEpoch), false, "old retired epoch cannot satisfy recovery");
  }
  assert.equal(fs.readFileSync(plan.chromeConfig, "utf8"), configBefore);
  assert.equal(fs.readdirSync(plan.installRoot).some((name) => name.startsWith(".rollback-") || name === ".install.lock"), false);
  return { readyProfiles: recovered.profiles.length, sameVersionArtifactVerified: true, upgradeCommitted: true, failureRolledBackWithRealReconnect: true };
}
