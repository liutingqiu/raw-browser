import './_setup.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createBridgeClient} from '../scripts/raw-bridge.mjs';
import {createPageHandleForTransport} from '../src/browser.ts';
import {identityBridge} from '../test-support/identity-bridge.mjs';
import {draftSpec} from '../test-support/draft-site.mjs';

const spec = draftSpec('https://profile-a.test/draft/one/');
const bind = {version:1,step:'bind',spec};
const version = {'Raw-Extension-Protocol':'1','Raw-Capabilities':['client-lifecycle-v1','managed-draft-v1']};
async function fixture(t,options={}) {
  const bridge = await identityBridge('profile-a');
  const client = createBridgeClient({browser:'chrome',...options});
  t.after(async()=> { await client.close(); await bridge.close(); });
  const target = {port:bridge.port,token:bridge.state.token,browser:'chrome',profileId:'profile-a',bridgeEpoch:bridge.state.epoch};
  const run = (req=bind,opts={}) => client.run(['page-api','1','managedDraft',[req]],{target,...opts});
  return {state:bridge.state, run, target, client};
}

export function boundDraft() {
  const operationId = randomUUID(), epoch = randomUUID();
  return {version:1,operationId,epoch,contextId:randomUUID(),cleanup:'active',control:'observing',identity:'matched',draft:'untouched',
    dispatch:'not_dispatched',outcome:'not_dispatched',verification:{level:'E1',required:'E3',preExisting:false},
    events:['proposed','bound'].map((phase,index)=>({phase,seq:index+1,operationId,epoch,elapsedMs:index,...(index?{}:{ttlMs:30000,expiresAt:Date.now()+30000})}))};
}

test('missing capability, handshake, profile or epoch cannot open a draft socket',async t=>{
  const {state,run,target} = await fixture(t);
  for (const patch of [{ 'Raw-Capabilities':[] },{'Raw-Capabilities':['managed-draft-v1']},
    {'Raw-Extension-Protocol':'2'}, {'Raw-Ready':undefined}, {'Raw-Ready':false}, {'Raw-Extension-Version':''},
    {'Raw-Bridge-Epoch':''},{'Raw-Profile-Id':''}]) {
    state.version = {...version,...patch};
    const r = await run();
    assert.equal(r.ok,false);
    assert.match(r.value.code,/CAPABILITY_UNSUPPORTED|PROFILE_NOT_READY|BRIDGE_RESTARTED/);
  }
  assert.equal(state.channels,undefined);
  state.version = version;
  assert.equal((await run({...bind,version:2})).value.code,'DRAFT_UNSUPPORTED_VERSION');
  assert.equal(state.calls.some(x=>x.method==='Raw.managedDraft'),false);
  const blocked = await run(bind,{target:{...target,profileId:'profile-b'}});
  assert.equal(blocked.value.code,'PROFILE_MISMATCH');
});

test('the pinned page channel carries all calls without an extra browser channel or a fallback click',async t=>{
  const {state,run} = await fixture(t);
  state.version = version;
  const receipt = boundDraft();
  for (const current of [receipt,boundDraft()]) {
    state.draft = () => current;
    assert.deepEqual((await run()).value,current);
  }
  assert.deepEqual(state.channels,['/devtools/page/1']);
  assert.deepEqual(state.calls.filter(c=>c.method==='Raw.managedDraft').map(c=>c.params),[bind,bind]);
  state.version = {};
  assert.equal((await run()).value.code,'CAPABILITY_UNSUPPORTED');
  state.version = version; state.draft = () => ({...receipt,version:2});
  assert.equal((await run()).value.code,'DRAFT_INVALID_RESULT');
  assert.equal(state.calls.some(c=>c.method==='Raw.click' || c.method?.startsWith('Input.')),false);
});

test('non-pooled transports and plain CDP have no draft capability, legacy perform refuses strong options before input',async t=>{
  const {state,run} = await fixture(t,{pooling:false});
  state.version = version;
  assert.equal((await run()).value.code,'CAPABILITY_UNSUPPORTED');
  assert.equal(state.channels,undefined);
  let sends=0;
  const page=createPageHandleForTransport({targetId:'1',externalBridge:false,pageTransport:{on:()=>()=>{},send:async()=>{sends++;}}});
  await assert.rejects(page.managedDraft(bind),{code:'CAPABILITY_UNSUPPORTED'});
  const result = await page.perform({type:'click',selector:'#save'}, {expect:{type:'text',text:'saved'},verification:'correlated'});
  assert.equal(result.actionAccepted,false); assert.equal(result.error.code,'DRAFT_STRONG_MODE_REQUIRED');
  assert.equal(sends,0);
});

