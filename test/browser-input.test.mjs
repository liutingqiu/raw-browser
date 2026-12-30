import "./_setup.mjs";

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

import { PageHandle, interpolatePath, keyParams, modifierMask, normalizeUrl, readBridgeConfig } from "../src/browser.ts";

const repo = path.resolve(import.meta.dirname, "..");
const helpersSource = fs.readFileSync(path.join(repo, "src", "page-helpers.js"), "utf8");

/* ------------------------------------------------------------------ *
 * a minimal DOM good enough to run the page-side helper
 * ------------------------------------------------------------------ */

class FakeEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.bubbles = init.bubbles === true;
  }
}

class FakeInputEvent extends FakeEvent {
  constructor(type, init = {}) {
    super(type, init);
    this.data = init.data;
    this.inputType = init.inputType;
  }
}

class FakeInput {
  constructor() {
    this._value = "";
    this.nativeSets = 0;
  }
  get value() {
    return this._value;
  }
  set value(next) {
    this.nativeSets++;
    this._value = next;
  }
}

class FakeTextArea extends FakeInput {}
class FakeSelect extends FakeInput {}

function loadHelpers() {
  const state = { matched: [], exec: [] };

  const document = {
    title: "Test page",
    body: { innerText: "" },
    querySelectorAll(selector) {
      return selector === "iframe,frame" ? [] : state.matched;
    },
    getElementById() {
      return null;
    },
    documentElement: {},
    createRange() {
      return { selectNodeContents() {} };
    },
    execCommand(command, _ui, text) {
      state.exec.push({ command, text });
      return command === "insertText";
    },
  };

  const window = {
    document,
    HTMLInputElement: FakeInput,
    HTMLTextAreaElement: FakeTextArea,
    HTMLSelectElement: FakeSelect,
    InputEvent: FakeInputEvent,
    Event: FakeEvent,
    getSelection() {
      return { removeAllRanges() {}, addRange() {} };
    },
    getComputedStyle() {
      return { visibility: "visible", display: "block", opacity: "1" };
    },
  };
  window.window = window;
  Object.defineProperty(document, "defaultView", { get: () => window });

  const context = vm.createContext({ window, document, location: { href: "https://test.invalid/" }, Event: FakeEvent, console });
  vm.runInContext(helpersSource, context, { filename: "page-helpers.js" });

  const makeElement = (overrides = {}) => {
    const el = new FakeInput();
    el.nodeType = 1;
    el.tagName = "INPUT";
    el.isConnected = true;
    el.getBoundingClientRect = () => ({ x: 10, y: 10, left: 10, top: 10, right: 110, bottom: 30, width: 100, height: 20 });
    el.getAttribute = () => null;
    el.removeAttribute = () => {};
    el.innerText = "";
    el.textContent = "";
    el.isContentEditable = false;
    el.events = [];
    el.classList = { contains: () => false };
    el.closest = () => null;
    el.querySelector = () => null;
    el.focus = () => {};
    el.scrollIntoView = () => {};
    el.dispatchEvent = function dispatchEvent(event) {
      this.events.push(event);
    };
    el.contains = (node) => node === el;
    el.ownerDocument = document;
    return Object.assign(el, overrides);
  };

  return { mai: window.__mai, window, document, state, makeElement };
}

test("snapshot shares ancestor style reads only within one operation", () => {
  const { mai, window, state, makeElement } = loadHelpers();
  const parent = makeElement();
  const elements = Array.from({ length: 100 }, (_, i) => makeElement({ parentElement: parent, innerText: `Item ${i}` }));
  state.matched = elements;
  let reads = 0;
  let hidden = false;
  window.getComputedStyle = (el) => {
    reads++;
    return { visibility: "visible", display: "block", opacity: el === parent && hidden ? "0" : "1" };
  };
  const first = mai.snapshot({ max: 2000 });
  assert.match(first, /\[99\] input "Item 99"/);
  assert.equal(reads, 101, "shared ancestor must be read once");
  hidden = true;
  assert.match(mai.snapshot(), /no interactive elements found/);
  hidden = false;
  assert.equal(mai.snapshot({ max: 2000 }), first, "no cached style may survive a snapshot");
});

