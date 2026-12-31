import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { exerciseDraftBaseline } from "../test-support/draft-baseline.mjs";

const packageRoot = path.resolve(process.env.RAW_TEST_PACKAGE_ROOT || path.join(import.meta.dirname,".."));
const runtime = path.join(packageRoot,"dist/browser.js");
assert.ok(fs.existsSync(runtime),"selected package is missing dist/browser.js");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "raw-browser-smoke-"));
const profile = path.join(root, "profile");
const downloads = path.join(root, "downloads");

// Pick an unused dedicated port before importing browser.ts, which reads the
// setting once. The smoke test never attaches to a user's persistent browser.
const probe = http.createServer();
await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
const probeAddress = probe.address();
if (!probeAddress || typeof probeAddress === "string") throw new Error("could not reserve a browser debug port");
const debugPort = probeAddress.port;
await new Promise((resolve) => probe.close(resolve));

process.env.RAW_HOME = root;
process.env.RAW_BROWSER_PORT = String(debugPort);
process.env.RAW_BROWSER_PROFILE = profile;
process.env.RAW_DOWNLOAD_DIR = downloads;
process.env.RAW_BROWSER_HEADLESS = "1";
// Windows CI runners can be slow to start a cold browser.
process.env.RAW_BROWSER_LAUNCH_TIMEOUT_MS = "60000";
process.env.RAW_BROWSER_EXTERNAL_BRIDGE = "0";
const { closeBrowser, runBrowserScript } = await import(pathToFileURL(runtime).href);
console.log("Direct Chrome runtime",process.env.RAW_TEST_PACKAGE_ROOT ? "unpacked" : "checkout");

