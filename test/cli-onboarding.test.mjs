import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { selectProfile, setupPlan, mcpConfigPlan, inspectMcpClients } from "../src/cli-diagnostics.ts";

const cli = fileURLToPath(new URL("../src/browser-cli.ts", import.meta.url));
const healthy = { hostLive: true, nativeConnected: true, extensionHello: true, profileResolved: true, protocolCompatible: true, ready: true, debuggerReady: null };

function makeWorld(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "raw-onboarding-"));
  const rawHome = path.join(home, ".raw");
  fs.mkdirSync(rawHome);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return { home, rawHome, current: path.join(rawHome, "browser-profiles/current.json"), env: { HOME: home, USERPROFILE: home, RAW_HOME: rawHome, RAW_BROWSER_ACCOUNT: "", RAW_BROWSER_PORT: "", RAW_BRIDGE_CONFIG: "" } };
}

function write(world, relative, value) {
  const file = path.join(world.rawHome, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
}

function snapshot(root) {
  const files = {};
  const walk = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.isSymbolicLink()) files[path.relative(root, file)] = { link: fs.readlinkSync(file) };
      else files[path.relative(root, file)] = fs.readFileSync(file, "utf8");
    }
  };
  walk(root);
  return files;
}

async function bridge(t, world) {
  const state = { profileId: "profile-1", epoch: "epoch-1", ready: true, health: {}, version: {}, requests: [], onHealth: null };
  const server = http.createServer((request, response) => {
    state.requests.push({ path: request.url, method: request.method, token: request.headers["x-raw-bridge-token"], epoch: request.headers["x-raw-bridge-epoch"] });
    const reply = (status, body) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(body)); };
    if (request.headers["x-raw-bridge-token"] !== "secret-session-token") return reply(401, {});
    if (request.headers["x-raw-bridge-epoch"] && request.headers["x-raw-bridge-epoch"] !== state.epoch) return reply(409, { code: "BRIDGE_RESTARTED" });
    if (request.url === "/json/version") return reply(200, { Browser: "RawChromeBridge/0.9.2", "Raw-Extension-Version": "0.9.2", "Raw-Profile-Id": state.profileId,
      "Raw-Ready": state.ready, "Raw-Bridge-Epoch": state.epoch, "Raw-Account": "private-account@example.invalid", ...state.version });
    if (request.url === "/raw/health") {
      state.onHealth?.();
      return reply(state.ready ? 200 : 503, { ...healthy, ready: state.ready, profileId: state.profileId, bridgeEpoch: state.epoch,
        account: "private-account@example.invalid", token: "secret-response-token", ...state.health });
    }
    return reply(404, {});
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const port = server.address().port;
  write(world, "chrome-bridge.json", { port, token: "secret-base-token" });
  const session = { pid: process.pid, port, profileId: "profile-1", bridgeEpoch: "epoch-1", email: "private-account@example.invalid", token: "secret-session-token" };
  write(world, "chrome-sessions.json", { sessions: [session] });
  return { state, port, session };
}

function run(world, args, entry = cli) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--no-warnings", entry, ...args], { env: { ...process.env, ...world.env, RAW_PERMISSIONS_FILE: path.join(world.rawHome, "permissions.json"), RAW_BROWSER_PATH: path.join(world.home, "must-not-launch") }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error("onboarding CLI timed out")); }, 5000);
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

const selectArgs = ["profiles", "select", "--browser", "chrome", "--profile-id", "profile-1"];
const selection = { browser: "chrome", profileId: "profile-1" };

test("Onboarding: profile preview verifies hello, layered health and epoch without writing or exposing secrets", async (t) => {
  const world = makeWorld(t);
  const mock = await bridge(t, world);
  const before = snapshot(world.rawHome);
  const result = await run(world, [...selectArgs, "--dry-run", "--json"]);
  assert.equal(result.code, 0, result.stderr + result.stdout);
  const data = JSON.parse(result.stdout);
  assert.equal(data.applied, false); assert.equal(data.readOnly, true); assert.equal(data.identityVerified, true);
  assert.deepEqual(data.changes, { mode: "chrome-extension", account: "profile-1" });
  assert.deepEqual(mock.state.requests.map(({ path, method, token, epoch }) => ({ path, method, token, epoch })), [
    { path: "/json/version", method: "GET", token: "secret-session-token", epoch: "epoch-1" },
    { path: "/raw/health", method: "GET", token: "secret-session-token", epoch: "epoch-1" },
  ]);
  assert.doesNotMatch(result.stdout + result.stderr, /secret-|private-account/);
  assert.deepEqual(snapshot(world.rawHome), before);
});

