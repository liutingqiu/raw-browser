const strings = {
  en: {
    title: "Raw Browser Bridge", checking: "Checking connection…", retry: "Check again", save: "Save", saving: "Saving…",
    aliasLabel: "Profile alias", aliasHint: "Optional, stored only in this profile. Up to 32 characters; leave blank to clear.",
    scope: "Only this browser profile is affected. Resuming allows Raw to connect again; it does not restart an earlier task.",
    takeover: "Pause to release Raw control in this profile and take over manually. Tabs stay open. Already dispatched actions may have taken effect; inspect before retrying.",
    controlsHeading: "Current control", controlsChecking: "Checking control…", controlsUnknown: "Control state unavailable",
    controlsNone: "No attached control connections",
    controlsSummary: (clients, tabs) => clients + " control connection" + (clients === 1 ? "" : "s") + " · " + tabs + " attached tab" + (tabs === 1 ? "" : "s"),
    controlsClient: (id, tabs) => "Session " + id + " · " + tabs + " tab" + (tabs === 1 ? "" : "s"),
    controlsMore: (count) => count + " more connection" + (count === 1 ? "" : "s"),
    controlsHint: "Counts show attached control connections. One agent may use several connections. Agent names are not available from this protocol.",
    profile: (id) => "Profile " + id, profilePending: "Profile identity pending",
    version: (version, protocol) => "extension " + version + " · protocol " + protocol,
    paused: "Paused", pausedDetail: "Raw control is disconnected for this profile. Resume when you want to use it.",
    connecting: "Connecting to native host", connectingDetail: "If this persists, run raw doctor --json to check installation and profile connection.",
    storageUnavailable: "Extension storage unavailable", hostUnavailable: "Native host unavailable",
    unavailableDetail: "Run raw doctor --json to check installation and connection details, then retry the connection.",
    ready: "Ready", readyDetail: "Host and extension confirmed this profile. Debugger access is checked separately for each tab.",
    profileAttention: "Profile needs attention", profileDetail: "The profile identity could not be confirmed. Resume the connection and check raw doctor --json.",
    update: "Update required", updateDetail: "The host and extension do not share the required protocol or client isolation capability. Update both, then resume the connection.",
    waiting: "Waiting for host confirmation", preparing: "Preparing profile",
    waitingDetail: "The native channel is connected; readiness is not confirmed yet. If this persists, check raw doctor --json and update the host and extension together.",
    resume: "Resume connection", pause: "Pause and take over", failed: "Connection check failed",
    timeout: "Background response timed out. Check the extension and try again.",
    noResponse: "No background response. Reload the extension and try again.", checkFailed: "Check the extension and try again.",
    pauseFailed: "The connection state changed, but its pause preference could not be saved. Check extension storage before restarting the browser.",
    invalidAlias: "Use up to 32 characters without control characters. Leave blank to clear.",
    aliasFailed: "Alias saving could not be confirmed. Check extension storage and refresh before retrying.",
    aliasSaved: "Alias saved in this profile.", aliasCleared: "Alias cleared.",
  },
  zh: {
    title: "Raw 浏览器桥接", checking: "正在检查连接…", retry: "重新检查", save: "保存", saving: "正在保存…",
    aliasLabel: "配置档别名", aliasHint: "可选，仅保存在此配置档中。最多 32 个字符；留空可清除。",
    scope: "仅影响当前浏览器配置档。恢复连接后 Raw 可重新接入，不会自动重启之前的任务。",
    takeover: "暂停可释放当前配置档的 Raw 控制，方便你手动接管，标签页会保留。已发出的操作可能已经生效，请检查页面后再重试。",
    controlsHeading: "当前控制状态", controlsChecking: "正在检查控制状态…", controlsUnknown: "暂时无法确认控制状态",
    controlsNone: "当前没有已附加的控制连接",
    controlsSummary: (clients, tabs) => clients + " 个控制连接 · " + tabs + " 个受控标签页",
    controlsClient: (id, tabs) => "会话 " + id + " · " + tabs + " 个标签页",
    controlsMore: (count) => "另有 " + count + " 个连接",
    controlsHint: "仅统计已附加标签页的控制连接。一个 agent 可能使用多个连接，当前协议不提供 agent 名称。",
    profile: (id) => "配置档 " + id, profilePending: "等待配置档标识",
    version: (version, protocol) => "扩展 " + version + " · 协议 " + protocol,
    paused: "已暂停", pausedDetail: "当前配置档的 Raw 控制已断开，需要使用时可恢复连接。",
    connecting: "正在连接本机服务", connectingDetail: "若长时间无变化，请运行 raw doctor --json 检查安装与配置档连接。",
    storageUnavailable: "扩展存储不可用", hostUnavailable: "本机服务不可用",
    unavailableDetail: "请运行 raw doctor --json 查看安装与连接详情，再恢复连接。",
    ready: "已就绪", readyDetail: "本机服务与扩展已确认当前配置档。每个标签页的调试权限仍需单独检查。",
    profileAttention: "配置档需要检查", profileDetail: "未能确认配置档标识，请恢复连接并运行 raw doctor --json 检查。",
    update: "需要更新", updateDetail: "本机服务与扩展的协议或连接隔离能力不兼容。请同时更新两者，再恢复连接。",
    waiting: "等待本机服务确认", preparing: "正在准备配置档",
    waitingDetail: "本机通道已连接，但尚未确认就绪。若长时间无变化，请运行 raw doctor --json，并同时更新本机服务与扩展。",
    resume: "恢复连接", pause: "暂停并接管", failed: "连接检查失败",
    timeout: "后台响应超时，请检查扩展后重试。", noResponse: "未收到后台响应，请重新加载扩展后重试。", checkFailed: "请检查扩展后重试。",
    pauseFailed: "连接状态已改变，但未能保存暂停设置。重启浏览器前请检查扩展存储。",
    invalidAlias: "最多 32 个字符，不能包含控制字符。留空可清除。",
    aliasFailed: "未能确认别名已保存，请检查扩展存储，刷新后再重试。",
    aliasSaved: "别名已保存在当前配置档。", aliasCleared: "别名已清除。",
  },
};
let uiLanguage = "en";
try { uiLanguage = chrome.i18n?.getUILanguage?.() || "en"; } catch { /* use English when the browser API is unavailable */ }
const language = /^zh(?:-|_|$)/i.test(uiLanguage) ? "zh" : "en";
const t = (key, ...args) => typeof strings[language][key] === "function" ? strings[language][key](...args) : strings[language][key];
document.documentElement.lang = language === "zh" ? "zh-CN" : "en";
document.title = t("title");
for (const [id, key] of Object.entries({ title: "title", status: "checking", retry: "retry", "alias-label": "aliasLabel", "alias-hint": "aliasHint",
  "scope-note": "scope", "takeover-note": "takeover", "controls-heading": "controlsHeading", "controls-summary": "controlsChecking", "controls-hint": "controlsHint" })) {
  document.getElementById(id).textContent = t(key);
}
const statusEl = document.getElementById("status");
const detailEl = document.getElementById("detail");
const identityEl = document.getElementById("identity");
const noticeEl = document.getElementById("notice");
const toggleEl = document.getElementById("toggle");
const retryEl = document.getElementById("retry");
const controlSummary = document.getElementById("controls-summary");
const controlList = document.getElementById("controls-list");
const aliasForm = document.getElementById("alias-form");
const aliasInput = document.getElementById("alias");
const aliasSave = document.getElementById("alias-save");
const aliasError = document.getElementById("alias-error");
const aliasResult = document.getElementById("alias-result");
let stopped = false;
let checking = false;
let changing = false;
let savingAlias = false;
let aliasDirty = false;
let currentAlias = "";
let refreshTimer;
toggleEl.textContent = t("resume");

