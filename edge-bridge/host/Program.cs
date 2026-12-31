using System.Buffers;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Channels;

const string Version = "0.9.3";

var processName = Process.GetCurrentProcess().ProcessName;
string? forcedBrowser = Environment.GetEnvironmentVariable("RAW_BRIDGE_BROWSER");
if (string.IsNullOrWhiteSpace(forcedBrowser))
{
    var browserArg = args.FirstOrDefault(a => a.StartsWith("--browser=", StringComparison.OrdinalIgnoreCase));
    if (browserArg is not null) forcedBrowser = browserArg.Split('=', 2)[1];
    else if (args.Any(a => string.Equals(a, "--chrome", StringComparison.OrdinalIgnoreCase))) forcedBrowser = "chrome";
    else if (args.Any(a => string.Equals(a, "--edge", StringComparison.OrdinalIgnoreCase))) forcedBrowser = "edge";
}

var isChrome = string.Equals(forcedBrowser, "chrome", StringComparison.OrdinalIgnoreCase) ||
               processName.Contains("chrome", StringComparison.OrdinalIgnoreCase);
var isEdge = string.Equals(forcedBrowser, "edge", StringComparison.OrdinalIgnoreCase) ||
             processName.Contains("edge", StringComparison.OrdinalIgnoreCase);
// A renamed host still has to pick a side; Edge is the historical default.
if (!isChrome && !isEdge) isEdge = true;

var browserKind = isChrome ? "chrome" : "edge";
var defaultPort = isChrome ? 9334 : 9333;
var configFileName = isChrome ? "chrome-bridge.json" : "edge-bridge.json";

var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
var rawHome = Environment.GetEnvironmentVariable("RAW_HOME");
if (string.IsNullOrWhiteSpace(rawHome)) rawHome = Path.Combine(home, ".raw");
var logPath = Path.Combine(rawHome, $"{browserKind}-bridge.log");

void Log(string message)
{
    if (string.Equals(Environment.GetEnvironmentVariable("RAW_BRIDGE_LOG"), "0", StringComparison.Ordinal)) return;
    try
    {
        Directory.CreateDirectory(rawHome);
        File.AppendAllText(logPath, $"{DateTimeOffset.Now:O} [{browserKind}] {message}{Environment.NewLine}");
    }
    catch
    {
        /* logging must never take the bridge down */
    }
}

var configPath = Environment.GetEnvironmentVariable("RAW_BRIDGE_CONFIG");
if (string.IsNullOrWhiteSpace(configPath)) configPath = Path.Combine(rawHome, configFileName);
if (!File.Exists(configPath))
{
    Log($"missing config {configPath}");
    return 2;
}

JsonObject? config;
try
{
    config = JsonNode.Parse(await File.ReadAllTextAsync(configPath))?.AsObject();
}
catch (Exception error)
{
    Log($"invalid config {configPath}: {error.Message}");
    return 2;
}
var token = config?["token"]?.GetValue<string>();
if (string.IsNullOrWhiteSpace(token))
{
    Log($"config {configPath} has no token");
    return 2;
}
var configuredPort = config?["port"]?.GetValue<int>() ?? defaultPort;
var sessionsPath = Path.Combine(rawHome, $"{browserKind}-sessions.json");
var bridgeEpoch = Guid.NewGuid().ToString("N");
// Each Chrome/Edge profile launches its own host. A new host used to kill every
// sibling, so four signed-in profiles took turns owning the one port. Claim a
// free port instead, and retire only the previous host of the same profile.
var port = Console.IsInputRedirected
    ? SessionTable.Claim(sessionsPath, configuredPort, bridgeEpoch, Log)
    : configuredPort;
if (Console.IsInputRedirected)
{
    AppDomain.CurrentDomain.ProcessExit += (_, _) => SessionTable.Release(sessionsPath, Environment.ProcessId);
}

// A retired instance releases the listening socket asynchronously. Binding too
// early throws, and the browser is then left with a host that died on startup,
// so wait for the port instead of racing the process that just let it go.
if (!await WaitForPortAsync(port, TimeSpan.FromSeconds(10)))
{
    Log($"port {port} is still in use after 10s");
    return 3;
}

var native = new NativeChannel(Console.OpenStandardInput(), Console.OpenStandardOutput(), browserKind, Log, bridgeEpoch);
// Cache the running artifact before an installer can replace its pathname.
// Release hosts are single-file executables; the installer compares this hash
// with the staged executable, even when the package version has not changed.
var hostArtifactSha256 = RunningArtifactSha256();
var builder = WebApplication.CreateSlimBuilder(args);
builder.Logging.ClearProviders();
builder.WebHost.UseUrls($"http://127.0.0.1:{port}");
var app = builder.Build();
native.OnTransportRetired = () => app.Lifetime.StopApplication();
app.UseWebSockets(new WebSocketOptions { KeepAliveInterval = TimeSpan.FromSeconds(20) });
app.Use(async (context, next) =>
{
    if (context.WebSockets.IsWebSocketRequest) { await next(); return; }
    using var trace = RequestTrace.Begin(context.Request.Headers["X-Raw-Trace-Id"].ToString(),
        context.Request.Headers["X-Raw-Trace-Timings"] == "1");
    if (trace is not null) context.Response.OnStarting(() =>
    {
        trace.WriteHeaders(context.Response.Headers);
        return Task.CompletedTask;
    });
    try { await next(); }
    catch (InvalidOperationException error) when (error.Message.StartsWith("HOST_MAINTENANCE:", StringComparison.Ordinal))
    {
        context.Response.StatusCode = 503;
        await context.Response.WriteAsJsonAsync(new { code = "HOST_MAINTENANCE", message = error.Message });
    }
});

// Only loopback names are accepted, which blocks DNS-rebinding style access.
app.Use(async (context, next) =>
{
    var host = context.Request.Host.Host;
    if (!string.Equals(host, "127.0.0.1", StringComparison.Ordinal) &&
        !string.Equals(host, "localhost", StringComparison.OrdinalIgnoreCase))
    {
        context.Response.StatusCode = StatusCodes.Status400BadRequest;
        return;
    }
    var expectedEpoch = context.Request.Headers["X-Raw-Bridge-Epoch"].ToString();
    if (string.IsNullOrEmpty(expectedEpoch)) expectedEpoch = context.Request.Query["bridgeEpoch"].ToString();
    if (!string.IsNullOrEmpty(expectedEpoch) && expectedEpoch != bridgeEpoch)
    {
        context.Response.StatusCode = StatusCodes.Status409Conflict;
        await context.Response.WriteAsJsonAsync(new { code = "BRIDGE_RESTARTED", message = "The selected bridge restarted; resolve its identity again before acting." });
        return;
    }
    await next();
});

bool Authorized(HttpContext context)
{
    var header = context.Request.Headers["X-Raw-Bridge-Token"].ToString();
    var query = context.Request.Query["token"].ToString();
    return (header.Length > 0 && FixedEquals(header, token!)) ||
           (query.Length > 0 && FixedEquals(query, token!));
}

var browserName = isChrome ? $"RawChromeBridge/{Version}" : $"RawEdgeBridge/{Version}";
var browserSlug = isChrome ? "raw-chrome" : "raw-edge";

app.MapGet("/json/version", (HttpContext context) =>
{
    if (!Authorized(context)) return Results.Unauthorized();
    var state = native.Describe();
    return Results.Json(new JsonObject {
        ["Browser"] = browserName,
        ["Protocol-Version"] = "1.3",
        ["Raw-Extension-Version"] = state.ExtensionVersion,
        ["Raw-Extension-Protocol"] = state.ExtensionProtocol ?? "",
        ["Raw-Bridge-Epoch"] = bridgeEpoch,
        ["Raw-Ready"] = state.Ready,
        ["Raw-Maintenance"] = state.Maintenance,
        ["Raw-Capabilities"] = state.Capabilities,
        ["Raw-Profile-Id"] = state.ProfileId ?? "",
        ["Raw-Account"] = state.AccountEmail ?? "",
        ["User-Agent"] = state.ExtensionUserAgent ?? "",
        ["V8-Version"] = "",
        ["WebKit-Version"] = "",
        ["webSocketDebuggerUrl"] = $"ws://127.0.0.1:{port}/devtools/browser/{browserSlug}?token={Uri.EscapeDataString(token!)}",
    });
});

// Liveness stays compatible with CDP discovery. Readiness is an independent,
// authenticated contract and never returns credentials or the account email.
app.MapGet("/raw/health", (HttpContext context) =>
{
    if (!Authorized(context)) return Results.Unauthorized();
    var state = native.Describe();
    var health = new JsonObject {
        ["hostLive"] = true,
        ["nativeConnected"] = state.NativeConnected,
        ["extensionHello"] = state.HelloReceived,
        ["profileResolved"] = !string.IsNullOrWhiteSpace(state.ProfileId),
        ["protocolCompatible"] = state.ProtocolCompatible,
        ["ready"] = state.Ready,
        ["maintenance"] = state.Maintenance,
        ["inflightOperations"] = state.InflightOperations,
        ["capabilities"] = state.Capabilities,
        ["debuggerReady"] = null, // Per-tab, and only known after an actual probe.
        ["bridgeEpoch"] = bridgeEpoch,
        ["profileId"] = state.ProfileId ?? "",
        ["hostVersion"] = Version,
        ["hostArtifactSha256"] = hostArtifactSha256,
        ["browser"] = browserKind,
        ["processId"] = Environment.ProcessId,
        ["extensionVersion"] = state.ExtensionVersion ?? "",
        ["code"] = state.Maintenance ? "HOST_MAINTENANCE" : state.Ready ? "READY" : !state.HelloReceived ? "EXTENSION_NOT_CONNECTED"
            : !state.ProtocolCompatible ? "PROTOCOL_UNSUPPORTED" : !state.ClientLifecycleCompatible ? "CAPABILITY_UNSUPPORTED" : "PROFILE_UNRESOLVED",
    };
    return Results.Json(health, statusCode: state.Ready ? 200 : 503);
});

