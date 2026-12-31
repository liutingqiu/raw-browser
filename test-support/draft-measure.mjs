/** Same-document cost and input-race measurements. Only the isolated extension
 * smoke calls this harness. It uses the selected distribution unchanged. */
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID,webcrypto} from 'node:crypto';
import vm from 'node:vm';
import {draftSite,draftSpec,shop,otherShop} from './draft-site.mjs';

const round = n => +n.toFixed(4);
function distribution(samples) {
  const sorted=samples.toSorted((a,b)=>a-b);
  assert.ok(sorted.length && sorted.every(Number.isFinite));
  const rank=p=>round(sorted[Math.ceil(p*sorted.length)-1]);
  return {n:sorted.length,p50:rank(.5),p95:rank(.95),max:rank(1)};
}
function summary(rows){
  return {baseline:distribution(rows.map(r=>r.baseline)), managed:distribution(rows.map(r=>r.managed)),
    difference:distribution(rows.map(r=>r.managed-r.baseline))};
}
export async function paired(name,trial,checkpoint,report=console.log) {
  const rows=[];
  async function pair(reverse) {
    const row={};
    for(const key of reverse?['managed','baseline']:['baseline','managed']) row[key]=await trial(key==='managed');
    return row;
  }
  const first=await pair(true);
  for(let i=0;i<10;i++) await pair(i%2===1);
  const batches=[];
  for(let batch=0;batch<3;batch++){
    const chunk=[];
    for(let i=0;i<100;i++)chunk.push(await pair((batch+i)%2===1));
    rows.push(...chunk);
    await checkpoint?.();
    batches.push(summary(chunk));
    // Numeric pairs only. Keep unrounded timings so a separate audit can
    // recompute the paired deltas and pooled ranks without page data.
    report('Draft samples',name,batch+1,JSON.stringify(chunk.map(r=>[r.baseline,r.managed])));
    report('Draft pairs',name,batch+1,JSON.stringify(batches.at(-1)));
  }
  return {first:{baseline:round(first.baseline),managed:round(first.managed)},batches,...summary(rows)};
}

// Exercise the actual extension coordinator, with in-memory successful page
// and empty storage replies. The control pays for the same scripted I/O only.
async function localCoordinator(packageRoot,spec){
  const timers=new Set();
  const start=performance.now();
  const scope=vm.createContext({URL,TextEncoder,crypto:webcrypto,performance,
    setTimeout(fn,ms){const timer=setTimeout(()=>{timers.delete(timer);fn();},ms);timers.add(timer);return timer;},
    clearTimeout(timer){timers.delete(timer);clearTimeout(timer);},
  });
  for(const script of ['draft-contract','draft-page','draft-proof','draft-pending','draft-control']){
    vm.runInContext(readFileSync(join(packageRoot,'edge-bridge/extension',script+'.js'),'utf8'),scope);
  }
  const storage={get:async()=>({})};
  const reply={ok:true,identity:'matched',point:{x:25,y:50},operationId:randomUUID()};
  const executeScript=async({args:[{step}]})=>[{frameId:0,documentId:'d',result:
    step==='lookup'?{state:'absent'}:step==='clear'?{ok:true,cleared:true}:reply}];
  const agent={tabId:1,client:{},generation:{}};
  const control=scope.RawDraftControl.create({chromeApi:{scripting:{executeScript},storage:{session:storage}},
    assertLive(){},trackEdit:(_,run)=>run(),command(){throw Error('unexpected input');}});
  const loadMs=performance.now()-start;
  const run=params=>control.execute({version:1,...params},agent);
  const io=step=>executeScript({args:[{step}]});
  const trial=async managed=>{
    const before=performance.now();
    let ready,release;
    if(managed){
      const {contextId}=await run({step:'bind',spec});
      ready=await run({step:'prepare',contextId});
      release=await run({step:'release',contextId});
    }else{
      await io('bind');await storage.get();await io('lookup');await io('prepare');await io('clear');
    }
    const elapsed=performance.now()-before;
    if(managed){assert.equal(ready.control,'ready');assert.equal(release.cleanup,'confirmed');assert.equal(release.contextId,undefined);}
    assert.equal(timers.size,0);
    return elapsed;
  };
  return {loadMs:round(loadMs),...await paired('local',trial),remainingTimers:timers.size};
}

