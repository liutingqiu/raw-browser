/** Pure read-only helpers for C04 (tab candidate discovery without waking),
 * C05 (L0-L3 scene description separated from restore planning), and C11
 * (multi-reader snapshot generations with non-reused refs and page budgets). */

const RESTRICTED_SCHEMES = new Set([
  "chrome:",
  "chrome-extension:",
  "edge:",
  "devtools:",
  "about:",
  "view-source:",
  "chrome-search:",
  "chrome-untrusted:",
]);

export interface TabMetadata {
  id: string;
  title?: string;
  url?: string;
  active?: boolean;
  discarded?: boolean;
  frozen?: boolean;
  status?: string;
  windowId?: number;
  groupId?: number;
  pinned?: boolean;
  autoDiscardable?: boolean;
  lastAccessed?: number;
  restricted?: boolean;
  missingFields?: string[];
  owner?: string | null;
  owned?: boolean;
  group?: string | null;
}

export interface TabCandidateQuery {
  query?: string;
  origin?: string;
  windowId?: number;
  group?: string;
  includeDiscarded?: boolean;
  includeRestricted?: boolean;
  limit?: number;
}

export interface RankedTabCandidate {
  id: string;
  title: string;
  safeUrl: string;
  origin: string | null;
  windowId: number | null;
  group: string | null;
  active: boolean;
  discarded: boolean;
  frozen: boolean | null;
  restricted: boolean;
  heldByOther: boolean;
  owned: boolean;
  mayInspect: boolean;
  score: number;
  matchReasons: string[];
  missingFields: string[];
}

export function isRestrictedUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl || typeof rawUrl !== "string") return true;
  try {
    const parsed = new URL(rawUrl);
    return RESTRICTED_SCHEMES.has(parsed.protocol);
  } catch {
    return true;
  }
}

export function safeTabLocation(rawUrl: string | undefined): { origin: string | null; canonicalPath: string; safeUrl: string } {
  if (!rawUrl || typeof rawUrl !== "string") return { origin: null, canonicalPath: "", safeUrl: "" };
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return {
        origin: parsed.origin,
        canonicalPath: parsed.pathname || "/",
        safeUrl: parsed.origin + (parsed.pathname || "/"),
      };
    }
    return {
      origin: null,
      canonicalPath: parsed.pathname || "",
      safeUrl: parsed.protocol + (parsed.hostname ? "//" + parsed.hostname : "") + (parsed.pathname || ""),
    };
  } catch {
    return { origin: null, canonicalPath: "", safeUrl: "" };
  }
}

/** Rank open tabs strictly from read-only metadata. Never wakes, activates,
 * attaches, or leaks URL query strings into candidate hints. */
