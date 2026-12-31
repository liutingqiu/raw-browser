/** Pure helpers for C10 (4-layer DOM/AX/layout/pixel alignment with explicit
 * conflict surfacing) and C12 (coverage-bounded virtual list collection that
 * yields immediately on human scroll and proves completeness only when total,
 * key range, version and conflicts are all clean). */

export interface FourLayerInput {
  dom: {
    supported: boolean;
    nodeKey?: string;
    text?: string;
    label?: string;
    enabled?: boolean;
    sampleEpoch: number;
    rect?: { x: number; y: number; width: number; height: number };
  };
  ax: {
    supported: boolean;
    role?: string;
    name?: string;
    disabled?: boolean;
    sampleEpoch: number;
  };
  layout: {
    supported: boolean;
    hitTestMatch?: boolean;
    occluded?: boolean;
    crossOriginFrame?: boolean;
    transformResolved?: boolean;
    dpr?: number;
    zoom?: number;
    sampleEpoch: number;
  };
  pixel?: {
    supported: boolean;
    sampleEpoch: number;
    viewportMatch: boolean;
    hasOverlayArtifact?: boolean;
    ocrText?: string;
    confidence?: number;
  };
}

export function alignFourLayerObservation(input: FourLayerInput) {
  const conflicts: string[] = [];
  const restrictions: string[] = [];
  if (!input.dom.supported) restrictions.push("DOM_UNAVAILABLE");
  if (!input.ax.supported) restrictions.push("AX_UNAVAILABLE");
  if (!input.layout.supported) restrictions.push("LAYOUT_UNAVAILABLE");
  if (input.layout.crossOriginFrame) restrictions.push("CROSS_ORIGIN_RESTRICTED");
  if (input.layout.transformResolved === false) restrictions.push("FRAME_TRANSFORM_UNRESOLVED");
  if (input.layout.occluded) conflicts.push("TARGET_OCCLUDED");
  if (input.layout.hitTestMatch === false) conflicts.push("HIT_TEST_MISMATCH");
  if (input.dom.enabled === false || input.ax.disabled === true) conflicts.push("CONTROL_DISABLED");

  if (input.dom.sampleEpoch !== input.ax.sampleEpoch || input.dom.sampleEpoch !== input.layout.sampleEpoch) {
    conflicts.push("SAMPLE_EPOCH_MISMATCH");
  }
  const domName = (input.dom.label ?? input.dom.text ?? "").trim();
  const axName = (input.ax.name ?? "").trim();
  if (domName && axName && domName !== axName) {
    conflicts.push("DOM_AX_NAME_MISMATCH");
  }
  if (input.pixel) {
    if (input.pixel.sampleEpoch !== input.dom.sampleEpoch) conflicts.push("PIXEL_EPOCH_MISMATCH");
    if (!input.pixel.viewportMatch) conflicts.push("VIEWPORT_MISMATCH");
    if (input.pixel.hasOverlayArtifact) conflicts.push("OVERLAY_CONTAMINATION");
    if (typeof input.pixel.ocrText === "string" && domName && input.pixel.ocrText.trim() !== domName) {
      conflicts.push("DOM_PIXEL_CONFLICT");
    }
  }
  // Pixel confidence alone can never authorize a write.
  const mayDispatch = conflicts.length === 0 && restrictions.length === 0 && input.dom.enabled !== false;
  return {
    mayDispatch,
    recommendationOnly: !mayDispatch,
    conflicts,
    restrictions,
    layers: {
      dom: input.dom,
      ax: input.ax,
      layout: input.layout,
      pixel: input.pixel ?? null,
    },
  };
}

export interface VirtualRow {
  key: string;
  version: string;
  value: string;
}

export interface VirtualWindow {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  rows: VirtualRow[];
  loading?: boolean;
  loadFailed?: boolean;
  sortSignature: string;
  expectedTotal?: number;
  hasNext?: boolean;
  humanScrolled?: boolean;
}

