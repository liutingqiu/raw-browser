/** Read-only audit of the R0/R1 Linux evidence. Run with the private batch
 * directory. Reports counts, digests and aggregate timings. Never runs a package. */
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {stripTypeScriptTypes} from 'node:module';
import {readTarGz,verifyHostArchive,verifyPackageArchive} from '../../scripts/verify-release-assets.mjs';
import {auditMeasurement,timingTables} from './audit-measurements.mjs';

const root=resolve(import.meta.dirname,'../..');
const id='fb34b91a93dc27ffc217509d0399f1502f2a5e6d';
const stage='candidate-'+id.slice(0,7);
const plan='74dab57c7def2e0bd82c3131837b02574d473b3c5090030f8550ca59b7a11cfb';
const npm='f4c9262b8a4acab738a11d642f18dbd4738df2a5643e9a9f6b91992903241dee';
const host='750684199b55497d16463e52466703d281462a6c5901ca1c2b270607d6fc543c';
const binary='b5a34c1c3c614db81982f815e562f0e824378734e12dd33c5bf9bae3a19b73d9';
const previous='01922ad4f040500c94c08829693b81c7b64c83a88d4130d76b28859c12f45c8d';
const pinnedLogs={
  node:'fe69d99c53a3e8baf321a593064fa1fe5571994230992211dd13a9d3f6ca34e2',
  human:'878eb98a7331d8215d4fc8448f56ec544dcee192eb8a1fe0fc3fe29294929e44',
  source:'c4719bce6e1ff83703c144d83472d66b680200046851c991b56075a63d06adae',
  gate:'b0ad61996a1bf1615489857f47879dc64f3ec3fe91ad7c43f5eda232c249be79',
  mixed:'ddd2de4b3720f3ea5384165891269c1998d47d5a77cb5c4814cca520ddd87f79',
  measure:'55f8428863e5285937c5df9327521cf65a07999a7329fe4f7f079a6ad6114110',
  matrix:'d443139eb71541f7ba13fa5769e5f06a3b16fa50932f8c831729a0b504b597b1',
};
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const git=(...args)=>execFileSync('git',args,{cwd:root});
const source=path=>git('show',id+':'+path);
const lines=bytes=>bytes.toString('utf8').trim().split(/\r?\n/);
const compile=path=>{
  const raw=source(path);
  if (path.endsWith('.js')) return raw;
  // Reconstruct dist from the candidate's source objects, independent of
  // the current working directory, using the pinned build transformation.
  return Buffer.from(stripTypeScriptTypes(raw.toString('utf8'),{mode:'strip'})
    .replace(/(from\s+["'])(\.[^"']+)\.ts(["'])/g,'$1$2.js$3')
    .replace(/(import\(\s*["'])(\.[^"']+)\.ts(["']\s*\))/g,'$1$2.js$3'));
};
assert.equal(sha(source('research/living-raw/PLAN.zh-CN.md')),plan);
assert.equal(sha(readFileSync(join(import.meta.dirname,'PLAN.zh-CN.md'))),plan);
assert.equal(process.versions.node,'22.23.4','the exact compiler in this batch was Node 22.23.4');
assert.equal(process.argv.length,3,'pass the private evidence batch directory');
const out=resolve(process.argv[2]);
const item=(...parts)=>readFileSync(join(out,...parts));
const log=name=>{
  const bytes=item(stage+'-'+name+'.log');
  assert.equal(sha(bytes),pinnedLogs[name],name+' log differs from the audited batch');
  return lines(bytes);
};
function fileList(...parts) {
  const dir=join(out,...parts);
  return readdirSync(dir,{recursive:true,withFileTypes:true}).filter(e=>!e.isDirectory()).map(e=>{
    assert.ok(e.isFile(),'unexpected link or non-file in staged assets');
    return join(e.parentPath,e.name).slice(dir.length+1);
  }).sort();
}
const pkg=join(out,stage,'raw-browser-0.9.2.tgz');
const native=join(out,stage,'raw-bridge-host-linux-x64.tar.gz');
const matches=(bytes,digest)=>assert.equal(sha(bytes),digest);
matches(readFileSync(pkg),npm);
matches(readFileSync(native),host);
matches(verifyHostArchive(native,'linux-x64'),binary);
matches(item(stage,'native','raw-edge-bridge'),binary);
matches(item(stage,'checked','raw-edge-bridge'),binary);
matches(item('host','raw-edge-bridge'),previous);
assert.equal(verifyPackageArchive(pkg,'0.9.2').files,57);
const sources=lines(git('ls-tree','-r','--name-only',id,'src'));
const compiled=new Map(sources.map(p=>[p.replace(/^src\//,'dist/').replace(/\.ts$/,'.js'),compile(p)]));
assert.equal(compiled.size,8);
const members=readTarGz(readFileSync(pkg));
assert.deepEqual(fileList(stage,'checked'),[...members.keys(),'raw-edge-bridge'].sort());
for (const [member,bytes] of members) {
  const path=member.slice('package/'.length);
  const expected=compiled.get(path) ?? source(path);
  assert.ok(bytes.equals(expected),'packaged content differs from candidate at '+path);
  assert.ok(bytes.equals(item(stage,'checked',member)),'measurement copy differs from archive at '+path);
  compiled.delete(path);
}
assert.equal(compiled.size,0);
const old=lines(git('ls-tree','-r','--name-only','d36af94','edge-bridge/extension'));
assert.equal(old.length,10);
assert.deepEqual(fileList('compat'),old);
for (const path of old) assert.ok(item('compat',path).equals(git('show','d36af94:'+path)));

const build=(distribution,mix='newhost-newext')=>({
  distribution,
  runtime:sha(members.get('package/dist/managed-draft.js')),
  extension:sha(mix.endsWith('oldext') ? item('compat','edge-bridge/extension/bridge-core.js') :
    members.get('package/edge-bridge/extension/bridge-core.js')),
  host:mix.startsWith('oldhost') ? previous : binary,
});

const rowStartingWith=(rows,prefix)=>{
  const found=rows.filter(row=>row.startsWith(prefix));
  assert.equal(found.length,1,'expected exactly one '+prefix);
  return found[0];
};
const one=(rows,prefix)=>rowStartingWith(rows,prefix).slice(prefix.length);
function suite(lines,pass,skip=0) {
  for (const [key,n] of Object.entries({tests:pass+skip,pass,skipped:skip,fail:0,cancelled:0,todo:0})) {
    assert.equal(one(lines,'# '+key+' '),String(n));
  }
}
const node=log('node');assert.equal(node[0],id);suite(node,522,4);
assert.deepEqual(node.slice(1,5).map(s=>s.trim()),['v22.23.4','10.9.9','10.0.116','Google Chrome 159.0.8154.112']);
assert.equal(node.at(-1),'Candidate node gates complete');
assert.ok(node.includes('versions agree on 0.9.2'));
assert.equal(node.filter(line=>line.includes('# SKIP') && line.includes('Windows')).length,4);
for (const name of ['a late refusal','conflicting events','pooled draft steps','direct draft steps','measurement samples']) {
  assert.ok(node.some(l=>l.startsWith('ok ') && l.includes(' - '+name)),name);
}
const human=log('human');suite(human,9);
assert.equal(human.at(-1),'Candidate human gates complete');
assert.ok(human.includes('{ biographies: 19, replayed: 95, added: 0 }'));
const auditStart=human.indexOf('{');
assert.ok(auditStart>0);
const study=JSON.parse(human.slice(auditStart,human.indexOf('}',auditStart)+1).join('\n'));
assert.deepEqual([study.people,study.parts,study.initial,study.days,study.memories,study.verifiedAfterWrite],[19,95,150,570,720,1]);
assert.deepEqual(study.mentions,['U04-M018','U05-M020','U08-M018','U11-M017','U14-M022','U16-M016','U17-M018']);
const sessions=item(stage+'-sessions.json');
matches(sessions,'cc341ffda4b645fe25912d9668b1aaf520c3b3f9b8a9b87146438aa2eac176c3');
assert.deepEqual(JSON.parse(sessions),{model:'ccs-default/agy-tui/gemini-helium',effort:'high',unique:19,
  verified:true,turns:93,prompts:95,commands:146,nonzero:14,lastSuccess:true});

function gates(kind,distribution) {
  const rows=log(kind);
  assert.equal(rows.at(-1),'Candidate '+(kind==='gate'?'archive':'source')+' gates complete');
  assert.deepEqual(JSON.parse(one(rows,'Draft build ')),build(distribution));
  assert.deepEqual(rows.filter(row=>row.startsWith('Late refusal replay OK ')),[
    'Late refusal replay OK confirmed_applied','Late refusal replay OK unknown']);
  if (kind==='gate') {
    suite(rows,1);
    assert.ok(rows[0].startsWith(npm+'  ') && rows[1].startsWith(host+'  '));
  } else assert.ok(rows.some(row=>row.startsWith(binary+'  ')));
  for(const expected of ['bridge host smoke passed','browser cancellation passed','browser timeout isolation passed',
    'Direct Chrome runtime '+distribution,'Passive event replays OK 188']) assert.ok(rows.includes(expected),expected);
  const start=rows.indexOf('  "platform": "linux",')-1;
  assert.ok(start>0);
  const page=JSON.parse(rows.slice(start,rows.indexOf('}',start)+1).join('\n'));
  assert.equal(page.package,distribution);assert.equal(page.passed,15);assert.equal(page.checks.length,15);
  assert.ok(page.checks.every(c=>c.passed===true));
  const legacy=JSON.parse(one(rows,'Legacy draft postcondition control '));
  assert.deepEqual(legacy.map(x=>x.branch),['normal','manual','switch','lost','reset']);
  assert.ok(legacy.every(x=>x.changes===1 && x.condition===true));
  assert.deepEqual(legacy.filter(x=>!x.requestedValue).map(x=>x.branch),['manual','switch']);
  assert.deepEqual(legacy.filter(x=>!x.requestedStore).map(x=>x.branch),['switch']);
  assert.deepEqual(legacy.map(x=>x.requests),[1,1,1,1,kind==='source'?2:1]);
  const result=JSON.parse(rowStartingWith(rows,'{"ok":true,"chain":'));
  assert.equal(result.package,distribution);assert.equal(result.profiles,2);assert.equal(result.agents,4);
  const reported=rows.filter(s=>s.startsWith('Managed draft OK ')).map(s=>s.slice('Managed draft OK '.length).replace(/ \d+ms$/,''));
  assert.deepEqual(result.draftChecks,reported);assert.equal(new Set(reported).size,27);
  assert.equal(result.recipes.length,6);assert.equal(result.checks.length,15);
  assert.ok(result.checks.includes('real installer upgrade/rollback') && result.checks.includes('human tabs preserved'));
  assert.deepEqual(result.routes,[['direct','ready','confirmed_applied'],
    ['subprocess','PAGE_METHOD_UNSUPPORTED','read-only'],['external','PAGE_METHOD_UNSUPPORTED','read-only']]);
  assert.deepEqual(JSON.parse(one(rows,'Managed draft worker recovery OK ')),
    {changedWorker:true,changedHost:true,stored:1,reissued:0,late:'E3',corruptStorage:'blocked'});
  return [page.checks.map(c=>c.name),result.draftChecks,result.routes,result.recipes,result.checks];
}
const sourceChecks=gates('source','checkout');
assert.deepEqual(sourceChecks,gates('gate','unpacked'));
const mixed=log('mixed');
assert.equal(mixed.at(-1),'Candidate mixed gates complete');
const labels=['source','unpacked'].flatMap(origin=>['oldhost-oldext','oldhost-newext','newhost-oldext'].map(m=>'MIX '+origin+' '+m));
assert.deepEqual(mixed.filter(l=>l.startsWith('MIX ')),labels);
for (const label of labels) {
  const [,origin,mix]=label.split(' ');
  const actual=mixed[mixed.indexOf(label)+1];
  assert.ok(actual.startsWith('Draft build '));
  assert.deepEqual(JSON.parse(actual.slice('Draft build '.length)),build(origin==='source'?'checkout':'unpacked',mix));
}
const routes=mixed.filter(l=>l.startsWith('{')).map(l=>JSON.parse(l));
assert.equal(routes.length,6);
for (const run of routes) {
  assert.ok(run.ok && run.compatibilityOnly);
  assert.deepEqual(run.routes,['direct','bundled','subprocess','external'].map((path,i)=>
    [path,i<2?'CAPABILITY_UNSUPPORTED':'PAGE_METHOD_UNSUPPORTED','read-only']));
}

const measurements=log('measure');
const matrix=log('matrix');
assert.ok(matrix.includes('  traces: 2149,') && matrix.includes('  projections: 6447'));
const modes=['static','redraw','hidden'];
const runs=modes.map((mode,i)=>{
  const bytes=item('cost-'+mode+'-'+stage+'.log');
  assert.deepEqual(measurements.slice(3*i,3*i+3),[
    'Starting '+mode+' using the verified package','Completed '+mode,sha(bytes)]);
  return auditMeasurement(mode,lines(bytes),build('unpacked'));
});
assert.deepEqual(measurements.slice(9),['Candidate measurement gates complete']);
const report=readFileSync(join(import.meta.dirname,'MEASUREMENTS-FINAL.zh-CN.md'),'utf8');
assert.ok(report.includes(timingTables(runs)),'published timing tables differ from the recomputed batch');
const [page,managed,,workflows,infrastructure]=sourceChecks;
console.log(JSON.stringify({id,plan,npm,host,binary,files:members.size,
  passed:Number(one(node,'# pass ')),windowsSkipped:Number(one(node,'# skipped ')),
  perDistribution:{page:page.length,managed:managed.length,replays:188,lateRefusals:4,
    workflows:workflows.length,infrastructure:infrastructure.length},
  mixedRoutes:routes.flatMap(r=>r.routes).length,offlineTraces:2149,people:study.people,days:study.days,memories:study.memories,
  paired:runs.map(r=>({mode:r.mode,saveDeltaMs:r.save.difference,captureMs:r.fence.managed,ledger:r.ledger}))}));