const publicError = (code) => Object.assign(new Error(code), { code });
const errorText = (error, fallback) => t(({ POPUP_TIMEOUT: "timeout", BACKGROUND_EMPTY: "noResponse", INVALID_ALIAS: "invalidAlias", STORAGE_UNAVAILABLE: "aliasFailed" })[error?.code] || fallback);
async function send(type, details = {}) {
  let timer;
  try {
    return await Promise.race([
      chrome.runtime.sendMessage({ type, ...details }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(publicError("POPUP_TIMEOUT")), 3000); }),
    ]);
  } finally { clearTimeout(timer); }
}

function renderControls(controls) {
  controlList.textContent = "";
  if (controls?.available !== true || !Number.isSafeInteger(controls.clientCount) || controls.clientCount < 0
    || !Number.isSafeInteger(controls.tabCount) || controls.tabCount < 0 || !Array.isArray(controls.clients)) {
    controlSummary.textContent = t("controlsUnknown");
    return;
  }
  controlSummary.textContent = controls.clientCount ? t("controlsSummary", controls.clientCount, controls.tabCount) : t("controlsNone");
  const entries = controls.clients.filter((client) => /^c[0-9a-z]{1,12}$/.test(client.sessionId)
    && Number.isSafeInteger(client.tabCount) && client.tabCount > 0).slice(0, 8);
  const lines = entries.map((client) => t("controlsClient", client.sessionId, client.tabCount));
  if (controls.clientCount > entries.length) lines.push(t("controlsMore", controls.clientCount - entries.length));
  controlList.textContent = lines.join("\n");
}

