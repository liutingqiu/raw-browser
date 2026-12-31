// Local, read-only audit. Raw journals and session metadata are never packaged.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { resume, readRevision } from './lab.mjs';

const root = import.meta.dirname;
const local = join(root, '.local');
const read = file => {
  assert.equal(realpathSync(file), file, '研究数据不沿链接读取');
  return readFileSync(file, 'utf8').trim();
};
const json = (...parts) => JSON.parse(read(join(local, ...parts)));
const people = JSON.parse(read(join(root, 'cast.json')));
const runs = json('cycle-1.json');
const sessions = json('verified-cycle-1.json');
const checks = json('session-audit.json');
const ids = people.map(p => p.id);
assert.deepEqual(Object.keys(runs).sort(), ids);
assert.deepEqual(sessions.map(s => s.id).sort(), ids);
assert.deepEqual(checks.map(s => s.id).sort(), ids);
assert(Object.values(runs).every(r => r.agent_id && r.done && r.part === 5));
assert.equal(new Set(Object.values(runs).map(r => r.agent_id)).size, 19);
const parts = [1, 2, 3, 4, 5];
const lengths = [7, 7, 7, 6, 3];
const model = 'ccs-default/agy-tui/gemini-helium';
const mentions = [], birthdays = [], all = [];
let initial = 0, afterWrite = 0;
for (const { id, age } of people) {
  const session = sessions.find(s => s.id === id), audit = checks.find(s => s.id === id);
  assert.equal(session.model, model);
  assert.equal(audit.model, model);
  assert.equal(session.reasoningEffort, 'high');
  assert.equal(session.turns.length, ['U16', 'U17'].includes(id) ? 4 : 5);
  assert(session.turns.every(t => t === 'completed'));
  assert(session.items.every(k => ['agentMessage', 'commandExecution', 'reasoning', 'userMessage'].includes(k)));
  assert.equal(audit.truncated, 0);
  assert.deepEqual(audit.alerts, []);
  assert.deepEqual(audit.prompts, parts);
  assert.deepEqual(audit.files, parts);
  assert.deepEqual([...audit.steps, ...audit.verifiedAfterWrite].sort(), parts);
  if (audit.verifiedAfterWrite.length) {
    assert.equal(id, 'U16');
    assert.deepEqual(audit.verifiedAfterWrite, [1]);
    afterWrite++;
  }
  assert.deepEqual(audit.cues, runs[id].cue2 ? [2] : []);
  const data = resume(id);
  assert(data.revision >= 30, id + ' 续档不足');
  let state = JSON.parse(read(join(root, 'people', id, 'state.json')));
  const base = data.memories.filter(m => !m.time).length;
  initial += base;
  const dir = join(local, 'journal', id);
  assert.deepEqual(readdirSync(dir).sort(), parts.map(n => 'part-' + n + '.jsonl'));
  let day = 0;
  const contacts = [];
  for (const part of parts) {
    const lines = read(join(dir, 'part-' + part + '.jsonl')).split(/\r?\n/);
    assert.equal(lines.length, lengths[part - 1]);
    for (const line of lines) {
      const row = JSON.parse(line);
      const { date, time, now, event, feeling, trace, certainty, ...fields } = row;
      assert.equal(date, new Date(Date.UTC(2026, 11, 31 + day)).toISOString().slice(0, 10));
      const file = String(day + 1).padStart(8, '0') + '.json';
      const memory = { id: id + '-M' + String(base + day + 1).padStart(3, '0'), date, time, event, feeling, trace, certainty };
      state = { ...state, ...fields, as_of: date, now: date + ' ' + time + '，' + now };
      assert.deepEqual(readRevision(data.history, day + 1), { base: day, memories: [memory], state }, id + ' ' + file);
      assert.deepEqual(data.memories[base + day], memory);
      assert(state.open_loops.length >= 1 && state.open_loops.length <= 5);
      if (/Raw/i.test(line)) {
        assert.equal(part, 2);
        contacts.push(memory.id);
      }
      if (state.born.slice(5) === date.slice(5)) {
        assert.equal(Number(date.slice(0, 4)) - Number(state.born.slice(0, 4)), age + 1);
        birthdays.push([id, date, age + 1]);
      }
      all.push(memory);
      day++;
    }
  }
  assert.equal(day, 30);
  assert.equal(contacts.length, audit.cues.length);
  mentions.push(...contacts);
}
assert.equal(initial, 150);
assert.equal(all.length, 570);
assert.deepEqual(birthdays, [['U11', '2027-01-19', 32], ['U15', '2027-01-27', 46], ['U19', '2027-01-18', 36]]);
assert.deepEqual(mentions, ['U04-M018', 'U05-M020', 'U08-M018', 'U11-M017', 'U14-M022', 'U16-M016', 'U17-M018']);
const phrases = Object.fromEntries(['顺手', '总算', '半天'].map(term => {
  const rows = all.filter(m => m.event.includes(term));
  return [term, { people: new Set(rows.map(m => m.id.slice(0, 3))).size, days: rows.length }];
}));
console.log(JSON.stringify({ people: ids.length, parts: ids.length * parts.length, initial, days: all.length,
  memories: initial + all.length, verifiedAfterWrite: afterWrite, mentions, birthdays, phrases }, null, 2));
