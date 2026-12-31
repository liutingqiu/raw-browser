import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { draftSpec } from '../test-support/draft-site.mjs';

const plain = value => JSON.parse(JSON.stringify(value));
const turn = () => new Promise(r => setImmediate(r));
const spec = () => draftSpec('http://127.0.0.1:9200/draft/a/');
function fixture(hooks = {}) {
  let now = 21;
  const actions = [];
  const crypto = hooks.digest ? { randomUUID:()=>webcrypto.randomUUID(),subtle:{digest:async(...args)=>{
    await hooks.digest(); return webcrypto.subtle.digest(...args);
  }}} : webcrypto;
  const timer = (fn,ms,...args) => setTimeout(ms===20 && hooks.stability ? async()=>{await hooks.stability();fn();}:fn,hooks.delay?.(ms) ?? ms,...args);
  const ctx = vm.createContext({URL, TextEncoder, crypto, Date:hooks.wall ? {now:hooks.wall} : Date,
    performance:{ now:() => now }, setTimeout:timer, clearTimeout});
  for (const file of ['draft-contract','draft-page','draft-proof','draft-pending','draft-control','bridge-core']) {
    vm.runInContext(fs.readFileSync(new URL('../edge-bridge/extension/' + file + '.js',import.meta.url),'utf8'),ctx);
  }
  const site = new Map();
  const state = tab => {
    if (!site.has(tab)) site.set(tab,{ documentId:'doc-'+tab, operationId:webcrypto.randomUUID(), point:{x:55,y:22,width:31,height:19} });
    return site.get(tab);
  };
  const storage = hooks.storage ?? {};
  const chrome = {
    storage:{ session:{
      get:async key => { await hooks.storageRead?.(); return { [key]:structuredClone(storage[key]) }; },
      set:async values => { await hooks.storageWrite?.(values); Object.assign(storage,structuredClone(values)); },
    } },
    tabs:{ get: async id => ({id, url:'http://127.0.0.1:9200/draft/a/', active:false}) },
    debugger:{ attach:async () => {}, detach:async () => {}, sendCommand:async ({tabId},method,params) => {
      actions.push([tabId,method,params.type ?? params.enabled]);
      await hooks.command?.(method,params,tabId);
      return {};
    } },
    scripting: { executeScript: async ({func,args,target,world}) => {
      const tab = target.tabId, model = state(tab);
      if (func !== ctx.RawDraftPage && func !== ctx.RawDraftLookup) return [];
      assert.equal(world, 'ISOLATED');
      if (target.documentIds && target.documentIds[0] !== model.documentId) throw Error('stale main frame');
      const step = func === ctx.RawDraftLookup ? 'lookup' : args[0].step;
      actions.push([tab,step]);
      const over = await hooks.script?.(step,model,tab,args[0]);
      const result = over ?? (step === 'clear' ? {ok:true,cleared:true} : step === 'lookup' ? { state:'absent' } : {ok:true, identity:'matched',operationId:model.operationId,point:model.point,preExisting:false});
      return [{frameId:0, documentId:model.documentId, result}];
    } },
  };
  const bridge = ctx.RawEdgeBridgeCore.createBridgeExecutor(chrome);
  bridge.setDraftAvailability(true);
  const run = async (clientId,tabId,params,signal) => plain(await bridge.execute({op:'cdp',payload:{clientId,tabId,method:'Raw.managedDraft',params}}, {signal}));
  const pause = tabId => bridge.execute({op:'browserCdp',payload:{clientId:'manual',method:'Raw.pause',params:{tabId}}});
  const handle = (clientId,tabId) => ({
    bind: (s=spec()) => run(clientId,tabId,{version:1,step:'bind',spec:s}),
    reconcile: (s=spec()) => run(clientId,tabId,{version:1,step:'reconcile',spec:s}),
    step: (contextId,step,signal) => run(clientId,tabId,{version:1,step,contextId},signal),
  });
  return {bridge,run,actions,state,pause,handle,advance:ms=>now+=ms,
    first:handle('a',11),second:handle('b',12),inputs:()=>actions.filter(x=>x[1]==='Input.dispatchMouseEvent').map(x=>x[2])};
}

async function prepared(h) {
  const b = await h.bind(); assert.equal(b.identity,'matched');
  const p = await h.step(b.contextId,'prepare'); assert.equal(p.draft,'prepared', JSON.stringify(p));
  return p.contextId;
}

