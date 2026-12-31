// One instance per extension executor. Tokens are scoped to the actual client
// object, debugger generation and document, never to a caller-supplied label.
(function installDraftControl(root) {
  function create({ chromeApi, assertLive, command, trackEdit }) {
    const contexts = new Map(), leases = new Map(), spent = new Map();
    const journal = root.RawDraftPending(chromeApi.storage?.session);
    const disputes = new Set(), recovering = new Set();
    const now = () => performance.now();
    const token = () => crypto.randomUUID();
    // On Linux the monotonic clock may stop advancing during suspend. Wall
    // time may shorten a grant but can never lengthen its monotonic deadline.
    const expired = c => now() >= c.until || Date.now() >= c.wallEnd || Date.now() < c.wallStart;
    function bounded(promise, ms, reason) {
      let timer;
      const limit = new Promise((_,reject) => { timer = setTimeout(()=>reject(fault(reason)),Math.max(1,ms)); });
      return Promise.race([promise,limit]).finally(()=>clearTimeout(timer));
    }
    const epoch = token();
    let fence = 0;
    const fault = reason => Object.assign(new Error(reason), { draftReason:reason });
    const event = (c,phase,reason,level) => {
      if (c.events.length >= 48) return;
      if (c.events.length === 47 && phase !== 'released') { phase='gap'; reason='EVENT_LIMIT'; }
      c.events.push({operationId:c.id, epoch, seq:c.events.length+1, phase,
        ...(phase === 'proposed' ? {ttlMs:c.wallEnd-c.wallStart,expiresAt:c.wallEnd} : {}),
        ...(phase === 'confirmed' ? {outcome:c.outcome, level:c.level} : {}),
        ...(phase === 'observed' ? {level} : {}),
        elapsedMs:Math.max(0,Math.round(now()-c.start)), ...(reason ? {reason} : {})});
    };
    function result(c) {
      return {version:1, operationId:c.id, epoch, ...(contexts.has(c.handle) ? {contextId:c.handle} : {}),
        ...(c.relatedOperationId ? {relatedOperationId:c.relatedOperationId} : {}),
        identity:c.identity, control:c.control, cleanup:c.cleanup, draft:c.draft, dispatch:c.dispatch,
        outcome:c.outcome, verification:{level:c.level, preExisting:c.preExisting, required:'E3'},
        ...(c.reason ? {reason:c.reason} : {}), ...(c.skipped ? {alreadySatisfied:true} : {}),
        events:c.events.slice()};
    }
    function relinquish(c) {
      if (leases.get(c.key) === c && !c.pending) leases.delete(c.key);
    }
    // A timed-out debugger call may still settle later. Keep its business
    // lease fenced until the underlying browser promise has actually settled.
    function retain(c, pending) {
      c.pending++;
      const settled = () => {
        c.pending--;
        if (!c.busy && (c.revoked || c.dispatch !== 'not_dispatched')) relinquish(c);
      };
      pending.then(settled, settled);
    }
    function block(c,reason) {
      if (c.revoked && c.reason === reason) return;
      c.revoked = true;
      const yielded = ['CONTROL_PAUSED','HUMAN_INTERVENTION'].includes(reason);
      if (c.control !== 'yielded') c.control = yielded ? 'yielded' : 'blocked';
      if (c.control !== 'yielded' || !c.reason || reason === 'CONFLICTING_PROOF' || yielded) c.reason = reason;
      event(c, reason === 'EXPIRED' ? 'expired' : yielded ? 'yielded' : 'blocked', reason);
      if (!c.busy && c.dispatch === 'not_dispatched') relinquish(c);
    }
    function dropWatch(c) {
      if (!c.documentId || c.cleanup === 'confirmed' || c.cleanup === 'not_required') return Promise.resolve(true);
      if (c.clearing) return c.clearing;
      // The short acknowledgement only concerns this watch in this document.
      // No deferred clear can affect a replacement watch or a new document.
      c.clearing = script(c, 'clear').then(answer => {
        if (answer.ok !== true || answer.cleared !== true) throw fault('CLEANUP_UNCONFIRMED');
        c.cleanup = 'confirmed';
        if (answer.intervened && c.control !== 'yielded') block(c,'HUMAN_INTERVENTION');
        else if (answer.incomplete && !c.revoked && c.dispatch !== 'not_dispatched') block(c,'INPUT_ATTRIBUTION_UNCERTAIN');
        return true;
      }).catch(() => {
        c.cleanup = 'unconfirmed';
        block(c,'CLEANUP_UNCONFIRMED');
        return false;
      }).finally(()=>{ c.clearing = undefined; });
      return c.clearing;
    }
    function dispose(c) {
      c.revoked = true;
      clearTimeout(c.timer);
      contexts.delete(c.handle);
      journal.forget(c);
      if (c.busy) return;
      relinquish(c);
      dropWatch(c);
    }
    function invalidate(filter, reason, remove = false) {
      for (const c of contexts.values()) if (filter(c)) {
        block(c, reason);
        if (remove) dispose(c);
        else if (!c.busy) dropWatch(c);
      }
    }
    function live(c, signal, writing = false) {
      if (signal?.aborted) throw fault('CANCELLED');
      if (expired(c)) throw fault('EXPIRED');
      if (c.revoked || contexts.get(c.handle) !== c) throw fault(c.reason || 'CONTEXT_REVOKED');
      if (writing && (leases.get(c.key) !== c || !c.fence)) throw fault('LEASE_LOST');
      if (writing && !journal.healthy()) throw fault('DRAFT_STORAGE_UNCONFIRMED');
      if (writing && disputes.has(c.resource)) throw fault('CONFLICTING_PROOF');
      assertLive(c);
    }
    async function script(c, step, data = {}) {
      const target = {tabId:c.tabId, ...(c.documentId ? {documentIds:[c.documentId]} : {frameIds:[0]})};
      const args = step === 'clear' ? {step,watchId:c.watch} : {
        step, spec:c.spec, watchId:c.watch, wallStart:c.wallStart, wallEnd:c.wallEnd,
        ttlMs:Math.max(1,Math.ceil(c.until-now())), ...data,
      };
      const options = { target, world:'ISOLATED', func:root.RawDraftPage, args:[args] };
      const invoke = () => chromeApi.scripting.executeScript(options);
      const editing = step === 'prepare' || step === 'activate';
      const pending = editing ? trackEdit(c, invoke, step) : invoke();
      if (editing) retain(c,pending);
      let output;
      try {
        output = await bounded(pending,step === 'clear' ? 500 : Math.min(args.ttlMs,3000),
          step === 'clear' ? 'CLEANUP_UNCONFIRMED' : 'DRAFT_SCRIPT_TIMEOUT');
      } catch (error) {
        if (step === 'bind') {
          c.cleanup = 'unconfirmed';
          // If the renderer acknowledges a delayed bind after our timeout, use
          // that exact document ID for disposal. No newer context can adopt it.
          void pending.then(rows => {
            const late = rows?.[0];
            if (rows?.length === 1 && late?.frameId === 0 && late.documentId && late.result?.ok) {
              c.documentId = late.documentId;
              return dropWatch(c);
            }
          }).catch(()=>{});
        }
        throw error;
      }
      const [reply] = output;
      if (output.length !== 1 || reply?.frameId !== 0 || !reply.documentId ||
          (c.documentId && c.documentId !== reply.documentId) || !reply.result) throw fault('DOCUMENT_CHANGED');
      c.documentId = reply.documentId;
      if (step === 'bind' && reply.result.ok) c.cleanup = 'active';
      return reply.result;
    }
    function accept(c, sample) {
      c.identity = sample.identity;
      if (sample.ok !== true || sample.identity !== 'matched') throw fault(sample.reason || 'SCOPE_UNKNOWN');
      if (!sample.operationId || (c.siteOp && sample.operationId !== c.siteOp)) throw fault('REQUEST_CHANGED');
      if (!sample.point || !Number.isFinite(sample.point.x) || !Number.isFinite(sample.point.y)) throw fault('TARGET_BLOCKED');
      return sample;
    }
    async function preflight(c, signal) {
      live(c, signal, true);
      const proof = await script(c,'lookup',{operationId:c.siteOp,preflight:true});
      live(c, signal, true);
      if (proof.intervened) throw fault('HUMAN_INTERVENTION');
      if (proof.state === 'scope_changed') throw fault('SCOPE_CHANGED');
      if (proof.state !== 'absent') throw fault(proof.state === 'found' ? 'PREEXISTING_RECEIPT' : 'BASELINE_UNAVAILABLE');
    }
    async function bind(c, signal) {
      live(c,signal);
      const sample = accept(c, await script(c,'bind'));
      live(c,signal);
      c.siteOp = sample.operationId;
      c.siteKey = JSON.stringify([c.spec.origin,c.siteOp]);
      c.preExisting = sample.preExisting === true;
      c.level = 'E1';
      event(c,'bound');
      if (c.preExisting && c.spec.skipIfSatisfied) {
        c.skipped = true;
        block(c,'ALREADY_SATISFIED');
      }
    }
    async function prepare(c, signal) {
      live(c,signal);
      if (c.draft !== 'untouched') throw fault('STEP_INVALID');
      if (leases.has(c.key) || recovering.has(c.key)) throw fault('RESOURCE_BUSY');
      for (const [key, until] of spent) if (until <= now()) spent.delete(key);
      if (spent.has(c.siteKey)) throw fault('REQUEST_SPENT');
      c.fence = ++fence;
      leases.set(c.key, c);
      await journal.identify(c);
      live(c,signal,true);
      const unresolved = await journal.transact(c,'read');
      live(c,signal,true);
      if (unresolved) throw fault('OUTCOME_UNRESOLVED');
      await preflight(c,signal);
      live(c,signal,true);
      c.draft = 'uncertain';
      const sample = await script(c,'prepare');
      if (!sample.ok && !sample.editAttempted) c.draft = 'untouched';
      accept(c,sample);
      c.draft = 'prepared';
      live(c,signal,true);
      c.control = 'ready';
      event(c,'prepared');
    }
    async function reconcile(c, signal) {
      live(c,signal);
      if (leases.has(c.key)) throw fault('RESOURCE_BUSY');
      await journal.identify(c);
      live(c,signal);
      const row = await journal.transact(c,'reconcile');
      live(c,signal);
      if (!row || row[1] !== c.intent) throw fault('RECONCILE_MISMATCH');
      if (leases.has(c.key) || recovering.has(c.key)) throw fault('RESOURCE_BUSY');
      if ([...contexts.values()].some(other => other.id === row[3])) throw fault('USE_ORIGINAL_CONTEXT');
      recovering.add(c.key); c.recovering = true;
      c.siteOp = row[2]; c.relatedOperationId = row[3];
      c.dispatch = 'possibly_dispatched'; c.outcome = 'unknown';
      event(c,'reconciling');
      if (row[4] === 'disputed') throw fault('CONFLICTING_PROOF');
      const sample = await script(c,'reconcile');
      live(c,signal);
      c.identity = sample.identity;
      if (!sample.ok || sample.identity !== 'matched') throw fault(sample.reason || 'SCOPE_UNKNOWN');
      await verify(c,signal);
    }
    async function verify(c,signal,initial = false) {
      if (c.dispatch === 'not_dispatched' || c.scopeLost) return;
      // One click can precede its HTTP request. Probe only an explicitly
      // absent receipt again, within one short monotonic budget. A later
      // caller-initiated verify is a single, independent read.
      const end = Math.min(c.until,now()+(initial ? 750 : 1500));
      let assessment;
      for (const delay of initial ? [0,30,90] : [0]) {
        if (delay) {
          if (now()+delay >= end || c.revoked) break;
          await new Promise(resolve => setTimeout(resolve,delay));
        }
        if (signal?.aborted || expired(c) || now() >= end || !contexts.has(c.handle) || (delay && c.revoked)) break;
        let proof;
        try { proof = await script(c,'lookup',{operationId:c.siteOp,recovery:c.recovery,ttlMs:Math.max(1,Math.ceil(end-now()))}); }
        catch { proof = {state:'unavailable'}; }
        if (signal?.aborted || !contexts.has(c.handle)) return;
        if (expired(c)) { block(c,'EXPIRED'); return; }
        if (proof.state === 'scope_changed') {
          c.scopeLost = true;
          block(c,'SCOPE_CHANGED');
          return;
        }
        if (proof.intervened && c.control !== 'yielded') block(c,'HUMAN_INTERVENTION');
        assessment = root.RawDraftProof.classify(c.spec,c.siteOp,proof);
        event(c,'observed',assessment.reason,assessment.level);
        if (proof.state !== 'absent') break;
      }
      if (expired(c)) { block(c,'EXPIRED'); return; }
      if (!assessment) return;
      if (assessment.level === 'E3') {
        if (c.outcome !== 'unknown' && c.outcome !== assessment.outcome) {
          c.disputed = true;
          c.outcome = 'unknown'; c.level = 'E0';
          block(c,'CONFLICTING_PROOF');
          disputes.add(c.resource);
          await journal.transact(c,'dispute');
        } else if (!c.disputed) {
          c.outcome = assessment.outcome; c.level = 'E3';
          if (!c.revoked) c.reason = undefined;
          event(c,'confirmed');
          await journal.transact(c,'retire');
        }
      } else if (c.outcome === 'unknown' && !c.revoked) {
        c.level = assessment.level; c.reason = assessment.reason;
      }
    }
    async function commit(c,signal) {
      live(c,signal,true);
      if (c.draft !== 'prepared') throw fault('STEP_INVALID');
      const first = accept(c,await script(c,'inspect'));
      live(c,signal,true);
      await preflight(c,signal);
      live(c,signal,true);
      // Reserve before the last observation. Even a worker loss between
      // pressing and receiving the reply must not reopen this resource.
      await journal.transact(c,'reserve');
      c.reserved = true;
      live(c,signal,true);
      // Stability is sampled across a read-only site probe and a frame-sized
      // interval. Nothing is retried after a failed observation.
      await new Promise(resolve => setTimeout(resolve,20));
      live(c,signal,true);
      const last = accept(c,await script(c,'inspect',{point:first.point}));
      live(c,signal,true);
      if (Object.keys(first.point).some(k => last.point[k] !== first.point[k])) throw fault('TARGET_MOVED');
      if (spent.has(c.siteKey)) throw fault('REQUEST_SPENT');
      if (spent.size >= 512) throw fault('REPLAY_WINDOW_FULL');
      // No awaits from the final gate to sending the single selected action.
      // Chrome's focus emulation can leave a hidden document reporting focus.
      spent.set(c.siteKey,now()+60_000);
      c.dispatch = 'possibly_dispatched'; c.outcome = 'unknown'; c.level = 'E0';
      c.control = 'observing'; c.reason = 'DISPATCH_UNCERTAIN'; event(c,'attempted');
      if (c.spec.activation === 'element') {
        const activated = await script(c,'activate',{point:last.point});
        if (activated.ok === false) {
          // The isolated adapter only returns a refusal before button.click().
          c.dispatch='not_dispatched'; c.outcome='not_dispatched'; c.level='E1';
          c.identity=activated.identity;
          event(c,'prevented',activated.reason);
          throw fault(activated.reason || 'CONTROL_UNAVAILABLE');
        }
        if (activated.activated !== true) throw fault('DISPATCH_UNCERTAIN');
        if (activated.intervened) block(c,'HUMAN_INTERVENTION');
      } else {
        const { x, y } = last.point;
        const mouse = (type,buttons) => ({type,buttons,x,y,clickCount:1,button:'left'});
        await command(c,'Input.dispatchMouseEvent',mouse('mousePressed',1));
        // Once down is sent a matching release is the only permitted input.
        await command(c,'Input.dispatchMouseEvent',mouse('mouseReleased',0),undefined,true);
      }
      c.dispatch = 'accepted'; event(c,'accepted');
      if (signal?.aborted) block(c,'CANCELLED');
      if (!signal?.aborted) await verify(c,signal,true);
    }
    async function execute(request, scope, signal) {
      const {step, spec, ttlMs, contextId, relatedOperationId} = root.RawDraftContract.validate(request);
      let c;
      if (step === 'bind' || step === 'reconcile') {
        if (contexts.size >= 128) throw fault('DRAFT_CONTEXT_LIMIT');
        const start = now(), wallStart = Date.now();
        c = { ...scope, spec, recovery:step === 'reconcile', requestedId:relatedOperationId, start, until:start+ttlMs, handle:token(), id:token(), watch:token(), pending:0,
          wallStart, wallEnd:wallStart+ttlMs, cleanup:'not_required',
          key:root.RawDraftContract.resourceKey(spec), identity:'unknown', control:'observing', draft:'untouched',
          dispatch:'not_dispatched', outcome:'not_dispatched', level:'E0', preExisting:false, events:[] };
        c.timer = setTimeout(() => { block(c,'EXPIRED'); dispose(c); },ttlMs);
        c.timer.unref?.();
        contexts.set(c.handle,c);
        event(c,'proposed');
      } else {
        c = contexts.get(contextId);
        if (!c || c.client !== scope.client || c.tabId !== scope.tabId || c.generation !== scope.generation) throw fault('DRAFT_CONTEXT_INVALID');
      }
      if (c.busy) throw fault('DRAFT_IN_PROGRESS');
      if (step === 'release') {
        c.revoked=true;
        relinquish(c);
        if (!(await dropWatch(c))) return result(c);
        if (c.pending) { block(c,'BROWSER_EFFECT_PENDING'); return result(c); }
        c.control='released'; event(c,'released'); dispose(c);
        return result(c);
      }
      if (!c.revoked && expired(c)) {
        block(c,'EXPIRED');
        await dropWatch(c);
      }
      // A prepare response can never describe an earlier save as its own.
      // Keep that history available to verify, release and duplicate commits.
      if (step === 'prepare' && c.dispatch !== 'not_dispatched') throw fault('DRAFT_STEP_INVALID');
      if (step === 'verify' && c.dispatch === 'not_dispatched') return result(c);
      if (step === 'verify' && c.events.length >= 40) throw fault('DRAFT_OBSERVATION_LIMIT');
      if (step !== 'verify' && (c.revoked || c.dispatch !== 'not_dispatched')) return result(c);
      c.busy = true;
      // Cancellation closes admission immediately, including while a receipt
      // or its storage acknowledgement is outstanding. It cannot undo a save.
      const cancelled = () => block(c,'CANCELLED');
      signal?.addEventListener('abort',cancelled,{once:true});
      if (signal?.aborted) cancelled();
      try {
        if (step === 'bind') await bind(c,signal);
        if (step === 'prepare') await prepare(c,signal);
        if (step === 'commit') await commit(c,signal);
        if (step === 'verify') await verify(c,signal);
        if (step === 'reconcile') await reconcile(c,signal);
      } catch (error) {
        const reason = error.draftReason ?? (String(error.message).startsWith('CONTROL_PAUSED') ? 'CONTROL_PAUSED' :
          signal?.aborted ? 'CANCELLED' : 'DRAFT_OPERATION_INTERRUPTED');
        block(c,reason);
      } finally {
        if (c.reserved && c.dispatch === 'not_dispatched') {
          // Only a local failure *before* the press can discard a reservation.
          try { await journal.transact(c,'retire'); }
          catch { block(c,'DRAFT_STORAGE_UNCONFIRMED'); }
          c.reserved = false;
        }
        c.busy=false;
        if (c.revoked || c.dispatch !== 'not_dispatched') {
          relinquish(c);
          await dropWatch(c);
        }
        if (c.recovery) {
          if (c.recovering) recovering.delete(c.key);
          if (!c.revoked) c.control='released';
          event(c,'released'); dispose(c);
        } else if (step === 'bind' && c.revoked) dispose(c);
        signal?.removeEventListener('abort',cancelled);
      }
      return result(c);
    }
    return {execute, invalidate, retain};
  }
  root.RawDraftControl = { create };
})(globalThis);
