const HOST = "com.raw.edge_bridge";
const KEEPALIVE_ALARM = "raw-bridge-keepalive";
const MAINTENANCE_STORAGE_KEY = "rawMaintenanceHold";
const SCOPED_CONTROLS_STORAGE_KEY = "rawScopedControls";
importScripts("draft-contract.js", "draft-page.js", "draft-proof.js", "draft-pending.js", "draft-control.js", "bridge-core.js");

let nativePort;
let reconnectTimer;
let reconnectDelay = 1000;
let paused = false;
let identityPromise;
let identity = { profileId: "", alias: "" };
let aliasWrites = Promise.resolve();
let helloSent = false;
let hostReady = null;
let hostCapabilities = [];
let hostEpoch = "";
let connectionCode = "STARTING";
const bridge = RawEdgeBridgeCore.createBridgeExecutor(chrome);
let scopedControlWrites = Promise.resolve();
if (chrome.storage.session) bridge.setControlPersistence((records) => {
  const snapshot = JSON.parse(JSON.stringify(records));
  const operation = scopedControlWrites.catch(() => {}).then(async () => {
    await chrome.storage.session.set({ [SCOPED_CONTROLS_STORAGE_KEY]: snapshot });
    const stored = await chrome.storage.session.get(SCOPED_CONTROLS_STORAGE_KEY);
    if (!sameStoredJson(stored[SCOPED_CONTROLS_STORAGE_KEY], snapshot)) throw new Error("paused controls were not saved");
  });
  scopedControlWrites = operation;
  return withDeadline(operation, 2500, "paused controls storage timed out");
});
const controlReferences = new Map();
const nativeRequests = new Map();
let nextControlReference = 0;
let maintenanceHold;
let maintenanceTimer;
let maintenanceWrites = Promise.resolve();
let browserEventOperations = 0;
let bootstrapReady = false;
let bootstrapInFlight;

// Chrome storage preserves JSON values, but may reorder object properties.
// Confirm every field while keeping array order and primitive values exact.
function sameStoredJson(actual, expected) {
  if (actual === expected) return true;
  if (!actual || !expected || typeof actual !== "object" || typeof expected !== "object") return false;
  if (Array.isArray(actual) !== Array.isArray(expected)) return false;
  if (Array.isArray(expected)) return actual.length === expected.length && expected.every((value, index) => sameStoredJson(actual[index], value));
  const actualKeys = Object.keys(actual).sort();
  const expectedKeys = Object.keys(expected).sort();
  return actualKeys.length === expectedKeys.length && expectedKeys.every((key, index) =>
    key === actualKeys[index] && sameStoredJson(actual[key], expected[key]));
}

function maintenanceRemaining() {
  return maintenanceHold ? Math.max(0, maintenanceHold.holdUntil - Date.now()) : 0;
}

function saveMaintenanceHold(value) {
  const operation = maintenanceWrites.catch(() => {}).then(() => chrome.storage.session.set({ [MAINTENANCE_STORAGE_KEY]: value }));
  maintenanceWrites = operation;
  return withDeadline(operation, 750, "maintenance storage timed out");
}

function armMaintenanceExpiry() {
  clearTimeout(maintenanceTimer);
  maintenanceTimer = undefined;
  const remaining = maintenanceRemaining();
  if (!remaining) { maintenanceHold = undefined; return; }
  maintenanceTimer = setTimeout(() => {
    maintenanceHold = undefined;
    maintenanceTimer = undefined;
    void saveMaintenanceHold(null).catch(() => {});
    connectionCode = nativePort ? hostReady ? "READY" : "AWAITING_HOST" : "CONNECTING";
    connect();
  }, remaining);
}

/** Local display references never reveal native client ids or page metadata. */
function controlStatus() {
  try {
    const snapshot = bridge.controlSnapshot();
    const active = new Set(snapshot.clients.map((client) => client.id));
    for (const id of controlReferences.keys()) if (!active.has(id)) controlReferences.delete(id);
    const clients = snapshot.clients.map((client) => {
      if (!controlReferences.has(client.id)) controlReferences.set(client.id, "c" + (++nextControlReference).toString(36));
      return { sessionId: controlReferences.get(client.id), tabCount: client.tabIds.length };
    });
    return { available: true, clientCount: snapshot.clientCount, tabCount: snapshot.tabCount, clients };
  } catch {
    return { available: false };
  }
}

