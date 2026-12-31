/** Real loss of the MV3 service worker in an isolated test profile. A new
 * client has to establish a new claim. A second save must remain impossible. */
import assert from 'node:assert/strict';
import {draftSite,draftSpec,shop,otherShop} from './draft-site.mjs';

export async function exerciseRestart({profile,pipe,extensionPage,waitFor,tabState,createClient,extensionId,resolveSession}) {
  const site=await draftSite();
  const log=site.scenario({drop:true});
  const spec={...draftSpec(log.url),activation:'element'};
  const before=await tabState(profile);
  const popup=await extensionPage();
  const pending=()=>popup.evaluate('chrome.storage.session.get("rawDraftPending").then(s=>s.rawDraftPending??[])');
  const worker=async()=> (await pipe('Target.getTargets')).targetInfos.find(t=>t.type==='service_worker' &&
    t.url==='chrome-extension://'+extensionId+'/service-worker.js');
  let client,tabId;
  const tool=async(name,args)=>{
    const r=await client.tool(name,args);assert.equal(r.isError,false,name+' '+r.text.slice(0,600));return r.data;
  };
  const script=request=>({tabId,code:'return await page.managedDraft('+JSON.stringify({version:1,...request})+');'});
  const call=async request=>JSON.parse((await tool('raw_run',script(request))).slice('returned: '.length));
  const step=(contextId,step)=>call({contextId,step});
  const open=async()=>{
    tabId=(await tool('raw_claim',{label:'recovery',url:log.url})).tabId;
    await waitFor(async()=>(await tool('raw_eval',{tabId,expression:'document.readyState==="complete" && !!window.fixture'}))===true,'fresh recovery tab');
    return tabId;
  };
  try {
    assert.deepEqual(await pending(),[]);
    client=await createClient(profile);
    const old=await open();
    const original=await call({step:'bind',spec});
    const id=original.contextId;
    assert.equal((await step(id,'prepare')).control,'ready');
    const saved=await step(id,'commit');
    assert.equal(saved.outcome,'unknown'); assert.equal(saved.reason,'RECEIPT_MISSING');
    await tool('raw_eval',{tabId,expression:'fixture.flush()'});
    const held=await pending();
    assert.equal(held.length,1);assert.equal(held[0][4],'pending');
    assert.equal(held[0][3],saved.operationId);assert.equal(held[0][2],log.attempts[0].operationId);
    assert.deepEqual([log.attempts.length,log.changes.length,log.postings.length],[1,1,0]);
    const prior=await worker(); assert.ok(prior);
    await client.close();
    // Close this worker target only. Do not reload the whole extension, which
    // would also discard the browser's session storage.
    const stopped=await pipe('Target.closeTarget',{targetId:prior.targetId});
    assert.equal(stopped.success,true);
    await waitFor(async()=>(await worker())?.targetId!==prior.targetId,'old worker exit',6000);
    await waitFor(async()=>{
      try {
        const s=await popup.evaluate('chrome.runtime.sendMessage({type:"raw-status"})');
        return s?.hostReady && s.profileId===profile.profileId && s.bridgeEpoch!==profile.bridgeEpoch;
      } catch {return false;}
    },'fresh worker and native host epoch',15000);
    const live=await worker(); assert.ok(live);assert.notEqual(live.targetId,prior.targetId);
    const replacement=resolveSession();
    assert.equal(replacement.profileId,profile.profileId);assert.notEqual(replacement.bridgeEpoch,profile.bridgeEpoch);
    assert.deepEqual(await pending(),held,'pending marker must survive worker exit');
    client=await createClient(replacement);
    await open();
    const stale=await client.tool('raw_run',script({contextId:id,step:'commit'}));
    assert.equal(stale.isError,true); assert.match(stale.text,/DRAFT_CONTEXT_INVALID/);
    const other=await call({step:'bind',spec});
    assert.notEqual(other.epoch,saved.epoch);
    assert.equal((await step(other.contextId,'prepare')).reason,'OUTCOME_UNRESOLVED');
    await step(other.contextId,'release');
    assert.equal((await call({step:'reconcile',spec})).outcome,'unknown');
    log.hidden=false;
    const recovery=await call({step:'reconcile',spec});
    assert.equal(recovery.outcome,'confirmed_applied');assert.equal(recovery.verification.level,'E3');
    assert.equal(recovery.relatedOperationId,saved.operationId);
    assert.deepEqual(await pending(),[]);
    // Damage only the now-empty synthetic ledger in this disposable profile.
    await popup.evaluate('chrome.storage.session.set({rawDraftPending:[{}]})');
    const damaged=await call({step:'bind',spec});
    const refused=await step(damaged.contextId,'prepare');
    assert.equal(refused.reason,'DRAFT_STORAGE_UNCONFIRMED');assert.equal(refused.draft,'untouched');
    await step(damaged.contextId,'release');
    assert.deepEqual(await pending(),[{}]);
    assert.equal((await tool('raw_eval',{tabId,expression:'fixture.flush()'})).value,'12');
    assert.deepEqual(log.inputs.toSorted((a,b)=>a.seq-b.seq).map(x=>x.type),['input','click']);
    assert.deepEqual([log.attempts.length,log.changes.length,log.postings.length],[1,1,0]);
    assert.deepEqual(log.books[shop.tenant],{...shop,value:'18',revision:'19'});
    assert.deepEqual(log.books[otherShop],{...shop,tenant:otherShop,value:'12'});
    for (const owned of [old,tabId]) await tool('raw_close',{tabId:owned,force:owned===old});
    await client.close();
    await popup.close();
    await waitFor(async()=>(await tabState(replacement)).length===before.length,'recovery fixture close');
    assert.deepEqual((await tabState(replacement)).map(t=>t.id).sort(),before.map(t=>t.id).sort());
    console.log('Managed draft worker recovery OK',JSON.stringify({changedWorker:true,changedHost:true,stored:1,reissued:0,late:'E3',corruptStorage:'blocked'}));
    return replacement;
  } finally {
    await client?.close();await popup.close().catch(()=>{});await site.close();
  }
}