test("text locators preserve shortest stable match and extract each candidate once", () => {
  const { mai, state, makeElement } = loadHelpers();
  let reads = 0;
  const items = ["choose long", "choose", "choose"].map((text) => {
    const el = makeElement();
    Object.defineProperty(el, "innerText", { get() { reads++; return text; } });
    return el;
  });
  state.matched = items;
  assert.deepEqual([...mai.findAll("text=choose")], [items[1], items[2], items[0]]);
  assert.equal(reads, 3);
});

/* ------------------------------ setValue ------------------------------ */

test("setValue writes through the Monaco editor that owns the element", () => {
  const { mai, window, state, makeElement } = loadHelpers();
  const el = makeElement();
  state.matched = [el];
  const written = [];
  window.monaco = {
    editor: {
      getEditors: () => [{ getDomNode: () => el, setValue: (text) => written.push(text) }],
    },
  };

  const result = mai.setValue("css=#code", "print(1)");

  assert.deepEqual({ ...result }, { ok: true, strategy: "monaco", length: 8 });
  assert.deepEqual(written, ["print(1)"]);
});

test("snapshot refs expire when their original element is detached", () => {
  const { mai, makeElement, state } = loadHelpers();
  const el = makeElement();
  state.matched = [el];

  const snapshot = mai.snapshot();
  assert.match(snapshot, /\[0\] input/);
  assert.equal(mai.findAll(0).length, 1);
  assert.equal(mai.findAll(0)[0], el);

  el.isConnected = false;
  assert.equal(mai.findAll(0).length, 0);
  assert.equal(mai.findAll(0).length, 0);
});

test("snapshot refs preserve identity after a move and never retarget a replacement", () => {
  const { mai, makeElement, state } = loadHelpers();
  const original = makeElement();
  state.matched = [original];
  mai.snapshot();
  assert.equal(mai.find("0"), original);
  state.matched = [makeElement()];
  assert.equal(mai.find("0"), original, "connected original keeps its identity");
  original.isConnected = false;
  assert.equal(mai.find("0"), null, "a matching replacement must not inherit the ref");
  mai.snapshot();
  assert.equal(mai.find(0), null, "fresh snapshots must never recycle the old number");
  assert.equal(mai.find(1), state.matched[0], "a fresh snapshot gives the replacement a new reference");
});

test("snapshot refs reject disconnected, navigated, and inaccessible embedding frames", () => {
  const { mai, makeElement, state, document, window } = loadHelpers();
  const frame = makeElement({ ownerDocument: document, tagName: "IFRAME" });
  const childDoc = { defaultView: { frameElement: frame, getComputedStyle: window.getComputedStyle } };
  frame.contentDocument = childDoc;
  const el = makeElement({ ownerDocument: childDoc });
  state.matched = [el];
  mai.snapshot();
  assert.equal(mai.find(0), el);
  frame.isConnected = false;
  assert.equal(mai.find(0), null);
  frame.isConnected = true;
  mai.snapshot();
  frame.contentDocument = {};
  assert.equal(mai.find(0), null, "old document must not survive iframe navigation");
  frame.contentDocument = childDoc;
  mai.snapshot();
  Object.defineProperty(childDoc.defaultView, "frameElement", { get() { throw new Error("SecurityError"); } });
  assert.equal(mai.find(0), null, "cross-origin navigation fails closed");
});

test("setValue refuses to guess when several Monaco editors exist and none owns the element", () => {
  const { mai, window, state, makeElement } = loadHelpers();
  const el = makeElement({ querySelector: (selector) => (selector === ".monaco-editor" ? {} : null) });
  state.matched = [el];
  let wrote = false;
  window.monaco = {
    editor: {
      getEditors: () => [
        { getDomNode: () => makeElement(), setValue: () => { wrote = true; } },
        { getDomNode: () => makeElement(), setValue: () => { wrote = true; } },
      ],
    },
  };

  const result = mai.setValue("css=#code", "x");

  assert.equal(result.ok, false);
  assert.equal(result.strategy, "monaco-ambiguous");
  assert.match(result.detail, /2 editors/);
  assert.equal(wrote, false, "an ambiguous Monaco page must not receive the text");
});

