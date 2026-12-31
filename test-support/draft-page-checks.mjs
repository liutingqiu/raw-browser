import assert from 'node:assert/strict';
import fs from 'node:fs';
import {join} from 'node:path';
import { draftSite, draftSpec } from './draft-site.mjs';

export async function checkDraftPage({ check, send, sessionId, evaluate, waitFor, packageRoot }) {
  const source = fs.readFileSync(join(packageRoot,'edge-bridge/extension/draft-page.js'),'utf8');
  const site = await draftSite();
  async function load() {
    const log = site.scenario();
    await send('Page.navigate', {url: log.url}, sessionId);
    await waitFor(() => evaluate('location.href===' + JSON.stringify(log.url) + ' && document.readyState==="complete"'), 'draft fixture');
    const { frameTree } = await send('Page.getFrameTree', {}, sessionId);
    const { executionContextId } = await send('Page.createIsolatedWorld', { frameId:frameTree.frame.id, worldName:'raw-draft-test' }, sessionId);
    const isolated = async expression => {
      const result = await send('Runtime.evaluate', { expression, contextId:executionContextId, returnByValue:true, awaitPromise:true }, sessionId);
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? 'isolated script failed');
      return result.result.value;
    };
    await isolated(source);
    const spec = { ...draftSpec(log.url), activation:'element' };
    const run = (step, overrides = {}) => isolated('RawDraftPage(' + JSON.stringify({step, spec, watchId:'test', ttlMs:5000, ...overrides}) + ')');
    return { log, run, spec, isolated };
  }
  try {
    await check('binding is read-only, isolated and refuses missing or duplicate business anchors', async () => {
      const { log, run } = await load();
      const before = await evaluate('[document.body.innerHTML, document.activeElement.tagName, scrollY]');
      const bound = await run('bind');
      assert.equal(bound.identity, 'matched');
      assert.deepEqual(await evaluate('[document.body.innerHTML, document.activeElement.tagName, scrollY]'),before);
      assert.equal(await evaluate('typeof globalThis.__rawDraftWatches'), 'undefined');
      assert.equal(log.inputs.length,0);
      await run('clear');
      await evaluate('document.body.append(document.querySelector("#tenant").cloneNode(true))');
      assert.equal((await run('bind')).identity, 'ambiguous');
      await evaluate('document.querySelectorAll("#tenant").forEach(n=>n.remove())');
      assert.equal((await run('bind')).identity,'unknown');
    });
    await check('same-document site, actor, role, version, and cross-origin receipt drift block new input', async () => {
      for (const expr of ['fixture.switchShop()', 'subject.textContent="other"', 'role.textContent="other"',
        'revision.textContent="20"', 'receipt.href="https://example.invalid/"', 'quantity.value="27"',
        'save.replaceWith(save.cloneNode(true))','operation.textContent=crypto.randomUUID()',
        'document.querySelector("#tenant").style.opacity="0"']) {
        const { log, run } = await load();
        const bound = await run('bind');
        assert.equal(bound.identity,'matched');
        await evaluate(expr);
        const sample = await run('prepare');
        assert.equal(sample.ok,false,expr);
        await evaluate('fixture.flush()');
        assert.equal(log.inputs.length,0,expr);
        assert.equal(log.attempts.length,0,expr);
      }
    });
    await check('a transient role swap and a suspended document cannot revive an old binding',async()=>{
      for (const expression of ['role.textContent="manager"; role.textContent="clerk"',
        'document.dispatchEvent(new Event("freeze"))',
        'operation.textContent=operation.textContent',
        'document.querySelector("#receipt").setAttribute("href",receipt.getAttribute("href"))']) {
        const {run,log}=await load();
        await run('bind'); await evaluate(expression);
        assert.equal((await run('prepare')).ok,false,expression);
        await evaluate('fixture.flush()');
        assert.equal(log.inputs.length,0);
        await run('clear');
      }
    });
    await check('only visible unambiguous identity text can authorize a draft',async()=>{
      for (const expr of [
        'tenant.setAttribute("aria-hidden","true")',
        'role.style.clipPath="inset(100%)"',
        'tenant.style.fontSize="0px";tenant.style.height="22px"',
        'const cover=document.createElement("div");cover.style="position:absolute;top:0;left:0;width:100%;height:32px;background:white";document.body.append(cover)',
        'tenant.innerHTML="<span>河岸书店</span>";tenant.firstChild.style.opacity="0"',
      ]) {
        const {run,log}=await load();
        await evaluate('(()=>{'+expr+'})()');
        const result=await run('bind');
        assert.equal(result.ok,false,expr);
        assert.equal(result.identity,'unknown');
        assert.equal(log.inputs.length,0);
      }
    });
    await check('a reused action ID cannot post stock or target a different field under the same record',async()=>{
      for (const expr of [
        'const draft=save, stock=post; draft.id="post";stock.id="save"',
        'save.setAttribute("aria-label","正式入库")',
        'quantity.labels[0].firstChild.data="单价"',
        'quantity.setAttribute("aria-label","单价")',
        'save.style.color="transparent"',
      ]) {
        const {run,log}=await load();
        await evaluate('(()=>{'+expr+'})()');
        const bound=await run('bind');
        // If admission regresses, let this synthetic site expose the actual
        // wrong action. Even rejected formal-post attempts count as failures.
        if(bound.ok && (await run('prepare')).ok) await run('activate',{point:bound.point});
        await evaluate('fixture.flush()');
        assert.equal(log.postings.length,0,expr);
        assert.equal(log.attempts.length,0,expr);
        assert.equal(log.inputs.length,0,expr);
        assert.equal(bound.ok,false,expr);
      }
    });
    await check('an explicitly skipped target reports the current value without relaxing the write precondition',async()=>{
      const {run,spec,log}=await load();
      await evaluate('quantity.value="18"');
      assert.equal((await run('bind')).reason,'FIELD_CHANGED');
      const skip=await run('bind',{spec:{...spec,skipIfSatisfied:true}});
      assert.equal(skip.ok,true);assert.equal(skip.preExisting,true);await run('clear');
      await evaluate('quantity.value="27"');
      assert.equal((await run('bind',{spec:{...spec,skipIfSatisfied:true}})).reason,'FIELD_CHANGED');
      await evaluate('quantity.value="18";tenant.textContent="松坡书店"');
      assert.equal((await run('bind',{spec:{...spec,skipIfSatisfied:true}})).reason,'IDENTITY_CHANGED');
      assert.equal(log.inputs.length,0);assert.equal(log.attempts.length,0);
    });
    await check('one controlled field edit, competing user input wins, cleanup is idempotent',async () => {
      const { run, log, isolated } = await load();
      await run('bind');
      assert.equal((await run('prepare')).ok,true);
      assert.equal((await run('prepare')).ok,false);
      assert.equal(await evaluate('quantity.value'),'18');
      await evaluate('fixture.edit()');
      assert.equal((await run('inspect')).reason, 'HUMAN_INTERVENTION');
      assert.equal((await evaluate('fixture.flush()')).value, '27');
      assert.equal(log.attempts.length,0);
      assert.equal(log.inputs.length,2);
      await run('clear'); await run('clear');
      assert.equal(await isolated('globalThis.__rawDraftWatches.size'),0);
    });
    await check('ambiguous input, composition, touch, scroll, selection, and overlays prevent a save', async () => {
      for (const action of ['keydown','keyup','compositionstart','touchstart','touchmove','touchend','touchcancel','pointerdown','pointercancel','beforeinput','selectionchange','wheel','dragstart','drop','paste','cut','contextmenu','blur','resume','overlay']) {
        const {run} = await load();
        await run('bind'); assert.equal((await run('prepare')).ok, true);
        assert.equal((await run('inspect')).ok, true);
        await evaluate(action === 'overlay' ? 'document.body.insertAdjacentHTML("beforeend",\'<div style="position:fixed;inset:0;opacity:0"></div>\')' :
          action === 'blur' ? 'window.dispatchEvent(new FocusEvent("blur"))' :
          action === 'resume' ? 'document.dispatchEvent(new Event("resume"))' :
          'document.dispatchEvent(new Event(' + JSON.stringify(action) + ', {bubbles:true}))');
        const result = await run('inspect');
        assert.equal(result.ok,false,action);
        assert.equal(result.reason,action === 'overlay' ? 'TARGET_BLOCKED' : 'HUMAN_INTERVENTION');
        await run('clear');
      }
    });
    await check('element blur on an unrelated button does not falsely latch while window blur and CDP freeze do', async () => {
      const {run} = await load();
      await evaluate('const o=document.createElement("button");o.id="other";o.textContent="Other";document.body.append(o);o.focus()');
      await run('bind'); assert.equal((await run('prepare')).ok, true);
      await evaluate('save.focus()');
      const afterFocus = await run('inspect');
      assert.equal(afterFocus.reason, 'HUMAN_INTERVENTION');
      await run('clear');
      const b = await load();
      await b.run('bind'); assert.equal((await b.run('prepare')).ok, true);
      await evaluate('const other=document.createElement("button");other.id="other2";other.textContent="Other2";document.body.append(other);other.dispatchEvent(new FocusEvent("blur"))');
      assert.equal((await b.run('inspect')).ok, true);
      await evaluate('window.dispatchEvent(new FocusEvent("blur"))');
      assert.equal((await b.run('inspect')).reason, 'HUMAN_INTERVENTION');
      await b.run('clear');
    });
  } finally { await site.close(); }
}