function withDeadline(promise, ms, message) {
  let timer;
  return Promise.race([Promise.resolve(promise), new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  })]).finally(() => clearTimeout(timer));
}

/** Identity is local to the browser profile and never requires a website visit. */
function profileIdentity() {
  identityPromise ??= (async () => {
    const stored = await withDeadline(chrome.storage.local.get({ profileId: "", profileAlias: "" }), 2500, "profile storage timed out");
    let profileId = typeof stored.profileId === "string" ? stored.profileId : "";
    if (!profileId) {
      profileId = crypto.randomUUID();
      await withDeadline(chrome.storage.local.set({ profileId }), 2500, "profile storage timed out");
    }
    identity = { profileId, alias: typeof stored.profileAlias === "string" ? Array.from(stored.profileAlias.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, "").trim()).slice(0, 32).join("") : "" };
    return identity;
  })().catch((error) => {
    identityPromise = undefined;
    throw error;
  });
  return identityPromise;
}

function saveProfileAlias(alias) {
  const operation = aliasWrites.catch(() => {}).then(async () => {
    await profileIdentity();
    // Keep the queue behind the actual storage operation, even if its caller
    // times out. A late write must never overtake a newer alias save.
    await chrome.storage.local.set({ profileAlias: alias });
    identity = { ...identity, alias };
    identityPromise = Promise.resolve(identity);
    return { ok: true, alias };
  });
  aliasWrites = operation;
  return withDeadline(operation, 2500, "alias storage timed out");
}

/**
 * Exactly one native port per service worker. A second connectNative call while
 * a port is still open starts a second host for this same profile, and that
 * host retires the previous one, so the two ends would kill each other.
 */
function post(message, sourcePort) {
  if (sourcePort && nativePort !== sourcePort) return false;
  if (!nativePort) {
    scheduleReconnect();
    return false;
  }
  try {
    nativePort.postMessage(message);
    return true;
  } catch {
    const broken = nativePort;
    dropPort(broken);
    scheduleReconnect();
    return false;
  }
}

function dropPort(port) {
  if (nativePort !== port) return;
  bridge.setDraftAvailability(false);
  nativePort = undefined;
  helloSent = false;
  hostReady = null;
  hostCapabilities = [];
  hostEpoch = "";
  connectionCode = paused ? "PAUSED" : maintenanceRemaining() ? "HOST_MAINTENANCE" : "HOST_DISCONNECTED";
  for (const [id, request] of nativeRequests) {
    if (request.port !== port) continue;
    nativeRequests.delete(id);
    request.controller.abort();
  }
  // The departed host owned every client id from this native-port lifetime.
  controlReferences.clear();
  void bridge.releaseAllClients().catch(() => {});
  try {
    port.disconnect();
  } catch {
    // already gone
  }
}

function scheduleReconnect() {
  if (!bootstrapReady || paused || reconnectTimer) return;
  if (maintenanceRemaining()) { armMaintenanceExpiry(); return; }
  const delay = reconnectDelay;
  // Exponential backoff: a missing or crashing host used to be relaunched
  // once per second forever.
  reconnectDelay = Math.min(Math.round(reconnectDelay * 1.8), 30_000);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    connect();
  }, delay + Math.floor(Math.random() * 250));
}

