/** Read-only audit of the R7 closure Linux evidence batch. Verifies the 61-file
 * npm archive, unpacked runtime bytes, self-contained native host digest,
 * pinned logs and structured R2/R3/R456/compat outcomes. Never executes code
 * inside the package. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readTarGz, verifyPackageArchive } from '../../scripts/verify-release-assets.mjs';

const batch = process.argv[2];
assert.ok(batch && existsSync(batch), 'pass the R7 closure evidence batch directory');

const expectedTarball = '46da742685b40ae731484500cc003510edf1bbee5f29851b5103e54e78229998';
const expectedHost = 'e42a8cb7078845b127762ae09a76ba12b6f90b7a485c7f8b8077a416486f48c7';
const expectedLogs = {
  'node.log': 'd7e58edbb405b48603e3f02d877c5d4da6faf91023e5a75e597672591872bc23',
  'browser.log': '14d268394ffc87fd5860fa1db4c4d7ec6f9f174a96f9c26da2b7f9f5f60f705a',
  'page-unpacked.log': '2df009770b8186783bf8b6c1d26137f9e4c84bdfc681d5a8f3df54f4dd97730e',
  'unpacked-full.log': '61447905593618731a75197ba935c3599ab402d0e485d4c660951e663837cea1',
  'r2-unpacked.log': '297e5a887d45e7ea59160330b247430930f428733a19533710750bc50bb7a97d',
  'r3-unpacked.log': '13d8817c8268f69916c2d8a98ae1dae00a77632a6169714a6ffea374013188d0',
  'r456-unpacked.log': '6b5a8298a57340c95b059a008ba86a1a62d3318fe7a9a6f8b82072c4b571e8b8',
  'compat-old-old.log': 'f5c5b6c043b7af3b26aec4607dbef8de49205270b19b56522ae6b47c6629a9ad',
  'compat-old-new.log': '5b7e151bcea32c0642c0b439caff93205624feed4c3e4c6f05d444461b83e3d5',
  'compat-new-old.log': '21d3dcd667b54f915218f4b79f0c4e517f4a8ddbe02a836bf649310bb3ab3966',
};
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

const tarballPath = join(batch, 'raw-browser-0.9.2.tgz');
const hostPath = join(batch, 'native/raw-edge-bridge');
assert.equal(sha(readFileSync(tarballPath)), expectedTarball, 'tarball digest mismatch');
assert.equal(sha(readFileSync(hostPath)), expectedHost, 'host binary digest mismatch');
verifyPackageArchive(tarballPath, '0.9.2');

const entries = readTarGz(readFileSync(tarballPath));
assert.equal(entries.size, 61, 'expected 61 packaged files');

const checkedRoot = resolve(batch, 'checked-v2');
function walk(dir, prefix = '') {
  const out = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
    if (ent.isDirectory()) out.push(...walk(join(dir, ent.name), rel));
    else out.push(rel);
  }
  return out;
}
const unpackedFiles = walk(checkedRoot);
assert.equal(unpackedFiles.length, 61, 'unpacked file count mismatch');
for (const [name, bytes] of entries) {
  assert.ok(bytes.equals(readFileSync(join(checkedRoot, name))), 'unpacked byte mismatch: ' + name);
}

const logs = {};
for (const [file, digest] of Object.entries(expectedLogs)) {
  const bytes = readFileSync(join(batch, file));
  assert.equal(sha(bytes), digest, 'log digest mismatch: ' + file);
  logs[file] = bytes.toString('utf8');
}

assert.match(logs['node.log'], /# tests 565\n# suites 0\n# pass 561\n# fail 0\n# cancelled 0\n# skipped 4/);
const pageJson = JSON.parse(logs['page-unpacked.log']);
assert.equal(pageJson.passed, 16);
const fullLine = logs['unpacked-full.log'].trim().split(/\r?\n/).at(-1);
const full = JSON.parse(fullLine);
assert.equal(full.ok, true);
assert.equal(full.draftChecks.length, 27);
assert.equal(full.checks.length, 15);
const r2 = JSON.parse(logs['r2-unpacked.log'].split(/\r?\n/).find(l => l.startsWith('R2_REPORT ')).slice(10));
assert.equal(r2.ok, true);
assert.equal(r2.checks.length, 18);
assert.equal(r2.metrics.pauseResume.clientPauseIsolated, true);
assert.equal(r2.metrics.inputs.find(x => x.mode === 'x11-contextmenu-right-click')?.trusted, true);
const r3 = JSON.parse(logs['r3-unpacked.log'].split(/\r?\n/).find(l => l.startsWith('R3_REPORT ')).slice(10));
assert.equal(r3.ok, true);
assert.equal(r3.metrics.t04.discardedUnchanged, 15);
assert.equal(r3.metrics.t05.handleVerified, true);
assert.equal(r3.metrics.t11.interleavedCaptures, 100);
const r456 = JSON.parse(logs['r456-unpacked.log'].split(/\r?\n/).find(l => l.startsWith('R456_REPORT ')).slice(12));
assert.equal(r456.ok, true);
assert.equal(r456.metrics.r4.sameNameCollisionBlocked, true);
assert.equal(r456.metrics.r5.gapFlagged, true);
assert.equal(r456.metrics.r6.realAxTreeUsed, true);
assert.equal(r456.metrics.r6.uniqueKeys, 10000);
for (const c of ['compat-old-old.log', 'compat-old-new.log', 'compat-new-old.log']) {
  const line = JSON.parse(logs[c].trim().split(/\r?\n/).at(-1));
  assert.equal(line.ok, true);
  assert.equal(line.routes.length, 4);
  assert.ok(line.routes.every(r => r[2] === 'read-only'));
}

console.log(JSON.stringify({
  ok: true,
  files: entries.size,
  nodePassed: 561,
  nodeSkipped: 4,
  pageContracts: 16,
  draftChecks: full.draftChecks.length,
  r2Checks: r2.checks.length,
  r3Tabs: r3.metrics.t04.tabsCreated,
  r4SameNameBlocked: true,
  r5GapFlagged: true,
  r6RealAx: true,
  r6UniqueKeys: r456.metrics.r6.uniqueKeys,
  compatRoutes: 12,
}));
