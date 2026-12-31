import { test } from 'node:test';
import { createHash } from 'node:crypto';
const digest = s => createHash('sha256').update(s).digest('hex');
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, mkdirSync, copyFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { resume, brief, save, importDays } from './lab.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'raw-fiction-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const person = join(dir, 'people', 'U01');
  mkdirSync(person, { recursive: true });
  for (const name of ['life.md', 'memory.jsonl', 'state.json']) {
    copyFileSync(join(import.meta.dirname, 'people', 'U01', name), join(person, name));
  }
  return dir;
}
function change(d, date = '2026-12-30', time = '18:01') {
  const index = String(d.memories.length + 1).padStart(3, '0');
  return { base: d.revision, state: { ...d.state, as_of: date, now: date + ' ' + time + '，刚下班。' },
    memories: [{ id: 'U01-M' + index, date, time, event: '去车站。', feeling: '冷。', trace: '下次多穿。', certainty: '清楚' }] };
}
function row(date) {
  return { date, time: '20:15', now: '楼梯口。', mood: '还好。', event: '想起 ' + date + ' 的一件小事。', feeling: '困。',
    trace: '围巾放在墙边。', certainty: '清楚', open_loops: ['买菜'], desire: '休息' };
}

test('same-day time must advance and every new memory fits the actual window', t => {
  const dir = fixture(t), d = resume('U01', dir);
  for (const time of ['17:54', '17:55', '24:00', '18:60', '7:59']) {
    assert.throws(() => save(d, change(d, '2026-12-30', time)));
  }
  for (const patch of [u => u.memories[0].time = '18:02', u => u.memories[0].time = '15:00',
    u => u.state.as_of = '2026-12-31', u => u.state.id = 'U02', u => u.state.born = '1983-04-18',
    u => u.memories[0].id = 'U02-M009', u => u.memories[0].event = 'U02-M001', u => u.state.extra = '不可见',
    u => u.memories[0].date = '2027-01-01', u => u.base = 1, u => delete u.memories[0].time]) {
    const u = change(d); patch(u); assert.throws(() => save(d, u));
  }
  assert.equal(d.revision, 0);
  save(d, change(d));
  save(d, change(d, '2026-12-31', '00:01'));
  const replay = resume('U01', dir);
  assert.equal(replay.revision, 2);
  assert.deepEqual(replay.memories, d.memories);
  assert.equal(replay.state.now, '2026-12-31 00:01，刚下班。');
  assert(!brief(replay).includes('U02-M'));
  assert.throws(() => resume('../U02', dir));
});

test('one of two competing processes publishes a revision, neither replaces it', async t => {
  const dir = fixture(t);
  const code = 'import {resume,save} from ' + JSON.stringify(new URL('./lab.mjs', import.meta.url).href) +
    ';const d=resume("U01",process.argv[1]);save(d,JSON.parse(process.argv[2]))';
  const run = (time) => new Promise((resolve,reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code, dir, JSON.stringify(change(resume('U01', dir), '2026-12-30', time))], {stdio:'ignore'});
    child.on('error', reject); child.on('exit', resolve);
  });
  assert.deepEqual((await Promise.all([run('18:01'), run('18:02')])).sort(), [0,1]);
  const d = resume('U01', dir);
  assert.deepEqual(readdirSync(d.history), ['00000001.json']);
  assert.equal(d.revision, 1);
  assert.throws(() => save(d, { ...change(d), base: 0 }));
  const entry = join(d.history, '00000001.json');
  writeFileSync(join(d.history, '00000003.json'), readFileSync(entry));
  assert.throws(() => resume('U01', dir), /缺失/);
});

test('foreign files and redirected history are refused', t => {
  const dir = fixture(t), d = resume('U01', dir);
  symlinkSync(join(dir, 'people'), join(dir, '.local'));
  assert.throws(() => save(d, change(d)), /链接/);
  assert.equal(d.revision, 0);
  assert.deepEqual(readdirSync(join(dir,'people')), ['U01']);
  const target = join(dir,'people','U01','life.md');
  rmSync(target); symlinkSync(join(import.meta.dirname,'people','U02','life.md'), target);
  assert.throws(() => resume('U01', dir), /链接/);
});

