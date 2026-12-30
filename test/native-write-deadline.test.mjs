import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const repo = path.resolve(import.meta.dirname, '..');
test('native request deadline bounds lock/write/response and retires interrupted frames', { skip: spawnSync('dotnet', ['--version']).status !== 0, timeout: 45_000 }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'raw-native-deadline-'));
  try {
    const source = fs.readFileSync(path.join(repo, 'edge-bridge/host/Program.cs'), 'utf8');
    const classes = source.slice(source.indexOf('sealed class RequestTrace'));
    const usings = source.slice(0, source.indexOf('const string Version'));
    fs.writeFileSync(path.join(root, 'Deadline.csproj'), '<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net9.0</TargetFramework><ImplicitUsings>enable</ImplicitUsings><Nullable>enable</Nullable></PropertyGroup></Project>');
    fs.writeFileSync(path.join(root, 'Program.cs'), usings + String.raw`
ThreadPool.SetMinThreads(8, 8);
static void Check(bool condition, string text) { if (!condition) throw new Exception(text); }
static int TraceCount(NativeChannel native) {
    var value = typeof(NativeChannel).GetField("pendingTraces", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance)!.GetValue(native)!;
    return (int)value.GetType().GetProperty("Count")!.GetValue(value)!;
}
static async Task Expect<T>(Task task) where T : Exception {
    try { await task; } catch (T) { return; }
    throw new Exception("expected " + typeof(T).Name);
}
static NativeChannel NewNative(Stream output) => new(new MemoryStream(), output, "chrome", _ => {}, "test-epoch");
using var trace = RequestTrace.Begin("8d8a27e1-4ec3-42e7-865c-7dfc8d4f3202", true);
// Lock wait is inside the same request budget. An unsent waiter cannot poison
// the current writer; interrupting the actual writer retires the native pipe.
{
    var pipe = new BlockedPipe(0); var native = NewNative(pipe);
    using var cancel = new CancellationTokenSource();
    var running = native.RequestAsync("listTabs", new JsonObject(), 5000, cancel.Token);
    await pipe.Started.Task.WaitAsync(TimeSpan.FromSeconds(2));
    var watch = Stopwatch.StartNew();
    await Expect<TimeoutException>(native.RequestAsync("listTabs", new JsonObject(), 40));
    Check(watch.ElapsedMilliseconds < 1000, "lock waiter exceeded deadline");
    Check(!native.TransportRetired && pipe.Writes == 1, "unsent waiter retired or wrote another frame");
    cancel.Cancel(); await Expect<OperationCanceledException>(running);
    Check(native.TransportRetired && TraceCount(native) == 0, "interrupted writer did not retire/clear trace");
    await Expect<IOException>(native.RequestAsync("listTabs", new JsonObject(), 40));
    pipe.Release(); await Task.Delay(10);
    Check(pipe.Writes == 1, "retired header writer continued into payload");
}
// A partial frame cannot be reused, even if a Stream ignores cancellation or
// blocks synchronously when starting its supposedly asynchronous write.
foreach (var synchronous in new[] { false, true }) {
    var pipe = new BlockedPipe(1, synchronous); var native = NewNative(pipe); var retired = 0;
    native.OnTransportRetired = () => Interlocked.Increment(ref retired);
    var watch = Stopwatch.StartNew();
    await Expect<TimeoutException>(native.RequestAsync("listTabs", new JsonObject(), 50));
    Check(watch.ElapsedMilliseconds < 1000, "partial frame exceeded deadline");
    Check(native.TransportRetired && retired == 1 && TraceCount(native) == 0, "partial frame was reusable or leaked trace");
    await Expect<IOException>(native.RequestAsync("listTabs", new JsonObject(), 40));
    pipe.Release(); await Task.Delay(10);
    Check(pipe.Writes == 2, "new frame followed a broken payload");
}
// A completed request frame followed by a blocked cancel frame has only a short
// cleanup grace period. A partial cancel also retires the native channel.
{
    var pipe = new BlockedPipe(2); var native = NewNative(pipe); var watch = Stopwatch.StartNew();
    await Expect<TimeoutException>(native.RequestAsync("listTabs", new JsonObject(), 40));
    Check(watch.ElapsedMilliseconds < 1000, "cancel frame blocked its caller");
    Check(native.TransportRetired && pipe.Writes == 3 && TraceCount(native) == 0, "cancel retirement/trace cleanup failed");
    pipe.Release(); await Task.Delay(10); Check(pipe.Writes == 3, "partial cancel continued after retirement");
}
// A cancel that cannot even acquire the write lock also retires the channel,
// and retirement wakes another writer whose own deadline is still far away.
{
    var pipe = new BlockedPipe(2); var native = NewNative(pipe);
    using var cancel = new CancellationTokenSource();
    var first = native.RequestAsync("listTabs", new JsonObject(), 5000, cancel.Token);
    while (pipe.Writes < 2) await Task.Delay(1);
    var second = native.RequestAsync("listTabs", new JsonObject(), 5000);
    await pipe.Started.Task.WaitAsync(TimeSpan.FromSeconds(2));
    var watch = Stopwatch.StartNew(); cancel.Cancel();
    await Expect<OperationCanceledException>(first); await Expect<IOException>(second);
    Check(watch.ElapsedMilliseconds < 1000, "undelivered cancel left another writer blocked");
    Check(native.TransportRetired && TraceCount(native) == 0, "undelivered cancel left reusable state");
    pipe.Release(); await Task.Delay(10); Check(pipe.Writes == 3, "writer continued after transport retirement");
}
Console.WriteLine("deadline lock/write/response/cancel, partial-frame retirement and trace cleanup passed");

sealed class BlockedPipe(int completedWrites, bool synchronous = false) : Stream {
    int writes; readonly TaskCompletionSource blocked = new(TaskCreationOptions.RunContinuationsAsynchronously);
    readonly ManualResetEventSlim sync = new();
    public readonly TaskCompletionSource Started = new(TaskCreationOptions.RunContinuationsAsynchronously);
    public int Writes => Volatile.Read(ref writes);
    public void Release() { blocked.TrySetResult(); sync.Set(); }
    public override ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default) {
        if (Interlocked.Increment(ref writes) <= completedWrites) return ValueTask.CompletedTask;
        Started.TrySetResult();
        if (synchronous) { sync.Wait(); return ValueTask.CompletedTask; }
        return new ValueTask(blocked.Task); // Deliberately ignores cancellation.
    }
    public override Task FlushAsync(CancellationToken token) => Task.CompletedTask;
    public override void Flush() { }
    public override bool CanRead => false; public override bool CanSeek => false; public override bool CanWrite => true;
    public override long Length => 0; public override long Position { get => 0; set => throw new NotSupportedException(); }
    public override int Read(byte[] b, int o, int c) => throw new NotSupportedException();
    public override void Write(byte[] b, int o, int c) => throw new NotSupportedException();
    public override long Seek(long o, SeekOrigin origin) => throw new NotSupportedException();
    public override void SetLength(long value) => throw new NotSupportedException();
}
` + classes);
    const result = spawnSync('dotnet', ['run', '--project', path.join(root, 'Deadline.csproj'), '-c', 'Release', '--nologo'], { encoding: 'utf8', timeout: 35_000, maxBuffer: 1024 * 1024,
      env: { ...process.env, DOTNET_ROLL_FORWARD: 'Major' } });
    assert.equal(result.error, undefined, String(result.error));
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /partial-frame retirement and trace cleanup passed/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