test("a lone Monaco editor still serves writes aimed at its own container", () => {
  const { mai, window, state, makeElement } = loadHelpers();
  const container = makeElement({
    tagName: "DIV",
    querySelector: (selector) => (selector === ".monaco-editor" ? {} : null),
  });
  state.matched = [container];
  const written = [];
  window.monaco = {
    editor: { getEditors: () => [{ getDomNode: () => makeElement(), setValue: (text) => written.push(text) }] },
  };

  const result = mai.setValue("css=#monaco", "print(1)");

  assert.equal(result.strategy, "monaco-single");
  assert.deepEqual(written, ["print(1)"]);
});

test("a lone Monaco editor does not swallow writes aimed at unrelated fields", () => {
  const { mai, window, state, makeElement } = loadHelpers();
  const field = makeElement({ tagName: "INPUT" });
  state.matched = [field];
  let wrote = false;
  window.monaco = {
    editor: { getEditors: () => [{ getDomNode: () => makeElement(), setValue: () => { wrote = true; } }] },
  };

  const result = mai.setValue("css=#name", "Tianqi");

  assert.equal(result.strategy, "input", "an unrelated field must use its own setter");
  assert.equal(field.value, "Tianqi");
  assert.equal(wrote, false, "the editor must never receive text meant for another element");
});

test("setValue prefers the focused Monaco editor over an arbitrary one", () => {
  const { mai, window, state, makeElement } = loadHelpers();
  const el = makeElement();
  state.matched = [el];
  const written = [];
  window.monaco = {
    editor: {
      getEditors: () => [
        { getDomNode: () => makeElement(), hasTextFocus: () => false, setValue: () => { written.push("wrong"); } },
        { getDomNode: () => makeElement(), hasTextFocus: () => true, setValue: (text) => written.push(text) },
      ],
    },
  };

  const result = mai.setValue("css=#code", "focused");

  assert.equal(result.strategy, "monaco-focused");
  assert.deepEqual(written, ["focused"]);
});

test("setValue writes through CodeMirror 5", () => {
  const { mai, state, makeElement } = loadHelpers();
  const written = [];
  const host = { CodeMirror: { setValue: (text) => written.push(text) } };
  const el = makeElement({ closest: (selector) => (selector === ".CodeMirror" ? host : null) });
  state.matched = [el];

  const result = mai.setValue("css=#code", "y = 2");

  assert.equal(result.strategy, "codemirror5");
  assert.deepEqual(written, ["y = 2"]);
});

test("setValue writes through CodeMirror 6 by dispatching a document change", () => {
  const { mai, state, makeElement } = loadHelpers();
  const dispatched = [];
  const view = { state: { doc: { length: 4 } }, dispatch: (tr) => dispatched.push(tr) };
  const el = makeElement({ cmView: { view } });
  state.matched = [el];

  const result = mai.setValue("css=#code", "hello");

  assert.equal(result.strategy, "codemirror6");
  assert.equal(dispatched.length, 1);
  assert.deepEqual({ ...dispatched[0].changes }, { from: 0, to: 4, insert: "hello" });
});

test("setValue falls back to execCommand for contenteditable regions", () => {
  const { mai, state, makeElement } = loadHelpers();
  const el = makeElement({ tagName: "DIV", isContentEditable: true });
  state.matched = [el];

  const result = mai.setValue("css=#prompt", "draft text");

  assert.equal(result.strategy, "contenteditable");
  assert.deepEqual(state.exec, [{ command: "insertText", text: "draft text" }]);
});

