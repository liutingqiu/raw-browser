import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {draftSite,draftSpec,shop,otherShop} from './draft-site.mjs';

// Deliberately select an external CLI implementation for the fallback test.
// Forward only the legacy adapter's normal invocation to the paired CLI. It
// still exercises a real host and extension rather than faking a page read.
export async function exerciseVersions({profile,pipe,waitFor,tabState,createClient,packageRoot,rawHome,weak,token}) {
  const site=await draftSite();
  const results=[];
  try {
    const response=await fetch('http://127.0.0.1:'+profile.port+'/json/version',{
      headers:{'X-Raw-Bridge-Token':token}, signal:AbortSignal.timeout(2000),
    });
    assert.equal(response.status,200);
    const version=await response.json();
    assert.equal(version['Raw-Ready'],true);
    assert.equal(version['Raw-Profile-Id'],profile.profileId);
    assert.equal(version['Raw-Bridge-Epoch'],profile.bridgeEpoch);
    assert.equal(version['Raw-Capabilities'].includes('managed-draft-v1'),!weak);
    const before=await tabState(profile);
    const log=site.scenario();
    const {targetId}=await pipe('Target.createTarget',{url:log.url,background:false});
    try {
      await waitFor(async()=>(await tabState(profile)).some(row=>row.url===log.url && row.active && row.title.includes('731')),'select a fresh direct fixture');
      const {stdout}=await promisify(execFile)(process.execPath,[fileURLToPath(new URL('draft-direct.mjs',import.meta.url)),
        packageRoot,log.url,weak?'unavailable':'supported'],{
        timeout:20000,env:{...process.env,RAW_HOME:rawHome,RAW_BROWSER_EXTERNAL_BRIDGE:'1',
          RAW_BROWSER_BRIDGE_BROWSER:'chrome',RAW_BRIDGE_CONFIG:join(rawHome,'chrome-bridge.json'),
          RAW_BROWSER_ACCOUNT:profile.profileId,RAW_BROWSER_PORT:String(profile.port)},
      });
      const direct=JSON.parse(stdout);
      assert.equal(log.postings.length,0);
      assert.equal(log.attempts.length,weak?0:1); assert.equal(log.changes.length,weak?0:1);
      assert.deepEqual(log.inputs.toSorted((a,b)=>a.seq-b.seq).map(x=>x.type),weak?[]:['input','click']);
      assert.deepEqual(log.books[shop.tenant],{...shop,value:weak?'12':'18',revision:weak?'18':'19'});
      assert.deepEqual(log.books[otherShop],{...shop,tenant:otherShop,value:'12'});
      results.push(['direct',direct[1],direct[2]??'read-only']);
    } finally { await pipe('Target.closeTarget',{targetId}); }
    for(const mode of weak?['bundled','subprocess','external']:['subprocess','external']) {
      const client=await createClient(profile,mode);
      const scenario=site.scenario();
      let tabId;
      try {
        const own=await client.tool('raw_claim',{label:'isolated-'+mode,url:scenario.url});
        assert.equal(own.isError,false,own.text); tabId=own.data.tabId;
        const run=code=>client.tool('raw_run',{tabId,code});
        await waitFor(async()=>{const r=await run('return await page.title();');return !r.isError && r.text.includes('731');},mode+' reads legacy title',5000);
        const spec={...draftSpec(scenario.url),activation:'element'};
        const b=await run('return await page.managedDraft('+JSON.stringify({version:1,step:'bind',spec})+');');
        assert.equal(b.isError,true,b.text);
        const code=mode==='bundled'?'CAPABILITY_UNSUPPORTED':'PAGE_METHOD_UNSUPPORTED';
        assert.ok(b.text.includes(code),b.text);
        assert.deepEqual(scenario.inputs,[]);assert.deepEqual(scenario.attempts,[]);
        assert.deepEqual(scenario.postings,[]);assert.deepEqual(scenario.changes,[]);
        const after=await run('return await page.title();'); assert.equal(after.isError,false,after.text);
        assert.match(after.text,/731/);
        results.push([mode,code,'read-only']);
      } finally {
        try { if (tabId) { const closed=await client.tool('raw_close',{tabId}); assert.equal(closed.isError,false,closed.text); } }
        finally { await client.close(); }
      }
    }
    await waitFor(async()=> (await tabState(profile)).length===before.length,'compatibility scratch close');
    assert.deepEqual((await tabState(profile)).map(t=>t.id).sort(),before.map(t=>t.id).sort());
    console.log('Managed draft compatibility',JSON.stringify(results));
    return results;
  } finally {await site.close();}
}
