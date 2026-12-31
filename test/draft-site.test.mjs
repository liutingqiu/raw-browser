import test from 'node:test';
import assert from 'node:assert/strict';
import { draftSite, shop, otherShop } from '../test-support/draft-site.mjs';

test('independent ledger counts retries even when the synthetic site deduplicates them', async t => {
  const site = await draftSite(); t.after(() => site.close());
  const log = site.scenario();
  const issue = async () => {
    const html = await (await fetch(log.url)).text();
    return html.match(/id="operation">([0-9a-f-]+)</)[1];
  };
  const request = async (op, data = {}) => (await fetch(log.url + 'save/' + op, { method: 'POST',
    body: JSON.stringify({ ...shop, operationId: op, value: '18', ...data }) })).json();
  const a = await issue(), b = await issue();
  assert.notEqual(a,b);
  const [one,two] = await Promise.all([request(a),request(a)]);
  assert.deepEqual(one, two);
  assert.equal(one.revision, '19');
  assert.equal((await request(b)).status, 'rejected');
  assert.equal(log.attempts.length, 3);
  assert.equal(log.changes.length, 1);
  assert.equal(log.books[otherShop].value, '12');
  assert.equal(log.postings.length, 0);
});

test('lost reply, delayed read-only proof and wrong-store results have separate ground truth', async t => {
  const site = await draftSite(); t.after(() => site.close());
  const log = site.scenario({drop:true});
  await (await fetch(log.url)).text();
  const [operationId] = log.issued;
  const body = JSON.stringify({ ...shop, operationId, value: '18' });
  await assert.rejects(fetch(log.url + 'save/' + operationId, { method:'POST', body }).then(r => r.json()));
  assert.equal(log.attempts.length,1);
  assert.equal(log.changes.length,1);
  assert.equal(log.books[shop.tenant].value, '18');
  const receipt = () => fetch(log.url + 'receipts/' + operationId);
  assert.equal((await receipt()).status,404);
  assert.equal((await fetch(log.url + 'poll')).status,200);
  log.hidden = false; log.override = {tenant: otherShop};
  assert.equal((await (await receipt()).json()).tenant,otherShop);
  assert.equal(log.books[otherShop].revision,'18');
  log.override = {};
  assert.equal((await (await receipt()).json()).operationId,operationId);
  assert.equal(log.attempts.length,1);
  assert.equal(log.lookups.length,3);
});
