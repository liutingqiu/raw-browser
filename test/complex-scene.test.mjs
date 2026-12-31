import test from 'node:test';
import assert from 'node:assert/strict';
import {
  alignFourLayerObservation,
  createVirtualListCollector,
} from '../src/complex-scene.ts';

test('C10 surfaces DOM/AX/layout/pixel conflicts and never authorizes writes on high pixel confidence', () => {
  const clean = alignFourLayerObservation({
    dom: { supported: true, nodeKey: 'save', label: '保存草稿', enabled: true, sampleEpoch: 5 },
    ax: { supported: true, role: 'button', name: '保存草稿', disabled: false, sampleEpoch: 5 },
    layout: { supported: true, hitTestMatch: true, occluded: false, crossOriginFrame: false, transformResolved: true, sampleEpoch: 5 },
    pixel: { supported: true, sampleEpoch: 5, viewportMatch: true, hasOverlayArtifact: false, ocrText: '保存草稿', confidence: 0.99 },
  });
  assert.equal(clean.mayDispatch, true);
  assert.deepEqual(clean.conflicts, []);

  const conflict = alignFourLayerObservation({
    dom: { supported: true, nodeKey: 'save', label: '保存草稿', enabled: true, sampleEpoch: 5 },
    ax: { supported: true, role: 'button', name: '正式入库', disabled: false, sampleEpoch: 5 },
    layout: { supported: true, hitTestMatch: false, occluded: true, crossOriginFrame: true, transformResolved: false, sampleEpoch: 6 },
    pixel: { supported: true, sampleEpoch: 4, viewportMatch: false, hasOverlayArtifact: true, ocrText: '确认删除', confidence: 0.999 },
  });
  assert.equal(conflict.mayDispatch, false);
  for (const code of ['DOM_AX_NAME_MISMATCH', 'TARGET_OCCLUDED', 'HIT_TEST_MISMATCH', 'SAMPLE_EPOCH_MISMATCH', 'PIXEL_EPOCH_MISMATCH', 'VIEWPORT_MISMATCH', 'OVERLAY_CONTAMINATION', 'DOM_PIXEL_CONFLICT']) {
    assert.ok(conflict.conflicts.includes(code), 'missing conflict ' + code);
  }
  assert.ok(conflict.restrictions.includes('CROSS_ORIGIN_RESTRICTED'));
  assert.ok(conflict.restrictions.includes('FRAME_TRANSFORM_UNRESOLVED'));
});

test('C12 collects 10,000 overlapping virtual-list keys cleanly and rejects gaps, conflicts, sort change and human scroll', () => {
  const collector = createVirtualListCollector({ maxSteps: 600, maxRows: 12_000 });
  const total = 10_000;
  for (let start = 0; start < total; start += 20) {
    const slice = [];
    for (let i = start; i < Math.min(total, start + 30); i++) {
      slice.push({ key: 'row-' + i, version: 'v1', value: 'Item ' + (i % 50) }); // includes duplicate display names!
    }
    const atEnd = start + 30 >= total;
    collector.pushWindow({
      scrollTop: start * 30, scrollHeight: total * 30, clientHeight: 900,
      rows: slice, sortSignature: 'key-asc', expectedTotal: total, hasNext: !atEnd,
    });
    if (atEnd) break;
  }
  const rep = collector.report();
  assert.equal(rep.coverage, 'complete');
  assert.equal(rep.complete, true);
  assert.equal(rep.uniqueCount, 10_000);
  assert.equal(rep.gapCount, 0);
  assert.equal(rep.conflictCount, 0);

  // Gap + same-key conflict.
  const gapped = createVirtualListCollector();
  gapped.pushWindow({ scrollTop: 0, scrollHeight: 500, clientHeight: 100, sortSignature: 'asc', expectedTotal: 4, rows: [{ key: '1', version: 'v1', value: 'a' }, { key: '2', version: 'v1', value: 'b' }] });
  gapped.pushWindow({ scrollTop: 200, scrollHeight: 500, clientHeight: 100, sortSignature: 'asc', expectedTotal: 4, rows: [{ key: '3', version: 'v2', value: 'c' }, { key: '4', version: 'v2', value: 'd' }] });
  gapped.pushWindow({ scrollTop: 220, scrollHeight: 500, clientHeight: 100, sortSignature: 'asc', expectedTotal: 4, rows: [{ key: '4', version: 'v2', value: 'd' }, { key: '1', version: 'v1', value: 'DIFFERENT' }], hasNext: false });
  const gp = gapped.report();
  assert.equal(gp.coverage, 'partial');
  assert.equal(gp.gapCount, 1);
  assert.equal(gp.conflictCount, 1);
  assert.equal(gp.consistentVersion, false);

  // Human scroll immediately yields without restoring.
  const yielded = createVirtualListCollector();
  const yr = yielded.pushWindow({ scrollTop: 50, scrollHeight: 500, clientHeight: 100, sortSignature: 'asc', rows: [{ key: '1', version: 'v1', value: 'a' }], humanScrolled: true });
  assert.equal(yr.stopReason, 'HUMAN_SCROLL_YIELD');
  assert.equal(yr.restoreAllowed, false);

  // Sort change stops collection.
  const sorted = createVirtualListCollector();
  sorted.pushWindow({ scrollTop: 0, scrollHeight: 500, clientHeight: 100, sortSignature: 'asc', rows: [{ key: '1', version: 'v1', value: 'a' }] });
  const sr = sorted.pushWindow({ scrollTop: 30, scrollHeight: 500, clientHeight: 100, sortSignature: 'desc', rows: [{ key: '2', version: 'v1', value: 'b' }] });
  assert.equal(sr.stopReason, 'SORT_CHANGED');

  // Infinite loading stalls -> NO_PROGRESS.
  const stuck = createVirtualListCollector({ maxStalledSteps: 2 });
  for (let i = 0; i < 4; i++) {
    stuck.pushWindow({ scrollTop: i * 10, scrollHeight: 99999, clientHeight: 100, sortSignature: 'asc', rows: [{ key: '1', version: 'v1', value: 'a' }], hasNext: true });
  }
  assert.equal(stuck.report().stopReason, 'NO_PROGRESS');
  assert.equal(stuck.report().coverage, 'partial');
});
