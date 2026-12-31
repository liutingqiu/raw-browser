// Standalone research material; no imports from the browser runtime.
import { readFileSync, readdirSync, realpathSync, existsSync, mkdirSync, writeFileSync, linkSync, unlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname, basename, relative } from 'node:path';
import { strict as assert } from 'node:assert';
import { randomUUID, createHash } from 'node:crypto';

const root = fileURLToPath(new URL('.', import.meta.url));
const origin = '2026-12-30';
// The original first-person narratives do not all include a name or ID.
// Pin each one to the preserved initial edition without reading a second life.
const biographies = JSON.parse(readFileSync(join(root, 'biographies.json'), 'utf8'));
const digest = s => createHash('sha256').update(s).digest('hex');
const snapshots = new WeakMap();
function rememberSnapshot(data) {
  snapshots.set(data,digest(JSON.stringify(data)));
  return data;
}
function assertSnapshot(data) {
  assert(snapshots.has(data) && digest(JSON.stringify(data)) === snapshots.get(data), '单人续档已被改动，请从本人目录重新载入');
}
const cast = JSON.parse(readFileSync(join(root, 'cast.json'), 'utf8'));
const seq = i => String(i).padStart(3, '0');
const dateOK = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) &&
  Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
const nonempty = s => typeof s === 'string' && !!s.trim();
const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const stamp = state => state.now.slice(0, 16);
const nextDay = date => new Date(Date.parse(date) + 86_400_000).toISOString().slice(0, 10);

function fields(o, spec) {
  assert.deepEqual(Object.keys(o).sort(), spec.split(' ').sort(), '字段与约定不符：' + spec);
  for (const [key, value] of Object.entries(o)) {
    if (['open_loops', 'limits'].includes(key)) {
      assert(Array.isArray(value) && value.length && value.every(nonempty), key + ' 应为非空字符串数组');
    } else assert(nonempty(value), key + ' 应为非空文本');
  }
}

function validate(state, memories, person, previous) {
  fields(state, 'id name born as_of city work now mood open_loops limits desire');
  const {id, name, born, as_of} = state;
  assert(id === person.id && name === person.name, '身份串档');
  assert(dateOK(born) && dateOK(as_of), id + ' 日期错误');
  assert(state.now.startsWith(as_of + ' ') && clock.test(state.now.slice(11, 16)) &&
    /^[，, ]\s*\S/.test(state.now.slice(16)), '现场必须以当日 YYYY-MM-DD HH:MM 和地点开始');
  const refs = JSON.stringify([state, memories]).match(/U\d\d-M\d+/g) ?? [];
  assert(refs.every(ref => ref.startsWith(id + '-')), '禁止引用他人记忆');
  const age = Number(origin.slice(0, 4)) - Number(born.slice(0, 4)) - Number(origin.slice(5) < born.slice(5));
  assert.equal(age, person.age, id + ' 初始年龄错误');
  if (previous) {
    assert.equal(born, previous.state.born, '生日不可变更');
    assert(stamp(state) > stamp(previous.state), '现场时刻必须前进');
  } else {
    assert.equal(as_of, origin);
    assert(state.open_loops.length >= 3 && memories.length >= 6, id + ' 初始经历不足');
  }
  assert(Array.isArray(memories) && memories.length, id + ' 缺少记忆');
  let last = previous?.state.as_of ?? born;
  let lastStamp = previous ? stamp(previous.state) : null;
  const offset = previous?.memories.length ?? 0;
  for (const [i, m] of memories.entries()) {
    fields(m, 'id date event feeling trace certainty' + (previous ? ' time' : ''));
    assert.equal(m.id, id + '-M' + seq(offset + i + 1));
    assert(dateOK(m.date) && last <= m.date && m.date <= as_of, m.id + ' 时间线不连续');
    if (previous) {
      const when = m.date + ' ' + m.time;
      assert(clock.test(m.time) && when > stamp(previous.state) && when >= lastStamp && when <= stamp(state), m.id + ' 记忆超出现场时间');
      lastStamp = when;
    }
    assert(['清楚', '模糊', '转述'].includes(m.certainty), m.id + ' 记忆可信度缺失');
    last = m.date;
  }
  assert.equal(last, as_of, '最后一次记忆和现场日期不符');
}

function assertNoSymlinkUnder(rootDir, target) {
  const realRoot = realpathSync(rootDir);
  const expected = join(realRoot, relative(rootDir, target));
  assert.equal(realpathSync(target), expected, '禁止通过链接跨档读取');
}

function ownFile(rootDir, path) {
  assertNoSymlinkUnder(rootDir, path);
  return readFileSync(path, 'utf8').trim();
}