test('binding is read only. Another client, tab, rebind after detach or unsupported combination cannot use the handle', async () => {
  const w = fixture(); const {contextId} = await w.first.bind();
  assert.ok(contextId); assert.deepEqual(w.inputs(),[]);
  for (const h of [w.second,w.handle('b',11),w.handle('a',12)]) await assert.rejects(h.step(contextId,'prepare'), /DRAFT_CONTEXT_INVALID/);
  await w.bridge.releaseClient('a'); await turn();
  await assert.rejects(w.first.step(contextId,'prepare'), /DRAFT_CONTEXT_INVALID/);
  w.bridge.setDraftAvailability(false);
  await assert.rejects(w.first.bind(), /CAPABILITY_UNSUPPORTED/);
  assert.equal(w.actions.some(x=>x[1]==='prepare'),false);
});

test('two tabs sharing a business record cannot hold write authority together, unrelated records remain usable',async () => {
  const w = fixture(); const id = await prepared(w.first);
  const s = spec(); s.expected.role='different'; s.expected.revision='19';
  const b = await w.second.bind(s);
  const conflict = await w.second.step(b.contextId,'prepare');
  assert.equal(conflict.reason,'RESOURCE_BUSY'); assert.equal(conflict.dispatch,'not_dispatched');
  const other = spec(); other.expected.record='732';
  const free = await w.second.bind(other); assert.equal((await w.second.step(free.contextId,'prepare')).draft,'prepared');
  await w.second.step(free.contextId,'release');
  await w.first.step(id,'release');
  await assert.rejects(w.first.step(id,'commit'),/DRAFT_CONTEXT_INVALID/);
  assert.equal(w.actions.filter(x=>x[1]==='prepare').length,2);
  await w.bridge.releaseAllClients();
});

test('a duplicate commit never issues a second press, lost proof stays unknown and verification is read only',async () => {
  const w = fixture(); const id = await prepared(w.first);
  const [one,two] = await Promise.all([w.first.step(id,'commit'),w.first.step(id,'commit')]);
  assert.equal(one.outcome,'unknown'); assert.equal(two.outcome,'unknown');
  assert.equal(one.dispatch,'accepted');
  assert.deepEqual(w.inputs(), ['mousePressed','mouseReleased']);
  await w.first.step(id,'verify'); await w.first.step(id,'release');
  assert.deepEqual(w.inputs(), ['mousePressed','mouseReleased']);
  assert.equal(JSON.stringify(one.events).includes('731'), false);
  assert.equal(w.actions.some(x=>x[1]==='Emulation.setFocusEmulationEnabled'),false);
});

test('prepare after a save reports an invalid step without presenting the old dispatch as a new answer',async()=>{
  const w=fixture(); const id=await prepared(w.first);
  const saved=await w.first.step(id,'commit');
  const snapshot=plain(w.actions);
  await assert.rejects(w.first.step(id,'prepare'),/DRAFT_STEP_INVALID/);
  assert.deepEqual(w.actions,snapshot);
  assert.deepEqual((await w.first.step(id,'commit')).events,saved.events);
  assert.deepEqual(w.inputs(),['mousePressed','mouseReleased']);
  await w.first.step(id,'release');await w.bridge.releaseAllClients();
});

for (const cause of ['time limit','disconnect','expiry']) test('a delayed renderer edit after '+cause+' stays fenced and is never reported as untouched',async()=>{
  const gate=Promise.withResolvers(), started=Promise.withResolvers();
  let issued=false;
  const w=fixture({delay:ms=>issued && ms===3000?30:ms,script:async(step,model,tab)=>{
    if(step==='prepare' && tab===11){issued=true;started.resolve();await gate.promise;}
  }});
  try {
    const {contextId:id}=await w.first.bind();
    const work=w.first.step(id,'prepare');
    await started.promise;
    if(cause==='disconnect') w.bridge.setDraftAvailability(false);
    if(cause==='expiry') w.advance(30001);
    const r=await work;
    assert.equal(r.draft,'uncertain');assert.equal(r.dispatch,'not_dispatched');
    assert.equal(r.control,'blocked');assert.equal(r.cleanup,'confirmed');
    if(cause==='disconnect') w.bridge.setDraftAvailability(true);
    else {
      const releasing=await w.first.step(id,'release');
      assert.equal(releasing.reason,'BROWSER_EFFECT_PENDING');assert.equal(releasing.draft,'uncertain');
      assert.equal(releasing.events.some(e=>e.phase==='released'),false);
    }
    const b=await w.second.bind();
    assert.equal((await w.second.step(b.contextId,'prepare')).reason,'RESOURCE_BUSY');
    gate.resolve(); await turn();
    if(cause!=='disconnect') {
      assert.equal((await w.first.step(id,'commit')).dispatch,'not_dispatched');
      const released=await w.first.step(id,'release');
      assert.equal(released.control,'released');assert.equal(released.draft,'uncertain');
    }
    await w.second.step(b.contextId,'release');
    await w.second.step(await prepared(w.second),'release');
    assert.deepEqual(w.inputs(),[]);
    assert.deepEqual(w.actions.filter(row=>row[1]==='prepare'),[[11,'prepare'],[12,'prepare']]);
  } finally {gate.resolve();await w.bridge.releaseAllClients();}
});

