import "./_setup.mjs";

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";

import {
  DEFAULT_RELEASE_BASE,
  EXPECTED_EXTENSION_ID,
  extensionIdFromManifestKey,
  hostFilename,
  hostRid,
  nativeMessagingDir,
  planInstall,
  releaseAssetUrls,
  downloadPrebuilt,
  installPreparedHost,
} from "../scripts/install-edge-bridge.mjs";

const repo = path.resolve(import.meta.dirname, "..");

test("host RIDs and file names match the release matrix", () => {
  assert.equal(hostRid("win32", "x64"), "win-x64");
  assert.equal(hostRid("win32", "arm64"), "win-arm64");
  assert.equal(hostRid("darwin", "x64"), "osx-x64");
  assert.equal(hostRid("darwin", "arm64"), "osx-arm64");
  assert.equal(hostRid("linux", "x64"), "linux-x64");
  assert.equal(hostRid("linux", "arm64"), "linux-arm64");
  assert.equal(hostFilename("win32"), "raw-edge-bridge.exe");
  assert.equal(hostFilename("darwin"), "raw-edge-bridge");
  assert.equal(hostFilename("linux"), "raw-edge-bridge");
  assert.throws(() => hostRid("freebsd", "x64"), /unsupported platform/);
  assert.throws(() => hostRid("linux", "ia32"), /unsupported architecture/);
});

test("native messaging directories follow Chrome and Edge on macOS and Linux", () => {
  assert.equal(
    nativeMessagingDir("darwin", "/Users/me", "chrome"),
    "/Users/me/Library/Application Support/Google/Chrome/NativeMessagingHosts",
  );
  assert.equal(
    nativeMessagingDir("darwin", "/Users/me", "edge"),
    "/Users/me/Library/Application Support/Microsoft Edge/NativeMessagingHosts",
  );
  assert.equal(
    nativeMessagingDir("linux", "/home/me", "chrome"),
    "/home/me/.config/google-chrome/NativeMessagingHosts",
  );
  assert.equal(
    nativeMessagingDir("linux", "/home/me", "edge"),
    "/home/me/.config/microsoft-edge/NativeMessagingHosts",
  );
  assert.equal(nativeMessagingDir("win32", "C:\\Users\\me", "chrome"), null);
});

test("the extension id is derived from the checked-in manifest key", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(repo, "edge-bridge", "extension", "manifest.json"), "utf8"));
  assert.equal(extensionIdFromManifestKey(manifest.key), EXPECTED_EXTENSION_ID);
});

test("the installer keeps one stable host path per browser", () => {
  const linux = planInstall({
    platform: "linux",
    arch: "arm64",
    home: "/home/me",
    browser: "both",
    version: "0.7.0",
    repoRoot: "/repo",
  });
  assert.equal(linux.rid, "linux-arm64");
  assert.equal(linux.assetName, "raw-bridge-host-linux-arm64.tar.gz");
  assert.equal(linux.edgeHost, "/home/me/.raw/edge-bridge/current/raw-edge-bridge");
  assert.equal(linux.chromeHost, "/home/me/.raw/edge-bridge/current/raw-chrome-bridge");
  assert.equal(linux.edgeManifest, "/home/me/.raw/edge-bridge/com.raw.edge_bridge.edge.json");
  assert.equal(linux.extensionPath, "/repo/edge-bridge/extension");

  const mac = planInstall({
    platform: "darwin",
    arch: "arm64",
    home: "/Users/me",
    browser: "chrome",
    version: "0.7.0",
    repoRoot: "/repo",
  });
  assert.equal(mac.rid, "osx-arm64");
  assert.equal(mac.assetName, "raw-bridge-host-osx-arm64.tar.gz");
  assert.equal(mac.edgeHost, "/Users/me/.raw/edge-bridge/current/raw-edge-bridge");

  const windows = planInstall({
    platform: "win32",
    arch: "x64",
    home: "C:\\Users\\me",
    browser: "both",
    version: "0.7.0",
    repoRoot: "C:\\repo",
  });
  assert.equal(windows.rid, "win-x64");
  assert.equal(windows.assetName, "raw-bridge-host-win-x64.zip");
  assert.equal(windows.edgeHost, "C:\\Users\\me\\.raw\\edge-bridge\\current\\raw-edge-bridge.exe");
  assert.equal(windows.chromeHost, "C:\\Users\\me\\.raw\\edge-bridge\\current\\raw-chrome-bridge.exe");
});