test("Onboarding: a different profile awaiting hello does not block selection of a ready identity", async (t) => {
  const world = makeWorld(t); const mock = await bridge(t, world);
  write(world, "chrome-sessions.json", { sessions: [mock.session, { pid: process.pid, port: mock.port === 65535 ? mock.port - 1 : mock.port + 1, profileId: "", bridgeEpoch: "" }] });
  const before = snapshot(world.rawHome);
  const result = await selectProfile(world.rawHome, { ...selection, dryRun: true }, world.env);
  assert.equal(result.ok, true); assert.equal(result.applied, false);
  assert.deepEqual(snapshot(world.rawHome), before);
});

test("Onboarding: explicit select atomically updates only current.json and preserves exact prior bytes in a private backup", async (t) => {
  const world = makeWorld(t); await bridge(t, world);
  const original = '{\n  "mode": "direct", "profile": "/private/direct-profile", "account": "private-account@example.invalid", "custom": {"keep": true}\n}\n';
  write(world, "browser-profiles/current.json", original);
  const before = snapshot(world.rawHome);
  const result = await run(world, [...selectArgs, "--json"]);
  assert.equal(result.code, 0, result.stderr + result.stdout);
  const data = JSON.parse(result.stdout);
  assert.equal(data.applied, true); assert.equal(data.readOnly, false);
  assert.equal(fs.readFileSync(data.backup, "utf8"), original);
  assert.deepEqual(JSON.parse(fs.readFileSync(world.current, "utf8")), { mode: "chrome-extension", profile: "/private/direct-profile", account: "profile-1", custom: { keep: true } });
  const after = snapshot(world.rawHome);
  const changed = Object.keys(after).filter((file) => after[file] !== before[file]);
  assert.deepEqual(changed.sort(), [path.join("browser-profiles", "current.json"), path.relative(world.rawHome, data.backup)].sort());
  assert.ok(!Object.keys(after).some((file) => file.endsWith(".lock") || file.includes(".new-")));
  if (process.platform !== "win32") { assert.equal(fs.statSync(data.backup).mode & 0o777, 0o600); assert.equal(fs.statSync(world.current).mode & 0o777, 0o600); }
  assert.doesNotMatch(result.stdout + result.stderr, /secret-|private-account|direct-profile|custom/);
});

test("Onboarding: missing and duplicate live profile IDs fail before transport and preserve configuration", async (t) => {
  const world = makeWorld(t); const mock = await bridge(t, world);
  write(world, "browser-profiles/current.json", { mode: "direct" });
  for (const [sessions, code] of [
    [[{ ...mock.session, profileId: "other" }], "PROFILE_NOT_FOUND"],
    [[mock.session, mock.session], "PROFILE_AMBIGUOUS"],
  ]) {
    write(world, "chrome-sessions.json", { sessions });
    const before = snapshot(world.rawHome);
    const result = await run(world, [...selectArgs, "--json"]);
    assert.equal(result.code, 1); assert.equal(JSON.parse(result.stdout).error.code, code);
    assert.deepEqual(snapshot(world.rawHome), before);
    assert.doesNotMatch(result.stdout + result.stderr, /secret-|private-account/);
  }
  assert.equal(mock.state.requests.length, 0);
});

test("Onboarding: bad existing JSON, schema and symlink remain untouched and do not trigger probes", async (t) => {
  const world = makeWorld(t); const mock = await bridge(t, world);
  for (const current of ["{private-broken", { mode: "unknown" }, { mode: "direct", profile: 5 }]) {
    write(world, "browser-profiles/current.json", current);
    const before = snapshot(world.rawHome);
    await assert.rejects(selectProfile(world.rawHome, selection, world.env), { code: "RAW_PROFILE_CONFIG_INVALID" });
    assert.deepEqual(snapshot(world.rawHome), before);
  }
  if (process.platform !== "win32") {
    fs.unlinkSync(world.current);
    const target = path.join(world.home, "private-target");
    fs.writeFileSync(target, JSON.stringify({ mode: "direct" }));
    fs.symlinkSync(target, world.current);
    await assert.rejects(selectProfile(world.rawHome, selection, world.env), { code: "RAW_PROFILE_CONFIG_INVALID" });
    assert.equal(fs.readFileSync(target, "utf8"), JSON.stringify({ mode: "direct" }));
    assert.equal(fs.lstatSync(world.current).isSymbolicLink(), true);
  }
  assert.equal(mock.state.requests.length, 0);
});