for (const fault of ['pause','expired','document','human','cancel','move','role']) {
  test('pre-dispatch ' + fault + ' cannot generate a new click or automatic continuation',async () => {
    let calls=0;
    const controller = new AbortController();
    const w = fixture({ script: async (step,model) => {
      if (step !== 'inspect' || ++calls !== 2) return;
      if (fault==='pause') await w.pause(11);
      if (fault==='expired') w.advance(30001);
      if (fault==='document') w.bridge.noteNavigated(11);
      if (fault==='cancel') controller.abort();
      if (fault==='human') return {ok:false,reason:'HUMAN_INTERVENTION',identity:'unknown'};
      if (fault==='role') return {ok:false,reason:'IDENTITY_CHANGED',identity:'mismatch'};
      if (fault==='move') model.point={ ...model.point,x:88 };
    }});
    const id = await prepared(w.first);
    const result = await w.first.step(id,'commit',controller.signal).catch(e=>e);
    assert.equal(calls,2);
    if (fault==='cancel') assert.match(result.message,/CANCELLED/);
    else assert.equal(result.dispatch,'not_dispatched',JSON.stringify(result));
    await w.first.step(id,'commit').catch(()=>{});
    assert.deepEqual(w.inputs(),[]);
    await w.bridge.releaseAllClients();
  });
}

test('pause after down permits only the paired release, preserves evidence uncertainty and restores focus', async () => {
  const w = fixture({ command: async (method,params) => {
    if (params.type==='mousePressed') await w.pause(11);
  }});
  const id = await prepared(w.first);
  const result = await w.first.step(id,'commit');
  assert.equal(result.outcome,'unknown'); assert.equal(result.control,'yielded');
  assert.deepEqual(w.inputs(),['mousePressed','mouseReleased']);
  assert.equal(w.actions.some(x=>x[1]==='Emulation.setFocusEmulationEnabled'),false);
  await w.first.step(id,'verify');
  await w.first.step(id,'release');
  assert.deepEqual(w.inputs(),['mousePressed','mouseReleased']);
});


test('a navigation during a pending press holds the cross-tab fence until the underlying command settles',async () => {
  let resolveDown, signalStarted;
  const gate = new Promise(r=>resolveDown=r), started = new Promise(r=>signalStarted=r);
  const w = fixture({ command: async (_,p) => {
    if (p.type === 'mousePressed') { signalStarted(); await gate; }
  }});
  const id = await prepared(w.first);
  const work = w.first.step(id,'commit');
  await started;
  w.bridge.noteDetached(11);
  const result = await work;
  assert.equal(result.dispatch,'possibly_dispatched');
  assert.equal(result.outcome,'unknown');
  const b = await w.second.bind();
  assert.equal((await w.second.step(b.contextId,'prepare')).reason,'RESOURCE_BUSY');
  resolveDown(); await turn();
  const next = await w.second.bind();
  assert.equal((await w.second.step(next.contextId,'prepare')).reason,'OUTCOME_UNRESOLVED');
  assert.deepEqual(w.inputs(),['mousePressed']);
  await w.bridge.releaseAllClients();
});

test('a non-fresh receipt or a user takeover while the site baseline is pending never edits a field',async () => {
  for (const fault of ['found','unavailable','pause']) {
    const w = fixture({script:async step => {
      if (step !== 'lookup') return;
      if (fault === 'pause') { await w.pause(11); return {state:'absent'}; }
      return {state:fault};
    }});
    const {contextId} = await w.first.bind();
    const result = await w.first.step(contextId,'prepare');
    assert.equal(result.dispatch,'not_dispatched');
    assert.equal(result.draft,'untouched');
    assert.equal(w.actions.some(x=>x[1]==='prepare'),false);
    await w.bridge.releaseAllClients();
  }
});

