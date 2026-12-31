/** Explicit site contract for the opt-in draft adapter. */
export type DraftIdentity = Record<"tenant" | "subject" | "role" | "kind" | "record" | "item" | "revision", string>;
export type DraftContext = {
  version: 1;
  origin: string;
  expected: DraftIdentity;
  anchors: DraftIdentity;
  field: string;
  fieldText: string;
  before: string;
  value: string;
  button: string;
  buttonText: string;
  request: string;
  receipt: string;
  receiptPath: string;
  ttlMs?: number;
  skipIfSatisfied?: boolean;
  /** Default pointer requires an already focused document. No fallback. */
  activation?: 'pointer' | 'element';
};
export type DraftRequest = { version: 1; step: "bind"; spec: DraftContext }
  | { version: 1; step: "reconcile"; spec: DraftContext; relatedOperationId?: string }
  | { version: 1; step: "prepare" | "commit" | "verify" | "release"; contextId: string };

export type DraftOutcome = "not_dispatched" | "unknown" | "confirmed_applied" | "confirmed_not_applied";
export type DraftEvent = {
  operationId: string;
  epoch: string;
  seq: number;
  phase: "proposed" | "reconciling" | "bound" | "prepared" | "attempted" | "prevented" | "accepted" | "observed" | "confirmed"
    | "blocked" | "yielded" | "gap" | "expired" | "released";
  elapsedMs: number;
  /** Proposed event only. Bounds the display of active work, never authority. */
  ttlMs?: number;
  expiresAt?: number;
  reason?: string;
  outcome?: DraftOutcome;
  level?: DraftResult['verification']['level'];
};
export type DraftResult = {
  version: 1;
  epoch: string;
  operationId: string;
  contextId?: string;
  relatedOperationId?: string;
  identity: "matched" | "unknown" | "ambiguous" | "mismatch";
  control: "observing" | "ready" | "blocked" | "yielded" | "released";
  /** Scope is the isolated document listener only. It never clears pending saves. */
  cleanup: "not_required" | "active" | "confirmed" | "unconfirmed";
  draft: "untouched" | "prepared" | "uncertain";
  dispatch: "not_dispatched" | "possibly_dispatched" | "accepted";
  outcome: DraftOutcome;
  verification: { level: "E0" | "E1" | "E2" | "E3"; preExisting: boolean; required: "E3" };
  reason?: string;
  alreadySatisfied?: boolean;
  events: DraftEvent[];
};


/** A passive projection for one already-selected operation. A different epoch
 * or operation can never advance it. No page handle or capability is needed. */
export function describeDraftEvents(
  scope: Pick<DraftResult, 'operationId' | 'epoch'>,
  input: readonly DraftEvent[],
  now = Date.now(),
) {
  return projectDraftEvents(scope, input, now).facts;
}

