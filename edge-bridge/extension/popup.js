const statusEl = document.getElementById("status");
const detailEl = document.getElementById("detail");
const identityEl = document.getElementById("identity");
const noticeEl = document.getElementById("notice");
const toggleEl = document.getElementById("toggle");
const retryEl = document.getElementById("retry");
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

async function send(type, details = {}) {
  let timer;
  try {
    return await Promise.race([
      chrome.runtime.sendMessage({ type, ...details }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Background response timed out. Check the extension and try again.")), 3000); }),
    ]);
  } finally { clearTimeout(timer); }
}

function render(status) {
  const connected = status.nativeConnected ?? status.connected;
  const profile = String(status.profileId || "");
  const alias = Array.from(String(status.profileAlias || "")).slice(0, 32).join("");
  currentAlias = alias;
  if (!aliasDirty && !savingAlias) aliasInput.value = alias;
  identityEl.textContent = [status.browser, alias || (profile ? "Profile " + profile.slice(0, 8) : "Profile identity pending")].filter(Boolean).join(" · ");
  const version = "extension " + status.version + " · protocol " + status.protocolVersion;
  if (status.paused) {
    statusEl.textContent = "Paused";
    detailEl.textContent = "Raw control is disconnected for this profile. Reconnect when you want to use it.\n" + version;
  } else if (!connected && ["STARTING", "CONNECTING"].includes(status.code)) {
    statusEl.textContent = "Connecting to native host";
    detailEl.textContent = "If this persists, run raw doctor --json to check installation and profile connection.\n" + version;
  } else if (!connected) {
    statusEl.textContent = status.code === "STORAGE_UNAVAILABLE" ? "Extension storage unavailable" : "Native host unavailable";
    detailEl.textContent = "Run raw doctor --json to check installation and connection details, then retry the connection.\n" + version;
  } else if (status.hostReady === true) {
    statusEl.textContent = "Ready";
    detailEl.textContent = "Host and extension confirmed this profile. Debugger access is checked separately for each tab.\n" + version;
  } else if (status.code === "PROFILE_UNRESOLVED" || status.code === "PROFILE_MISMATCH" || status.code === "HOST_IDENTITY_UNRESOLVED") {
    statusEl.textContent = "Profile needs attention";
    detailEl.textContent = "The profile identity could not be confirmed. Reconnect and check raw doctor --json.\n" + version;
  } else if (status.hostReady === false) {
    statusEl.textContent = "Update required";
    detailEl.textContent = "The host and extension do not share the required protocol or client isolation capability. Update both, then reconnect.\n" + version;
  } else {
    statusEl.textContent = status.helloSent ? "Waiting for host confirmation" : "Preparing profile";
    detailEl.textContent = "The native channel is connected; readiness is not confirmed yet. If this persists, check raw doctor --json and update the host and extension together.\n" + version;
  }
  const reconnect = status.paused || !connected;
  toggleEl.textContent = reconnect ? "Reconnect" : "Disconnect";
  toggleEl.dataset.action = reconnect ? "raw-reconnect" : "raw-disconnect";
}

function disabled() {
  const busy = changing || checking || savingAlias;
  toggleEl.disabled = busy;
  retryEl.disabled = busy;
  aliasInput.disabled = changing || savingAlias;
  aliasSave.disabled = busy || !aliasDirty;
  aliasSave.textContent = savingAlias ? "Saving…" : "Save";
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
    if (!status || typeof status !== "object") throw new Error("No background response. Reload the extension and try again.");
    render(status);
  } catch (error) {
    if (stopped) return;
    statusEl.textContent = "Connection check failed";
    detailEl.textContent = String(error?.message || "Check the extension and try again.");
    toggleEl.textContent = "Reconnect";
    toggleEl.dataset.action = "raw-reconnect";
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
    if (response?.ok !== true) throw new Error("The connection state changed, but its pause preference could not be saved. Check extension storage before restarting the browser.");
  } catch (error) {
    noticeEl.textContent = String(error?.message || error);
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
    if (response?.ok !== true || typeof response.alias !== "string") {
      throw new Error(response?.message || "Alias saving could not be confirmed. Check extension storage and try again.");
    }
    if (stopped) return;
    currentAlias = response.alias;
    aliasInput.value = response.alias;
    aliasDirty = false;
    aliasResult.textContent = response.alias ? "Alias saved in this profile." : "Alias cleared.";
  } catch (error) {
    if (!stopped) aliasError.textContent = String(error?.message || error);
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