// Installation can retire exactly this authenticated native-port lifetime.
// Browser processes, tabs and sibling profile hosts are never terminated.
app.MapPost("/raw/maintenance/retire", async (HttpContext context) =>
{
    var suppliedToken = context.Request.Headers["X-Raw-Bridge-Token"].ToString();
    if (suppliedToken.Length == 0 || !FixedEquals(suppliedToken, token!)) return Results.Unauthorized();
    var suppliedEpoch = context.Request.Headers["X-Raw-Bridge-Epoch"].ToString();
    if (suppliedEpoch.Length == 0) return Results.Json(new { code = "EXPECTED_EPOCH_REQUIRED" }, statusCode: 400);
    if (suppliedEpoch != bridgeEpoch) return Results.Json(new { code = "BRIDGE_RESTARTED" }, statusCode: 409);
    JsonObject? body;
    try { body = await context.Request.ReadFromJsonAsync<JsonObject>(cancellationToken: context.RequestAborted); }
    catch (Exception error) when (error is JsonException or BadHttpRequestException or NotSupportedException)
    { return Results.Json(new { code = "INVALID_MAINTENANCE_REQUEST" }, statusCode: 400); }
    if (body?["profileId"] is not JsonValue profile || !profile.TryGetValue<string>(out var expectedProfile) || string.IsNullOrWhiteSpace(expectedProfile))
        return Results.Json(new { code = "PROFILE_REQUIRED" }, statusCode: 400);
    var holdMs = 10_000;
    if (body["holdMs"] is not null && (body["holdMs"] is not JsonValue value || !value.TryGetValue<int>(out holdMs) || holdMs is < 1 or > 10_000))
        return Results.Json(new { code = "INVALID_HOLD_DURATION" }, statusCode: 400);
    var decision = await native.PrepareMaintenanceAsync(expectedProfile, holdMs, context.RequestAborted);
    if (!decision.Accepted) return Results.Json(new { code = decision.Code }, statusCode: decision.StatusCode);
    // OnCompleted runs after the acknowledgement has been flushed. If its
    // client goes away, still retire rather than leaving a fenced host alive.
    var aborted = context.RequestAborted.Register(native.CompleteMaintenanceRetirement);
    context.Response.OnCompleted(() =>
    {
        aborted.Dispose();
        native.CompleteMaintenanceRetirement();
        return Task.CompletedTask;
    });
    return Results.Json(new { code = "HOST_RETIRING", bridgeEpoch, profileId = expectedProfile, holdMs }, statusCode: 202);
});

app.MapGet("/json/protocol", (HttpContext context) =>
{
    if (!Authorized(context)) return Results.Unauthorized();
    return Results.Json(new JsonObject {
        ["version"] = new JsonObject { ["major"] = "1", ["minor"] = "3" },
        ["domains"] = new JsonArray(),
    });
});

app.MapGet("/json/list", async (HttpContext context) =>
{
    if (!Authorized(context)) return Results.Unauthorized();
    var result = await native.RequestAsync("listTabs", new JsonObject(), cancellationToken: context.RequestAborted);
    var targets = new JsonArray();
    foreach (var tab in result?.AsArray() ?? [])
    {
        if (tab is null) continue;
        var id = tab["id"]?.GetValue<string>() ?? "";
        targets.Add(new JsonObject {
            ["id"] = id,
            ["type"] = "page",
            ["title"] = tab["title"]?.DeepClone(),
            ["url"] = tab["url"]?.DeepClone(),
            ["active"] = tab["active"]?.DeepClone(),
            ["discarded"] = tab["discarded"]?.DeepClone(),
            ["frozen"] = tab["frozen"]?.DeepClone(),
            ["pinned"] = tab["pinned"]?.DeepClone(),
            ["autoDiscardable"] = tab["autoDiscardable"]?.DeepClone(),
            ["lastAccessed"] = tab["lastAccessed"]?.DeepClone(),
            ["restricted"] = tab["restricted"]?.DeepClone(),
            ["missingFields"] = tab["missingFields"]?.DeepClone(),
            ["status"] = tab["status"]?.DeepClone(),
            ["windowId"] = tab["windowId"]?.DeepClone(),
            ["groupId"] = tab["groupId"]?.DeepClone(),
            ["faviconUrl"] = tab["favIconUrl"]?.DeepClone(),
            ["devtoolsFrontendUrl"] = "",
            ["webSocketDebuggerUrl"] = $"ws://127.0.0.1:{port}/devtools/page/{id}?token={Uri.EscapeDataString(token!)}",
        });
    }
    return Results.Json(targets);
});

app.MapMethods("/json/new", ["GET", "PUT"], async (HttpContext context) =>
{
    if (!Authorized(context)) return Results.Unauthorized();
    var url = ParseNewTabUrl(context.Request.QueryString.Value);
    var active = !string.Equals(context.Request.Headers["X-Raw-Tab-Active"], "0", StringComparison.Ordinal);
    var tab = await native.RequestAsync("createTab", new JsonObject { ["url"] = url, ["active"] = active }, cancellationToken: context.RequestAborted);
    var id = tab?["id"]?.GetValue<string>() ?? throw new InvalidOperationException("extension returned no tab id");
    return Results.Json(new {
        id,
        type = "page",
        title = tab?["title"]?.GetValue<string>() ?? "",
        url = tab?["url"]?.GetValue<string>() ?? url,
        webSocketDebuggerUrl = $"ws://127.0.0.1:{port}/devtools/page/{id}?token={Uri.EscapeDataString(token!)}",
    });
});

app.MapMethods("/json/close/{tabId}", ["GET", "PUT"], async (HttpContext context, string tabId) =>
{
    if (!Authorized(context)) return Results.Unauthorized();
    await native.RequestAsync("closeTab", new JsonObject { ["tabId"] = tabId }, cancellationToken: context.RequestAborted);
    return Results.Text("Target is closing");
});

app.MapMethods("/json/activate/{tabId}", ["GET", "PUT"], async (HttpContext context, string tabId) =>
{
    if (!Authorized(context)) return Results.Unauthorized();
    await native.RequestAsync("activateTab", new JsonObject { ["tabId"] = tabId }, cancellationToken: context.RequestAborted);
    return Results.Text("Target activated");
});

app.MapMethods("/json/restore", ["POST", "PUT"], async (HttpContext context) =>
{
    if (!Authorized(context)) return Results.Unauthorized();
    var result = await native.RequestAsync("restoreClosedTab", new JsonObject(), cancellationToken: context.RequestAborted);
    return Results.Json(result);
});

app.Map("/devtools/page/{tabId}", async (HttpContext context, string tabId) =>
{
    if (!Authorized(context)) { context.Response.StatusCode = 401; return; }
    if (!context.WebSockets.IsWebSocketRequest) { context.Response.StatusCode = 400; return; }
    using var socket = await context.WebSockets.AcceptWebSocketAsync();
    var connection = native.AddPageSocket(tabId, socket);
    try { await PumpPageSocket(socket, connection, tabId, native); }
    finally { await native.RemovePageSocketAsync(connection); }
});

async Task HandleBrowserWebSocket(HttpContext context)
{
    if (!Authorized(context)) { context.Response.StatusCode = 401; return; }
    if (!context.WebSockets.IsWebSocketRequest) { context.Response.StatusCode = 400; return; }
    using var socket = await context.WebSockets.AcceptWebSocketAsync();
    var connection = native.AddBrowserSocket(socket);
    try { await PumpBrowserSocket(socket, connection, native); }
    finally { await native.RemoveBrowserSocketAsync(connection); }
}

app.Map("/devtools/browser/raw-edge", HandleBrowserWebSocket);
app.Map("/devtools/browser/raw-chrome", HandleBrowserWebSocket);

if (Console.IsInputRedirected)
{
    native.OnHello = message => SessionTable.NoteHello(sessionsPath, Environment.ProcessId, message, Log);
}
var readTask = Task.Run(async () =>
{
    try { await native.ReadLoopAsync(); }
    finally { app.Lifetime.StopApplication(); }
});
await app.RunAsync();
if (native.TransportRetired)
{
    // An OS stream may ignore cancellation. A retired transport cannot keep
    // this host alive or be reused; the browser will establish a fresh host.
    try { await readTask.WaitAsync(TimeSpan.FromSeconds(1)); } catch { }
    return 3;
}
await readTask;
return 0;

static bool FixedEquals(string left, string right)
{
    var a = Encoding.UTF8.GetBytes(left);
    var b = Encoding.UTF8.GetBytes(right);
    return a.Length == b.Length && CryptographicOperations.FixedTimeEquals(a, b);
}

static string RunningArtifactSha256()
{
    try
    {
        // Linux permits replacement of a running pathname; /proc/self/exe
        // still names this process's original inode after such a replacement.
        using var stream = File.OpenRead(OperatingSystem.IsLinux() ? "/proc/self/exe" : Environment.ProcessPath!);
        return Convert.ToHexString(SHA256.HashData(stream)).ToLowerInvariant();
    }
    catch { return ""; } // Missing evidence cannot satisfy installer activation.
}

