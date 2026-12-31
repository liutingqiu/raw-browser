#!/usr/bin/env node
/**
 * MCP server for the Raw Browser Bridge.
 *
 * This is the long-lived MCP front end; the actual protocol work lives in
 * scripts/raw-bridge.mjs so the CLI, the MCP server and manual use all share
 * one implementation (including page-helpers locators and rich-text writes).
 *
 * Transport: newline-delimited JSON-RPC 2.0 over stdio. Nothing but protocol
 * messages is written to stdout; diagnostics go to stderr.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { runIsolatedPageScript } from "./page-script.mjs";
import { PAGE_OPERATIONS, PAGE_ALIASES, resolvePageOperation } from '../dist/page-operations.js';
import { rankTabCandidates } from '../dist/scene-state.js';
import { runSubprocess } from "./subprocess.mjs";
import { createCleanupQuarantine } from "./quarantine.mjs";
import { createTraceWriter, traceResultCode, consumeTraceDiagnostics } from "./trace.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

import { createBridgeClient, resolveBridgeConfig } from "../scripts/raw-bridge.mjs";
import {
  claimTab,
  defaultRegistryPath,
  forgetTab,
  groupOf,
  setTabGroup,
  ownedTabIds,
  ownerOf,
  ownerSessionOf,
  pruneRegistry,
  releaseTab,
  renameOwner,
  sanitizeLabel,
} from "../scripts/tab-owners.mjs";
import {
  accessFor,
  assertPermissionsHealthy,
  approveOrigin,
  defaultPermissionsPath,
  originFor,
} from "../scripts/permissions.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_TIMEOUT = Number(process.env.RAW_MCP_TIMEOUT_MS || 60_000);
const traceWriter = createTraceWriter(process.env.RAW_TRACE_FILE, { warn: (message) => process.stderr.write(message + "\n") });

function findCli() {
  if (process.env.RAW_CLI) return process.env.RAW_CLI;
  const rawHome = process.env.RAW_HOME || path.join(os.homedir(), ".raw");
  const candidates = [
    path.join(HERE, "..", "scripts", "raw-bridge.mjs"),
    path.join(HERE, "scripts", "raw-bridge.mjs"),
    path.join(rawHome, "mcp", "scripts", "raw-bridge.mjs"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

const RAW_CLI = findCli();
const BUILTIN_CLI = path.join(HERE, "..", "scripts", "raw-bridge.mjs");
function isBuiltinCli(cliPath) {
  try {
    return fs.realpathSync(cliPath) === fs.realpathSync(BUILTIN_CLI);
  } catch {
    return path.resolve(cliPath) === path.resolve(BUILTIN_CLI);
  }
}
const USE_IN_PROCESS_BRIDGE = process.env.RAW_MCP_SUBPROCESS !== "1" && isBuiltinCli(RAW_CLI);
const NODE = process.env.RAW_NODE || process.execPath;
const detectedBrowser = (process.env.RAW_BRIDGE_BROWSER || process.env.RAW_BROWSER_BRIDGE || "").toLowerCase();
let browser = detectedBrowser === "chrome" ? "chrome" : "edge";
const callContexts = new AsyncLocalStorage();
const targetStates = new Map();
const cleanupQuarantines = createCleanupQuarantine();
const CLEANUP_QUARANTINE = "PROCESS_CLEANUP_UNKNOWN: this target is quarantined because process cleanup could not be confirmed. Inspect and stop any remaining adapter processes before using it again. Restarting MCP alone does not confirm that those processes stopped.";
const inFlight = new Map();
// Only live requests are retained: queued cancellation needs no unbounded tombstones.
const requests = new Map();
const bridgeClient = isBuiltinCli(RAW_CLI)
  ? createBridgeClient({ browser, env: process.env, timeoutMs: DEFAULT_TIMEOUT, background: true })
  : null;

const MAX_IMAGE_BYTES = Number(process.env.RAW_MCP_MAX_IMAGE_BYTES || 8_000_000);
const LOCATOR_SCHEMA = {
  anyOf: [
    { type: 'string' }, { type: 'integer', minimum: 0 },
    { type: 'object', properties: {
      selector: { anyOf: [{ type: 'string' }, { type: 'integer', minimum: 0 }] },
      ref: { type: 'integer', minimum: 0 }, snapshotId: { type: 'string' },
      root: { type: 'string' }, exact: { type: 'boolean' }, nth: { type: 'integer', minimum: 0 }, strict: { type: 'boolean' },
    }, additionalProperties: false },
  ],
};

const tools = [
  {
    name: "raw_use",
    description: "Select which browser bridge to drive: edge or chrome.",
    inputSchema: {
      type: "object",
      properties: { browser: { type: "string", enum: ["edge", "chrome"] } },
      required: ["browser"],
      additionalProperties: false,
    },
  },
  {
    name: "raw_status",
    description: "Check that the selected browser bridge is alive and report bridge/extension versions.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "raw_tabs",
    description:
      "List open tabs with id, active flag, title, URL, owner, agent group, discarded/frozen/restricted metadata. Optional query/origin/windowId/group/includeDiscarded/includeRestricted/limit parameters return ranked read-only candidates without waking, attaching, or leaking query strings.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Optional title/path/id filter for read-only candidate ranking" },
        origin: { type: "string", description: "Optional exact origin filter" },
        windowId: { type: "integer", description: "Optional window id filter" },
        group: { type: "string", description: "Optional owner tab-group filter" },
        includeDiscarded: { type: "boolean", description: "Include discarded tabs in candidate list (default true, never wakes them)" },
        includeRestricted: { type: "boolean", description: "Include restricted browser tabs in candidate list (default true, flagged mayInspect=false)" },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Max ranked candidates to return (default 20)" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "raw_claim",
    description:
      "Claim a tab for this agent (opens one unless tabId is given). The tab joins the agent's Chrome tab group, named by the model (group, default label). The label is shown on the banner; other agents can only read the tab.",
    inputSchema: {
      type: "object",
      properties: {
        label: { type: "string", description: "Agent name shown on the tab (max 32 chars)" },
        group: { type: "string", description: "Tab-group name for this task (default: the label)" },
        tabId: { type: "string", description: "Existing tab to claim instead of opening one" },
        url: { type: "string", description: "URL for the new tab (default about:blank)" },
        force: { type: "boolean", description: "Take a tab controlled by another label" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "raw_approve",
    description:
      "Approve an origin the human has allowed. scope=session lasts for this process; scope=persistent writes ~/.raw/permissions.json.",
    inputSchema: {
      type: "object",
      properties: {
        origin: { type: "string", description: "Origin or URL, e.g. https://example.com" },
        scope: { type: "string", enum: ["session", "persistent"], description: "session = this process, persistent = saved" },
      },
      required: ["origin"],
      additionalProperties: false,
    },
  },
  {
    name: "raw_release",
    description: "Release a claimed tab back to the pool without closing it.",
    inputSchema: {
      type: "object",
      properties: { tabId: { type: "string", description: "Tab to release (defaults to your current tab)" } },
      additionalProperties: false,
    },
  },
  {
    name: "raw_close",
    description:
      "Close a tab and release it. Close tabs you no longer need as soon as a step is done; raw_group with close:true cleans up a whole task group. Closing another agent's tab needs force.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "string", description: "Tab to close (defaults to your current tab)" },
        force: { type: "boolean", description: "Close a tab that belongs to another agent" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "raw_new",
    description:
      "Open a new tab at a URL, wait for it to load, claim it and add it to this agent's task group.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "URL to open" },
        group: { type: "string", description: "Task group to join (default: the current group)" },
      },
      required: ["url"],
      additionalProperties: false,
    },
  },
  {
    name: "raw_goto",
    description: "Navigate an existing tab (or the current tab) to a URL and wait for load.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string" },
        tabId: { type: "string", description: "Optional tab id; defaults to the current tab" },
      },
      required: ["url"],
      additionalProperties: false,
    },
  },
  {
    name: "raw_text",
    description: "Read visible text from a tab, optionally for a selector.",
    inputSchema: {
      type: "object",
      properties: {
        selector: { ...LOCATOR_SCHEMA, description: "Optional locator or scoped snapshot reference" },
        tabId: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "raw_html",
    description: "Read HTML from a tab, optionally for a selector.",
    inputSchema: {
      type: "object",
      properties: {
        selector: { ...LOCATOR_SCHEMA, description: "Optional locator" },
        tabId: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "raw_eval",
    description: "Evaluate a JavaScript expression in a tab and return the value as JSON. Top-level await is allowed.",
    inputSchema: {
      type: "object",
      properties: {
        expression: { type: "string" },
        tabId: { type: "string", description: "Optional tab id; defaults to the current tab" },
      },
      required: ["expression"],
      additionalProperties: false,
    },
  },
  {
    name: "raw_snapshot",
    description: "Return a numbered interactive-element snapshot plus page text. Indices work with #N locators.",
    inputSchema: {
      type: "object",
      properties: { tabId: { type: "string" }, scope: {type: 'string', enum: ['full', 'viewport']}, root: {type: 'string'}, max: {type: 'integer', minimum: 1, maximum: 2000} },
      additionalProperties: false,
    },
  },
  {
    name: "raw_click",
    description: "Wait for a unique actionable locator and click it once using real mouse input.",
    inputSchema: {
      type: "object",
      properties: {
        selector: { ...LOCATOR_SCHEMA, description: "CSS, XPath, text=, role=, #index, or scoped snapshot reference" },
        options: {type: 'object', properties: {timeoutMs: {type: 'number'}, strict: {type: 'boolean'}}, additionalProperties: false},
        tabId: { type: "string" },
      },
      required: ["selector"],
      additionalProperties: false,
    },
  },
  {
    name: "raw_fill",
    description: "Write into an input, textarea, contenteditable, Monaco or CodeMirror field.",
    inputSchema: {
      type: "object",
      properties: {
        selector: LOCATOR_SCHEMA,
        value: { type: "string" },
        tabId: { type: "string" },
      },
      required: ["selector", "value"],
      additionalProperties: false,
    },
  },
  {
    name: "raw_press",
    description: "Press a key or chord in the tab (Enter, Tab, Escape, Control+a).",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Key name or chord, e.g. Enter or Control+a" },
        tabId: { type: "string" },
      },
      required: ["key"],
      additionalProperties: false,
    },
  },
  {
    name: "raw_scroll",
    description: "Scroll the page and return the new scrollY.",
    inputSchema: {
      type: "object",
      properties: {
        dy: { type: "number", description: "Pixels to scroll (default 800)" },
        tabId: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "raw_select",
    description: "Choose an option in a <select> by value or label.",
    inputSchema: {
      type: "object",
      properties: {
        selector: LOCATOR_SCHEMA,
        value: { type: "string", description: "Option value or visible label" },
        tabId: { type: "string" },
      },
      required: ["selector", "value"],
      additionalProperties: false,
    },
  },
  {
    name: "raw_wait",
    description: "Wait until a selector reaches attached/visible/hidden/detached.",
    inputSchema: {
      type: "object",
      properties: {
        selector: LOCATOR_SCHEMA,
        state: { type: "string", enum: ["attached", "visible", "hidden", "detached"] },
        timeoutMs: { type: "number", description: "Default 15000, max 120000" },
        tabId: { type: "string" },
      },
      required: ["selector"],
      additionalProperties: false,
    },
  },
  {
    name: "raw_clone",
    description:
      "Copy a tab (URL and scroll position) into a new tab this agent owns. Use it to act on someone else's page without touching theirs.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "string", description: "Tab to copy (default: your current tab)" },
        url: { type: "string", description: "Copy this URL instead of reading the tab" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "raw_group",
    description:
      "Manage this agent's tab group: regroup its tabs under a task name, ungroup them, or close the whole group when the task is done.",
    inputSchema: {
      type: "object",
      properties: {
        group: { type: "string", description: "Task-group name (default: the current group)" },
        color: { type: "string", description: "blue, green, red, yellow, purple, cyan, orange, pink or grey" },
        close: { type: "boolean", description: "Close every tab in the group and release them" },
        ungroup: { type: "boolean", description: "Remove the tab group decoration but keep the tabs" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "raw_run",
    description:
      "Run a JavaScript snippet with a page bound to this agent's tab: page.goto/click/fill/press/scroll/select/text/html/eval/snapshot/screenshot/waitFor, plus sleep and console. Bundled managedDraft v1 requires a paired site, explicit scope and proof. Never retry an unknown save.",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string", description: "Async function body; use page, sleep, console" },
        timeoutMs: { type: "number", description: "Default 120000, max 600000" },
        tabId: { type: "string" },
      },
      required: ["code"],
      additionalProperties: false,
    },
  },
  {
    name: "raw_visit",
    description: "Open a URL in a temporary tab, wait for load, evaluate an optional expression, then close the tab.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string" },
        expression: { type: "string", description: "Optional expression to evaluate after load" },
        waitMs: { type: "number", description: "Navigation timeout in milliseconds (default 15000)" },
      },
      required: ["url"],
      additionalProperties: false,
    },
  },
  {
    name: "raw_screenshot",
    description: "Capture a PNG of a tab and return it as an image plus its saved path.",
    inputSchema: {
      type: "object",
      properties: {
        out: { type: "string", description: "Optional output path" },
        tabId: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "raw_cookies",
    description: "List cookies for a domain (values included). Treat the output as a secret.",
    inputSchema: {
      type: "object",
      properties: {
        domain: { type: "string" },
        tabId: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "raw_frames",
    description: "List frames in a tab, including cross-origin iframes.",
    inputSchema: {
      type: "object",
      properties: { tabId: { type: "string" } },
      additionalProperties: false,
    },
  },
  {
    name: "raw_call",
    description: "Escape hatch: call any Raw.* or browser-level CDP method with JSON params.",
    inputSchema: {
      type: "object",
      properties: {
        method: { type: "string" },
        params: { type: "object" },
      },
      required: ["method"],
      additionalProperties: false,
    },
  },
];

function bridgeArgs() {
  return selectedBrowser() === "chrome" ? ["--chrome"] : [];
}

function registerCancel(requestId, cancelFn) {
  if (requestId === undefined) return () => {};
  if (requests.get(requestId)?.cancelled) {
    cancelFn();
    return () => {};
  }
  let set = inFlight.get(requestId);
  if (!set) inFlight.set(requestId, (set = new Set()));
  set.add(cancelFn);
  return () => {
    set.delete(cancelFn);
    if (set.size === 0 && inFlight.get(requestId) === set) inFlight.delete(requestId);
  };
}

function runRawSubprocess(argv, timeoutMs = DEFAULT_TIMEOUT, requestId, externalSignal) {
  const request = requests.get(requestId);
  const pending = request ? (request.subprocesses ??= new Set()) : null;
  const result = dispatchRawSubprocess(argv, timeoutMs, requestId, externalSignal);
  pending?.add(result);
  void result.finally(() => pending?.delete(result)).catch(() => {});
  return result;
}

async function dispatchRawSubprocess(argv, timeoutMs = DEFAULT_TIMEOUT, requestId, externalSignal) {
  const trace = callContexts.getStore()?.trace;
  const controller = new AbortController();
  const abort = () => controller.abort();
  const unregister = registerCancel(requestId, abort);
  externalSignal?.addEventListener("abort", abort, { once: true });
  if (externalSignal?.aborted) abort();
  try {
    const result = await runSubprocess(NODE, [RAW_CLI, ...bridgeArgs(), ...argv.map((arg) => arg && typeof arg === 'object' ? JSON.stringify(arg) : String(arg))], {
      timeoutMs, signal: controller.signal,
      env: { ...process.env, RAW_BRIDGE_BROWSER: selectedBrowser(), RAW_OWNER_LABEL: ownerLabel, RAW_TAB_BACKGROUND: "1",
        ...(isBuiltinCli(RAW_CLI) ? { RAW_MCP_TARGET_JSON: JSON.stringify(callContexts.getStore()?.target),
          RAW_MCP_TRACE_ID: trace?.id || "", RAW_MCP_TRACE_TIMINGS: trace?.timings ? "1" : "0" } : {}) },
    });
    if (isBuiltinCli(RAW_CLI)) result.stderr = consumeTraceDiagnostics(result.stderr, trace);
    if (result.cleanupUnknown) {
      const context = callContexts.getStore();
      result.quarantinePersisted = cleanupQuarantines.mark(cleanupNamespace(context?.target)).persisted;
      if (context?.state) context.state.quarantined = true;
    }
    if (result.reason || result.error) {
      const status = result.reason === "timeout" ? `DEADLINE_EXCEEDED: raw command timed out after ${timeoutMs}ms`
        : result.reason === "cancelled" ? "CANCELLED: raw command cancelled" : String(result.error);
      const cleanup = result.cleanupUnknown ? `
${CLEANUP_QUARANTINE}` + (result.quarantinePersisted === false ? "\nQUARANTINE_STORAGE_FAILED: the persistent marker could not be written. This MCP remains blocked; do not rely on restarting it to make remaining processes safe." : "") : "";
      const effects = result.started ? `
SIDE_EFFECT_UNKNOWN: the command may already have acted; inspect before retrying. Cancellation does not undo website actions.` : "";
      return { ok: false, text: status + cleanup + effects };
    }
    const raw = (result.stdout || result.stderr || `raw exited with code ${result.code}`).trim();
    let value;
    try { value = JSON.parse(raw); } catch { value = raw; }
    return { ok: result.code === 0, value, text: raw };
  } finally {
    unregister();
    externalSignal?.removeEventListener("abort", abort);
  }
}

async function runRaw(argv, timeoutMs = DEFAULT_TIMEOUT, requestId, externalSignal) {
  const trace = callContexts.getStore()?.trace;
  const started = performance.now();
  trace?.event("transport-start");
  const result = await dispatchRaw(argv, timeoutMs, requestId, externalSignal);
  trace?.event("transport-end", { durationMs: performance.now() - started, code: traceResultCode(result.text, !result.ok),
    sideEffectUnknown: String(result.text).includes("SIDE_EFFECT_UNKNOWN") });
  return result;
}

function bridgeTraceOptions(trace = callContexts.getStore()?.trace) {
  return trace?.id ? { id: trace.id, timings: trace.timings, onLayer: (fields) => trace.layer(fields) } : undefined;
}

async function dispatchRaw(argv, timeoutMs = DEFAULT_TIMEOUT, requestId, externalSignal) {
  if (cleanupQuarantines.check(cleanupNamespace(callContexts.getStore()?.target)).blocked) {
    return { ok: false, text: CLEANUP_QUARANTINE };
  }
  if (requests.get(requestId)?.cancelled || externalSignal?.aborted) {
    return { ok: false, text: "raw command cancelled before dispatch" };
  }
  if (!USE_IN_PROCESS_BRIDGE || !bridgeClient) {
    return await runRawSubprocess(argv, timeoutMs, requestId, externalSignal);
  }
  if (externalSignal?.aborted) {
    return { ok: false, text: "raw command cancelled" };
  }
  const controller = new AbortController();
  const abort = () => {
    if (!controller.signal.aborted) controller.abort();
  };
  const unregister = registerCancel(requestId, abort);
  if (externalSignal) externalSignal.addEventListener("abort", abort, { once: true });
  try {
    return await bridgeClient.run(argv, {
      browser: selectedBrowser(),
      target: callContexts.getStore()?.target,
      timeoutMs,
      signal: controller.signal,
      background: true,
      trace: bridgeTraceOptions(),
    });
  } finally {
    unregister();
    if (externalSignal) externalSignal.removeEventListener("abort", abort);
  }
}

function asText(value, max = 20_000) {
  if (value === undefined || value === null) return "";
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return text.length > max ? `${text.slice(0, max)}\n... [${text.length - max} chars omitted]` : text;
}

function succeeded(result) {
  return result.ok || (result.value && typeof result.value === "object" && !result.value.error);
}

/** A registry is valid only for one profile and host lifetime. */
function registryFile() {
  const { target } = callContexts.getStore();
  const override = process.env.RAW_TAB_OWNERS_FILE;
  const dir = path.dirname(override || defaultRegistryPath());
  if (target.profileId || target.bridgeEpoch) {
    const identity = crypto.createHash("sha256").update(targetKey(target)).digest("hex").slice(0, 24);
    return override ? override + '.' + identity + '.json'
      : path.join(dir, 'tab-owners-' + target.browser + '-' + identity + '.json');
  }
  if (override) return override;
  const defaultPort = target.browser === "chrome" ? 9334 : 9333;
  const suffix = target.port && target.port !== defaultPort ? '-' + target.port : '';
  return path.join(dir, 'tab-owners-' + target.browser + suffix + '.json');
}
function targetKey(target) {
  return JSON.stringify([target.browser, target.port ?? "", target.profileId ?? "", target.bridgeEpoch ?? ""]);
}
function cleanupNamespace(target) {
  // External adapters own their routing; no browser/profile claim from one is
  // sufficient to prove that a surviving process cannot reach another target.
  if (!bridgeClient) return "external-adapter";
  return target?.profileId ? JSON.stringify([target.browser, target.profileId]) : "unverified-target";
}
function sessionState() { return callContexts.getStore().state; }
function selectedBrowser() { return callContexts.getStore()?.target.browser ?? browser; }
async function prepareCallContext(name, args, requestId) {
  const wanted = name === "raw_use" && ["edge", "chrome"].includes(String(args.browser).toLowerCase())
    ? String(args.browser).toLowerCase() : browser;
  const needsBridge = name !== "raw_approve" && tools.some((tool) => tool.name === name) &&
    (name !== "raw_use" || ["edge", "chrome"].includes(String(args.browser).toLowerCase()));
  const quarantineStatus = cleanupQuarantines.status();
  if (quarantineStatus.fault && needsBridge && name !== "raw_status") throw new Error(CLEANUP_QUARANTINE + " Quarantine record is invalid or unreadable.");
  let target;
  if (quarantineStatus.fault && name === "raw_status") {
    target = Object.freeze({ browser: wanted, port: null });
  } else if (bridgeClient && needsBridge) {
    const controller = new AbortController();
    const unregister = registerCancel(requestId, () => controller.abort());
    try {
      target = await bridgeClient.resolveTarget({ browser: wanted, signal: controller.signal, trace: bridgeTraceOptions(requests.get(requestId)?.trace) });
    } finally { unregister(); }
  } else {
    // External CLI adapters own their routing. Keep the compatibility namespace.
    const rawHome = process.env.RAW_HOME || path.join(os.homedir(), ".raw");
    const configPath = process.env.RAW_BRIDGE_CONFIG || path.join(rawHome, wanted + '-bridge.json');
    target = Object.freeze(needsBridge && fs.existsSync(configPath) ? resolveBridgeConfig({ browser: wanted, env: process.env })
      : { browser: wanted, port: Number(process.env.RAW_BROWSER_PORT) || null });
  }
  const key = targetKey(target);
  let state = targetStates.get(key);
  if (!state) {
    state = { currentTabId: null, sessionTabs: new Set(),
      currentGroup: process.env.RAW_TAB_GROUP ? sanitizeLabel(process.env.RAW_TAB_GROUP) : "",
      tabGroupCache: new Map(), groupIdByName: new Map(), drafts: new Map(), quarantined: false };
    targetStates.set(key, state);
  }
  state.quarantined = cleanupQuarantines.check(cleanupNamespace(target)).blocked;
  if (state.quarantined && needsBridge && name !== "raw_status") throw new Error(CLEANUP_QUARANTINE);
  return { target, key, state, needsBridge };
}
const PROCESS_DEFAULT_OWNER = sanitizeLabel(`agent-${process.pid}-${crypto.randomBytes(2).toString("hex")}`);
const SESSION_ID = crypto.randomUUID();
const DEFAULT_OWNER = process.env.RAW_OWNER_LABEL
  ? sanitizeLabel(process.env.RAW_OWNER_LABEL)
  : PROCESS_DEFAULT_OWNER;