test('the same site operation cannot be repeated under a new context, even after release',async () => {
  const w = fixture(); const id = await prepared(w.first);
  await w.first.step(id,'commit'); await w.first.step(id,'release');
  const other = await w.first.bind();
  assert.equal((await w.first.step(other.contextId,'prepare')).reason,'REQUEST_SPENT');
  assert.deepEqual(w.inputs(),['mousePressed','mouseReleased']);
  await w.bridge.releaseAllClients();
});


test('a late correlated receipt can amend unknown, unrelated and contradictory observations never infer success',async () => {
  let status = 'absent';
  const w = fixture({script:async (step,model) => {
    if (step!=='lookup' || status==='absent') return;
    const reject = status === 'rejected';
    return {state:'found',receipt:{...spec().expected,operationId:model.operationId,value:'18',previousRevision:'18',
      revision:reject?'18':'19',status:reject?'rejected':'applied',applied:!reject,
      ...(status==='other'?{tenant:'unrelated'}:{})}};
  }});
  const id = await prepared(w.first);
  const first = await w.first.step(id,'commit');
  assert.equal(first.outcome,'unknown');
  status='other';
  assert.equal((await w.first.step(id,'verify')).reason,'RECEIPT_MISMATCH');
  status='applied';
  const receipt=await w.first.step(id,'verify');
  assert.equal(receipt.outcome,'confirmed_applied');
  assert.equal(receipt.verification.level,'E3');
  assert.deepEqual(receipt.events.slice(0,first.events.length),first.events);
  status='absent';
  assert.equal((await w.first.step(id,'verify')).outcome,'confirmed_applied');
  status='rejected';
  assert.equal((await w.first.step(id,'verify')).reason,'CONFLICTING_PROOF');
  status='applied';
  assert.equal((await w.first.step(id,'verify')).outcome,'unknown');
  assert.deepEqual(w.inputs(),['mousePressed','mouseReleased']);
  await w.first.step(id,'release');
});

test('an explicit opt-in can skip an already satisfied draft without making an extra click',async () => {
  const w=fixture({script:async (step,model) => step==='bind' ? {...model, ok:true,identity:'matched',preExisting:true} : undefined});
  const s=spec(); s.skipIfSatisfied=true; s.before=s.value;
  const result=await w.first.bind(s);
  assert.equal(result.alreadySatisfied,true);
  assert.equal(result.dispatch,'not_dispatched');
  assert.equal(result.verification.preExisting,true);
  assert.equal(result.contextId,undefined);
  assert.deepEqual(w.inputs(),[]);
});

function confirm(id) {
  return { state:'found', receipt:{ ...spec().expected, operationId:id, value:'18', previousRevision:'18',
    revision:'19', status:'applied', applied:true } };
}

test('an unresolved resource survives release, client loss and worker restart. Only an independent receipt retires it', async () => {
  const storage = {};
  const w = fixture({storage});
  const id = await prepared(w.first);
  const op = w.state(11).operationId;
  const outcome = await w.first.step(id,'commit');
  assert.equal(outcome.outcome,'unknown');
  await w.first.step(id,'release');
  const denied = async h => {
    const b = await h.bind();
    const blocked = await h.step(b.contextId,'prepare');
    assert.equal(blocked.reason,'OUTCOME_UNRESOLVED');
    assert.equal(blocked.draft,'untouched');
    await h.step(b.contextId,'release');
  };
  await denied(w.second);
  await w.bridge.releaseAllClients();
  assert.ok(!/actor-5|"731"|河岸|receipts|https?:|潮汐|clerk/.test(JSON.stringify(storage)));
  let visible = false;
  const again = fixture({storage, script:async (step, model, tab, args) => {
    if (step === 'lookup' && visible && args.operationId === op) return confirm(op);
  }});
  await denied(again.second);
  const different = spec(); different.expected.role='different';
  const mismatch = await again.second.reconcile(different);
  assert.equal(mismatch.reason,'RECONCILE_MISMATCH');
  assert.equal((await again.second.reconcile()).outcome,'unknown');
  await denied(again.second);
  visible = true;
  const proof = await again.second.reconcile();
  assert.equal(proof.outcome,'confirmed_applied');
  assert.equal(proof.verification.level,'E3');
  assert.equal(proof.contextId,undefined);
  assert.deepEqual(again.inputs(),[]);
  assert.equal(again.actions.some(x=>x[1]==='prepare'),false);
  const newId = await prepared(again.second);
  assert.notEqual(newId,id);
  await again.second.step(newId,'release');
  await again.bridge.releaseAllClients();
});

