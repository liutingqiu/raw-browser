import assert from 'node:assert/strict';
import { draftSite, shop, otherShop } from './draft-site.mjs';

// Counterfactual: how much could a caller infer from a successful legacy
// postcondition? Run the same unguarded script under all four conditions.
export async function exerciseDraftBaseline(run) {
  const site = await draftSite();
  const samples = [];
  try {
    for (const branch of ['normal', 'manual', 'switch', 'lost', 'reset']) {
      const log = site.scenario({ drop: branch === 'reset' ? 'reset' : branch === 'lost' });
      const interfere = { manual: 'fixture.edit()', switch: 'fixture.switchShop()' }[branch] || 'true';
      const result = await run([
        'await page.goto(' + JSON.stringify(log.url) + ');',
        'await page.waitForSelector("#quantity");',
        'await page.fill("#quantity", "18");',
        'await page.eval(' + JSON.stringify(interfere) + ');',
        'const previous = await page.text("#message");',
        'const start = performance.now();',
        'const observed = await page.perform({type:"click", selector:"#save"}, {expect:{type:"text",selector:"#message",text:"已保存",exact:true},timeoutMs:3000});',
        'const elapsed = performance.now() - start;',
        'await page.eval("fixture.flush()");',
        'return {previous, condition:observed.conditionMatched, elapsed};',
      ].join('\n'), {timeoutMs: 15_000});
      assert.match(result.text, /^returned: /, result.text);
      const { previous, condition, elapsed } = JSON.parse(result.text.slice('returned: '.length));
      assert.equal(previous, '已保存');
      assert.equal(condition, true);
      for (let i=0; i<100 && !log.attempts.length; i++) await new Promise(r => setTimeout(r, 10));
      if (branch === 'reset') {
        assert.ok(log.attempts.length >= 1);
        assert.equal(new Set(log.attempts.map(x => x.operationId)).size, 1);
      } else assert.equal(log.attempts.length, 1, branch + ' request count, clicks=' + log.inputs.filter(x => x.type === 'click').length);
      assert.equal(log.changes.length,1);
      assert.equal(log.postings.length, 0);
      assert.equal(log.inputs.filter(x => x.target === 'save' && x.type === 'click').length,1);
      const request = log.attempts[0];
      assert.equal(request.tenant, branch === 'switch' ? otherShop : shop.tenant);
      assert.equal(request.value, branch === 'manual' ? '27' : branch === 'switch' ? '12' : '18');
      samples.push({branch, condition, requestedStore: request.tenant === shop.tenant, requestedValue: request.value === '18',
        fault: log.drop, requests: log.attempts.length, changes: log.changes.length, elapsedMs: +elapsed.toFixed(2)});
    }
    console.log('Legacy draft postcondition control', JSON.stringify(samples));
  } finally { await site.close(); }
}
