/** Real Linux Chrome 159 verification for R4 (T06/T07), R5 (T08/T09), R6 (T10/T12).
 * Uses only disposable local loopback pages, a temp download directory and no
 * real accounts or daily installations. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

function r4Html() {
  return '<!doctype html><meta charset="utf-8"><title>R4 Evidence Fixture</title>' +
    '<table id="tbl"><thead><tr><th>项目</th><th>价格</th><th>日期</th></tr></thead>' +
    '<tbody><tr><th rowspan="2">潮汐图册</th><td id="price" data-fn="f1">1.234,50</td><td id="date">2026年12月31日</td></tr>' +
    '<tr><td id="note">ok</td><td id="rev">18</td></tr></tbody></table>' +
    '<p id="fn-f1">不含税</p>' +
    '<a id="dl-ok" href="/dl/receipt.txt" download>下载回执</a>' +
    '<a id="dl-zero" href="/dl/empty.txt" download>下载空文件</a>' +
    '<a id="dl-same-1" href="/dl/same-1" download="same.txt">同名1</a>' +
    '<a id="dl-same-2" href="/dl/same-2" download="same.txt">同名2</a>' +
    '<input id="upload" type="file"><button id="submit-upload" type="button">提交附件</button>' +
    '<p id="upload-status">未上传</p>' +
    '<script>document.getElementById("submit-upload").onclick=async()=>{try{const r=await fetch("/upload",{method:"POST"});document.getElementById("upload-status").textContent=String(r.status);}catch(e){document.getElementById("upload-status").textContent="ERR:"+e.message;}};</script>';
}

function r56Html() {
  return '<!doctype html><meta charset="utf-8"><title>R5 R6 Complex Scene</title>' +
    '<style>#cover{position:fixed;left:10px;top:10px;width:120px;height:40px;background:rgba(0,0,0,0.01);z-index:99}' +
    '#target-btn{position:fixed;left:10px;top:10px;width:120px;height:40px}' +
    '#vscroll{height:900px;width:400px;overflow:auto;position:relative;margin-top:80px;border:1px solid #999}' +
    '#vspacer{height:300000px;position:relative}' +
    '.vrow{position:absolute;left:0;right:0;height:30px;box-sizing:border-box}</style>' +
    '<button id="target-btn" aria-label="正式入库">保存草稿</button><div id="cover"></div>' +
    '<div id="feed"></div>' +
    '<div id="vscroll"><div id="vspacer"></div></div>' +
    '<script>' +
    'const TOTAL=10000, ROW_H=30, POOL=30, spacer=document.getElementById("vspacer"), vp=document.getElementById("vscroll");' +
    'const pool=Array.from({length:POOL},(_,i)=>{const d=document.createElement("div");d.className="vrow";spacer.append(d);return d;});' +
    'window.renderVirtual=function(top){vp.scrollTop=top;const start=Math.min(TOTAL-POOL,Math.max(0,Math.floor(top/ROW_H)));' +
    'for(let i=0;i<POOL;i++){const idx=start+i;const el=pool[i];el.style.top=(idx*ROW_H)+"px";el.dataset.key="row-"+idx;el.dataset.version="v1";el.textContent="Item "+(idx%50);}return start;};' +
    'window.renderVirtual(0);' +
    'window.__mutations=0;new MutationObserver(list=>{window.__mutations+=list.length;}).observe(document.getElementById("feed"),{childList:true,subtree:true});' +
    '</script>';
}

export async function exerciseR456({ profile, waitFor, tabState, createClient, packageRoot, downloadDir }) {
  const { normalizeEvidenceTable, alignFieldConflict, recheckEvidenceSource, createArtifactLedger } =
    await import(pathToFileURL(join(packageRoot, 'dist/evidence-ledger.js')).href);
  const { createObservationStream, createCheckpointRecord, reconcileCheckpoint } =
    await import(pathToFileURL(join(packageRoot, 'dist/observation-journal.js')).href);
  const { alignFourLayerObservation, createVirtualListCollector } =
    await import(pathToFileURL(join(packageRoot, 'dist/complex-scene.js')).href);

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://local.invalid');
    res.setHeader('Cache-Control', 'no-store');
    if (u.pathname === '/r4') { res.setHeader('Content-Type', 'text/html; charset=utf-8'); return res.end(r4Html()); }
    if (u.pathname === '/r56') { res.setHeader('Content-Type', 'text/html; charset=utf-8'); return res.end(r56Html()); }
    if (u.pathname === '/dl/receipt.txt') {
      const body = Buffer.from('R4-RECEIPT-V1\n');
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename=receipt.txt', 'Content-Length': body.length });
      return res.end(body);
    }
    if (u.pathname === '/dl/empty.txt') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename=empty.txt', 'Content-Length': 0 });
      return res.end();
    }
    if (u.pathname === '/dl/same-1' || u.pathname === '/dl/same-2') {
      const body = Buffer.from(u.pathname === '/dl/same-1' ? 'SAME-FILE-PAYLOAD-ONE\n' : 'SAME-FILE-PAYLOAD-TWO\n');
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename=same.txt', 'Content-Length': body.length });
      return res.end(body);
    }
    if (u.pathname === '/upload' && req.method === 'POST') {
      res.writeHead(422, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ accepted: false, reason: 'REJECTED_BY_SITE' }));
    }
    res.writeHead(404); res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  let client;
  const metrics = {};

  try {
    client = await createClient(profile);
    const beforeTabs = await tabState();
    const run = async (tabId, code) => {
      const r = await client.tool('raw_run', { tabId, code, timeoutMs: 25_000 });
      assert.equal(r.isError, false, r.text.slice(0, 600));
      return JSON.parse(r.text.slice('returned: '.length));
    };
    const ev = async (tabId, expr) => {
      const r = await client.tool('raw_eval', { tabId, expression: expr });
      assert.equal(r.isError, false, r.text.slice(0, 600));
      return r.data;
    };

    // --- R4 (T06 / T07) ---
    const r4Tab = (await client.tool('raw_new', { url: origin + '/r4' })).data.tabId;
    await waitFor(async () => (await ev(r4Tab, 'document.readyState==="complete" && !!document.getElementById("tbl")')) === true, 'r4 page ready');
    const domCells = await ev(r4Tab, '(()=>{const fn=document.getElementById("fn-f1").textContent;return {fn,price:document.getElementById("price").textContent,date:document.getElementById("date").textContent,rev:document.getElementById("rev").textContent};})()');
    const table = normalizeEvidenceTable({
      origin, frameId: 'frame-0', page: 1, observedAt: 1000, expiresAt: 60_000, revision: domCells.rev,
      locale: 'es-ES', currency: 'EUR', columnMeanings: { '价格': 'unit_price' }, footnotes: { f1: domCells.fn },
      cells: [
        { row: 0, col: 0, raw: '项目', isHeader: true },
        { row: 0, col: 1, raw: '价格', isHeader: true },
        { row: 0, col: 2, raw: '日期', isHeader: true },
        { row: 1, col: 0, rowspan: 2, raw: '潮汐图册', isHeader: true },
        { row: 1, col: 1, raw: domCells.price, footnoteKeys: ['f1'], semanticPath: '#price' },
        { row: 1, col: 2, raw: domCells.date, semanticPath: '#date' },
        { row: 2, col: 1, raw: 'ok', semanticPath: '#note' },
      ],
    });
    const priceField = table.fields.find(f => f.row === 1 && f.col === 1);
    assert.equal(priceField.value, 1234.5);
    assert.equal(table.fields.find(f => f.row === 2 && f.col === 1).rowHeader, '潮汐图册');
    assert.equal(table.fields.find(f => f.row === 1 && f.col === 2).value, '2026-12-31');
    assert.equal(alignFieldConflict(domCells.price, '1.299,00').status, 'conflict');
    await ev(r4Tab, '(()=>{document.getElementById("rev").textContent="19";return true;})()');
    assert.equal(recheckEvidenceSource(priceField, { origin, revision: '19', raw: domCells.price, found: true, permitted: true, now: 2000 }).status, 'changed');

    // Real Chrome download + zero-byte download + upload selection + site rejection.
    const ledger = createArtifactLedger({ rootDir: downloadDir });
    const dl = await run(r4Tab, 'return await page.waitForDownload(async()=>{await page.click("#dl-ok");},{filename:/receipt\\.txt$/,timeoutMs:10000});');
    const art = ledger.registerDownload({
      taskId: 'r4-task', downloadGuid: dl.id, frameId: dl.frameId, targetId: dl.targetId,
      filename: dl.filename, state: 'complete', filePath: dl.path,
    });
    assert.equal(art.relations.download, 'confirmed');
    assert.equal(art.relations.localFile, 'confirmed');
    await run(r4Tab, 'await page.setInputFiles("#upload",' + JSON.stringify(dl.path) + ');return true;');
    const selected = ledger.markSelectedForUpload(art.artifactId, dl.path);
    assert.equal(selected.relations.selectedForUpload, 'confirmed');
    assert.equal(selected.relations.siteReceipt, 'unknown');
    await run(r4Tab, 'await page.click("#submit-upload");return true;');
    await waitFor(async () => { const st = await ev(r4Tab, 'document.getElementById("upload-status").textContent'); return String(st) === '422'; }, 'site upload rejection', 8000);
    const rejected = ledger.recordSiteReceipt(art.artifactId, { accepted: false });
    assert.equal(rejected.relations.siteReceipt, 'rejected');

    const dlZero = await run(r4Tab, 'return await page.waitForDownload(async()=>{await page.click("#dl-zero");},{filename:/empty\\.txt$/,timeoutMs:10000});');
    const zeroArt = ledger.registerDownload({
      taskId: 'r4-task', downloadGuid: dlZero.id, frameId: dlZero.frameId, targetId: dlZero.targetId,
      filename: dlZero.filename, state: 'complete', filePath: dlZero.path,
    });
    assert.equal(zeroArt.relations.localFile, 'unknown');
    assert.ok(zeroArt.reasons.includes('ZERO_BYTE_FILE'));
    // Same-name download collision guard + distinct GUID lineage + disk rename + content replacement.
    const same1 = await run(r4Tab, 'return await page.waitForDownload(async()=>{await page.click("#dl-same-1");},{url:/same-1$/,timeoutMs:10000});');
    const collide = await client.tool('raw_run', { tabId: r4Tab, code: 'return await page.waitForDownload(async()=>{await page.click("#dl-same-2");},{url:/same-2$/,timeoutMs:10000});', timeoutMs: 15000 });
    assert.equal(collide.isError, true, 'existing same.txt must refuse silent matching');
    assert.match(collide.text, /DOWNLOAD_PATH_AMBIGUOUS/);
    const a1 = ledger.registerDownload({ taskId: 'r4-task', downloadGuid: same1.id, frameId: same1.frameId, targetId: same1.targetId, filename: same1.filename, state: 'complete', filePath: same1.path });
    const aAmb = ledger.registerDownload({ taskId: 'r4-task', downloadGuid: same1.id, frameId: same1.frameId, targetId: same1.targetId, filename: same1.filename, state: 'complete', concurrentSameNameCount: 2 });
    assert.equal(aAmb.relations.download, 'ambiguous');
    const renamedPath = same1.path + '.renamed';
    fs.renameSync(same1.path, renamedPath);
    assert.equal(ledger.verifyLocalFile(a1.artifactId, renamedPath).renamed, true);
    fs.writeFileSync(renamedPath, 'OVERWRITTEN-BYTES\n');
    const replaced = ledger.verifyLocalFile(a1.artifactId, renamedPath);
    assert.equal(replaced.status, 'ambiguous');
    assert.equal(replaced.requiresReconfirm, true);

    const cleared = ledger.clearTaskRecords('r4-task');
    assert.equal(cleared.deletedUserFiles, 0);
    assert.equal(fs.existsSync(dl.path), true);
    assert.equal(fs.existsSync(renamedPath), true);
    metrics.r4 = { tableFields: table.fields.length, parsedPrice: priceField.value, downloadConfirmed: true, sameNameCollisionBlocked: true, renamedMatched: true, replacementAmbiguous: true, zeroByteUnknown: true, uploadRejected: true, userFileKept: true };
    console.log('R4 OK T06/T07 evidence & real downloads', JSON.stringify(metrics.r4));
    await client.tool('raw_close', { tabId: r4Tab, force: true });

    // --- R5 (T08 / T09) & R6 (T10 / T12) ---
    const r56Tab = (await client.tool('raw_new', { url: origin + '/r56' })).data.tabId;
    await waitFor(async () => (await ev(r56Tab, 'document.readyState==="complete" && typeof window.renderVirtual==="function"')) === true, 'r56 page ready');

    // T08/T09: Real MutationObserver burst + gap/control preservation + checkpoint reconcile.
    const burst = await ev(r56Tab, '(async()=>{const f=document.getElementById("feed");for(let i=0;i<25;i++){const d=document.createElement("span");d.textContent="m"+i;f.append(d);}await Promise.resolve();return window.__mutations;})()');
    assert.equal(burst, 25);
    const stream = createObservationStream({
      epoch: 'r5-e1', targetId: String(r56Tab), documentEpoch: 'doc-r56', rootScope: '#feed',
      eventKinds: ['content_changed'], maxEvents: 5, maxBuffer: 8, reorderWindow: 2,
    });
    const evObj = (seq, kind, key) => ({ epoch: 'r5-e1', subscriptionId: stream.subscriptionId, documentEpoch: 'doc-r56', seq, kind, resourceKey: key, at: seq });
    stream.ingest(evObj(1, 'content_changed', 'feed'));
    stream.ingest(evObj(2, 'human_takeover'));
    stream.commitBaseline(1);
    for (let i = 3; i <= 12; i++) stream.ingest(evObj(i, 'content_changed', 'feed-' + i));
    stream.ingest(evObj(15, 'disconnected'));
    const drained = stream.readChanges();
    assert.equal(drained.gap, true, 'distinct events exceeding maxEvents=5 must flag gap');
    assert.equal(drained.lostIntermediateState, true);
    assert.equal(drained.continuitySafe, false);
    assert.ok(drained.gapReasons.includes('MAX_EVENTS_REACHED'));
    assert.ok(drained.controlEvents.some(e => e.kind === 'human_takeover'));
    assert.ok(drained.controlEvents.some(e => e.kind === 'disconnected'));
    const recon = stream.reconnect('r5-e2', 'doc-r56-next');
    assert.equal(recon.canBackfillOffline, false);
    assert.equal(recon.requiresResubscribe, true);

    const cp = createCheckpointRecord({
      scopeHandle: 'shop-1', semanticAnchors: ['target-btn'], conditionDigests: ['rev-18'],
      confirmedSteps: ['read'], pendingOperations: ['op-pending'], evidencePointers: ['ev-1'],
      crossDay: true, userOptIn: true, hasPrivateStorage: true, now: 1000,
    });
    assert.equal(reconcileCheckpoint(cp, { scopeHandle: 'shop-1', presentAnchors: ['target-btn'], matchingDigests: true, tabOpen: true, now: 2000 }).status, 'verified');
    assert.equal(reconcileCheckpoint(cp, { scopeHandle: 'shop-2', presentAnchors: ['target-btn'], matchingDigests: true, tabOpen: true, now: 2000 }).status, 'changed');
    metrics.r5 = { domBurstObserved: burst, gapFlagged: drained.gap, controlPreserved: drained.controlEvents.length, checkpointCrossDayOptIn: cp.scope };
    console.log('R5 OK T08/T09 observation burst & checkpoint', JSON.stringify(metrics.r5));

    // T10: Real occluded + mismatched DOM/AX button.
    const probe = await ev(r56Tab, '(()=>{const b=document.getElementById("target-btn");const r=b.getBoundingClientRect();const top=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);return {text:b.textContent,hitTop:top?.id,occluded:top!==b};})()');
    const axTree = await run(r56Tab, 'return await page.axSnapshot({max:50});');
    const axBtn = axTree.find(node => node.role === 'button' && node.name === '正式入库');
    assert.ok(axBtn, 'real Chrome Accessibility.getFullAXTree must expose button 正式入库: ' + JSON.stringify(axTree.slice(0, 10)));
    const aligned = alignFourLayerObservation({
      dom: { supported: true, nodeKey: 'target-btn', label: probe.text, enabled: true, sampleEpoch: 1 },
      ax: { supported: true, role: axBtn.role, name: axBtn.name, disabled: false, sampleEpoch: 1 },
      layout: { supported: true, hitTestMatch: probe.hitTop === 'target-btn', occluded: probe.occluded, sampleEpoch: 1 },
      pixel: { supported: true, sampleEpoch: 1, viewportMatch: true, ocrText: probe.text, confidence: 0.99 },
    });
    assert.equal(aligned.mayDispatch, false);
    assert.ok(aligned.conflicts.includes('TARGET_OCCLUDED'));
    assert.ok(aligned.conflicts.includes('DOM_AX_NAME_MISMATCH'));

    // T12: Real 10,000-row virtual list reusing exactly 30 DOM nodes!
    const started = performance.now();
    const domNodes = await ev(r56Tab, 'document.querySelectorAll(".vrow").length');
    assert.equal(domNodes, 30);
    const collector = createVirtualListCollector({ maxSteps: 600, maxRows: 12_000 });
    let bytesReturned = 0;
    for (let idx = 0; idx < 10_000; idx += 20) {
      const start = Math.min(9970, idx);
      const raw = await ev(r56Tab, '(()=>{window.renderVirtual(' + (start * 30) + ');return Array.from(document.querySelectorAll(".vrow")).map(el=>({key:el.dataset.key,version:el.dataset.version,value:el.textContent}));})()');
      bytesReturned += JSON.stringify(raw).length;
      const atEnd = start + 30 >= 10_000;
      collector.pushWindow({
        scrollTop: start * 30, scrollHeight: 300_000, clientHeight: 900,
        rows: raw, sortSignature: 'key-asc', expectedTotal: 10_000, hasNext: !atEnd,
      });
      if (atEnd) break;
    }
    const elapsedMs = Math.round(performance.now() - started);
    const rep = collector.report();
    assert.equal(rep.coverage, 'complete', JSON.stringify(rep));
    assert.equal(rep.uniqueCount, 10_000);
    assert.equal(rep.gapCount, 0);
    assert.equal(rep.conflictCount, 0);
    assert.equal(await ev(r56Tab, 'document.querySelectorAll(".vrow").length'), 30);
    // Verify human scroll yields immediately without restoring.
    const yielded = createVirtualListCollector().pushWindow({
      scrollTop: 900, scrollHeight: 300_000, clientHeight: 900,
      rows: [{ key: 'row-30', version: 'v1', value: 'Item 30' }], sortSignature: 'key-asc', humanScrolled: true,
    });
    assert.equal(yielded.stopReason, 'HUMAN_SCROLL_YIELD');
    assert.equal(yielded.restoreAllowed, false);
    metrics.r6 = { domPoolSize: 30, uniqueKeys: rep.uniqueCount, steps: rep.steps, bytesReturned, elapsedMs, realAxTreeUsed: true, occludedBlocked: true, humanScrollYielded: true };
    console.log('R6 OK T10/T12 occlusion conflict & 10,000-row virtual list', JSON.stringify(metrics.r6));

    await client.tool('raw_close', { tabId: r56Tab, force: true });
    await waitFor(async () => (await tabState()).length === beforeTabs.length, 'r456 tabs restored');
    return { ok: true, metrics };
  } finally {
    await client?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}
