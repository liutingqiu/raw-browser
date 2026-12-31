/** Exercise the snippets shipped with the selected distribution through the
 * same scoped MCP. Only the synthetic site address and operation ID vary. */
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {draftSpec} from './draft-site.mjs';

export function draftExamples(packageRoot) {
  const api=readFileSync(join(packageRoot,'docs/API.md'),'utf8');
  const section=api.split('## Managed draft v1\n')[1]?.split('\n## ')[0];
  assert.ok(section,'selected package must document managed draft v1');
  const code=[...section.matchAll(/^```js\n([\s\S]*?)\n```$/gm)].map(match=>match[1]);
  assert.equal(code.length,4,'spec, read-only binding, one save and reconciliation');
  const [spec,observe,save,reconcile]=code;
  return url=>{
    const target=draftSpec(url);
    assert.equal(new URL(target.origin).hostname,'127.0.0.1');
    const prefix=spec.replace('https://draft.example',target.origin)
      .replace('/draft/demo/receipts/',target.receiptPath)+'\n';
    return {observe:prefix+observe,save:prefix+save,
      reconcile:operationId=>prefix+'const originalOperationId='+JSON.stringify(operationId)+';\n'+reconcile};
  };
}

export async function exerciseDraftDocs({packageRoot,site,check,open,run,evalPage,checkLedger,ext,tabs}) {
  const examples=draftExamples(packageRoot);
  await check('shipped API examples admit observation, one save and a read-only late receipt',async()=>{
    for (const drop of [false,true]) {
      const log=site.scenario({drop});await open(0,log);
      const code=examples(log.url);
      const observed=await run(0,code.observe);
      assert.deepEqual(observed,{identity:'matched',dispatch:'not_dispatched',cleanup:'confirmed'});
      assert.deepEqual(log.lookups,[]);checkLedger(log,{edits:0});
      const saved=await run(0,code.save);
      assert.equal(saved.outcome,drop?'unknown':'confirmed_applied');
      assert.equal(saved.level,drop?'E1':'E3');assert.equal(saved.dispatch,'accepted');
      assert.equal(saved.cleanup,'confirmed');assert.equal(saved.draft,'prepared');
      await evalPage(0,'fixture.flush()');checkLedger(log,{attempts:1,applied:1});
      if (drop) {
        log.hidden=false;const n=log.lookups.length;
        const receipt=await run(0,code.reconcile(saved.operationId));
        assert.equal(receipt.relatedOperationId,saved.operationId);
        assert.equal(receipt.outcome,'confirmed_applied');assert.equal(receipt.level,'E3');
        assert.equal(log.lookups.length,n+1);checkLedger(log,{attempts:1,applied:1});
      }
      assert.equal(await ext(tabs[0],()=>globalThis.__rawDraftWatches?.size??0),0);
    }
    const log=site.scenario();await open(0,log);
    await evalPage(0,'quantity.value="27"');
    const stopped=await run(0,examples(log.url).save);
    assert.equal(stopped.reason,'FIELD_CHANGED');assert.equal(stopped.dispatch,'not_dispatched');
    assert.equal(stopped.draft,'untouched');assert.deepEqual(log.lookups,[]);
    assert.equal((await evalPage(0,'fixture.flush()')).value,'27');checkLedger(log,{edits:0});
  });
}