test("Onboarding: wrong hello, legacy epoch, unhealthy chain and changed health identity prevent apply", async (t) => {
  const world = makeWorld(t); const mock = await bridge(t, world);
  const before = snapshot(world.rawHome);
  for (const [version, health, code] of [
    [{ "Raw-Profile-Id": "other" }, {}, "PROFILE_MISMATCH"],
    [{ "Raw-Bridge-Epoch": undefined }, {}, "BRIDGE_RESTARTED"],
    [{}, { protocolCompatible: false }, "PROFILE_NOT_READY"],
    [{}, { profileId: "other" }, "PROFILE_MISMATCH"],
    [{}, { bridgeEpoch: "epoch-other" }, "BRIDGE_RESTARTED"],
  ]) {
    mock.state.version = version; mock.state.health = health;
    await assert.rejects(selectProfile(world.rawHome, selection, world.env), { code });
    assert.deepEqual(snapshot(world.rawHome), before);
  }
});

test("Onboarding: concurrent config edits are preserved and atomic rename failure retains the recovery backup", async (t) => {
  const world = makeWorld(t); const mock = await bridge(t, world);
  write(world, "browser-profiles/current.json", { mode: "direct" });
  const concurrent = '{"mode":"direct","custom":"new-user-edit"}';
  mock.state.onHealth = () => write(world, "browser-profiles/current.json", concurrent);
  await assert.rejects(selectProfile(world.rawHome, selection, world.env), { code: "RAW_PROFILE_CONFIG_CHANGED" });
  assert.equal(fs.readFileSync(world.current, "utf8"), concurrent);
  mock.state.onHealth = null;
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => { if (to === world.current) throw new Error("injected atomic rename failure"); return rename(from, to); };
  try { await assert.rejects(selectProfile(world.rawHome, selection, world.env), /injected atomic rename failure/); }
  finally { fs.renameSync = rename; }
  assert.equal(fs.readFileSync(world.current, "utf8"), concurrent);
  const entries = fs.readdirSync(path.dirname(world.current));
  const backups = entries.filter((entry) => entry.startsWith("current.json.backup-"));
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(path.dirname(world.current), backups[0]), "utf8"), concurrent);
  assert.equal(entries.some((entry) => entry.endsWith(".lock") || entry.includes(".new-")), false);
});

test("Onboarding: setup reports concrete missing install, registration and selection steps without changing files", async (t) => {
  const world = makeWorld(t);
  const before = snapshot(world.rawHome);
  for (const args of [["setup", "--browser", "chrome", "--dry-run", "--json"], ["setup", "--browser", "chrome", "--json"]]) {
    const result = await run(world, args);
    assert.equal(result.code, 0, result.stderr + result.stdout);
    const data = JSON.parse(result.stdout);
    assert.equal(data.applied, false); assert.equal(data.readOnly, true);
    for (const id of ["native-host", "host-manifest", "browser-registration", "bridge-config", "select-profile"]) assert.ok(data.steps.some((step) => step.id === id && ["missing", "waiting", "not-inspected"].includes(step.status)));
    assert.ok(data.installerCommand.includes("--browser") && data.installerCommand.includes("chrome"));
    assert.equal(data.installerPreviewCommand.at(-1), "--dry-run");
    assert.match(data.nextAction, /installer explicitly/);
    assert.deepEqual(snapshot(world.rawHome), before);
  }
});

test("Onboarding: setup preserves bad policy and config, redacts accounts and keeps help available", async (t) => {
  const world = makeWorld(t); await bridge(t, world);
  write(world, "browser-profiles/current.json", "{private-broken-config");
  write(world, "permissions.json", "{private-broken-policy");
  const before = snapshot(world.rawHome);
  const result = await setupPlan(world.rawHome, { browser: "chrome", dryRun: true }, world.env);
  assert.equal(result.ok, false); assert.equal(result.applied, false);
  assert.ok(result.issues.some((issue) => issue.code === "RAW_CONFIG_INVALID"));
  assert.ok(result.issues.some((issue) => issue.code === "RAW_PERMISSIONS_INVALID_JSON"));
  assert.doesNotMatch(JSON.stringify(result), /secret-|private-account|private-broken/);
  const help = await run(world, ["profiles", "select", "--help"]);
  assert.equal(help.code, 0); assert.match(help.stdout, /raw profiles select/);
  assert.deepEqual(snapshot(world.rawHome), before);
});