static string ParseNewTabUrl(string? queryString)
{
    var raw = queryString?.TrimStart('?') ?? "";
    if (string.IsNullOrWhiteSpace(raw)) return "about:blank";
    // Strip any bridge auth `token=...` query parameter so the secret never
    // leaks into chrome.tabs.create or browser history.
    var segments = raw.Split('&', StringSplitOptions.RemoveEmptyEntries);
    var kept = new List<string>(segments.Length);
    foreach (var segment in segments)
    {
        var eq = segment.IndexOf('=');
        var key = eq >= 0 ? Uri.UnescapeDataString(segment[..eq]) : Uri.UnescapeDataString(segment);
        if (string.Equals(key, "token", StringComparison.OrdinalIgnoreCase) ||
            string.Equals(key, "bridgeEpoch", StringComparison.OrdinalIgnoreCase)) continue;
        kept.Add(segment);
    }
    if (kept.Count == 0) return "about:blank";
    var joined = string.Join("&", kept);
    if (kept.Count == 1 && kept[0].StartsWith("url=", StringComparison.OrdinalIgnoreCase))
    {
        joined = kept[0][4..];
    }
    var url = Uri.UnescapeDataString(joined).Trim();
    return string.IsNullOrEmpty(url) ? "about:blank" : url;
}

static async Task PumpPageSocket(WebSocket socket, Guid connection, string tabId, NativeChannel native)
{
    const int MaxInFlight = 64;
    using var gate = new SemaphoreSlim(MaxInFlight, MaxInFlight);
    using var socketCts = new CancellationTokenSource();
    var activeTasks = new ConcurrentDictionary<Task, byte>();
    var requestTokens = new ConcurrentDictionary<string, CancellationTokenSource>();
    var receiveBuffer = new byte[64 * 1024];

    try
    {
        while (socket.State == WebSocketState.Open)
        {
            JsonObject? message;
            try
            {
                message = await ReceiveJson(socket, receiveBuffer);
            }
            catch (Exception parseError) when (parseError is JsonException or InvalidOperationException or FormatException)
            {
                continue;
            }
            if (message is null) break;
            if (CancelRequest(message, requestTokens)) continue;

            JsonNode? id = null;
            string? method;
            int timeoutMs;
            JsonNode parameters;
            try
            {
                id = message["id"]?.DeepClone();
                method = message["method"]?.GetValue<string>();
                if (id is null || string.IsNullOrEmpty(method)) continue;
                timeoutMs = message["timeoutMs"]?.GetValue<int>() ?? 60_000;
                if (timeoutMs <= 0) timeoutMs = 60_000;
                parameters = message["params"]?.DeepClone() ?? new JsonObject();
            }
            catch (Exception fieldError) when (fieldError is JsonException or InvalidOperationException or FormatException)
            {
                if (id is not null) await native.SendPageAsync(connection, ErrorReply(id, fieldError.Message));
                continue;
            }

            // Keep cancellation receivable even when command slots are busy.
            if (!await gate.WaitAsync(0, socketCts.Token))
            {
                await native.SendPageAsync(connection, ErrorReply(id, "bridge command capacity exceeded"));
                continue;
            }
            var requestKey = id.ToJsonString();
            var requestCts = CancellationTokenSource.CreateLinkedTokenSource(socketCts.Token);
            if (!requestTokens.TryAdd(requestKey, requestCts))
            {
                requestCts.Dispose(); gate.Release();
                await native.SendPageAsync(connection, ErrorReply(id, "request id is already active"));
                continue;
            }
            var ct = requestCts.Token;
            var worker = Task.Run(async () =>
            {
                using var trace = RequestTrace.Begin(message);
                try
                {
                    var result = method.StartsWith("Target.", StringComparison.Ordinal) ||
                        method.StartsWith("Browser.", StringComparison.Ordinal) ||
                        method is "Raw.pause" or "Raw.controlState" or "Raw.resume"
                        ? await native.BrowserRequestAsync(method, parameters, tabId: tabId, timeoutMs: timeoutMs, cancellationToken: ct, clientId: connection.ToString("N"))
                        : await native.RequestAsync("cdp", new JsonObject {
                            ["tabId"] = tabId,
                            ["clientId"] = connection.ToString("N"),
                            ["method"] = method,
                            ["params"] = parameters,
                            ["timeoutMs"] = timeoutMs,
                        }, timeoutMs, ct);
                    await native.SendPageAsync(connection, TracedReply(new JsonObject { ["id"] = id.DeepClone(), ["result"] = result?.DeepClone() ?? new JsonObject() }, trace));
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested)
                {
                    // WebSocket disconnected; abort in-flight wait cleanly.
                }
                catch (Exception error)
                {
                    await native.SendPageAsync(connection, TracedReply(ErrorReply(id, error.Message), trace));
                }
                finally
                {
                    requestTokens.TryRemove(requestKey, out _);
                    requestCts.Dispose();
                    gate.Release();
                }
            });
            activeTasks.TryAdd(worker, 0);
            _ = worker.ContinueWith(
                static (t, state) => ((ConcurrentDictionary<Task, byte>)state!).TryRemove(t, out _),
                activeTasks,
                TaskContinuationOptions.ExecuteSynchronously);
        }
    }
    finally
    {
        socketCts.Cancel();
        if (!activeTasks.IsEmpty)
        {
            await Task.WhenAll(activeTasks.Keys);
        }
    }
}

static async Task PumpBrowserSocket(WebSocket socket, Guid connection, NativeChannel native)
{
    const int MaxInFlight = 64;
    using var gate = new SemaphoreSlim(MaxInFlight, MaxInFlight);
    using var socketCts = new CancellationTokenSource();
    var activeTasks = new ConcurrentDictionary<Task, byte>();
    var requestTokens = new ConcurrentDictionary<string, CancellationTokenSource>();
    var receiveBuffer = new byte[64 * 1024];

    try
    {
        while (socket.State == WebSocketState.Open)
        {
            JsonObject? message;
            try
            {
                message = await ReceiveJson(socket, receiveBuffer);
            }
            catch (Exception parseError) when (parseError is JsonException or InvalidOperationException or FormatException)
            {
                continue;
            }
            if (message is null) break;
            if (CancelRequest(message, requestTokens)) continue;

            JsonNode? id = null;
            string? method;
            string? sessionId;
            int timeoutMs;
            JsonNode parameters;
            try
            {
                id = message["id"]?.DeepClone();
                method = message["method"]?.GetValue<string>();
                if (id is null || string.IsNullOrEmpty(method)) continue;
                timeoutMs = message["timeoutMs"]?.GetValue<int>() ?? 60_000;
                if (timeoutMs <= 0) timeoutMs = 60_000;
                sessionId = message["sessionId"]?.GetValue<string>();
                parameters = message["params"]?.DeepClone() ?? new JsonObject();
            }
            catch (Exception fieldError) when (fieldError is JsonException or InvalidOperationException or FormatException)
            {
                if (id is not null) await native.SendBrowserAsync(connection, ErrorReply(id, fieldError.Message));
                continue;
            }

            // Keep cancellation receivable even when command slots are busy.
            if (!await gate.WaitAsync(0, socketCts.Token))
            {
                await native.SendBrowserAsync(connection, ErrorReply(id, "bridge command capacity exceeded"));
                continue;
            }
            var requestKey = id.ToJsonString();
            var requestCts = CancellationTokenSource.CreateLinkedTokenSource(socketCts.Token);
            if (!requestTokens.TryAdd(requestKey, requestCts))
            {
                requestCts.Dispose(); gate.Release();
                await native.SendBrowserAsync(connection, ErrorReply(id, "request id is already active"));
                continue;
            }
            var ct = requestCts.Token;
            var worker = Task.Run(async () =>
            {
                using var trace = RequestTrace.Begin(message);
                try
                {
                    var payload = new JsonObject {
                        ["clientId"] = connection.ToString("N"),
                        ["method"] = method,
                        ["params"] = parameters,
                        ["timeoutMs"] = timeoutMs,
                    };
                    if (!string.IsNullOrEmpty(sessionId)) payload["sessionId"] = sessionId;
                    var result = string.IsNullOrEmpty(sessionId)
                        ? await native.BrowserRequestAsync(method, parameters, timeoutMs: timeoutMs, cancellationToken: ct, clientId: connection.ToString("N"))
                        : await native.RequestAsync("cdp", payload, timeoutMs, ct);
                    await native.SendBrowserAsync(connection, TracedReply(new JsonObject { ["id"] = id.DeepClone(), ["result"] = result?.DeepClone() ?? new JsonObject() }, trace));
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested)
                {
                    // WebSocket disconnected; abort in-flight wait cleanly.
                }
                catch (Exception error)
                {
                    await native.SendBrowserAsync(connection, TracedReply(ErrorReply(id, error.Message), trace));
                }
                finally
                {
                    requestTokens.TryRemove(requestKey, out _);
                    requestCts.Dispose();
                    gate.Release();
                }
            });
            activeTasks.TryAdd(worker, 0);
            _ = worker.ContinueWith(
                static (t, state) => ((ConcurrentDictionary<Task, byte>)state!).TryRemove(t, out _),
                activeTasks,
                TaskContinuationOptions.ExecuteSynchronously);
        }
    }
    finally
    {
        socketCts.Cancel();
        if (!activeTasks.IsEmpty)
        {
            await Task.WhenAll(activeTasks.Keys);
        }
    }
}

static bool CancelRequest(JsonObject message, ConcurrentDictionary<string, CancellationTokenSource> requests)
{
    if (message["method"]?.ToString() != "Raw.cancelRequest") return false;
    var key = message["params"] is JsonObject parameters ? parameters["requestId"]?.ToJsonString() : null;
    if (key is not null && requests.TryGetValue(key, out var request))
    {
        try { request.Cancel(); } catch (ObjectDisposedException) { /* request already finished */ }
    }
    return true;
}