test('daily import preflights the full segment, detects gaps and resumes identical rows only', t => {
  const dir = fixture(t), rows = [row('2026-12-31'), row('2027-01-01')];
  assert.throws(() => importDays('U01', [rows[0], row('2027-01-02')], dir));
  assert.throws(() => importDays('U01', [rows[0], { ...rows[1], id: 'U02' }], dir));
  assert.equal(resume('U01', dir).revision, 0);
  assert.equal(importDays('U01', [rows[0]], dir), 1);
  assert.equal(importDays('U01', rows, dir), 1);
  assert.equal(importDays('U01', rows, dir), 0);
  assert.throws(() => importDays('U01', [{ ...rows[0], event: '改写' }], dir));
  const d = resume('U01', dir);
  assert.equal(d.memories.at(-1).id,'U01-M010');
  assert.equal(d.state.as_of,'2027-01-01');
  assert.equal(d.state.city, resume('U01', dir).state.city);
});

test('a late author correction stays separate, pinned to one original and a single authored day', t => {
  const dir = fixture(t), rows = [row('2026-12-31'), row('2027-01-01')];
  importDays('U01', rows, dir);
  const { history } = resume('U01', dir);
  const file = join(history, '00000002.json');
  const original = readFileSync(file, 'utf8');
  const path = join(dir, '.local', 'journal', 'U01');
  mkdirSync(path, {recursive:true});
  const final = { ...rows[1], now:'门口。', event:'想起的是今天的事。' };
  const source = join(path, 'part-1.jsonl');
  writeFileSync(source, JSON.stringify(rows[0]) + '\n' + JSON.stringify(final) + '\n');
  assert.throws(() => importDays('U01', [rows[0],final], dir), /不可改写/);
  const note = { id:'U01-M010', part:1, line:2, reason:'本人在导入之后改正笔误。',
    original: digest(original.trim()), authored: digest(JSON.stringify(final)), fields:['now','event'] };
  const publish = delta => writeFileSync(file + '.correction', JSON.stringify({ ...note, ...delta }));
  publish({});
  const corrected = resume('U01', dir);
  assert.equal(corrected.revision, 2);
  assert.equal(corrected.memories.at(-1).event, final.event);
  assert.equal(corrected.state.now, '2027-01-01 20:15，门口。');
  assert.equal(importDays('U01', [rows[0],final], dir), 0);
  assert.throws(() => importDays('U01', rows, dir), /不可改写/);
  assert.equal(readFileSync(file,'utf8'), original);
  for (const delta of [{id:'U02-M010'}, {original:'bad'}, {authored:'bad'}, {part:'../U02'},
    {fields:['date']}, {line:1}, {fields:['event','born']}]) {
    publish(delta);
    assert.throws(() => resume('U01', dir));
  }
  publish({});
  writeFileSync(source, JSON.stringify(rows[0]) + '\n' + JSON.stringify(rows[1]) + '\n');
  assert.throws(() => resume('U01', dir));
});

test('a copied biography or a sealed ending cannot be mistaken for the selected person', t=>{
  const dir=fixture(t), target=join(dir,'people','U01','life.md');
  for(const source of [join('people','U02','life.md'),join('sealed','U01.md')]){
    copyFileSync(join(import.meta.dirname,source),target);
    assert.throws(()=>resume('U01',dir),/自传/);
  }
});

test('a single-person brief cannot be recombined from another history or mutable data',t=>{
  const dir=fixture(t), d=resume('U01',dir);
  const alternate=readFileSync(join(import.meta.dirname,'people','U02','life.md'),'utf8');
  assert.throws(()=>brief({...d,life:alternate}),/单人|自传/);
  d.memories[0].event='U02-M004';
  assert.throws(()=>brief(d),/单人|他人/);
});

test('appending to a redirected character directory cannot create a revision for the wrong person', t=>{
  const dir=fixture(t), d=resume('U01',dir);
  d.history=join(dir,'.local','continuity','U02');
  assert.throws(()=>save(d,change(d)),/单人|目录/);
  assert.deepEqual(readdirSync(dir),['people']);
});

test('an orphan correction cannot hide a missing final revision',t=>{
  const dir=fixture(t), d=resume('U01',dir);
  save(d,change(d));
  writeFileSync(join(d.history,'00000002.json.correction'),'{}');
  assert.throws(()=>resume('U01',dir),/勘误/);
});