export async function measureDrafts({mode,startupMs,profile,pipe,extensionPage,tabState,waitFor,createClient,packageRoot}){
  assert.ok(['static','redraw','hidden'].includes(mode));
  const site=await draftSite();
  const log=site.scenario();
  const spec={...draftSpec(log.url),activation:'element'};
  const cold={browserReadyMs:round(startupMs)};
  let popup,client,sessionId,tabId;
  const tool=async(name,args)=>{
    const r=await client.tool(name,args);
    assert.equal(r.isError,false,name+' '+r.text.slice(0,500));
    return r.data;
  };
  const timed=async code=>{
    const start=performance.now();
    const text=await tool('raw_run',{tabId,code,timeoutMs:10000});
    const elapsed=performance.now()-start;
    assert.match(text,/^returned: /);
    return {elapsed,value:JSON.parse(text.slice('returned: '.length))};
  };
  const send=(name,params)=>pipe(name,params,sessionId);
  const page=async expression=>{
    const response=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
    assert.equal(response.exceptionDetails,undefined,JSON.stringify(response.exceptionDetails));
    return response.result.value;
  };
  const ext=fn=>popup.evaluate('chrome.scripting.executeScript({target:{tabId:'+Number(tabId)+'},world:"ISOLATED",func:'+fn+'}).then(r=>r[0].result)');
  const original=await tabState();
  try {
    const started=performance.now();
    client=await createClient(profile);
    cold.mcpReadyMs=round(performance.now()-started);
    const claim=performance.now();
    tabId=(await tool('raw_claim',{label:'draft-cost',url:log.url})).tabId;
    const target=await waitFor(async()=>(await pipe('Target.getTargets')).targetInfos.find(t=>t.url===log.url),'measurement fixture');
    ({sessionId}=await pipe('Target.attachToTarget',{targetId:target.targetId,flatten:true}));
    await waitFor(()=>page('document.readyState==="complete" && !!window.fixture'),'ready measurement document');
    cold.claimAndLoadMs=round(performance.now()-claim);
    popup=await extensionPage();
    if(mode!=='hidden') await pipe('Target.activateTarget',{targetId:target.targetId});
    await waitFor(async()=>(await page('[document.visibilityState,document.hasFocus()]')).join(',')===
      (mode==='hidden'?'hidden,false':'visible,true'),'selected focus mode');
    const about=await page('('+function setup(redraw){
      const ids=['tenant','subject','role','kind','record','item','revision','quantity','save','operation','receipt'];
      const nodes=ids.map(id=>document.getElementById(id));
      const mark=document.getElementById('message');
      const measure=window.measure={frames:0};
      measure.state=()=>({viewport:[innerWidth,innerHeight],visibility:document.visibilityState,focused:document.hasFocus(),
        elements:document.body.querySelectorAll('*').length,same:nodes.every((n,i)=>n===document.getElementById(ids[i]))});
      measure.reset=op=>{
        document.getElementById('operation').textContent=op;
        document.getElementById('receipt').href='receipts/'+op;
        document.getElementById('quantity').value='12';
        document.getElementById('revision').textContent='18';
        return fixture.read();
      };
      // Only a test load on a non-target element, without moving the form.
      if(redraw){
        const repaint=()=>{mark.style.backgroundColor=(++measure.frames%2)?'#f7f7f7':'#ffffff';measure.raf=requestAnimationFrame(repaint);};
        measure.raf=requestAnimationFrame(repaint);
      }
      return measure.state();
    }+')('+(mode==='redraw')+')');
    const check=async()=>{
      assert.equal(await ext(()=>globalThis.__rawDraftWatches?.size??0),0);
      assert.deepEqual(await popup.evaluate('chrome.storage.session.get("rawDraftPending").then(r=>r.rawDraftPending??[])'),[]);
      assert.deepEqual(await page('measure.state()'),about);
      assert.equal(log.postings.length,0);
      assert.deepEqual(log.books[otherShop],{...shop,tenant:otherShop,value:'12'});
    };
    const bind='const b=await page.managedDraft('+JSON.stringify({version:1,step:'bind',spec})+');'+
      'if(!b.contextId || b.identity!=="matched") throw Error("bind "+b.reason);'+
      'const step=step=>page.managedDraft({version:1,step,contextId:b.contextId});';
    const oldRead='const row=await page.eval("fixture.read()");'+
      'if(row.value!=="12"||row.revision!=="18"||row.tenant!=="河岸书店")throw Error("stale start");';
    const read=await paired('read',async managed=>{
      const {elapsed,value}=await timed(managed?bind+'return [(await step("release")).cleanup];':oldRead+'return ["read"];');
      assert.deepEqual(value,[managed?'confirmed':'read']);return elapsed;
    },check);
    assert.deepEqual([log.inputs.length,log.attempts.length,log.lookups.length],[0,0,0]);
    // Only a foreground document receives trusted keyboard input. The hidden
    // case uses an explicitly untrusted fixture event without stealing focus.
    // Compare the same non-editing key on the same document. Use
    // a document listener after the extension's window capture handler. The
    // elapsed time includes Chrome event delivery, but no cross-clock maths.
    const fence=await paired('capture',async managed=>{
      const {value}=await timed(managed?bind+'return [b.contextId];':oldRead+'return [null];');
      await ext(()=>{
        delete globalThis.captureProbe;
        document.addEventListener('keydown',event=>{
          const elapsed=performance.now()-event.timeStamp;
          const watches=[...(globalThis.__rawDraftWatches?.values()??[])];
          globalThis.captureProbe={elapsed,trusted:event.isTrusted,count:watches.length,latched:watches.some(w=>w.intervened)};
        },{capture:true,passive:true,once:true});
      });
      const key={key:'Shift',code:'ShiftLeft',windowsVirtualKeyCode:16};
      if(mode==='hidden') await page('document.dispatchEvent(new KeyboardEvent("keydown",{key:"Shift",bubbles:true}))');
      else {
        await send('Input.dispatchKeyEvent',{type:'rawKeyDown',...key});
        await send('Input.dispatchKeyEvent',{type:'keyUp',...key});
      }
      const capture=await ext(()=>globalThis.captureProbe);
      assert.ok(capture && capture.trusted===(mode!=='hidden') && capture.elapsed>=0,JSON.stringify(capture));
      assert.equal(capture.count,managed?1:0);assert.equal(capture.latched,managed);
      if(managed){
        const after=await timed('const step=step=>page.managedDraft({version:1,step,contextId:'+JSON.stringify(value[0])+'});'+
          'const p=await step("prepare");const r=await step("release");return [p.control,p.dispatch,p.draft,r.cleanup];');
        assert.deepEqual(after.value,['yielded','not_dispatched','untouched','confirmed']);
      }
      return capture.elapsed;
    },check);
    assert.deepEqual([log.inputs.length,log.attempts.length,log.lookups.length],[0,0,0]);
    const edit='await page.eval('+JSON.stringify('(()=>{quantity.value="18";quantity.dispatchEvent(new InputEvent("input",{bubbles:true,composed:true,inputType:"insertReplacementText"}));return true;})()')+');'+
      'await page.eval("save.click();true");';
    const protectedEdit=bind+'const p=await step("prepare");if(p.control!=="ready")throw Error("prepare "+p.reason);'+
      'const s=await step("commit");const r=await step("release");'+
      'if(s.outcome!=="confirmed_applied" || s.verification.level!=="E3" || s.control!=="observing" || r.cleanup!=="confirmed")throw Error("commit "+s.reason);';
    const save=await paired('save',async managed=>{
      // Allocate the same original row, new site operation and same DOM for
      // each arm. Prior attempts, receipts and changes stay in the ledger.
      const op=log.issue();
      Object.assign(log.books[shop.tenant],shop,{value:'12'});
      const before=await page('measure.reset('+JSON.stringify(op)+')');
      assert.deepEqual(before,{...shop,operationId:op,value:'12'});
      const n=log.attempts.length,queries=log.lookups.length;
      const {elapsed,value}=await timed((managed?protectedEdit:oldRead+edit)+'return await page.eval("fixture.flush()");');
      assert.equal(value.operationId,op); assert.equal(value.revision,'19');assert.equal(value.value,'18');
      assert.equal(log.inputs.length,(n+1)*2);
      const rows=log.inputs.slice(-2).sort((a,b)=>a.seq-b.seq);
      assert.deepEqual(rows.map(r=>[r.operationId,r.type,r.target,r.value,r.trusted,r.seq]),
        [[op,'input','quantity','18',false,n*2+1],[op,'click','save','18',false,n*2+2]]);
      assert.equal(log.attempts.length,n+1);assert.deepEqual(log.attempts[n],{...shop,operationId:op,value:'18'});
      assert.equal(log.changes.length,n+1);assert.deepEqual(log.changes[n],{...shop,operationId:op,revision:'19',value:'18'});
      assert.ok(log.lookups.slice(queries).every(id=>id===op));
      assert.equal(managed?log.lookups.length-queries>=3:log.lookups.length===queries,true);
      return elapsed;
    },check);
    assert.equal(log.changes.length,622);
    assert.equal(log.receipts.size,622);
    const frames=await page('cancelAnimationFrame(measure.raf);measure.frames');
    assert.equal(frames>0,mode==='redraw');
    const local=await localCoordinator(packageRoot,spec);
    await check();
    const results={mode,cold,about,frames,read,fence,keyboardTrusted:mode!=='hidden',save,local,ledger:{inputs:log.inputs.length,attempts:log.attempts.length,
      changes:log.changes.length,postings:log.postings.length,lookups:log.lookups.length}};
    await pipe('Target.detachFromTarget',{sessionId}); sessionId=undefined;
    await tool('raw_close',{tabId});tabId=undefined;
    await client.close();await popup.close();popup=undefined;
    await waitFor(async()=>(await tabState()).length===original.length,'measurement tabs closed');
    assert.deepEqual((await tabState()).map(t=>t.id).sort(),original.map(t=>t.id).sort());
    console.log('Draft cost result',JSON.stringify(results));
  } finally {
    if(sessionId) await pipe('Target.detachFromTarget',{sessionId}).catch(()=>{});
    if(tabId)await tool('raw_close',{tabId}).catch(()=>{});
    await client?.close();await popup?.close().catch(()=>{});await site.close();
  }
}