test('cancellation during commit is forwarded on the same channel and never retried',async t=>{
  const {state,run} = await fixture(t);
  state.version = version;
  const b=boundDraft();state.draft=()=>b;
  assert.equal((await run()).ok,true);
  const abort = new AbortController();
  state.responseDelay = message => {
    if (message.method!=='Raw.managedDraft') return 0;
    abort.abort(); return 150;
  };
  const r = await run({version:1,step:'commit',contextId:b.contextId},{signal:abort.signal});
  assert.equal(r.ok,false); assert.match(r.value.error,/cancelled/i);
  for(let i=0;i<100&&!state.calls.some(c=>c.method==='Raw.cancelRequest');i++) await new Promise(resolve=>setTimeout(resolve,5));
  assert.deepEqual(state.calls.filter(c=>c.method?.startsWith('Raw.')).map(c=>c.method),['Raw.managedDraft','Raw.managedDraft','Raw.cancelRequest']);
  assert.deepEqual(state.channels,['/devtools/page/1']);
});

test('a before-send error on the second command cannot replay a dispatched first input on a pooled channel',async t=>{
  const {state,client,target}=await fixture(t);
  assert.equal((await client.run(['url','1'],{target})).ok,true);
  const original=WebSocket.prototype.send;
  let fail=true;
  t.mock.method(WebSocket.prototype,'send',function(data){
    const command=JSON.parse(data);
    if (fail && command.method==='Input.dispatchKeyEvent' && command.params.type==='keyUp') {
      fail=false; throw Error('synthetic send failure for second command');
    }
    return original.call(this,data);
  });
  const r=await client.run(['press','1','Enter'],{target});
  assert.equal(r.ok,false); assert.equal(r.value.code,'WS_CLOSED');
  assert.equal(state.calls.filter(c=>c.method==='Input.dispatchKeyEvent').length,1);
  assert.deepEqual(state.channels,['/devtools/page/1']);
});

test('a missing cleanup fact or a false release cannot turn a live watch into a released handle',async t=>{
  const {state,run} = await fixture(t);
  state.version=version;
  const b=boundDraft();
  for (const fake of [{...b,cleanup:undefined},{...b,cleanup:'confirmed',control:'released'},
    {...b,control:'released',contextId:undefined,events:[...b.events,{...b.events[1],phase:'released',seq:3}]},
    {...b,control:'ready'},{...b,control:'released',cleanup:'unconfirmed'}]) {
    state.draft=()=>fake;
    assert.equal((await run()).value.code,'DRAFT_INVALID_RESULT');
  }
});


test('the runtime rejects confirmation for a different operation, a non-writing bind, or a foreign event stream',async t=>{
  const {state,run}=await fixture(t);
  state.version=version;
  const b=boundDraft(), old=randomUUID(), requested=randomUUID();
  const events=['proposed','reconciling','observed','confirmed','released'].map((phase,i)=>({
    phase,seq:i+1,elapsedMs:i,operationId:b.operationId,epoch:b.epoch,...(i?{}:{ttlMs:30000,expiresAt:Date.now()+30000}),
    ...(phase==='confirmed'?{outcome:'confirmed_applied',level:'E3'}:{}),
    ...(phase==='observed'?{level:'E3'}:{}),
  }));
  const report={...b,contextId:undefined,relatedOperationId:old,events,dispatch:'possibly_dispatched',cleanup:'not_required',
    control:'released',outcome:'confirmed_applied',verification:{...b.verification,level:'E3'}};
  const query={version:1,step:'reconcile',spec,relatedOperationId:requested};
  state.draft=()=>report;
  assert.equal((await run(query)).value.code,'DRAFT_INVALID_RESULT');
  assert.equal((await run()).value.code,'DRAFT_INVALID_RESULT');
  for(const change of [{relatedOperationId:undefined},{events:[...events,{...events[2],epoch:randomUUID()}]},
    {events:events.map(e=>({...e,unexpected:'not event metadata'}))}, {identity:'mismatch'}]) {
    state.draft=()=>({...report,relatedOperationId:requested,...change});
    assert.equal((await run(query)).value.code,'DRAFT_INVALID_RESULT');
  }
  state.draft=()=>({...report,relatedOperationId:requested});
  assert.equal((await run(query)).value.outcome,'confirmed_applied');
});