export function rankTabCandidates(tabs: TabMetadata[], options: TabCandidateQuery = {}) {
  const query = typeof options.query === "string" ? options.query.trim().toLowerCase() : "";
  const wantedOrigin = typeof options.origin === "string" && options.origin.trim() ? options.origin.trim() : null;
  const wantedGroup = typeof options.group === "string" && options.group.trim() ? options.group.trim() : null;
  const includeDiscarded = options.includeDiscarded !== false;
  const includeRestricted = options.includeRestricted !== false;
  const limit = Number.isInteger(options.limit) && (options.limit as number) > 0 ? Math.min(options.limit as number, 100) : 20;

  let omitted = 0;
  const candidates: RankedTabCandidate[] = [];
  for (const tab of tabs) {
    const loc = safeTabLocation(tab.url);
    const restricted = tab.restricted === true || isRestrictedUrl(tab.url);
    const discarded = tab.discarded === true;
    const frozen = typeof tab.frozen === "boolean" ? tab.frozen : null;
    const heldByOther = Boolean(tab.owner) && tab.owned !== true;
    if (options.windowId !== undefined && tab.windowId !== options.windowId) continue;
    if (wantedGroup && tab.group !== wantedGroup) continue;
    if (wantedOrigin && loc.origin !== wantedOrigin) continue;
    if (!includeDiscarded && discarded) { omitted++; continue; }
    if (!includeRestricted && restricted) { omitted++; continue; }

    const title = typeof tab.title === "string" ? tab.title : "";
    const lowerTitle = title.toLowerCase();
    const lowerPath = loc.canonicalPath.toLowerCase();
    const matchReasons: string[] = [];
    let score = 0;
    if (wantedOrigin && loc.origin === wantedOrigin) { score += 3; matchReasons.push("origin"); }
    if (wantedGroup && tab.group === wantedGroup) { score += 2; matchReasons.push("group"); }
    if (options.windowId !== undefined && tab.windowId === options.windowId) { score += 1; matchReasons.push("window"); }
    if (query) {
      if (lowerTitle === query) { score += 10; matchReasons.push("title-exact"); }
      else if (lowerTitle.includes(query)) { score += 6; matchReasons.push("title"); }
      if (lowerPath.includes(query)) { score += 4; matchReasons.push("path"); }
      else if (restricted && loc.safeUrl.toLowerCase().includes(query)) { score += 4; matchReasons.push("restricted-route"); }
      if (String(tab.id) === query) { score += 8; matchReasons.push("tab-id"); }
      if (!matchReasons.some((r) => ["title-exact", "title", "path", "restricted-route", "tab-id"].includes(r))) continue;
    } else if (!matchReasons.length) {
      matchReasons.push("listed");
    }
    if (!discarded && frozen !== true && !restricted && !heldByOther) score += 1;
    if (tab.active === true) matchReasons.push("active");
    if (discarded) matchReasons.push("discarded");
    if (frozen === true) matchReasons.push("frozen");
    if (restricted) matchReasons.push("restricted");
    if (heldByOther) matchReasons.push("held-by-other");

    const missingFields = Array.isArray(tab.missingFields) ? [...tab.missingFields] : [];
    if (frozen === null && !missingFields.includes("frozen")) missingFields.push("frozen");
    if (typeof tab.lastAccessed !== "number" && !missingFields.includes("lastAccessed")) missingFields.push("lastAccessed");
    if (!title && !missingFields.includes("title")) missingFields.push("title");

    candidates.push({
      id: String(tab.id),
      title,
      safeUrl: loc.safeUrl,
      origin: loc.origin,
      windowId: Number.isInteger(tab.windowId) ? (tab.windowId as number) : null,
      group: tab.group ?? null,
      active: tab.active === true,
      discarded,
      frozen,
      restricted,
      heldByOther,
      owned: tab.owned === true,
      mayInspect: !discarded && frozen !== true && !restricted && !heldByOther,
      score,
      matchReasons,
      missingFields,
    });
  }
  candidates.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const truncated = candidates.length > limit;
  const returned = candidates.slice(0, limit);
  return {
    readOnly: true,
    recommendationOnly: true,
    sideEffects: { activated: 0, attached: 0, woken: 0 },
    totalMatched: candidates.length,
    omitted,
    truncated,
    candidates: returned,
  };
}

export interface ScrollEntry {
  key: string;
  scrollLeft: number;
  scrollTop: number;
  maxScrollTop?: number;
}

export interface RelativeAnchor {
  key: string;
  label?: string;
  offsetPx?: number;
}

export interface SceneInput {
  capturedAt: number;
  url: string;
  documentEpoch: string;
  pageType?: string;
  title?: string;
  headings?: string[];
  recordId?: string | null;
  revision?: number | string | null;
  scrollChain?: ScrollEntry[];
  relativeAnchors?: RelativeAnchor[];
  filters?: Record<string, string | number | boolean | null>;
  allowedFilterKeys?: string[];
  sort?: string | null;
  page?: number | null;
  selected?: string[];
  expanded?: string[];
  draftSignals?: {
    hasUnsavedDraft?: boolean;
    dirtyFieldCount?: number;
    editorActive?: boolean;
    fileControlPresent?: boolean;
    passwordValue?: unknown;
    draftBody?: unknown;
    uploadValue?: unknown;
    cookies?: unknown;
    tokens?: unknown;
  };
  unknownRegions?: string[];
}

export interface SceneDescription {
  schema: "raw-scene-v1";
  capturedAt: number;
  L0: { origin: string | null; canonicalPath: string; documentEpoch: string; pageType: string };
  L1: { title: string; headings: string[]; recordId: string | null; revision: string | null; scrollChain: ScrollEntry[]; relativeAnchors: RelativeAnchor[] };
  L2: { filters: Record<string, string | number | boolean | null>; sort: string | null; page: number | null; selected: string[]; expanded: string[] };
  L3: { hasUnsavedDraft: boolean; dirtyFieldCount: number; editorActive: boolean; fileControlPresent: boolean; unknownRegions: string[]; redactedSensitiveFields: true };
}

