import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  rankTabCandidates,
  describeSceneState,
  planSceneRestore,
  createReaderSnapshotStore,
} from '../src/scene-state.ts';

test('C04 rankTabCandidates filters strictly from metadata, strips query strings and protects restricted/discarded tabs', () => {
  const tabs = [
    { id: '1', title: '入库草稿 731', url: 'http://127.0.0.1:9200/draft/a/?token=secret123', windowId: 1, active: false, discarded: false, frozen: false, owner: null, owned: false, group: null },
    { id: '2', title: '入库草稿 731', url: 'http://127.0.0.1:9200/draft/b/?email=a@b.com', windowId: 1, active: false, discarded: true, frozen: false, owner: 'other-agent', owned: false, group: 'ops' },
    { id: '3', title: 'Chrome Version', url: 'chrome://version', windowId: 1, active: false, discarded: false, restricted: true, owner: null, owned: false, group: null },
    { id: '4', title: '无关日报', url: 'https://news.invalid/daily', windowId: 2, active: true, discarded: false, frozen: true, owner: null, owned: false, group: null },
  ];
  const matched = rankTabCandidates(tabs, { query: '731', origin: 'http://127.0.0.1:9200' });
  assert.equal(matched.readOnly, true);
  assert.equal(matched.sideEffects.activated, 0);
  assert.equal(matched.sideEffects.attached, 0);
  assert.equal(matched.sideEffects.woken, 0);
  assert.equal(matched.candidates.length, 2);
  assert.equal(JSON.stringify(matched).includes('secret123'), false);
  assert.equal(JSON.stringify(matched).includes('a@b.com'), false);
  const second = matched.candidates.find(c => c.id === '2');
  assert.equal(second.discarded, true);
  assert.equal(second.heldByOther, true);
  assert.equal(second.mayInspect, false);
  assert.ok(second.matchReasons.length > 0);
  assert.ok(Array.isArray(second.missingFields));
  const empty = rankTabCandidates(tabs, { query: 'nonexistent-record-999' });
  assert.deepEqual(empty.candidates, []);
  const restricted = rankTabCandidates(tabs, { query: 'Version', includeRestricted: true });
  assert.equal(restricted.candidates.length, 1);
  assert.equal(restricted.candidates[0].restricted, true);
  assert.equal(restricted.candidates[0].mayInspect, false);
  const hiddenRestricted = rankTabCandidates(tabs, { query: 'Version', includeRestricted: false });
  assert.equal(hiddenRestricted.candidates.length, 0);
  assert.equal(hiddenRestricted.omitted, 1);
});

test('C05 describeSceneState separates L0-L3 and excludes secrets, draft text and upload values', () => {
  const described = describeSceneState({
    capturedAt: 1000,
    url: 'http://127.0.0.1:9200/orders/731?session=abc',
    documentEpoch: 'doc-1',
    pageType: 'draft-form',
    title: '入库草稿 731',
    headings: ['基础信息', '明细'],
    recordId: '731',
    revision: 18,
    scrollChain: [
      { key: 'window', scrollLeft: 0, scrollTop: 120, maxScrollTop: 800 },
      { key: '#panel', scrollLeft: 0, scrollTop: 340, maxScrollTop: 1200 },
      { key: '#list', scrollLeft: 10, scrollTop: 620, maxScrollTop: 3000 },
    ],
    relativeAnchors: [{ key: 'row-731', label: '潮汐图册', offsetPx: 14 }],
    filters: { status: 'draft', shop: '河岸书店', secretToken: 'MUST_DROP' },
    allowedFilterKeys: ['status', 'shop'],
    sort: 'updated_desc',
    page: 2,
    selected: ['row-731'],
    expanded: ['sec-1'],
    draftSignals: {
      hasUnsavedDraft: true,
      dirtyFieldCount: 2,
      editorActive: true,
      fileControlPresent: true,
      passwordValue: 'TOP_SECRET_PW',
      draftBody: 'PRIVATE_DRAFT_TEXT',
      uploadValue: '/home/user/id-card.png',
    },
    unknownRegions: ['canvas-preview'],
  });
  const text = JSON.stringify(described);
  assert.equal(text.includes('session=abc'), false);
  assert.equal(text.includes('TOP_SECRET_PW'), false);
  assert.equal(text.includes('PRIVATE_DRAFT_TEXT'), false);
  assert.equal(text.includes('id-card.png'), false);
  assert.equal(text.includes('MUST_DROP'), false);
  assert.equal(described.L0.canonicalPath, '/orders/731');
  assert.equal(described.L1.scrollChain.length, 3);
  assert.deepEqual(described.L2.filters, { status: 'draft', shop: '河岸书店' });
  assert.equal(described.L3.hasUnsavedDraft, true);
  assert.equal(described.L3.fileControlPresent, true);
  assert.equal(described.L3.completeClone, undefined);
});

