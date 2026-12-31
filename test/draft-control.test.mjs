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
  const ctx = vm.createContext({URL, crypto:webcrypto, performance:{ now:() => now }, setTimeout, clearTimeout});
  for (const file of ['draft-contract','draft-page','draft-proof','draft-control','bridge-core']) {
    vm.runInContext(fs.readFileSync(new URL('../edge-bridge/extension/' + file + '.js',import.meta.url),'utf8'),ctx);
  }
  const site = new Map();
  const state = tab => {
    if (!site.has(tab)) site.set(tab,{ documentId:'doc-'+tab, operationId:webcrypto.randomUUID(), point:{x:55,y:22,width:31,height:19} });
    return site.get(tab);
  };
  const chrome = {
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
      const result = over ?? (step === 'lookup' ? { state:'absent' } : {ok:true, identity:'matched',operationId:model.operationId,point:model.point,preExisting:false});
      return [{frameId:0, documentId:model.documentId, result}];
    } },
  };
  const bridge = ctx.RawEdgeBridgeCore.createBridgeExecutor(chrome);
  bridge.setDraftAvailability(true);
  const run = async (clientId,tabId,params,signal) => plain(await bridge.execute({op:'cdp',payload:{clientId,tabId,method:'Raw.managedDraft',params}}, {signal}));
  const pause = tabId => bridge.execute({op:'browserCdp',payload:{clientId:'manual',method:'Raw.pause',params:{tabId}}});
  const handle = (clientId,tabId) => ({
    bind: (s=spec()) => run(clientId,tabId,{version:1,step:'bind',spec:s}),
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
  assert.deepEqual(w.actions.filter(x=>x[1]==='Emulation.setFocusEmulationEnabled').map(x=>x[2]),[true,false]);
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
  assert.equal(w.actions.filter(x=>x[1]==='Emulation.setFocusEmulationEnabled').at(-1)[2],false);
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
  const id2 = await prepared(w.second);
  await w.second.step(id2,'release');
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