static JsonObject TracedReply(JsonObject reply, RequestTrace? trace)
{
    if (trace is not null) reply["rawTrace"] = trace.ToJson();
    return reply;
}

static JsonObject ErrorReply(JsonNode id, string message) => new() {
    ["id"] = id.DeepClone(),
    ["error"] = new JsonObject { ["code"] = -32000, ["message"] = message },
};

static async Task<bool> WaitForPortAsync(int port, TimeSpan timeout)
{
    var deadline = DateTime.UtcNow + timeout;
    while (true)
    {
        var probe = new System.Net.Sockets.TcpListener(System.Net.IPAddress.Loopback, port);
        try
        {
            probe.Start();
            probe.Stop();
            return true;
        }
        catch (System.Net.Sockets.SocketException)
        {
            if (DateTime.UtcNow >= deadline) return false;
            await Task.Delay(150);
        }
    }
}

static async Task<JsonObject?> ReceiveJson(WebSocket socket, byte[]? sharedBuffer = null)
{
    MemoryStream? stream = null;
    var buffer = sharedBuffer ?? new byte[64 * 1024];
    try
    {
        while (true)
        {
            WebSocketReceiveResult read;
            try
            {
                read = await socket.ReceiveAsync(buffer, CancellationToken.None);
            }
            catch (WebSocketException)
            {
                return null;
            }
            if (read.MessageType == WebSocketMessageType.Close) return null;
            // Parsing finishes before reuse of the socket's buffer; JsonNode owns
            // its data. The usual single-frame request avoids an outer MemoryStream
            // and ToArray copy (JsonNode.Parse still copies into its own storage).
            if (stream is null && read.EndOfMessage)
            {
                var single = JsonNode.Parse(buffer.AsSpan(0, read.Count));
                if (single is not JsonObject item) throw new JsonException("expected JSON object");
                return item;
            }
            stream ??= new MemoryStream();
            stream.Write(buffer, 0, read.Count);
            if (stream.Length > 64 * 1024 * 1024) throw new InvalidOperationException("bridge message exceeded 64 MB");
            if (read.EndOfMessage) break;
        }
        var parsed = JsonNode.Parse(stream.GetBuffer().AsSpan(0, checked((int)stream.Length)));
        if (parsed is not JsonObject obj) throw new JsonException("expected JSON object");
        return obj;
    }
    finally { stream?.Dispose(); }
}

// Additive metadata only, scoped to one HTTP request or WS message. A pooled
// connection never owns trace identity and no business data enters this class.
sealed class RequestTrace : IDisposable
{
    static readonly AsyncLocal<RequestTrace?> current = new();
    readonly RequestTrace? previous;
    readonly long started = Stopwatch.GetTimestamp();
    readonly object sync = new();
    bool extensionObserved;
    double? extensionMs;
    public string Id { get; }
    public bool Timings { get; }
    public static RequestTrace? Current => current.Value;
    RequestTrace(string id, bool timings) { Id = id; Timings = timings; previous = current.Value; current.Value = this; }
    public static RequestTrace? Begin(string? id, bool timings) =>
        id is not null && id.Length == 36 && Guid.TryParseExact(id, "D", out _) ? new RequestTrace(id, timings) : null;
    public static RequestTrace? Begin(JsonObject request)
    {
        var id = request["traceId"] is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;
        var timings = request["traceTimings"] is JsonValue flag && flag.TryGetValue<bool>(out var enabled) && enabled;
        return Begin(id, timings);
    }
    public void Dispose() => current.Value = previous;
    public void NoteExtension(JsonNode? metadata)
    {
        if (metadata is not JsonObject fields || fields["traceId"] is not JsonValue id ||
            !id.TryGetValue<string>(out var text) || text != Id) return;
        lock (sync)
        {
            extensionObserved = true;
            if (Timings && fields["durationMs"] is JsonValue duration && duration.TryGetValue<double>(out var ms) &&
                double.IsFinite(ms) && ms >= 0 && ms <= 3_600_000) extensionMs = ms;
        }
    }
    public JsonObject ToJson()
    {
        lock (sync)
        {
            var result = new JsonObject { ["traceId"] = Id, ["extensionObserved"] = extensionObserved };
            if (Timings) result["hostMs"] = Stopwatch.GetElapsedTime(started).TotalMilliseconds;
            if (Timings && extensionMs.HasValue) result["extensionMs"] = extensionMs.Value;
            return result;
        }
    }
    public void WriteHeaders(IHeaderDictionary headers)
    {
        var fields = ToJson();
        headers["X-Raw-Trace-Id"] = Id;
        headers["X-Raw-Extension-Observed"] = fields["extensionObserved"]!.GetValue<bool>() ? "1" : "0";
        if (fields["hostMs"] is not null) headers["X-Raw-Host-Ms"] = fields["hostMs"]!.GetValue<double>().ToString("F3", System.Globalization.CultureInfo.InvariantCulture);
        if (fields["extensionMs"] is not null) headers["X-Raw-Extension-Ms"] = fields["extensionMs"]!.GetValue<double>().ToString("F3", System.Globalization.CultureInfo.InvariantCulture);
    }
}

sealed class SocketRegistration(string? tabId, WebSocket socket)
{
    public string ClientId { get; set; } = "";
    public string? TabId { get; } = tabId;
    public WebSocket Socket { get; } = socket;
    public SemaphoreSlim SendLock { get; } = new(1, 1);
    int eventGap;
    public bool HasEventGap => Volatile.Read(ref eventGap) != 0;
    public Channel<string> Outbox { get; } = Channel.CreateBounded<string>(
        new BoundedChannelOptions(2048)
        {
            // A full queue is a connection failure, never invisible event loss.
            FullMode = BoundedChannelFullMode.Wait,
            SingleReader = true,
            SingleWriter = false,
        });

    public void EnqueueEvent(string text)
    {
        if (HasEventGap) return;
        if (Outbox.Writer.TryWrite(text)) return;
        if (Interlocked.Exchange(ref eventGap, 1) != 0) return;
        Outbox.Writer.TryComplete();
        _ = CloseForEventGapAsync();
    }

    async Task CloseForEventGapAsync()
    {
        try
        {
            await SendTextAsync("{\"method\":\"Raw.eventGap\",\"params\":{\"reason\":\"slow_consumer\",\"resyncRequired\":true}}");
            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            await SendLock.WaitAsync(cts.Token);
            try
            {
                if (Socket.State == WebSocketState.Open)
                    await Socket.CloseOutputAsync(WebSocketCloseStatus.PolicyViolation, "Raw event backlog exceeded; reconnect and resynchronize targets", cts.Token);
            }
            finally { SendLock.Release(); }
        }
        catch { Socket.Abort(); }
    }

    public async Task CompleteSocketAsync()
    {
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(2));
        try
        {
            await SendLock.WaitAsync(cts.Token);
            try
            {
                if (Socket.State is WebSocketState.Open or WebSocketState.CloseReceived)
                    await Socket.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, "", cts.Token);
            }
            finally { SendLock.Release(); }
        }
        catch { Socket.Abort(); }
    }

    public async Task<bool> SendTextAsync(string text)
    {
        if (Socket.State != WebSocketState.Open) return false;
        var bytes = Encoding.UTF8.GetBytes(text);
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        try
        {
            await SendLock.WaitAsync(cts.Token);
            try
            {
                if (Socket.State != WebSocketState.Open) return false;
                await Socket.SendAsync(bytes, WebSocketMessageType.Text, true, cts.Token);
                return true;
            }
            finally { SendLock.Release(); }
        }
        catch
        {
            Socket.Abort();
            return false;
        }
    }
}

sealed class NativeChannel(Stream input, Stream output, string browserKind, Action<string> log, string bridgeEpoch)
{
    int transportRetired;
    public bool TransportRetired => Volatile.Read(ref transportRetired) != 0;
    public Action? OnTransportRetired { get; set; }
    readonly ConcurrentDictionary<string, TaskCompletionSource<JsonNode?>> pending = new();
    readonly ConcurrentDictionary<string, RequestTrace> pendingTraces = new();
    readonly ConcurrentDictionary<Guid, SocketRegistration> pageSockets = new();
    readonly ConcurrentDictionary<Guid, SocketRegistration> browserSockets = new();
    readonly SemaphoreSlim outputLock = new(1, 1);
    readonly CancellationTokenSource nativeLifetime = new();
    readonly object operationGate = new();
    int activeOperations;
    bool maintenance;
    string? maintenanceRequestId;
    TaskCompletionSource<JsonObject>? maintenanceAck;
    int nativeClosed;
    sealed record ExtensionIdentity(string? Version, string? UserAgent, string? Protocol, string? ProfileId, string? Email, bool ClientLifecycle, bool MaintenanceHold, bool ManagedDraft);
    ExtensionIdentity? extensionIdentity;
    ExtensionIdentity? Identity => Volatile.Read(ref extensionIdentity);
    public string? ExtensionVersion => Identity?.Version;
    public string? ExtensionUserAgent => Identity?.UserAgent;
    public string? ExtensionProtocol => Identity?.Protocol;
    public string? ProfileId => Identity?.ProfileId;
    public string? AccountEmail => Identity?.Email;
    public Action<JsonObject>? OnHello { get; set; }
    public bool HelloReceived => Identity is not null;
    public bool NativeConnected => Volatile.Read(ref nativeClosed) == 0;
    public bool ProtocolCompatible => ExtensionProtocol == "1";
    public bool ClientLifecycleCompatible => Identity is { Protocol: "1", ClientLifecycle: true };
    public bool MaintenanceHoldCompatible => Identity is { Protocol: "1", MaintenanceHold: true };
    public bool Maintenance { get { lock (operationGate) return maintenance; } }
    static JsonArray DescribeCapabilities(bool lifecycle, bool hold, bool draft)
    {
        var result = new JsonArray("host-maintenance-retire-v1");
        if (lifecycle) result.Add("client-lifecycle-v1");
        if (hold) result.Add("maintenance-reconnect-hold-v1");
        if (lifecycle && draft) result.Add("managed-draft-v1");
        return result;
    }
    public JsonArray Capabilities => Describe().Capabilities;
    public bool Ready => !Maintenance && NativeConnected && ClientLifecycleCompatible && !string.IsNullOrWhiteSpace(ProfileId);