function connect() {
  if (!bootstrapReady || paused || nativePort) return;
  if (maintenanceRemaining()) { connectionCode = "HOST_MAINTENANCE"; armMaintenanceExpiry(); return; }
  clearTimeout(reconnectTimer);
  reconnectTimer = undefined;
  let port;
  try {
    port = chrome.runtime.connectNative(HOST);
  } catch {
    connectionCode = "HOST_UNAVAILABLE";
    scheduleReconnect();
    return;
  }
  nativePort = port;
  helloSent = false;
  hostReady = null;
  hostCapabilities = [];
  hostEpoch = "";
  connectionCode = "PREPARING_PROFILE";
  port.onMessage.addListener((message) => handleNativeMessage(message, port));
  port.onDisconnect.addListener(() => {
    // Consume lastError without disclosing local installation paths in the UI.
    void chrome.runtime.lastError;
    dropPort(port);
    scheduleReconnect();
  });
  // A port that survives this long did reach a working host; failures that
  // happen immediately keep backing off.
  setTimeout(() => {
    if (nativePort === port) reconnectDelay = 1000;
  }, 5000);
  profileIdentity()
    .then((identity) => {
      if (nativePort !== port) return;
      helloSent = post({
        kind: "hello",
        extensionId: chrome.runtime.id,
        version: chrome.runtime.getManifest().version,
        protocolVersion: "1",
        userAgent: navigator.userAgent,
        profileId: identity.profileId,
        capabilities: ["client-lifecycle-v1", ...(chrome.storage.session ? ["maintenance-reconnect-hold-v1"] : []),
          ...(globalThis.RawDraftControl && chrome.scripting?.executeScript && chrome.storage.session ? ["managed-draft-v1"] : [])],
      }, port);
      if (helloSent) connectionCode = "AWAITING_HOST";
    })
    .catch((error) => {
      if (nativePort !== port) return;
      connectionCode = "PROFILE_UNRESOLVED";
      post({ kind: "bridgeWarning", message: "Profile identity could not be loaded. Check extension storage and reconnect." }, port);
    });
}

// The host process only lives while a native port is open, and an idle service
// worker is torn down after a few minutes, which takes the port down with it.
// A short alarm keeps both ends resident so the bridge stays reachable.
chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== KEEPALIVE_ALARM) return;
  connect();
});

