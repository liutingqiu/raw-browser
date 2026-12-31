import "./_setup.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const repo = path.resolve(import.meta.dirname, "..");
const built = path.join(repo, "edge-bridge/host/bin/Release/net9.0", process.platform === "win32" ? "raw-edge-bridge.exe" : "raw-edge-bridge");
const frame = (message) => {
  const value = Buffer.from(JSON.stringify(message));
  const size = Buffer.alloc(4); size.writeInt32LE(value.length);
  return Buffer.concat([size, value]);
};
async function until(fn, ms = 12000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await fn(); if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("condition timed out");
}
async function socket(port, token, route) {
  const ws = new WebSocket('ws://127.0.0.1:' + port + route + '?token=' + token);
  const received = [];
  ws.addEventListener("message", (event) => received.push(JSON.parse(event.data)));
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("WebSocket open timed out")), 5000);
    ws.addEventListener("open", () => { clearTimeout(timeout); resolve(); }, { once: true });
    ws.addEventListener("error", () => { clearTimeout(timeout); reject(new Error("WebSocket open failed")); }, { once: true });
  });
  let next = 0;
  return { ws, received, async call(method, params = {}) {
    const id = ++next; ws.send(JSON.stringify({ id, method, params }));
    const result = await until(() => received.find((entry) => entry.id === id));
    assert.equal(result.error, undefined, JSON.stringify(result));
    return result.result;
  } };
}