    public sealed record StatusSnapshot(string? ExtensionVersion, string? ExtensionUserAgent, string? ExtensionProtocol,
        string? ProfileId, string? AccountEmail, bool HelloReceived, bool NativeConnected, bool ProtocolCompatible,
        bool ClientLifecycleCompatible, bool Ready, bool Maintenance, int InflightOperations, JsonArray Capabilities);
    public StatusSnapshot Describe()
    {
        var identity = Identity;
        var connected = NativeConnected;
        var protocol = identity?.Protocol == "1";
        var lifecycle = protocol && identity?.ClientLifecycle == true;
        bool retiring; int active;
        lock (operationGate) { retiring = maintenance; active = activeOperations; }
        return new StatusSnapshot(identity?.Version, identity?.UserAgent, identity?.Protocol, identity?.ProfileId,
            identity?.Email, identity is not null, connected, protocol, lifecycle,
            !retiring && connected && lifecycle && !string.IsNullOrWhiteSpace(identity?.ProfileId), retiring, active,
            DescribeCapabilities(lifecycle, protocol && identity?.MaintenanceHold == true, identity?.ManagedDraft == true));
    }

    sealed class OperationLease(NativeChannel owner) : IDisposable
    {
        public void Dispose() { lock (owner.operationGate) owner.activeOperations--; }
    }

    IDisposable AdmitOperation()
    {
        lock (operationGate)
        {
            if (maintenance) throw new InvalidOperationException("HOST_MAINTENANCE: this host is retiring; reconnect after installation completes");
            if (!NativeConnected) throw new IOException("extension native channel closed");
            activeOperations++;
            return new OperationLease(this);
        }
    }

    public sealed record MaintenanceDecision(bool Accepted, int StatusCode, string Code);
    public async Task<MaintenanceDecision> PrepareMaintenanceAsync(string expectedProfileId, int holdMs, CancellationToken cancellationToken = default)
    {
        TaskCompletionSource<JsonObject> ack;
        string requestId;
        lock (operationGate)
        {
            if (string.IsNullOrWhiteSpace(ProfileId)) return new(false, 503, "PROFILE_UNRESOLVED");
            if (ProfileId != expectedProfileId) return new(false, 409, "PROFILE_MISMATCH");
            if (!MaintenanceHoldCompatible) return new(false, 409, "MAINTENANCE_UNSUPPORTED");
            if (maintenance) return new(false, 409, "INSTALL_BUSY");
            if (!NativeConnected) return new(false, 503, "NATIVE_CHANNEL_CLOSED");
            if (activeOperations != 0) return new(false, 409, "INSTALL_BUSY");
            // Admission and the empty check share this lock. No browser action
            // can slip into the gap while the extension installs its hold.
            maintenance = true;
            maintenanceRequestId = requestId = Guid.NewGuid().ToString("N");
            maintenanceAck = ack = new(TaskCreationOptions.RunContinuationsAsynchronously);
        }
        var accepted = false;
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        deadline.CancelAfter(Math.Min(1500, holdMs));
        try
        {
            await SendNativeAsync(new JsonObject {
                ["kind"] = "maintenanceHold", ["requestId"] = requestId, ["bridgeEpoch"] = bridgeEpoch,
                ["profileId"] = expectedProfileId, ["holdMs"] = holdMs,
            }, deadline.Token);
            var receipt = await ack.Task.WaitAsync(deadline.Token);
            if (receipt["ok"]?.GetValue<bool>() != true)
                return new(false, receipt["code"]?.GetValue<string>() == "INSTALL_BUSY" ? 409 : 503,
                    receipt["code"]?.GetValue<string>() == "INSTALL_BUSY" ? "INSTALL_BUSY" : "MAINTENANCE_HOLD_FAILED");
            deadline.Token.ThrowIfCancellationRequested();
            // Keep the gate closed until the HTTP acknowledgement has left.
            accepted = true;
            return new(true, 202, "HOST_RETIRING");
        }
        catch (Exception error) when (error is OperationCanceledException or IOException or InvalidOperationException)
        { return new(false, 503, "MAINTENANCE_HOLD_FAILED"); }
        finally
        {
            if (ack.Task.IsFaulted) _ = ack.Task.Exception;
            if (!accepted)
            {
                using var grace = new CancellationTokenSource(TimeSpan.FromMilliseconds(200));
                try { await SendNativeAsync(new JsonObject {
                    ["kind"] = "maintenanceRelease", ["requestId"] = requestId,
                    ["bridgeEpoch"] = bridgeEpoch, ["profileId"] = expectedProfileId,
                }, grace.Token); } catch { }
                lock (operationGate)
                {
                    if (maintenanceRequestId == requestId) { maintenance = false; maintenanceRequestId = null; maintenanceAck = null; }
                }
            }
        }
    }

    public void CompleteMaintenanceRetirement()
    {
        lock (operationGate)
        {
            if (!maintenance || maintenanceAck?.Task.IsCompletedSuccessfully != true || maintenanceAck.Task.Result["ok"]?.GetValue<bool>() != true) return;
        }
        RetireTransport("HOST_MAINTENANCE: authenticated installer retired this native host");
    }

    public Guid AddPageSocket(string tabId, WebSocket socket) => Add(pageSockets, new SocketRegistration(tabId, socket));
    public Task RemovePageSocketAsync(Guid id) => RemoveAsync(pageSockets, id);
    public Guid AddBrowserSocket(WebSocket socket) => Add(browserSockets, new SocketRegistration(null, socket));
    public Task RemoveBrowserSocketAsync(Guid id) => RemoveAsync(browserSockets, id);

    Guid Add(ConcurrentDictionary<Guid, SocketRegistration> sockets, SocketRegistration registration)
    {
        var id = Guid.NewGuid();
        registration.ClientId = id.ToString("N");
        sockets[id] = registration;
        _ = PumpAsync(registration);
        return id;
    }

    async Task RemoveAsync(ConcurrentDictionary<Guid, SocketRegistration> sockets, Guid id)
    {
        if (!sockets.TryRemove(id, out var registration)) return;
        registration.Outbox.Writer.TryComplete();
        // Acknowledge the close handshake before waiting for extension cleanup.
        await registration.CompleteSocketAsync();
        _ = ReleaseClientAsync(registration.ClientId);
    }

    async Task ReleaseClientAsync(string clientId)
    {
        if (!ClientLifecycleCompatible) return;
        try
        {
            await RequestAsync("releaseClient", new JsonObject { ["clientId"] = clientId }, timeoutMs: 5_000);
        }
        catch (Exception error) when (error is IOException or TimeoutException or InvalidOperationException)
        {
            // EOF releases all clients in the worker. Older extensions lack this
            // operation; they cannot retain per-client leases in the first place.
            log("client cleanup: " + error.Message);
        }
    }

    static async Task PumpAsync(SocketRegistration registration)
    {
        await foreach (var text in registration.Outbox.Reader.ReadAllAsync())
        {
            if (registration.HasEventGap || !await registration.SendTextAsync(text)) break;
        }
        registration.Outbox.Writer.TryComplete();
    }

    static void Enqueue(IEnumerable<SocketRegistration> registrations, JsonNode message)
    {
        // Serialize once before fan-out: JsonNode is not thread-safe, and one
        // string per broadcast is cheaper than one tree per socket.
        var text = message.ToJsonString();
        foreach (var registration in registrations.ToArray())
        {
            // A slow client can only lose its own events, never stall the
            // native read loop or another socket.
            registration.EnqueueEvent(text);
        }
    }

    static IEnumerable<SocketRegistration> Recipients(IEnumerable<SocketRegistration> registrations, JsonObject message)
    {
        var recipients = new HashSet<string>(StringComparer.Ordinal);
        var clientId = message["clientId"]?.GetValue<string>();
        if (!string.IsNullOrEmpty(clientId)) recipients.Add(clientId);
        if (message["clientIds"] is JsonArray ids)
            foreach (var id in ids)
                if (id?.GetValue<string>() is string value) recipients.Add(value);
        return registrations.Where(registration => recipients.Contains(registration.ClientId));
    }

    public Task SendPageAsync(Guid id, JsonNode message)
    {
        if (pageSockets.TryGetValue(id, out var registration))
        {
            return registration.SendTextAsync(message.ToJsonString());
        }
        return Task.CompletedTask;
    }

    public Task SendBrowserAsync(Guid id, JsonNode message)
    {
        if (browserSockets.TryGetValue(id, out var registration))
        {
            return registration.SendTextAsync(message.ToJsonString());
        }
        return Task.CompletedTask;
    }

