/** Real Linux Chrome 159 verification for R3 (T04 / T05 / T11):
 * - T04: 50 synthetic tabs (15 discarded, 2 duplicate-title pairs, 1 restricted
 *   chrome://version page) indexed via raw_tabs without waking or activating.
 * - T05: 3-level nested scroll, filters, unsaved draft, password & file input
 *   described via L0-L3 with redaction, then planned after reorder & human edit.
 * - T11: Dual readers interleaving 100 snapshots with node replacement, reorder,
 *   DOM reuse for different records, offscreen unobserved and history eviction. */
import assert from 'node:assert/strict';
import http from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

function sceneFixtureHtml() {
  return '<!doctype html><meta charset="utf-8"><title>R3 Scene 731</title>' +
    '<style>body{margin:0;height:1400px}#panel{height:240px;overflow:auto;border:1px solid #ccc}#list{height:120px;overflow:auto}.row{height:40px}</style>' +
    '<h1>基础信息</h1><h2>明细列表</h2>' +
    '<div id="panel"><div style="height:500px"><div id="list">' +
    Array.from({ length: 12 }, (_, i) => '<div class="row" id="dom-' + i + '" data-key="r' + i + '" data-record="' + (730 + i) + '">Row ' + (730 + i) + '</div>').join('') +
    '</div></div></div>' +
    '<form><select id="status"><option value="draft">draft</option><option value="all">all</option></select>' +
    '<input id="note" type="text" value="initial"><input id="pw" type="password" value="TOP_SECRET_PW">' +
    '<input id="upload" type="file"></form>';
}