// Passive readers keep conservative facts even when a transition is invalid.
// RPC history may include an explicit gap or dispute, never an invalid suffix.
function projectDraftEvents(
  { operationId, epoch }: Pick<DraftResult, 'operationId' | 'epoch'>,
  input: readonly DraftEvent[],
  now: number,
) {
  const bySeq = new Map<number, DraftEvent>();
  let incomplete = false;
  let invalid = input.length > 96;
  for (const e of input.slice(0, 96)) {
    if (!e || e.operationId !== operationId || e.epoch !== epoch) continue;
    if (!Number.isSafeInteger(e.seq) || e.seq < 1 || e.seq > 48) { invalid = true; continue; }
    const old = bySeq.get(e.seq);
    if (old && (old.phase !== e.phase || old.elapsedMs !== e.elapsedMs || old.reason !== e.reason ||
        old.outcome !== e.outcome || old.level !== e.level || old.expiresAt !== e.expiresAt || old.ttlMs !== e.ttlMs)) invalid = true;
    else bySeq.set(e.seq, e);
  }
  let active = false, bound = false, prepared = false, yielded = false, stopped = false, released = false;
  // A receipt can confirm only the immediately preceding E3 sample. Even a
  // weak sample permanently rules out a subsequent pre-click refusal.
  let hasObservation = false, canConfirm = false;
  let seq = 0, at = 0, ttl = 0, expires = 0;
  let reconciling = false, expired = false;
  let dispatch: DraftResult['dispatch'] = 'not_dispatched';
  let outcome: DraftOutcome = 'not_dispatched';
  for (const e of [...bySeq.values()].sort((a,b) => a.seq - b.seq)) {
    if (e.seq !== seq+1 || !Number.isFinite(e.elapsedMs) || e.elapsedMs < at || released) invalid = true;
    seq = e.seq;
    at = e.elapsedMs;
    // Acceptance can arrive after an issued press outlives its lease. New
    // evidence must have been observed within the selected operation window.
    if (e.phase !== 'confirmed') canConfirm = false;
    if ((e.outcome !== undefined && e.phase !== 'confirmed') ||
        (e.level !== undefined && !['observed','confirmed'].includes(e.phase)) ||
        (e.phase !== 'proposed' && (e.ttlMs !== undefined || e.expiresAt !== undefined))) invalid = true;
    switch (e.phase) {
      case 'proposed':
        if (seq !== 1) invalid = true;
        active = true;
        if (Number.isSafeInteger(e.ttlMs) && Number.isSafeInteger(e.expiresAt) && e.ttlMs! > 0 && e.ttlMs! <= 60_000) {
          ttl = e.ttlMs!; expires = e.expiresAt!;
        }
        break;
      case 'reconciling':
        if (!active || bound || stopped || seq !== 2) { invalid = true; break; }
        reconciling = true;
        stopped = true;
        dispatch = 'possibly_dispatched'; outcome = 'unknown';
        break;
      case 'bound':
        if (!active || bound || stopped) invalid = true;
        bound = true;
        break;
      case 'prepared':
        if (!bound || prepared || stopped) invalid = true;
        prepared = true;
        break;
      case 'attempted':
        if (!prepared || stopped || dispatch !== 'not_dispatched') invalid = true;
        else { dispatch = 'possibly_dispatched'; outcome = 'unknown'; }
        break;
      case 'prevented':
        if (!prepared || dispatch !== 'possibly_dispatched' || hasObservation || outcome !== 'unknown') {
          invalid = true;
          break;
        }
        stopped = true; dispatch='not_dispatched'; outcome='not_dispatched';
        break;
      case 'accepted':
        if (!prepared || dispatch !== 'possibly_dispatched') { invalid = true; break; }
        dispatch = 'accepted';
        break;
      case 'confirmed':
        if (!canConfirm || dispatch === 'not_dispatched' || e.level !== 'E3' || e.reason !== undefined ||
            (e.outcome !== 'confirmed_applied' && e.outcome !== 'confirmed_not_applied') ||
            (outcome !== 'unknown' && outcome !== e.outcome)) invalid = true;
        else outcome = e.outcome;
        canConfirm = false;
        break;
      case 'yielded': yielded = true; stopped = true; break;
      case 'expired': case 'blocked':
        if (e.phase === 'expired') expired = true;
        // A new handle denied by an older dispute has never dispatched.
        if (e.reason === 'CONFLICTING_PROOF' && dispatch !== 'not_dispatched') incomplete = true;
        stopped = true;
        break;
      case 'gap': incomplete = true; break;
      case 'released': released = true; stopped = true; break;
      case 'observed':
        if (dispatch === 'not_dispatched' || expired || (ttl > 0 && at > ttl) ||
            !['E0','E1','E2','E3'].includes(e.level ?? '')) invalid = true;
        hasObservation = true;
        canConfirm = e.reason === undefined && e.level === 'E3';
        break;
      default: invalid = true;
    }
  }
  if (!active || !epoch || !operationId) invalid = true;
  const gap = invalid || incomplete;
  const facts = Object.freeze({ through:seq, gap, prepared, yielded, released, reconciling,
    active:bound && !stopped && !gap && dispatch === 'not_dispatched' && at < ttl && now >= expires - ttl && now < expires,
    dispatch:gap && dispatch === 'not_dispatched' ? 'possibly_dispatched' : dispatch,
    outcome:gap ? 'unknown' : outcome });
  return { facts, invalid };
}

/** One history map per page channel. A fresh PageHandle may wrap that same
 * channel for every MCP call. Keep only IDs and bounded event facts there. */
export type DraftHistory = Map<string, {
  operationId: string;
  epoch: string;
  preExisting: boolean;
  until: number;
  prefix: string[];
}>;

const uuid = (value: unknown) => typeof value === 'string' &&
  /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i.test(value);
const reasonCode = (value: unknown) => typeof value === 'string' && /^[A-Z_0-9]{1,64}$/.test(value);

/** Validate first. An invalid transport reply cannot replace previously
 * observed facts, disclose arbitrary fields, or grant a new handle. */