test("setValue drives React-controlled inputs through the native value setter", () => {
  const { mai, state, makeElement } = loadHelpers();
  const el = makeElement({ tagName: "INPUT" });
  state.matched = [el];

  const result = mai.setValue("css=#name", "Tianqi");

  assert.equal(result.strategy, "input");
  assert.equal(el.nativeSets, 1, "the prototype setter must be used so React sees the change");
  assert.equal(el.value, "Tianqi");
  assert.deepEqual(
    el.events.map((event) => event.type),
    ["input", "change"],
  );
  assert.equal(el.events[0].inputType, "insertText");
});

test("setValue appends instead of replacing when asked", () => {
  const { mai, state, makeElement } = loadHelpers();
  const el = makeElement({ tagName: "TEXTAREA" });
  el.value = "line one\n";
  state.matched = [el];

  const result = mai.setValue("css=#notes", "line two", { append: true });

  assert.equal(result.strategy, "input");
  assert.equal(el.value, "line one\nline two");
});

test("setValue reports a miss instead of silently succeeding", () => {
  const { mai } = loadHelpers();

  const result = mai.setValue("css=#missing", "x");

  assert.equal(result.ok, false);
  assert.equal(result.strategy, "none");
  assert.match(result.detail, /element not found/);
});

test("setValue omits change events when notifyChange is false", () => {
  const { mai, state, makeElement } = loadHelpers();
  const el = makeElement({ tagName: "INPUT" });
  state.matched = [el];

  const result = mai.setValue("css=#name", "quiet", { notifyChange: false });

  assert.equal(result.ok, true);
  assert.deepEqual(el.events.map((event) => event.type), ["input"]);
});

test("setValue appends to a Monaco editor through getValue", () => {
  const { mai, window, state, makeElement } = loadHelpers();
  const el = makeElement();
  state.matched = [el];
  const written = [];
  window.monaco = {
    editor: {
      getEditors: () => [{ getDomNode: () => el, getValue: () => "old", setValue: (text) => written.push(text) }],
    },
  };

  const result = mai.setValue("css=#code", "-new", { append: true });

  assert.equal(result.strategy, "monaco");
  assert.deepEqual(written, ["old-new"]);
});

test("setValue refuses a file input and points at setInputFiles", () => {
  const { mai, state, makeElement } = loadHelpers();
  const el = makeElement({ tagName: "INPUT", type: "file" });
  state.matched = [el];

  const result = mai.setValue("css=#upload", "C:/fixture.txt");

  assert.equal(result.ok, false);
  assert.equal(result.strategy, "file-input");
  assert.match(result.detail, /setInputFiles/);
});

/* --------------------------- URL and keys --------------------------- */

test("normalizeUrl leaves explicit schemes untouched", () => {
  assert.equal(normalizeUrl("file:///C:/fixture.html"), "file:///C:/fixture.html");
  assert.equal(normalizeUrl("about:blank"), "about:blank");
  assert.equal(normalizeUrl("data:text/html,x"), "data:text/html,x");
  assert.equal(normalizeUrl("edge://version/"), "edge://version/");
  assert.equal(normalizeUrl("example.com"), "https://example.com");
  assert.equal(normalizeUrl(""), "about:blank");
});

test("keyParams canonicalizes modifiers and named keys", () => {
  const command = keyParams("Cmd+A");
  assert.equal(command.modifiers, 4);
  assert.equal(command.key, "a");
  assert.equal(command.code, "KeyA");

  const enter = keyParams("enter");
  assert.equal(enter.key, "Enter");
  assert.equal(enter.code, "Enter");

  const shifted = keyParams("Shift+1");
  assert.equal(shifted.modifiers & 8, 8);
  assert.equal(shifted.key, "!");
  assert.equal(shifted.code, "Digit1");

  const bang = keyParams("!");
  assert.equal(bang.key, "!");
  assert.equal(bang.code, "Digit1");
  assert.equal(bang.modifiers & 8, 8);
});

test("keyParams uses the physical letter code without inventing Shift", () => {
  const upper = keyParams("A");
  assert.equal(upper.key, "a");
  assert.equal(upper.modifiers & 8, 0);
  assert.equal(upper.code, "KeyA");
});

/* --------------------------- bridge config --------------------------- */

const bridgeDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "raw-bridge-test-"));