export function resume(id, baseDir = root) {
  const person = cast.find(p => p.id === id);
  assert(person && /^U(0[1-9]|1[0-9])$/.test(id), '请输入 U01 至 U19');
  const realBase = realpathSync(baseDir);
  const dir = join(realBase, 'people', id);
  const life = ownFile(realBase, join(dir, 'life.md'));
  assert.equal(digest(life),biographies[id],id + ' 自传与初始档案不一致');
  const state = JSON.parse(ownFile(realBase, join(dir, 'state.json')));
  const memories = ownFile(realBase, join(dir, 'memory.jsonl')).split(/\r?\n/).map(line => JSON.parse(line));
  validate(state, memories, person);
  const history = join(realBase, '.local', 'continuity', id);
  const data = {person:structuredClone(person), life, state, memories, history, revision: 0};
  if (existsSync(history)) {
    assertNoSymlinkUnder(realBase, history);
    const names = readdirSync(history);
    for (const file of names.filter(f=>f.endsWith('.correction'))) {
      assert(/^\d{8}\.json\.correction$/.test(file) && names.includes(file.slice(0,-'.correction'.length)), '勘误缺少对应的原始版本');
    }
    for (const file of names.filter(f => f.endsWith('.json')).sort()) {
      assert.equal(file, revisionFile(data.revision + 1), '续档缺失或重复');
      advance(data, readRevision(history, data.revision + 1));
    }
  }
  return rememberSnapshot(data);
}
const revisionFile = n => String(n).padStart(8, '0') + '.json';
// Never replace a published revision. A reviewed erratum may incorporate only
// the author's wording from the same dated row. Both source versions are pinned.
export function readRevision(history, n) {
  const base = realpathSync(dirname(dirname(dirname(history))));
  const file = join(history, revisionFile(n));
  const raw = ownFile(base, file), update = JSON.parse(raw);
  if (!existsSync(file + '.correction')) return update;
  const note = JSON.parse(ownFile(base, file + '.correction'));
  assert.deepEqual(Object.keys(note).sort(), ['authored','fields','id','line','original','part','reason']);
  assert.equal(note.original, digest(raw));
  assert.equal(update.memories.length, 1);
  const memory = update.memories[0];
  assert.equal(note.id, memory.id);
  assert(nonempty(note.reason) && Number.isInteger(note.part) && note.part >= 1 && note.part <= 5);
  assert(Number.isInteger(note.line) && note.line >= 1 && note.line <= 7);
  assert(Array.isArray(note.fields) && note.fields.length && note.fields.every(f => ['now', 'trace', 'event'].includes(f)));
  const source = join(dirname(dirname(history)), 'journal', basename(history), 'part-' + note.part + '.jsonl');
  const row = JSON.parse(ownFile(base, source).split(/\r?\n/)[note.line - 1]);
  assert.equal(note.authored, digest(JSON.stringify(row)));
  assert.equal(row.date, memory.date);
  assert.equal(row.time, memory.time);
  for (const field of note.fields) {
    assert(nonempty(row[field]));
    if (field === 'now') update.state.now = row.date + ' ' + row.time + '，' + row.now;
    else memory[field] = row[field];
  }
  return update;
}

function advance(data, update) {
  assert.deepEqual(Object.keys(update).sort(), ['base', 'memories', 'state']);
  assert.equal(update.base, data.revision, '续档版本冲突，请重新载入');
  validate(update.state, update.memories, data.person, data);
  data.state = update.state;
  data.memories.push(...update.memories);
  data.revision++;
}

