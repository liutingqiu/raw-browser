import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../src/page-helpers.js', import.meta.url), 'utf8');
const plain = (value) => JSON.parse(JSON.stringify(value));

function fixture() {
  const state = { scrolls: 0, events: 0, hit: null };
  const style = { display: 'block', visibility: 'visible', opacity: '1', position: 'static', transform: 'none', overflow: 'visible' };
  const document = { title: 'Fixture', getElementById: (id) => document.querySelectorAll('*').find((el) => el.id === id) || null };
  const window = { document, innerWidth: 1000, innerHeight: 800, getComputedStyle: (el) => ({ ...style, ...el.style }) };
  document.defaultView = window;
  const matches = (el, selector) => selector.split(',').some((part) => {
    const s = part.trim();
    if (s === '*') return true;
    if (s.startsWith('#')) return el.id === s.slice(1);
    if (s.startsWith('.')) return el.className.split(/\s+/).includes(s.slice(1));
    const role = /^\[role=([^\]]+)\]$/.exec(s);
    if (role) return el.getAttribute('role') === role[1];
    const withAttr = /^([a-z]+)?\[([^=\]]+)(?:=([^\]]+))?\]$/i.exec(s);
    if (withAttr) return (!withAttr[1] || el.tagName.toLowerCase() === withAttr[1]) &&
      (withAttr[3] === undefined ? el.getAttribute(withAttr[2]) !== null : el.getAttribute(withAttr[2]) === withAttr[3]);
    return el.tagName.toLowerCase() === s;
  });
  const element = (tag, attrs = {}, text = '') => {
    const el = {
      nodeType: 1, tagName: tag.toUpperCase(), id: attrs.id || '', className: attrs.class || '',
      isConnected: true, innerText: text, textContent: text, ownerDocument: document, children: [], style: {},
      scrollTop: 0, scrollLeft: 0, clientHeight: 100, clientWidth: 100, scrollHeight: 500, scrollWidth: 100,
      box: { left: 10, top: 10, right: 110, bottom: 30, width: 100, height: 20 },
      getAttribute(name) { return Object.hasOwn(attrs, name) ? attrs[name] : null; },
      removeAttribute(name) { delete attrs[name]; },
      getBoundingClientRect() { return this.box; },
      scrollIntoView() { state.scrolls++; },
      focus() {},
      dispatchEvent() { state.events++; },
      closest(selector) { for (let node = this; node; node = node.parentElement) if (matches(node, selector)) return node; return null; },
      matches(selector) { return selector === ':disabled' ? this.disabled === true : matches(this, selector); },
      contains(node) { return node === this || this.children.some((child) => child.contains(node)); },
      querySelectorAll(selector) {
        const out = [];
        const visit = (root) => { for (const child of root.children) { if (matches(child, selector)) out.push(child); visit(child); } };
        visit(this); return out;
      },
      querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
      append(...children) { for (const child of children) { child.parentElement = this; child.ownerDocument = this.ownerDocument; this.children.push(child); } return this; },
      scrollBy({ left, top }) { this.scrollLeft = Math.max(0, Math.min(this.scrollWidth - this.clientWidth, this.scrollLeft + left)); this.scrollTop = Math.max(0, Math.min(this.scrollHeight - this.clientHeight, this.scrollTop + top)); },
    };
    return el;
  };
  document.body = element('body');
  document.documentElement = document.body;
  document.scrollingElement = document.body;
  document.querySelectorAll = (selector) => document.body.querySelectorAll(selector);
  document.querySelector = (selector) => document.querySelectorAll(selector)[0] || null;
  document.elementFromPoint = () => state.hit;
  const context = vm.createContext({ window, document, location: { href: 'https://fixture.invalid' }, Event: class {} });
  vm.runInContext(source, context);
  return { mai: window.__mai, document, window, state, element, context };
}