test("installer URLs stay in one requested release namespace", () => {
  assert.deepEqual(
    releaseAssetUrls(DEFAULT_RELEASE_BASE, "0.9.2", "raw-bridge-host-linux-x64.tar.gz"),
    [
      "https://github.com/liutingqiu/raw-browser/releases/download/v0.9.2/raw-bridge-host-linux-x64.tar.gz",
    ],
  );
  assert.deepEqual(
    releaseAssetUrls(DEFAULT_RELEASE_BASE, "0.9.2", "SHA256SUMS.txt"),
    [
      "https://github.com/liutingqiu/raw-browser/releases/download/v0.9.2/SHA256SUMS.txt",
    ],
  );
  const ps1 = fs.readFileSync(path.join(repo, "scripts", "install-edge-bridge.ps1"), "utf8");
  assert.doesNotMatch(ps1, /\$releaseRepo\/latest\/download/);
  assert.doesNotMatch(ps1, /latest\/download/);
});

function installFixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'raw-install-transaction-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const plan = planInstall({ platform: process.platform === 'darwin' ? 'darwin' : 'linux', home, browser: 'chrome', repoRoot: repo });
  const staged = path.join(home, 'trusted-local-host');
  fs.writeFileSync(staged, 'new-host');
  function write(file, text, mode = 0o600) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { mode });
  }
  const registration = path.join(plan.browserDirs.chrome, 'com.raw.edge_bridge.json');
  const profile = path.join(plan.rawHome, 'browser-profiles', 'current.json');
  const existing = new Map([
    [plan.edgeHost, 'old-edge'], [plan.chromeHost, 'old-chrome'],
    [path.join(plan.previous, 'old-backup'), 'older-backup'],
    [plan.edgeConfig, JSON.stringify({ token: 'preserved-edge-token', port: 9333 })],
    [plan.chromeConfig, JSON.stringify({ token: 'preserved-chrome-token', port: 9334 })],
    [plan.edgeManifest, 'old-edge-manifest'], [plan.chromeManifest, 'old-chrome-manifest'],
    [registration, 'old-browser-registration'], [profile, JSON.stringify({ account: 'profile-a', custom: true })],
  ]);
  for (const [file, text] of existing) write(file, text);
  function assertRestored() {
    for (const [file, text] of existing) assert.equal(fs.readFileSync(file, 'utf8'), text, file);
    assert.deepEqual(fs.readdirSync(plan.previous), ['old-backup']);
    if (process.platform !== 'win32') assert.equal(fs.statSync(plan.chromeConfig).mode & 0o777, 0o600);
    assert.equal(fs.readdirSync(plan.installRoot).some((name) => name.startsWith('.rollback-') || name === '.install.lock'), false);
  }
  return { home, plan, staged, existing, profile, registration, write, assertRestored };
}

for (const stage of ['host', 'config', 'manifests', 'registration', 'profile']) {
  test(`installer restores binaries, configuration, manifests, registration and profile after ${stage} failure`, (t) => {
    const fixture = installFixture(t);
    assert.throws(() => installPreparedHost(fixture.plan, fixture.staged, {
      checkpoint(step) { if (step === stage) throw new Error('injected ' + stage); },
    }), new RegExp('injected ' + stage));
    fixture.assertRestored();
  });
}