    void FailAllPending(Exception error)
    {
        Interlocked.Exchange(ref nativeClosed, 1);
        try { nativeLifetime.Cancel(); } catch { }
        foreach (var kvp in pending)
        {
            if (pending.TryRemove(kvp.Key, out var completion))
            {
                completion.TrySetException(error);
            }
        }
        pendingTraces.Clear();
        lock (operationGate) maintenanceAck?.TrySetException(error);
    }

    public async Task<JsonNode?> RequestAsync(string op, JsonObject payload, int timeoutMs = 30_000, CancellationToken cancellationToken = default)
    {
        using var operation = AdmitOperation();
        return await RequestCoreAsync(op, payload, timeoutMs, cancellationToken);
    }

    async Task<JsonNode?> RequestCoreAsync(string op, JsonObject payload, int timeoutMs = 30_000, CancellationToken cancellationToken = default)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        deadline.CancelAfter(Math.Max(1, timeoutMs));
        if (Volatile.Read(ref nativeClosed) != 0) throw new IOException("extension native channel closed");
        if (HelloReceived && !ProtocolCompatible)
            throw new InvalidOperationException("PROTOCOL_UNSUPPORTED: update the extension and native host to compatible versions");
        if (op == "cdp" && payload["clientId"] is not null && !ClientLifecycleCompatible)
            throw new InvalidOperationException("CAPABILITY_UNSUPPORTED: update the extension and native host together for isolated client sessions");
        if (op == "cdp" && payload["method"]?.GetValue<string>() == "Raw.managedDraft" &&
            (!Ready || Identity?.ManagedDraft != true || payload["tabId"] is null || payload["clientId"] is null))
            throw new InvalidOperationException("CAPABILITY_UNSUPPORTED: managed draft v1 requires a ready page channel");
        var requestId = Guid.NewGuid().ToString("N");
        var completion = new TaskCompletionSource<JsonNode?>(TaskCreationOptions.RunContinuationsAsynchronously);
        var requestSent = false;
        pending[requestId] = completion;
        var trace = RequestTrace.Current;
        if (trace is not null) pendingTraces[requestId] = trace;
        // Full memory barrier paired with Interlocked.Exchange in FailAllPending prevents
        // StoreLoad reordering on x64 and ARM64 and guarantees we never write after EOF.
        if (Interlocked.CompareExchange(ref nativeClosed, 0, 0) != 0)
        {
            pending.TryRemove(requestId, out _);
            pendingTraces.TryRemove(requestId, out _);
            if (completion.Task.IsFaulted) _ = completion.Task.Exception;
            throw new IOException("extension native channel closed");
        }
        try
        {
            // One budget covers the native write lock, pipe and response.
            deadline.Token.ThrowIfCancellationRequested();
            var request = new JsonObject {
                ["kind"] = "request", ["requestId"] = requestId, ["op"] = op, ["payload"] = payload,
            };
            if (trace is not null) { request["traceId"] = trace.Id; request["traceTimings"] = trace.Timings; }
            await SendNativeAsync(request, deadline.Token);
            requestSent = true;
            return await completion.Task.WaitAsync(deadline.Token);
        }
        catch (OperationCanceledException error) when (deadline.IsCancellationRequested)
        {
            // Cleanup has its own short grace period and cannot wait forever
            // behind a clogged pipe. No cancel is needed for an unsent frame.
            if (requestSent && !TransportRetired)
            {
                using var grace = new CancellationTokenSource(TimeSpan.FromMilliseconds(200));
                try { await SendNativeAsync(new JsonObject { ["kind"] = "cancel", ["requestId"] = requestId }, grace.Token); }
                catch { RetireTransport(); } // An undelivered cancel cannot leave the old request reusable.
            }
            if (cancellationToken.IsCancellationRequested) throw new OperationCanceledException("native request cancelled", error, cancellationToken);
            throw new TimeoutException("native request deadline exceeded", error);
        }
        finally
        {
            pending.TryRemove(requestId, out _);
            pendingTraces.TryRemove(requestId, out _);
            if (completion.Task.IsFaulted) _ = completion.Task.Exception;
        }
    }

    public async Task<JsonNode?> BrowserRequestAsync(string method, JsonNode parameters, string? tabId = null, int timeoutMs = 60_000, CancellationToken cancellationToken = default, string? clientId = null)
    {
        using var operation = AdmitOperation();
        if (!string.IsNullOrEmpty(clientId) && !ClientLifecycleCompatible &&
            method is "Target.setDiscoverTargets" or "Target.setAutoAttach" or "Target.attachToTarget" or "Target.detachFromTarget")
            throw new InvalidOperationException("CAPABILITY_UNSUPPORTED: update the extension and native host together for isolated client sessions");
        var payload = new JsonObject {
            ["method"] = method,
            ["params"] = parameters.DeepClone(),
            ["timeoutMs"] = timeoutMs,
        };
        if (!string.IsNullOrEmpty(tabId)) payload["tabId"] = tabId;
        if (!string.IsNullOrEmpty(clientId)) payload["clientId"] = clientId;
        try
        {
            return await RequestCoreAsync("browserCdp", payload, timeoutMs, cancellationToken);
        }
        catch (InvalidOperationException error) when (error.Message.Contains("unsupported bridge operation: browserCdp", StringComparison.Ordinal)) {
            return await LegacyBrowserRequestAsync(method, parameters, tabId, cancellationToken);
        }
    }

    async Task<JsonNode?> LegacyBrowserRequestAsync(string method, JsonNode parameters, string? tabId, CancellationToken cancellationToken = default)
    {
        var args = parameters.AsObject();
        switch (method)
        {
            case "Target.createTarget": {
                var tab = await RequestCoreAsync("createTab", new JsonObject {
                    ["url"] = args["url"]?.GetValue<string>() ?? "about:blank",
                    ["active"] = args["background"]?.GetValue<bool>() != true,
                }, cancellationToken: cancellationToken);
                return new JsonObject { ["targetId"] = tab?["id"]?.DeepClone() };
            }
            case "Target.closeTarget":
                await RequestCoreAsync("closeTab", new JsonObject { ["tabId"] = args["targetId"]?.DeepClone() ?? tabId }, cancellationToken: cancellationToken);
                return new JsonObject { ["success"] = true };
            case "Target.activateTarget":
                await RequestCoreAsync("activateTab", new JsonObject { ["tabId"] = args["targetId"]?.DeepClone() ?? tabId }, cancellationToken: cancellationToken);
                return new JsonObject();
            case "Target.attachToTarget": {
                var targetId = args["targetId"]?.GetValue<string>() ?? tabId ?? throw new InvalidOperationException("Target.attachToTarget requires targetId");
                return new JsonObject { ["sessionId"] = $"raw-edge-tab-{targetId}" };
            }
            case "Target.detachFromTarget":
            case "Target.setDiscoverTargets":
            case "Target.setAutoAttach":
            case "Target.setRemoteLocations":
            case "Target.disposeBrowserContext":
            case "Browser.setDownloadBehavior":
                return new JsonObject();
            case "Target.getBrowserContexts":
                return new JsonObject { ["browserContextIds"] = new JsonArray() };
            case "Target.createBrowserContext":
                throw new InvalidOperationException("isolated browser contexts are unavailable in extension mode");
            case "Browser.getVersion":
                return new JsonObject { ["product"] = "RawBridge/legacy-extension", ["protocolVersion"] = "1.3" };
            case "Target.getTargets": {
                var tabs = await RequestCoreAsync("listTabs", new JsonObject(), cancellationToken: cancellationToken);
                var infos = new JsonArray();
                foreach (var tab in tabs?.AsArray() ?? [])
                {
                    if (tab is null) continue;
                    infos.Add(new JsonObject {
                        ["targetId"] = tab["id"]?.DeepClone(),
                        ["type"] = "page",
                        ["title"] = tab["title"]?.DeepClone(),
                        ["url"] = tab["url"]?.DeepClone(),
                        ["active"] = tab["active"]?.DeepClone(),
                        ["discarded"] = tab["discarded"]?.DeepClone(),
                        ["frozen"] = tab["frozen"]?.DeepClone(),
                        ["restricted"] = tab["restricted"]?.DeepClone(),
                        ["missingFields"] = tab["missingFields"]?.DeepClone(),
                        ["attached"] = false,
                    });
                }
                return new JsonObject { ["targetInfos"] = infos };
            }
            case "Target.getTargetInfo": {
                var wanted = args["targetId"]?.GetValue<string>() ?? tabId;
                var tabs = await RequestCoreAsync("listTabs", new JsonObject(), cancellationToken: cancellationToken);
                var tab = tabs?.AsArray().FirstOrDefault(item => item?["id"]?.GetValue<string>() == wanted)
                    ?? throw new InvalidOperationException($"No tab with id: {wanted}");
                return new JsonObject { ["targetInfo"] = new JsonObject {
                    ["targetId"] = tab["id"]?.DeepClone(),
                    ["type"] = "page",
                    ["title"] = tab["title"]?.DeepClone(),
                    ["url"] = tab["url"]?.DeepClone(),
                    ["active"] = tab["active"]?.DeepClone(),
                    ["discarded"] = tab["discarded"]?.DeepClone(),
                    ["frozen"] = tab["frozen"]?.DeepClone(),
                    ["restricted"] = tab["restricted"]?.DeepClone(),
                    ["missingFields"] = tab["missingFields"]?.DeepClone(),
                    ["attached"] = false,
                } };
            }
            default: {
                var selected = tabId;
                if (string.IsNullOrEmpty(selected)) {
                    var tabs = await RequestCoreAsync("listTabs", new JsonObject(), cancellationToken: cancellationToken);
                    selected = tabs?.AsArray().FirstOrDefault(tab => tab?["active"]?.GetValue<bool>() == true)?["id"]?.GetValue<string>()
                        ?? tabs?.AsArray().FirstOrDefault()?["id"]?.GetValue<string>();
                }
                if (string.IsNullOrEmpty(selected)) throw new InvalidOperationException("browser has no tab target available for this CDP command");
                return await RequestCoreAsync("cdp", new JsonObject {
                    ["tabId"] = selected,
                    ["method"] = method,
                    ["params"] = parameters.DeepClone(),
                }, cancellationToken: cancellationToken);
            }
        }
    }

    public async Task ReadLoopAsync()
    {
        var sizeBytes = new byte[4];
        try
        {
            while (await ReadExactlyOrEof(input, sizeBytes))
            {
                var length = BitConverter.ToInt32(sizeBytes, 0);
                if (length <= 0 || length > 64 * 1024 * 1024) throw new InvalidOperationException("invalid native message length");
                var payload = ArrayPool<byte>.Shared.Rent(length);
                JsonObject? message;
                try
                {
                    if (!await ReadExactlyOrEof(input, payload.AsMemory(0, length))) break;
                    message = JsonNode.Parse(payload.AsSpan(0, length))?.AsObject();
                }
                catch (Exception parseError) when (parseError is JsonException or InvalidOperationException)
                {
                    log($"ignoring malformed native JSON: {parseError.Message}");
                    continue;
                }
                finally { ArrayPool<byte>.Shared.Return(payload); }
                if (message is null) continue;
                try
                {
                    var kind = message["kind"]?.GetValue<string>();
                    if (kind == "hello")
                    {
                        // Publish the hello as one immutable snapshot. HTTP probes
                        // must never see a new user-agent paired with old readiness.
                        var extensionVersion = message["version"]?.GetValue<string>();
                        var extensionUserAgent = message["userAgent"]?.GetValue<string>();
                        var extensionProtocol = message["protocolVersion"]?.GetValue<string>();
                        var clientLifecycle = message["capabilities"] is JsonArray capabilities &&
                            capabilities.Any(capability => capability is JsonValue value && value.TryGetValue<string>(out var name) && name == "client-lifecycle-v1");
                        var maintenanceHold = message["capabilities"] is JsonArray holdCapabilities &&
                            holdCapabilities.Any(capability => capability is JsonValue value && value.TryGetValue<string>(out var name) && name == "maintenance-reconnect-hold-v1");
                        var managedDraft = message["capabilities"] is JsonArray draftCapabilities &&
                            draftCapabilities.Any(capability => capability is JsonValue value && value.TryGetValue<string>(out var name) && name == "managed-draft-v1");
                        var profileId = message["profileId"]?.GetValue<string>();
                        var accountEmail = message["email"]?.GetValue<string>();
                        if (string.IsNullOrEmpty(accountEmail) &&
                            Environment.GetEnvironmentVariable("RAW_BRIDGE_LEGACY_EMAIL_LOOKUP") == "1")
                        {
                            accountEmail = SessionTable.LookupChromeEmail(profileId, browserKind);
                            if (!string.IsNullOrEmpty(accountEmail)) message["email"] = accountEmail;
                        }
                        Volatile.Write(ref extensionIdentity, new ExtensionIdentity(extensionVersion, extensionUserAgent,
                            extensionProtocol, profileId, accountEmail, clientLifecycle, maintenanceHold, managedDraft));
                        message["bridgeEpoch"] = bridgeEpoch;
                        log($"extension hello version={ExtensionVersion} protocol={ExtensionProtocol} profileResolved={!string.IsNullOrEmpty(ProfileId)}");
                        if (!string.IsNullOrEmpty(ExtensionProtocol) && ExtensionProtocol != "1")
                        {
                            log($"extension protocol {ExtensionProtocol} differs from host protocol 1");
                        }
                        try { OnHello?.Invoke(message); }
                        catch (Exception error) { log($"session update failed: {error.Message}"); }
                        await SendNativeAsync(new JsonObject {
                            ["kind"] = "helloAck", ["ready"] = Ready, ["protocolVersion"] = "1",
                            ["bridgeEpoch"] = bridgeEpoch, ["profileId"] = ProfileId ?? "",
                            ["capabilities"] = Capabilities,
                            ["code"] = Ready ? "READY" : !ProtocolCompatible ? "PROTOCOL_UNSUPPORTED"
                                : !ClientLifecycleCompatible ? "CAPABILITY_UNSUPPORTED" : "PROFILE_UNRESOLVED",
                        });
                    }
                    else if (kind == "maintenanceHoldAck")
                    {
                        lock (operationGate)
                        {
                            if (message["requestId"]?.GetValue<string>() == maintenanceRequestId &&
                                message["bridgeEpoch"]?.GetValue<string>() == bridgeEpoch &&
                                message["profileId"]?.GetValue<string>() == ProfileId &&
                                message["ok"] is JsonValue ok && ok.TryGetValue<bool>(out _))
                                maintenanceAck?.TrySetResult(message);
                        }
                    }
                    else if (kind == "response")
                    {
                        var requestId = message["requestId"]?.GetValue<string>();
                        if (requestId is not null && pending.TryRemove(requestId, out var completion))
                        {
                            if (pendingTraces.TryRemove(requestId, out var trace)) trace.NoteExtension(message["rawTrace"]);
                            if (message["ok"]?.GetValue<bool>() == true) completion.TrySetResult(message["result"]?.DeepClone());
                            else completion.TrySetException(new InvalidOperationException(message["error"]?.GetValue<string>() ?? "extension request failed"));
                        }
                    }
                    else if (kind == "event")
                    {
                        var tabId = message["tabId"]?.ToString();
                        var sessionId = message["sessionId"]?.ToString();
                        var eventPayload = new JsonObject {
                            ["method"] = message["method"]?.DeepClone(),
                            ["params"] = message["params"]?.DeepClone() ?? new JsonObject(),
                        };
                        if (!string.IsNullOrEmpty(tabId))
                        {
                            Enqueue(Recipients(pageSockets.Values.Where(s => s.TabId == tabId), message), eventPayload);
                        }
                        if (!string.IsNullOrEmpty(sessionId))
                        {
                            var browserPayload = eventPayload.DeepClone().AsObject();
                            browserPayload["sessionId"] = sessionId;
                            Enqueue(Recipients(browserSockets.Values, message), browserPayload);
                        }
                    }
                    else if (kind == "browserEvent")
                    {
                        Enqueue(Recipients(browserSockets.Values, message), new JsonObject {
                            ["method"] = message["method"]?.DeepClone(), ["params"] = message["params"]?.DeepClone() ?? new JsonObject(),
                        });
                    }
                    else if (kind == "browserSessionEvent")
                    {
                        Enqueue(Recipients(browserSockets.Values, message), new JsonObject {
                            ["sessionId"] = message["sessionId"]?.DeepClone(),
                            ["method"] = message["method"]?.DeepClone(),
                            ["params"] = message["params"]?.DeepClone() ?? new JsonObject(),
                        });
                    }
                    else if (kind == "bridgeWarning")
                    {
                        var warning = message["message"]?.GetValue<string>() ?? "unknown bridge warning";
                        log($"extension warning: {warning}");
                        Enqueue(browserSockets.Values, new JsonObject {
                            ["method"] = "Raw.bridgeWarning",
                            ["params"] = new JsonObject { ["message"] = warning },
                        });
                    }
                }
                catch (Exception fieldError) when (fieldError is JsonException or InvalidOperationException or FormatException)
                {
                    log($"ignoring malformed native payload: {fieldError.Message}");
                }
            }
        }
        finally
        {
            FailAllPending(new IOException("extension native channel closed"));
        }
    }

    void RetireTransport(string reason = "NATIVE_TRANSPORT_RETIRED: native write was interrupted; reconnect before sending another command")
    {
        if (Interlocked.Exchange(ref transportRetired, 1) != 0) return;
        FailAllPending(new IOException(reason));
        foreach (var registration in pageSockets.Values.Concat(browserSockets.Values))
        {
            registration.Outbox.Writer.TryComplete();
            try { registration.Socket.Abort(); } catch { }
        }
        try { OnTransportRetired?.Invoke(); } catch { }
        // A Stream implementation may ignore cancellation or block in Dispose.
        // Retirement is immediate; best-effort handle closure is off the caller.
        _ = Task.Run(() =>
        {
            try { input.Dispose(); } catch { }
            try { output.Dispose(); } catch { }
        });
    }

    async Task SendNativeAsync(JsonNode value, CancellationToken cancellationToken = default)
    {
        using var fallback = cancellationToken.CanBeCanceled ? null : new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var budget = fallback?.Token ?? cancellationToken;
        using var lifetime = CancellationTokenSource.CreateLinkedTokenSource(budget, nativeLifetime.Token);
        var token = lifetime.Token;
        var payload = Encoding.UTF8.GetBytes(value.ToJsonString());
        var size = BitConverter.GetBytes(payload.Length);
        var frameStarted = false;
        var lockTaken = false;
        try
        {
            await outputLock.WaitAsync(token);
            lockTaken = true;
            if (Volatile.Read(ref nativeClosed) != 0) throw new IOException("extension native channel closed");
            token.ThrowIfCancellationRequested();
            frameStarted = true;
            var write = Task.Run(() => WriteNativeFrameAsync(size, payload, token));
            // Observe an eventual fault even if the OS stream ignores its token.
            _ = write.ContinueWith(static task => { _ = task.Exception; }, TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously);
            await write.WaitAsync(token);
        }
        catch (Exception error)
        {
            if (frameStarted) RetireTransport();
            if (nativeLifetime.IsCancellationRequested && !budget.IsCancellationRequested)
                throw new IOException("NATIVE_TRANSPORT_RETIRED: native channel closed during write", error);
            throw;
        }
        finally { if (lockTaken) outputLock.Release(); }
    }

    async Task WriteNativeFrameAsync(byte[] size, byte[] payload, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        await output.WriteAsync(size.AsMemory(), token);
        token.ThrowIfCancellationRequested();
        await output.WriteAsync(payload.AsMemory(), token);
        token.ThrowIfCancellationRequested();
        await output.FlushAsync(token);
    }

    static async Task<bool> ReadExactlyOrEof(Stream stream, Memory<byte> buffer)
    {
        var offset = 0;
        while (offset < buffer.Length)
        {
            var count = await stream.ReadAsync(buffer[offset..]);
            if (count == 0) return false;
            offset += count;
        }
        return true;
    }
}

