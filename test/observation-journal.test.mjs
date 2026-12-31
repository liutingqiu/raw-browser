import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createObservationStream,
  createCheckpointRecord,
  reconcileCheckpoint,
} from '../src/observation-journal.ts';

test('C08 buffers before baseline, deduplicates, reorders, flags gaps and never drops control events under flood', () => {
  const s = createObservationStream({
    epoch: 'e1', targetId: 't1', documentEpoch: 'd1', rootScope: '#main',
    eventKinds: ['content_changed', 'navigation'], maxEvents: 3, maxBuffer: 4, reorderWindow: 2,
  });
  const baseEv = (seq, kind, extra = {}) => ({ epoch: 'e1', subscriptionId: s.subscriptionId, documentEpoch: 'd1', seq, kind, at: 100 + seq, ...extra });
  assert.equal(s.ingest(baseEv(1, 'content_changed', { resourceKey: 'a' })).buffered, true);
  assert.equal(s.ingest(baseEv(3, 'content_changed', { resourceKey: 'b' })).buffered, true);
  assert.equal(s.ingest(baseEv(2, 'human_takeover')).buffered, true);
  assert.equal(s.commitBaseline(1).watermark, 1);
  // Sequence 4 and 5 duplicate/reorder; flood past maxEvents still preserves control events.
  s.ingest(baseEv(3, 'content_changed', { resourceKey: 'b' })); // duplicate
  s.ingest(baseEv(4, 'content_changed', { resourceKey: 'b' })); // coalesced with 3
  s.ingest(baseEv(5, 'content_changed', { resourceKey: 'c' }));
  s.ingest(baseEv(6, 'content_changed', { resourceKey: 'd' }));
  s.ingest(baseEv(7, 'disconnected'));
  const changes = s.readChanges();
  assert.equal(changes.dedupedCount >= 1, true);
  assert.equal(changes.lostIntermediateState, true);
  assert.equal(changes.continuitySafe, false);
  assert.ok(changes.controlEvents.some(e => e.kind === 'human_takeover'));
  assert.ok(changes.controlEvents.some(e => e.kind === 'disconnected'));

  const recon = s.reconnect('e2', 'd2');
  assert.equal(recon.canBackfillOffline, false);
  assert.equal(recon.requiresResubscribe, true);
});

test('C08 detects missing watermark and sequence gaps cleanly', () => {
  const s = createObservationStream({
    epoch: 'e1', targetId: 't1', documentEpoch: 'd1', rootScope: '#main',
    eventKinds: ['content_changed'], reorderWindow: 1,
  });
  const ev = seq => ({ epoch: 'e1', subscriptionId: s.subscriptionId, documentEpoch: 'd1', seq, kind: 'content_changed', resourceKey: 'r' + seq, at: seq });
  s.commitBaseline(null);
  assert.equal(s.readChanges().incomplete, true);

  const s2 = createObservationStream({
    epoch: 'e1', targetId: 't1', documentEpoch: 'd1', rootScope: '#main',
    eventKinds: ['content_changed'], reorderWindow: 1,
  });
  const ev2 = seq => ({ epoch: 'e1', subscriptionId: s2.subscriptionId, documentEpoch: 'd1', seq, kind: 'content_changed', resourceKey: 'r' + seq, at: seq });
  s2.commitBaseline(0);
  s2.ingest(ev2(3));
  s2.ingest(ev2(4));
  const out = s2.readChanges();
  assert.equal(out.gap, true);
  assert.ok(out.gapReasons.some(r => r.startsWith('SEQ_GAP_')));
  assert.equal(s2.stop().stopped, true);
});

test('C09 defaults to session-only, requires opt-in for cross-day, rejects forbidden secrets and reconciles read-only', () => {
  assert.throws(() => createCheckpointRecord({
    scopeHandle: 's1', semanticAnchors: ['a'], conditionDigests: [], confirmedSteps: [], pendingOperations: [], evidencePointers: [],
    cookies: 'sid=secret',
  }), /CHECKPOINT_FORBIDDEN_FIELD:cookies/);
  assert.throws(() => createCheckpointRecord({
    scopeHandle: 's1', semanticAnchors: ['a'], conditionDigests: [], confirmedSteps: [], pendingOperations: [], evidencePointers: [],
    rawDom: '<div>secret</div>',
  }), /CHECKPOINT_FORBIDDEN_FIELD:rawDom/);

  const sessionCp = createCheckpointRecord({
    scopeHandle: 'shop-1', semanticAnchors: ['731'], conditionDigests: ['d1'],
    confirmedSteps: ['step-bind'], pendingOperations: ['op-1'], evidencePointers: ['ev-1'],
    crossDay: true, userOptIn: false, now: 1000,
  });
  assert.equal(sessionCp.scope, 'session');
  assert.equal(sessionCp.grantsAuthority, false);

  const degraded = createCheckpointRecord({
    scopeHandle: 'shop-1', semanticAnchors: ['731'], conditionDigests: ['d1'],
    confirmedSteps: ['step-bind'], pendingOperations: ['op-1'], evidencePointers: ['ev-1'],
    crossDay: true, userOptIn: true, hasPrivateStorage: false, now: 1000,
  });
  assert.equal(degraded.scope, 'session');
  assert.equal(degraded.degradedToSession, true);

  const cross = createCheckpointRecord({
    scopeHandle: 'shop-1', semanticAnchors: ['731'], conditionDigests: ['d1'],
    confirmedSteps: ['step-bind'], pendingOperations: ['op-1'], evidencePointers: ['ev-1'],
    crossDay: true, userOptIn: true, hasPrivateStorage: true, now: 1000,
  });
  assert.equal(cross.scope, 'cross_day');
  assert.equal(cross.expiresAt, 1000 + 24 * 60 * 60 * 1000);

  assert.equal(reconcileCheckpoint(cross, { scopeHandle: 'shop-1', presentAnchors: ['731'], matchingDigests: true, tabOpen: true, now: 2000 }).status, 'verified');
  assert.equal(reconcileCheckpoint(cross, { scopeHandle: 'shop-2', presentAnchors: ['731'], matchingDigests: true, tabOpen: true, now: 2000 }).status, 'changed');
  assert.equal(reconcileCheckpoint(cross, { scopeHandle: 'shop-1', presentAnchors: [], matchingDigests: true, tabOpen: true, now: 2000 }).status, 'unknown');
  assert.equal(reconcileCheckpoint(cross, { scopeHandle: 'shop-1', presentAnchors: ['731'], matchingDigests: true, tabOpen: false, now: 2000 }).status, 'missing');
  assert.equal(reconcileCheckpoint(cross, { scopeHandle: 'shop-1', presentAnchors: ['731'], matchingDigests: true, tabOpen: true, now: cross.expiresAt }).status, 'expired');
});