export function recordDraftResult(request: DraftRequest, result: DraftResult, history: DraftHistory) {
  if (result?.version !== 1 || !Array.isArray(result.events) || !uuid(result.operationId) || !uuid(result.epoch) || !['matched','unknown','ambiguous','mismatch'].includes(result.identity) ||
      !['untouched','prepared','uncertain'].includes(result.draft) || !['observing','ready','blocked','yielded','released'].includes(result.control) ||
      !['not_required','active','confirmed','unconfirmed'].includes(result.cleanup) ||
      !['not_dispatched','possibly_dispatched','accepted'].includes(result.dispatch) ||
      !['E0','E1','E2','E3'].includes(result.verification?.level) || result.verification?.required !== 'E3' ||
      typeof result.verification.preExisting !== 'boolean' ||
      ('contextId' in request && result.contextId !== undefined && result.contextId !== request.contextId)) return false;
  // The passive projector tolerates mixed streams. A single RPC response
  // must describe exactly one operation, including a recovery's parent.
  if (result.events.length > 48 || result.events.some(e => !e || e.operationId !== result.operationId || e.epoch !== result.epoch ||
      Object.keys(e).some(key => !['operationId','epoch','phase','seq','elapsedMs','reason','level','outcome','ttlMs','expiresAt'].includes(key)) ||
      (e.reason !== undefined && !reasonCode(e.reason)))) return false;
  const {facts, invalid} = projectDraftEvents(result,result.events,Date.now());
  if (invalid) return false;
  if (request.step === 'reconcile') {
    if (result.contextId !== undefined || result.draft !== 'untouched' ||
        facts.reconciling !== (typeof result.relatedOperationId === 'string' && !!result.relatedOperationId) ||
        (facts.reconciling && request.relatedOperationId && result.relatedOperationId !== request.relatedOperationId) ||
        (result.dispatch !== 'not_dispatched' && (!facts.reconciling || result.dispatch !== 'possibly_dispatched'))) return false;
  } else if (facts.reconciling || result.relatedOperationId !== undefined ||
      (request.step === 'bind' && result.draft !== 'untouched') ||
      (['bind','prepare'].includes(request.step) && result.dispatch !== 'not_dispatched')) return false;
  if (result.verification.level === 'E3' && result.identity !== 'matched') return false;
  if ((result.control === 'ready' && (!facts.active || !facts.prepared || result.identity !== 'matched' || result.draft !== 'prepared' ||
        result.cleanup !== 'active' || !result.contextId)) ||
      (result.control === 'released' && (!facts.released || result.contextId !== undefined ||
        !['confirmed','not_required'].includes(result.cleanup))) ||
      (result.cleanup === 'active' && !result.contextId) ||
      (result.control === 'yielded' && !facts.yielded) ||
      facts.outcome !== result.outcome || facts.dispatch !== result.dispatch ||
      result.outcome.startsWith('confirmed_') !== (result.verification.level === 'E3')) return false;
  if (Object.keys(result).some(k => !['version','operationId','epoch','contextId','relatedOperationId','identity','control',
        'cleanup','draft','dispatch','outcome','verification','reason','alreadySatisfied','events'].includes(k)) ||
      Object.keys(result.verification).some(k => !['level','required','preExisting'].includes(k)) ||
      (result.contextId !== undefined && !uuid(result.contextId)) ||
      (result.relatedOperationId !== undefined && !uuid(result.relatedOperationId)) ||
      (result.reason !== undefined && !reasonCode(result.reason)) ||
      (result.alreadySatisfied !== undefined && (result.alreadySatisfied !== true || request.step !== 'bind' ||
        !request.spec.skipIfSatisfied || result.contextId || result.identity !== 'matched' ||
        !result.verification.preExisting || result.verification.level !== 'E1' || result.reason !== 'ALREADY_SATISFIED')) ||
      (!result.contextId && ['ready','observing'].includes(result.control))) return false;

  const proposed = result.events[0];
  if (proposed?.phase !== 'proposed' || !Number.isSafeInteger(proposed.expiresAt) || !Number.isSafeInteger(proposed.ttlMs) ||
      proposed.ttlMs! < 1 || proposed.ttlMs! > 60_000 ||
      ('spec' in request && proposed.ttlMs !== (request.spec.ttlMs ?? 30_000)) ||
      result.events.some((e,i) => e.seq !== i+1 || (i && (e.expiresAt !== undefined || e.ttlMs !== undefined)) ||
        (e.outcome !== undefined && e.phase !== 'confirmed') ||
        (e.level !== undefined && (!['observed','confirmed'].includes(e.phase) || !['E0','E1','E2','E3'].includes(e.level))))) return false;

  // Canonical field order makes comparison independent of JSON key order.
  const prefix = result.events.map(e => JSON.stringify([e.seq,e.phase,e.elapsedMs,e.reason,e.level,e.outcome,e.ttlMs,e.expiresAt]));
  if (request.step === 'bind' && result.contextId) {
    if (history.size >= 128 || history.has(result.contextId) || result.identity !== 'matched' ||
        result.control !== 'observing' || result.cleanup !== 'active' || !facts.active ||
        result.events.length !== 2 || result.events[1].phase !== 'bound') return false;
    history.set(result.contextId, { operationId:result.operationId, epoch:result.epoch, preExisting:result.verification.preExisting,
      until:performance.now()+proposed.ttlMs!, prefix });
  } else if ('contextId' in request) {
    const previous = history.get(request.contextId);
    if (!previous || previous.operationId !== result.operationId || previous.epoch !== result.epoch ||
        previous.preExisting !== result.verification.preExisting || previous.prefix.some((entry,i) => entry !== prefix[i])) return false;
    if (result.contextId) previous.prefix = prefix;
    else history.delete(request.contextId);
  }
  return true;
}