/// One host process per browser profile. The registry is the list `raw` uses
/// to tell those profiles apart; dead pids are dropped on the next claim.
static class SessionTable
{
    const int PortSpan = 16;
    static readonly object Gate = new();

    sealed record Session(int Pid, int Port, string ProfileId, string Email, string Version, string StartedAt, string BridgeEpoch = "");

    public static int Claim(string path, int basePort, string bridgeEpoch, Action<string> log)
    {
        var chosen = -1;
        WithLock(path, () =>
        {
            var sessions = Load(path).Where(s => IsAlive(s.Pid)).ToList();
            var used = sessions.Select(s => s.Port).ToHashSet();
            var port = -1;
            for (var candidate = basePort; candidate < basePort + PortSpan; candidate++)
            {
                if (used.Contains(candidate) || !CanBind(candidate)) continue;
                port = candidate;
                break;
            }
            if (port < 0) throw new InvalidOperationException($"no free bridge port in {basePort}..{basePort + PortSpan - 1}");
            sessions.Add(new Session(Environment.ProcessId, port, "", "", "", DateTimeOffset.Now.ToString("O"), bridgeEpoch));
            Save(path, sessions);
            log($"session pid={Environment.ProcessId} port={port}");
            chosen = port;
        });
        return chosen;
    }