function render(status) {
  const connected = status.nativeConnected ?? status.connected;
  const profile = String(status.profileId || "");
  const alias = Array.from(String(status.profileAlias || "")).slice(0, 32).join("");
  currentAlias = alias;
  if (!aliasDirty && !savingAlias) aliasInput.value = alias;
  identityEl.textContent = [status.browser, alias || (profile ? t("profile", profile.slice(0, 8)) : t("profilePending"))].filter(Boolean).join(" · ");
  const version = t("version", status.version, status.protocolVersion);
  let heading, detail;
  if (status.paused) { heading = "paused"; detail = "pausedDetail"; }
  else if (!connected && ["STARTING", "CONNECTING"].includes(status.code)) { heading = "connecting"; detail = "connectingDetail"; }
  else if (!connected) { heading = status.code === "STORAGE_UNAVAILABLE" ? "storageUnavailable" : "hostUnavailable"; detail = "unavailableDetail"; }
  else if (status.hostReady === true) { heading = "ready"; detail = "readyDetail"; }
  else if (["PROFILE_UNRESOLVED", "PROFILE_MISMATCH", "HOST_IDENTITY_UNRESOLVED"].includes(status.code)) { heading = "profileAttention"; detail = "profileDetail"; }
  else if (status.hostReady === false) { heading = "update"; detail = "updateDetail"; }
  else { heading = status.helloSent ? "waiting" : "preparing"; detail = "waitingDetail"; }
  statusEl.textContent = t(heading);
  detailEl.textContent = t(detail) + "\n" + version;
  const reconnect = status.paused || !connected;
  toggleEl.textContent = t(reconnect ? "resume" : "pause");
  toggleEl.dataset.action = reconnect ? "raw-reconnect" : "raw-disconnect";
  renderControls(status.controls);
}

function disabled() {
  const busy = changing || checking || savingAlias;
  toggleEl.disabled = busy;
  retryEl.disabled = busy;
  aliasInput.disabled = changing || savingAlias;
  aliasSave.disabled = busy || !aliasDirty;
  aliasSave.textContent = t(savingAlias ? "saving" : "save");
  document.body.setAttribute("aria-busy", busy ? "true" : "false");
}

async function refresh() {
  if (stopped || checking || changing || savingAlias) return;
  clearTimeout(refreshTimer);
  checking = true;
  disabled();
  try {
    const status = await send("raw-status");
    if (stopped) return;
    if (!status || typeof status !== "object") throw publicError("BACKGROUND_EMPTY");
    render(status);
  } catch (error) {
    if (stopped) return;
    statusEl.textContent = t("failed");
    detailEl.textContent = errorText(error, "checkFailed");
    toggleEl.textContent = t("resume");
    toggleEl.dataset.action = "raw-reconnect";
    renderControls(null);
  } finally {
    checking = false;
    disabled();
    if (!stopped) refreshTimer = setTimeout(refresh, 2000);
  }
}

toggleEl.addEventListener("click", async () => {
  if (changing || checking || savingAlias || stopped) return;
  changing = true;
  clearTimeout(refreshTimer);
  noticeEl.textContent = "";
  disabled();
  try {
    const response = await send(toggleEl.dataset.action || "raw-reconnect");
    if (response?.ok !== true) throw publicError("PAUSE_PREFERENCE_FAILED");
  } catch (error) {
    if (!stopped) noticeEl.textContent = errorText(error, "pauseFailed");
  } finally {
    changing = false;
    disabled();
    await refresh();
  }
});
aliasInput.addEventListener("input", () => {
  aliasDirty = aliasInput.value !== currentAlias;
  aliasError.textContent = "";
  aliasResult.textContent = "";
  disabled();
});
aliasForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (stopped || checking || changing || savingAlias || !aliasDirty) return;
  savingAlias = true;
  clearTimeout(refreshTimer);
  aliasError.textContent = "";
  aliasResult.textContent = "";
  disabled();
  try {
    const response = await send("raw-set-alias", { alias: aliasInput.value });
    if (response?.ok !== true || typeof response.alias !== "string") throw publicError(response?.code || "ALIAS_SAVE_FAILED");
    if (stopped) return;
    currentAlias = response.alias;
    aliasInput.value = response.alias;
    aliasDirty = false;
    aliasResult.textContent = t(response.alias ? "aliasSaved" : "aliasCleared");
  } catch (error) {
    if (!stopped) aliasError.textContent = errorText(error, "aliasFailed");
  } finally {
    savingAlias = false;
    disabled();
    await refresh();
  }
});
retryEl.addEventListener("click", () => { noticeEl.textContent = ""; void refresh(); });
function stop() { stopped = true; clearTimeout(refreshTimer); }
window.addEventListener("pagehide", stop, { once: true });
window.addEventListener("unload", stop, { once: true });
void refresh();