test('writes require a unique locator while reads preserve first-match compatibility', () => {
  const { mai, document, element, state } = fixture();
  const first = element('input', { id: 'first' });
  const second = element('input', { id: 'second' });
  document.body.append(first, second);
  assert.equal(mai.find('input'), first);
  assert.throws(() => mai.resolve('input', { strict: true }), { code: 'LOCATOR_AMBIGUOUS', matches: 2 });
  assert.throws(() => mai.setValue('input', 'unwanted'), { code: 'LOCATOR_AMBIGUOUS' });
  assert.equal(state.events, 0);
  assert.equal(mai.resolve({ selector: 'input', nth: 1 }, { strict: true }), second);
  assert.equal(mai.resolve({ selector: 'input', strict: false }, { strict: true }), first);
});

test('structured roots and exact matching disambiguate repeated controls', () => {
  const { mai, document, element } = fixture();
  const dialog = element('section', { id: 'dialog' });
  const save = element('button', {}, 'Save');
  const saveAs = element('button', {}, 'Save as');
  const outside = element('button', {}, 'Save');
  dialog.append(save, saveAs); document.body.append(dialog, outside);
  assert.equal(mai.resolve({ selector: 'text=Save', exact: true, root: '#dialog' }, { strict: true }), save);
  assert.equal(mai.find({ selector: 'role=button[name=Save]', exact: true, root: '#dialog' }), save);
  assert.throws(() => mai.find({ selector: 'button', root: '.missing' }), { code: 'LOCATOR_ROOT_NOT_FOUND' });
  assert.throws(() => mai.find({ selector: 'button', root: 'button' }), { code: 'LOCATOR_AMBIGUOUS' });
  assert.throws(() => mai.find({ selector: 'button', nth: -1 }), { code: 'LOCATOR_INVALID' });
  assert.throws(() => mai.find({ selector: 'button', typo: true }), { code: 'LOCATOR_INVALID' });
});

test('snapshot indices never retarget when another observer snapshots a changed page', () => {
  const { mai, document, element } = fixture();
  const first = element('button', {}, 'First');
  const second = element('button', {}, 'Second');
  document.body.append(first, second);
  const initial = mai.snapshotData();
  const firstRef = initial.elements.find((item) => item.label === 'First').ref;
  assert.equal(mai.find(firstRef), first);
  assert.equal(mai.find({ ref: firstRef.ref, snapshotId: initial.snapshotId }), first);
  assert.throws(() => mai.find({ ref: firstRef.ref, selector: firstRef.ref + 1 }), { code: 'LOCATOR_INVALID' });
  document.body.children.reverse();
  const later = mai.snapshotData();
  assert.notEqual(initial.snapshotId, later.snapshotId);
  assert.equal(mai.find('#' + firstRef.selector), first, 'legacy numeric refs preserve the actual node');
  assert.throws(() => mai.find(firstRef), { code: 'SNAPSHOT_STALE' });
  assert.equal(later.elements.find((item) => item.label === 'First').index, firstRef.selector);
  first.isConnected = false;
  document.body.children = [second, element('button', {}, 'Replacement')];
  const next = mai.snapshotData();
  assert.equal(mai.find(firstRef.selector), null);
  assert.ok(next.elements.find((item) => item.label === 'Replacement').index > firstRef.selector);
});

test('same nodes keep readable snapshot text while structured snapshots get fresh versions', () => {
  const { mai, document, element } = fixture();
  document.body.append(element('button', {}, 'Save'));
  const first = mai.snapshot();
  const data = mai.snapshotData();
  assert.equal(data.snapshot, first);
  assert.equal(mai.snapshot(), first);
  assert.throws(() => mai.find(data.elements[0].ref), { code: 'SNAPSHOT_STALE' });
});

test('helper reinjection keeps reference numbers and invalidates structured snapshot versions', () => {
  const { mai, document, window, element, context } = fixture();
  const first = element('button', {}, 'First'); document.body.append(first);
  const initial = mai.snapshotData();
  delete window.__mai;
  vm.runInContext(source, context);
  const data = window.__mai.snapshotData();
  assert.equal(data.documentId, initial.documentId);
  assert.equal(data.elements[0].index, initial.elements[0].index);
  assert.throws(() => window.__mai.find(initial.elements[0].ref), { code: 'SNAPSHOT_STALE' });
});