    public static void NoteHello(string path, int pid, JsonObject message, Action<string> log)
    {
        var profileId = message["profileId"]?.GetValue<string>() ?? "";
        var email = message["email"]?.GetValue<string>() ?? "";
        var version = message["version"]?.GetValue<string>() ?? "";
        WithLock(path, () =>
        {
            var sessions = Load(path).Where(s => IsAlive(s.Pid) || s.Pid == pid).ToList();
            if (profileId.Length > 0)
            {
                foreach (var previous in sessions.Where(s => s.ProfileId == profileId && s.Pid != pid).ToList())
                {
                    TryKill(previous.Pid, log);
                    sessions.Remove(previous);
                    log($"retired pid={previous.Pid} for profile {profileId}");
                }
            }
            var index = sessions.FindIndex(s => s.Pid == pid);
            var current = index >= 0 ? sessions[index] : new Session(pid, 0, "", "", "", DateTimeOffset.Now.ToString("O"));
            current = current with { ProfileId = profileId, Email = email, Version = version, BridgeEpoch = message["bridgeEpoch"]?.GetValue<string>() ?? current.BridgeEpoch };
            if (index >= 0) sessions[index] = current;
            else sessions.Add(current);
            Save(path, sessions);
        });
    }

    public static void Release(string path, int pid)
    {
        WithLock(path, () =>
        {
            var sessions = Load(path).Where(s => s.Pid != pid).ToList();
            Save(path, sessions);
        });
    }

    /// Cross-process lock. Four profiles launch a host at the same moment, and
    /// an in-process lock cannot keep them from claiming the same port.
    static void WithLock(string path, Action action)
    {
        lock (Gate)
        {
            var lockPath = path + ".lock";
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            for (var attempt = 0; attempt < 100; attempt++)
            {
                try
                {
                    using var stream = new FileStream(lockPath, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
                    action();
                    return;
                }
                catch (IOException) when (attempt < 99)
                {
                    Thread.Sleep(20);
                }
            }
            throw new IOException($"could not lock {lockPath}");
        }
    }

    static List<Session> Load(string path)
    {
        try
        {
            if (!File.Exists(path)) return [];
            var root = JsonNode.Parse(File.ReadAllText(path))?.AsObject();
            var list = new List<Session>();
            foreach (var item in root?["sessions"]?.AsArray() ?? [])
            {
                if (item is null) continue;
                list.Add(new Session(
                    item["pid"]?.GetValue<int>() ?? 0,
                    item["port"]?.GetValue<int>() ?? 0,
                    item["profileId"]?.GetValue<string>() ?? "",
                    item["email"]?.GetValue<string>() ?? "",
                    item["version"]?.GetValue<string>() ?? "",
                    item["startedAt"]?.GetValue<string>() ?? "",
                    item["bridgeEpoch"]?.GetValue<string>() ?? ""));
            }
            return list;
        }
        catch
        {
            return [];
        }
    }

    static void Save(string path, List<Session> sessions)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        var array = new JsonArray();
        foreach (var session in sessions)
        {
            array.Add(new JsonObject
            {
                ["pid"] = session.Pid,
                ["port"] = session.Port,
                ["profileId"] = session.ProfileId,
                ["email"] = session.Email,
                ["version"] = session.Version,
                ["startedAt"] = session.StartedAt,
                ["bridgeEpoch"] = session.BridgeEpoch,
            });
        }
        var tmp = $"{path}.{Environment.ProcessId}.tmp";
        File.WriteAllText(tmp, new JsonObject { ["sessions"] = array }.ToJsonString());
        File.Move(tmp, path, overwrite: true);
    }

    static string BrowserUserDataDir(string browserKind)
    {
        var isEdge = string.Equals(browserKind, "edge", StringComparison.OrdinalIgnoreCase);
        if (OperatingSystem.IsWindows())
        {
            var localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            return isEdge
                ? Path.Combine(localAppData, "Microsoft", "Edge", "User Data")
                : Path.Combine(localAppData, "Google", "Chrome", "User Data");
        }
        var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        if (OperatingSystem.IsMacOS())
        {
            return isEdge
                ? Path.Combine(home, "Library", "Application Support", "Microsoft Edge")
                : Path.Combine(home, "Library", "Application Support", "Google", "Chrome");
        }
        var configRoot = Environment.GetEnvironmentVariable("XDG_CONFIG_HOME");
        if (string.IsNullOrWhiteSpace(configRoot)) configRoot = Path.Combine(home, ".config");
        return isEdge
            ? Path.Combine(configRoot, "microsoft-edge")
            : Path.Combine(configRoot, "google-chrome");
    }

    /// Chrome/Edge do not tell a native host which profile launched it. The
    /// extension stores its own id per profile; the profile picker name is the
    /// address shown in the browser's Local State.
    public static string LookupChromeEmail(string? profileId, string browserKind = "chrome")
    {
        if (string.IsNullOrEmpty(profileId)) return "";
        try
        {
            var userDataDir = BrowserUserDataDir(browserKind);
            var localState = Path.Combine(userDataDir, "Local State");
            if (!File.Exists(localState)) return "";
            var info = JsonNode.Parse(File.ReadAllText(localState))?["profile"]?["info_cache"]?.AsObject();
            if (info is null) return "";
            foreach (var profile in info)
            {
                var folder = Path.Combine(userDataDir, profile.Key, "Local Extension Settings", "gfpadofoapicldopjkghnfbnbkljihmk");
                if (!Directory.Exists(folder)) continue;
                var found = false;
                foreach (var file in Directory.EnumerateFiles(folder))
                {
                    try
                    {
                        var bytes = File.ReadAllBytes(file);
                        if (Encoding.UTF8.GetString(bytes).Contains(profileId, StringComparison.Ordinal))
                        {
                            found = true;
                            break;
                        }
                    }
                    catch
                    {
                        /* the database may be locked; another file can still match */
                    }
                }
                if (!found) continue;
                return profile.Value?["user_name"]?.GetValue<string>() ?? "";
            }
        }
        catch
        {
            /* a missing profile label still leaves the profile id */
        }
        return "";
    }

    static bool IsAlive(int pid)
    {
        if (pid <= 0) return false;
        try
        {
            using var process = Process.GetProcessById(pid);
            return !process.HasExited;
        }
        catch
        {
            return false;
        }
    }

    static bool IsBridgeHostProcess(string? processName)
    {
        if (string.IsNullOrWhiteSpace(processName)) return false;
        var name = processName.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)
            ? processName[..^4]
            : processName;
        return string.Equals(name, "raw-edge-bridge", StringComparison.OrdinalIgnoreCase) ||
               string.Equals(name, "raw-chrome-bridge", StringComparison.OrdinalIgnoreCase);
    }

    static bool CanBind(int port)
    {
        var probe = new System.Net.Sockets.TcpListener(System.Net.IPAddress.Loopback, port);
        try
        {
            probe.Start();
            probe.Stop();
            return true;
        }
        catch (System.Net.Sockets.SocketException)
        {
            return false;
        }
    }

    static void TryKill(int pid, Action<string>? log = null)
    {
        try
        {
            using var process = Process.GetProcessById(pid);
            if (!IsBridgeHostProcess(process.ProcessName))
            {
                log?.Invoke($"skipping kill for reused pid={pid} ({process.ProcessName})");
                return;
            }
            process.Kill();
            process.WaitForExit(2000);
        }
        catch
        {
            /* already gone */
        }
    }
}