export function save(data, update) {
  assertSnapshot(data);
  const next = { ...data, memories: [...data.memories] };
  advance(next, structuredClone(update));
  const {history, revision} = next;
  for (const dir of [dirname(dirname(history)), dirname(history), history]) {
    try { mkdirSync(dir, {mode: 0o700}); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    assertNoSymlinkUnder(realpathSync(dirname(dirname(dirname(history)))), dir);
  }
  const tmp = join(history, randomUUID() + '.tmp');
  writeFileSync(tmp, JSON.stringify(update, null, 2) + '\n', {mode: 0o600, flag: 'wx'});
  try {
    // A competing writer can win, but cannot replace a previously accepted revision.
    linkSync(tmp, join(history, revisionFile(revision)));
  } finally { unlinkSync(tmp); }
  Object.assign(data, next);
  rememberSnapshot(data);
}

function dailyUpdate(data, row) {
  const optional = ['city', 'work', 'limits'].filter(key => Object.hasOwn(row, key));
  fields(row, ['date time now mood event feeling trace certainty open_loops desire', ...optional].join(' '));
  const { date, time, now, event, feeling, trace, certainty, ...state } = row;
  const id = data.state.id + '-M' + seq(data.memories.length + 1);
  assert.equal(date, nextDay(data.state.as_of), '日记必须逐日承接已有现场');
  return { base: data.revision,
    state: { ...data.state, ...state, as_of: date, now: date + ' ' + time + '，' + now },
    memories: [{ id, date, time, event, feeling, trace, certainty }] };
}

// Validate the whole segment first. An interrupted publish can safely replay an
// identical prefix. A divergent row or a competing writer never gets replaced.
export function importDays(id, rows, baseDir = root) {
  assert(Array.isArray(rows) && rows.length > 0, '日记为空');
  const current = resume(id, baseDir);
  const planned = [];
  const realBase = realpathSync(baseDir);
  const replay = { ...current, state: JSON.parse(ownFile(realBase, join(realBase, 'people', id, 'state.json'))),
    revision: 0, memories: current.memories.filter(m => !m.time) };
  assert(dateOK(rows[0].date), '起始日期无效');
  for (let i = 1; i <= current.revision; i++) {
    const saved = readRevision(current.history, i);
    if (saved.state.as_of >= rows[0].date) break;
    advance(replay, saved);
  }
  for (const row of rows) {
    const update = dailyUpdate(replay, row);
    if (replay.revision < current.revision) {
      assert.deepEqual(update, readRevision(current.history, replay.revision + 1), '已保存的日期不可改写');
    } else planned.push(update);
    advance(replay, update);
  }
  for (const update of planned) save(current, update);
  return planned.length;
}

export function brief(data) {
  assertSnapshot(data);
  const {life, state, memories, revision} = data;
  return [
    '你是虚构人物' + state.name + '。今天是' + state.as_of + '，以当前处境为准。以下是你自己的人生。',
    '只用这些经历和眼前收到的信息，不读额外文件、其他会话或任何外部资料。用第一人称回应。',
    '你可以犹豫、拒绝、选择别的事，也可以什么都不做。不要为了迎合提问者编造已经发生的事。',
    '模糊或听来的事情保留不确定。只在故事里行动，不发出真实操作。',
    '出生至 ' + origin + ' 的自述', life,
    '过往记忆', ...memories.map(m => JSON.stringify(m)),
    '当前处境（版本 ' + revision + '）', JSON.stringify(state),
  ].join('\n\n');
}

function check() {
  assert.deepEqual(cast.map(p => p.id), Array.from({length: 19}, (_, i) => 'U' + String(i + 1).padStart(2, '0')));
  assert.equal(new Set(cast.map(p => p.name)).size, 19);
  const all = cast.map(p => resume(p.id));
  for (const data of all) {
    const {life, state, memories, revision} = data;
    assert(life.length >= 1500, state.id + ' 自传太短');
    const packet = brief(data);
    for (const other of all) {
      if (other === data) continue;
      assert(!packet.includes(other.state.id + '-M') && !packet.includes(other.life), state.id + ' 混入他人档案');
    }
    const after = ownFile(realpathSync(root), join(realpathSync(root), 'sealed', state.id + '.md'));
    assert(after.includes(state.name) && after.length > 200 && !packet.includes(after), state.id + ' 后记异常');
    console.log(state.id, state.name, state.born, memories.length + ' 条记忆', '版本 ' + revision);
  }
  console.log(all.length, '人；', all.reduce((sum, d) => sum + d.memories.length, 0), '条记忆。');
}

if (import.meta.main) try {
  const [command, id, part] = process.argv.slice(2);
  if (command === 'brief') console.log(brief(resume(id)));
  else if (command === 'record') {
    const data = resume(id);
    save(data, JSON.parse(readFileSync(0, 'utf8')));
    console.log(id, '续档版本', data.revision);
  } else if (command === 'journal') {
    resume(id);
    assert(/^[1-5]$/.test(part), '分段编号 1–5');
    const rows = ownFile(realpathSync(root), join(realpathSync(root), '.local', 'journal', id, 'part-' + part + '.jsonl')).split(/\r?\n/).map(line => JSON.parse(line));
    const [date, count] = [['2026-12-31',7], ['2027-01-07',7], ['2027-01-14',7], ['2027-01-21',6], ['2027-01-27',3]][part-1];
    assert.equal(rows.length, count, '日记天数不符');
    assert.equal(rows[0].date, date, '分段日期不符');
    console.log(id, '新增', importDays(id, rows), '日，当前', resume(id).state.as_of);
  }
  else if (command === 'check') check();
  else throw Error('用法：node lab.mjs check | brief U01 | journal U01 1 | record U01 < update.json');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
