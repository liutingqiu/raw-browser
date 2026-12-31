/** Pure helpers for C08 (bounded observation streams with subscribe-buffer-
 * baseline ordering, non-coalescable control events, dedupe/reorder/gap) and
 * C09 (session-first, opt-in expiring checkpoints with strict redaction and
 * read-only reconciliation). */
import crypto from "node:crypto";

export type ObservationKind =
  | "content_changed"
  | "navigation"
  | "download"
  | "control_changed"
  | "human_takeover"
  | "disconnected";

const NON_COALESCABLE = new Set<ObservationKind>([
  "control_changed",
  "human_takeover",
  "disconnected",
]);

export interface ObservationEvent {
  epoch: string;
  subscriptionId: string;
  documentEpoch: string;
  seq: number;
  kind: ObservationKind;
  resourceKey?: string;
  summary?: string;
  at: number;
}

export function createObservationStream(options: {
  epoch: string;
  targetId: string;
  documentEpoch: string;
  rootScope: string;
  eventKinds: ObservationKind[];
  ttlMs?: number;
  maxEvents?: number;
  maxBuffer?: number;
  reorderWindow?: number;
  now?: () => number;
}) {
  const now = options.now ?? (() => Date.now());
  const subscriptionId = "sub-" + crypto.randomUUID();
  const allowedKinds = new Set(options.eventKinds);
  const expiresAt = now() + Math.max(1000, Math.min(options.ttlMs ?? 60_000, 600_000));
  const maxEvents = Math.max(1, Math.min(options.maxEvents ?? 200, 5000));
  const maxBuffer = Math.max(1, Math.min(options.maxBuffer ?? 64, 1000));
  const reorderWindow = Math.max(0, Math.min(options.reorderWindow ?? 8, 64));

  let closed = false;
  let baselineCommitted = false;
  let baselineWatermark: number | null = null;
  let incomplete = true;
  let gap = false;
  let gapReasons: string[] = [];
  let expectedSeq = 1;
  let deliveredCount = 0;
  let dedupedCount = 0;
  let coalescedCount = 0;
  let lostIntermediateState = false;
  const seenSeq = new Set<number>();
  const pending = new Map<number, ObservationEvent>();
  const controlEvents: ObservationEvent[] = [];
  const emitted: ObservationEvent[] = [];
  const preBaselineBuffer: ObservationEvent[] = [];

  const markGap = (reason: string) => {
    gap = true;
    if (!gapReasons.includes(reason)) gapReasons.push(reason);
  };

  function emitOne(ev: ObservationEvent) {
    if (deliveredCount >= maxEvents && !NON_COALESCABLE.has(ev.kind)) {
      markGap("MAX_EVENTS_REACHED");
      return;
    }
    if (ev.kind === "content_changed" && emitted.length > 0) {
      const prev = emitted[emitted.length - 1];
      if (prev.kind === "content_changed" && prev.resourceKey && prev.resourceKey === ev.resourceKey) {
        emitted[emitted.length - 1] = ev;
        coalescedCount++;
        return;
      }
    }
    emitted.push(ev);
    deliveredCount++;
  }

  function drainOrdered() {
    while (pending.has(expectedSeq)) {
      const next = pending.get(expectedSeq)!;
      pending.delete(expectedSeq);
      emitOne(next);
      expectedSeq++;
    }
    if (pending.size > reorderWindow) {
      const minSeq = Math.min(...pending.keys());
      markGap("SEQ_GAP_" + expectedSeq + "_TO_" + (minSeq - 1));
      expectedSeq = minSeq;
      while (pending.has(expectedSeq)) {
        const next = pending.get(expectedSeq)!;
        pending.delete(expectedSeq);
        emitOne(next);
        expectedSeq++;
      }
    }
  }

  function ingestInternal(ev: ObservationEvent) {
    if (closed) return { accepted: false, reason: "SUBSCRIPTION_CLOSED" };
    if (now() >= expiresAt) {
      closed = true;
      return { accepted: false, reason: "SUBSCRIPTION_EXPIRED" };
    }
    if (ev.epoch !== options.epoch || ev.subscriptionId !== subscriptionId || ev.documentEpoch !== options.documentEpoch) {
      markGap("CURSOR_SCOPE_MISMATCH");
      return { accepted: false, reason: "CURSOR_SCOPE_MISMATCH" };
    }
    if (!allowedKinds.has(ev.kind) && !NON_COALESCABLE.has(ev.kind)) {
      return { accepted: false, reason: "EVENT_KIND_FILTERED" };
    }
    if (NON_COALESCABLE.has(ev.kind)) {
      controlEvents.push(ev);
      if (ev.kind === "disconnected") lostIntermediateState = true;
    }
    if (seenSeq.has(ev.seq)) {
      dedupedCount++;
      return { accepted: true, deduped: true };
    }
    seenSeq.add(ev.seq);
    if (!baselineCommitted) {
      if (preBaselineBuffer.length >= maxBuffer && !NON_COALESCABLE.has(ev.kind)) {
        markGap("BUFFER_OVERFLOW");
        return { accepted: false, reason: "BUFFER_OVERFLOW" };
      }
      preBaselineBuffer.push(ev);
      return { accepted: true, buffered: true };
    }
    if (pending.size >= maxBuffer && !NON_COALESCABLE.has(ev.kind)) {
      markGap("BUFFER_OVERFLOW");
      return { accepted: false, reason: "BUFFER_OVERFLOW" };
    }
    if (ev.seq < expectedSeq) {
      dedupedCount++;
      return { accepted: true, deduped: true };
    }
    pending.set(ev.seq, ev);
    drainOrdered();
    return { accepted: true, buffered: false };
  }

  return {
    subscriptionId,
    cursor() {
      return {
        epoch: options.epoch,
        subscriptionId,
        documentEpoch: options.documentEpoch,
        nextSeq: expectedSeq,
      };
    },
    ingest: ingestInternal,
    commitBaseline(watermark: number | null) {
      if (closed) return { committed: false, reason: "SUBSCRIPTION_CLOSED" };
      baselineCommitted = true;
      if (watermark === null || !Number.isInteger(watermark) || watermark < 0) {
        incomplete = true;
        markGap("BASELINE_WATERMARK_MISSING");
        return { committed: true, incomplete: true };
      }
      baselineWatermark = watermark;
      incomplete = false;
      expectedSeq = watermark + 1;
      for (const buffered of preBaselineBuffer.splice(0)) {
        if (buffered.seq <= watermark && !NON_COALESCABLE.has(buffered.kind)) {
          dedupedCount++;
          continue;
        }
        if (buffered.seq < expectedSeq) {
          emitOne(buffered);
        } else {
          pending.set(buffered.seq, buffered);
        }
      }
      drainOrdered();
      return { committed: true, incomplete: false, watermark: baselineWatermark };
    },
    readChanges() {
      // Flush any trailing out-of-order entries if the caller drains after a disconnect.
      const items = emitted.splice(0);
      const controls = controlEvents.splice(0);
      return {
        cursor: this.cursor(),
        incomplete,
        gap,
        gapReasons: [...gapReasons],
        lostIntermediateState,
        dedupedCount,
        coalescedCount,
        closed,
        events: items,
        controlEvents: controls,
        continuitySafe: !incomplete && !gap && !lostIntermediateState,
      };
    },
    reconnect(newEpoch: string, newDocumentEpoch: string) {
      closed = true;
      lostIntermediateState = true;
      markGap("RECONNECTED_MUST_RESUBSCRIBE");
      return {
        previousSubscriptionId: subscriptionId,
        lostIntermediateState: true,
        requiresResubscribe: true,
        previousEpoch: options.epoch,
        newEpoch,
        newDocumentEpoch,
        canBackfillOffline: false,
      };
    },
    stop() {
      closed = true;
      preBaselineBuffer.length = 0;
      pending.clear();
      return { stopped: true, subscriptionId };
    },
  };
}

