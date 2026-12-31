import test from 'node:test';
import assert from 'node:assert/strict';
import {describeDraftEvents} from '../src/managed-draft.ts';
const scope = {epoch:'session',operationId:'operation'};
const events = ['proposed','bound','prepared','attempted','yielded','accepted','observed','confirmed','released'].map((phase,i) => ({
  ...scope, phase, seq:i+1, elapsedMs:i,
  ...(phase === 'confirmed' ? {level:'E3',outcome:'confirmed_applied'} : {}),
  ...(phase === 'observed' ? {level:'E3'} : {}),
}));
const describe = input => describeDraftEvents(scope,input);

function afterAttempt(...tail) {
  return [...events.slice(0,4),...tail].map((event,i)=>({...scope,...event,seq:i+1,elapsedMs:i}));
}

test('an explicit pre-click refusal can follow a takeover but cannot clear it',()=>{
  for(const prefix of [[],[{phase:'yielded',reason:'HUMAN_INTERVENTION'}]]) {
    const rows=afterAttempt(...prefix,{phase:'prevented',reason:'TARGET_MOVED'});
    const facts=describe(rows);
    assert.equal(facts.gap,false);
    assert.equal(facts.yielded,prefix.length>0);
    assert.equal(facts.active,false);
    assert.equal(facts.dispatch,'not_dispatched');
    assert.equal(facts.outcome,'not_dispatched');
  }
});

test('a late refusal cannot erase a weak observation or a previously confirmed receipt',()=>{
  const observed={phase:'observed',level:'E3'};
  for(const evidence of [
    ...['E0','E1','E2'].map(level=>[{phase:'observed',level,reason:'RECEIPT_MISSING'}]),
    [observed],
    ...['confirmed_applied','confirmed_not_applied'].map(outcome=>[observed,{phase:'confirmed',level:'E3',outcome}]),
  ]) {
    const prior=describe(afterAttempt(...evidence));
    assert.equal(prior.gap,false);
    assert.equal(prior.outcome,evidence[1]?.outcome ?? 'unknown');
    for(const takeover of [[],[{phase:'yielded'}]]) {
      const rows=afterAttempt(...evidence,...takeover,{phase:'prevented'});
      const facts=describe(rows);
      assert.equal(facts.gap,true,JSON.stringify(evidence));
      assert.equal(facts.outcome,'unknown');
      assert.equal(facts.dispatch,'possibly_dispatched');
      assert.equal(facts.yielded,takeover.length>0);
      assert.equal(facts.active,false);
      assert.deepEqual(describe([...rows.toReversed(),...rows]),facts);
    }
  }
});

test('conflicting events cannot downgrade an already accepted input',()=>{
  for(const suffix of [['prevented'],['attempted'],['attempted','prevented'],['reconciling']]) {
    const facts=describe(afterAttempt({phase:'accepted'},...suffix.map(phase=>({phase}))));
    assert.equal(facts.gap,true);
    assert.equal(facts.outcome,'unknown');
    assert.equal(facts.dispatch,'accepted');
    assert.equal(facts.active,false);
  }
});

test('read-only events keep takeover and late confirmation separate, ignoring duplicates and stale scopes', () => {
  const receipt = describe(events);
  assert.equal(receipt.yielded,true);
  assert.equal(receipt.outcome,'confirmed_applied');
  assert.equal(receipt.released,true);
  assert.equal(receipt.active,false);
  assert.equal(receipt.gap,false);
  assert.deepEqual(describe([...events].reverse().concat(events, [{...events[1],epoch:'old',phase:'expired'}])),receipt);
  assert.equal(describe(events.slice(0,3)).outcome,'not_dispatched');
  assert.equal(describe(events.slice(0,4)).outcome,'unknown');
  assert.equal(describe(events.slice(0,6)).dispatch,'accepted');
  assert.equal(describe(events.filter(e=>e.phase!=='confirmed').slice(0,-1)).outcome,'unknown');
  assert.equal(Object.isFrozen(receipt),true);
  assert.equal(describe([...events.slice(0,-1),{...events.at(-1),phase:'expired'}]).outcome,'confirmed_applied');
});