/** Describe scene across L0-L3 without retaining query strings, passwords,
 * draft contents, upload values, cookies, or authorization tokens. */
export function describeSceneState(input: SceneInput): SceneDescription {
  const loc = safeTabLocation(input.url);
  const allowed = new Set(input.allowedFilterKeys ?? []);
  const filters: Record<string, string | number | boolean | null> = {};
  if (input.filters && allowed.size > 0) {
    for (const key of allowed) {
      if (!Object.hasOwn(input.filters, key)) continue;
      const value = input.filters[key];
      if (value === null || ["string", "number", "boolean"].includes(typeof value)) {
        filters[key] = value;
      }
    }
  }
  const scrollChain = (input.scrollChain ?? []).slice(0, 16).map((entry) => ({
    key: String(entry.key),
    scrollLeft: Number.isFinite(entry.scrollLeft) ? Math.max(0, Math.round(entry.scrollLeft)) : 0,
    scrollTop: Number.isFinite(entry.scrollTop) ? Math.max(0, Math.round(entry.scrollTop)) : 0,
    ...(Number.isFinite(entry.maxScrollTop) ? { maxScrollTop: Math.max(0, Math.round(entry.maxScrollTop as number)) } : {}),
  }));
  const relativeAnchors = (input.relativeAnchors ?? []).slice(0, 64).map((anchor) => ({
    key: String(anchor.key),
    ...(typeof anchor.label === "string" ? { label: anchor.label.slice(0, 120) } : {}),
    ...(Number.isFinite(anchor.offsetPx) ? { offsetPx: Math.round(anchor.offsetPx as number) } : {}),
  }));
  return {
    schema: "raw-scene-v1",
    capturedAt: Number.isFinite(input.capturedAt) ? input.capturedAt : 0,
    L0: {
      origin: loc.origin,
      canonicalPath: loc.canonicalPath,
      documentEpoch: String(input.documentEpoch || ""),
      pageType: typeof input.pageType === "string" ? input.pageType : "unknown",
    },
    L1: {
      title: typeof input.title === "string" ? input.title.slice(0, 200) : "",
      headings: (input.headings ?? []).slice(0, 24).map((h) => String(h).slice(0, 120)),
      recordId: input.recordId !== undefined && input.recordId !== null ? String(input.recordId) : null,
      revision: input.revision !== undefined && input.revision !== null ? String(input.revision) : null,
      scrollChain,
      relativeAnchors,
    },
    L2: {
      filters,
      sort: typeof input.sort === "string" ? input.sort : null,
      page: Number.isInteger(input.page) ? (input.page as number) : null,
      selected: (input.selected ?? []).slice(0, 64).map(String),
      expanded: (input.expanded ?? []).slice(0, 64).map(String),
    },
    L3: {
      hasUnsavedDraft: input.draftSignals?.hasUnsavedDraft === true,
      dirtyFieldCount: Number.isInteger(input.draftSignals?.dirtyFieldCount) ? Math.max(0, input.draftSignals?.dirtyFieldCount as number) : 0,
      editorActive: input.draftSignals?.editorActive === true,
      fileControlPresent: input.draftSignals?.fileControlPresent === true,
      unknownRegions: (input.unknownRegions ?? []).slice(0, 32).map(String),
      redactedSensitiveFields: true,
    },
  };
}

export interface RestorePlanAction {
  kind: "applyFilter" | "setSort" | "setPage" | "scrollToAnchor" | "scrollContainer";
  key: string;
  value?: string | number | boolean | null;
  offsetPx?: number;
  scrollLeft?: number;
  scrollTop?: number;
}

/** Compute a read-only restore plan comparing saved description with live state.
 * Preserves newer human state, matches reordered anchors by key, and never
 * claims a complete clone when any anchor, container, or control is missing. */
