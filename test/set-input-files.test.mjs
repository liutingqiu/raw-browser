import './_setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPageHandleForTransport } from '../src/browser.ts';

function fixture(handler) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'raw-file-input-'));
  const file = path.join(root, 'upload.txt');
  fs.writeFileSync(file, 'local fixture');
  const calls = [];
  const page = createPageHandleForTransport({
    targetId: '42',
    pageTransport: {
      on: () => () => {},
      async send(method, params = {}) {
        calls.push({ method, params });
        if (method === 'Runtime.evaluate') {
          if (params.returnByValue === false) return await handler(method, params);
          return { result: { value: true } };
        }
        return await handler(method, params);
      },
    },
  });
  return { file, calls, page, close() { fs.rmSync(root, { recursive: true, force: true }); } };
}

test('file upload resolves a backend node without requesting the frontend document mirror', async () => {
  const f = fixture(async (method) => {
    if (method === 'Runtime.evaluate') return { result: { objectId: 'file-object' } };
    if (method === 'DOM.requestNode') return { nodeId: 0 };
    if (method === 'DOM.describeNode') return { node: { backendNodeId: 73 } };
    return {};
  });
  try {
    const locator = { selector: '#upload', root: '#form' };
    assert.match(await f.page.setInputFiles(locator, f.file), /attached 1 file/);
    const selected = f.calls.find(({ method, params }) => method === 'Runtime.evaluate' && params.returnByValue === false);
    assert.ok(selected.params.expression.includes(JSON.stringify(locator)));
    assert.match(selected.params.expression, /strict:true/);
    assert.deepEqual(f.calls.find(({ method }) => method === 'DOM.describeNode').params, { objectId: 'file-object' });
    assert.deepEqual(f.calls.find(({ method }) => method === 'DOM.setFileInputFiles').params, { backendNodeId: 73, files: [f.file] });
    assert.equal(f.calls.some(({ method }) => method === 'DOM.requestNode' || method === 'DOM.getDocument'), false);
    assert.deepEqual(f.calls.at(-1), { method: 'Runtime.releaseObject', params: { objectId: 'file-object' } });
  } finally { f.close(); }
});

test('file upload rejects missing backend identity and releases the resolved object', async () => {
  for (const backendNodeId of [undefined, 0, -1, '73']) {
    const f = fixture(async (method) => {
      if (method === 'Runtime.evaluate') return { result: { objectId: 'file-object' } };
      if (method === 'DOM.describeNode') return { node: { backendNodeId } };
      return {};
    });
    try {
      await assert.rejects(f.page.setInputFiles('#upload', f.file), /element not found/);
      assert.equal(f.calls.some(({ method }) => method === 'DOM.setFileInputFiles'), false);
      assert.equal(f.calls.at(-1).method, 'Runtime.releaseObject');
    } finally { f.close(); }
  }
});

test('file upload propagates locator and CDP failures without leaking resolved objects', async () => {
  const ambiguous = fixture(async (method) => method === 'Runtime.evaluate'
    ? { exceptionDetails: { exception: { description: 'LOCATOR_AMBIGUOUS: upload matched two inputs' } } } : {});
  try {
    await assert.rejects(ambiguous.page.setInputFiles('input[type=file]', ambiguous.file), /LOCATOR_AMBIGUOUS/);
    assert.equal(ambiguous.calls.some(({ method }) => method === 'DOM.describeNode' || method === 'DOM.setFileInputFiles'), false);
  } finally { ambiguous.close(); }
  for (const failingMethod of ['DOM.describeNode', 'DOM.setFileInputFiles']) {
    const f = fixture(async (method) => {
      if (method === 'Runtime.evaluate') return { result: { objectId: 'file-object' } };
      if (method === failingMethod) throw new Error('CDP rejected node');
      if (method === 'DOM.describeNode') return { node: { backendNodeId: 73 } };
      return {};
    });
    try {
      await assert.rejects(f.page.setInputFiles('#upload', f.file), /CDP rejected node/);
      assert.equal(f.calls.at(-1).method, 'Runtime.releaseObject');
    } finally { f.close(); }
  }
});