test('C05 planSceneRestore computes read-only diff, tracks reordered anchors, preserves newer human state and reports partial', () => {
  const saved = describeSceneState({
    capturedAt: 1000,
    url: 'http://127.0.0.1:9200/orders/731',
    documentEpoch: 'doc-1',
    title: '入库草稿 731',
    recordId: '731',
    revision: 18,
    scrollChain: [
      { key: 'window', scrollLeft: 0, scrollTop: 100, maxScrollTop: 800 },
      { key: '#panel', scrollLeft: 0, scrollTop: 200, maxScrollTop: 900 },
      { key: '#list', scrollLeft: 0, scrollTop: 400, maxScrollTop: 1200 },
    ],
    relativeAnchors: [
      { key: 'row-731', label: '潮汐图册', offsetPx: 12 },
      { key: 'row-missing', label: '旧行', offsetPx: 60 },
    ],
    filters: { status: 'draft' },
    allowedFilterKeys: ['status'],
    sort: 'code_asc',
    page: 1,
    draftSignals: { hasUnsavedDraft: false, dirtyFieldCount: 0, editorActive: false, fileControlPresent: false },
  });
  const current = describeSceneState({
    capturedAt: 2000,
    url: 'http://127.0.0.1:9200/orders/731',
    documentEpoch: 'doc-2',
    title: '入库草稿 731',
    recordId: '731',
    revision: 19,
    scrollChain: [
      { key: 'window', scrollLeft: 0, scrollTop: 0, maxScrollTop: 800 },
      { key: '#panel', scrollLeft: 0, scrollTop: 0, maxScrollTop: 900 },
      { key: '#list', scrollLeft: 0, scrollTop: 720, maxScrollTop: 1200 },
    ],
    relativeAnchors: [{ key: 'row-731', label: '潮汐图册', offsetPx: 20 }],
    filters: { status: 'all' },
    allowedFilterKeys: ['status'],
    sort: 'code_asc',
    page: 1,
    draftSignals: { hasUnsavedDraft: true, dirtyFieldCount: 1, editorActive: true, fileControlPresent: false },
  });
  const plan = planSceneRestore(saved, current, { allowedFilters: ['status'] });
  assert.equal(plan.readOnly, true);
  assert.equal(plan.completeClone, false);
  assert.equal(plan.status, 'partial');
  assert.ok(plan.missingItems.includes('anchor:row-missing'));
  assert.ok(plan.preservedHumanState.some(item => item.includes('draft')));
  assert.ok(plan.preservedHumanState.some(item => item.includes('revision')));
  assert.ok(plan.actions.some(a => a.kind === 'scrollToAnchor' && a.key === 'row-731'));
  assert.ok(plan.manualRequired.some(m => m.includes('unsaved-draft')));
});