export function planSceneRestore(
  saved: SceneDescription,
  current: SceneDescription,
  options: { allowedFilters?: string[]; allowScroll?: boolean } = {},
) {
  const actions: RestorePlanAction[] = [];
  const skipped: string[] = [];
  const preservedHumanState: string[] = [];
  const missingItems: string[] = [];
  const manualRequired: string[] = [];

  if (saved.L0.origin !== current.L0.origin || saved.L0.canonicalPath !== current.L0.canonicalPath) {
    return {
      readOnly: true,
      completeClone: false,
      status: "mismatch" as const,
      sameDocument: false,
      actions,
      skipped,
      preservedHumanState,
      missingItems: ["route:" + saved.L0.canonicalPath],
      manualRequired: ["reopen-matching-route"],
    };
  }
  const sameDocument = saved.L0.documentEpoch === current.L0.documentEpoch;
  const currentNewerRevision =
    saved.L1.revision !== null && current.L1.revision !== null &&
    /^\d+$/.test(saved.L1.revision) && /^\d+$/.test(current.L1.revision) &&
    BigInt(current.L1.revision) > BigInt(saved.L1.revision);
  const currentNewerTime = current.capturedAt > saved.capturedAt;

  if (currentNewerRevision) preservedHumanState.push("revision:" + current.L1.revision);
  if (current.L3.hasUnsavedDraft) {
    preservedHumanState.push("unsaved-draft:" + current.L3.dirtyFieldCount);
    manualRequired.push("unsaved-draft-review");
  }
  if (current.L3.fileControlPresent || saved.L3.fileControlPresent) {
    manualRequired.push("file-control-manual-check");
  }
  if (current.L3.unknownRegions.length || saved.L3.unknownRegions.length) {
    missingItems.push(...current.L3.unknownRegions.map((r) => "unknown:" + r));
  }
  if (saved.L1.recordId !== null && saved.L1.recordId !== current.L1.recordId) {
    missingItems.push("record:" + saved.L1.recordId);
  }

  const allowedFilters = new Set(options.allowedFilters ?? []);
  const protectControls = current.L3.hasUnsavedDraft || currentNewerRevision;
  for (const [key, value] of Object.entries(saved.L2.filters)) {
    if (current.L2.filters[key] === value) continue;
    if (!allowedFilters.has(key)) { skipped.push("filter:" + key + ":not-allowed"); continue; }
    if (protectControls && currentNewerTime) {
      preservedHumanState.push("filter:" + key);
      skipped.push("filter:" + key + ":newer-human-state");
      continue;
    }
    actions.push({ kind: "applyFilter", key, value });
  }
  if (saved.L2.sort !== null && saved.L2.sort !== current.L2.sort) {
    if (protectControls && currentNewerTime) preservedHumanState.push("sort");
    else actions.push({ kind: "setSort", key: "sort", value: saved.L2.sort });
  }
  if (saved.L2.page !== null && saved.L2.page !== current.L2.page) {
    if (protectControls && currentNewerTime) preservedHumanState.push("page");
    else actions.push({ kind: "setPage", key: "page", value: saved.L2.page });
  }

  const currentAnchors = new Map(current.L1.relativeAnchors.map((a) => [a.key, a]));
  for (const anchor of saved.L1.relativeAnchors) {
    const found = currentAnchors.get(anchor.key);
    if (!found) {
      missingItems.push("anchor:" + anchor.key);
      continue;
    }
    if (options.allowScroll !== false && (found.offsetPx !== anchor.offsetPx || !sameDocument)) {
      actions.push({ kind: "scrollToAnchor", key: anchor.key, offsetPx: anchor.offsetPx ?? 0 });
    }
  }

  const currentContainers = new Map(current.L1.scrollChain.map((c) => [c.key, c]));
  for (const savedBox of saved.L1.scrollChain) {
    const liveBox = currentContainers.get(savedBox.key);
    if (!liveBox) {
      missingItems.push("scroll:" + savedBox.key);
      continue;
    }
    if (options.allowScroll !== false && (liveBox.scrollLeft !== savedBox.scrollLeft || liveBox.scrollTop !== savedBox.scrollTop)) {
      const clampedTop = liveBox.maxScrollTop !== undefined ? Math.min(savedBox.scrollTop, liveBox.maxScrollTop) : savedBox.scrollTop;
      if (clampedTop !== savedBox.scrollTop) missingItems.push("scroll-clamped:" + savedBox.key);
      actions.push({ kind: "scrollContainer", key: savedBox.key, scrollLeft: savedBox.scrollLeft, scrollTop: clampedTop });
    }
  }

  const status = missingItems.length > 0 || manualRequired.length > 0 || preservedHumanState.length > 0 ? "partial" : "exact";
  return {
    readOnly: true,
    completeClone: false,
    status,
    sameDocument,
    actions,
    skipped,
    preservedHumanState,
    missingItems,
    manualRequired,
  };
}

