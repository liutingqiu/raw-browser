#!/usr/bin/env node
/** Real Chromium/CDP benchmark. Only disposable profiles and loopback fixtures.
 * node scripts/bench-browser.mjs [--repo path] [--json output.json]
 * Run the SAME harness against both builds, alternating their order per pair.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const args = process.argv.slice(2);
const arg = (key, fallback) => args.includes(key) ? args[args.indexOf(key) + 1] : fallback;
const repo = path.resolve(arg("--repo", path.join(import.meta.dirname, "..")));
const output = arg("--json", null);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "raw-dom-bench-"));
const profile = path.join(root, "profile");
const probe = http.createServer();
await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
const port = probe.address().port;
await new Promise((resolve) => probe.close(resolve));
Object.assign(process.env, {
  RAW_HOME: root, RAW_BROWSER_PORT: String(port), RAW_BROWSER_PROFILE: profile,
  RAW_DOWNLOAD_DIR: path.join(root, "downloads"), RAW_BROWSER_HEADLESS: "1",
  RAW_BROWSER_LAUNCH_TIMEOUT_MS: "60000",
});
const { closeBrowser, runBrowserScript } = await import(pathToFileURL(path.join(repo, "dist/browser.js")));

const html = `<!doctype html><title>DOM benchmark</title>
<style>body{margin:0}.row{height:24px}iframe{border:0;width:500px;height:180px}#fixed{position:fixed;top:0;right:0;background:white}</style>
<div id="fixed"><button id="click" onclick="this.dataset.hits=String(+(this.dataset.hits||0)+1)">Action</button><input id="fill"><select id="select"><option>a</option><option>b</option></select></div>
<div style="display:none"><button>Hidden</button></div><div style="opacity:0"><button>Transparent</button></div>
<div style="visibility:hidden"><button>Hidden ancestor</button></div>
<label for="labelled">Pick <span style="display:none">SECRET</span><span>field</span></label><input id="labelled">
<button aria-labelledby="the-name" title="help"><span style="display:none">SECRET</span>Shown</button><span id="the-name">Named</span>
${"<section>".repeat(24)}<main id="large">${Array.from({ length: 1200 }, (_, i) => `<div class="row"><span>Row ${i}</span><button>Choose ${i}</button></div>`).join("")}</main>${"</section>".repeat(24)}
<div id="shadow"></div><iframe src="/frame"></iframe>
<script>document.querySelector('#shadow').attachShadow({mode:'open'}).innerHTML='<button id="shadow-click">Shadow</button>';</script>`;
const server = http.createServer((req, res) => {
  res.setHeader("content-type", "text/html; charset=utf-8");
  res.end(req.url === "/frame" ? '<button id="frame-click">Frame</button><iframe style="border:0" src="/nested"></iframe>'
    : req.url === "/nested" ? '<button id="nested-click">Nested</button>' : html);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${server.address().port}`;
const script = `
await page.goto(${JSON.stringify(url)}).catch(e=>{throw new Error('goto: '+e.message)});
await page.waitForSelector('#nested-click').catch(e=>{throw new Error('wait nested: '+e.message)});
await page.cdp.send('Performance.enable').catch(e=>{throw new Error('Performance.enable: '+e.message)});
const results = {};
const summarize = (s) => {
  const a = s.toSorted((a,b) => a-b);
  const pick = (q) => a[Math.min(a.length - 1, Math.max(0, Math.ceil(a.length * q) - 1))];
  return { meanMs:s.reduce((a,b)=>a+b,0)/s.length, p50Ms:pick(0.5), p95Ms:pick(0.95), count:s.length };
};
const originalSend = page.cdp.send.bind(page.cdp);
let calls = {};
page.cdp.send = (method, ...args) => { calls[method] = (calls[method] || 0)+1; return originalSend(method, ...args); };
const metrics = async () => Object.fromEntries((await originalSend('Performance.getMetrics').catch(e=>{throw new Error('getMetrics: '+e.message)})).metrics.map(m=>[m.name,m.value]));
const bench = async (name, fn, n=30, beforeEach=null) => {
  const action = async()=>{try{return await fn()}catch(e){throw new Error(name+': '+e.message)}};
  for(let i=0;i<5;i++) { if(beforeEach) await beforeEach(); await action(); }
  const before = await metrics();
  calls = {};
  const samples = [];
  for(let i=0;i<n;i++) {
    if(beforeEach) await beforeEach();
    const t=performance.now();
    await action();
    samples.push(performance.now()-t);
  }
  const after = await metrics();
  results[name] = {...summarize(samples), cdpCalls:{...calls}, layoutCount:after.LayoutCount-before.LayoutCount, layoutMs:(after.LayoutDuration-before.LayoutDuration)*1000, styleCount:after.RecalcStyleCount-before.RecalcStyleCount};
};
await bench('snapshot_large',()=>page.snapshot({max:2000}));
await bench('snapshot_viewport',()=>page.snapshot({scope:'viewport',max:2000}));
await bench('text_body',()=>page.text());
await bench('text_locator',()=>page.text('text=Choose 1199'));
await bench('text_locator_many',()=>page.text('text=Choose'));
await bench('click',()=>page.click('#click'));
await bench('fill',()=>page.fill('#fill','value'));
await bench('wait',()=>page.waitForSelector('#click'));
await bench('wait_mutation_satisfied',()=>page.waitForMutation('#click',{timeout:1000}));
await page.eval(\`
  window.__benchObserverInstalls = 0;
  const observe = MutationObserver.prototype.observe;
  MutationObserver.prototype.observe = function (...args) {
    const result = observe.apply(this, args);
    window.__benchObserverInstalls++;
    setTimeout(() => document.body.insertAdjacentHTML('beforeend', '<button id=mut-bench>Mutated</button>'), 5);
    return result;
  };
  window.__restoreBenchObserver = () => { MutationObserver.prototype.observe = observe; };
  void 0;
\`);
await bench(
  'wait_mutation_observed',
  ()=>page.waitForMutation('#mut-bench',{timeout:1000}),
  15,
  async()=>{
    await originalSend('Runtime.evaluate',{expression:"document.querySelector('#mut-bench')?.remove(); void 0"});
  },
);
results.observerInstalls = await page.eval("window.__restoreBenchObserver(); document.querySelector('#mut-bench')?.remove(); window.__benchObserverInstalls");
await bench('select',()=>page.selectOption('#select','b'));
await bench('press',()=>page.press('Shift'));
await bench('eval',()=>page.eval('1+1'));
await bench('shadow',()=>page.text('#shadow-click'));
await bench('iframe_nested',()=>page.text('#nested-click'));
await bench('iframe_click',()=>page.click('#nested-click'),15);
await bench('frames',()=>page.frames());
await bench('ax',()=>page.axSnapshot({max:50}),15);
await bench('screenshot',()=>page.screenshot({path:${JSON.stringify(path.join(root, "bench.png"))},inline:false}),15);
await bench('actions_10',async()=>{for(let i=0;i<5;i++){await page.fill('#fill','x');await page.click('#click');}},15);
await bench(
  'cold_helper',
  ()=>page.snapshot({max:20}),
  15,
  async()=>{
    await originalSend('Runtime.evaluate',{expression:'delete window.__mai; delete globalThis.__rawHelpersVer'});
    page.installed=false;
  },
);
// Deterministic counters explain work saved independently of noisy wall time.
await page.eval(\
  \"window.__counts={style:0,rect:0,text:0}; const cs=window.getComputedStyle; window.getComputedStyle=(...a)=>{__counts.style++;return cs(...a)}; const br=Element.prototype.getBoundingClientRect; Element.prototype.getBoundingClientRect=function(){__counts.rect++;return br.call(this)}; const it=Object.getOwnPropertyDescriptor(HTMLElement.prototype,'innerText'); Object.defineProperty(HTMLElement.prototype,'innerText',{...it,get(){__counts.text++;return it.get.call(this)}}); void 0;\"\
);
const snapshot = await page.snapshot({max:2000});
results.snapshotWork = await page.eval('({...__counts})');
results.snapshot = { length:snapshot.length, sha256:(await import('node:crypto')).createHash('sha256').update(snapshot.replace(${JSON.stringify(url)},'http://fixture')).digest('hex') };
results.browser = await originalSend('Browser.getVersion').catch(e=>({error:e.message}));
console.log(JSON.stringify(results));
`;

try {
  const result = await runBrowserScript(script, { timeoutMs: 180_000 });
  assert.equal(result.failed, undefined, result.text);
  assert.equal(result.text.startsWith("Error:"), false, result.text);
  const data = JSON.parse(result.text);
  assert.equal(data.observerInstalls, 5 + data.wait_mutation_observed.count);
  data.node = process.version;
  data.platform = `${process.platform}/${process.arch}`;
  data.harnessSha256 = createHash("sha256").update(fs.readFileSync(import.meta.filename)).digest("hex");
  if (output) fs.writeFileSync(output, JSON.stringify(data, null, 2) + "\n");
  for (const [name, value] of Object.entries(data)) {
    if (value?.meanMs !== undefined) console.log(`${name.padEnd(22)} ${value.meanMs.toFixed(3)} ms  p95 ${value.p95Ms.toFixed(3)}  CDP ${JSON.stringify(value.cdpCalls)}  layouts ${value.layoutCount}`);
  }
  console.log(`snapshot work ${JSON.stringify(data.snapshotWork)}`);
} finally {
  await closeBrowser();
  // Only the browser launched above owns this fresh profile marker.
  try {
    const marker = JSON.parse(fs.readFileSync(path.join(profile, ".raw-browser.json"), "utf8"));
    await new Promise((resolve) => {
      const ws = new WebSocket(marker.webSocketDebuggerUrl);
      const timer = setTimeout(resolve, 2000);
      ws.addEventListener("open", () => ws.send(JSON.stringify({ id: 1, method: "Browser.close" })));
      ws.addEventListener("close", () => { clearTimeout(timer); resolve(); });
      ws.addEventListener("error", () => { clearTimeout(timer); resolve(); });
    });
    try { process.kill(-marker.pid, "SIGTERM"); } catch { /* exited */ }
  } catch { /* startup failed */ }
  await new Promise((resolve) => server.close(resolve));
  await delay(200);
  fs.rmSync(root, { recursive: true, force: true });
}