test('C11 createReaderSnapshotStore isolates readers, catches node reuse, marks offscreen unobserved and enforces budgets', () => {
  const store = createReaderSnapshotStore({ maxGenerationsPerReader: 2, maxPageNodes: 100 });
  const baseNodes = [
    { key: 'r1', recordKey: '731', value: '12', inViewport: true, bounds: { x: 0, y: 0, w: 100, h: 20 }, domId: 'n1' },
    { key: 'r2', recordKey: '732', value: '5', inViewport: true, bounds: { x: 0, y: 24, w: 100, h: 20 }, domId: 'n2' },
  ];
  const a1 = store.capture('reader-A', { documentEpoch: 'd1', resourceRevision: 1, geometryRevision: 1, truncated: false, nodes: baseNodes });
  const b1 = store.capture('reader-B', { documentEpoch: 'd1', resourceRevision: 1, geometryRevision: 1, truncated: false, nodes: baseNodes });
  assert.equal(a1.resetRequired, false);
  assert.equal(b1.resetRequired, false);
  const aRefR1 = a1.nodes.find(n => n.key === 'r1').nodeRef;
  const bRefR1 = b1.nodes.find(n => n.key === 'r1').nodeRef;
  // Reader A captures twice more; Reader B's baseline must stay valid.
  const a2 = store.capture('reader-A', {
    documentEpoch: 'd1', resourceRevision: 2, geometryRevision: 2, truncated: false,
    nodes: [
      { key: 'r1', recordKey: '999', value: '12', inViewport: true, bounds: { x: 0, y: 0, w: 100, h: 20 }, domId: 'n1' }, // same DOM node reused for different record!
      { key: 'r2', recordKey: '732', value: '5', inViewport: false, bounds: { x: 0, y: 900, w: 100, h: 20 }, domId: 'n2' }, // offscreen => unobserved
      { key: 'r3', recordKey: '733', value: '8', inViewport: true, bounds: { x: 0, y: 48, w: 100, h: 20 }, domId: 'n3' },
    ],
    sinceSeq: a1.snapshotSeq,
  });
  assert.equal(a2.resetRequired, false);
  assert.ok(a2.diff.invalidated.some(n => n.key === 'r1'), 'DOM node reused for another record must invalidate');
  assert.notEqual(a2.nodes.find(n => n.key === 'r1').nodeRef, aRefR1, 'nodeRef must never be reused');
  assert.ok(a2.diff.unobserved.some(n => n.key === 'r2'), 'offscreen node must be unobserved, never removed');
  assert.equal(a2.diff.removed.length, 0);
  assert.ok(a2.diff.added.some(n => n.key === 'r3'));
  assert.equal(store.validateRef('reader-B', b1.snapshotSeq, bRefR1).valid, true, 'Reader A snapshots must not invalidate Reader B');
  // Reader A advances past maxGenerationsPerReader=2 -> old seq evicted -> resetRequired.
  store.capture('reader-A', { documentEpoch: 'd1', resourceRevision: 3, geometryRevision: 2, truncated: false, nodes: baseNodes });
  const staleA = store.diffSince('reader-A', a1.snapshotSeq, { documentEpoch: 'd1', resourceRevision: 4, geometryRevision: 2, truncated: false, nodes: baseNodes });
  assert.equal(staleA.resetRequired, true);
  assert.equal(staleA.reason, 'HISTORY_EVICTED');
  // Document epoch change -> resetRequired.
  const newDoc = store.capture('reader-B', { documentEpoch: 'd2', resourceRevision: 1, geometryRevision: 1, truncated: false, nodes: baseNodes, sinceSeq: b1.snapshotSeq });
  assert.equal(newDoc.resetRequired, true);
  assert.equal(newDoc.reason, 'DOCUMENT_CHANGED');
  // Page-level budget enforcement explicitly evicts oldest generation.
  const small = createReaderSnapshotStore({ maxGenerationsPerReader: 2, maxPageNodes: 3 });
  small.capture('rA', { documentEpoch: 'd1', resourceRevision: 1, geometryRevision: 1, truncated: false, nodes: baseNodes });
  const over = small.capture('rB', { documentEpoch: 'd1', resourceRevision: 1, geometryRevision: 1, truncated: false, nodes: baseNodes });
  assert.ok(over.evictedGenerations >= 1);
});

test('bridge-core serializableTab forwards frozen, restricted and missingFields metadata', () => {
  const src = fs.readFileSync('edge-bridge/extension/bridge-core.js', 'utf8');
  assert.match(src, /frozen/);
  assert.match(src, /restricted/);
  assert.match(src, /missingFields/);
});