test("Onboarding: compiled CLI resolves its shipped bridge and installer modules for preview and setup", async (t) => {
  const world = makeWorld(t); await bridge(t, world);
  const before = snapshot(world.rawHome);
  const compiledCli = fileURLToPath(new URL("../dist/browser-cli.js", import.meta.url));
  for (const args of [[...selectArgs, "--dry-run", "--json"], ["setup", "--browser", "chrome", "--dry-run", "--json"],
    ["setup", "--mode", "direct", "--json"], ["mcp-config", "--browser", "chrome", "--profile-id", "profile-1", "--agent", "compiled", "--json"]]) {
    const result = await run(world, args, compiledCli);
    assert.equal(result.code, 0, result.stderr + result.stdout);
    const data = JSON.parse(result.stdout);
    assert.equal(data.ok, true); assert.equal(data.applied, false); assert.equal(data.readOnly, true);
    assert.doesNotMatch(result.stdout + result.stderr, /secret-|private-account/);
  }
  assert.deepEqual(snapshot(world.rawHome), before);
});

test("Onboarding: setup offers existing-login and independent-test modes without launching or changing configuration", async (t) => {
  const world = makeWorld(t);
  write(world, 'browser-profiles/current.json', { mode: 'chrome-extension', account: 'keep-this-profile' });
  const before = snapshot(world.home);
  const choose = await run(world, ['setup', '--json']);
  assert.equal(choose.code, 0, choose.stderr);
  const choices = JSON.parse(choose.stdout);
  assert.equal(choices.mode, 'choose');
  assert.deepEqual(choices.choices.map((entry) => entry.mode), ['extension', 'direct']);
  for (const args of [['setup', '--mode', 'direct', '--json'], ['setup', '--mode', 'direct', '--dry-run', '--json']]) {
    const result = await run(world, args);
    assert.equal(result.code, 0, result.stderr);
    const data = JSON.parse(result.stdout);
    assert.equal(data.mode, 'direct'); assert.equal(data.applied, false); assert.equal(data.readOnly, true);
    assert.equal(data.installerCommand, null);
    assert.deepEqual(data.configurationProposal.value, { mode: 'direct', profile: path.join(world.rawHome, 'browser-profiles/direct-test') });
    assert.equal(data.configurationProposal.existingPreserved, true);
    assert.ok(data.steps.some((step) => step.id === 'mcp' && step.status === 'unsupported-in-direct-mode'));
  }
  const help = await run(world, ['mcp-config', '--help']);
  assert.equal(help.code, 0); assert.match(help.stdout, /--mode direct/); assert.match(help.stdout, /--client-config/);
  assert.deepEqual(snapshot(world.home), before);
});

test("Onboarding: Windows installation command omits unsupported --home while POSIX keeps an isolated override", async (t) => {
  const world = makeWorld(t);
  for (const platform of ['win32', 'linux', 'darwin']) {
    const plan = await setupPlan(world.rawHome, { browser: 'chrome', platform }, world.env);
    assert.equal(plan.installerCommand.includes('--home'), platform !== 'win32');
    assert.equal(plan.installerPreviewCommand.at(-1), '--dry-run');
  }
});

const mcpSelection = { browser: 'chrome', profileId: 'profile-1', agent: 'research' };

test("Onboarding: per-agent JSON/TOML MCP fragments pin the target, contain no reusable session identity or credentials, and write nothing", async (t) => {
  const world = makeWorld(t); await bridge(t, world);
  const before = snapshot(world.home);
  for (const format of ['json', 'toml']) {
    const result = await run(world, ['mcp-config', '--browser', 'chrome', '--profile-id', 'profile-1', '--agent', 'research', '--format', format, '--json']);
    assert.equal(result.code, 0, result.stderr);
    const data = JSON.parse(result.stdout);
    const definition = data.config.mcpServers['raw-research'];
    assert.equal(data.applied, false); assert.equal(data.readOnly, true); assert.deepEqual(data.inspections, []);
    assert.equal(definition.command, process.execPath);
    assert.equal(definition.args[0], fileURLToPath(new URL('../mcp/raw-browser-mcp.mjs', import.meta.url)));
    assert.equal(definition.env.RAW_BRIDGE_BROWSER, 'chrome'); assert.equal(definition.env.RAW_BROWSER_ACCOUNT, 'profile-1');
    assert.equal(definition.env.RAW_HOME, world.rawHome); assert.equal(definition.env.RAW_BROWSER_PORT, '');
    assert.equal(Object.keys(definition.env).some((key) => /TOKEN|SESSION|OWNER_LABEL/.test(key)), false);
    assert.doesNotMatch(result.stdout + result.stderr, /secret-|private-account/);
    if (format === 'json') assert.deepEqual(JSON.parse(data.configurationText), data.config);
    else assert.match(data.configurationText, /\[mcp_servers.raw-research.env\]/);
  }
  assert.notEqual(mcpConfigPlan(world.rawHome, mcpSelection).serverName,
    mcpConfigPlan(world.rawHome, { ...mcpSelection, agent: 'forms' }).serverName);
  for (const options of [{ ...mcpSelection, profileId: 'private@example.test' }, { ...mcpSelection, agent: '../bad' }, { ...mcpSelection, format: 'yaml' }]) {
    assert.throws(() => mcpConfigPlan(world.rawHome, options));
  }
  assert.deepEqual(snapshot(world.home), before);
});