test('actionability observes occlusion, disabled/read-only state and stable node identity without input or scrolling', () => {
  const { mai, document, element, state } = fixture();
  const target = element('input', { id: 'target' });
  const overlay = element('div');
  document.body.append(target, overlay); state.hit = overlay;
  assert.equal(mai.actionability('#target').code, 'ELEMENT_OCCLUDED');
  state.hit = target;
  const ready = mai.actionability('#target');
  assert.equal(ready.ok, true);
  assert.equal(mai.actionability('#target').stableKey, ready.stableKey);
  target.box = { ...target.box, left: 20, right: 120 };
  assert.notEqual(mai.actionability('#target').stableKey, ready.stableKey);
  target.disabled = true;
  assert.equal(mai.actionability('#target').code, 'ELEMENT_DISABLED');
  target.disabled = false; target.readOnly = true;
  assert.equal(mai.actionability('#target', { editable: true }).code, 'ELEMENT_READ_ONLY');
  target.readOnly = false;
  const beforeReplacement = mai.actionability('#target');
  const replacement = element('input', { id: 'target' }); replacement.box = target.box;
  document.body.children[0] = replacement; replacement.parentElement = document.body; state.hit = replacement;
  assert.notEqual(mai.actionability('#target').stableKey, beforeReplacement.stableKey, 'replacement with identical geometry is a different stability sample');
  assert.equal(state.scrolls, 0); assert.equal(state.events, 0);
});

test('actionability rejects clipped and hidden controls and diagnoses ambiguity', () => {
  const { mai, document, element, state } = fixture();
  const target = element('button', { id: 'target' }); document.body.append(target); state.hit = target;
  target.box = { left: 1200, right: 1300, top: 10, bottom: 30, width: 100, height: 20 };
  assert.equal(mai.actionability('#target').code, 'ELEMENT_OUTSIDE_VIEWPORT');
  target.style.display = 'none';
  assert.equal(mai.actionability('#target').code, 'ELEMENT_NOT_VISIBLE');
  assert.equal(mai.actionability('.missing').code, 'ELEMENT_NOT_FOUND');
  document.body.append(element('button'));
  const ambiguous = mai.actionability('button');
  assert.equal(ambiguous.code, 'LOCATOR_AMBIGUOUS'); assert.equal(ambiguous.matches, 2);
});

test('table reads expose rendered rows with explicit row, column and text bounds', () => {
  const { mai, document, element } = fixture();
  const table = element('table', { id: 'table' });
  table.append(element('tr').append(element('th', {}, 'Name'), element('th', {}, 'Value')));
  table.append(element('tr').append(element('td', {}, 'First'), element('td', {}, 'One')));
  table.append(element('tr').append(element('td', {}, 'Second'), element('td', {}, 'Two')));
  document.body.append(table);
  assert.deepEqual(plain(mai.readTable('#table')), { headers: ['Name', 'Value'], rows: [['First', 'One'], ['Second', 'Two']], observedRows: 3, truncated: false, renderedOnly: true });
  const bounded = plain(mai.readTable('#table', { maxRows: 1, maxColumns: 1, maxCellChars: 2 }));
  assert.deepEqual(bounded.rows, [['Fi']]); assert.deepEqual(bounded.headers, ['Na']);
  assert.equal(bounded.truncated, true); assert.equal(bounded.observedRows, 3);
});

test('scroll containers report actual bounded movement and reject ambiguous targets', () => {
  const { mai, document, element } = fixture();
  const scroll = element('div', { id: 'scroll' }); document.body.append(scroll);
  assert.equal(mai.scrollInfo('#scroll').top, 0);
  const moved = mai.scrollContainer('#scroll', { dy: 10000 });
  assert.equal(moved.before.top, 0); assert.equal(moved.after.top, 400); assert.equal(moved.after.atBottom, true);
  assert.equal(mai.scrollContainer('#scroll', { dy: -10000 }).after.top, 0);
  document.body.append(element('div'));
  assert.throws(() => mai.scrollContainer('div'), { code: 'LOCATOR_AMBIGUOUS' });
});