test('transient absent receipt admits budgeted GETs and one press only', async () => {
  let after = 0, clicked = false;
  const w = fixture({command:async (_,p) => { if (p.type==='mouseReleased') clicked=true; },
    script:async (step,model) => { if (step==='lookup' && clicked && ++after===2) return confirm(model.operationId); }});
  const result = await w.first.step(await prepared(w.first),'commit');
  assert.equal(after,2); assert.equal(result.outcome,'confirmed_applied');
  assert.deepEqual(w.inputs(),['mousePressed','mouseReleased']);
  assert.deepEqual(result.events.filter(x=>x.phase==='observed').map(x=>x.reason),['RECEIPT_MISSING',undefined]);
  await w.bridge.releaseAllClients();
});

test('a malformed, missing or unconfirmed session ledger fails closed before any press', async () => {
  for (const options of [{storage:{rawDraftPending:null}}, {storageRead(){throw Error('unavailable');}},
    {storageWrite(){throw Error('full');}}, {storage:{rawDraftPending:[{}]}}]) {
    const w = fixture(options);
    const {contextId} = await w.first.bind();
    const p = await w.first.step(contextId,'prepare');
    const result = p.reason ? p : await w.first.step(contextId,'commit');
    assert.equal(result.reason,'DRAFT_STORAGE_UNCONFIRMED');
    assert.deepEqual(w.inputs(),[]);
    await w.bridge.releaseAllClients();
  }
});

test('pre-dispatch cancellation during reservation retires only its own marker and never edits again',async () => {
  let tick = 0;
  const storage = {};
  const w = fixture({storage, storageWrite:async () => { if (++tick===1) await w.pause(11); }});
  const id = await prepared(w.first);
  const result = await w.first.step(id,'commit');
  assert.equal(result.control,'yielded'); assert.equal(result.dispatch,'not_dispatched');
  assert.deepEqual(w.inputs(),[]); assert.deepEqual(storage.rawDraftPending,[]);
  const next = await prepared(w.second);
  await w.second.step(next,'release');
  await w.bridge.releaseAllClients();
});

test('a pending site read cannot use a second recovery, retired or disputed proof to release a new write',async () => {
  let start,finish, late = false;
  const started = new Promise(resolve=>start=resolve), gate = new Promise(resolve=>finish=resolve);
  const storage = {};
  const w = fixture({storage,script:async (step,model,tab,args) => {
    if (step!=='lookup' || !late) return;
    start(); await gate;
    return confirm(args.operationId);
  }});
  const id = await prepared(w.first);
  await w.first.step(id,'commit');
  assert.equal((await w.second.reconcile()).reason,'USE_ORIGINAL_CONTEXT');
  await w.first.step(id,'release'); late=true;
  const work = w.second.reconcile();
  await started;
  assert.equal((await w.first.reconcile()).reason,'RESOURCE_BUSY');
  const b = await w.first.bind();
  assert.equal((await w.first.step(b.contextId,'prepare')).reason,'RESOURCE_BUSY');
  finish();
  assert.equal((await work).outcome,'confirmed_applied');
  assert.deepEqual(storage.rawDraftPending,[]);
  assert.equal((await w.first.reconcile()).reason,'RECONCILE_MISMATCH');
  await w.bridge.releaseAllClients();
});

test('silently deleting the session ledger does not make an unresolved object writable',async () => {
  const storage = {};
  const w = fixture({storage});
  const id = await prepared(w.first);
  await w.first.step(id,'commit'); await w.first.step(id,'release');
  delete storage.rawDraftPending;
  const b = await w.second.bind();
  assert.equal((await w.second.step(b.contextId,'prepare')).reason,'DRAFT_STORAGE_UNCONFIRMED');
  assert.deepEqual(w.inputs(),['mousePressed','mouseReleased']);
  await w.bridge.releaseAllClients();
});

