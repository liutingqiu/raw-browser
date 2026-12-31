import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { draftSpec } from '../test-support/draft-site.mjs';

const scope = vm.createContext({ URL });
vm.runInContext(fs.readFileSync(new URL('../edge-bridge/extension/draft-contract.js', import.meta.url), 'utf8'), scope);
const { validate, resourceKey } = scope.RawDraftContract;
const spec = () => draftSpec('http://127.0.0.1:8080/draft/a/');
const bind = value => ({ version: 1, step: 'bind', spec: value });

test('the draft protocol admits one explicit operation with a bounded lifetime', () => {
  const op = '3a2ba90c-6403-4f33-980d-8964262c293f';
  const retry = {version:1,step:'reconcile',spec:spec(),relatedOperationId:op};
  assert.equal(validate(retry).relatedOperationId,op);
  for (const wrong of [{...retry,step:'bind'}, {...retry,relatedOperationId:null}, {...retry,relatedOperationId:'site-key'}]) {
    assert.throws(()=>validate(wrong),/DRAFT_INVALID_REQUEST/);
  }
  const validated = validate(bind(spec()));
  assert.equal(validated.ttlMs, 30000);
  assert.equal(validated.spec.receiptPath, '/draft/a/receipts/');
  for (const step of ['prepare','commit','verify','release']) {
    assert.equal(validate({version:1, step, contextId:'3a2ba90c-6403-4f33-980d-8964262c293f'}).step, step);
  }
  for (const input of [null, {}, { ...bind(spec()), version: 2 }, { ...bind(spec()), script: 'irrelevant' },
    { version:1, step:'commit', contextId:'unknown' }, {version:1,step:'execute',contextId:'unknown'},
    { version:1,step:'commit',contextId:'3a2ba90c-6403-4f33-980d-8964262c293f', value:'override' }]) {
    assert.throws(() => validate(input), /DRAFT_/);
  }
});

test('invalid or ambiguous requests are refused before any browser operation', () => {
  for (const patch of [s => delete s.expected.role, s => s.expected.tenant = ' ', s => s.expected.item = 7,
    s => s.origin = 'https://example.org/path', s => s.origin = 'file://', s => s.origin = 'http://example.org',
    s => s.anchors.item = 'div', s => s.anchors.subject = s.anchors.tenant, s => s.field = s.button,
    s => s.receiptPath = '//example.org/', s => s.receiptPath = '/../escape/', s => s.receiptPath = '/x?store=',
    s => s.expected.revision = '01', s => s.expected.revision = '9'.repeat(19), s => s.encode = true,
    s => delete s.buttonText, s => s.buttonText = ' ', s => s.buttonText = 9,
    s => delete s.fieldText, s => s.fieldText = '', s => s.fieldText = ' label',
    s => s.before = null, s => s.value = 'a'.repeat(5000), s => s.ttlMs = 0, s => s.ttlMs = 60001,
    s => s.ttlMs = NaN, s => s.skipIfSatisfied = 'true', s => s.anchors.record = '#x,button']) {
    const s = spec(); patch(s); assert.throws(() => validate(bind(s)), /DRAFT_/, String(patch));
  }
});

test('resource keys include origin, store, kind and record but not tab, subject, item text, role or revision', () => {
  const a = spec(), b = spec(); b.expected.revision = '19'; b.expected.role = 'admin';
  b.expected.subject = 'different'; b.expected.item = 'renamed';
  assert.equal(resourceKey(a),resourceKey(b));
  for (const key of ['tenant','kind','record']) {
    const other = spec(); other.expected[key] += '-2'; assert.notEqual(resourceKey(a),resourceKey(other));
  }
  const other = spec(); other.origin = 'https://example.org'; assert.notEqual(resourceKey(a),resourceKey(other));
});