async function handleNativeMessage(message, sourcePort = nativePort) {
  if (sourcePort !== nativePort) return;
  if (message?.kind === "helloAck") {
    hostCapabilities = Array.isArray(message.capabilities) ? message.capabilities.filter((value) =>
      ["client-lifecycle-v1", "host-maintenance-retire-v1", "maintenance-reconnect-hold-v1", "managed-draft-v1"].includes(value)) : [];
    const profileMatches = Boolean(identity.profileId) && message.profileId === identity.profileId;
    if (hostEpoch && hostEpoch !== message.bridgeEpoch) bridge.setDraftAvailability(false);
    hostEpoch = typeof message.bridgeEpoch === "string" ? message.bridgeEpoch : "";
    hostReady = message.ready === true && message.protocolVersion === "1" && profileMatches && Boolean(hostEpoch) && hostCapabilities.includes("client-lifecycle-v1");
    bridge.setDraftAvailability(hostReady && hostCapabilities.includes("managed-draft-v1"));
    connectionCode = !profileMatches ? "PROFILE_MISMATCH" : hostReady ? "READY"
      : message.protocolVersion !== "1" ? "PROTOCOL_UNSUPPORTED" : !hostCapabilities.includes("client-lifecycle-v1") ? "CAPABILITY_UNSUPPORTED" : !hostEpoch ? "HOST_IDENTITY_UNRESOLVED" : "PROFILE_UNRESOLVED";
    return;
  }
  if (message?.kind === "maintenanceRelease") {
    if (maintenanceHold?.requestId !== message.requestId || message.bridgeEpoch !== hostEpoch || message.profileId !== identity.profileId) return;
    maintenanceHold = undefined;
    clearTimeout(maintenanceTimer); maintenanceTimer = undefined;
    void saveMaintenanceHold(null).catch(() => {});
    connectionCode = hostReady ? "READY" : "AWAITING_HOST";
    return;
  }
  if (message?.kind === "maintenanceHold") {
    const valid = hostReady === true && message.bridgeEpoch === hostEpoch && message.profileId === identity.profileId &&
      typeof message.requestId === "string" && /^[0-9a-f]{32}$/i.test(message.requestId) &&
      Number.isInteger(message.holdMs) && message.holdMs >= 1 && message.holdMs <= 10_000 && Boolean(chrome.storage.session);
    const receipt = (ok, code) => post({ kind: "maintenanceHoldAck", requestId: message.requestId,
      bridgeEpoch: hostEpoch, profileId: identity.profileId, ok, ...(code ? { code } : {}) }, sourcePort);
    if (!valid) { receipt(false, "MAINTENANCE_HOLD_FAILED"); return; }
    if (maintenanceRemaining() || nativeRequests.size || browserEventOperations || !bridge.maintenanceIdle()) { receipt(false, "INSTALL_BUSY"); return; }
    const hold = { requestId: message.requestId, bridgeEpoch: hostEpoch, profileId: identity.profileId, holdUntil: Date.now() + message.holdMs };
    maintenanceHold = hold; // Fence before the first asynchronous storage operation.
    connectionCode = "HOST_MAINTENANCE";
    clearTimeout(reconnectTimer); reconnectTimer = undefined;
    armMaintenanceExpiry();
    try {
      await saveMaintenanceHold(hold);
      if (sourcePort !== nativePort || maintenanceHold !== hold || !maintenanceRemaining()) throw new Error("hold expired");
      receipt(true);
    } catch {
      if (maintenanceHold === hold) {
        maintenanceHold = undefined; clearTimeout(maintenanceTimer); maintenanceTimer = undefined;
        connectionCode = hostReady ? "READY" : "AWAITING_HOST";
        void saveMaintenanceHold(null).catch(() => {});
      }
      receipt(false, "MAINTENANCE_HOLD_FAILED");
    }
    return;
  }
  if (message?.kind === "cancel" && typeof message.requestId === "string") {
    const active = nativeRequests.get(message.requestId);
    if (active?.port === sourcePort) active.controller.abort();
    return;
  }
  if (message?.kind !== "request" || typeof message.requestId !== "string") return;
  if (maintenanceRemaining()) { post({ kind: "response", requestId: message.requestId, ok: false, error: "HOST_MAINTENANCE: installation is in progress" }, sourcePort); return; }
  // Duplicates cannot replace a live controller or cause two responses for one id.
  if (nativeRequests.has(message.requestId)) return;
  const controller = new AbortController();
  const active = { port: sourcePort, controller };
  nativeRequests.set(message.requestId, active);
  const traceId = typeof message.traceId === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(message.traceId) ? message.traceId : undefined;
  let durationMs;
  const trace = () => traceId ? { rawTrace: { traceId, ...(message.traceTimings === true ? { durationMs } : {}) } } : {};
  try {
    const started = Date.now();
    let result;
    try { result = await bridge.execute(message, { signal: controller.signal }); }
    finally { durationMs = Math.max(0, Date.now() - started); }
    if (controller.signal.aborted) throw new Error("REQUEST_CANCELLED: request was cancelled; SIDE_EFFECT_UNKNOWN: inspect the page before retrying");
    post({ kind: "response", requestId: message.requestId, ok: true, result: result ?? {}, ...trace() }, sourcePort);
    if (sourcePort !== nativePort) return;
    try {
      await emitLifecycleEvents(message, sourcePort, controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) post({ kind: "bridgeWarning", message: String(error?.message ?? error) }, sourcePort);
    }
  } catch (error) {
    post({
      kind: "response",
      requestId: message.requestId,
      ok: false,
      error: String(error?.message ?? error),
      ...trace(),
    }, sourcePort);
  } finally {
    if (nativeRequests.get(message.requestId) === active) nativeRequests.delete(message.requestId);
  }
}

/**
 * Target discovery/auto-attach also apply to tabs that were already open when
 * the client asked. Real CDP delivers those as lifecycle events; without this
 * a browser-level client sees an empty target list until the next tab opens.
 */
