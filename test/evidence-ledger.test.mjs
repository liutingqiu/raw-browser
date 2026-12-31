import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseChineseDate,
  parseLocalizedNumber,
  normalizeEvidenceTable,
  alignFieldConflict,
  recheckEvidenceSource,
  createArtifactLedger,
} from '../src/evidence-ledger.ts';

test('C06 parses Chinese dates, guards Spanish decimals without currency/locale, expands merged cells and preserves footnotes', () => {
  assert.equal(parseChineseDate('2026年12月31日').iso, '2026-12-31');
  assert.equal(parseChineseDate('2026年2月30日').reason, 'INVALID_CALENDAR_DATE');
  assert.equal(parseLocalizedNumber('1.234,50', { locale: 'es-ES', currency: 'EUR', columnMeaning: 'unit_price' }).value, 1234.5);
  assert.equal(parseLocalizedNumber('1.234,50', { locale: 'es-ES', columnMeaning: 'unit_price' }).status, 'ambiguous');
  assert.equal(parseLocalizedNumber('1.234,50', { currency: 'EUR', columnMeaning: 'unit_price' }).status, 'ambiguous');

  const table = normalizeEvidenceTable({
    origin: 'http://127.0.0.1:9200',
    frameId: 'frame-0',
    page: 2,
    observedAt: 1000,
    expiresAt: 5000,
    revision: '18',
    locale: 'es-ES',
    currency: 'EUR',
    columnMeanings: { '价格': 'unit_price' },
    footnotes: { f1: '不含税' },
    unreadRanges: ['page:1', 'page:3'],
    truncated: true,
    dedupeMode: 'by-row-key',
    cells: [
      { row: 0, col: 0, raw: '项目', isHeader: true },
      { row: 0, col: 1, raw: '价格', isHeader: true },
      { row: 0, col: 2, raw: '日期', isHeader: true },
      { row: 1, col: 0, rowspan: 2, raw: '潮汐图册', isHeader: true },
      { row: 1, col: 1, raw: '1.234,50', footnoteKeys: ['f1'], semanticPath: 'table/r1/c1' },
      { row: 1, col: 2, raw: '2026年12月31日', semanticPath: 'table/r1/c2' },
      { row: 2, col: 1, raw: 'bad-headerless', semanticPath: 'table/r2/c1' },
    ],
  });
  const price = table.fields.find(f => f.row === 1 && f.col === 1);
  assert.equal(price.rowHeader, '潮汐图册');
  assert.equal(price.colHeader, '价格');
  assert.equal(price.value, 1234.5);
  assert.deepEqual(price.footnotes, ['不含税']);
  assert.equal(price.limits.truncated, true);
  const dateField = table.fields.find(f => f.row === 1 && f.col === 2);
  assert.equal(dateField.value, '2026-12-31');
  const row2 = table.fields.find(f => f.row === 2 && f.col === 1);
  assert.equal(row2.rowHeader, '潮汐图册', 'rowspan header must propagate to row 2');

  const conflict = alignFieldConflict('1.234,50', '1.284,50');
  assert.equal(conflict.conflict, true);
  assert.equal(conflict.status, 'conflict');
  assert.equal(conflict.value, null);
  assert.deepEqual(conflict.observations, { dom: '1.234,50', visual: '1.284,50' });

  assert.equal(recheckEvidenceSource(price, { origin: price.origin, revision: '18', raw: '1.234,50', found: true, permitted: true, now: 2000 }).status, 'verified');
  assert.equal(recheckEvidenceSource(price, { origin: price.origin, revision: '19', raw: '1.234,50', found: true, permitted: true, now: 2000 }).status, 'changed');
  assert.equal(recheckEvidenceSource(price, { origin: price.origin, revision: '18', raw: '1.234,50', found: true, permitted: true, now: 6000 }).status, 'expired');
  assert.equal(recheckEvidenceSource(price, { origin: price.origin, revision: '18', raw: '1.234,50', found: true, permitted: false, now: 2000 }).status, 'unauthorized');
});

test('C07 artifact lineage isolates download, rename, replacement, zero-byte, selection, site rejection and clears without deleting files', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'raw-r4-art-'));
  try {
    const ledger = createArtifactLedger({ rootDir: root });
    const fileA = path.join(root, 'receipt.txt');
    const fileRenamed = path.join(root, 'receipt-renamed.txt');
    const fileZero = path.join(root, 'empty.txt');
    fs.writeFileSync(fileA, 'receipt-bytes-v1\n');
    fs.writeFileSync(fileZero, '');

    const art = ledger.registerDownload({
      taskId: 't1', downloadGuid: 'guid-1', frameId: 'f0', targetId: 'tab-1',
      filename: 'receipt.txt', state: 'complete', filePath: fileA,
    });
    assert.equal(art.relations.download, 'confirmed');
    assert.equal(art.relations.localFile, 'confirmed');
    assert.equal(art.relations.selectedForUpload, 'unknown');
    assert.equal(art.relations.siteReceipt, 'unknown');
    assert.equal(art.fingerprintScope.provesAuthor, false);

    // Rename with identical bytes -> confirmed re-association.
    fs.renameSync(fileA, fileRenamed);
    const renamed = ledger.verifyLocalFile(art.artifactId, fileRenamed);
    assert.equal(renamed.status, 'confirmed');
    assert.equal(renamed.renamed, true);

    // Select for upload -> still does NOT prove site upload!
    const selected = ledger.markSelectedForUpload(art.artifactId, fileRenamed);
    assert.equal(selected.relations.selectedForUpload, 'confirmed');
    assert.equal(selected.relations.siteReceipt, 'unknown');

    // Site rejects upload.
    const rejected = ledger.recordSiteReceipt(art.artifactId, { accepted: false });
    assert.equal(rejected.relations.siteReceipt, 'rejected');

    // Same-name content replacement -> ambiguous, requires reconfirm.
    fs.writeFileSync(fileRenamed, 'REPLACED-CONTENT-V2\n');
    const replaced = ledger.verifyLocalFile(art.artifactId, fileRenamed);
    assert.equal(replaced.status, 'ambiguous');
    assert.equal(replaced.requiresReconfirm, true);

    // Zero-byte file stays unknown.
    const zero = ledger.registerDownload({
      taskId: 't1', downloadGuid: 'guid-zero', frameId: 'f0', targetId: 'tab-1',
      filename: 'empty.txt', state: 'complete', filePath: fileZero,
    });
    assert.equal(zero.relations.localFile, 'unknown');
    assert.ok(zero.reasons.includes('ZERO_BYTE_FILE'));

    // Failed/cancelled download & missing attribution.
    const failed = ledger.registerDownload({
      taskId: 't1', downloadGuid: 'guid-fail', frameId: 'f0', targetId: 'tab-1',
      filename: 'bad.txt', state: 'canceled',
    });
    assert.equal(failed.relations.download, 'rejected');
    const unattr = ledger.registerDownload({ taskId: 't1', filename: 'x.txt', state: 'complete' });
    assert.equal(unattr.relations.download, 'unknown');

    // Path traversal rejected.
    assert.throws(() => ledger.verifyLocalFile(art.artifactId, path.join(root, '../etc/passwd')), /ENOENT|OUTSIDE_ROOT/);

    // Clear task mappings NEVER deletes user files.
    const cleared = ledger.clearTaskRecords('t1');
    assert.equal(cleared.deletedUserFiles, 0);
    assert.equal(cleared.clearedRecords, 4);
    assert.equal(fs.existsSync(fileRenamed), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