let ownerLabel = process.env.RAW_OWNER_LABEL ? sanitizeLabel(process.env.RAW_OWNER_LABEL) : "";
function ensureOwner() {
  if (!ownerLabel) ownerLabel = DEFAULT_OWNER;
  return ownerLabel;
}

function ownedTabs() {
  return ownedTabIds(ownerLabel, { file: registryFile(), sessionId: SESSION_ID });
}

/** A note for actions that reach into another agent's tab (cooperation, not a refusal). */
function withNote(text, tabId) {
  return `${text}${ownershipNote(tabId)}`;
}

function ownershipNote(tabId) {
  const id = String(tabId);
  const owner = ownerOf(id, { file: registryFile() });
  if (!owner || ownerSessionOf(id, { file: registryFile() }) === SESSION_ID) return "";
  return `\n[note: tab ${id} belongs to "${owner}"]`;
}

/**
 * Explicit tab ids are always allowed — agents cooperate. Only the implicit
 * target is restricted to tabs this agent owns, so nothing silently lands on
 * the human's or another agent's page.
 */
function targetTab(explicit) {
  if (explicit !== undefined && explicit !== null && explicit !== "") return String(explicit);
  const owned = ownedTabs();
  if (sessionState().currentTabId && owned.includes(sessionState().currentTabId)) return sessionState().currentTabId;
  if (owned.length > 0) return owned[0];
  throw new Error(
    `you have no claimed tab; call raw_claim { "label": "your-agent-name" } to open one, ` +
      `or pass an explicit tabId`,
  );
}

