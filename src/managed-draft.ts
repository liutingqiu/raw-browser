/** Explicit site contract for the opt-in draft adapter. */
export type DraftIdentity = Record<"tenant" | "subject" | "role" | "kind" | "record" | "item" | "revision", string>;
export type DraftContext = {
  version: 1;
  origin: string;
  expected: DraftIdentity;
  anchors: DraftIdentity;
  field: string;
  before: string;
  value: string;
  button: string;
  request: string;
  receipt: string;
  receiptPath: string;
  ttlMs?: number;
  skipIfSatisfied?: boolean;
};
export type DraftRequest = { version: 1; step: "bind"; spec: DraftContext }
  | { version: 1; step: "prepare" | "commit" | "verify" | "release"; contextId: string };

export type DraftOutcome = "not_dispatched" | "unknown" | "confirmed_applied" | "confirmed_not_applied";
export type DraftEvent = {
  operationId: string;
  seq: number;
  phase: "proposed" | "bound" | "prepared" | "attempted" | "accepted" | "observed" | "confirmed"
    | "blocked" | "yielded" | "gap" | "expired" | "released";
  elapsedMs: number;
  reason?: string;
};
export type DraftResult = {
  version: 1;
  operationId: string;
  contextId?: string;
  identity: "matched" | "unknown" | "ambiguous" | "mismatch";
  control: "observing" | "ready" | "blocked" | "yielded" | "released";
  draft: "untouched" | "prepared" | "uncertain";
  dispatch: "not_dispatched" | "possibly_dispatched" | "accepted";
  outcome: DraftOutcome;
  verification: { level: "E0" | "E1" | "E2" | "E3"; preExisting: boolean; required: "E3" };
  reason?: string;
  alreadySatisfied?: boolean;
  events: DraftEvent[];
};