test("readBridgeConfig reads the token and port the installer wrote", () => {
  const dir = bridgeDir();
  fs.writeFileSync(path.join(dir, "edge-bridge.json"), JSON.stringify({ version: 1, token: "abc-123", port: 9444 }));

  assert.deepEqual({ ...readBridgeConfig(dir) }, { token: "abc-123", port: 9444 });

  fs.rmSync(dir, { recursive: true, force: true });
});

test("readBridgeConfig degrades quietly on a missing or malformed config", () => {
  const dir = bridgeDir();

  assert.deepEqual({ ...readBridgeConfig(dir) }, {});

  fs.writeFileSync(path.join(dir, "edge-bridge.json"), "{ this is not json");
  assert.deepEqual({ ...readBridgeConfig(dir) }, {});

  fs.rmSync(dir, { recursive: true, force: true });
});

test("readBridgeConfig rejects an empty token and a non-numeric port", () => {
  const dir = bridgeDir();
  fs.writeFileSync(path.join(dir, "edge-bridge.json"), JSON.stringify({ token: "", port: "9333" }));

  assert.deepEqual({ ...readBridgeConfig(dir) }, { token: undefined, port: undefined });

  fs.rmSync(dir, { recursive: true, force: true });
});

/* ------------------------------ pointer ------------------------------ */

test("modifierMask maps names to the CDP modifier bitmask", () => {
  assert.equal(modifierMask(), 0);
  assert.equal(modifierMask(["alt"]), 1);
  assert.equal(modifierMask(["ctrl"]), 2);
  assert.equal(modifierMask(["meta"]), 4);
  assert.equal(modifierMask(["shift"]), 8);
  assert.equal(modifierMask(["Alt", "Shift"]), 9);
  assert.equal(modifierMask(["command"]), 4);
  assert.equal(modifierMask(["something-else"]), 0);
});

test("interpolatePath walks the whole line and lands exactly on the target", () => {
  const points = interpolatePath({ x: 0, y: 0 }, { x: 10, y: 0 }, 5);

  assert.deepEqual(points, [
    { x: 2, y: 0 },
    { x: 4, y: 0 },
    { x: 6, y: 0 },
    { x: 8, y: 0 },
    { x: 10, y: 0 },
  ]);
  assert.deepEqual(points.at(-1), { x: 10, y: 0 });
});

test("interpolatePath never repeats a point on a short drag", () => {
  const points = interpolatePath({ x: 0, y: 0 }, { x: 3, y: 0 }, 3);

  assert.deepEqual(points, [
    { x: 1, y: 0 },
    { x: 2, y: 0 },
    { x: 3, y: 0 },
  ]);
  assert.equal(new Set(points.map((p) => `${p.x},${p.y}`)).size, points.length);
});

test("interpolatePath clamps the step count and always yields the target last", () => {
  assert.equal(interpolatePath({ x: 0, y: 0 }, { x: 100, y: 0 }, 500).length, 200);
  assert.equal(interpolatePath({ x: 0, y: 0 }, { x: 100, y: 0 }, 0).length, 1);
  assert.deepEqual(interpolatePath({ x: 4, y: 9 }, { x: 40, y: 90 }, 0), [{ x: 40, y: 90 }]);
});

test("readBridgeConfig reads the chrome config and tolerates a BOM", () => {
  const dir = bridgeDir();
  fs.writeFileSync(path.join(dir, "chrome-bridge.json"), "﻿" + JSON.stringify({ token: "chrome-token", port: 9334 }));

  assert.deepEqual({ ...readBridgeConfig(dir, "chrome-bridge.json") }, { token: "chrome-token", port: 9334 });

  fs.rmSync(dir, { recursive: true, force: true });
});