async function emitLifecycleEvents(message, sourcePort, signal) {
  if (signal?.aborted) return;
  const method = message.payload?.method;
  const params = message.payload?.params ?? {};
  const clientId = message.payload?.clientId ?? "legacy";
  if (method === "Target.setDiscoverTargets" && params.discover === true) {
    const tabs = await bridge.execute({ op: "listTabs", payload: { clientId } });
    for (const tab of tabs ?? []) {
      if (signal?.aborted || sourcePort !== nativePort || !bridge.shouldEmitTargetEvents(clientId)) return;
      post({ kind: "browserEvent", clientId, method: "Target.targetCreated", params: { targetInfo: RawEdgeBridgeCore.targetInfo(tab) } }, sourcePort);
    }
  }
  if (method === "Target.setAutoAttach" && params.autoAttach === true) {
    const tabs = await bridge.execute({ op: "listTabs", payload: { clientId } });
    for (const tab of tabs ?? []) {
      try {
        if (signal?.aborted || sourcePort !== nativePort || !bridge.shouldAutoAttach(clientId)) return;
        await bridge.ensureAttached(tab.id, clientId, "auto", signal);
        if (signal?.aborted || sourcePort !== nativePort || !bridge.shouldAutoAttach(clientId)) return;
        post({
          kind: "browserEvent",
          clientId,
          method: "Target.attachedToTarget",
          params: {
            sessionId: RawEdgeBridgeCore.sessionIdFor(tab.id),
            targetInfo: { ...RawEdgeBridgeCore.targetInfo(tab), attached: true },
            waitingForDebugger: false,
          },
        }, sourcePort);
      } catch (error) {
        post({ kind: "bridgeWarning", message: String(error?.message ?? error) });
      }
    }
  }
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (!source.tabId) return;
  if (method === "Page.frameNavigated" || method === "Page.navigatedWithinDocument") bridge.noteNavigated(source.tabId);
  const clientIds = bridge.attachedClientIds(source.tabId);
  if (clientIds.length === 0) return;
  // One frame carries both identities; the host fans it out to page and
  // browser sockets. The old version sent the same payload twice.
  post({
    kind: "event",
    clientIds,
    tabId: source.tabId,
    sessionId: RawEdgeBridgeCore.sessionIdFor(source.tabId),
    method,
    params: params ?? {},
  });
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (!source.tabId) return;
  const clientIds = bridge.attachedClientIds(source.tabId);
  bridge.noteDetached(source.tabId);
  if (clientIds.length === 0) return;
  post({
    kind: "browserEvent",
    clientIds,
    method: "Target.detachedFromTarget",
    params: {
      sessionId: RawEdgeBridgeCore.sessionIdFor(source.tabId),
      targetId: String(source.tabId),
      reason,
    },
  });
});

chrome.tabs.onCreated.addListener(async (tab) => {
  if (maintenanceRemaining()) return;
  browserEventOperations++;
  try {
    if (bridge.shouldEmitTargetEvents()) {
      post({ kind: "browserEvent", clientIds: bridge.discoverClientIds(), method: "Target.targetCreated", params: { targetInfo: RawEdgeBridgeCore.targetInfo(tab) } });
    }
    for (const clientId of bridge.autoAttachClientIds()) {
      try {
        if (!bridge.shouldAutoAttach(clientId)) continue;
        await bridge.ensureAttached(tab.id, clientId, "auto");
        if (!bridge.shouldAutoAttach(clientId)) continue;
        post({
          kind: "browserEvent",
          clientId,
          method: "Target.attachedToTarget",
          params: {
            sessionId: RawEdgeBridgeCore.sessionIdFor(tab.id),
            targetInfo: { ...RawEdgeBridgeCore.targetInfo(tab), attached: true },
            waitingForDebugger: false,
          },
        });
      } catch (error) {
        // A departing/failing client must not skip the remaining subscribers.
        post({ kind: "bridgeWarning", message: String(error?.message ?? error) });
      }
    }
  } catch (error) {
    post({ kind: "bridgeWarning", message: String(error?.message ?? error) });
  } finally { browserEventOperations--; }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === "loading") bridge.noteNavigated(tabId);
  if (!bridge.shouldEmitTargetEvents()) return;
  post({ kind: "browserEvent", clientIds: bridge.discoverClientIds(), method: "Target.targetInfoChanged", params: { targetInfo: RawEdgeBridgeCore.targetInfo(tab) } });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  bridge.noteRemoved(tabId);
  if (!bridge.shouldEmitTargetEvents()) return;
  post({ kind: "browserEvent", clientIds: bridge.discoverClientIds(), method: "Target.targetDestroyed", params: { targetId: String(tabId) } });
});

chrome.downloads.onCreated.addListener((item) => {
  const clientIds = bridge.downloadClientIds();
  if (clientIds.length === 0) return;
  post({
    kind: "browserEvent",
    clientIds,
    method: "Browser.downloadWillBegin",
    params: {
      guid: String(item.id),
      url: item.url ?? "",
      suggestedFilename: (item.filename ?? "download").split(/[\\/]/).pop(),
    },
  });
});

