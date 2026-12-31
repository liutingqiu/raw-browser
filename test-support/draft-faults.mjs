/** Fault injection belongs to the site, independent pipe and existing MCPs.
 * No retries, fault selectors or test bypasses in the extension. */
import assert from 'node:assert/strict';
import {draftSite,shop,otherShop} from './draft-site.mjs';

// Block only a particular site observation, never the browser's event loop.
function hold(log, name, matches) {
  let resume, started;
  const ready = new Promise(resolve=>{started=resolve;});
  const wait = new Promise(resolve=>{resume=resolve;});
  const timer=setTimeout(()=>resume(),4000);
  log[name] = async op => {
    if (matches(op)) { started(true); await wait; }
  };
  return {ready, release() {clearTimeout(timer); resume(); delete log[name];}};
}

export async function exerciseDraftFaults(h) {
  const {clients,site,open,bind,prepare,step,draft,clear,evalPage,ext,tabs,
    check,checkLedger,run,waitFor,backgroundSpec}=h;
  const submit=(i,id,step)=>({tabId:tabs[i],timeoutMs:10000,code:'return await page.managedDraft('+
    JSON.stringify({version:1,contextId:id,step})+');'});
  await check('missing, duplicate and stale anchors reject binding before editing',async()=>{
    for (const [expression,identity] of [
      ['subject.remove()','unknown'],['tenant.setAttribute("aria-hidden","true")','unknown'],['document.body.append(tenant.cloneNode(true))','ambiguous'],
      ['revision.textContent="17"','mismatch'],['role.textContent="supervisor"','mismatch'],
    ]) {
      const log=site.scenario(); await open(0,log);
      await evalPage(0,'(()=>{'+expression+';return true;})()');
      const b=await draft(0,{step:'bind',spec:backgroundSpec(log)});
      assert.equal(b.identity,identity,expression); assert.equal(b.contextId,undefined);
      assert.equal(b.outcome,'not_dispatched'); assert.equal(b.control,'blocked');
      await evalPage(0,'fixture.flush()'); checkLedger(log,{edits:0});
    }
  });
  await check('the same record cannot repurpose a draft button or a quantity input',async()=>{
    for(const expr of ['const a=save,b=post;a.id="post";b.id="save"','quantity.labels[0].firstChild.data="单价"',
        'save.setAttribute("aria-label","正式入库")','quantity.setAttribute("aria-label","单价")']) {
      const log=site.scenario();await open(0,log);
      await evalPage(0,'(()=>{'+expr+';return true;})()');
      const b=await draft(0,{step:'bind',spec:backgroundSpec(log)});
      assert.equal(b.identity,'mismatch',expr);assert.equal(b.reason,'CONTROL_CHANGED');
      assert.equal(b.contextId,undefined);assert.equal(b.outcome,'not_dispatched');
      assert.equal(log.lookups.length,0);await evalPage(0,'fixture.flush()');checkLedger(log,{edits:0});
    }
  });
  await check('an intervention before prepare prevents even an unnecessary receipt request',async()=>{
    const log=site.scenario(); await open(0,log); const id=await bind(0,log);
    await evalPage(0,'document.dispatchEvent(new KeyboardEvent("keydown",{bubbles:true}))');
    const refused=await step(0,id,'prepare');
    assert.equal(refused.control,'yielded');assert.equal(refused.draft,'untouched');
    assert.equal(refused.reason,'HUMAN_INTERVENTION');assert.deepEqual(log.lookups,[]);
    checkLedger(log,{edits:0});await clear(0,id);
  });
  await check('role, version, original node, cover and scroll drift revoke a prepared save',async()=>{
    for (const [expression,cause] of [
      ['role.textContent="supervisor";role.textContent="clerk"','IDENTITY_CHANGED'],
      ['revision.textContent="19"','IDENTITY_CHANGED'],
      ['save.replaceWith(save.cloneNode(true))','NODE_REPLACED'],
      ['save.setAttribute("aria-label","正式入库");save.removeAttribute("aria-label")','IDENTITY_CHANGED'],
      ['quantity.labels[0].firstChild.data="单价";quantity.labels[0].firstChild.data="册数"','IDENTITY_CHANGED'],
      ['save.style.marginLeft="14px"','TARGET_MOVED'],
      ['role.style.clipPath="inset(100%)"','ANCHOR_OBSCURED'],
      ['document.body.append(Object.assign(document.createElement("div"),{style:"position:fixed;inset:0"}))','TARGET_BLOCKED'],
      ['document.body.style.height="2000px";window.scrollTo(0,32);save.style.marginLeft="10px"','HUMAN_INTERVENTION'],
    ]) {
      const log=site.scenario(); await open(0,log); const id=await prepare(0,log);
      await evalPage(0,'(()=>{'+expression+';return true;})()');
      if (cause==='HUMAN_INTERVENTION') assert.equal(await ext(tabs[0],()=>window.scrollY),32,'actual scroll, without waiting for event delivery');
      const r=await step(0,id,'commit');
      assert.equal(r.reason,cause,JSON.stringify(r)); assert.equal(r.dispatch,'not_dispatched');
      assert.equal(r.draft,'prepared'); assert.equal((await evalPage(0,'fixture.flush()')).value,'18');
      checkLedger(log); await clear(0,id);
    }
  });
  await check('same URL replacement never reuses an old document handle',async()=>{
    const log=site.scenario(); await open(0,log);
    const id=await prepare(0,log), previous=await evalPage(0,'fixture.read().operationId');
    await ext(tabs[0],()=>{setTimeout(()=>location.reload(),10);return true;});
    await waitFor(async()=>{
      if(log.issued.size<2)return false;
      try{return await ext(tabs[0],old=>document.readyState==='complete' && document.getElementById('operation')?.innerText!==old,previous);}
      catch{return false;}
    },'replacement document');
    const r=await clients[0].tool('raw_run',submit(0,id,'commit'));
    if (r.isError) assert.match(r.text,/DRAFT_CONTEXT_INVALID|DOCUMENT_CHANGED/);
    else assert.equal(JSON.parse(r.text.slice(10)).dispatch,'not_dispatched');
    assert.equal((await evalPage(0,'fixture.flush()')).value,'12');
    assert.ok(log.inputs.every(x=>x.operationId===previous)); checkLedger(log);
  });
  await check('hidden pointer is refused without fallback or focus emulation',async()=>{
    const log=site.scenario(); await open(0,log); const id=await prepare(0,log,'pointer');
    const result=await step(0,id,'commit');
    assert.equal(result.reason,'FOREGROUND_REQUIRED'); assert.equal(result.dispatch,'not_dispatched');
    assert.deepEqual(await ext(tabs[0],()=>[document.visibilityState,document.hasFocus()]),['hidden',false]);
    await evalPage(0,'fixture.flush()'); checkLedger(log); await clear(0,id);
  });
  await check('already satisfied is an explicit skip, not a new receipt',async()=>{
    const log=site.scenario(); await open(0,log);
    const b=await draft(0,{step:'bind',spec:{...backgroundSpec(log),value:'12',skipIfSatisfied:true}});
    assert.equal(b.alreadySatisfied,true); assert.equal(b.outcome,'not_dispatched');
    assert.equal(b.verification.preExisting,true); assert.equal(b.verification.level,'E1');
    assert.equal(b.cleanup,'confirmed'); assert.equal(b.contextId,undefined);
    checkLedger(log,{edits:0}); assert.equal(log.lookups.length,0);
    // The human already prepared the correct value while the store was on
    // revision 18. Never click just to manufacture a new success receipt.
    await evalPage(0,'quantity.value="18"');
    const reached=await draft(0,{step:'bind',spec:{...backgroundSpec(log),skipIfSatisfied:true}});
    assert.equal(reached.alreadySatisfied,true);assert.equal(reached.contextId,undefined);
    assert.equal(reached.verification.level,'E1');assert.equal(reached.dispatch,'not_dispatched');
    assert.equal((await evalPage(0,'fixture.flush()')).value,'18');
    assert.equal(log.lookups.length,0);checkLedger(log,{edits:0});
  });
  await check('an existing receipt blocks preparation before an input',async()=>{
    const log=site.scenario(); await open(0,log); const id=await bind(0,log);
    const op=await evalPage(0,'fixture.read().operationId');
    log.receipts.set(op,{...shop,operationId:op,previousRevision:'18',revision:'19',value:'18',status:'applied',applied:true});
    const r=await step(0,id,'prepare');
    assert.equal(r.reason,'PREEXISTING_RECEIPT'); assert.equal(r.draft,'untouched');
    await evalPage(0,'fixture.flush()'); checkLedger(log,{edits:0}); await clear(0,id);
  });
  await check('site rejection is correlated and proves no change',async()=>{
    const log=site.scenario({reject:true}); await open(0,log); const id=await prepare(0,log);
    const r=await step(0,id,'commit');
    assert.equal(r.outcome,'confirmed_not_applied'); assert.equal(r.verification.level,'E3');
    assert.equal((await evalPage(0,'fixture.flush()')).revision,'18');
    checkLedger(log,{attempts:1}); await clear(0,id);
  });
  await check('old success, same URL poll, wrong tenant, missing operation, late proof',async()=>{
    const log=site.scenario({drop:true}); await open(0,log); await open(1,log);
    const id=await prepare(0,log);
    assert.equal(await evalPage(0,'message.innerText'),'已保存');
    const lost=await step(0,id,'commit'); assert.equal(lost.outcome,'unknown');
    assert.equal(lost.verification.level,'E1');
    const op=log.attempts[0].operationId;
    assert.equal(await evalPage(1,'fetch("receipts/'+op+'",{headers:{"x-fixture-poll":"yes"}}).then(r=>r.status)'),200);
    assert.deepEqual(log.polls,[op]);
    assert.equal((await step(0,id,'verify')).outcome,'unknown');
    log.hidden=false;
    for(const override of [{tenant:otherShop},{operationId:undefined},{operationId:[...log.issued][1]}]) {
      log.override=override;
      const seen=await step(0,id,'verify');
      assert.equal(seen.outcome,'unknown'); assert.notEqual(seen.verification.level,'E3');
    }
    log.override={};
    const actual=await step(0,id,'verify');
    assert.equal(actual.outcome,'confirmed_applied'); assert.equal(actual.verification.level,'E3');
    assert.deepEqual(actual.events.slice(0,lost.events.length),lost.events);
    assert.ok(log.lookups.every(key=>key===op));
    await evalPage(0,'fixture.flush()'); checkLedger(log,{attempts:1,applied:1}); await clear(0,id);
  });
  await check('same-document account or store changes stop receipt reads until fresh reconciliation',async()=>{
    for (const change of ['fixture.switchShop()','subject.textContent="actor-88"','role.textContent="admin"',
        'tenant.setAttribute("aria-hidden","true")','receipt.href="receipts/other"']) {
      const log=site.scenario({drop:true});await open(0,log);
      const id=await prepare(0,log);const lost=await step(0,id,'commit');
      assert.equal(lost.outcome,'unknown');await evalPage(0,'fixture.flush()');
      const before=log.lookups.length;
      await evalPage(0,'(()=>{'+change+';return true;})()');log.hidden=false;
      const stale=await step(0,id,'verify');
      assert.equal(log.lookups.length,before,change);
      assert.equal(stale.reason,'SCOPE_CHANGED');assert.equal(stale.outcome,'unknown');
      assert.equal(stale.control,'blocked');assert.equal(stale.dispatch,'accepted');
      await clear(0,id);await open(1,log);
      const proof=await draft(1,{step:'reconcile',spec:backgroundSpec(log),relatedOperationId:lost.operationId});
      assert.equal(proof.outcome,'confirmed_applied');assert.equal(proof.relatedOperationId,lost.operationId);
      assert.equal(log.lookups.length,before+1);checkLedger(log,{attempts:1,applied:1});
    }
  });
  await check('pause and re-observe cannot resurrect a prepared grant',async()=>{
    const log=site.scenario(); await open(0,log); const id=await prepare(0,log);
    const pause=await run(0,'return await page.pause("review");');
    assert.equal(pause.paused,true);
    const before=await step(0,id,'commit'); assert.equal(before.control,'yielded');
    const observation=await run(0,'return await page.controlState({observe:true,resumeToken:'+JSON.stringify(pause.resumeToken)+'});');
    const resumed=await run(0,'return await page.resume('+JSON.stringify(pause.resumeToken)+','+JSON.stringify(observation.observationId)+');');
    assert.equal(resumed.replayed,false); assert.equal(resumed.resumed,true);
    assert.equal((await step(0,id,'commit')).dispatch,'not_dispatched');
    await evalPage(0,'fixture.flush()'); checkLedger(log); await clear(0,id);
  });
  await check('MCP cancellation while holding the site preflight prevents a press',async()=>{
    const log=site.scenario(); await open(0,log); const id=await prepare(0,log);
    const pending=hold(log,'onLookup',()=>true);
    const call=clients[0].request('tools/call',{name:'raw_run',arguments:submit(0,id,'commit')});
    try {
      await Promise.race([pending.ready,call.promise.then(()=>{throw Error('preflight not held');})]);
      clients[0].cancel(call.id);
      const answer=await call.promise;
      assert.match(JSON.stringify(answer),/cancel/i);
    } finally { pending.release(); }
    await waitFor(()=>ext(tabs[0],()=>!globalThis.__rawDraftWatches?.size),'cancelled watch removed');
    await evalPage(0,'fixture.flush()'); checkLedger(log);
  });
}