test('installer restores after a real malformed config failure and never replaces its token', (t) => {
  const fixture = installFixture(t);
  fixture.write(fixture.plan.chromeConfig, '{invalid config');
  fixture.existing.set(fixture.plan.chromeConfig, '{invalid config');
  assert.throws(() => installPreparedHost(fixture.plan, fixture.staged), SyntaxError);
  fixture.assertRestored();
});

for (const [label, config] of [
  ['null', null], ['array', [{ token: 'fixture-token', port: 9334 }]],
  ['string port', { token: 'fixture-token', port: '9334' }],
  ['boolean port', { token: 'fixture-token', port: true }],
  ['fractional port', { token: 'fixture-token', port: 9334.5 }],
]) {
  test(`installer rejects ${label} config and preserves all existing state`, (t) => {
    const fixture = installFixture(t);
    const text = JSON.stringify(config);
    fixture.write(fixture.plan.chromeConfig, text);
    fixture.existing.set(fixture.plan.chromeConfig, text);
    assert.throws(() => installPreparedHost(fixture.plan, fixture.staged), /invalid bridge config/);
    fixture.assertRestored();
  });
}

test('fresh install rollback removes newly generated state', (t) => {
  const fixture = installFixture(t);
  fs.rmSync(fixture.plan.rawHome, { recursive: true });
  fs.rmSync(fixture.registration);
  assert.throws(() => installPreparedHost(fixture.plan, fixture.staged, {
    checkpoint(step) { if (step === 'profile') throw new Error('fresh failure'); },
  }), /fresh failure/);
  for (const file of [fixture.plan.edgeHost, fixture.plan.chromeHost, fixture.plan.edgeConfig, fixture.plan.chromeConfig, fixture.registration, fixture.profile]) {
    assert.equal(fs.existsSync(file), false, file);
  }
});

test('successful install preserves tokens, config extras and previous host binaries', (t) => {
  const fixture = installFixture(t);
  const result = installPreparedHost(fixture.plan, fixture.staged);
  assert.equal(result.chromeConfig.token, 'preserved-chrome-token');
  assert.equal(fs.readFileSync(fixture.plan.chromeHost, 'utf8'), 'new-host');
  assert.equal(fs.readFileSync(path.join(fixture.plan.previous, 'raw-chrome-bridge'), 'utf8'), 'old-chrome');
  assert.deepEqual(JSON.parse(fs.readFileSync(fixture.profile, 'utf8')), { account: 'profile-a', custom: true, mode: 'chrome-extension' });
  assert.equal(JSON.parse(fs.readFileSync(fixture.registration, 'utf8')).path, fixture.plan.chromeHost);
});

test('install lock prevents concurrent mutation', (t) => {
  const fixture = installFixture(t);
  const lock = path.join(fixture.plan.installRoot, '.install.lock');
  fs.writeFileSync(lock, 'another installer');
  assert.throws(() => installPreparedHost(fixture.plan, fixture.staged), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(lock, 'utf8'), 'another installer');
  fs.rmSync(lock);
  fixture.assertRestored();
});

async function releaseFixture(t) {
  const fixture = installFixture(t);
  const payload = path.join(fixture.home, 'archive-payload');
  fs.mkdirSync(payload);
  const hostBytes = Buffer.alloc(256);
  if (fixture.plan.rid.startsWith('linux-')) {
    hostBytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1]);
    hostBytes.writeUInt16LE(fixture.plan.rid.endsWith('arm64') ? 183 : 62, 18);
  } else {
    hostBytes.writeUInt32LE(0xfeedfacf, 0);
    hostBytes.writeUInt32LE(fixture.plan.rid.endsWith('arm64') ? 0x0100000c : 0x01000007, 4);
  }
  fs.writeFileSync(path.join(payload, 'raw-edge-bridge'), hostBytes);
  const archive = path.join(fixture.home, 'host.tar.gz');
  const pack = spawnSync('tar', ['-czf', archive, '-C', payload, 'raw-edge-bridge'], { encoding: 'utf8' });
  assert.equal(pack.status, 0, pack.stderr);
  const bytes = fs.readFileSync(archive);
  const digest = crypto.createHash('sha256').update(bytes).digest('hex');
  const requests = [];
  const state = { assetStatus: 200, sumsStatus: 200, sums: digest + '  ' + fixture.plan.assetName };
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    if (req.url.endsWith('/SHA256SUMS.txt')) { res.writeHead(state.sumsStatus).end(state.sums); }
    else { res.writeHead(state.assetStatus).end(bytes); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { ...fixture, bytes, hostBytes, digest, state, requests, base: `http://127.0.0.1:${server.address().port}/releases/download` };
}

