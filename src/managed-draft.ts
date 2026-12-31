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
  { operationId, epoch }: Pick<DraftResult, 'operationId' | 'epoch'>,
  input: readonly DraftEvent[],
  now = Date.now(),
) {
  const bySeq = new Map<number, DraftEvent>();
  let gap = input.length > 96;
  for (const e of input.slice(0, 96)) {
    if (!e || e.operationId !== operationId || e.epoch !== epoch) continue;
    if (!Number.isSafeInteger(e.seq) || e.seq < 1 || e.seq > 48) { gap = true; continue; }
    const old = bySeq.get(e.seq);
    if (old && (old.phase !== e.phase || old.elapsedMs !== e.elapsedMs || old.reason !== e.reason ||
        old.outcome !== e.outcome || old.level !== e.level || old.expiresAt !== e.expiresAt || old.ttlMs !== e.ttlMs)) gap = true;
    else bySeq.set(e.seq, e);
  }
  let active = false, bound = false, prepared = false, yielded = false, stopped = false, released = false, observed = false;
  let seq = 0, at = 0, ttl = 0, expires = 0;
  let reconciling = false;
  let dispatch: DraftResult['dispatch'] = 'not_dispatched';
  let outcome: DraftOutcome = 'not_dispatched';
  for (const e of [...bySeq.values()].sort((a,b) => a.seq - b.seq)) {
    if (e.seq !== seq+1 || !Number.isFinite(e.elapsedMs) || e.elapsedMs < at || released) gap = true;
    seq = e.seq;
    at = e.elapsedMs;
    switch (e.phase) {
      case 'proposed':
        if (seq !== 1) gap = true;
        active = true;
        if (Number.isSafeInteger(e.ttlMs) && Number.isSafeInteger(e.expiresAt) && e.ttlMs! > 0 && e.ttlMs! <= 60_000) {
          ttl = e.ttlMs!; expires = e.expiresAt!;
        }
        break;
      case 'reconciling':
        if (!active || bound || stopped || seq !== 2) gap = true;
        reconciling = true;
        stopped = true;
        dispatch = 'possibly_dispatched'; outcome = 'unknown';
        break;
      case 'bound':
        if (!active || bound || stopped) gap = true;
        bound = true;
        break;
      case 'prepared':
        if (!bound || prepared || stopped) gap = true;
        prepared = true;
        break;
      case 'attempted':
        if (!prepared || stopped || dispatch !== 'not_dispatched') gap = true;
        dispatch = 'possibly_dispatched'; outcome = 'unknown';
        break;
      case 'prevented':
        if (!prepared || dispatch !== 'possibly_dispatched' || observed) gap = true;
        stopped = true; dispatch='not_dispatched'; outcome='not_dispatched';
        break;
      case 'accepted':
        if (!prepared || dispatch !== 'possibly_dispatched') gap = true;
        dispatch = 'accepted';
        break;
      case 'confirmed':
        if (!observed || dispatch === 'not_dispatched' || e.level !== 'E3' || e.reason !== undefined ||
            (e.outcome !== 'confirmed_applied' && e.outcome !== 'confirmed_not_applied') ||
            (outcome !== 'unknown' && outcome !== e.outcome)) gap = true;
        else outcome = e.outcome;
        observed = false;
        break;
      case 'yielded': yielded = true; stopped = true; break;
      case 'expired': case 'blocked':
        // A new handle denied by an older dispute has never dispatched.
        if (e.reason === 'CONFLICTING_PROOF' && dispatch !== 'not_dispatched') gap = true;
        stopped = true;
        break;
      case 'released': released = true; stopped = true; break;
      case 'observed':
        if (dispatch === 'not_dispatched') gap = true;
        observed = e.reason === undefined && e.level === 'E3';
        break;
      default: gap = true;
    }
  }
  if (!active || !epoch || !operationId) gap = true;
  return Object.freeze({ through:seq, gap, yielded, released, reconciling,
    active:bound && !stopped && !gap && dispatch === 'not_dispatched' && at < ttl && now >= expires - ttl && now < expires,
    dispatch:gap && dispatch === 'not_dispatched' ? 'possibly_dispatched' : dispatch,
    outcome:gap ? 'unknown' : outcome });
}
