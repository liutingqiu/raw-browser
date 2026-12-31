import test from 'node:test';
import assert from 'node:assert/strict';
import {paired} from '../test-support/draft-measure.mjs';

test('measurement samples preserve full pairs, exclude warmups and rank signed deltas before rounding',async()=>{
  const order=[],printed=[],checkpoints=[];
  const result=await paired('fixture',managed=>{
    const pair=Math.floor(order.length/2)-11;
    order.push(managed);
    if (pair<0) return managed?888:999;
    return managed ? 300.000051-pair : pair+1.000049;
  },()=>checkpoints.push(order.length),(...args)=>printed.push(args));
  assert.deepEqual(result.first,{baseline:999,managed:888});
  assert.deepEqual(checkpoints,[222,422,622]);
  assert.equal(printed.length,6);
  for(let batch=0;batch<3;batch++) {
    const sample=printed[2*batch];
    assert.deepEqual(sample.slice(0,3),['Draft samples','fixture',batch+1]);
    const pairs=JSON.parse(sample[3]);
    assert.equal(pairs.length,100);
    for(let i=0;i<100;i++) {
      const pair=batch*100+i, reverse=(batch+i)%2===1;
      assert.deepEqual(order.slice(22+2*pair,24+2*pair),[reverse,!reverse]);
      assert.deepEqual(pairs[i],[pair+1.000049,300.000051-pair]);
    }
    assert.deepEqual(JSON.parse(printed[2*batch+1][3]),result.batches[batch]);
  }
  assert.deepEqual(result.difference,{n:300,p50:-1,p95:269,max:299});
});
