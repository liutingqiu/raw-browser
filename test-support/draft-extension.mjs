/** Real MCPs drive only their original profile. The fixture and a distinct
 * Chrome pipe observe input, stored rows and focus independently of Raw. */
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {exerciseDraftDocs} from './draft-docs.mjs';
import {exerciseDraftFaults, exerciseDraftDisputes, exerciseDraftInputs} from './draft-faults.mjs';
import {draftSite,draftSpec,shop,otherShop} from './draft-site.mjs';

export async function exerciseManagedDrafts({clients,pipe,extensionPage,waitFor,tabState,human,display,packageRoot,profile,rawHome,originalIds}) {
  const {describeDraftEvents} = await import(pathToFileURL(join(packageRoot,'dist/managed-draft.js')).href);
  let projections=0;
  // Inject a contradictory refusal only into an offline copy of a real reply.
  // Exercise both an acknowledged input and a missing acknowledgement.
  function checkLateRefusal(result) {
    assert.ok(result.events.some(e=>e.phase==='observed'));
    assert.ok(result.events.some(e=>e.phase==='accepted'));
    for (const acknowledged of [true,false]) {
      const rows=result.events.filter(e=>acknowledged || e.phase!=='accepted').map((e,i)=>({...e,seq:i+1}));
      const {epoch,operationId,elapsedMs}=rows.at(-1);
      assert.equal(describeDraftEvents(result,rows).outcome,result.outcome);
      rows.push({epoch,operationId,elapsedMs,seq:rows.length+1,phase:'prevented'});
      const facts=describeDraftEvents(result,rows.toReversed());
      assert.equal(facts.gap,true);
      assert.equal(facts.active,false);
      assert.equal(facts.outcome,'unknown');
      assert.equal(facts.dispatch,acknowledged?'accepted':'possibly_dispatched');
    }
    console.log('Late refusal replay OK',result.outcome);
  }
  function replay(result) {
    const rows=result.events;
    const status=describeDraftEvents(result,rows);
    const stale=rows.map(event=>({...event,epoch:'retired'}));
    assert.deepEqual(describeDraftEvents(result,[...rows.toReversed(),...rows,...stale]),status);
    assert.equal(describeDraftEvents(result,stale).active,false);
    assert.equal(describeDraftEvents(result,rows.slice(1)).outcome,'unknown');
    assert.equal(describeDraftEvents(result,rows,rows[0].expiresAt).active,false);
    assert.equal(status.outcome,result.outcome);
    assert.equal(status.dispatch,result.dispatch);
    if(result.control==='yielded') assert.equal(status.yielded,true);
    for(const event of rows){
      if(event.phase==='confirmed'){
        assert.equal(rows[event.seq-2].phase,'observed'); assert.equal(rows[event.seq-2].level,'E3');
      }
    }
    assert.equal(JSON.stringify(rows).includes(result.contextId??'never-a-context'),false);
    projections++;
  }
  const site = await draftSite();
  const backgroundSpec = log => ({...draftSpec(log.url),activation:'element'});
  const checks = [];
  const tabs = [];
  const popup = await extensionPage();
  const ext = (tabId,func,...args) => popup.evaluate('chrome.scripting.executeScript({target:{tabId:'+Number(tabId)+'},world:"ISOLATED",func:'+func+',args:'+JSON.stringify(args)+'}).then(r=>r[0].result)');
  const tool = async (i,name,args={}) => {
    const r = await clients[i].tool(name,args);
    assert.equal(r.isError,false,name+' '+r.text.slice(0,900));
    return r;
  };
  const run = async (i,code) => {
    const r=await tool(i,'raw_run',{tabId:tabs[i],code,timeoutMs:15000});
    assert.match(r.text,/^returned: /);
    return JSON.parse(r.text.slice('returned: '.length));
  };
  const draft = async(i,request) => {
    const result=await run(i,'return await page.managedDraft('+JSON.stringify({version:1,...request})+');');
    replay(result);
    return result;
  };
  const step = (i,contextId,step) => draft(i,{step,contextId});
  const evalPage = async (i,expression) => (await tool(i,'raw_eval',{tabId:tabs[i],expression})).data;
  async function open(i,log) {
    if (!tabs[i]) tabs[i]=(await tool(i,'raw_new',{url:log.url})).data.tabId;
    else await tool(i,'raw_goto',{tabId:tabs[i],url:log.url});
    await waitFor(async()=> (await evalPage(i,'document.readyState === "complete" && !!window.fixture')).valueOf() === true,'draft ready');
    assert.equal((await evalPage(i,'fixture.read()')).tenant,shop.tenant);
  }
  async function bind(i,log,activation='element') {
    const b=await draft(i,{step:'bind',spec:{...draftSpec(log.url),activation}});
    assert.equal(b.identity,'matched',JSON.stringify(b)); assert.ok(b.contextId);
    assert.equal(b.draft,'untouched'); assert.equal(b.dispatch,'not_dispatched');
    return b.contextId;
  }
  async function prepare(i,log,activation='element') {
    const id=await bind(i,log,activation);
    const p=await step(i,id,'prepare');
    assert.equal(p.control,'ready',JSON.stringify(p)); assert.equal(p.draft,'prepared');
    assert.equal((await evalPage(i,'fixture.flush()')).value,'18');
    return id;
  }
  async function clear(i,id) {
    const released = await step(i,id,'release');
    assert.equal(released.control,'released',JSON.stringify(released)); assert.equal(released.contextId,undefined);
    assert.equal(released.cleanup,'confirmed'); assert.equal(released.events.at(-1).phase,'released');
    await waitFor(async()=>await ext(tabs[i],()=>globalThis.__rawDraftWatches?.size ?? 0)===0,'all draft listeners removed');
  }
  function checkLedger(log,{attempts=0,applied=0,edits=1,pointer=false}={}) {
    // HTTP completion order need not match input order. Reconstruct it from
    // the independent synchronous counter of each individual document.
    for (const op of log.issued) {
      const rows=log.inputs.filter(x=>x.operationId===op).sort((a,b)=>a.seq-b.seq);
      for (const [i,row] of rows.entries()) {
        assert.equal(row.seq,i+1);
        assert.ok(Number.isFinite(row.at) && row.at >= (rows[i-1]?.at ?? 0));
      }
      const saves=rows.filter(x=>x.target==='save');
      if (saves.length) {
        assert.deepEqual(saves.map(x=>x.type),pointer ? ['pointerdown','mousedown','pointerup','mouseup','click'] : ['click']);
        assert.ok(saves.every(x=>x.trusted===pointer && x.value==='18'));
      }
    }
    assert.ok(log.inputs.every(x=>log.issued.has(x.operationId)));
    const clicks=log.inputs.filter(x=>x.type==='click' && x.target==='save');
    assert.equal(clicks.length,attempts,'save click count');
    assert.ok(clicks.every(x=>x.trusted===pointer && x.tenant===shop.tenant && x.value==='18'));
    const editsSeen=log.inputs.filter(x=>x.type==='input' && !x.trusted);
    assert.equal(editsSeen.length,edits);
    assert.ok(editsSeen.every(row=>row.target==='quantity' && row.value==='18' && row.seq===1));
    assert.ok(log.inputs.every(x=>x.tenant===shop.tenant && x.target!=='post'));
    if (!edits && !attempts) assert.equal(log.inputs.length,0,'no browser inputs');
    assert.equal(log.attempts.length,attempts); assert.equal(log.postings.length,0);
    assert.equal(log.changes.length,applied);
    assert.deepEqual(log.books[otherShop],{...shop,tenant:otherShop,value:'12'});
    assert.deepEqual(log.books[shop.tenant],{...shop,revision:applied?'19':'18',value:applied?'18':'12'});
    if (attempts) {
      assert.equal(log.attempts[0].operationId,clicks[0].operationId);
      assert.deepEqual(log.attempts[0],{...shop,value:'18',operationId:clicks[0].operationId});
    }
  }
  const check = async (name,fn) => {
    const start=performance.now();
    try { await fn(); }
    catch(error) { console.error('Managed draft failed in '+name); throw error; }
    checks.push(name);
    console.log('Managed draft OK',name,Math.round(performance.now()-start)+'ms');
  };
  try {
    await check('normal E3, duplicate commit, background focus',async()=>{
      const log=site.scenario(); await open(0,log);
      const focus = (id=tabs[0]) => ext(id,()=>({focus:document.hasFocus(),visibility:document.visibilityState}));
      const userFocus=await focus(human.id);
      assert.equal(userFocus.focus,true);
      const prior=await focus();
      const id=await prepare(0,log);
      assert.deepEqual(await focus(),prior);
      const result=await step(0,id,'commit');
      assert.deepEqual(await focus(human.id),userFocus);
      assert.equal(result.outcome,'confirmed_applied',JSON.stringify(result));
      assert.equal(result.verification.level,'E3'); assert.equal(result.dispatch,'accepted');
      checkLateRefusal(result);
      assert.equal(result.control,'observing',JSON.stringify(result)); assert.equal(result.cleanup,'confirmed');
      const rejected=await clients[0].tool('raw_run',{tabId:tabs[0],code:'return await page.managedDraft('+
        JSON.stringify({version:1,step:'prepare',contextId:id})+');'});
      assert.equal(rejected.isError,true);assert.match(rejected.text,/DRAFT_STEP_INVALID/);
      const again=await step(0,id,'commit'); assert.deepEqual(again.events,result.events);
      await evalPage(0,'fixture.flush()');
      checkLedger(log,{attempts:1,applied:1});
      assert.equal((await tabState()).find(tab=>tab.active).id,human.id);
      const after=await focus();
      console.log('Independent focus check',prior,after);
      assert.deepEqual(after,prior); assert.equal(after.visibility,'hidden');
      await clear(0,id);
    });
    await check('same URL store switch preserves original unsaved draft',async()=>{
      const log=site.scenario(); await open(0,log);
      const id=await prepare(0,log);
      await evalPage(0,'fixture.switchShop()');
      const result=await step(0,id,'commit');
      assert.equal(result.identity,'mismatch'); assert.equal(result.draft,'prepared');
      assert.equal(result.outcome,'not_dispatched');
      const after=await evalPage(0,'fixture.flush()');
      assert.equal(after.tenant,otherShop); assert.equal(after.value,'12');
      assert.deepEqual(await evalPage(0,'fixture.unsaved'),{[shop.tenant]:'18'});
      checkLedger(log); await clear(0,id);
    });
    await check('two clients, two tabs, unresolved after release, read-only recovery',async()=>{
      const log=site.scenario({drop:true}); await open(0,log); await open(1,log);
      const [left,right]=await Promise.all([bind(0,log),bind(1,log)]);
      const winner=await step(0,left,'prepare'); assert.equal(winner.control,'ready');
      const blocked=await step(1,right,'prepare'); assert.equal(blocked.reason,'RESOURCE_BUSY');
      await clear(1,right);
      const unknown=await step(0,left,'commit');
      assert.equal(unknown.outcome,'unknown',JSON.stringify(unknown));
      assert.equal(unknown.reason,'RECEIPT_MISSING'); assert.equal(unknown.dispatch,'accepted');
      checkLateRefusal(unknown);
      await evalPage(0,'fixture.flush()'); checkLedger(log,{attempts:1,applied:1});
      assert.equal((await step(0,left,'verify')).outcome,'unknown');
      await clear(0,left);
      const other=await bind(1,log);
      assert.equal((await step(1,other,'prepare')).reason,'OUTCOME_UNRESOLVED');
      await clear(1,other);
      log.hidden=false;
      const amended=await draft(1,{step:'reconcile',spec:backgroundSpec(log)});
      assert.equal(amended.relatedOperationId,unknown.operationId);
      assert.equal(amended.outcome,'confirmed_applied',JSON.stringify(amended));
      assert.equal(amended.verification.level,'E3');
      checkLedger(log,{attempts:1,applied:1});
    });
    const helpers={clients,pipe,site,open,bind,prepare,step,draft,clear,evalPage,ext,popup,tabs,
      check,checkLedger,run,waitFor,backgroundSpec};
    await exerciseDraftDocs({...helpers,packageRoot});
    await exerciseDraftFaults(helpers);
    // Only the test harness may change active tabs. Native X11 events use the
    // temporary display created for these two profiles, never the desktop.
    const activate = id => popup.evaluate('chrome.tabs.update('+Number(id)+',{active:true}).then(t=>t.active)');
    const x11 = (...args) => {
      assert.match(display,/^:[0-9]+$/);
      return execFileSync('xdotool',args,{env:{...process.env,DISPLAY:display,WAYLAND_DISPLAY:''},timeout:5000,encoding:'utf8'}).trim();
    };
    async function foreground(log) {
      await open(0,log);
      await activate(tabs[0]);
      await waitFor(()=>ext(tabs[0],()=>document.visibilityState==='visible'),'fixture foreground');
      const window=x11('search','--onlyvisible','--name','731').split('\n');
      assert.equal(window.length,1,'one isolated Chrome window must have our fixture selected');
      assert.match(window[0],/^[0-9]+$/);
      x11('windowraise',window[0],'windowfocus','--sync',window[0]);
      await waitFor(()=>ext(tabs[0],()=>document.hasFocus()),'foreground field document');
      // The X server queues resize and focus events from activation. Finish
      // the harness's own setup before observing a new user-action window.
      await ext(tabs[0],()=>new Promise(resolve=>{
        let timer;
        const ac = new AbortController();
        const settled = () => { clearTimeout(timer); timer=setTimeout(()=>{ac.abort();resolve(true);},300); };
        for (const name of ['resize','focus','focusin','selectionchange','scroll']) window.addEventListener(name,settled,{capture:true,signal:ac.signal});
        settled();
      }));
    }
    try {
      await check('trusted foreground press and paired release, one save',async()=>{
        const log=site.scenario(); await foreground(log);
        const id=await prepare(0,log,'pointer');
        const result=await step(0,id,'commit');
        assert.equal(result.outcome,'confirmed_applied',JSON.stringify(result));
        await evalPage(0,'fixture.flush()');
        checkLedger(log,{attempts:1,applied:1,pointer:true});
        assert.equal(result.control,'observing',JSON.stringify(result)); assert.equal(result.cleanup,'confirmed');
        const original=await evalPage(0,'fixture.inputs');
        assert.deepEqual(log.inputs.toSorted((a,b)=>a.seq-b.seq),original);
        assert.deepEqual(original.map(x=>x.type),['input','pointerdown','mousedown','pointerup','mouseup','click']);
        await clear(0,id);
      });
      await check('X11 mouse and keyboard takeover 18 to 27, Tab does not resume',async()=>{
        const log=site.scenario(); await foreground(log);
        const id=await prepare(0,log,'pointer');
        const {x,y}=await ext(tabs[0],()=>{
          const box=document.getElementById('quantity').getBoundingClientRect();
          const border=(outerWidth-innerWidth)/2;
          return {x:Math.round(screenX+border+box.left+box.width/2),y:Math.round(screenY+outerHeight-innerHeight-border+box.top+box.height/2)};
        });
        x11('mousemove',String(x),String(y),'click','1');
        await waitFor(()=>ext(tabs[0],()=>document.activeElement?.id==='quantity'),'native click reaches the original field',2000);
        x11('key','ctrl+a','2','7','Tab');
        await waitFor(()=>ext(tabs[0],()=>document.getElementById('quantity').value==='27' && document.activeElement.id!=='quantity'),'keyboard edit and blur',2000);
        const before=await ext(tabs[0],()=>({selection:document.getSelection().toString(),active:document.activeElement.id}));
        const result=await step(0,id,'commit');
        assert.equal(result.control,'yielded'); assert.equal(result.reason,'HUMAN_INTERVENTION');
        assert.equal(result.dispatch,'not_dispatched');
        const second=await step(0,id,'commit'); assert.deepEqual(second.events,result.events);
        assert.deepEqual(await ext(tabs[0],()=>({selection:document.getSelection().toString(),active:document.activeElement.id})),before);
        assert.equal((await evalPage(0,'fixture.flush()')).value,'27');
        assert.ok(log.inputs.some(x=>x.target==='quantity' && x.type==='pointerdown' && x.trusted));
        const original=await evalPage(0,'fixture.inputs');
        assert.deepEqual(log.inputs.toSorted((a,b)=>a.seq-b.seq),original);
        assert.deepEqual(original.filter(x=>x.type==='input').map(x=>[x.trusted,x.value]),[[false,'18'],[true,'2'],[true,'27']]);
        assert.equal(log.inputs.filter(x=>x.target==='save').length,0);
        checkLedger(log); await clear(0,id);
      });
      await exerciseDraftInputs({...helpers,foreground,x11});
    } finally { await activate(human.id); }
    assert.deepEqual(await popup.evaluate('chrome.storage.session.get("rawDraftPending").then(r=>r.rawDraftPending)'),[]);
    await exerciseDraftDisputes(helpers);
    console.log('Passive event replays OK',projections);
    return checks;
  } finally {
    try {
      for (const [i,tabId] of tabs.entries()) if (tabId) await tool(i,'raw_close',{tabId});
    } finally { await popup.close(); await site.close(); }
  }
}