for (const problem of ['refused','error','timeout']) {
  test('release waits for its own renderer cleanup acknowledgement and can retry cleanup only: '+problem,async () => {
    const clears=[];
    const w=fixture({ script:async (step,model,tab,args) => {
      if (step !== 'clear') return;
      clears.push(plain(args));
      if (clears.length === 1) {
        if (problem==='error') throw Error('detached');
        if (problem==='timeout') return new Promise(()=>{});
        return {ok:false};
      }
      return {ok:true,cleared:true};
    }});
    const id=await prepared(w.first);
    const released=await w.first.step(id,'release');
    assert.equal(released.control,'blocked');
    assert.equal(released.contextId,id);
    assert.equal(released.cleanup,'unconfirmed');
    assert.equal(released.reason,'CLEANUP_UNCONFIRMED');
    assert.ok(released.events.every(e=>e.phase!=='released'));
    assert.deepEqual(Object.keys(clears[0]).sort(),['step','watchId']);
    assert.equal((await w.first.step(id,'commit')).dispatch,'not_dispatched');
    const retry=await w.first.step(id,'release');
    assert.equal(retry.control,'released');
    assert.equal(retry.cleanup,'confirmed');
    assert.equal(retry.contextId,undefined);
    assert.equal(retry.events.at(-1).phase,'released');
    assert.deepEqual(clears,[clears[0],clears[0]]);
    assert.deepEqual(w.inputs(),[]);
    await w.bridge.releaseAllClients();
  });
}

test('same-document intervention after a dispatched save survives a strong receipt and cleanup',async () => {
  let sent=false;
  const w=fixture({command:async (_,p) => {if(p.type==='mouseReleased') sent=true;},
    script:async (step,model)=>{
      if (step==='lookup' && sent) return confirm(model.operationId);
      if (step==='clear') return {ok:true,cleared:true,intervened:sent};
    }});
  const id=await prepared(w.first);
  const r=await w.first.step(id,'commit');
  assert.equal(r.control,'yielded'); assert.equal(r.cleanup,'confirmed');
  assert.equal(r.outcome,'confirmed_applied'); assert.equal(r.reason,'HUMAN_INTERVENTION');
  assert.equal(r.events.filter(e=>e.phase==='yielded').length,1);
  assert.deepEqual((await w.first.step(id,'commit')).events,r.events);
  const released=await w.first.step(id,'release');
  assert.equal(released.control,'released');
  assert.equal(w.actions.filter(x=>x[1]==='clear').length,1);
  assert.deepEqual(w.inputs(),['mousePressed','mouseReleased']);
  await w.bridge.releaseAllClients();
});

for (const jump of [60_000,-60_000]) test('a wall clock jump cannot extend a suspended lease: '+jump,async () => {
  let shift=0;
  const w=fixture({wall:()=>1_000_000+shift});
  const id=await prepared(w.first);
  shift=jump;
  const result=await w.first.step(id,'commit');
  assert.equal(result.dispatch,'not_dispatched');
  assert.equal(result.reason,'EXPIRED');
  assert.deepEqual(w.inputs(),[]);
  await w.bridge.releaseAllClients();
});

test('a late or cancelled lookup leaves a diagnostic and no new business input',async () => {
  let clicked=false;
  const w=fixture({command:async(_,p)=>{if(p.type==='mouseReleased') clicked=true;},script:async(step,model)=>{
    if(step==='lookup' && clicked){w.advance(35_000);return confirm(model.operationId);}
  }});
  const r=await w.first.step(await prepared(w.first),'commit');
  assert.equal(r.outcome,'unknown');
  assert.equal(r.reason,'EXPIRED');
  assert.deepEqual(w.inputs(),['mousePressed','mouseReleased']);
  await w.bridge.releaseAllClients();
});