const html = `<!doctype html>
<input id="name" aria-label="Name">
<select id="choice"><option value="a">A</option><option value="b">Label B</option></select>
<a id="download" href="/download" download="fixture.txt">Download</a>
<div id="shadow-host"></div>
<iframe srcdoc="<button id='b' onclick='document.body.dataset.hit=1'>Go</button>"></iframe>
<script>
  const root = document.getElementById('shadow-host').attachShadow({ mode: 'open' });
  root.innerHTML = '<button id="shadow-btn" onclick="document.body.dataset.shadow=1">Shadow</button>';
</script>`;
const server = http.createServer((req, res) => {
  if (req.url === "/download") {
    res.setHeader("content-type", "text/plain");
    res.setHeader("content-disposition", 'attachment; filename="fixture.txt"');
    res.end("download fixture");
    return;
  }
  res.setHeader("content-type", "text/html; charset=utf-8");
  if (req.url === "/geometry-frame") {
    res.end('<style>body{margin:0}</style><iframe style="border:4px solid;width:300px;height:120px" src="/geometry-nested"></iframe>');
    return;
  }
  if (req.url === "/geometry-nested") {
    res.end('<style>body{margin:0}</style><button id="clipped" style="position:absolute;left:100px;top:10px;width:240px;height:35px" onclick="this.dataset.hit=1">Clipped nested</button>');
    return;
  }
  if (req.url === "/geometry-fixed") {
    res.end('<style>body{margin:0}</style><div id="host"></div><script>document.querySelector("#host").attachShadow({mode:"open"}).innerHTML = `<button id="fixed-btn" style="position:absolute;left:10px;top:10px;width:120px;height:36px" onclick="this.dataset.hit=1">Fixed frame btn</button>`;</script>');
    return;
  }
  if (req.url === "/geometry-padded") {
    res.end('<style>body{margin:0}</style><button id="padded-btn" style="position:absolute;left:10px;top:10px;width:120px;height:36px" onclick="this.dataset.hit=1">Padded frame btn</button>');
    return;
  }
  if (req.url === "/geometry-inner-clip") {
    res.end('<style>body{margin:0}</style><div style="width:40px;height:40px;overflow:clip;position:relative"><button id="inner-clipped-btn" style="position:absolute;left:90px;top:10px;width:80px;height:30px" onclick="this.dataset.hit=1">Inner clipped</button></div>');
    return;
  }
  if (req.url === "/geometry-offscreen") {
    res.end('<style>body{margin:0}</style><button id="offscreen-btn" style="position:absolute;left:10px;top:10px;width:100px;height:30px" onclick="this.dataset.hit=1">Offscreen btn</button>');
    return;
  }
  res.end(html);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
if (!address || typeof address === "string") throw new Error("could not start smoke-test server");
const url = `http://127.0.0.1:${address.port}`;
const script = `
  await page.goto(${JSON.stringify(url)});
  await page.fill("#name", "raw user");
  await page.selectOption("#choice", { label: "Label B" });
  if (await page.eval("Promise.resolve(1n)") !== 1n || !Object.is(await page.eval("-0"), -0) || !Number.isNaN(await page.eval("NaN"))) {
    throw new Error("page.eval changed CDP special values");
  }
  if (await page.eval("{ answer: 42 }") !== 42) throw new Error("page.eval changed script completion");
  if (await page.eval("document.querySelector('#name').value") !== "raw user") throw new Error("fill did not land");
  if (await page.eval("document.querySelector('#choice').value") !== "b") throw new Error("select did not land");
  await page.waitForFunction("async () => true", { timeout: 2000 });
  await page.click("css=#shadow-btn");
  if (await page.eval("document.body.dataset.shadow") !== "1") throw new Error("shadow-DOM click did not land");
  await page.waitForSelector("role=button[name=Go]");
  const found = await page.find("role=button[name=Go]");
  if (!found || found.tag !== "button") throw new Error("button in iframe was not found");
  await page.click("role=button[name=Go]");
  const hit = await page.eval("document.querySelector('iframe').contentDocument.body.dataset.hit");
  if (hit !== "1") throw new Error("iframe click did not land");
  const downloaded = await page.waitForDownload(() => page.click("#download"), { timeoutMs: 20000 });
  if (downloaded.bytes !== 16) throw new Error("download size mismatch: " + downloaded.bytes);
  if (!downloaded.id) throw new Error("download result has no id for cancelDownload");
  const shot = await page.screenshot();
  if (!shot.attached || !shot.bytes) throw new Error("screenshot was not attached");
  const elementShot = await page.screenshot({ element: "#name" });
  if (!elementShot.bytes) throw new Error("element screenshot produced nothing");
  const frames = await page.frames();
  if (!Array.isArray(frames) || frames.length < 2) throw new Error("frame tree did not include the iframe");
  const axSend = page.cdp.send.bind(page.cdp);
  let axEnableCount = 0;
  page.cdp.send = (method, ...args) => {
    if (method === "Accessibility.enable") axEnableCount++;
    return axSend(method, ...args);
  };
  const [ax, axConcurrent] = await Promise.all([page.axSnapshot(), page.axSnapshot()]);
  if (!Array.isArray(ax) || !ax.length) throw new Error("accessibility snapshot was empty");
  if (!Array.isArray(axConcurrent) || !axConcurrent.length) throw new Error("concurrent accessibility snapshot was empty");
  if (axEnableCount !== 1) throw new Error("concurrent cold axSnapshot sent Accessibility.enable " + axEnableCount + " times");
  await page.cdpSend("Accessibility.disable");
  await page.axSnapshot();
  page.cdp.send = axSend;
  if (axEnableCount !== 2) throw new Error("cdpSend Accessibility.disable did not invalidate AX cache (" + axEnableCount + ")");
  const smallAx = await page.axSnapshot({ max: 1.9 });
  if (smallAx.length !== 1) throw new Error('accessibility fractional limit changed');
  const snapshotRef = async (label) => {
    const line = (await page.snapshot()).split("\\n").find((line) => line.includes('"' + label + '"'));
    if (!line) throw new Error("snapshot missing " + label);
    return Number(line.slice(1, line.indexOf("]")));
  };
  const nameRef = await snapshotRef("raw user Name");
  await page.eval("document.body.append(document.querySelector('#name'))");
  if (!(await page.find(nameRef))) throw new Error("moving a connected node invalidated its ref");
  await page.eval("document.querySelector('#name').replaceWith(document.querySelector('#name').cloneNode(true))");
  let staleClickRejected = false;
  try { await page.click(nameRef); } catch (error) { staleClickRejected = /element not found/.test(error.message); }
  if (!staleClickRejected) throw new Error("stale click was not rejected");
  let staleFillRejected = false;
  try { await page.fill(String(nameRef), "wrong target"); } catch (error) { staleFillRejected = /element not found/.test(error.message); }
  if (!staleFillRejected) throw new Error("stale fill was not rejected");
  if (await page.eval("document.querySelector('#name').value") !== "raw user") throw new Error("stale fill changed replacement");
  const shadowRef = await snapshotRef("Shadow");
  await page.eval("document.querySelector('#shadow-host').remove()");
  if (await page.find(shadowRef)) throw new Error("removed shadow root kept its ref");
  const frameRef = await snapshotRef("Go");
  await page.eval("document.querySelector('iframe').srcdoc = '<button>After</button>'");
  await page.waitForFunction("() => document.querySelector('iframe').contentDocument?.body?.textContent === 'After'", { timeout: 2000 });
  if (await page.find(frameRef)) throw new Error("navigated iframe kept its old ref");
  const removedFrameRef = await snapshotRef("After");
  await page.eval("document.querySelector('iframe').remove()");
  if (await page.find(removedFrameRef)) throw new Error("removed iframe kept its ref");
  console.log("snapshot ref identity, stale click/fill, shadow removal, and iframe lifecycle passed");
  await page.eval(${JSON.stringify(`document.body.insertAdjacentHTML('beforeend', '<div id="clip" style="width:160px;height:90px;overflow:clip;transform:scale(1.2);transform-origin:0 0"><iframe id="geometry" style="border:8px solid;width:300px;height:200px" src="/geometry-frame"></iframe></div>'); void 0`)});
  await page.waitForSelector('#clipped');
  const clippedRect = await page.eval("window.__mai.rect(window.__mai.find('#clipped'))");
  if (!(clippedRect.w > 0 && clippedRect.w < 240)) throw new Error('nested frame action rect was not clipped');
  await page.click('#clipped');
  if (await page.eval("document.querySelector('#geometry').contentDocument.querySelector('iframe').contentDocument.querySelector('#clipped').dataset.hit") !== '1') throw new Error('nested border/scale/clip click missed');
  await page.eval("document.querySelector('#clip').style.transform='rotate(12deg)'; void 0");
  if (!(await page.find('#clipped'))) throw new Error('read-only find failed on rotated iframe');
  let unsafeRejected = false;
  try { await page.click('#clipped'); } catch (e) { unsafeRejected = /non-axis-aligned/.test(e.message); }
  if (!unsafeRejected) throw new Error('rotated frame was not rejected');
  await page.eval("document.querySelector('#clip').style.transform='scale(1.2)'; document.querySelector('#clip').style.width='0px'; void 0");
  if (!(await page.find('#clipped'))) throw new Error('read-only find failed on clipped iframe');
  let clippedRejected = false;
  try { await page.click('#clipped'); } catch (e) { clippedRejected = /fully clipped/.test(e.message); }
  if (!clippedRejected) throw new Error('fully clipped frame was not rejected');
  await page.eval("document.querySelector('#clip').remove(); void 0");
  // P1-1: position:fixed iframe escapes non-containing overflow:hidden ancestor.
  await page.eval(${JSON.stringify(`document.body.insertAdjacentHTML('beforeend', '<div id="fixed-wrap" style="width:10px;height:10px;overflow:hidden"><iframe id="fixed-frame" style="position:fixed;left:40px;top:40px;width:200px;height:90px;border:2px solid;z-index:20" src="/geometry-fixed"></iframe></div>'); void 0`)});
  await page.waitForSelector('#fixed-btn');
  await page.click('#fixed-btn');
  if (await page.eval("document.querySelector('#fixed-frame').contentDocument.querySelector('#host').shadowRoot.querySelector('#fixed-btn').dataset.hit") !== '1') throw new Error('position:fixed iframe Shadow DOM click did not land');
  await page.eval("document.querySelector('#fixed-frame').style.pointerEvents='none'; void 0");
  let blockedFrameRejected = false;
  try { await page.click('#fixed-btn'); } catch (e) { blockedFrameRejected = /not hit-testable/.test(e.message); }
  if (!blockedFrameRejected) throw new Error('pointer-transparent iframe was accepted');
  if (!(await page.screenshot({ element: '#fixed-btn', inline: false })).bytes) throw new Error('read-only screenshot of pointer-transparent iframe failed');
  await page.eval("document.querySelector('#fixed-wrap').remove(); void 0");
  // P1-1: iframe with padding:50px maps into its content box, not border box.
  await page.eval(${JSON.stringify(`document.body.insertAdjacentHTML('beforeend', '<div id="pad-wrap" style="position:fixed;left:40px;top:40px;z-index:20"><button id="pad-decoy" style="position:absolute;left:10px;top:10px;width:40px;height:40px" onclick="this.dataset.decoy=1">Decoy</button><iframe id="padded-frame" style="box-sizing:content-box;border:4px solid;padding:50px;width:180px;height:80px;background:white" src="/geometry-padded"></iframe></div>'); void 0`)});
  await page.waitForSelector('#padded-btn');
  await page.click('#padded-btn');
  if (await page.eval("document.querySelector('#padded-frame').contentDocument.querySelector('#padded-btn').dataset.hit") !== '1') throw new Error('padded iframe click missed inner target');
  await page.eval("document.querySelector('#padded-frame').contentDocument.querySelector('#padded-btn').style.pointerEvents='none'; void 0");
  let blockedTargetRejected = false;
  try { await page.click('#padded-btn'); } catch (e) { blockedTargetRejected = /not hit-testable/.test(e.message); }
  if (!blockedTargetRejected) throw new Error('target was accepted when only its ancestor was hit');
  if (await page.eval("document.querySelector('#pad-decoy').dataset.decoy || ''") !== '') throw new Error('padded iframe click hit outer decoy');
  await page.eval("document.querySelector('#pad-wrap').remove(); void 0");
  // P1-1: inner overflow:clip ancestor inside iframe must reject occluded target.
  await page.eval(${JSON.stringify(`document.body.insertAdjacentHTML('beforeend', '<iframe id="inner-clip-frame" style="position:fixed;left:40px;top:40px;width:220px;height:100px;border:0;z-index:20" src="/geometry-inner-clip"></iframe>'); void 0`)});
  await page.waitForSelector('#inner-clipped-btn', { state: 'attached' });
  let innerClippedRejected = false;
  try { await page.click('#inner-clipped-btn'); } catch (e) { innerClippedRejected = /fully clipped|occluded/.test(e.message); }
  if (!innerClippedRejected) throw new Error('inner overflow:clip occluded target was not rejected');
  await page.eval("document.querySelector('#inner-clip-frame').remove(); void 0");
  // P1-2: off-viewport same-origin iframe target returns observable box from find/findAll without throwing.
  await page.eval(${JSON.stringify(`document.body.insertAdjacentHTML('beforeend', '<iframe id="offscreen-frame" style="position:fixed;left:1200px;top:20px;width:200px;height:80px;border:0" src="/geometry-offscreen"></iframe>'); void 0`)});
  await page.waitForSelector('#offscreen-btn', { state: 'attached' });
  const offscreenFound = await page.find('#offscreen-btn');
  if (!offscreenFound || offscreenFound.box.left < 1200 || offscreenFound.box.width !== 100) throw new Error('find failed for off-viewport iframe target: ' + JSON.stringify(offscreenFound));
  const offscreenAll = await page.findAll('#offscreen-btn');
  if (!Array.isArray(offscreenAll) || offscreenAll.length !== 1 || offscreenAll[0].box.left < 1200) throw new Error('findAll failed for off-viewport iframe target');
  let offscreenClickRejected = false;
  try { await page.click('#offscreen-btn'); } catch (e) { offscreenClickRejected = /fully clipped|occluded/.test(e.message); }
  if (!offscreenClickRejected) throw new Error('off-viewport fixed iframe click was not rejected');
  await page.eval("document.querySelector('#offscreen-frame').remove(); void 0");
  // P2-1: visibility:visible overrides hidden ancestor; slot projected into opacity:0 shadow wrapper is hidden.
  await page.eval(${JSON.stringify(`
    const vis = document.createElement('div');
    vis.id = 'vis-test';
    vis.innerHTML = '<div style="visibility:hidden"><button id="vis-override" style="visibility:visible">Visible Override</button></div><div style="display:contents"><button id="contents-child">Contents Child</button></div><div style="opacity:0"><button id="opacity-child">Opacity Hidden</button></div><div id="slot-host"><button id="slotted-hidden">Slotted Hidden</button></div>';
    document.body.appendChild(vis);
    const sr = document.getElementById('slot-host').attachShadow({ mode: 'open' });
    sr.innerHTML = '<div style="opacity:0"><slot></slot></div>';
    void 0;
  `)});
  const visElements = (await page.snapshot({ root: '#vis-test' })).split('## text')[0];
  if (!visElements.includes('Visible Override')) throw new Error('visibility:visible override was hidden in snapshot');
  if (!visElements.includes('Contents Child')) throw new Error('display:contents child was hidden in snapshot');
  if (visElements.includes('Opacity Hidden')) throw new Error('opacity:0 child was visible in snapshot');
  if (visElements.includes('Slotted Hidden')) throw new Error('button slotted into opacity:0 wrapper was visible in snapshot');
  if ((await page.find('#vis-override')).visible !== true) throw new Error('visibility:visible override reported visible=false');
  if ((await page.find('#slotted-hidden')).visible !== false) throw new Error('slotted opacity:0 button reported visible=true');
  await page.eval("document.querySelector('#vis-test').remove(); void 0");
  await page.waitForMutation('#name', { state: 'attached', timeout: 2000 });
  await page.eval("setTimeout(()=>document.body.insertAdjacentHTML('beforeend','<button id=mutated>Later</button>'),30); void 0");
  await page.waitForMutation('#mutated', { timeout: 2000 });
  await page.eval(${JSON.stringify(`document.body.insertAdjacentHTML('beforeend','<div id="many"></div>'); document.querySelector('#many').innerHTML = Array.from({length:1200},(_,i)=>'<button>Item '+i+'</button>').join(''); void 0`)});
  // References belong to the document, not to this list or this snapshot.
  const large = await page.snapshotData({ root: '#many', max: 2000 });
  if (large.truncated || large.elements.length !== 1200 ||
      new Set(large.elements.map(el => el.index)).size !== 1200 ||
      !large.elements.every((el, i) => el.tag === 'button' && el.label === 'Item ' + i) ||
      !large.snapshot.includes('[' + large.elements.at(-1).index + '] button "Item 1199"')) {
    throw new Error('large DOM snapshot missing, duplicated or reordered elements');
  }
  await page.eval("document.querySelector('#many').remove(); void 0");
  // P0: exact -32000 missing-context error must NEVER replay fill/select/setValue even after side effects ran.
  await page.eval("window.__sideEffects = 0; document.querySelector('#name').addEventListener('input', () => window.__sideEffects++); document.querySelector('#choice').addEventListener('change', () => window.__sideEffects++); void 0");
  const send = page.cdp.send.bind(page.cdp);
  const missingContext = 'Cannot find context with specified id';
  for (const [name, action] of [
    ['fill', () => page.fill('#name', 'no-replay')],
    ['selectOption', () => page.selectOption('#choice', 'a')],
    ['setValue', () => page.setValue('#name', 'set-once')],
  ]) {
    await page.eval('window.__sideEffects = 0; void 0');
    let evalAttempts = 0;
    page.cdp.send = async (method, ...args) => {
      const result = await send(method, ...args);
      if (method !== 'Runtime.evaluate') return result;
      evalAttempts++;
      throw Object.assign(new Error(missingContext), { cdpCode: -32000 });
    };
    let rejected = false;
    try {
      await action();
    } catch (e) {
      rejected = e.cdpCode === -32000 && e.message === missingContext;
    } finally {
      page.cdp.send = send;
    }
    if (!rejected || evalAttempts !== 1 || await page.eval('window.__sideEffects') !== 1) {
      throw new Error(name + ' did not propagate the CDP error after exactly one side effect');
    }
  }
  // Sentinel drop recovery still cleanly re-injects helpers once.
  await page.eval("delete window.__mai; delete globalThis.__rawHelpersVer; void 0");
  await page.fill('#name', 'sentinel-recovered');
  if (await page.eval("document.querySelector('#name').value") !== 'sentinel-recovered') throw new Error('sentinel helper recovery failed');
  console.log('iframe fixed/padding/clip geometry, offscreen find, visibility/slot, AX cache, and P0 no-replay passed');
  const first = await space("first");
  const firstPage = await first.newPage(${JSON.stringify(url)});
  await firstPage.eval("document.cookie='isolated=first'");
  const second = await space("second");
  const secondPage = await second.newPage(${JSON.stringify(url)});
  if (await secondPage.eval("document.cookie") !== "") throw new Error("browser spaces shared cookies");
  await first.close();
  await second.close();
  console.log("browser interaction, download, screenshot, iframe, and space isolation passed");
`;

async function terminateOwnedBrowser() {
  try {
    const marker = JSON.parse(fs.readFileSync(path.join(profile, ".raw-browser.json"), "utf8"));
    if (typeof marker.webSocketDebuggerUrl === "string") {
      await new Promise((resolve) => {
        const ws = new WebSocket(marker.webSocketDebuggerUrl);
        const timer = setTimeout(resolve, 2_000);
        const done = () => {
          clearTimeout(timer);
          resolve();
        };
        ws.addEventListener("open", () => ws.send(JSON.stringify({ id: 1, method: "Browser.close" })));
        ws.addEventListener("close", done, { once: true });
        ws.addEventListener("error", done, { once: true });
      });
    }
    if (!Number.isInteger(marker.pid)) return;
    if (process.platform === "win32") {
      spawnSync("taskkill.exe", ["/pid", String(marker.pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" });
    } else {
      try { process.kill(-marker.pid, "SIGTERM"); } catch { process.kill(marker.pid, "SIGTERM"); }
    }
  } catch {
    // The browser may have exited by itself or failed before writing a marker.
  }
  await delay(200);
}

async function removeTempRoot() {
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
      return;
    } catch (err) {
      // A browser that failed to start can still hold the profile open on
      // Windows. Reporting that permission error would hide the real failure.
      if (attempt === 29) {
        console.warn(`smoke: could not remove ${root}: ${err.message}`);
        return;
      }
      await delay(100);
    }
  }
}

try {
  const result = await runBrowserScript(script, { timeoutMs: 90_000 });
  console.log(result.text);
  assert.equal(result.text.startsWith("Error:"), false, result.text);
  assert.equal(result.images?.length, 2);
  assert.equal(fs.readFileSync(path.join(downloads, "fixture.txt"), "utf8"), "download fixture");
  await exerciseDraftBaseline(runBrowserScript);

  const ac = new AbortController();
  const cancelStarted = Date.now();
  setTimeout(() => ac.abort(), 100);
  const cancelled = await runBrowserScript("await sleep(10000)", { timeoutMs: 30_000, signal: ac.signal });
  assert.match(cancelled.text, /cancelled/i);
  assert.ok(Date.now() - cancelStarted < 5_000, cancelled.text);
  console.log("browser cancellation passed");

  const started = Date.now();
  const timed = await runBrowserScript("while (true) {}", { timeoutMs: 100 });
  assert.match(timed.text, /terminated/);
  assert.ok(Date.now() - started < 2500, timed.text);
  console.log("browser timeout isolation passed");
} finally {
  await closeBrowser();
  await terminateOwnedBrowser();
  await new Promise((resolve) => server.close(resolve));
  await removeTempRoot();
}