chrome.downloads.onChanged.addListener(async (delta) => {
  if (!delta.state && !delta.bytesReceived && !delta.filename) return;
  const clientIds = bridge.downloadClientIds();
  if (clientIds.length === 0) return;
  try {
    const [item] = await chrome.downloads.search({ id: delta.id });
    if (!item) return;
    post({
      kind: "browserEvent",
      clientIds: clientIds.filter((id) => bridge.downloadClientIds().includes(id)),
      method: "Browser.downloadProgress",
      params: {
        guid: String(item.id),
        state: item.state === "complete" ? "completed" : item.state === "interrupted" ? "canceled" : "inProgress",
        receivedBytes: item.bytesReceived ?? 0,
        totalBytes: item.totalBytes ?? 0,
        filePath: item.filename,
      },
    });
  } catch (error) {
    post({ kind: "bridgeWarning", message: String(error?.message ?? error) });
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "raw-status") {
    sendResponse({
      connected: Boolean(nativePort),
      nativeConnected: Boolean(nativePort),
      helloSent,
      hostReady,
      debuggerReady: null,
      capabilities: [...hostCapabilities],
      bridgeEpoch: hostEpoch,
      maintenance: maintenanceRemaining() > 0,
      code: paused ? "PAUSED" : connectionCode,
      profileId: identity.profileId,
      profileAlias: identity.alias,
      controls: controlStatus(),
      paused,
      version: chrome.runtime.getManifest().version,
      protocolVersion: "1",
      browser: /Edg\//.test(navigator.userAgent) ? "Edge" : "Chrome",
    });
    return;
  }
  if (message?.type === "raw-set-alias") {
    if (Object.keys(message).some((key) => key !== "type" && key !== "alias") || typeof message.alias !== "string"
      || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(message.alias) || Array.from(message.alias.trim()).length > 32) {
      sendResponse({ ok: false, code: "INVALID_ALIAS", message: "Use up to 32 characters without control characters. Leave blank to clear." });
      return;
    }
    saveProfileAlias(message.alias.trim())
      .then(sendResponse)
      .catch(() => sendResponse({ ok: false, code: "STORAGE_UNAVAILABLE", unknown: true, message: "Alias saving could not be confirmed. Check extension storage and refresh before retrying." }));
    return true;
  }
  if (message?.type !== "raw-disconnect" && message?.type !== "raw-reconnect") return;
  paused = message.type === "raw-disconnect";
  if (paused) {
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
    connectionCode = "PAUSED";
    if (nativePort) dropPort(nativePort);
  } else if (bootstrapReady) connect();
  else void bootstrap();
  withDeadline(chrome.storage.local.set({ paused }), 2500, "pause storage timed out")
    .then(() => sendResponse({ ok: true, paused }))
    .catch(() => sendResponse({ ok: false, paused, code: "STORAGE_UNAVAILABLE" }));
  return true;
});

function bootstrap() {
  if (bootstrapInFlight) return bootstrapInFlight;
  bootstrapInFlight = restoreBootstrap().finally(() => { bootstrapInFlight = undefined; });
  return bootstrapInFlight;
}

async function restoreBootstrap() {
  bootstrapReady = false;
  try {
    const state = await withDeadline(chrome.storage.local.get({ paused: false }), 2500, "pause storage timed out");
    paused = state.paused === true;
    if (chrome.storage.session) {
      const stored = await withDeadline(chrome.storage.session.get([MAINTENANCE_STORAGE_KEY, SCOPED_CONTROLS_STORAGE_KEY]), 2500, "paused controls storage timed out");
      bridge.restoreControlState(stored[SCOPED_CONTROLS_STORAGE_KEY] ?? []);
      const hold = stored[MAINTENANCE_STORAGE_KEY];
      if (hold && Number.isFinite(hold.holdUntil) && hold.holdUntil > Date.now() && hold.holdUntil <= Date.now() + 10_000 &&
        hold.profileId === (await profileIdentity()).profileId) {
        maintenanceHold = hold;
        armMaintenanceExpiry();
      }
    }
    bootstrapReady = true;
    connectionCode = paused ? "PAUSED" : "CONNECTING";
    if (!paused) connect();
    else await profileIdentity();
  } catch {
    connectionCode = "STORAGE_UNAVAILABLE";
  }
}

chrome.runtime.onInstalled.addListener(bootstrap);
chrome.runtime.onStartup.addListener(bootstrap);
bootstrap();
