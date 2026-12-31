import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import {randomUUID} from 'node:crypto';
import {draftSpec,shop,otherShop} from '../test-support/draft-site.mjs';
const source = fs.readFileSync(new URL('../edge-bridge/extension/draft-proof.js',import.meta.url),'utf8');
const spec = draftSpec('http://127.0.0.1:9200/draft/a/');
const operationId = randomUUID();
const data = {...shop,operationId,previousRevision:'18',revision:'19',value:'18',status:'applied',applied:true};
const pageSource = fs.readFileSync(new URL('../edge-bridge/extension/draft-page.js',import.meta.url),'utf8');
function world(handler,origin = spec.origin) {
  // Minimal fixed top document for transport tests. Real layout, mutation
  // and visibility assertions run separately in smoke-page-contracts.
  const window={};window.top=window;
  const rect={x:1,y:1,top:1,left:1,right:11,bottom:11,width:10,height:10};
  class HTMLAnchorElement {}
  const nodes={};let hit;
  for (const [key,value] of Object.entries({...shop,request:operationId,receipt:'receipt',field:'',button:'save'})) {
    const node=key==='receipt'?new HTMLAnchorElement():{};
    nodes[key]=Object.assign(node,{innerText:value,textContent:value,children:[],getBoundingClientRect:()=>rect,
      getAttribute:()=>null,href:spec.origin+spec.receiptPath+operationId});
  }
  const doc={visibilityState:'visible',querySelectorAll:selector=>[Object.values(nodes).find(x=>x.selector===selector)].filter(Boolean),
    createRange:()=>({selectNodeContents:n=>{hit=n;},getClientRects:()=>[rect]}),elementFromPoint:()=>hit};
  for (const key of Object.keys(nodes)) nodes[key].selector=spec.anchors[key]??spec[key];
  const scope = vm.createContext({window,location:{origin,href:origin+'/'},document:doc,HTMLAnchorElement,
    innerWidth:500,innerHeight:500,getComputedStyle:()=>({visibility:'visible',opacity:1,fontSize:'16px'}),
    performance,fetch:handler,AbortController,setTimeout,clearTimeout,TextDecoder});
  vm.runInContext(source,scope);vm.runInContext(pageSource,scope);
  scope.nodes=nodes;
  scope.lookup=args=>scope.RawDraftPage({step:'lookup',...args});
  return scope;
}
const { classify } = world().RawDraftProof;
const proof = patch => classify(spec, operationId, {state:'found', receipt:{...data,...patch}});

test('E3 requires exact receipt, request, prior version, value, store, subject, role, resource and consistent outcome', () => {
  assert.equal(proof({}).outcome,'confirmed_applied');
  assert.equal(proof({}).level,'E3');
  assert.equal(proof({revision:'18',applied:false,status:'rejected'}).outcome,'confirmed_not_applied');
  for (const patch of [{tenant:otherShop},{item:'同名'},{record:'0731'},{operationId:randomUUID()},
    {revision:'20'},{revision:19},{previousRevision:'17'},{value:'17'},{role:'supervisor'},
    {subject:'other'},{kind:'other'},{applied:false},{status:'ok'},{status:'rejected',applied:false}]) {
    assert.equal(proof(patch).outcome,'unknown', JSON.stringify(patch));
    assert.notEqual(proof(patch).level,'E3');
  }
  for (const state of ['missing','unavailable','absent','cached','ambiguous']) {
    assert.equal(classify(spec,operationId,{state,receipt:data}).outcome,'unknown');
  }
  assert.equal(classify(spec,operationId,{state:'absent',observed:'changed'}).level,'E2');
  assert.equal(classify(spec,operationId,{state:'absent',observed:'present'}).level,'E1');
});

test('lookup is a bounded, same-origin, no-redirect read that never takes a URL from page content', async () => {
  let calls=0;
  const scope = world(async (url,options) => {
    calls++;
    assert.equal(url,spec.origin+spec.receiptPath+operationId);
    assert.equal(options.method,'GET'); assert.equal(options.redirect,'error');
    assert.equal(options.cache,'no-store'); assert.equal(options.credentials,'same-origin');
    return Response.json(data);
  });
  const input = { spec,operationId,ttlMs:500 };
  const result=await scope.lookup(input);
  assert.equal(result.state,'found'); assert.equal(result.receipt.operationId,operationId);
  const foreign = world(()=>{ calls++; }, 'https://other.invalid');
  assert.equal((await foreign.lookup(input)).state,'scope_changed');
  assert.equal(calls,1);
  for (const [response,expected] of [[Response.json({status:'missing'},{status:404}),'absent'],
    [new Response('<html>not found</html>',{status:404}),'unavailable'], [Response.json({message:'已保存'}),'unavailable'],
    [Response.json({...data, secret:'do not project'}),'found'],[new Response('x'.repeat(20000),{headers:{'Content-Type':'application/json'}}),'unavailable'],
    [Response.json(data,{headers:{Age:'20'}}),'unavailable'], [Response.json(data,{status:202}),'unavailable']]) {
    const observed = await world(async()=>response).lookup(input);
    assert.equal(observed.state,expected);
    assert.equal(JSON.stringify(observed).includes('do not project'),false);
  }
});

test('preflight stops at a local takeover before GET, while post-dispatch confirmation remains read only',async()=>{
  let calls=0;
  const scope=world(async()=>{calls++;return Response.json(data);});
  const input={spec,operationId,ttlMs:500,watchId:'test',preflight:true};
  const watch={intervened:true,until:Infinity,nodes:scope.nodes,scroll:[],operationId,url:scope.location.href,visibility:'visible'};
  scope.__rawDraftWatches=new Map([['test',watch]]);
  assert.equal((await scope.lookup(input)).intervened,true);
  assert.equal(calls,0);
  const after=await scope.lookup({...input,preflight:false});
  assert.equal(after.state,'found'); assert.equal(after.intervened,true);
  assert.equal(calls,1);
  watch.intervened=false;watch.drifted=true;
  assert.equal((await scope.lookup(input)).state,'scope_changed');
  watch.drifted=false;watch.until=0;
  assert.equal((await scope.lookup(input)).state,'unavailable');
  scope.__rawDraftWatches.clear();
  assert.equal((await scope.lookup(input)).state,'unavailable');
  assert.equal(calls,1);
});