test('gaps, expired epochs, tampered or weak claims and malformed transitions never imply completion or admission', () => {
  for (const input of [[],events.slice(1),events.filter(e=>e.seq!==4),events.map(e=>({...e,epoch:'expired'})),
    events.map(e=>e.phase==='confirmed'?{...e,level:'E1'}:e),events.map(e=>e.seq===3?{...e,phase:'yielded'}:e),
    [...events,{...events[2],phase:'gap'}],[...events,{...events[7],seq:10}],events.map(e=>e.seq===8?{...e,elapsedMs:-2}:e),
    [...events.slice(0,-1),{...events.at(-1),phase:'blocked',reason:'CONFLICTING_PROOF'}],Array(97).fill(events[0])]) {
    const result = describe(input);
    assert.equal(result.gap,true); assert.equal(result.outcome,'unknown'); assert.equal(result.active,false);
  }
});

test('a dispute on a previous operation can block a new intent without implying it dispatched',()=>{
  const stopped=describe([...events.slice(0,2),{...events[2],phase:'blocked',reason:'CONFLICTING_PROOF'}]);
  assert.equal(stopped.dispatch,'not_dispatched');
  assert.equal(stopped.outcome,'not_dispatched');
  assert.equal(stopped.active,false);
  assert.equal(stopped.gap,false);
});


test('an old delivery stays historical after its display window and cannot reset the observation clock',()=>{
  const fresh=events.slice(0,3).map(e=>e.phase==='proposed'?{...e,ttlMs:30000,expiresAt:100000}:e);
  assert.equal(describeDraftEvents(scope,fresh,99999).active,true);
  for(const now of [100000,100001,69999,NaN]) assert.equal(describeDraftEvents(scope,fresh,now).active,false);
  assert.equal(describeDraftEvents(scope,fresh.slice(0,1),90000).active,false);
  assert.equal(describeDraftEvents(scope,events.slice(0,3)).active,false);
  assert.equal(describeDraftEvents(scope,[...fresh,...events.slice(3)],100000).outcome,'confirmed_applied');
});

test('an unrelated or missing observation cannot be used to confirm, an explicit decline never implies a save',()=>{
  for(const observation of [{reason:'RECEIPT_MISSING'}, {reason:'RECEIPT_MISMATCH'}, {level:'E2'}]) {
    const altered=events.map(e=>e.phase==='observed'?{...e,...observation}:e);
    assert.equal(describe(altered).outcome,'unknown');
    assert.equal(describe(altered).gap,true);
  }
  const refused=events.map(e=>e.phase==='confirmed'?{...e,outcome:'confirmed_not_applied'}:e);
  assert.equal(describe(refused).outcome,'confirmed_not_applied');
});

test('expiry and gaps cannot create a new confirmation or reuse a detached observation',()=>{
  const timed=events.map(e=>e.phase==='proposed'?{...e,ttlMs:4,expiresAt:1004}:e);
  const split=[...events.slice(0,7),{...events[4],seq:8,elapsedMs:6},
    ...events.slice(7).map(e=>({...e,seq:e.seq+1}))];
  for (const bad of [timed,split,events.map(e=>e.phase==='yielded'?{...e,phase:'expired'}:e),
    events.map(e=>e.phase==='observed'?{...e,outcome:'confirmed_applied'}:e),
    events.map(e=>e.phase==='accepted'?{...e,level:'E3'}:e)]) {
    const facts=describe(bad);
    assert.equal(facts.outcome,'unknown');assert.equal(facts.gap,true);assert.equal(facts.active,false);
  }
  const old=[...events.slice(0,-1),{...events.at(-1),phase:'expired'}];
  assert.equal(describe(old).outcome,'confirmed_applied');
});
