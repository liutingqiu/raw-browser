// Session-only write-ahead interlock. A lease ends with a caller. An unknown
// save belongs to the resource until a matching site receipt is observed.
// Entries contain no URL, page text, field value, client, or authority to act.
globalThis.RawDraftPending = function draftPending(storage) {
  const name = 'rawDraftPending';
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const hash = /^[0-9a-f]{64}$/;
  const fail = draftReason => Object.assign(new Error(draftReason), {draftReason});
  const unavailable = () => fail('DRAFT_STORAGE_UNCONFIRMED');
  let tail = Promise.resolve(), last, failed = false;
  async function digest(text) {
    const bytes = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text));
    return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2,'0')).join('');
  }
  async function identify(c) {
    const s = c.spec;
    [c.resource, c.intent] = await Promise.all([
      digest(c.key),
      digest(JSON.stringify([s.origin, s.receiptPath, s.before, s.value, s.activation ?? 'pointer', s.field, s.button, s.request, s.receipt,
        ...RawDraftContract.identity.map(k => [s.anchors[k], s.expected[k]])])),
    ]);
  }
  async function load() {
    const stored = (await storage.get(name))[name];
    if (stored === undefined) return [];
    // Validate the whole snapshot before interpreting any absence as permission.
    if (!Array.isArray(stored) || stored.length > 128 || !stored.every(row =>
        Array.isArray(row) && row.length === 5 && row.every(x => typeof x === 'string') &&
        hash.test(row[0]) && hash.test(row[1]) && uuid.test(row[2]) && uuid.test(row[3]) &&
        ['pending','disputed'].includes(row[4])) || new Set(stored.map(r=>r[0])).size !== stored.length) throw unavailable();
    return stored;
  }
  function transact(c, action) {
    const operation = tail.then(async () => {
      if (failed || !storage) throw unavailable();
      const rows = await load();
      if (last !== undefined && last !== JSON.stringify(rows)) throw unavailable();
      const index = rows.findIndex(row => row[0] === c.resource);
      const row = rows[index];
      if (action === 'read') {
        last = JSON.stringify(rows);
        return row;
      }
      if (action === 'reserve') {
        if (row) throw fail('OUTCOME_UNRESOLVED');
        if (rows.length >= 128) throw fail('DRAFT_RECOVERY_LIMIT');
        rows.push([c.resource,c.intent,c.siteOp,c.id,'pending']);
      } else if (action === 'dispute') {
        // A contradiction closes the resource even if the first answer
        // had already allowed us to retire the earlier reservation.
        if (row) row[4] = 'disputed';
        else if (rows.length < 128) rows.push([c.resource,c.intent,c.siteOp,c.id,'disputed']);
        else throw unavailable();
      } else if (action === 'retire') {
        if (!row || row[3] !== (c.relatedOperationId ?? c.id) || row[4] !== 'pending') return;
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
      if (['OUTCOME_UNRESOLVED','DRAFT_RECOVERY_LIMIT'].includes(error?.draftReason)) throw error;
      failed = true;
      throw unavailable();
    }).finally(()=>clearTimeout(timer));
  }
  return { identify, transact, healthy:() => !failed };
};