// Inject a real executor pause/cancel at every async boundary on the happy
// path. The mock records browser effects when their API is invoked, before
// resolution, so suppressing the result cannot hide a dispatch.
for (const activation of ['pointer','element']) for (const trigger of ['pause','cancel'])
  test(activation+' '+trigger+' at each asynchronous writing boundary fences every subsequent business input',async ()=>{
  const points=['bind','identify','read','preflight','prepare','inspect','baseline','reserveRead','reserveWrite',
    'reserveCheck','stability','last',...(activation==='pointer'?['mousePressed','mouseReleased']:['activate']),
    'proof','retireRead','retireWrite','retireCheck','clear'];
  await Promise.all(points.map(async point=>{
    const controller=new AbortController();
    let triggered=false, snapshot, reads=0, writes=0, lookups=0, inspections=0;
    const inject=async label=>{
      if (label!==point || triggered) return;
      triggered=true;
      snapshot=w.actions.length;
      if (trigger==='pause') await w.pause(11); else controller.abort();
    };
    const w=fixture({digest:()=>inject('identify'),stability:()=>inject('stability'),
      command:async(_,p)=>inject(p.type),
      storageRead:()=>inject(['read','reserveRead','reserveCheck','retireRead','retireCheck'][reads++]),
      storageWrite:()=>inject(['reserveWrite','retireWrite'][writes++]),
      script:async(step,model)=>{
        const label=step==='lookup'?['preflight','baseline','proof'][lookups++]:step==='inspect'?['inspect','last'][inspections++]:step;
        await inject(label);
        if(label==='activate')return {ok:true,activated:true};
        if(label==='proof')return confirm(model.operationId);
      }});
    const label=trigger+' at '+point;
    let id,r;
    for (const step of ['bind','prepare','commit']) {
      const params={version:1,step,...(id?{contextId:id}:{spec:{...spec(),activation}})};
      r=await w.run('a',11,params,controller.signal).catch(error=>error);
      id??=r.contextId;
      if(triggered)break;
    }
    assert.equal(triggered,true,label+' not reached');
    if(trigger==='cancel')assert.match(r.message,/CANCELLED/,label);
    else assert.equal(r.control,'yielded',label+' '+JSON.stringify(r));
    if(id){
      const again=await w.first.step(id,'commit');
      assert.ok(again.events.some(e=>e.reason===(trigger==='cancel'?'CANCELLED':'CONTROL_PAUSED')),label+' '+JSON.stringify(again));
      if(points.indexOf(point)>=points.indexOf('retireRead'))assert.equal(again.outcome,'confirmed_applied',label);
    }
    const rest=w.actions.slice(snapshot).filter(([,s])=>['prepare','activate','Input.dispatchMouseEvent'].includes(s));
    assert.deepEqual(rest,point==='mousePressed'?[[11,'Input.dispatchMouseEvent','mouseReleased']]:[],label);
    assert.equal(w.actions.filter(([,s])=>s==='prepare').length,points.indexOf(point)>=points.indexOf('prepare')?1:0,label);
    assert.deepEqual(w.inputs(),activation==='pointer' && points.indexOf(point)>=points.indexOf('mousePressed')?['mousePressed','mouseReleased']:[],label);
    assert.equal(w.actions.filter(([,s])=>s==='activate').length,activation==='element' && points.indexOf(point)>=points.indexOf('activate')?1:0,label);
    if(id)await w.first.step(id,'release');
    await w.bridge.releaseAllClients();
  }));
});

function rejection(id) {
  const proof = confirm(id);
  return {state:'found',receipt:{...proof.receipt,status:'rejected',applied:false,revision:'18'}};
}

for (const sameIntent of [true,false]) test('a late dispute for A cannot replace pending B after restart, same intent: '+sameIntent, async()=>{
  const storage={};
  const answers=new Map();
  const options={storage,script:async (step,_,tab,args)=>step==='lookup'?answers.get(args.operationId):undefined,
    command:async (_,p,tab)=>{
      if (tab===11 && p.type==='mouseReleased') answers.set(opA,rejection(opA));
    }};
  const w=fixture(options);
  const opA=w.state(11).operationId, opB=w.state(12).operationId;
  const id=await prepared(w.first);
  const a=await w.first.step(id,'commit');
  assert.equal(a.outcome,'confirmed_not_applied');
  const next=spec();
  if(!sameIntent) next.receiptPath='/draft/b/receipts/';
  const second=await w.second.bind(next);
  assert.equal((await w.second.step(second.contextId,'prepare')).control,'ready');
  const b=await w.second.step(second.contextId,'commit');
  assert.equal(b.outcome,'unknown');
  const pending=structuredClone(storage.rawDraftPending[0]);
  answers.set(opA,confirm(opA));
  const disputed=await w.first.step(id,'verify');
  assert.equal(disputed.outcome,'unknown');assert.equal(disputed.reason,'CONFLICTING_PROOF');
  assert.deepEqual(storage.rawDraftPending.find(r=>r[3]===b.operationId),pending);
  assert.deepEqual(storage.rawDraftPending.filter(r=>r[3]===a.operationId).map(r=>[r[2],r[4]]),[[opA,'disputed']]);
  assert.deepEqual(w.inputs(),['mousePressed','mouseReleased','mousePressed','mouseReleased']);
  await w.bridge.releaseAllClients();
  const fresh=fixture(options);
  const read=(spec,relatedOperationId)=>fresh.run('recovery',14,{version:1,step:'reconcile',spec,relatedOperationId});
  assert.equal((await read(next,webcrypto.randomUUID())).reason,'RECONCILE_MISMATCH');
  if(sameIntent) assert.equal((await fresh.second.reconcile()).reason,'RECONCILE_AMBIGUOUS');
  assert.equal((await read(spec(),a.operationId)).reason,'CONFLICTING_PROOF');
  assert.equal((await read(next,b.operationId)).outcome,'unknown');
  answers.set(opB,confirm(opB));
  const recovered=await (sameIntent?read(next,b.operationId):fresh.second.reconcile(next));
  assert.equal(recovered.outcome,'confirmed_applied');assert.equal(recovered.relatedOperationId,b.operationId);
  assert.deepEqual(storage.rawDraftPending.map(r=>r.slice(2)),[[opA,a.operationId,'disputed']]);
  const later=await fresh.first.bind();
  assert.equal((await fresh.first.step(later.contextId,'prepare')).reason,'OUTCOME_UNRESOLVED');
  assert.equal((await fresh.second.reconcile()).reason,'CONFLICTING_PROOF');
  assert.deepEqual(fresh.inputs(),[]);
  await fresh.bridge.releaseAllClients();
});

