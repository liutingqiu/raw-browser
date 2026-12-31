// Classify only the minimum data returned by the same-document site adapter.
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