/** Closing another agent's tab is destructive: require an explicit force. */
function assertClosable(tabId, force) {
  const id = String(tabId);
  const owner = ownerOf(id, { file: registryFile() });
  if (owner && ownerSessionOf(id, { file: registryFile() }) !== SESSION_ID && force !== true) {
    throw new Error(`tab ${id} belongs to "${owner}"; pass "force": true to close it anyway`);
  }
  return id;
}

/** Foreign tabs are read-only; to act on one, clone it first. */
function assertWritable(tabId) {
  const id = String(tabId);
  const owner = ownerOf(id, { file: registryFile() });
  if (owner && ownerSessionOf(id, { file: registryFile() }) !== SESSION_ID) {
    throw new Error(
      `tab ${id} belongs to "${owner}" and is read-only for other agents; ` +
        `call raw_clone { "tabId": "${id}" } to work on your own copy`,
    );
  }
  return id;
}

const GROUP_COLORS = ["blue", "green", "red", "yellow", "purple", "cyan", "orange", "pink", "grey"];
function groupColor(label) {
  let hash = 0;
  for (const ch of String(label)) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
  return GROUP_COLORS[hash % GROUP_COLORS.length];
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("raw command cancelled"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("raw command cancelled"));
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(0, ms));
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function waitForSelector(tabId, selector, { state = "visible", timeoutMs = 15_000, requestId, signal } = {}) {
  const deadline = Date.now() + Math.max(100, Math.min(Number(timeoutMs) || 15_000, 120_000));
  const expression =
    `(() => { const sel = ${JSON.stringify(selector)}; const state = ${JSON.stringify(String(state))};` +
    ` const el = (window.__mai && window.__mai.find) ? window.__mai.find(sel) : document.querySelector(sel);` +
    ` const visible = (node) => { if (!node) return false; const r = node.getBoundingClientRect();` +
    ` if (r.width < 1 || r.height < 1) return false; const s = getComputedStyle(node);` +
    ` return s.visibility !== "hidden" && s.display !== "none" && Number(s.opacity) !== 0; };` +
    ` if (state === "attached") return !!el; if (state === "detached") return !el;` +
    ` if (state === "hidden") return !el || !visible(el); return !!el && visible(el); })()`;
  let delay = 25;
  for (;;) {
    if (signal?.aborted) throw new Error("raw command cancelled");
    const remaining = Math.max(50, deadline - Date.now());
    const result = await runRaw(["eval", String(tabId), expression], Math.min(15_000, remaining), requestId, signal);
    if (signal?.aborted) throw new Error("raw command cancelled");
    if (!result.ok) throw new Error(asText(result.value ?? result.text));
    if (result.value === true) return `selector ${JSON.stringify(selector)} is ${state}`;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${selector} to be ${state}`);
    await sleepAbortable(Math.min(delay, Math.max(1, deadline - Date.now())), signal);
    delay = Math.min(150, delay * 2);
  }
}

/** Code-as-action: one snippet, many bridge steps, still bound to our own tab. */
async function runPageScript(code, tabId, timeoutMs = 120_000, requestId) {
  const boundedTimeout = Math.max(100, Math.min(Number(timeoutMs) || 120_000, 600_000));
  const deadline = Date.now() + boundedTimeout;
  const controller = new AbortController();
  const unregister = registerCancel(requestId, () => controller.abort());
  const context = callContexts.getStore();
  let mayHaveEffects = false;
  const bridge = async (argv, signal, ms = DEFAULT_TIMEOUT) => {
    if (controller.signal.aborted || signal.aborted) throw new Error("raw_run cancelled before dispatch");
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("raw_run exceeded " + boundedTimeout + "ms");
    if (!["url", "title", "text", "html", "snapshot", "screenshot"].includes(argv[0])) mayHaveEffects = true;
    const result = await runRaw(argv, Math.min(ms, remaining), requestId, signal);
    if (!result.ok) throw new Error(asText(result.value ?? result.text));
    return result.value;
  };
  const methods = {
    url: (_, signal) => bridge(["url", tabId], signal),
    title: (_, signal) => bridge(["title", tabId], signal),
    text: ([selector], signal) => bridge(selector ? ["text", tabId, String(selector)] : ["text", tabId], signal),
    html: ([selector], signal) => bridge(selector ? ["html", tabId, String(selector)] : ["html", tabId], signal),
    eval: ([expression], signal) => bridge(["eval", tabId, String(expression)], signal),
    snapshot: (_, signal) => bridge(["snapshot", tabId], signal),
    goto: ([url], signal) => {
      checkOrigin(url);
      return bridge(["goto", tabId, String(url)], signal, 90_000);
    },
    click: ([selector], signal) => bridge(["click", tabId, String(selector)], signal),
    fill: ([selector, value], signal) => bridge(["fill", tabId, String(selector), String(value)], signal),
    press: ([key], signal) => bridge(["press", tabId, String(key)], signal),
    scroll: ([dy = 800], signal) => bridge(["scroll", tabId, String(dy)], signal),
    select: ([selector, value], signal) => bridge(["select", tabId, String(selector), String(value)], signal),
    screenshot: ([out], signal) => bridge(out ? ["screenshot", tabId, String(out)] : ["screenshot", tabId], signal),
    waitFor: ([selector, opts], signal) => waitForSelector(tabId, selector,
      { ...(opts ?? {}), timeoutMs: Math.min(Number(opts?.timeoutMs) || 15_000, Math.max(1, deadline - Date.now())), requestId, signal }),
  };
  // The bundled transport shares PageHandle's maintained operations with CLI
  // scripts. External CLI adapters keep their existing, explicitly smaller API.
  for (const name of [...Object.keys(PAGE_OPERATIONS), ...Object.keys(PAGE_ALIASES)]) {
    if (!USE_IN_PROCESS_BRIDGE && Object.hasOwn(methods, name)) continue;
    methods[name] = async (args, signal) => {
      if (!USE_IN_PROCESS_BRIDGE) throw new Error('PAGE_METHOD_UNSUPPORTED: this operation requires the bundled in-process bridge');
      assertWritable(tabId);
      const operation = resolvePageOperation(name);
      if (operation === 'goto') checkOrigin(args[0]);
      if (operation === 'perform' && args[0]?.type === 'goto') checkOrigin(args[0].url);
      let draft;
      if (operation === 'managedDraft') {
        const request = args[0], contexts = context.state.drafts;
        for (const [id, record] of contexts) if (record.until <= performance.now()) contexts.delete(id);
        if (request?.version !== 1) throw new Error('DRAFT_UNSUPPORTED_VERSION: managed draft v1 is required');
        if (request.step === 'bind' || request.step === 'reconcile') {
          if (typeof request.spec?.origin !== 'string') throw new Error('DRAFT_INVALID_REQUEST: an origin is required');
          draft = { tabId, origin:request.spec.origin };
        } else {
          draft = contexts.get(request.contextId);
          if (!draft || draft.tabId !== tabId) throw new Error('DRAFT_CONTEXT_INVALID: observe this tab again');
        }
        // Re-read the policy on every step, including across raw_run calls.
        // Releasing a handle only clears the extension's own resources.
        if (request.step !== 'release') checkOrigin(draft.origin);
      }
      if (PAGE_OPERATIONS[operation] !== 'read' && (!draft || ['prepare','commit'].includes(args[0].step))) mayHaveEffects = true;
      const remaining = deadline - Date.now();
      if (remaining <= 0 || controller.signal.aborted || signal.aborted) throw new Error('raw_run cancelled or deadline exceeded before page operation');
      const result = await runRaw(['page-api', tabId, operation, args], remaining, requestId, signal);
      if (!result.ok) throw new Error(asText(result.value ?? result.text));
      if (draft) {
        if (args[0].step === 'bind' && result.value?.contextId) {
          context.state.drafts.set(result.value.contextId, {...draft, until:performance.now()+(args[0].spec.ttlMs ?? 30_000)});
        } else if (!result.value?.contextId || (args[0].step === 'release' && result.value.control === 'released')) {
          context.state.drafts.delete(args[0].contextId);
        }
      }
      return result.value;
    };
  }
  for (const [name, method] of Object.entries(methods)) {
    methods[name] = (args, signal) => callContexts.run(context, () => method(args, signal));
  }
  try {
    return await runIsolatedPageScript(code, { tabId, methods, timeoutMs: boundedTimeout, signal: controller.signal });
  } catch (error) {
    if (mayHaveEffects) error.message += "\nSIDE_EFFECT_UNKNOWN: earlier actions may have taken effect; inspect the page before retrying. Cancellation does not undo website actions.";
    throw error;
  } finally {
    // Worker termination aborts parent RPC, but external CLI termination has
    // its own short grace period. Keep this tab's scheduler slot until those
    // processes close; otherwise a timed-out script could act after its reply.
    await Promise.allSettled([...(requests.get(requestId)?.subprocesses ?? [])]);
    unregister();
  }
}

const PERMISSIONS_FILE = process.env.RAW_PERMISSIONS_FILE || defaultPermissionsPath();
const sessionOrigins = new Set();

/** Refuse or question a navigation before it reaches the human's profile. */
function checkOrigin(url) {
  const decision = accessFor(url, { file: PERMISSIONS_FILE });
  if (!decision.origin) return decision;
  if (decision.decision === "deny") {
    throw new Error(`origin ${decision.origin} is blocked by ${PERMISSIONS_FILE}`);
  }
  if (sessionOrigins.has(decision.origin)) return { ...decision, decision: "allow", source: "session" };
  if (decision.decision === "ask") {
    throw new Error(
      `origin ${decision.origin} is not approved; ask the user, then call ` +
        `raw_approve { "origin": "${decision.origin}", "scope": "session" }`,
    );
  }
  return decision;
}

/** Paint the owner label where the extension overlay reads it. */
async function stampOwner(tabId, label, requestId) {
  const expression =
    `(window.__rawOwner = { label: ${JSON.stringify(label)} }, ` +
    `document.documentElement && document.documentElement.setAttribute("data-raw-owner", ${JSON.stringify(label)}), "ok")`;
  await runRaw(["eval", String(tabId), expression], 15_000, requestId).catch(() => {});
}

/**
 * Short-TTL, window-scoped in-memory tab group cache: avoids redundant
 * `Raw.findGroup` round-trips for same-window grouping while staying truthful
 * against external Chrome UI or cross-session changes.
 */
const GROUP_CACHE_TTL_MS = Number(process.env.RAW_MCP_GROUP_CACHE_TTL_MS ?? 5_000);

function groupWindowKey(windowId, groupName) {
  return `${windowId}|${groupName}`;
}

function getCachedTabGroup(tabId) {
  const id = String(tabId);
  const entry = sessionState().tabGroupCache.get(id);
  if (!entry) return null;
  if (Date.now() - entry.at >= GROUP_CACHE_TTL_MS) {
    sessionState().tabGroupCache.delete(id);
    return null;
  }
  return entry;
}

function getCachedGroupId(windowId, groupName) {
  if (!Number.isFinite(Number(windowId)) || !groupName) return null;
  const key = groupWindowKey(Number(windowId), groupName);
  const entry = sessionState().groupIdByName.get(key);
  if (!entry) return null;
  if (Date.now() - entry.at >= GROUP_CACHE_TTL_MS) {
    sessionState().groupIdByName.delete(key);
    return null;
  }
  return entry;
}

function deleteGroupNameEntries(groupName, windowId = null) {
  for (const [key, entry] of [...sessionState().groupIdByName.entries()]) {
    if (entry.groupName === groupName && (windowId === null || entry.windowId === windowId)) {
      sessionState().groupIdByName.delete(key);
    }
  }
}

function recordTabGroup(tabId, groupName, groupId, windowId = null) {
  const id = String(tabId);
  const gid = Number(groupId);
  if (!Number.isInteger(gid) || gid <= 0) return;
  const winId = Number.isFinite(Number(windowId)) ? Number(windowId) : null;
  const now = Date.now();
  sessionState().tabGroupCache.set(id, { groupName, groupId: gid, windowId: winId, at: now });
  if (groupName && winId !== null) {
    sessionState().groupIdByName.set(groupWindowKey(winId, groupName), { groupId: gid, windowId: winId, groupName, at: now });
  }
}

function invalidateTabGroup(tabId) {
  const id = String(tabId);
  const prev = sessionState().tabGroupCache.get(id);
  sessionState().tabGroupCache.delete(id);
  if (prev?.groupName && prev.windowId !== null) {
    let stillUsed = false;
    for (const entry of sessionState().tabGroupCache.values()) {
      if (entry.groupName === prev.groupName && entry.groupId === prev.groupId && entry.windowId === prev.windowId) {
        stillUsed = true;
        break;
      }
    }
    if (!stillUsed) sessionState().groupIdByName.delete(groupWindowKey(prev.windowId, prev.groupName));
  }
}

function syncGroupCacheFromTabs(tabs) {
  const now = Date.now();
  const validIds = new Set();
  const activeGroupsByWindow = new Set();
  for (const tab of tabs) {
    const id = String(tab.id);
    validIds.add(id);
    const gid = Number(tab.groupId);
    const winId = Number.isFinite(Number(tab.windowId)) ? Number(tab.windowId) : null;
    if (Number.isInteger(gid) && gid > 0 && winId !== null) {
      activeGroupsByWindow.add(`${winId}|${gid}`);
    }
    const cached = sessionState().tabGroupCache.get(id);
    if (!cached) continue;
    if (!Number.isInteger(gid) || gid <= 0 || cached.groupId !== gid || (winId !== null && cached.windowId !== null && cached.windowId !== winId)) {
      // Tab left the group or moved to a different group/window: evict stale cache entry.
      sessionState().tabGroupCache.delete(id);
    } else {
      cached.at = now;
    }
  }
  for (const id of [...sessionState().tabGroupCache.keys()]) {
    if (!validIds.has(id)) sessionState().tabGroupCache.delete(id);
  }
  for (const [key, entry] of [...sessionState().groupIdByName.entries()]) {
    if (!activeGroupsByWindow.has(`${entry.windowId}|${entry.groupId}`)) {
      sessionState().groupIdByName.delete(key);
    }
  }
}

/**
 * Every agent tab lives in a Chrome tab group, so the human can tell agent tabs
 * from their own at a glance. The group name is chosen by the model (default:
 * the agent label); tabs of one group share one group id.
 */
async function ensureGrouped(tabId, groupName, requestId) {
  const id = String(tabId);
  const name = sanitizeLabel(groupName || ownerLabel || DEFAULT_OWNER);

  const cached = getCachedTabGroup(id);
  if (cached && cached.groupName === name && cached.groupId > 0) {
    setTabGroup(id, name, { file: registryFile() });
    return { grouped: true, group: name, groupId: cached.groupId };
  }

  const list = await runRaw(["tabs"], DEFAULT_TIMEOUT, requestId);
  if (!list.ok || !Array.isArray(list.value)) {
    return { grouped: false, group: name, reason: "tabs unavailable" };
  }
  const tabs = list.value;
  syncGroupCacheFromTabs(tabs);
  const tab = tabs.find((item) => String(item.id) === id);
  if (!tab) {
    invalidateTabGroup(id);
    return { grouped: false, group: name, reason: "tab not found" };
  }
  const winId = Number.isFinite(Number(tab.windowId)) ? Number(tab.windowId) : null;
  const existing = Number(tab.groupId);
  if (Number.isInteger(existing) && existing > 0) {
    recordTabGroup(id, name, existing, winId);
    setTabGroup(id, name, { file: registryFile() });
    return { grouped: true, group: name, groupId: existing };
  }

  // Fast path: if this task group already has a verified groupId in the SAME window,
  // join it directly without a redundant Raw.findGroup round-trip.
  const knownGroup = winId !== null ? getCachedGroupId(winId, name) : null;
  if (knownGroup && knownGroup.groupId > 0) {
    const joined = await runRaw(
      ["call", "Raw.groupTabs", JSON.stringify({ tabIds: [Number(id)], groupId: knownGroup.groupId })],
      DEFAULT_TIMEOUT,
      requestId,
    );
    if (joined.ok) {
      const gid = Number(joined.value?.groupId) > 0 ? Number(joined.value.groupId) : knownGroup.groupId;
      recordTabGroup(id, name, gid, winId);
      setTabGroup(id, name, { file: registryFile() });
      return { grouped: true, group: name, groupId: gid };
    }
    sessionState().groupIdByName.delete(groupWindowKey(winId, name));
  }

  // Ask the extension for a group with this task name in the same window, so a
  // second tab joins it instead of starting a new group.
  let groupId = null;
  if (winId !== null) {
    const found = await runRaw(
      ["call", "Raw.findGroup", JSON.stringify({ title: name, windowId: winId })],
      DEFAULT_TIMEOUT,
      requestId,
    );
    if (found.ok && Number(found.value?.groupId) > 0) groupId = Number(found.value.groupId);
  }
  const payload = groupId
    ? { tabIds: [Number(id)], groupId }
    : { tabIds: [Number(id)], title: name, color: groupColor(name) };
  const grouped = await runRaw(["call", "Raw.groupTabs", JSON.stringify(payload)], DEFAULT_TIMEOUT, requestId);
  if (!grouped.ok) {
    return { grouped: false, group: name, reason: asText(grouped.value ?? grouped.text).slice(0, 200) };
  }
  const finalGroupId = grouped.value?.groupId ?? groupId ?? null;
  if (finalGroupId) recordTabGroup(id, name, finalGroupId, winId);
  setTabGroup(id, name, { file: registryFile() });
  return { grouped: true, group: name, groupId: finalGroupId };
}

/** Open a fresh tab, claim it and put it in the agent's task group. */
async function openClaimedTab(url, requestId, groupName) {
  const label = ensureOwner();
  const result = await runRaw(["new", String(url ?? "about:blank")], DEFAULT_TIMEOUT, requestId);
  if (!succeeded(result)) return { error: asText(result.value ?? result.text) };
  const value = result.value;
  const tabId = String(value?.id ?? value?.tabId ?? "");
  if (!tabId) return { error: asText(result.value ?? result.text) };
  claimTab(label, tabId, { file: registryFile(), sessionId: SESSION_ID });
  sessionState().sessionTabs.add(tabId);
  sessionState().currentTabId = tabId;
  const group = await ensureGrouped(tabId, groupName || sessionState().currentGroup || label, requestId);
  await stampOwner(tabId, label, requestId);
  return { tabId, label, group };
}

/** Retain ownership unless the browser acknowledged closure or the tab is absent. */
async function closeTrackedTab(tabId, requestId) {
  const id = String(tabId);
  const result = await runRaw(["close", id], DEFAULT_TIMEOUT, requestId);
  let confirmed = result.ok && String(result.value?.closed ?? "") === id;
  let verification;
  if (!confirmed) {
    verification = await runRaw(["tabs"], DEFAULT_TIMEOUT, requestId);
    confirmed = verification.ok && Array.isArray(verification.value) &&
      !verification.value.some((tab) => String(tab.id) === id);
  }
  if (confirmed) {
    // A forced close releases the other session only after confirmation too.
    forgetTab(id, { file: registryFile() });
    sessionState().sessionTabs.delete(id);
    invalidateTabGroup(id);
    if (sessionState().currentTabId === id) sessionState().currentTabId = ownedTabs()[0] ?? null;
    return { status: "closed", tabId: id };
  }
  const error = asText(result.value ?? result.text) || "closure was not acknowledged";
  const ambiguous = /cancel|timed? ?out|timeout|socket|disconnect|unavailable|ECONN|EPIPE/i.test(error);
  const stillPresent = verification?.ok && Array.isArray(verification.value) &&
    verification.value.some((tab) => String(tab.id) === id);
  return { status: stillPresent && !ambiguous ? "failed" : "unknown", tabId: id, error };
}

async function callTool(name, args = {}, requestId) {
  switch (name) {
    case "raw_use": {
      const wanted = String(args.browser || "").toLowerCase();
      if (wanted !== "edge" && wanted !== "chrome") {
        return { text: "browser must be edge or chrome", isError: true };
      }
      browser = wanted;
      bridgeClient?.setBrowser(browser);
      const status = await runRaw(["status"], DEFAULT_TIMEOUT, requestId);
      return { text: status.text, isError: !status.ok };
    }
    case "raw_status": {
      if (sessionState().quarantined) return { text: CLEANUP_QUARANTINE + (cleanupQuarantines.status().fault ? " Quarantine record is invalid or unreadable." : ""), isError: true };
      const result = await runRaw(["status"], DEFAULT_TIMEOUT, requestId);
      const owned = ownedTabs();
      const owner = ownerLabel || "(none — call raw_claim)";
      return {
        text:
          `${result.text}\nowner: ${owner}\ngroup: ${sessionState().currentGroup || "(none)"}\n` +
          `owned tabs: ${owned.length ? owned.join(", ") : "none"}`,
        isError: !result.ok,
      };
    }
    case "raw_tabs": {
      const result = await runRaw(["tabs"], DEFAULT_TIMEOUT, requestId);
      if (!result.ok || !Array.isArray(result.value)) {
        return { text: asText(result.value ?? result.text), isError: !result.ok };
      }
      syncGroupCacheFromTabs(result.value);
      const ids = result.value.map((tab) => String(tab.id));
      const validIds = new Set(ids);
      for (const id of [...sessionState().sessionTabs]) {
        if (!validIds.has(id)) sessionState().sessionTabs.delete(id);
      }
      const state = pruneRegistry(ids, { file: registryFile() });
      const annotated = result.value.map((tab) => {
        const id = String(tab.id);
        const ownerKey = state.tabs[id];
        const entry = ownerKey ? state.owners[ownerKey] : null;
        const owner = entry?.label ?? null;
        return { ...tab, owner, owned: entry?.sessionId === SESSION_ID, group: state.groups[id] ?? null };
      });
      // Listing tabs is read-only: keep working on the tab we already own.
      const owned = annotated.filter((tab) => tab.owned).map((tab) => String(tab.id));
      if (!sessionState().currentTabId || !owned.includes(sessionState().currentTabId)) sessionState().currentTabId = owned[0] ?? null;
      const MAX_TABS_CHARS = 20_000;
      const filtering = args && ["query", "origin", "windowId", "group", "includeDiscarded", "includeRestricted", "limit"].some((k) => args[k] !== undefined);
      if (filtering) {
        const ranked = rankTabCandidates(annotated, args);
        let text = JSON.stringify(ranked);
        while (text.length > MAX_TABS_CHARS && ranked.candidates.length > 0) {
          ranked.candidates.pop();
          ranked.truncated = true;
          ranked.omitted = (ranked.omitted ?? 0) + 1;
          text = JSON.stringify(ranked);
        }
        return { text, isError: false };
      }
      const pretty = asText(annotated, MAX_TABS_CHARS + 1);
      if (pretty.length <= MAX_TABS_CHARS) return { text: pretty, isError: false };
      const compact = JSON.stringify(annotated);
      if (compact.length <= MAX_TABS_CHARS) return { text: compact, isError: false };
      const ordered = [...annotated].sort((a, b) =>
        Number(b.owned === true) - Number(a.owned === true) ||
        Number(b.active === true) - Number(a.active === true) ||
        0);
      const kept = [];
      const wrap = (tabs) => JSON.stringify({
        truncated: true,
        totalTabs: annotated.length,
        returnedTabs: tabs.length,
        omittedTabs: annotated.length - tabs.length,
        hint: "pass query, origin, windowId, group or limit to inspect remaining tabs",
        tabs,
      });
      for (const tab of ordered) {
        kept.push(tab);
        if (wrap(kept).length > MAX_TABS_CHARS) { kept.pop(); break; }
      }
      return { text: wrap(kept), isError: false };
    }
    case "raw_new": {
      try {
        checkOrigin(args.url ?? "about:blank");
      } catch (error) {
        return { text: error.message, isError: true };
      }
      const opened = await openClaimedTab(args.url, requestId, args.group ? String(args.group) : sessionState().currentGroup);
      if (opened.error) return { text: opened.error, isError: true };
      return {
        text: JSON.stringify(
          { tabId: opened.tabId, label: opened.label, group: opened.group, ownedTabs: ownedTabs() },
          null,
          2,
        ),
        isError: false,
      };
    }
    case "raw_goto": {
      const url = String(args.url ?? "about:blank");
      try {
        checkOrigin(url);
      } catch (error) {
        return { text: error.message, isError: true };
      }
      let tabId;
      if (args.tabId !== undefined && args.tabId !== null && args.tabId !== "") {
        try {
          tabId = assertWritable(targetTab(args.tabId));
        } catch (error) {
          return { text: error.message, isError: true };
        }
      } else {
        const owned = ownedTabs();
        tabId = owned.includes(sessionState().currentTabId) ? sessionState().currentTabId : owned[0];
      }
      if (!tabId) {
        // No tab of our own yet: open one instead of navigating the human's.
        const opened = await openClaimedTab(url, requestId, sessionState().currentGroup);
        if (opened.error) return { text: opened.error, isError: true };
        return {
          text: JSON.stringify(
            { tabId: opened.tabId, url, label: opened.label, group: opened.group, ownedTabs: ownedTabs() },
            null,
            2,
          ),
          isError: false,
        };
      }
      const result = await runRaw(["goto", String(tabId), url], DEFAULT_TIMEOUT, requestId);
      if (succeeded(result)) {
        sessionState().currentTabId = String(tabId);
        await stampOwner(tabId, ownerLabel || DEFAULT_OWNER, requestId);
      }
      return {
        text: withNote(asText(result.value ?? result.text), tabId),
        isError: !succeeded(result),
      };
    }
    case "raw_claim": {
      const previousOwner = ownerLabel;
      const label = sanitizeLabel(args.label || ownerLabel || DEFAULT_OWNER);
      const groupName = sanitizeLabel(args.group || label);
      if (previousOwner && label !== previousOwner && sessionState().sessionTabs.size > 0) {
        // Renaming only moves tabs claimed by this session, never another process's tabs.
        renameOwner(previousOwner, label, { file: registryFile(), sessionId: SESSION_ID });
      }
      ownerLabel = label;
      sessionState().currentGroup = groupName;
      let tabId;
      let group;
      if (args.tabId !== undefined && args.tabId !== null && args.tabId !== "") {
        tabId = String(args.tabId);
        try {
          claimTab(label, tabId, { file: registryFile(), force: args.force === true, sessionId: SESSION_ID });
        } catch (error) {
          return { text: `${error.message}; pass "force": true to take it over`, isError: true };
        }
        sessionState().sessionTabs.add(tabId);
        group = await ensureGrouped(tabId, groupName, requestId);
      } else {
        try {
          checkOrigin(args.url ?? "about:blank");
        } catch (error) {
          return { text: error.message, isError: true };
        }
        const opened = await openClaimedTab(args.url, requestId, groupName);
        if (opened.error) return { text: opened.error, isError: true };
        tabId = opened.tabId;
        group = opened.group;
      }
      sessionState().currentTabId = tabId;
      await stampOwner(tabId, label, requestId);
      return {
        text: JSON.stringify(
          { label, tabId, group, ownedTabs: ownedTabs() },
          null,
          2,
        ),
        isError: false,
      };
    }
    case "raw_approve": {
      const origin = String(args.origin ?? "").trim();
      if (!origin) return { text: "raw_approve needs origin", isError: true };
      const scope = args.scope === "persistent" ? "persistent" : "session";
      const approved = originFor(origin);
      if (!approved) return { text: `not an http(s) origin: ${origin}`, isError: true };
      try {
        assertPermissionsHealthy(PERMISSIONS_FILE);
        if (scope === "session" && accessFor(approved, { file: PERMISSIONS_FILE }).decision === "deny") {
          throw new Error("origin " + approved + " is denied by policy; session approval cannot override deny");
        }
        if (scope === "persistent") approveOrigin(approved, { file: PERMISSIONS_FILE });
      } catch (error) {
        return { text: error.message, isError: true };
      }
      sessionOrigins.add(approved);
      return { text: JSON.stringify({ origin: approved, scope }, null, 2), isError: false };
    }
    case "raw_release": {
      let tabId;
      try {
        tabId = args.tabId ? targetTab(args.tabId) : targetTab(undefined);
      } catch (error) {
        return { text: error.message, isError: true };
      }
      releaseTab(ownerLabel, tabId, { file: registryFile(), sessionId: SESSION_ID });
      sessionState().sessionTabs.delete(tabId);
      invalidateTabGroup(tabId);
      if (sessionState().currentTabId === tabId) sessionState().currentTabId = ownedTabs()[0] ?? null;
      return {
        text: JSON.stringify({ released: tabId, ownedTabs: ownedTabs() }, null, 2),
        isError: false,
      };
    }
    case "raw_close": {
      let tabId;
      try {
        tabId = args.tabId ? assertClosable(args.tabId, args.force) : targetTab(undefined);
      } catch (error) {
        return { text: error.message, isError: true };
      }
      const result = await closeTrackedTab(tabId, requestId);
      return {
        text: JSON.stringify({
          closed: result.status === "closed" ? tabId : null,
          failed: result.status === "failed" ? [result] : [],
          unknown: result.status === "unknown" ? [result] : [],
          ownedTabs: ownedTabs(),
        }, null, 2),
        isError: result.status !== "closed",
      };
    }
    case "raw_text": {
      const tabId = targetTab(args.tabId);
      const argv = ["text"];
      if (tabId) argv.push(String(tabId));
      if (args.selector !== undefined) argv.push(args.selector);
      const result = await runRaw(argv, DEFAULT_TIMEOUT, requestId);
      return { text: withNote(asText(result.value ?? result.text), tabId), isError: !result.ok };
    }
    case "raw_html": {
      const tabId = targetTab(args.tabId);
      const argv = ["html"];
      if (tabId) argv.push(String(tabId));
      if (args.selector !== undefined) argv.push(args.selector);
      const result = await runRaw(argv, DEFAULT_TIMEOUT, requestId);
      return { text: withNote(asText(result.value ?? result.text, 50_000), tabId), isError: !result.ok };
    }
    case "raw_eval": {
      let tabId;
      try {
        tabId = assertWritable(targetTab(args.tabId));
      } catch (error) {
        return { text: error.message, isError: true };
      }
      const argv = ["eval"];
      if (tabId) argv.push(String(tabId));
      argv.push(String(args.expression ?? ""));
      const result = await runRaw(argv, DEFAULT_TIMEOUT, requestId);
      return { text: withNote(asText(result.value ?? result.text), tabId), isError: !result.ok };
    }
    case "raw_snapshot": {
      const tabId = targetTab(args.tabId);
      const argv = ["snapshot"];
      if (tabId) argv.push(String(tabId));
      if (args.scope || args.root || args.max) argv.push(JSON.stringify({scope: args.scope, root: args.root, max: args.max}));
      const result = await runRaw(argv, DEFAULT_TIMEOUT, requestId);
      const value = result.value;
      const text = value && typeof value === "object" && value.snapshot !== undefined
        ? (value.snapshotId ? 'snapshotId: ' + value.snapshotId + '\n' : '') + value.snapshot : asText(value ?? result.text);
      return { text: withNote(asText(text, 30_000), tabId), isError: !result.ok };
    }
    case "raw_click": {
      let tabId;
      try {
        tabId = assertWritable(targetTab(args.tabId));
      } catch (error) {
        return { text: error.message, isError: true };
      }
      const argv = ["click"];
      if (tabId) argv.push(String(tabId));
      argv.push(args.selector);
      if (args.options) argv.push(JSON.stringify(args.options));
      const result = await runRaw(argv, DEFAULT_TIMEOUT, requestId);
      return { text: withNote(asText(result.value ?? result.text), tabId), isError: !result.ok };
    }
    case "raw_fill": {
      let tabId;
      try {
        tabId = assertWritable(targetTab(args.tabId));
      } catch (error) {
        return { text: error.message, isError: true };
      }
      const argv = ["fill"];
      if (tabId) argv.push(String(tabId));
      argv.push(args.selector, String(args.value ?? ""));
      const result = await runRaw(argv, DEFAULT_TIMEOUT, requestId);
      return { text: withNote(asText(result.value ?? result.text), tabId), isError: !result.ok };
    }
    case "raw_press": {
      let tabId;
      try {
        tabId = assertWritable(targetTab(args.tabId));
      } catch (error) {
        return { text: error.message, isError: true };
      }
      if (!args.key) return { text: "raw_press needs key", isError: true };
      const result = await runRaw(["press", tabId, String(args.key)], DEFAULT_TIMEOUT, requestId);
      return { text: withNote(asText(result.value ?? result.text), tabId), isError: !result.ok };
    }
    case "raw_scroll": {
      let tabId;
      try {
        tabId = assertWritable(targetTab(args.tabId));
      } catch (error) {
        return { text: error.message, isError: true };
      }
      const dy = Number(args.dy ?? 800);
      const result = await runRaw(["scroll", tabId, String(Number.isFinite(dy) ? dy : 800)], DEFAULT_TIMEOUT, requestId);
      return { text: withNote(asText(result.value ?? result.text), tabId), isError: !result.ok };
    }
    case "raw_select": {
      let tabId;
      try {
        tabId = assertWritable(targetTab(args.tabId));
      } catch (error) {
        return { text: error.message, isError: true };
      }
      if (args.selector === undefined) return { text: "raw_select needs selector", isError: true };
      const result = await runRaw(
        ["select", tabId, args.selector, String(args.value ?? "")],
        DEFAULT_TIMEOUT,
        requestId,
      );
      return { text: withNote(asText(result.value ?? result.text), tabId), isError: !result.ok };
    }
    case "raw_wait": {
      let tabId;
      try {
        tabId = assertWritable(targetTab(args.tabId));
      } catch (error) {
        return { text: error.message, isError: true };
      }
      if (args.selector === undefined) return { text: "raw_wait needs selector", isError: true };
      const state = ["attached", "visible", "hidden", "detached"].includes(args.state) ? args.state : "visible";
      const controller = new AbortController();
      const unregister = registerCancel(requestId, () => controller.abort());
      try {
        const text = await waitForSelector(tabId, args.selector, {
          state,
          timeoutMs: Number(args.timeoutMs ?? 15_000),
          requestId,
          signal: controller.signal,
        });
        return { text: withNote(text, tabId), isError: false };
      } catch (error) {
        return { text: error.message, isError: true };
      } finally {
        unregister();
      }
    }
    case "raw_clone": {
      let sourceId;
      try {
        sourceId = targetTab(args.tabId);
      } catch (error) {
        return { text: error.message, isError: true };
      }
      let url = args.url ? String(args.url) : "";
      let scroll = null;
      if (!url) {
        const info = await runRaw(
          ["eval", sourceId, "({ url: location.href, scrollX: window.scrollX, scrollY: window.scrollY })"],
          15_000,
          requestId,
        );
        if (!info.ok || !info.value?.url) {
          return { text: `could not read tab ${sourceId}: ${asText(info.value ?? info.text)}`, isError: true };
        }
        url = String(info.value.url);
        scroll = info.value;
      }
      try {
        checkOrigin(url);
      } catch (error) {
        return { text: error.message, isError: true };
      }
      const opened = await openClaimedTab(url, requestId, sessionState().currentGroup);
      if (opened.error) return { text: opened.error, isError: true };
      if (scroll && (Number(scroll.scrollX) || Number(scroll.scrollY))) {
        await runRaw(
          ["eval", opened.tabId, `(window.scrollTo(${Number(scroll.scrollX) || 0}, ${Number(scroll.scrollY) || 0}), window.scrollY)`],
          15_000,
          requestId,
        );
      }
      return {
        text: JSON.stringify(
          { sourceTabId: sourceId, tabId: opened.tabId, label: opened.label, group: opened.group, url, ownedTabs: ownedTabs() },
          null,
          2,
        ),
        isError: false,
      };
    }
    case "raw_group": {
      const label = ensureOwner();
      const groupName = sanitizeLabel(args.group || sessionState().currentGroup || label);
      const owned = ownedTabs();
      const inGroup = owned.filter(
        (id) => (groupOf(id, { file: registryFile() }) ?? label) === groupName,
      );

      if (args.close === true) {
        if (inGroup.length === 0) return { text: `no tabs in group "${groupName}"`, isError: true };
        const closed = [];
        const failed = [];
        const unknown = [];
        for (const id of inGroup) {
          const result = await closeTrackedTab(id, requestId);
          if (result.status === "closed") closed.push(id);
          else if (result.status === "failed") failed.push(result);
          else unknown.push(result);
        }
        if (failed.length === 0 && unknown.length === 0) deleteGroupNameEntries(groupName);
        return {
          text: JSON.stringify({ closed, failed, unknown, group: groupName, ownedTabs: ownedTabs() }, null, 2),
          isError: failed.length > 0 || unknown.length > 0,
        };
      }

      const targets = args.group ? inGroup : owned;
      if (targets.length === 0) return { text: "you have no claimed tabs to group", isError: true };

      if (args.ungroup === true) {
        const result = await runRaw(
          ["call", "Raw.ungroupTabs", JSON.stringify({ tabIds: targets.map((id) => Number(id)) })],
          DEFAULT_TIMEOUT,
          requestId,
        );
        if (!result.ok) return { text: asText(result.value ?? result.text), isError: true };
        for (const id of targets) {
          setTabGroup(id, "", { file: registryFile() });
          invalidateTabGroup(id);
        }
        deleteGroupNameEntries(groupName);
        return { text: JSON.stringify({ ungrouped: targets, group: groupName }, null, 2), isError: false };
      }

      // Always verify live browser tab state before returning grouped status so
      // manual UI ungrouping or cross-session edits can never return a false positive.
      const list = await runRaw(["tabs"], DEFAULT_TIMEOUT, requestId);
      const liveTabs = Array.isArray(list.value) ? list.value : [];
      if (Array.isArray(list.value)) syncGroupCacheFromTabs(liveTabs);
      const tabById = new Map(liveTabs.map((tab) => [String(tab.id), tab]));
      const firstTab = tabById.get(String(targets[0]));
      const winId = Number.isFinite(Number(firstTab?.windowId)) ? Number(firstTab.windowId) : null;

      // If no color update was requested and live browser state confirms every target
      // is already in the verified same-window groupId, skip redundant Raw.groupTabs.
      if (!args.color && winId !== null) {
        const verifiedGroup = getCachedGroupId(winId, groupName);
        if (verifiedGroup && verifiedGroup.groupId > 0) {
          const allLiveInGroup = targets.every((id) => {
            const live = tabById.get(String(id));
            return live && Number(live.groupId) === verifiedGroup.groupId && Number(live.windowId) === winId;
          });
          if (allLiveInGroup) {
            for (const id of targets) {
              recordTabGroup(id, groupName, verifiedGroup.groupId, winId);
              setTabGroup(id, groupName, { file: registryFile() });
            }
            sessionState().currentGroup = groupName;
            return {
              text: JSON.stringify(
                { grouped: true, group: groupName, tabs: targets, groupId: verifiedGroup.groupId },
                null,
                2,
              ),
              isError: false,
            };
          }
        }
      }

      let existingGroupId;
      const cachedSameWindow = !args.color && winId !== null ? getCachedGroupId(winId, groupName) : null;
      if (cachedSameWindow && cachedSameWindow.groupId > 0) {
        const quick = await runRaw(
          ["call", "Raw.groupTabs", JSON.stringify({ tabIds: targets.map((id) => Number(id)), groupId: cachedSameWindow.groupId })],
          DEFAULT_TIMEOUT,
          requestId,
        );
        if (quick.ok) {
          const gid = quick.value?.groupId ?? cachedSameWindow.groupId;
          for (const id of targets) {
            recordTabGroup(id, groupName, gid, winId);
            setTabGroup(id, groupName, { file: registryFile() });
          }
          sessionState().currentGroup = groupName;
          return {
            text: JSON.stringify({ grouped: true, group: groupName, tabs: targets, groupId: gid }, null, 2),
            isError: false,
          };
        }
        sessionState().groupIdByName.delete(groupWindowKey(winId, groupName));
      }

      const found = await runRaw(
        ["call", "Raw.findGroup", JSON.stringify({ title: groupName, windowId: firstTab?.windowId })],
        DEFAULT_TIMEOUT,
        requestId,
      );
      existingGroupId =
        found.ok && Number(found.value?.groupId) > 0 ? Number(found.value.groupId) : undefined;
      const payload = existingGroupId
        ? { tabIds: targets.map((id) => Number(id)), groupId: existingGroupId }
        : {
            tabIds: targets.map((id) => Number(id)),
            title: groupName,
            color: String(args.color || groupColor(groupName)),
          };
      const result = await runRaw(["call", "Raw.groupTabs", JSON.stringify(payload)], DEFAULT_TIMEOUT, requestId);
      if (!result.ok) {
        return {
          text: `${asText(result.value ?? result.text)}\n(the extension needs a reload to support tab groups)`,
          isError: true,
        };
      }
      const finalGroupId = result.value?.groupId ?? existingGroupId ?? null;
      for (const id of targets) {
        if (finalGroupId) recordTabGroup(id, groupName, finalGroupId, winId);
        setTabGroup(id, groupName, { file: registryFile() });
      }
      sessionState().currentGroup = groupName;
      return {
        text: JSON.stringify(
          {
            grouped: true,
            group: groupName,
            tabs: targets,
            groupId: finalGroupId,
          },
          null,
          2,
        ),
        isError: false,
      };
    }
    case "raw_run": {
      let tabId;
      try {
        tabId = assertWritable(targetTab(args.tabId));
      } catch (error) {
        return { text: error.message, isError: true };
      }
      if (!args.code) return { text: "raw_run needs code", isError: true };
      try {
        const { logs, value } = await runPageScript(String(args.code), tabId, args.timeoutMs, requestId);
        const parts = [];
        if (logs.length) parts.push(logs.join("\n"));
        if (value !== undefined) parts.push(`returned: ${typeof value === "string" ? value : JSON.stringify(value)}`);
        if (parts.length === 0) parts.push("(script produced no output — use console.log or return a value)");
        return { text: withNote(asText(parts.join("\n"), 24_000), tabId), isError: false };
      } catch (error) {
        return { text: `raw_run failed: ${error.message}`, isError: true };
      }
    }
    case "raw_visit": {
      try {
        checkOrigin(args.url);
      } catch (error) {
        return { text: error.message, isError: true };
      }
      const argv = ["visit", String(args.url), String(args.expression ?? ""), String(args.waitMs ?? "")];
      const result = await runRaw(argv, Math.max(DEFAULT_TIMEOUT, 90_000), requestId);
      return { text: asText(result.value ?? result.text), isError: !result.ok };
    }
    case "raw_screenshot": {
      const tabId = targetTab(args.tabId);
      const argv = ["screenshot"];
      if (tabId) argv.push(String(tabId));
      const out =
        args.out || path.join(path.dirname(registryFile()), "downloads", `raw-shot-${Date.now()}.png`);
      argv.push(String(out));
      const result = await runRaw(argv, DEFAULT_TIMEOUT, requestId);
      if (!result.ok) return { text: asText(result.value ?? result.text), isError: true };
      const saved = result.value?.saved;
      if (saved && fs.existsSync(saved)) {
        const bytes = fs.statSync(saved).size;
        if (bytes > MAX_IMAGE_BYTES) {
          return {
            text:
              `screenshot saved to ${saved} (${bytes} bytes) but it is larger than the ` +
              `${MAX_IMAGE_BYTES}-byte inline limit, so it was not attached; open it from disk.`,
            isError: false,
          };
        }
        const data = fs.readFileSync(saved).toString("base64");
        return {
          text: withNote(`screenshot: ${saved}`, tabId),
          image: { type: "image", data, mimeType: "image/png" },
          isError: false,
        };
      }
      return { text: asText(result.value ?? result.text), isError: false };
    }
    case "raw_cookies": {
      const tabId = targetTab(args.tabId);
      const argv = ["cookies"];
      if (tabId) argv.push(String(tabId));
      if (args.domain) argv.push(String(args.domain));
      const result = await runRaw(argv, DEFAULT_TIMEOUT, requestId);
      return { text: asText(result.value ?? result.text), isError: !result.ok };
    }
    case "raw_frames": {
      const tabId = targetTab(args.tabId);
      const argv = ["frames"];
      if (tabId) argv.push(String(tabId));
      const result = await runRaw(argv, DEFAULT_TIMEOUT, requestId);
      return { text: withNote(asText(result.value ?? result.text), tabId), isError: !result.ok };
    }
    case "raw_call": {
      const argv = ["call", String(args.method), JSON.stringify(args.params ?? {})];
      const result = await runRaw(argv, DEFAULT_TIMEOUT, requestId);
      return { text: asText(result.value ?? result.text), isError: !result.ok };
    }
    default:
      return { text: `unknown tool: ${name}`, isError: true };
  }
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function reply(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function replyError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

/**
 * Keyed concurrent scheduler with strict arrival-order admission:
 * - Same-tab calls (whether tabId is explicit or implicit) resolve to the exact
 *   same key and execute strictly FIFO without microtask inversion.
 * - Independent tabs and `raw_visit` execute truly concurrently.
 * - Tools that mutate shared session/ownership/permission/browser state run
 *   under an exclusive barrier that drains every active key queue (including
 *   in-flight `raw_visit` and `raw_call`) in exact arrival order.
 */
const keyQueues = new Map();
let pendingAdmission = Promise.resolve();
let visitSeq = 0;

function resolveImplicitTabId() {
  const owned = ownedTabs();
  if (sessionState().currentTabId && owned.includes(sessionState().currentTabId)) return sessionState().currentTabId;
  if (owned.length > 0) return owned[0];
  return null;
}

function attachToKeyQueue(key, fn) {
  const prev = keyQueues.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  keyQueues.set(key, next);
  return next.finally(() => {
    if (keyQueues.get(key) === next) keyQueues.delete(key);
  });
}

function enqueueKey(resolveKey, fn) {
  let runPromise;
  const admitted = pendingAdmission.then(async () => {
    const key = typeof resolveKey === "function" ? await resolveKey() : resolveKey;
    if (key === null) {
      while (keyQueues.size > 0) await Promise.allSettled([...keyQueues.values()]);
      runPromise = Promise.resolve().then(fn);
      await runPromise.catch(() => {});
      return;
    }
    // Target resolution and queue insertion share admission order. Independent
    // tabs execute concurrently after admission; exclusive changes drain them.
    runPromise = attachToKeyQueue(key, fn);
  });
  pendingAdmission = admitted.catch(() => {});
  return admitted.then(() => runPromise);
}

function enqueueExclusive(fn) {
  let runPromise;
  const admitted = pendingAdmission.then(async () => {
    while (keyQueues.size > 0) await Promise.allSettled([...keyQueues.values()]);
    runPromise = Promise.resolve().then(fn);
    await runPromise.catch(() => {});
  });
  pendingAdmission = admitted.catch(() => {});
  return admitted.then(() => runPromise);
}

const EXCLUSIVE_TOOLS = new Set([
  "raw_use",
  "raw_claim",
  "raw_new",
  "raw_close",
  "raw_release",
  "raw_approve",
  "raw_clone",
  "raw_group",
  "raw_tabs",
]);

const PER_TAB_TOOLS = new Set([
  "raw_text",
  "raw_html",
  "raw_eval",
  "raw_snapshot",
  "raw_click",
  "raw_fill",
  "raw_press",
  "raw_scroll",
  "raw_select",
  "raw_wait",
  "raw_run",
  "raw_screenshot",
  "raw_cookies",
  "raw_frames",
]);

function scheduleTool(name, args, run, requestId) {
  let context;
  const prepare = async () => {
    if (requests.get(requestId)?.cancelled) return false;
    context = await prepareCallContext(name, args, requestId);
    context.trace = requests.get(requestId)?.trace;
    context.trace?.event("target", context.target);
    return true;
  };
  const execute = () => {
    // A queued request may have resolved its context before another tab's
    // cleanup failed. Recheck immediately before any local or browser action.
    if (context?.needsBridge && name !== "raw_status" && cleanupQuarantines.check(cleanupNamespace(context.target)).blocked) {
      throw new Error(CLEANUP_QUARANTINE);
    }
    return context ? callContexts.run(context, run) : run();
  };
  if (EXCLUSIVE_TOOLS.has(name) ||
      !["raw_visit", "raw_call", "raw_status", "raw_goto"].includes(name) && !PER_TAB_TOOLS.has(name)) {
    return enqueueExclusive(async () => { await prepare(); return execute(); });
  }
  return enqueueKey(async () => {
    if (!await prepare()) return '__cancelled__';
    if (name === "raw_visit") return context.key + ':visit:' + (++visitSeq);
    if (name === "raw_call" || name === "raw_status") return context.key + ':browser';
    const explicit = args?.tabId !== undefined && args?.tabId !== null && args?.tabId !== "" ? String(args.tabId) : "";
    const id = explicit || callContexts.run(context, resolveImplicitTabId);
    return id ? context.key + ':tab:' + id : null;
  }, execute);
}

const SERVER_INSTRUCTIONS = [
  "TAB HYGIENE IS MANDATORY. This is a rule of the server, not advice.",
  "",
  "Close every tab you opened for a task the moment it stops being useful.",
  "That includes query and result pages, sign-or-confirm forms, login and",
  "redirect hops, and anything that reached a dead end.",
  "",
  "Hard constraints:",
  "1. A finished task leaves at most ONE tab: the page the user still needs.",
  "   Say in the reply which tab you left open and why.",
  "2. Never leave a task's scratch tabs behind 'in case'. If you needed five",
  "   pages to answer one question, five tabs is the wrong final state - one is.",
  "3. If a tab shows a completed action (a submitted form, a signed agreement,",
  "   a paid order), close it: the record lives in the account, not in the tab.",
  "4. Tabs the user opened themselves, or that already existed before the task,",
  "   are never closed unless the user names them.",
  "5. Claim a tab (raw_claim) before acting on it, and prefer raw_group with",
  "   close:true to clean up a whole task group at once when the task ends.",
].join("\n");

function instructionsEnabled() {
  const raw = String(process.env.RAW_MCP_INSTRUCTIONS ?? "").trim().toLowerCase();
  return !["0", "false", "off", "no"].includes(raw);
}

async function handle(message) {
  const { id, method, params } = message;
  if (method === "initialize") {
    const result = {
      protocolVersion: params?.protocolVersion || "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "raw-browser", version: "0.9.2" },
    };
    if (instructionsEnabled()) result.instructions = SERVER_INSTRUCTIONS;
    reply(id, result);
    return;
  }
  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    if (method === "notifications/cancelled") {
      const target = params?.requestId;
      const request = requests.get(target);
      if (request) request.cancelled = true;
      const set = inFlight.get(target);
      if (set) {
        for (const cancel of [...set]) {
          try { cancel(); } catch { /* already gone */ }
        }
      }
      request?.trace?.event("cancel-requested");
    }
    return;
  }
  if (method === "ping") {
    reply(id, {});
    return;
  }
  if (method === "tools/list") {
    reply(id, { tools });
    return;
  }
  if (method === "tools/call") {
    if (requests.has(id)) {
      replyError(id, -32600, "request id is already active");
      return;
    }
    const request = { cancelled: false, trace: traceWriter.start(params?.name, SESSION_ID) };
    request.trace.event("queued");
    requests.set(id, request);
    const name = params?.name;
    const args = params?.arguments || {};
    let replied = false;
    const respond = (payload) => {
      if (replied) return;
      replied = true;
      const text = payload.content?.[0]?.text;
      request.trace.event("completed", { code: traceResultCode(text, payload.isError), sideEffectUnknown: String(text).includes("SIDE_EFFECT_UNKNOWN") });
      reply(id, payload);
    };
    const run = async () => {
      request.trace.event("running");
      try {
        if (request.cancelled) {
          respond({ content: [{ type: "text", text: "raw request cancelled before execution" }], isError: true });
          return;
        }
        const result = await callTool(name, args, id);
        const content = [{ type: "text", text: result.text ?? "" }];
        if (result.image) content.push(result.image);
        respond({ content, isError: result.isError === true });
      } catch (error) {
        respond({ content: [{ type: "text", text: String(error?.message || error) }], isError: true });
      }
    };

    try {
      await scheduleTool(name, args, run, id);
    } catch (error) {
      respond({ content: [{ type: "text", text: String(error?.message || error) }], isError: true });
    } finally {
      requests.delete(id);
      inFlight.delete(id);
    }
    return;
  }
  if (id !== undefined && id !== null) replyError(id, -32601, `method not found: ${method}`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let pending = 0;
let closing = false;
function exitGracefully() {
  Promise.resolve(bridgeClient?.close()).catch(() => {}).finally(async () => {
    await traceWriter.flush(250);
    process.exit(0);
  });
}

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch (error) {
    process.stderr.write(`raw-browser-mcp: invalid JSON: ${error}\n`);
    return;
  }
  pending += 1;
  Promise.resolve(handle(message))
    .catch((error) => {
      process.stderr.write(`raw-browser-mcp: ${error?.stack || error}\n`);
      if (message.id !== undefined && message.id !== null) {
        replyError(message.id, -32603, String(error?.message || error));
      }
    })
    .finally(() => {
      pending -= 1;
      if (closing && pending === 0) exitGracefully();
    });
});
rl.on("close", () => {
  closing = true;
  if (pending === 0) exitGracefully();
});
