// Site adapter v1. A GET endpoint must be documented by the caller as a
// read-only per-operation receipt. Merely seeing a success label is insufficient.
globalThis.RawDraftLookup = async function draftLookup({ spec, operationId, ttlMs, watchId, preflight }) {
  const unavailable = {state:'unavailable'};
  if (location.origin !== spec.origin || !/^[a-f0-9-]{36}$/i.test(operationId)) return unavailable;
  // Only a live pre-dispatch watch may request a fresh baseline. Evidence
  // for an already issued save remains readable after yielding or release.
  if (preflight) {
    const watch = globalThis.__rawDraftWatches?.get(watchId);
    if (watch?.intervened) return {state:'unavailable',intervened:true};
    if (!watch || watch.drifted || performance.now() >= watch.until) return unavailable;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(1500,ttlMs));
  try {
    const response = await fetch(spec.origin + spec.receiptPath + operationId, {
      method:'GET', cache:'no-store', mode:'same-origin', redirect:'error', credentials:'same-origin',
      referrerPolicy:'no-referrer', signal:controller.signal,
    });
    if (![200,404].includes(response.status) || response.redirected || Number(response.headers.get('Age')) > 0 ||
        !/^application\/json(?:\s*;|$)/i.test(response.headers.get('Content-Type') || '') ||
        Number(response.headers.get('Content-Length')) > 8192 || !response.body) return unavailable;
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8',{fatal:true});
    let size = 0, text = '';
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 8192) { void reader.cancel().catch(()=>{}); return unavailable; }
      text += decoder.decode(value,{stream:true});
    }
    const value = JSON.parse(text + decoder.decode());
    if (!value || Array.isArray(value) || typeof value !== 'object') return unavailable;
    // A paired site can expose a fresh version even when no operation receipt
    // is available. This observation cannot by itself confirm causation.
    const read = selector => {
      const nodes = document.querySelectorAll(selector);
      return nodes.length === 1 ? nodes[0] : null;
    };
    const same = Object.keys(spec.expected).every(k => k === 'revision' || read(spec.anchors[k])?.innerText?.trim() === spec.expected[k]);
    const revision = read(spec.anchors.revision)?.innerText?.trim();
    const observed = same && read(spec.field)?.value === spec.value ?
      (revision === String(Number(spec.expected.revision)+1) ? 'changed' : 'present') : 'none';
    const intervened = globalThis.__rawDraftWatches?.get(watchId)?.intervened === true;
    if (response.status === 404) return value.status === 'missing' && Object.keys(value).length === 1 ? {state:'absent',observed,intervened} : unavailable;
    const receipt = {};
    for (const key of [...Object.keys(spec.expected),'operationId','value','previousRevision','status']) {
      if (typeof value[key] !== 'string' || value[key].length > 160) return unavailable;
      receipt[key] = value[key];
    }
    if (typeof value.applied !== 'boolean') return unavailable;
    receipt.applied = value.applied;
    return {state:'found',receipt,observed,intervened};
  } catch { return unavailable; }
  finally { clearTimeout(timer); controller.abort(); }
};

globalThis.RawDraftProof = Object.freeze({
  classify(spec, operationId, proof) {
    const r = proof?.receipt;
    const expected = spec.expected;
    const match = proof?.state === 'found' && r && r.operationId === operationId && r.value === spec.value &&
      r.previousRevision === expected.revision && Object.keys(expected).every(k => k === 'revision' || r[k] === expected[k]);
    if (match && r.status === 'applied' && r.applied === true && r.revision === String(Number(expected.revision)+1)) {
      return {outcome:'confirmed_applied',level:'E3'};
    }
    if (match && r.status === 'rejected' && r.applied === false && r.revision === expected.revision) {
      return {outcome:'confirmed_not_applied',level:'E3'};
    }
    return {outcome:'unknown',level:proof?.observed === 'changed' ? 'E2' : proof?.observed === 'present' ? 'E1' : 'E0',
      reason:proof?.state === 'found' ? 'RECEIPT_MISMATCH' : proof?.state === 'absent' ? 'RECEIPT_MISSING' : 'PROOF_UNAVAILABLE'};
  },
});