for (const failure of ['missing sums', 'missing entry', 'duplicate entry', 'mismatch', 'unpublished version']) {
  test(`download fails closed on ${failure} without selecting another release`, async (t) => {
    const fixture = await releaseFixture(t);
    if (failure === 'missing sums') fixture.state.sumsStatus = 404;
    if (failure === 'missing entry') fixture.state.sums = fixture.digest + '  another-asset';
    if (failure === 'duplicate entry') fixture.state.sums += String.fromCharCode(10) + fixture.state.sums;
    if (failure === 'mismatch') fixture.state.sums = '0'.repeat(64) + '  ' + fixture.plan.assetName;
    if (failure === 'unpublished version') fixture.state.assetStatus = 404;
    const destination = path.join(fixture.home, 'downloaded-host');
    await assert.rejects(downloadPrebuilt(fixture.plan, destination, fixture.base));
    assert.equal(fs.existsSync(destination), false);
    assert.equal(fixture.requests.every((url) => url.startsWith('/releases/download/v' + fixture.plan.version + '/')), true);
    fixture.assertRestored();
  });
}

test('verified download extracts the requested release host', async (t) => {
  const fixture = await releaseFixture(t);
  const destination = path.join(fixture.home, 'downloaded-host');
  await downloadPrebuilt(fixture.plan, destination, fixture.base);
  assert.deepEqual(fs.readFileSync(destination), fixture.hostBytes);
  assert.equal(fixture.requests.length, 2);
});

test('CLI local-host installation reports setup needed without claiming browser readiness', async (t) => {
  if (process.platform === 'win32') { t.skip('PowerShell installation uses the Windows registry'); return; }
  const fixture = installFixture(t);
  // Isolate discovery from this computer's real loopback bridge services.
  for (const config of [fixture.plan.edgeConfig, fixture.plan.chromeConfig]) fs.rmSync(config);
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(repo, 'scripts/install-edge-bridge.mjs'), '--host-path', fixture.staged, '--home', fixture.home, '--browser', 'chrome'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
  assert.equal(result.code, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.Ready, false);
  assert.equal(output.InstallationStatus, 'installed-pending');
  assert.equal(result.stdout.includes('preserved-chrome-token'), false);
});

test('manifest registration replaces a symlink without overwriting its external target, and rollback restores it', (t) => {
  if (process.platform === 'win32') { t.skip('POSIX symlink behavior'); return; }
  const fixture = installFixture(t);
  const external = path.join(fixture.home, 'external-manifest.json');
  fs.writeFileSync(external, 'old-browser-registration');
  fs.rmSync(fixture.registration);
  fs.symlinkSync(external, fixture.registration);
  assert.throws(() => installPreparedHost(fixture.plan, fixture.staged, {
    checkpoint(stage) { if (stage === 'registration') throw new Error('after symlink replacement'); },
  }), /after symlink replacement/);
  assert.equal(fs.lstatSync(fixture.registration).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(external, 'utf8'), 'old-browser-registration');
  fixture.assertRestored();
  installPreparedHost(fixture.plan, fixture.staged);
  assert.equal(fs.lstatSync(fixture.registration).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(external, 'utf8'), 'old-browser-registration');
});
