const HOST = "com.raw.edge_bridge";
const KEEPALIVE_ALARM = "raw-bridge-keepalive";
importScripts("bridge-core.js");

let nativePort;
let reconnectTimer;
let reconnectDelay = 1000;
let paused = false;
let identityPromise;
const bridge = RawEdgeBridgeCore.createBridgeExecutor(chrome);

/** Stable per Chrome profile. chrome.storage.local is not shared across profiles. */
function profileIdentity() {
  identityPromise ??= (async () => {
    const stored = await chrome.storage.local.get({ profileId: "" });
    let profileId = stored.profileId;
    if (!profileId) {
      profileId = crypto.randomUUID();
      await chrome.storage.local.set({ profileId });
    }
    const email = await profileEmail();
    return { profileId, email };
  })().catch((error) => {
    identityPromise = undefined;
    throw error;
  });
  return identityPromise;
}

/** The signed-in address for this profile, used only to label the bridge. */
async function profileEmail() {
  const urls = [
    "https://accounts.google.com/ListAccounts?gpsia=1&source=ogb&json=standard",
    "https://mail.google.com/mail/u/0/feed/atom",
  ];
  for (const url of urls) {
    try {
      const response = await fetch(url, { credentials: "include" });
      if (!response.ok) continue;
      const text = (await response.text())
        .replace(/^\)\]\}'\s*/, "")
        .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
      const match = text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
      if (match) return match[0];
    } catch {
      /* try the next source */
    }
  }
  return "";
}

/**
 * Exactly one native port per service worker. A second connectNative call while
 * a port is still open starts a second host for this same profile, and that
 * host retires the previous one, so the two ends would kill each other.
 */
function post(message, sourcePort) {
  if (sourcePort && nativePort !== sourcePort) return;
  if (!nativePort) {
    scheduleReconnect();
    return;
  }
  try {
    nativePort.postMessage(message);
  } catch {
    const broken = nativePort;
    dropPort(broken);
    scheduleReconnect();
  }
}

function dropPort(port) {
  if (nativePort !== port) return;
  nativePort = undefined;
  // The departed host owned every client id from this native-port lifetime.
  void bridge.releaseAllClients().catch(() => {});
  try {
    port.disconnect();
  } catch {
    // already gone
  }
}

function scheduleReconnect() {
  if (paused || reconnectTimer) return;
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
  if (paused || nativePort) return;
  clearTimeout(reconnectTimer);
  reconnectTimer = undefined;
  let port;
  try {
    port = chrome.runtime.connectNative(HOST);
  } catch {
    scheduleReconnect();
    return;
  }
  nativePort = port;
  port.onMessage.addListener((message) => handleNativeMessage(message, port));
  port.onDisconnect.addListener(() => {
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
      post({
        kind: "hello",
        extensionId: chrome.runtime.id,
        version: chrome.runtime.getManifest().version,
        protocolVersion: "1",
        userAgent: navigator.userAgent,
        profileId: identity.profileId,
        email: identity.email,
      });
    })
    .catch((error) => {
      if (nativePort !== port) return;
      post({ kind: "bridgeWarning", message: `profileIdentity failed: ${String(error?.message ?? error)}` });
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
  if (message?.kind !== "request" || typeof message.requestId !== "string") return;
  try {
    const result = await bridge.execute(message);
    post({ kind: "response", requestId: message.requestId, ok: true, result: result ?? {} }, sourcePort);
    if (sourcePort !== nativePort) return;
    try {
      await emitLifecycleEvents(message, sourcePort);
    } catch (error) {
      post({ kind: "bridgeWarning", message: String(error?.message ?? error) });
    }
  } catch (error) {
    post({
      kind: "response",
      requestId: message.requestId,
      ok: false,
      error: String(error?.message ?? error),
    }, sourcePort);
  }
}

/**
 * Target discovery/auto-attach also apply to tabs that were already open when
 * the client asked. Real CDP delivers those as lifecycle events; without this
 * a browser-level client sees an empty target list until the next tab opens.
 */
async function emitLifecycleEvents(message, sourcePort) {
  const method = message.payload?.method;
  const params = message.payload?.params ?? {};
  const clientId = message.payload?.clientId ?? "legacy";
  if (method === "Target.setDiscoverTargets" && params.discover === true) {
    const tabs = await bridge.execute({ op: "listTabs", payload: { clientId } });
    for (const tab of tabs ?? []) {
      if (sourcePort !== nativePort || !bridge.shouldEmitTargetEvents(clientId)) return;
      post({ kind: "browserEvent", clientId, method: "Target.targetCreated", params: { targetInfo: RawEdgeBridgeCore.targetInfo(tab) } }, sourcePort);
    }
  }
  if (method === "Target.setAutoAttach" && params.autoAttach === true) {
    const tabs = await bridge.execute({ op: "listTabs", payload: { clientId } });
    for (const tab of tabs ?? []) {
      try {
        if (sourcePort !== nativePort || !bridge.shouldAutoAttach(clientId)) return;
        await bridge.ensureAttached(tab.id, clientId, "auto");
        if (sourcePort !== nativePort || !bridge.shouldAutoAttach(clientId)) return;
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
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === "loading") bridge.noteNavigated(tabId);
  if (!bridge.shouldEmitTargetEvents()) return;
  post({ kind: "browserEvent", clientIds: bridge.discoverClientIds(), method: "Target.targetInfoChanged", params: { targetInfo: RawEdgeBridgeCore.targetInfo(tab) } });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  bridge.noteDetached(tabId);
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
      paused,
      version: chrome.runtime.getManifest().version,
      protocolVersion: "1",
      browser: navigator.userAgent,
    });
    return;
  }
  if (message?.type === "raw-disconnect") {
    paused = true;
    chrome.storage.local.set({ paused: true });
    if (nativePort) dropPort(nativePort);
    sendResponse({ ok: true, paused });
    return;
  }
  if (message?.type === "raw-reconnect") {
    paused = false;
    chrome.storage.local.set({ paused: false });
    connect();
    sendResponse({ ok: true, paused });
  }
});

function bootstrap() {
  chrome.storage.local.get({ paused: false }, (state) => {
    paused = state.paused === true;
    if (!paused) connect();
  });
}

chrome.runtime.onInstalled.addListener(bootstrap);
chrome.runtime.onStartup.addListener(bootstrap);
bootstrap();