test("visibilityReader honors visibility:visible override and hides elements slotted into opacity:0 shadow wrapper", () => {
  const { mai, window, state, makeElement } = loadHelpers();
  const hiddenAncestor = makeElement({ tagName: "DIV" });
  const visibleChild = makeElement({ tagName: "BUTTON", parentElement: hiddenAncestor, innerText: "Override" });
  const shadowWrapper = makeElement({ tagName: "DIV" });
  const slotEl = makeElement({ tagName: "SLOT", parentElement: shadowWrapper });
  const slottedChild = makeElement({ tagName: "BUTTON", assignedSlot: slotEl, innerText: "Slotted" });
  state.matched = [visibleChild, slottedChild];
  window.getComputedStyle = (el) => {
    if (el === hiddenAncestor) return { visibility: "hidden", display: "block", opacity: "1" };
    if (el === visibleChild) return { visibility: "visible", display: "block", opacity: "1" };
    if (el === shadowWrapper) return { visibility: "visible", display: "block", opacity: "0" };
    return { visibility: "visible", display: "block", opacity: "1" };
  };
  const snap = mai.snapshot({ max: 20 });
  assert.match(snap, /"Override"/);
  assert.doesNotMatch(snap, /"Slotted"/);
});

test("describe returns observable geometry for off-viewport same-origin iframe elements without throwing", () => {
  const { mai, document, window, state, makeElement } = loadHelpers();
  window.innerWidth = 1000;
  window.innerHeight = 800;
  const frame = makeElement({
    ownerDocument: document,
    tagName: "IFRAME",
    offsetWidth: 400,
    offsetHeight: 200,
    clientLeft: 2,
    clientTop: 2,
    getBoundingClientRect: () => ({ left: 1200, top: 20, right: 1600, bottom: 220, width: 400, height: 200 }),
  });
  const childDoc = {
    querySelectorAll: (sel) => (sel === "#offscreen" ? [btn] : []),
    elementFromPoint: () => btn,
  };
  const childWin = {
    frameElement: frame,
    document: childDoc,
    innerWidth: 396,
    innerHeight: 196,
    getComputedStyle: () => ({ visibility: "visible", display: "block", opacity: "1", position: "static", overflow: "visible", paddingLeft: "0px", paddingTop: "0px" }),
  };
  childDoc.defaultView = childWin;
  frame.contentDocument = childDoc;
  const btn = makeElement({
    ownerDocument: childDoc,
    tagName: "BUTTON",
    innerText: "Offscreen",
    getBoundingClientRect: () => ({ left: 10, top: 10, right: 90, bottom: 40, width: 80, height: 30 }),
  });
  window.getComputedStyle = (el) => {
    if (el === frame) return { visibility: "visible", display: "block", opacity: "1", position: "static", overflow: "visible", paddingLeft: "10px", paddingTop: "20px" };
    return { visibility: "visible", display: "block", opacity: "1", position: "static", overflow: "visible" };
  };
  state.matched = [btn];
  const info = mai.describe(btn);
  assert.equal(info.box.left, 1222);
  assert.equal(info.box.top, 52);
  assert.equal(info.box.width, 80);
  assert.equal(info.box.height, 30);
  assert.throws(() => mai.rect(btn), /fully clipped/);
});