// Unresolved and disputed writes must remain blocked. Keep them on distinct
// origins in the disposable profile and inspect the minimal interlocks last.
export async function exerciseDraftDisputes(h) {
  const {site,open,bind,prepare,step,draft,clear,evalPage,popup,check,checkLedger,backgroundSpec}=h;
  await check('contradictory strong responses require manual review even after release',async()=>{
    const log=site.scenario(); await open(0,log); const id=await prepare(0,log);
    const first=await step(0,id,'commit'); assert.equal(first.outcome,'confirmed_applied');
    log.override={applied:false,status:'rejected',revision:'18'};
    const conflicting=await step(0,id,'verify');
    assert.equal(conflicting.reason,'CONFLICTING_PROOF'); assert.equal(conflicting.outcome,'unknown');
    await clear(0,id); log.override={};
    await open(1,log);
    const b=await bind(1,log); assert.equal((await step(1,b,'prepare')).reason,'CONFLICTING_PROOF'); await clear(1,b);
    const attempted=await draft(1,{step:'reconcile',spec:backgroundSpec(log)});
    assert.equal(attempted.outcome,'unknown'); assert.equal(attempted.reason,'CONFLICTING_PROOF');
    await evalPage(0,'fixture.flush()'); checkLedger(log,{attempts:1,applied:1});
  });
  await check('a late contradiction identifies A without stealing the unavailable receipt for B',async()=>{
    const other=await draftSite();
    try {
      const log=other.scenario({reject:true}); await open(0,log); await open(1,log);
      const first=await prepare(0,log);
      const a=await step(0,first,'commit'); assert.equal(a.outcome,'confirmed_not_applied');
      await evalPage(0,'fixture.flush()');
      log.reject=false; log.hidden=true; log.drop=true;
      const second=await prepare(1,log);
      const b=await step(1,second,'commit'); assert.equal(b.outcome,'unknown');
      await evalPage(1,'fixture.flush()');
      log.hidden=false; log.override={applied:true,status:'applied',revision:'19'};
      const dispute=await step(0,first,'verify'); assert.equal(dispute.reason,'CONFLICTING_PROOF');
      assert.equal(dispute.outcome,'unknown'); log.override={};
      await clear(0,first); await clear(1,second);
      const spec=backgroundSpec(log);
      const ambiguous=await draft(1,{step:'reconcile',spec});
      assert.equal(ambiguous.reason,'RECONCILE_AMBIGUOUS'); assert.equal(ambiguous.relatedOperationId,undefined);
      const original=await draft(1,{step:'reconcile',spec,relatedOperationId:a.operationId});
      assert.equal(original.reason,'CONFLICTING_PROOF'); assert.equal(original.relatedOperationId,a.operationId);
      const proof=await draft(1,{step:'reconcile',spec,relatedOperationId:b.operationId});
      assert.equal(proof.outcome,'confirmed_applied'); assert.equal(proof.relatedOperationId,b.operationId);
      const left=await draft(1,{step:'reconcile',spec});
      assert.equal(left.reason,'CONFLICTING_PROOF'); assert.equal(left.relatedOperationId,a.operationId);
      const [rejected,winner]=log.attempts.map(row=>row.operationId);
      assert.notEqual(rejected,winner); assert.equal(log.receipts.get(rejected).status,'rejected');
      assert.deepEqual(log.changes.map(row=>row.operationId),[winner]);
      assert.equal(log.lookups.at(-1),winner);
      checkLedger(log,{attempts:2,applied:1,edits:2});
    } finally {await other.close();}
  });
  await check('a peer wins the version race with the same value, only E2 for the original operation',async()=>{
    const other=await draftSite();
    try {
      const log=other.scenario(); await open(0,log); await open(1,log);
      const [op,peer]=[...log.issued]; assert.notEqual(op,peer);
      const id=await prepare(0,log);
      const pending=hold(log,'onSave',key=>key===op);
      const saving=step(0,id,'commit');
      try {
        await Promise.race([pending.ready,saving.then(()=>{throw Error('save not held');})]);
        // This independent fixture actor never uses a managed lease.
        const receipt=await evalPage(1,'(()=>{quantity.value="18";save.click();return fixture.flush()})()');
        assert.equal(receipt.revision,'19');
        await evalPage(0,'revision.innerText="19"');
      } finally { pending.release(); }
      const result=await saving;
      await evalPage(0,'fixture.flush()');
      const later=await step(0,id,'verify');
      assert.equal(result.outcome,'unknown'); assert.equal(later.outcome,'unknown');
      assert.equal(later.verification.level,'E2',JSON.stringify(later));
      assert.equal(log.receipts.get(op).status,'rejected'); assert.equal(log.receipts.get(peer).status,'applied');
      assert.deepEqual(log.attempts.map(x=>x.operationId),[op,peer]);
      assert.deepEqual(log.changes.map(x=>x.operationId),[peer]);
      assert.equal(log.inputs.filter(x=>x.operationId===op && x.target==='save').length,1);
      checkLedger(log,{attempts:2,applied:1}); await clear(0,id);
    } finally {await other.close();}
  });
  assert.deepEqual(await popup.evaluate('chrome.storage.session.get("rawDraftPending").then(r=>r.rawDraftPending.map(x=>x[4]).sort())'),['disputed','disputed','pending']);
}

