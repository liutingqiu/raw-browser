/** Recompute the Linux paired results from numeric samples only. No package or
 * browser code is loaded. A warmup is never one of the 300 published pairs. */
import assert from 'node:assert/strict';

const metrics = { read:'read', fence:'capture', save:'save', local:'local' };
const duration = n => Number.isFinite(n) && n >= 0;

function ranks(values) {
  const ordered = [...values].sort((a,b) => a-b);
  const n = ordered.length;
  // This batch uses 100 or 300 samples. Both ranks are exact integers.
  const at = rank => Number(ordered[rank-1].toFixed(4));
  return { n, p50:at(n/2), p95:at(95*n/100), max:at(n) };
}

function summarize(pairs) {
  const baseline=[], managed=[], difference=[];
  for (const pair of pairs) {
    assert.ok(Array.isArray(pair) && pair.length===2 && pair.every(duration),'invalid paired sample');
    baseline.push(pair[0]);
    managed.push(pair[1]);
    difference.push(pair[1]-pair[0]);
  }
  return { baseline:ranks(baseline), managed:ranks(managed), difference:ranks(difference) };
}

export function auditMeasurement(mode, lines, build) {
  assert.ok(['static','redraw','hidden'].includes(mode));
  let cursor=0;
  function take(prefix) {
    const line=lines[cursor++];
    assert.ok(line?.startsWith(prefix),mode+' missing or out of order '+prefix);
    return JSON.parse(line.slice(prefix.length));
  }
  assert.deepEqual(take('Draft build '),build);
  const measured={};
  for (const [name,label] of Object.entries(metrics)) {
    const batches=[], all=[];
    for (const n of [1,2,3]) {
      const pairs=take('Draft samples '+label+' '+n+' ');
      assert.equal(pairs.length,100);
      const stats=summarize(pairs);
      assert.deepEqual(take('Draft pairs '+label+' '+n+' '),stats);
      batches.push(stats);
      all.push(...pairs);
    }
    measured[name]={batches,...summarize(all)};
  }
  const data=take('Draft cost result ');
  assert.equal(cursor,lines.length,'unexpected extra measurement output');
  assert.equal(data.mode,mode);
  const visible=mode!=='hidden';
  assert.deepEqual(data.about,{viewport:[1050,737],visibility:visible?'visible':'hidden',focused:visible,elements:15,same:true});
  assert.equal(data.keyboardTrusted,visible);
  assert.ok(Number.isSafeInteger(data.frames) && data.frames>=0);
  assert.equal(data.frames>0,mode==='redraw');
  for (const key of ['browserReadyMs','mcpReadyMs','claimAndLoadMs']) assert.ok(duration(data.cold[key]));
  assert.ok(duration(data.local.loadMs));
  assert.equal(data.local.remainingTimers,0);
  for (const [name,stats] of Object.entries(measured)) {
    const {first,loadMs,remainingTimers,...actual}=data[name];
    assert.ok(duration(first.baseline) && duration(first.managed));
    assert.deepEqual(actual,stats,mode+' '+name+' pooled and batch results');
  }
  const {lookups,...counts}=data.ledger;
  assert.deepEqual(counts,{inputs:1244,attempts:622,changes:622,postings:0});
  // Both arms save. Only the 311 managed saves read two baselines and
  // one to three receipt samples. Pre-save takeover trials do no reads.
  assert.ok(Number.isSafeInteger(lookups) && lookups>=311*3 && lookups<=311*5);
  return data;
}

/** Produce the same tables used in the local decision record. */
export function timingTables(runs) {
  const names={static:'静态',redraw:'重绘',hidden:'隐藏'};
  const first=t=>[t.first.baseline,t.first.managed].join(' / ');
  const dist=t=>[t.p50,t.p95,t.max].join(' / ');
  const row=values=>'| '+values.join(' | ')+' |';
  const table=(labels,entries)=>[row(labels),'|---|'+Array(labels.length-1).fill('---:|').join(''),...entries.map(row)].join('\n');
  const cold=table(['负载','浏览器就绪','MCP 就绪','领页加载','VM 载入','read','fence','save','local'],
    runs.map(r=>[names[r.mode],r.cold.browserReadyMs,r.cold.mcpReadyMs,r.cold.claimAndLoadMs,r.local.loadMs,
      ...Object.keys(metrics).map(m=>first(r[m]))]));
  const summaries=batched=>table(['负载','项目','批次','对数','基线','受管','每对差值'],
    runs.flatMap(r=>Object.keys(metrics).flatMap(m=>(batched?r[m].batches:[r[m]]).map((stats,i)=>
      [names[r.mode],m,batched?i+1:'合并',stats.baseline.n,dist(stats.baseline),dist(stats.managed),dist(stats.difference)]))));
  const ledger=table(['负载','输入','保存请求','实际生效','正式入库','回执查询','夹具重绘'],
    runs.map(({mode,ledger:l,frames})=>[names[mode],l.inputs,l.attempts,l.changes,l.postings,l.lookups,frames]));
  return ['## 启动与首次配对',cold,'## 热态分布',summaries(false),'## 含首次和预热的独立台账',ledger,
    '## 分批复核',summaries(true)].join('\n\n');
}
