/** Offline V1 regression matrix for fb34b91. Load only the three pinned
 * copies of this pure module. No page, host, client or write handle. */
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

assert.equal(process.argv.length,3,'pass the private evidence batch directory');
const project=async(file,digest)=>{
  assert.equal(createHash('sha256').update(readFileSync(file)).digest('hex'),digest,'unexpected module revision');
  return (await import(pathToFileURL(file))).describeDraftEvents;
};
const root=resolve(import.meta.dirname,'../..');
const compiled='fbaf9445ff3993da9586b9e23c00e6466c823272d02f49a29ec3414d424ae1ff';
const source=await project(resolve(root,'src/managed-draft.ts'),'a090a5fe6bc090e5a02dc47368a73f3d0ed732863cdb51f5361a69900d5c029b');
const built=await project(resolve(root,'dist/managed-draft.js'),compiled);
const unpacked=await project(resolve(process.argv[2],'candidate-fb34b91/checked/package/dist/managed-draft.js'),compiled);

const scope={operationId:'test-op',epoch:'test-epoch'};
const sequence=steps=>steps.map((token,i)=>{
  const [phase,level]=token.split(':');
  return {...scope,seq:i+1,elapsedMs:i,phase,...(level?{level}:{}),
    ...(phase==='confirmed'?{level:'E3',outcome:'confirmed_applied'}:{}),
    ...(phase==='proposed'?{ttlMs:30000,expiresAt:90000}:{})};
});
const steps=['proposed','reconciling','bound','prepared','attempted','prevented','accepted',
  'observed:E0','observed:E1','observed:E2','observed:E3','confirmed','yielded','blocked','expired','gap','released'];
const between=[[],...steps.map(x=>[x]),...steps.flatMap(x=>steps.map(y=>[x,y]))];
const prefixes=[['accepted'],['observed:E0'],['observed:E1'],['observed:E2'],['observed:E3'],
  ['observed:E3','confirmed'],['yielded','accepted','observed:E3','confirmed']];
let tested=0;
for (const prefix of prefixes) for (const suffix of between) {
  const events=sequence(['proposed','bound','prepared','attempted',...prefix,...suffix,'prevented']);
  const facts=source(scope,events,61000);
  assert.equal(facts.active,false);
  assert.equal(facts.gap,true);
  assert.equal(facts.outcome,'unknown');
  assert.notEqual(facts.dispatch,'not_dispatched');
  if (prefix.includes('accepted')) assert.equal(facts.dispatch,'accepted');
  for (const describe of [source,built,unpacked]) {
    const mixed=events.toReversed().concat(events,events.map(e=>({...e,epoch:'stale'})));
    assert.deepEqual(describe(scope,mixed,61000),facts);
  }
  tested++;
}
assert.equal(tested,2149);
console.log({prefixes:prefixes.length,between:between.length,traces:tested,distributions:3,projections:tested*3});