// Trusted browser events generated independently of Raw through a separate
// test pipe in the throwaway profile. This does not simulate an OS IME or a
// physical touch screen. The X11 case additionally uses native keyboard input.
export async function exerciseDraftInputs(h) {
  const {site,foreground,prepare,step,clear,evalPage,ext,tabs,check,checkLedger,pipe,waitFor,x11}=h;
  for (const mode of ['composition','touch','wheel']) await check('independent Chrome '+mode+' input yields and keeps the live field',async()=>{
    const log=site.scenario(); await foreground(log);
    const {targetInfos}=await pipe('Target.getTargets');
    const matches=targetInfos.filter(x=>x.type==='page' && x.url===log.url);
    assert.equal(matches.length,1);
    const {sessionId}=await pipe('Target.attachToTarget',{targetId:matches[0].targetId,flatten:true});
    const send=(name,params)=>pipe(name,params,sessionId);
    try {
      if(mode==='touch')await send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:2});
      if(mode==='wheel')await ext(tabs[0],()=>{document.body.style.height='2000px';return document.body.offsetHeight;});
      const id=await prepare(0,log,'pointer');
      const {x,y}=await ext(tabs[0],()=>{
        const box=document.getElementById('quantity').getBoundingClientRect();
        return {x:Math.round(box.left+box.width/2),y:Math.round(box.top+box.height/2)};
      });
      const type={touch:'touchstart',composition:'compositionstart',wheel:'wheel'}[mode];
      await ext(tabs[0],type=>{
        document.addEventListener(type,event=>{
          const active=[...globalThis.__rawDraftWatches.values()];
          globalThis.fixtureFence={time:performance.now()-event.timeStamp,trusted:event.isTrusted,
            latched:active.length===1 && active[0].intervened};
        },{capture:true,passive:true,once:true});
      },type);
      if (mode==='composition') {
        await ext(tabs[0],()=>{const field=document.getElementById('quantity');field.focus();field.select();});
        await send('Input.imeSetComposition',{text:'二十七',selectionStart:3,selectionEnd:3});
      } else if (mode==='touch') {
        await send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y,id:1}]});
        await send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
      } else {
        await send('Input.dispatchMouseEvent',{type:'mouseWheel',x,y,deltaX:0,deltaY:63});
        await waitFor(()=>ext(tabs[0],()=>scrollY>0),'page moved after a trusted wheel input');
      }
      await waitFor(()=>ext(tabs[0],()=>!!globalThis.fixtureFence),'event reached document capture',3000);
      const fence=await ext(tabs[0],()=>globalThis.fixtureFence);
      assert.equal(fence.latched,true); assert.equal(fence.trusted,true); assert.ok(fence.time>=0);
      console.log('Document capture fence',mode,fence.time.toFixed(2)+'ms');
      const sample=()=>ext(tabs[0],()=>{
        const field=document.getElementById('quantity');
        return [document.activeElement.id,field.value,field.selectionStart,field.selectionEnd,scrollY];
      });
      const before=await sample();
      if(mode==='composition')assert.deepEqual(before.slice(0,2),['quantity','二十七']);
      const result=await step(0,id,'commit');
      assert.equal(result.control,'yielded',JSON.stringify(result)); assert.equal(result.dispatch,'not_dispatched');
      assert.deepEqual(await sample(),before);
      await evalPage(0,'fixture.flush()');
      assert.ok(log.inputs.some(row=>row.trusted && row.type===type),type+' was trusted');
      if(mode==='composition')assert.ok(log.inputs.every(row=>row.type!=='compositionend'));
      assert.ok(log.inputs.every(row=>row.target==='quantity' || (mode==='wheel' && row.type==='wheel' && row.target==='viewport')));
      checkLedger(log); await clear(0,id);
    } finally {
      if(mode==='touch')await send('Emulation.setTouchEmulationEnabled',{enabled:false});
      await pipe('Target.detachFromTarget',{sessionId});
    }
  });
  await check('an intervention during pointerdown permits the matching release and preserves E3',async()=>{
    const log=site.scenario(); await foreground(log);
    await evalPage(0,'save.addEventListener("pointerdown",()=>document.dispatchEvent(new Event("compositionstart",{bubbles:true})),{once:true})');
    const id=await prepare(0,log,'pointer');
    const r=await step(0,id,'commit');
    assert.equal(r.control,'yielded'); assert.equal(r.outcome,'confirmed_applied',JSON.stringify(r));
    assert.deepEqual((await step(0,id,'commit')).events,r.events);
    await evalPage(0,'fixture.flush()'); checkLedger(log,{attempts:1,applied:1,pointer:true});
    await clear(0,id);
  });
  await check('native takeover after save before proof leaves 27 visible and saved 18 confirmed',async()=>{
    const log=site.scenario(); await foreground(log); const id=await prepare(0,log,'pointer');
    const gate=hold(log,'onLookup',()=>log.changes.length>0);
    const work=step(0,id,'commit');
    try {
      await Promise.race([gate.ready,work.then(()=>{throw Error('proof not held');})]);
      x11('key','shift+Tab','ctrl+a','2','7');
      await waitFor(()=>ext(tabs[0],()=>document.getElementById('quantity').value==='27'),'native input before receipt',1000);
    } finally {gate.release();}
    const r=await work;
    assert.equal(r.control,'yielded',JSON.stringify(r)); assert.equal(r.outcome,'confirmed_applied',JSON.stringify(r));
    assert.equal(r.verification.level,'E3');
    assert.deepEqual((await step(0,id,'commit')).events,r.events);
    const page=await evalPage(0,'fixture.flush()');
    assert.equal(page.value,'27'); assert.equal(page.revision,'19');
    assert.equal(log.inputs.filter(x=>x.type==='input' && x.trusted && x.value==='27').length,1);
    checkLedger(log,{attempts:1,applied:1,pointer:true}); await clear(0,id);
  });
}