test("Native host: per-socket identity, addressed events, disconnect cleanup and epoch rejection", { skip: !fs.existsSync(built), timeout: 30_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "raw-client-host-"));
  const token = "synthetic-client-token";
  const executable = 'raw-chrome-bridge-client-test' + (process.platform === "win32" ? '.exe' : '');
  const sourceName = path.basename(built), stem = sourceName.replace(/\.exe$/i, '');
  for (const name of fs.readdirSync(path.dirname(built))) {
    if (name.startsWith(stem) && fs.statSync(path.join(path.dirname(built), name)).isFile())
      fs.copyFileSync(path.join(path.dirname(built), name), path.join(root, name === sourceName ? executable : name));
  }
  if (process.platform !== "win32") fs.chmodSync(path.join(root, executable), 0o755);
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const portHint = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  fs.writeFileSync(path.join(root, 'chrome-bridge.json'), JSON.stringify({ token, port: portHint }));
  const child = spawn(path.join(root, executable), [], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'], env: {
    ...process.env, HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: path.join(root, 'config'), RAW_HOME: root, RAW_BRIDGE_BROWSER: 'chrome', DOTNET_ROLL_FORWARD: 'Major', RAW_BRIDGE_LOG: '0',
  } });
  const requests = [], nativeMessages = []; let buffered = Buffer.alloc(0); let stderr = '';
  child.stderr.on('data', (value) => { stderr += value; });
  child.stdout.on('data', (value) => {
    buffered = Buffer.concat([buffered, value]);
    while (buffered.length >= 4) {
      const size = buffered.readInt32LE(); if (buffered.length < size + 4) break;
      const message = JSON.parse(buffered.subarray(4, size + 4)); buffered = buffered.subarray(size + 4);
      nativeMessages.push(message);
      if (message.kind !== 'request') continue;
      requests.push(message);
      if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.write(frame({ kind: 'response', requestId: message.requestId, ok: true, result: message.op === 'listTabs' ? [] : {
        clientId: message.payload?.clientId ?? null, id: '42', title: '', url: 'about:blank',
      } }));
    }
  });
  const sockets = [];
  try {
    const port = await until(() => {
      if (child.exitCode !== null) throw new Error(stderr || 'host exited');
      try { return JSON.parse(fs.readFileSync(path.join(root, 'chrome-sessions.json'))).sessions.find((entry) => entry.pid === child.pid)?.port; }
      catch { return null; }
    });
    await until(async () => { try { return (await fetch('http://127.0.0.1:' + port + '/json/version', { headers: { 'X-Raw-Bridge-Token': token } })).ok; } catch { return false; } });
    child.stdin.write(frame({ kind: 'hello', profileId: 'test-profile', protocolVersion: '1', version: 'legacy' }));
    await until(() => nativeMessages.find((message) => message.kind === 'helloAck'));
    const legacyAck = nativeMessages.find((message) => message.kind === 'helloAck');
    assert.equal(legacyAck.ready, false);
    assert.equal(legacyAck.code, 'CAPABILITY_UNSUPPORTED');
    assert.deepEqual(legacyAck.capabilities, ['host-maintenance-retire-v1']);
    const legacy = await socket(port, token, '/devtools/browser/raw-chrome'); sockets.push(legacy.ws);
    legacy.ws.send(JSON.stringify({ id: 900, method: 'Target.setDiscoverTargets', params: { discover: true } }));
    const unsupported = await until(() => legacy.received.find((message) => message.id === 900));
    assert.match(unsupported.error.message, /CAPABILITY_UNSUPPORTED/);
    const listing = await fetch('http://127.0.0.1:' + port + '/json/list', { headers: { 'X-Raw-Bridge-Token': token } });
    assert.equal(listing.status, 200);
    assert.deepEqual(await listing.json(), []);
    legacy.ws.close();
    child.stdin.write(frame({ kind: 'hello', profileId: 'test-profile', protocolVersion: '1', capabilities: ['client-lifecycle-v1'], version: 'test' }));
    const acknowledgement = await until(() => nativeMessages.find((message) => message.kind === 'helloAck' && message.ready));
    assert.deepEqual(acknowledgement.capabilities, ['host-maintenance-retire-v1', 'client-lifecycle-v1']);
    assert.ok(acknowledgement.bridgeEpoch);
    const a = await socket(port, token, '/devtools/browser/raw-chrome'); sockets.push(a.ws);
    const b = await socket(port, token, '/devtools/browser/raw-chrome'); sockets.push(b.ws);
    const p = await socket(port, token, '/devtools/page/101'); sockets.push(p.ws);
    const q = await socket(port, token, '/devtools/page/101'); sockets.push(q.ws);
    p.ws.send(JSON.stringify({id:901,method:'Raw.managedDraft',params:{version:1,step:'bind'}}));
    const weak = await until(() => p.received.find(m => m.id === 901));
    assert.match(weak.error.message,/CAPABILITY_UNSUPPORTED/);
    assert.equal(requests.some(r=>r.payload?.method==='Raw.managedDraft'),false);
    child.stdin.write(frame({kind:'hello',profileId:'test-profile',protocolVersion:'1',version:'test',
      capabilities:['client-lifecycle-v1','managed-draft-v1']}));
    await until(()=>nativeMessages.find(m=>m.kind==='helloAck' && m.capabilities.includes('managed-draft-v1')));
    const aid = (await a.call('Target.setDiscoverTargets', { discover: true })).clientId;
    const bid = (await b.call('Target.setDiscoverTargets', { discover: false })).clientId;
    const pid = (await p.call('Page.enable')).clientId;
    const qid = (await q.call('Page.enable')).clientId;
    assert.equal((await p.call('Raw.managedDraft',{version:1,step:'bind'})).clientId,pid);
    assert.equal(new Set([aid, bid, pid, qid]).size, 4);
    assert.match(aid, /^[a-f0-9]{32}$/);
    child.stdin.write(frame({ kind: 'browserEvent', clientId: aid, method: 'Test.discovery', params: {} }));
    child.stdin.write(frame({ kind: 'event', clientIds: [aid, pid], tabId: 101, sessionId: 'raw-edge-tab-101', method: 'Test.scoped', params: {} }));
    child.stdin.write(frame({ kind: 'browserEvent', method: 'Test.untagged', params: {} }));
    child.stdin.write(frame({ kind: 'event', clientIds: [aid, bid, pid, qid], tabId: 101, sessionId: 'raw-edge-tab-101', method: 'Test.barrier', params: {} }));
    await until(() => [a, b, p, q].every((client) => client.received.some((message) => message.method === 'Test.barrier')));
    assert.ok(a.received.some((message) => message.method === 'Test.discovery'));
    assert.ok(a.received.some((message) => message.method === 'Test.scoped' && message.sessionId === 'raw-edge-tab-101'));
    assert.ok(p.received.some((message) => message.method === 'Test.scoped' && !message.sessionId));
    for (const client of [b, q]) assert.equal(client.received.some((message) => message.method === 'Test.discovery' || message.method === 'Test.scoped'), false);
    for (const client of [a, b, p, q]) assert.equal(client.received.some((message) => message.method === 'Test.untagged'), false);
    a.ws.close();
    await until(() => requests.find((message) => message.op === 'releaseClient' && message.payload.clientId === aid));
    assert.equal((await p.call('Runtime.enable')).clientId, pid);
    const before = requests.length;
    const rejected = await fetch('http://127.0.0.1:' + port + '/json/new?about:blank', { headers: { 'X-Raw-Bridge-Token': token, 'X-Raw-Bridge-Epoch': 'old-host-epoch' } });
    assert.equal(rejected.status, 409);
    assert.equal((await rejected.json()).code, 'BRIDGE_RESTARTED');
    assert.equal(requests.length, before, 'epoch mismatch must dispatch no native request');
  } finally {
    sockets.forEach((ws) => ws.close());
    child.stdin.end(); child.kill();
    await new Promise((resolve) => { if (child.exitCode !== null || child.signalCode !== null) return resolve(); child.once('exit', resolve); });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Native host event backlog explicitly reports a gap and closes only the slow socket", { skip: spawnSync('dotnet', ['--version']).status !== 0, timeout: 45_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'raw-outbox-test-'));
  try {
    const source = fs.readFileSync(path.join(repo, 'edge-bridge/host/Program.cs'), 'utf8');
    const registration = source.slice(source.indexOf('sealed class SocketRegistration('), source.indexOf('\nsealed class NativeChannel'));
    fs.writeFileSync(path.join(root, 'Outbox.csproj'), '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>net9.0</TargetFramework><ImplicitUsings>enable</ImplicitUsings><Nullable>enable</Nullable></PropertyGroup></Project>');
    fs.writeFileSync(path.join(root, 'Program.cs'), String.raw`using System.Net.WebSockets;
using System.Text;
using System.Threading.Channels;
var slow = new FakeSocket();
var connection = new SocketRegistration("1", slow);
var blocked = connection.SendTextAsync("blocked");
await slow.Started.Task.WaitAsync(TimeSpan.FromSeconds(2));
for (var i = 0; i < 2049; i++) connection.EnqueueEvent("event");
if (!connection.HasEventGap) throw new Exception("overflow was not detected");
slow.Release.TrySetResult(true);
await blocked;
await slow.Closed.Task.WaitAsync(TimeSpan.FromSeconds(2));
if (!slow.Sent.Any(message => message.Contains("Raw.eventGap") && message.Contains("resyncRequired"))) throw new Exception("missing gap message");
if (slow.CloseStatus != WebSocketCloseStatus.PolicyViolation) throw new Exception("missing explicit close status");
var healthySocket = new FakeSocket(); healthySocket.Release.TrySetResult(true);
var healthy = new SocketRegistration("2", healthySocket);
healthy.EnqueueEvent("okay");
if (healthy.HasEventGap || !healthy.Outbox.Reader.TryRead(out var text) || text != "okay") throw new Exception("another socket was affected");
Console.WriteLine("outbox gap passed");
` + registration + String.raw`
sealed class FakeSocket : WebSocket
{
  public TaskCompletionSource<bool> Started { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
  public TaskCompletionSource<bool> Release { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
  public TaskCompletionSource<bool> Closed { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
  public List<string> Sent { get; } = new();
  WebSocketState state = WebSocketState.Open;
  WebSocketCloseStatus? closeStatus;
  public override WebSocketCloseStatus? CloseStatus => closeStatus;
  public override string? CloseStatusDescription => null;
  public override WebSocketState State => state;
  public override string? SubProtocol => null;
  public override void Abort() { state = WebSocketState.Aborted; Closed.TrySetResult(true); }
  public override Task CloseAsync(WebSocketCloseStatus status, string? description, CancellationToken token) => CloseOutputAsync(status, description, token);
  public override Task CloseOutputAsync(WebSocketCloseStatus status, string? description, CancellationToken token) { closeStatus = status; state = WebSocketState.CloseSent; Closed.TrySetResult(true); return Task.CompletedTask; }
  public override void Dispose() { }
  public override Task<WebSocketReceiveResult> ReceiveAsync(ArraySegment<byte> buffer, CancellationToken token) => throw new NotImplementedException();
  public override async Task SendAsync(ArraySegment<byte> buffer, WebSocketMessageType type, bool end, CancellationToken token) {
    Started.TrySetResult(true); await Release.Task.WaitAsync(token); Sent.Add(Encoding.UTF8.GetString(buffer));
  }
}
`);
    const child = spawn('dotnet', ['run', '--project', path.join(root, 'Outbox.csproj'), '--configuration', 'Release', '--no-launch-profile'], { env: { ...process.env, DOTNET_ROLL_FORWARD: 'Major' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = ''; child.stdout.on('data', (value) => { output += value; }); child.stderr.on('data', (value) => { output += value; });
    const status = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
    assert.equal(status, 0, output); assert.match(output, /outbox gap passed/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