export interface CheckpointInput {
  scopeHandle: string;
  semanticAnchors: string[];
  conditionDigests: string[];
  confirmedSteps: string[];
  pendingOperations: string[];
  evidencePointers: string[];
  crossDay?: boolean;
  userOptIn?: boolean;
  ttlMs?: number;
  hasPrivateStorage?: boolean;
  now?: number;
  // Forbidden keys below are intentionally rejected if supplied.
  [key: string]: unknown;
}

const FORBIDDEN_CHECKPOINT_KEYS = new Set([
  "cookies", "cookie", "tokens", "token", "password", "rawDom", "dom",
  "draftBody", "draft", "selectorRef", "resumeGrant", "screenshot", "credentials",
]);

export interface CheckpointRecord {
  schema: "raw-checkpoint-v1";
  scope: "session" | "cross_day";
  degradedToSession: boolean;
  scopeHandle: string;
  semanticAnchors: string[];
  conditionDigests: string[];
  confirmedSteps: string[];
  pendingOperations: string[];
  evidencePointers: string[];
  createdAt: number;
  expiresAt: number;
  grantsAuthority: false;
}

export function createCheckpointRecord(input: CheckpointInput): CheckpointRecord {
  for (const key of Object.keys(input)) {
    if (FORBIDDEN_CHECKPOINT_KEYS.has(key)) {
      throw new Error("CHECKPOINT_FORBIDDEN_FIELD:" + key);
    }
  }
  const now = input.now ?? Date.now();
  const wantsCrossDay = input.crossDay === true && input.userOptIn === true;
  const degradedToSession = wantsCrossDay && input.hasPrivateStorage === false;
  const scope: "session" | "cross_day" = wantsCrossDay && !degradedToSession ? "cross_day" : "session";
  const defaultTtl = scope === "cross_day" ? 24 * 60 * 60 * 1000 : 60 * 60 * 1000;
  const maxTtl = 7 * 24 * 60 * 60 * 1000;
  const ttl = Math.max(1000, Math.min(input.ttlMs ?? defaultTtl, maxTtl));
  return {
    schema: "raw-checkpoint-v1",
    scope,
    degradedToSession,
    scopeHandle: String(input.scopeHandle),
    semanticAnchors: input.semanticAnchors.slice(0, 32).map(String),
    conditionDigests: input.conditionDigests.slice(0, 32).map(String),
    confirmedSteps: input.confirmedSteps.slice(0, 64).map(String),
    pendingOperations: input.pendingOperations.slice(0, 64).map(String),
    evidencePointers: input.evidencePointers.slice(0, 64).map(String),
    createdAt: now,
    expiresAt: now + ttl,
    grantsAuthority: false,
  };
}