export async function exerciseR3({ profile, extensionPage, waitFor, tabState, createClient, packageRoot }) {
  const { describeSceneState, planSceneRestore, createReaderSnapshotStore } = await import(
    pathToFileURL(join(packageRoot, 'dist/scene-state.js')).href
  );
  const popup = await extensionPage();
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://local.invalid');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    if (u.pathname === '/scene') return res.end(sceneFixtureHtml());
    const label = u.searchParams.get('label') || u.pathname.slice(1) || 'tab';
    return res.end('<!doctype html><meta charset="utf-8"><title>' + label + '</title><p>' + label + '</p>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const createdIds = [];
  let client;
  const metrics = {};

  try {
    client = await createClient(profile);
    const beforeTabs = await tabState();

    // T04: 50 synthetic tabs including 15 discarded, 2 duplicate-title pairs, 1 chrome://version.
    const dupA1 = origin + '/dup-a-1?label=Duplicate%20Alpha&token=SECRET_Q1';
    const dupA2 = origin + '/dup-a-2?label=Duplicate%20Alpha&token=SECRET_Q2';
    const dupB1 = origin + '/dup-b-1?label=Duplicate%20Beta&token=SECRET_Q3';
    const dupB2 = origin + '/dup-b-2?label=Duplicate%20Beta&token=SECRET_Q4';
    const urls = [
      'chrome://version',
      dupA1, dupA2, dupB1, dupB2,
      ...Array.from({ length: 45 }, (_, i) => origin + '/item-' + i + '?label=' + encodeURIComponent('R3 Tab ' + i) + '&secret=S' + i),
    ];
    assert.equal(urls.length, 50);
    for (const url of urls) {
      const id = await popup.evaluate('chrome.tabs.create({url:' + JSON.stringify(url) + ',active:false}).then(t=>t.id)');
      createdIds.push(id);
    }
    await waitFor(async () => {
      const live = await popup.evaluate('chrome.tabs.query({}).then(ts=>ts.filter(t=>' + JSON.stringify(createdIds) + '.includes(t.id)))');
      return live.length === 50 && live.every(t => t.status === 'complete' || t.url.startsWith('chrome://'));
    }, '50 synthetic tabs loaded', 20_000);

    // Discard 15 non-active, non-restricted synthetic tabs.
    const toDiscard = createdIds.slice(1, 16);
    for (const id of toDiscard) {
      await popup.evaluate('chrome.tabs.discard(' + Number(id) + ').then(t=>t?.id??null)');
    }
    const snap = () => popup.evaluate('chrome.tabs.query({}).then(ts=>({active:ts.filter(t=>t.active).map(t=>t.id).sort(),discarded:ts.filter(t=>t.discarded).map(t=>t.id).sort(),count:ts.length}))');
    const pre = await snap();
    assert.equal(pre.discarded.length, 15, 'expected 15 discarded tabs, got ' + pre.discarded.length);

    // Query raw_tabs with candidate filtering.
    const alphaRes = await client.tool('raw_tabs', { query: 'Duplicate Alpha', origin });
    assert.equal(alphaRes.isError, false, alphaRes.text);
    const alpha = JSON.parse(alphaRes.text);
    assert.equal(alpha.readOnly, true);
    assert.deepEqual(alpha.sideEffects, { activated: 0, attached: 0, woken: 0 });
    assert.equal(alpha.candidates.length, 2);
    assert.equal(alphaRes.text.includes('SECRET_Q'), false, 'query strings must never appear in candidate output');
    assert.equal(alpha.candidates.every(c => c.discarded === true && c.mayInspect === false), true);

    const restrictedRes = await client.tool('raw_tabs', { query: 'Version', includeRestricted: true });
    const restricted = JSON.parse(restrictedRes.text);
    assert.equal(restricted.candidates.length, 1);
    assert.equal(restricted.candidates[0].restricted, true);
    assert.equal(restricted.candidates[0].mayInspect, false);

    const emptyRes = await client.tool('raw_tabs', { query: 'NO_SUCH_R3_TAB_999' });
    assert.deepEqual(JSON.parse(emptyRes.text).candidates, []);

    const unfilteredRaw = await client.tool('raw_tabs');
    assert.equal(unfilteredRaw.isError, false, unfilteredRaw.text);
    assert.ok(unfilteredRaw.text.length <= 20_000, 'unfiltered raw_tabs must stay <= 20KB');
    const unfiltered = JSON.parse(unfilteredRaw.text);
    assert.ok(Array.isArray(unfiltered) || (unfiltered.truncated === true && Array.isArray(unfiltered.tabs)), 'unfiltered raw_tabs must be valid JSON');
    const compact = JSON.parse((await client.tool('raw_tabs', { limit: 100, origin })).text);
    assert.equal(compact.candidates.length, 49);
    assert.equal(compact.candidates.filter(t => t.discarded === true).length, 15);
    assert.ok(compact.candidates.every(t => !t.safeUrl.includes('secret=') && !t.safeUrl.includes('token=')));

    const post = await snap();
    assert.deepEqual(post.active, pre.active, 'raw_tabs must not activate any tab');
    assert.deepEqual(post.discarded, pre.discarded, 'raw_tabs must not wake any discarded tab');
    assert.equal(post.count, pre.count);
    metrics.t04 = { tabsCreated: 50, discardedUnchanged: post.discarded.length, duplicateAlphaFound: alpha.candidates.length, restrictedFlagged: true, emptyReturned: true };
    console.log('R3 OK T04 50 tabs (15 discarded, 2 dup pairs, 1 restricted)', JSON.stringify(metrics.t04));

    // Close the 50 synthetic tabs (discarded tabs receive fresh IDs in Chrome).
    await popup.evaluate('chrome.tabs.query({}).then(ts=>chrome.tabs.remove(ts.filter(t=>(t.url||"").startsWith("chrome://version") || (t.url||"").startsWith(' + JSON.stringify(origin + '/') + ')).map(t=>t.id)))');
    createdIds.length = 0;

    // T05: 3 nested scroll layers, filter, unsaved draft, password & file input.
    const sceneUrl = origin + '/scene?token=SCENE_SECRET';
    const claim = await client.tool('raw_new', { url: sceneUrl });
    assert.equal(claim.isError, false, claim.text);
    const sceneTab = claim.data.tabId;
    const ev = expr => client.tool('raw_eval', { tabId: sceneTab, expression: expr }).then(r => { assert.equal(r.isError, false, r.text); return r.data; });
    await waitFor(async () => (await ev('document.readyState==="complete" && !!document.getElementById("list")')) === true, 'scene fixture ready');

    const readScene = async (revision, epoch) => {
      const raw = await ev('(()=>{window.scrollTo(0,180);const p=document.getElementById("panel");const l=document.getElementById("list");' +
        'const lRect=l.getBoundingClientRect();' +
        'const anchors=Array.from(l.querySelectorAll(".row")).slice(0,4).map(el=>({key:el.dataset.record,label:el.textContent,offsetPx:Math.round(el.getBoundingClientRect().top-lRect.top)}));' +
        'return {url:location.href,title:document.title,headings:Array.from(document.querySelectorAll("h1,h2")).map(h=>h.textContent),' +
        'scrollChain:[{key:"window",scrollLeft:Math.round(scrollX),scrollTop:Math.round(scrollY),maxScrollTop:document.documentElement.scrollHeight-innerHeight},' +
        '{key:"#panel",scrollLeft:p.scrollLeft,scrollTop:p.scrollTop,maxScrollTop:p.scrollHeight-p.clientHeight},' +
        '{key:"#list",scrollLeft:l.scrollLeft,scrollTop:l.scrollTop,maxScrollTop:l.scrollHeight-l.clientHeight}],' +
        'anchors,status:document.getElementById("status").value,dirty:document.getElementById("note").value!=="initial",' +
        'hasPw:!!document.getElementById("pw").value,hasFile:document.getElementById("upload").type==="file",pwVal:document.getElementById("pw").value,noteVal:document.getElementById("note").value};})()');
      return describeSceneState({
        capturedAt: revision === 18 ? 1000 : 2000,
        url: raw.url, documentEpoch: epoch, pageType: 'scene-fixture', title: raw.title,
        headings: raw.headings, recordId: '731', revision, scrollChain: raw.scrollChain,
        relativeAnchors: [...raw.anchors, ...(revision === 18 ? [{ key: 'missing-row', label: 'Old', offsetPx: 12 }] : [])],
        filters: { status: raw.status }, allowedFilterKeys: ['status'],
        draftSignals: {
          hasUnsavedDraft: raw.dirty, dirtyFieldCount: raw.dirty ? 1 : 0, editorActive: false,
          fileControlPresent: raw.hasFile, passwordValue: raw.pwVal, draftBody: raw.noteVal,
        },
      });
    };
    await ev('(()=>{document.getElementById("panel").scrollTop=90;document.getElementById("list").scrollTop=120;return true;})()');
    const savedScene = await readScene(18, 'doc-1');
    const savedJson = JSON.stringify(savedScene);
    assert.equal(savedJson.includes('SCENE_SECRET'), false);
    assert.equal(savedJson.includes('TOP_SECRET_PW'), false);
    assert.equal(savedJson.includes('initial'), false);
    assert.equal(savedScene.L1.scrollChain.length, 3);

    // Reorder list rows, change filter, advance unsaved human draft.
    await ev('(()=>{const l=document.getElementById("list");l.append(document.getElementById("dom-0"));document.getElementById("status").value="all";document.getElementById("note").value="HUMAN_EDITED_DRAFT";document.getElementById("panel").scrollTop=0;document.getElementById("list").scrollTop=240;return true;})()');
    const liveScene = await readScene(19, 'doc-2');
    assert.equal(JSON.stringify(liveScene).includes('HUMAN_EDITED_DRAFT'), false);
    const plan = planSceneRestore(savedScene, liveScene, { allowedFilters: ['status'] });
    assert.equal(plan.readOnly, true);
    assert.equal(plan.completeClone, false);
    assert.equal(plan.status, 'partial');
    assert.ok(plan.missingItems.includes('anchor:missing-row'));
    assert.ok(plan.preservedHumanState.some(s => s.startsWith('unsaved-draft:')));
    assert.ok(plan.preservedHumanState.some(s => s.startsWith('revision:19')));
    assert.ok(plan.actions.some(a => a.kind === 'scrollToAnchor' && a.key === '731'));
    // Verify live PageHandle.describeScene() through raw_run redacts secrets and sees nested scroll layers.
    const liveCall = await client.tool('raw_run', { tabId: sceneTab, code: 'return await page.describeScene({documentEpoch:"doc-2",recordId:"731",revision:19});' });
    assert.equal(liveCall.isError, false, liveCall.text);
    const liveFromHandle = JSON.parse(liveCall.text.slice('returned: '.length));
    assert.equal(liveFromHandle.schema, 'raw-scene-v1');
    assert.equal(liveFromHandle.L0.canonicalPath, '/scene');
    assert.equal(liveFromHandle.L1.scrollChain.length, 3);
    assert.equal(liveFromHandle.L3.hasUnsavedDraft, true);
    assert.equal(liveFromHandle.L3.fileControlPresent, true);
    assert.equal(liveCall.text.includes('TOP_SECRET_PW'), false);
    assert.equal(liveCall.text.includes('HUMAN_EDITED_DRAFT'), false);
    assert.equal(liveCall.text.includes('SCENE_SECRET'), false);
    metrics.t05 = { scrollLayers: 3, redacted: true, handleVerified: true, status: plan.status, missingCount: plan.missingItems.length, preservedCount: plan.preservedHumanState.length };
    console.log('R3 OK T05 scene description & restore plan', JSON.stringify(metrics.t05));

    // T11: Dual readers interleaving 100 snapshots on real DOM.
    const store = createReaderSnapshotStore({ maxGenerationsPerReader: 2, maxPageNodes: 200 });
    const readRows = async () => ev('(()=>{const l=document.getElementById("list");const lr=l.getBoundingClientRect();return Array.from(l.querySelectorAll(".row")).map(el=>{const r=el.getBoundingClientRect();return {key:el.dataset.key,recordKey:el.dataset.record,value:el.textContent,domId:el.id,inViewport:r.bottom>lr.top && r.top<lr.bottom,bounds:{x:Math.round(r.x),y:Math.round(r.y),w:Math.round(r.width),h:Math.round(r.height)}};});})()');
    const bInitial = store.capture('reader-B', { documentEpoch: 'doc-2', resourceRevision: 1, geometryRevision: 1, truncated: false, nodes: await readRows() });
    const bWatchedRef = bInitial.nodes.find(n => n.key === 'r1').nodeRef;
    let aLastSeq = bInitial.snapshotSeq;
    let reuseInvalidated = false;
    let offscreenUnobserved = false;
    for (let stepIdx = 0; stepIdx < 100; stepIdx++) {
      const reader = stepIdx % 2 === 0 ? 'reader-A' : 'reader-B';
      if (stepIdx === 20) {
        // Reuse DOM node dom-2 for a different business record.
        await ev('(()=>{const el=document.getElementById("dom-2");el.dataset.record="9999";el.textContent="Reused 9999";return true;})()');
      }
      if (stepIdx === 50) {
        await ev('(()=>{document.getElementById("list").scrollTop=40;return true;})()');
      }
      const rows = await readRows();
      const cap = store.capture(reader, {
        documentEpoch: 'doc-2', resourceRevision: stepIdx + 2, geometryRevision: stepIdx >= 50 ? 2 : 1,
        truncated: false, nodes: rows, ...(reader === 'reader-A' && stepIdx > 0 ? { sinceSeq: aLastSeq } : {}),
      });
      if (reader === 'reader-A') {
        aLastSeq = cap.snapshotSeq;
        if (cap.diff?.invalidated.some(n => n.key === 'r2')) reuseInvalidated = true;
        if (cap.diff?.unobserved.length > 0) offscreenUnobserved = true;
      }
      if (stepIdx === 1) {
        assert.equal(store.validateRef('reader-B', bInitial.snapshotSeq, bWatchedRef).valid, true);
      }
    }
    assert.equal(reuseInvalidated, true, 'DOM reuse for another record must invalidate');
    assert.equal(offscreenUnobserved, true, 'offscreen row must report unobserved');
    const evicted = store.diffSince('reader-B', bInitial.snapshotSeq, { documentEpoch: 'doc-2', resourceRevision: 200, geometryRevision: 2, truncated: false, nodes: await readRows() });
    assert.equal(evicted.resetRequired, true);
    assert.equal(evicted.reason, 'HISTORY_EVICTED');
    assert.ok(store.stats().generations <= 4, 'max 2 generations per reader');
    metrics.t11 = { interleavedCaptures: 100, reuseInvalidated, offscreenUnobserved, historyEvictedReset: true, stats: store.stats() };
    console.log('R3 OK T11 dual readers 100 interleaved snapshots', JSON.stringify(metrics.t11));

    await client.tool('raw_close', { tabId: sceneTab, force: true });
    await waitFor(async () => (await tabState()).length === beforeTabs.length, 'r3 tabs restored');
    return { ok: true, metrics };
  } finally {
    if (createdIds.length) await popup.evaluate('chrome.tabs.query({}).then(ts=>chrome.tabs.remove(ts.filter(t=>(t.url||"").startsWith("chrome://version") || (t.url||"").startsWith(' + JSON.stringify(origin + '/') + ')).map(t=>t.id)))').catch(() => {});
    await client?.close();
    await popup.close().catch(() => {});
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}