export interface SnapshotNodeInput {
  key: string;
  recordKey: string;
  value?: string;
  inViewport: boolean;
  bounds?: { x: number; y: number; w: number; h: number };
  domId?: string;
}

export interface StoredSnapshotNode extends SnapshotNodeInput {
  nodeRef: number;
  resourceRevision: number;
  geometryRevision: number;
}

export interface SnapshotCaptureInput {
  documentEpoch: string;
  resourceRevision: number;
  geometryRevision: number;
  truncated: boolean;
  nodes: SnapshotNodeInput[];
  sinceSeq?: number;
}

interface StoredGeneration {
  readerId: string;
  snapshotSeq: number;
  documentEpoch: string;
  resourceRevision: number;
  geometryRevision: number;
  truncated: boolean;
  nodes: StoredSnapshotNode[];
  byKey: Map<string, StoredSnapshotNode>;
  byRef: Map<number, StoredSnapshotNode>;
}

/** Multi-reader snapshot store (C11). Each reader retains at most
 * maxGenerationsPerReader generations and never invalidates another reader's
 * refs. Node refs increase monotonically and are never reused. */
export function createReaderSnapshotStore(options: { maxGenerationsPerReader?: number; maxPageNodes?: number } = {}) {
  const maxPerReader = Math.max(1, Math.min(options.maxGenerationsPerReader ?? 2, 16));
  const maxPageNodes = Math.max(1, options.maxPageNodes ?? 2000);
  const readers = new Map<string, StoredGeneration[]>();
  const globalOrder: StoredGeneration[] = [];
  let nextRef = 1;
  let nextSeq = 1;

  const totalNodes = () => globalOrder.reduce((sum, g) => sum + g.nodes.length, 0);
  const removeGeneration = (gen: StoredGeneration) => {
    const list = readers.get(gen.readerId);
    if (list) {
      const idx = list.indexOf(gen);
      if (idx >= 0) list.splice(idx, 1);
      if (!list.length) readers.delete(gen.readerId);
    }
    const gi = globalOrder.indexOf(gen);
    if (gi >= 0) globalOrder.splice(gi, 1);
  };
  const sameBounds = (a?: SnapshotNodeInput["bounds"], b?: SnapshotNodeInput["bounds"]) =>
    a?.x === b?.x && a?.y === b?.y && a?.w === b?.w && a?.h === b?.h;

  function computeDiff(prev: StoredGeneration, input: SnapshotCaptureInput, allocated: StoredSnapshotNode[]) {
    const added: StoredSnapshotNode[] = [];
    const removed: StoredSnapshotNode[] = [];
    const moved: StoredSnapshotNode[] = [];
    const changed: StoredSnapshotNode[] = [];
    const invalidated: StoredSnapshotNode[] = [];
    const unobserved: StoredSnapshotNode[] = [];
    const nextByKey = new Map(allocated.map((n) => [n.key, n]));
    for (const node of allocated) {
      const old = prev.byKey.get(node.key);
      if (!old) {
        added.push(node);
      } else if (old.recordKey !== node.recordKey || (old.domId && node.domId && old.domId !== node.domId)) {
        invalidated.push(node);
      } else if (!node.inViewport) {
        unobserved.push(node);
      } else {
        if (old.value !== node.value) changed.push(node);
        if (!sameBounds(old.bounds, node.bounds)) moved.push(node);
      }
    }
    for (const old of prev.nodes) {
      if (!nextByKey.has(old.key)) removed.push(old);
    }
    return { added, removed, moved, changed, invalidated, unobserved };
  }

  function resolveBaseline(readerId: string, sinceSeq: number | undefined, input: SnapshotCaptureInput) {
    if (sinceSeq === undefined) return { base: null, resetReason: null as string | null };
    const list = readers.get(readerId) ?? [];
    const base = list.find((g) => g.snapshotSeq === sinceSeq);
    if (!base) return { base: null, resetReason: "HISTORY_EVICTED" };
    if (base.documentEpoch !== input.documentEpoch) return { base: null, resetReason: "DOCUMENT_CHANGED" };
    if (base.truncated !== input.truncated) return { base: null, resetReason: "TRUNCATION_CHANGED" };
    const seenKeys = new Set<string>();
    for (const n of input.nodes) {
      if (seenKeys.has(n.key)) return { base: null, resetReason: "AMBIGUOUS_ANCHOR" };
      seenKeys.add(n.key);
    }
    return { base, resetReason: null };
  }

  function allocateNodes(prev: StoredGeneration | null, input: SnapshotCaptureInput): StoredSnapshotNode[] {
    return input.nodes.map((node) => {
      const old = prev?.byKey.get(node.key);
      const reuse = old && prev?.documentEpoch === input.documentEpoch &&
        old.recordKey === node.recordKey &&
        (!old.domId || !node.domId || old.domId === node.domId);
      return {
        ...node,
        nodeRef: reuse ? old.nodeRef : nextRef++,
        resourceRevision: input.resourceRevision,
        geometryRevision: input.geometryRevision,
      };
    });
  }

  return {
    capture(readerId: string, input: SnapshotCaptureInput) {
      const { base, resetReason } = resolveBaseline(readerId, input.sinceSeq, input);
      const allocated = allocateNodes(base, input);
      const diff = base && !resetReason ? computeDiff(base, input, allocated) : null;
      const gen: StoredGeneration = {
        readerId,
        snapshotSeq: nextSeq++,
        documentEpoch: input.documentEpoch,
        resourceRevision: input.resourceRevision,
        geometryRevision: input.geometryRevision,
        truncated: input.truncated,
        nodes: allocated,
        byKey: new Map(allocated.map((n) => [n.key, n])),
        byRef: new Map(allocated.map((n) => [n.nodeRef, n])),
      };
      const list = readers.get(readerId) ?? [];
      list.push(gen);
      readers.set(readerId, list);
      globalOrder.push(gen);
      let evictedGenerations = 0;
      while (list.length > maxPerReader) {
        removeGeneration(list[0]);
        evictedGenerations++;
      }
      while (globalOrder.length > 1 && totalNodes() > maxPageNodes) {
        removeGeneration(globalOrder[0]);
        evictedGenerations++;
      }
      return {
        readerId,
        snapshotSeq: gen.snapshotSeq,
        documentEpoch: gen.documentEpoch,
        resourceRevision: gen.resourceRevision,
        geometryRevision: gen.geometryRevision,
        truncated: gen.truncated,
        resetRequired: resetReason !== null,
        reason: resetReason,
        evictedGenerations,
        nodes: gen.nodes,
        diff,
      };
    },
    diffSince(readerId: string, sinceSeq: number, input: SnapshotCaptureInput) {
      const { base, resetReason } = resolveBaseline(readerId, sinceSeq, input);
      if (resetReason || !base) {
        return { readerId, resetRequired: true, reason: resetReason ?? "HISTORY_EVICTED", diff: null };
      }
      const allocated = allocateNodes(base, input);
      return {
        readerId,
        resetRequired: false,
        reason: null,
        documentEpoch: input.documentEpoch,
        diff: computeDiff(base, input, allocated),
      };
    },
    validateRef(readerId: string, snapshotSeq: number, nodeRef: number) {
      const list = readers.get(readerId) ?? [];
      const gen = list.find((g) => g.snapshotSeq === snapshotSeq);
      if (!gen) return { valid: false, reason: "HISTORY_EVICTED" };
      const node = gen.byRef.get(nodeRef);
      if (!node) return { valid: false, reason: "NODE_REF_UNKNOWN" };
      return { valid: true, documentEpoch: gen.documentEpoch, recordKey: node.recordKey, key: node.key };
    },
    stats() {
      return { readers: readers.size, generations: globalOrder.length, totalNodes: totalNodes(), nextRef };
    },
  };
}