test("fixed-position iframe escapes non-containing overflow:hidden ancestor and maps iframe padding", () => {
  const { mai, document, window, makeElement } = loadHelpers();
  window.innerWidth = 1000;
  window.innerHeight = 800;
  const clipParent = makeElement({
    ownerDocument: document,
    tagName: "DIV",
    offsetWidth: 50,
    offsetHeight: 50,
    clientLeft: 0,
    clientTop: 0,
    clientWidth: 50,
    clientHeight: 50,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 50, bottom: 50, width: 50, height: 50 }),
  });
  const frame = makeElement({
    ownerDocument: document,
    parentElement: clipParent,
    tagName: "IFRAME",
    offsetWidth: 300,
    offsetHeight: 200,
    clientLeft: 4,
    clientTop: 6,
    getBoundingClientRect: () => ({ left: 100, top: 100, right: 400, bottom: 300, width: 300, height: 200 }),
  });
  const childDoc = {};
  const childWin = {
    frameElement: frame,
    document: childDoc,
    innerWidth: 200,
    innerHeight: 100,
    getComputedStyle: () => ({ visibility: "visible", display: "block", opacity: "1", position: "static", overflow: "visible" }),
  };
  childDoc.defaultView = childWin;
  frame.contentDocument = childDoc;
  const btn = makeElement({
    ownerDocument: childDoc,
    tagName: "BUTTON",
    getBoundingClientRect: () => ({ left: 10, top: 20, right: 50, bottom: 60, width: 40, height: 40 }),
  });
  document.elementFromPoint = () => frame;
  childDoc.elementFromPoint = () => btn;
  window.getComputedStyle = (el) => {
    if (el === clipParent) return { visibility: "visible", display: "block", opacity: "1", position: "static", overflow: "hidden", overflowX: "hidden", overflowY: "hidden" };
    if (el === frame) return { visibility: "visible", display: "block", opacity: "1", position: "fixed", overflow: "visible", paddingLeft: "50px", paddingTop: "30px" };
    return { visibility: "visible", display: "block", opacity: "1", position: "static", overflow: "visible" };
  };
  const r = mai.rect(btn);
  // ox = 100 + 4 + 50 = 154, oy = 100 + 6 + 30 = 136; btn center = (30, 40) -> (184, 176)
  assert.equal(r.x, 184);
  assert.equal(r.y, 176);
});

test("PageHandle never replays fill, selectOption, or setValue after -32000 missing-context error", async () => {
  const sideEffects = { fill: 0, select: 0, setValue: 0 };
  const cdp = {
    on: () => () => {},
    async send(method, params) {
      if (method !== "Runtime.evaluate") return {};
      const expr = String(params?.expression ?? "");
      if (expr.includes("HELPERS_VER")) return { result: { value: { ok: true, strategy: "input", length: 4 } } };
      if (expr.includes("setValue") && expr.includes("fill-val")) sideEffects.fill++;
      else if (expr.includes("setValue") && expr.includes("set-val")) sideEffects.setValue++;
      else if (expr.includes("SELECT")) sideEffects.select++;
      throw Object.assign(new Error("Cannot find context with specified id"), { cdpCode: -32000 });
    },
  };
  const page = new PageHandle(cdp, "ws://127.0.0.1/devtools/page/1", new Set());
  // Warm install once via fill so subsequent calls go through the warm helper path.
  await page.fill("#input", "warm");
  await assert.rejects(() => page.fill("#input", "fill-val"), /Cannot find context with specified id/);
  await assert.rejects(() => page.selectOption("#sel", "opt"), /Cannot find context with specified id/);
  await assert.rejects(() => page.setValue("#input", "set-val"), /Cannot find context with specified id/);
  assert.deepEqual(sideEffects, { fill: 1, select: 1, setValue: 1 });
});

test("PageHandle deduplicates concurrent Accessibility.enable and clears cache on cdpSend Accessibility.disable", async () => {
  let enableCalls = 0;
  let releaseEnable;
  const cdp = {
    on: () => () => {},
    send(method) {
      if (method === "Accessibility.enable") {
        enableCalls++;
        return new Promise((resolve) => {
          releaseEnable = () => resolve({});
        });
      }
      if (method === "Accessibility.disable") return Promise.resolve({});
      if (method === "Accessibility.getFullAXTree") {
        return Promise.resolve({ nodes: [{ nodeId: "1", role: { value: "button" }, name: { value: "Go" } }] });
      }
      return Promise.resolve({});
    },
  };
  const page = new PageHandle(cdp, "ws://127.0.0.1/devtools/page/2", new Set());
  const first = page.axSnapshot();
  const second = page.axSnapshot();
  assert.equal(enableCalls, 1, "concurrent cold axSnapshot calls must share one Accessibility.enable");
  releaseEnable();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.length, 1);
  assert.equal(b.length, 1);
  await page.axSnapshot();
  assert.equal(enableCalls, 1, "warm axSnapshot reuses cached enabled state");
  await page.cdpSend("Accessibility.disable");
  const third = page.axSnapshot();
  assert.equal(enableCalls, 2, "cdpSend Accessibility.disable must invalidate the cache");
  releaseEnable();
  await third;
});