export function createVirtualListCollector(options: {
  maxSteps?: number;
  maxRows?: number;
  maxMs?: number;
  maxStalledSteps?: number;
  now?: () => number;
} = {}) {
  const now = options.now ?? (() => Date.now());
  const maxSteps = Math.max(1, options.maxSteps ?? 500);
  const maxRows = Math.max(1, options.maxRows ?? 20_000);
  const maxMs = Math.max(1, options.maxMs ?? 15_000);
  const maxStalledSteps = Math.max(1, options.maxStalledSteps ?? 3);
  const startedAt = now();

  const seen = new Map<string, VirtualRow>();
  const conflicts: Array<{ key: string; first: VirtualRow; second: VirtualRow }> = [];
  const gaps: string[] = [];
  const windows: Array<{ scrollTop: number; firstKey: string | null; lastKey: string | null; count: number }> = [];
  let steps = 0;
  let duplicateRows = 0;
  let stalledSteps = 0;
  let initialSort: string | null = null;
  let initialVersion: string | null = null;
  let consistentVersion = true;
  let sortChanged = false;
  let stopped = false;
  let stopReason: string | null = null;
  let restoreAllowed = true;
  let lastWindowKeys: Set<string> | null = null;
  let expectedTotal: number | null = null;
  let reachedEnd = false;

  const stop = (reason: string, allowRestore: boolean) => {
    stopped = true;
    stopReason = reason;
    if (!allowRestore) restoreAllowed = false;
  };

  return {
    pushWindow(win: VirtualWindow) {
      if (stopped) return this.report();
      if (win.humanScrolled) {
        stop("HUMAN_SCROLL_YIELD", false);
        return this.report();
      }
      if (win.loadFailed) {
        stop("LOADING_FAILED", true);
        return this.report();
      }
      steps++;
      if (now() - startedAt > maxMs) {
        stop("TIME_BUDGET_EXHAUSTED", true);
        return this.report();
      }
      if (initialSort === null) initialSort = win.sortSignature;
      else if (win.sortSignature !== initialSort) {
        sortChanged = true;
        stop("SORT_CHANGED", true);
        return this.report();
      }
      if (win.expectedTotal !== undefined) expectedTotal = win.expectedTotal;
      const curKeys = new Set(win.rows.map((r) => r.key));
      if (lastWindowKeys && win.rows.length > 0) {
        const overlap = win.rows.some((r) => lastWindowKeys!.has(r.key));
        if (!overlap) gaps.push("gap-at-scroll-" + win.scrollTop);
      }
      let addedHere = 0;
      for (const row of win.rows) {
        if (initialVersion === null) initialVersion = row.version;
        else if (row.version !== initialVersion) consistentVersion = false;
        const prev = seen.get(row.key);
        if (!prev) {
          seen.set(row.key, row);
          addedHere++;
        } else if (prev.value !== row.value || prev.version !== row.version) {
          conflicts.push({ key: row.key, first: prev, second: row });
        } else {
          duplicateRows++;
        }
      }
      windows.push({
        scrollTop: win.scrollTop,
        firstKey: win.rows[0]?.key ?? null,
        lastKey: win.rows.at(-1)?.key ?? null,
        count: win.rows.length,
      });
      lastWindowKeys = curKeys;
      if (addedHere === 0 && !win.loading) {
        stalledSteps++;
        if (stalledSteps >= maxStalledSteps && win.hasNext !== false) {
          stop("NO_PROGRESS", true);
          return this.report();
        }
      } else {
        stalledSteps = 0;
      }
      const atBottom = win.scrollTop + win.clientHeight >= win.scrollHeight;
      if (win.hasNext === false || (atBottom && !win.loading)) {
        reachedEnd = true;
        stop("REACHED_END", true);
      } else if (seen.size >= maxRows) {
        stop("ROW_BUDGET_EXHAUSTED", true);
      } else if (steps >= maxSteps) {
        stop("STEP_BUDGET_EXHAUSTED", true);
      }
      return this.report();
    },
    report() {
      const complete = reachedEnd &&
        expectedTotal !== null &&
        seen.size === expectedTotal &&
        gaps.length === 0 &&
        conflicts.length === 0 &&
        !sortChanged &&
        consistentVersion;
      const coverage = complete ? "complete" : seen.size === 0 ? "unknown" : "partial";
      return {
        coverage,
        complete,
        stopped,
        stopReason,
        restoreAllowed,
        uniqueCount: seen.size,
        expectedTotal,
        duplicateRows,
        steps,
        windowCount: windows.length,
        gapCount: gaps.length,
        gaps: [...gaps],
        conflictCount: conflicts.length,
        conflicts: [...conflicts],
        sortChanged,
        consistentVersion,
      };
    },
    rows() {
      return [...seen.values()];
    },
  };
}