export function reconcileCheckpoint(
  cp: CheckpointRecord,
  live: { scopeHandle: string; presentAnchors: string[]; matchingDigests: boolean; tabOpen: boolean; now?: number },
) {
  const now = live.now ?? Date.now();
  if (now >= cp.expiresAt) {
    return {
      status: "expired" as const,
      readOnly: true,
      skipReplaySteps: [],
      verifyOnlyOperations: cp.pendingOperations,
      requiresFreshAuthorization: true,
    };
  }
  if (!live.tabOpen) {
    return {
      status: "missing" as const,
      readOnly: true,
      skipReplaySteps: cp.confirmedSteps,
      verifyOnlyOperations: cp.pendingOperations,
      requiresFreshAuthorization: true,
    };
  }
  if (live.scopeHandle !== cp.scopeHandle) {
    return {
      status: "changed" as const,
      reason: "SCOPE_OR_ACCOUNT_CHANGED",
      readOnly: true,
      skipReplaySteps: cp.confirmedSteps,
      verifyOnlyOperations: cp.pendingOperations,
      requiresFreshAuthorization: true,
    };
  }
  const present = new Set(live.presentAnchors);
  const missingAnchors = cp.semanticAnchors.filter((a) => !present.has(a));
  if (missingAnchors.length > 0) {
    return {
      status: "unknown" as const,
      reason: "ANCHOR_MISSING",
      missingAnchors,
      readOnly: true,
      skipReplaySteps: cp.confirmedSteps,
      verifyOnlyOperations: cp.pendingOperations,
      requiresFreshAuthorization: true,
    };
  }
  if (!live.matchingDigests) {
    return {
      status: "changed" as const,
      reason: "CONDITION_CHANGED",
      readOnly: true,
      skipReplaySteps: cp.confirmedSteps,
      verifyOnlyOperations: cp.pendingOperations,
      requiresFreshAuthorization: true,
    };
  }
  return {
    status: "verified" as const,
    readOnly: true,
    skipReplaySteps: cp.confirmedSteps,
    verifyOnlyOperations: cp.pendingOperations,
    requiresFreshAuthorization: true,
  };
}
