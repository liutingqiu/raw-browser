import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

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
const { closeBrowser, runBrowserScript } = await import("../dist/browser.js");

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
  const ax = await page.axSnapshot();
  if (!Array.isArray(ax) || !ax.length) throw new Error("accessibility snapshot was empty");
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
  const clippedBox = await page.find('#clipped');
  if (!(clippedBox.box.width > 0 && clippedBox.box.width < 240)) throw new Error('nested frame was not clipped');
  await page.click('#clipped');
  if (await page.eval("document.querySelector('#geometry').contentDocument.querySelector('iframe').contentDocument.querySelector('#clipped').dataset.hit") !== '1') throw new Error('nested border/scale/clip click missed');
  await page.eval("document.querySelector('#clip').style.transform='rotate(12deg)'; void 0");
  let unsafeRejected = false;
  try { await page.click('#clipped'); } catch (e) { unsafeRejected = /non-axis-aligned/.test(e.message); }
  if (!unsafeRejected) throw new Error('rotated frame was not rejected');
  await page.eval("document.querySelector('#clip').style.transform='scale(1.2)'; document.querySelector('#clip').style.width='0px'; void 0");
  let clippedRejected = false;
  try { await page.click('#clipped'); } catch (e) { clippedRejected = /fully clipped/.test(e.message); }
  if (!clippedRejected) throw new Error('fully clipped frame was not rejected');
  await page.eval("document.querySelector('#clip').remove(); void 0");
  await page.waitForMutation('#name', { state: 'attached', timeout: 2000 });
  await page.eval("setTimeout(()=>document.body.insertAdjacentHTML('beforeend','<button id=mutated>Later</button>'),30); void 0");
  await page.waitForMutation('#mutated', { timeout: 2000 });
  await page.eval(${JSON.stringify(`document.body.insertAdjacentHTML('beforeend','<div id="many"></div>'); document.querySelector('#many').innerHTML = Array.from({length:1200},(_,i)=>'<button>Item '+i+'</button>').join(''); void 0`)});
  const large = await page.snapshot({ root: '#many', max: 2000 });
  if (!large.includes('[1199] button "Item 1199"')) throw new Error('large DOM snapshot truncated unexpectedly');
  await page.eval("document.querySelector('#many').remove(); void 0");
  const send = page.cdp.send.bind(page.cdp);
  let rejected = 0;
  page.cdp.send = (method, ...args) => {
    if (method === 'Runtime.evaluate' && rejected++ === 0) return Promise.reject(Object.assign(new Error('Cannot find context with specified id'), { cdpCode: -32000 }));
    return send(method, ...args);
  };
  await page.fill('#name', 'recovered');
  page.cdp.send = send;
  if (await page.eval("document.querySelector('#name').value") !== 'recovered') throw new Error('missing-context recovery failed');
  let replayCount = 0;
  page.cdp.send = (method, ...args) => {
    if (method === 'Runtime.evaluate') { replayCount++; return Promise.reject(Object.assign(new Error('Execution context was destroyed.'), { cdpCode: -32000 })); }
    return send(method, ...args);
  };
  try { await page.fill('#name', 'unsafe replay'); } catch { /* expected */ }
  page.cdp.send = send;
  if (replayCount !== 1) throw new Error('action was replayed after an ambiguous failure');
  console.log('nested frame clipping, border/scale geometry, transform rejection, mutation waits, and bounded context recovery passed');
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
