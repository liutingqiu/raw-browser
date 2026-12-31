// Session-only write-ahead interlock. A lease ends with a caller. An unknown
// save belongs to the resource until a matching site receipt is observed.
// Entries contain no URL, page text, field value, client, or authority to act.
globalThis.RawDraftPending = function draftPending(storage) {
  const name = 'rawDraftPending';
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const hash = /^[0-9a-f]{64}$/;
  const fail = draftReason => Object.assign(new Error(draftReason), {draftReason});
  const unavailable = () => fail('DRAFT_STORAGE_UNCONFIRMED');
  // Each still-verifiable E3 may later receive a contradictory receipt.
  // Leave its slot free until the context is disposed, even at capacity.
  const reviewable = new Set();
  const limit = 128;
  function forget(c) {
    c.disposed = true;
    // A dispute already queued for storage must keep its slot even when
    // the client disconnects before that update finishes.
    if (!c.disputed) reviewable.delete(c.id);
  }
  let tail = Promise.resolve(), last, failed = false;
  async function digest(text) {
    const bytes = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text));
    return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2,'0')).join('');
  }
  async function identify(c) {
    const s = c.spec;
    [c.resource, c.intent] = await Promise.all([
      digest(c.key),
      digest(JSON.stringify([s.origin, s.receiptPath, s.before, s.value, s.activation ?? 'pointer', s.field, s.fieldText, s.button, s.buttonText, s.request, s.receipt,
        ...RawDraftContract.identity.map(k => [s.anchors[k], s.expected[k]])])),
    ]);
  }
  async function load() {
    const stored = (await storage.get(name))[name];
    if (stored === undefined) return [];
    // Validate the whole snapshot before interpreting any absence as permission.
    if (!Array.isArray(stored) || stored.length > limit || !stored.every(row =>
        Array.isArray(row) && row.length === 5 && row.every(x => typeof x === 'string') &&
        hash.test(row[0]) && hash.test(row[1]) && uuid.test(row[2]) && uuid.test(row[3]) &&
        ['pending','disputed'].includes(row[4]))) throw unavailable();
    // A disputed older operation may coexist with a later reservation on
    // this resource. There can still be only one outstanding pending save.
    const pending = stored.filter(row => row[4] === 'pending');
    if (new Set(stored.map(r=>r[3])).size !== stored.length ||
        new Set(pending.map(r=>r[0])).size !== pending.length ||
        new Set(stored.map(r=>r[0] + r[2])).size !== stored.length) throw unavailable();
    return stored;
  }
  function transact(c, action) {
    const operation = tail.then(async () => {
      if (failed || !storage) throw unavailable();
      const rows = await load();
      if (last !== undefined && last !== JSON.stringify(rows)) throw unavailable();
      const resource = rows.filter(row => row[0] === c.resource);
      if (action === 'read' || action === 'reconcile') {
        last = JSON.stringify(rows);
        if (action === 'read') {
          if (!resource.length && rows.length + reviewable.size >= limit) throw fail('DRAFT_RECOVERY_LIMIT');
          return resource[0];
        }
        const matches = resource.filter(row => row[1] === c.intent && (!c.requestedId || row[3] === c.requestedId));
        if (matches.length > 1) throw fail('RECONCILE_AMBIGUOUS');
        return matches[0];
      }
      const id = c.relatedOperationId ?? c.id;
      const index = rows.findIndex(row => row[3] === id);
      const row = rows[index];
      if (row && (row[0] !== c.resource || row[1] !== c.intent || row[2] !== c.siteOp)) throw unavailable();
      if (action === 'reserve') {
        if (resource.length) throw fail('OUTCOME_UNRESOLVED');
        if (rows.length + reviewable.size >= limit) throw fail('DRAFT_RECOVERY_LIMIT');
        rows.push([c.resource,c.intent,c.siteOp,c.id,'pending']);
      } else if (action === 'dispute') {
        // A contradiction closes the resource even if the first answer
        // had already allowed us to retire the earlier reservation.
        if (row) row[4] = 'disputed';
        else if (rows.length < limit) rows.push([c.resource,c.intent,c.siteOp,id,'disputed']);
        else throw unavailable();
        reviewable.delete(id);
      } else if (action === 'retire') {
        if (!row || row[4] !== 'pending') return;
        if (!c.recovery && !c.disposed && c.dispatch !== 'not_dispatched') reviewable.add(id);
        rows.splice(index,1);
      } else throw unavailable();
      await storage.set({[name]:rows});
      last = JSON.stringify(rows);
      if (last !== JSON.stringify(await load())) throw unavailable();
    });
    // A timed out Chrome write can still take effect. Never race it with a
    // later write or release a pending operation on an unconfirmed update.
    tail = operation.catch(()=>{});
    let timer;
    const timeout = new Promise((_,reject) => { timer = setTimeout(()=>reject(unavailable()),1500); });
    return Promise.race([operation,timeout]).catch(error => {
      if (['OUTCOME_UNRESOLVED','DRAFT_RECOVERY_LIMIT','RECONCILE_AMBIGUOUS'].includes(error?.draftReason)) throw error;
      failed = true;
      throw unavailable();
    }).finally(()=>clearTimeout(timer));
  }
  return { identify, transact, forget, healthy:() => !failed };
};
