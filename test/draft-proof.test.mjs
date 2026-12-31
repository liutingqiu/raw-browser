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
function world(handler,origin = spec.origin) {
  const scope = vm.createContext({location:{origin},document:{querySelectorAll:()=>[]}, fetch:handler, AbortController, setTimeout,clearTimeout,TextDecoder});
  vm.runInContext(source,scope);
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
  const result=await scope.RawDraftLookup(input);
  assert.equal(result.state,'found'); assert.equal(result.receipt.operationId,operationId);
  const foreign = world(()=>{ calls++; }, 'https://other.invalid');
  assert.equal((await foreign.RawDraftLookup(input)).state,'unavailable');
  assert.equal(calls,1);
  for (const [response,expected] of [[Response.json({status:'missing'},{status:404}),'absent'],
    [new Response('<html>not found</html>',{status:404}),'unavailable'], [Response.json({message:'已保存'}),'unavailable'],
    [Response.json({...data, secret:'do not project'}),'found'],[new Response('x'.repeat(20000),{headers:{'Content-Type':'application/json'}}),'unavailable'],
    [Response.json(data,{headers:{Age:'20'}}),'unavailable'], [Response.json(data,{status:202}),'unavailable']]) {
    const observed = await world(async()=>response).RawDraftLookup(input);
    assert.equal(observed.state,expected);
    assert.equal(JSON.stringify(observed).includes('do not project'),false);
  }
});