test("Onboarding: explicit JSON client inspection finds equivalent Raw commands without confusing profiles, disabled entries or non-Raw tools", async (t) => {
  const world = makeWorld(t);
  const definition = mcpConfigPlan(world.rawHome, mcpSelection).config.mcpServers['raw-research'];
  const file = path.join(world.home, 'client.json');
  const servers = {
    'raw-research': definition,
    otherName: { ...definition, command: 'node' },
    'raw-other-profile': { ...definition, env: { ...definition.env, RAW_BROWSER_ACCOUNT: 'profile-2', SECRET_TOKEN: 'private-client-token' } },
    'raw-disabled': { ...definition, disabled: true },
    unrelated: { command: 'echo', args: ['private-argument-value'] },
  };
  fs.writeFileSync(file, JSON.stringify({ mcpServers: servers }));
  const before = snapshot(world.home);
  const result = await run(world, ['mcp-config', '--browser', 'chrome', '--profile-id', 'profile-1', '--agent', 'research', '--client-config', file, '--json']);
  assert.equal(result.code, 0, result.stderr);
  const inspection = JSON.parse(result.stdout).inspections[0];
  assert.equal(inspection.status, 'inspected'); assert.equal(inspection.multipleRawDefinitions, true);
  assert.deepEqual(inspection.equivalentDefinitions, [['raw-research', 'otherName']]);
  assert.equal(inspection.proposedNameExists, true);
  assert.deepEqual(inspection.equivalentToProposed, ['raw-research', 'otherName']);
  assert.equal(inspection.rawDefinitions.length, 4); assert.equal(inspection.rawDefinitions.find((entry) => entry.name === 'raw-disabled').enabled, false);
  assert.doesNotMatch(result.stdout, /private-client-token|private-argument-value|SECRET_TOKEN/);
  assert.deepEqual(snapshot(world.home), before);
});

test("Onboarding: simple TOML round-trips generated fragments; unknown, malformed or duplicate syntax is inconclusive and preserved", async (t) => {
  const world = makeWorld(t);
  const definition = mcpConfigPlan(world.rawHome, { ...mcpSelection, format: 'toml' }).configurationText;
  const toml = path.join(world.home, 'client.toml');
  fs.writeFileSync(toml, definition + '\n' + definition.replaceAll('raw-research', 'raw-copy'));
  let inspection = inspectMcpClients([toml])[0];
  assert.equal(inspection.status, 'inspected'); assert.deepEqual(inspection.equivalentDefinitions, [['raw-research', 'raw-copy']]);
  for (const [name, contents] of [
    ['bad.toml', '[mcp_servers.raw]\ncommand = "node"\nargs = [\n"script.mjs"\n]'],
    ['repeated.toml', definition + '\n' + definition],
    ['repeated.json', '{"mcpServers":{"raw":{"command":"raw-mcp"},"raw":{"command":"echo"}}}'],
    ['unknown.yaml', 'mcpServers:\n  raw: private-secret-content'],
    ['invalid.json', '{private-secret-content'],
    ['unknown.json', '{"servers":{}}'],
  ]) {
    const file = path.join(world.home, name); fs.writeFileSync(file, contents);
    inspection = inspectMcpClients([file])[0];
    assert.equal(inspection.status, 'cannot-determine', name);
    assert.deepEqual(inspection.equivalentDefinitions, [], name);
    assert.doesNotMatch(JSON.stringify(inspection), /private-secret-content/);
    assert.equal(fs.readFileSync(file, 'utf8'), contents);
  }
  const missing = inspectMcpClients([path.join(world.home, 'missing.json')])[0];
  assert.equal(missing.status, 'cannot-determine');
  assert.throws(() => inspectMcpClients(Array(17).fill(toml)), { code: 'RAW_MCP_CONFIG_LIMIT' });
});