for (const route of ['pooled','direct']) test(route+' draft steps must extend the original binding and cannot take credit for another coherent receipt',async t=>{
  const {state,run}=await fixture(t);state.version=version;
  const page=createPageHandleForTransport({targetId:'1',bridgeVersion:{...version,'Raw-Ready':true,'Raw-Profile-Id':'profile-a',
    'Raw-Bridge-Epoch':state.epoch,'Raw-Extension-Version':'test'},pageTransport:{on:()=>()=>{},send:async()=>structuredClone(state.draft())}});
  const call=async request=>{
    if(route==='pooled')return run(request);
    try{return {ok:true,value:await page.managedDraft(request)};}catch(error){return {ok:false,value:{code:error.code}};}
  };
  const b=boundDraft();state.draft=()=>b;
  assert.equal((await call(bind)).ok,true);
  const ready={...b,control:'ready',draft:'prepared',events:[...b.events,{...b.events[1],phase:'prepared',seq:3,elapsedMs:2}]};
  const request=step=>({version:1,step,contextId:b.contextId});
  state.draft=()=>ready;
  assert.equal((await call(request('prepare'))).ok,true);
  const receipt={...ready,control:'observing',dispatch:'accepted',outcome:'confirmed_applied',cleanup:'confirmed',
    verification:{...b.verification,level:'E3'},events:[...ready.events,...['attempted','accepted','observed','confirmed'].map((phase,i)=>({
      operationId:b.operationId,epoch:b.epoch,phase,seq:i+4,elapsedMs:i+3,...(i>=2?{level:'E3'}:{}),...(i===3?{outcome:'confirmed_applied'}:{}),
    }))]};
  for(const field of ['epoch','operationId']){
    const other=randomUUID();state.draft=()=>({...receipt,[field]:other,events:receipt.events.map(e=>({...e,[field]:other}))});
    assert.equal((await call(request('commit'))).value.code,'DRAFT_INVALID_RESULT',field);
  }
  for(const fake of [{...receipt,events:receipt.events.map(e=>e.seq===3?{...e,elapsedMs:3}:e)},
    {...receipt,verification:{...receipt.verification,preExisting:true}}, {...receipt,contextId:undefined},
    {...receipt,alreadySatisfied:true}, {...receipt,reason:'should never include an arbitrary detail'},
    {...receipt,extra:'undocumented payload'}, {...receipt,verification:{...receipt.verification,extra:'undocumented payload'}}]) {
    state.draft=()=>fake;assert.equal((await call(request('commit'))).value.code,'DRAFT_INVALID_RESULT');
  }
  state.draft=()=>receipt;assert.equal((await call(request('commit'))).value.outcome,'confirmed_applied');
  // Even ambiguous evidence must preserve the accepted input. A rejected
  // suffix must not enter the history or prevent a subsequent real release.
  for (const phase of ['gap','prevented','attempted']) {
    const invalid=['not_dispatched','possibly_dispatched'];
    // A fabricated transition is invalid even with a conservative summary.
    if (phase!=='gap') invalid.push('accepted');
    for (const dispatch of invalid) {
      state.draft=()=>({...receipt,control:'blocked',dispatch,outcome:'unknown',verification:{...b.verification,level:'E0'},
        events:[...receipt.events,{...b.events[1],seq:8,elapsedMs:7,phase}]});
      assert.equal((await call(request('verify'))).value.code,'DRAFT_INVALID_RESULT',phase+' '+dispatch);
    }
  }
  state.draft=()=>ready;assert.equal((await call(request('verify'))).value.code,'DRAFT_INVALID_RESULT');
  const released={...receipt,contextId:undefined,control:'released',events:[...receipt.events,{...b.events[1],seq:8,elapsedMs:7,phase:'released'}]};
  state.draft=()=>released;assert.equal((await call(request('release'))).value.control,'released');
  state.draft=()=>receipt;assert.equal((await call(request('commit'))).value.code,'DRAFT_CONTEXT_INVALID');
});
