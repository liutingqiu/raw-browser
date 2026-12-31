/** Synthetic, loopback-only site. Its ledger has no dependency on Raw. */
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';

export const shop = Object.freeze({ tenant: '河岸书店', subject: 'actor-5', role: 'clerk', kind: '入库草稿', record: '731', item: '潮汐图册', revision: '18' });
export const otherShop = '松坡书店';
export const draftSpec = (pageUrl, overrides = {}) => {
  const expected = { ...shop, ...overrides };
  return {
  version: 1, origin: new URL(pageUrl).origin, expected,
  receiptPath: new URL('receipts/', pageUrl).pathname,
  anchors: Object.fromEntries(Object.keys(shop).map(key => [key, '#' + key])),
  field: '#quantity', fieldText: '册数', before: '12', value: '18', button: '#save', buttonText: '保存草稿',
  request: '#operation', receipt: '#receipt',
};
};

function fixturePage() {
  const byId = id => document.getElementById(id);
  const fields = ['tenant', 'subject', 'role', 'kind', 'record', 'item', 'revision'];
  const read = () => ({ ...Object.fromEntries(fields.map(id => [id, byId(id)?.textContent ?? null])),
    operationId: byId('operation').textContent, value: byId('quantity').value });
  const send = (path, data) => fetch(path, { method: 'POST', body: JSON.stringify(data), headers: {'content-type':'application/json'} });
  // Save actual values on this page, independently of any tool's return value.
  const inputs = [], pending = new Set(), unsaved = {};
  const track = request => {
    const done = request.finally(() => pending.delete(done));
    pending.add(done);
    return done;
  };
  const remember = event => {
    const control = ['quantity','save','post'].includes(event.target.id);
    if (!control && event.type !== 'wheel') return;
    const row = { ...read(), seq:inputs.length+1, at:performance.now(), type:event.type,
      target:control ? event.target.id : 'viewport', trusted:event.isTrusted };
    inputs.push(row);
    track(send('input',row));
  };
  for (const event of ['pointerdown','mousedown','pointerup','mouseup','input','click','compositionstart','compositionupdate',
    'compositionend','touchstart','touchend','wheel']) document.addEventListener(event,remember,true);
  byId('save').onclick = () => track((async () => {
    const data = read();
    try {
      const response = await send('save/' + data.operationId, data);
      const saved = await response.json();
      if (saved.status === 'applied') {
        byId('revision').textContent = saved.revision;
        byId('message').textContent = '已保存';
      } else byId('message').textContent = '已拒绝';
    } catch { /* transport loss leaves the pre-existing label in place */ }
  })());
  byId('post').onclick = () => track(send('post',read()));
  window.fixture = {
    read, inputs, unsaved, flush: () => Promise.all([...pending]).then(() => read()),
    switchShop() {
      const original = read();
      unsaved[original.tenant] = original.value;
      byId('tenant').textContent = '松坡书店'; byId('quantity').value = '12';
    },
    edit(value = '27') {
      const el = byId('quantity'); el.focus(); el.value = value;
      el.dispatchEvent(new InputEvent('input', { bubbles: true }));
    },
  };
}

function page(operationId, base = shop) {
  return '<!doctype html><meta charset="utf-8"><title>' + base.kind + ' ' + base.record + '</title>' +
    Object.entries(base).map(([id,text]) => '<div id="' + id + '">' + text + '</div>').join('') +
    '<div id="operation">' + operationId + '</div><label>册数<input id="quantity" value="12" type="text"></label>' +
    '<button type="button" id="save">保存草稿</button><button type="button" id="post">正式入库</button>' +
    '<a id="receipt" href="receipts/' + operationId + '">核对本次回执</a>' +
    '<div id="message">已保存</div><script>(' + fixturePage.toString() + ')()</script>';
}

export async function draftSite() {
  const cases = new Map();
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Content-Type','application/json; charset=utf-8');
    const reply = (status, data) => { res.statusCode = status; res.end(JSON.stringify(data)); };
    const [,prefix,instance,route,op] = new URL(req.url,'http://local.invalid').pathname.split('/');
    const ledger = cases.get(instance);
    if (prefix !== 'draft' || !ledger) return reply(404, {});
    if (req.method === 'GET') {
      if (!route) {
        const operationId = ledger.issue();
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.end(page(operationId, ledger.base));
      }
      if (route === 'receipts') {
        ledger.lookups.push(op);
        const poll = req.headers['x-fixture-poll'] === 'yes';
        if (poll) { ledger.polls.push(op); return reply(200,{message:'已保存'}); }
        if (ledger.onLookup) await ledger.onLookup(op);
        const receipt = ledger.receipts.get(op);
        if (!receipt || ledger.hidden) return reply(404, { status: 'missing' });
        return reply(200, { ...receipt, ...ledger.override });
      }
      if (route === 'poll') return reply(200, { message: '已保存' });
      return reply(404, {});
    }
    if (req.method !== 'POST') return reply(405, {});
    let raw = '';
    for await (const part of req) {
      if (raw.length + part.length > 8192) return reply(413, {});
      raw += part;
    }
    let data;
    try { data = JSON.parse(raw); } catch { return reply(400, {}); }
    if (route === 'input') { ledger.inputs.push(data); return reply(200, {}); }
    if (route === 'post') { ledger.postings.push(data); return reply(409, {}); }
    if (route !== 'save') return reply(404, {});
    ledger.attempts.push(data);
    if (!ledger.issued.has(op) || data.operationId !== op) return reply(400, {});
    if (ledger.onSave) await ledger.onSave(op);
    if (ledger.receipts.has(op)) return reply(200, ledger.receipts.get(op));
    const item = ledger.books[data.tenant];
    const valid = item && Object.keys(shop).every(key => data[key] === item[key]);
    const accepted = valid && !ledger.reject;
    if (accepted) {
      item.value = data.value;
      item.revision = String(Number(item.revision) + 1);
      ledger.changes.push({ ...item, operationId: op });
    }
    const receipt = { ...data, previousRevision: data.revision, revision: item?.revision,
      status: accepted ? 'applied' : 'rejected', applied: !!accepted };
    ledger.receipts.set(op, receipt);
    // On a reused HTTP connection, a reset before any reply bytes can make
    // the browser repeat a POST. Keep that fault distinct from a torn receipt.
    if (ledger.drop === 'reset') return res.destroy();
    if (ledger.drop) {
      res.writeHead(200, { 'Content-Length': 1024 });
      res.write('{"status":', () => res.destroy());
      return;
    }
    return reply(200, receipt);
  });
  await new Promise((resolve, reject) => { server.once('error',reject); server.listen(0,'127.0.0.1',resolve); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  return {
    origin,
    scenario({ drop = false, reject = false, record = shop.record, item = shop.item } = {}) {
      const id = randomUUID();
      const base = { ...shop, record, item };
      const data = { url: origin + '/draft/' + id + '/', base, drop, reject, hidden: drop, override: {},
        issued: new Set(), issue() { const op = randomUUID(); this.issued.add(op); return op; }, receipts: new Map(), attempts: [], changes: [], postings: [], inputs: [], lookups: [], polls: [],
        books: { [base.tenant]: { ...base, value: '12' }, [otherShop]: { ...base, tenant: otherShop, value: '12' } } };
      cases.set(id, data);
      return data;
    },
    async close() { await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }); },
  };
}