test('a dispute discovered during B’s final observation vetoes B and only retires B’s unsent reservation',async()=>{
  const storage={};
  let firstSent=false,contradiction=false,checks=0;
  const w=fixture({storage,command:async(_,p,tab)=>{if(tab===11 && p.type==='mouseReleased') firstSent=true;},
    script:async(step,model,tab)=>{
      if(tab===11 && step==='lookup' && firstSent) return contradiction?confirm(model.operationId):rejection(model.operationId);
      if(tab===12 && step==='inspect' && ++checks===2){
        contradiction=true;
        assert.equal((await w.first.step(id,'verify')).reason,'CONFLICTING_PROOF');
      }
    }});
  const id=await prepared(w.first);
  const first=await w.first.step(id,'commit');
  assert.equal(first.outcome,'confirmed_not_applied');
  const b=await w.second.step(await prepared(w.second),'commit');
  assert.equal(b.reason,'CONFLICTING_PROOF');assert.equal(b.outcome,'not_dispatched');
  assert.deepEqual(storage.rawDraftPending.map(r=>r.slice(2)),[[w.state(11).operationId,first.operationId,'disputed']]);
  assert.deepEqual(w.inputs(),['mousePressed','mouseReleased']);
  await w.bridge.releaseAllClients();
});

function fullRows(n) {
  return Array.from({length:n},(_,i)=>[i.toString(16).padStart(64,'0'),'0'.repeat(64),webcrypto.randomUUID(),webcrypto.randomUUID(),'pending']);
}

test('at capacity, old receipts still have space for a dispute and no new draft field is touched',async()=>{
  const storage={rawDraftPending:fullRows(127)};
  let sent=false,conflict=false;
  const w=fixture({storage,command:async(_,p)=>{if(p.type==='mouseReleased')sent=true;},
    script:async(step,model,tab)=>{
      if(tab===11 && step==='lookup' && sent)return conflict?confirm(model.operationId):rejection(model.operationId);
    }});
  const id=await prepared(w.first);
  const a=await w.first.step(id,'commit');
  assert.equal(a.outcome,'confirmed_not_applied');
  const b=await w.second.bind();
  const denied=await w.second.step(b.contextId,'prepare');
  assert.equal(denied.reason,'DRAFT_RECOVERY_LIMIT');assert.equal(denied.draft,'untouched');
  conflict=true;
  assert.equal((await w.first.step(id,'verify')).reason,'CONFLICTING_PROOF');
  assert.equal(storage.rawDraftPending.length,128);
  assert.deepEqual(storage.rawDraftPending.at(-1).slice(2),[w.state(11).operationId,a.operationId,'disputed']);
  assert.deepEqual(w.inputs(),['mousePressed','mouseReleased']);
  await w.bridge.releaseAllClients();
});

test('a duplicate reservation, reused operation number or excessive session ledger is never silently repaired',async()=>{
  for (const change of [r=>r[1][0]=r[0][0],r=>r[1][3]=r[0][3],r=>{r[1][4]='disputed';r[1][0]=r[0][0];r[1][2]=r[0][2];},r=>r.push(...fullRows(127))]) {
    const rows=fullRows(2);change(rows);
    const storage={rawDraftPending:structuredClone(rows)};
    const w=fixture({storage});
    const b=await w.first.bind();
    const stop=await w.first.step(b.contextId,'prepare');
    assert.equal(stop.reason,'DRAFT_STORAGE_UNCONFIRMED');assert.equal(stop.draft,'untouched');
    assert.deepEqual(storage.rawDraftPending,rows);
    await w.bridge.releaseAllClients();
  }
});
