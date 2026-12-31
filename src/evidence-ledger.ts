/** Pure helpers for C06 (attributed table/field evidence with locale, units,
 * footnotes, truncation and conflict retention) and C07 (task-level artifact
 * lineage connecting download GUIDs, local file versions, upload selection
 * and authoritative site receipts without ever deleting user files). */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export type RelationStatus = "confirmed" | "ambiguous" | "unknown" | "rejected";
export type FieldSourceStatus = "located" | "missing_source" | "ambiguous" | "conflict";

export interface TableCellInput {
  row: number;
  col: number;
  rowspan?: number;
  colspan?: number;
  raw: string;
  isHeader?: boolean;
  footnoteKeys?: string[];
  semanticPath?: string;
}

export interface TableEvidenceInput {
  origin: string;
  frameId: string;
  page: number;
  observedAt: number;
  expiresAt?: number;
  revision?: string;
  locale?: string;
  currency?: string;
  unit?: string;
  columnMeanings?: Record<string, string>;
  unreadRanges?: string[];
  truncated?: boolean;
  dedupeMode?: string;
  footnotes?: Record<string, string>;
  cells: TableCellInput[];
}

export interface AttributedField {
  row: number;
  col: number;
  rowHeader: string | null;
  colHeader: string | null;
  raw: string;
  value: string | number | null;
  unit: string | null;
  currency: string | null;
  locale: string | null;
  origin: string;
  frameId: string;
  page: number;
  observedAt: number;
  expiresAt: number | null;
  revision: string | null;
  semanticPath: string | null;
  footnotes: string[];
  rule: string | null;
  limits: { truncated: boolean; unreadRanges: string[]; dedupeMode: string | null };
  sourceStatus: FieldSourceStatus;
  reason: string | null;
}

export function parseChineseDate(raw: string): { iso: string | null; rule: string | null; reason: string | null } {
  const m = /^(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日$/.exec(String(raw ?? "").trim());
  if (!m) return { iso: null, rule: null, reason: "NOT_CHINESE_DATE" };
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) {
    return { iso: null, rule: "zh-date-v1", reason: "INVALID_CALENDAR_DATE" };
  }
  const iso = `${m[1]}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return { iso, rule: "zh-date-v1", reason: null };
}

/** Parse a localized decimal string only when locale, unit/currency, and column
 * meaning are explicitly supplied. Never guesses European vs US separators. */
export function parseLocalizedNumber(
  raw: string,
  context: { locale?: string; currency?: string; unit?: string; columnMeaning?: string },
): { value: number | null; rule: string | null; status: FieldSourceStatus; reason: string | null } {
  const text = String(raw ?? "").trim();
  const hasNumericShape = /^[-+]?[\d.,\s]+(?:\s*(?:EUR|USD|CNY|JPY|GBP))?$/i.test(text);
  if (!hasNumericShape) return { value: null, rule: null, status: "located", reason: null };
  const hasUnitOrCurrency = Boolean(context.currency || context.unit || /(?:EUR|USD|CNY|JPY|GBP)$/i.test(text));
  if (!context.locale || !hasUnitOrCurrency || !context.columnMeaning) {
    return { value: null, rule: null, status: "ambiguous", reason: "LOCALE_CURRENCY_OR_MEANING_MISSING" };
  }
  const numericOnly = text.replace(/\s*(?:EUR|USD|CNY|JPY|GBP)$/i, "").replace(/\s+/g, "");
  const commaDecimal = /^(?:es|de|fr|it|pt)(?:-|$)/i.test(context.locale);
  if (commaDecimal) {
    if (!/^[-+]?(?:\d{1,3}(?:\.\d{3})*|\d+)(?:,\d+)?$/.test(numericOnly)) {
      return { value: null, rule: "comma-decimal-v1", status: "ambiguous", reason: "SEPARATOR_CONFLICT" };
    }
    const normalized = numericOnly.replace(/\./g, "").replace(",", ".");
    const num = Number(normalized);
    return Number.isFinite(num)
      ? { value: num, rule: "comma-decimal-v1", status: "located", reason: null }
      : { value: null, rule: "comma-decimal-v1", status: "ambiguous", reason: "NUMBER_OVERFLOW" };
  }
  if (/^(?:en|zh)(?:-|$)/i.test(context.locale)) {
    if (!/^[-+]?(?:\d{1,3}(?:,\d{3})*|\d+)(?:\.\d+)?$/.test(numericOnly)) {
      return { value: null, rule: "dot-decimal-v1", status: "ambiguous", reason: "SEPARATOR_CONFLICT" };
    }
    const normalized = numericOnly.replace(/,/g, "");
    const num = Number(normalized);
    return Number.isFinite(num)
      ? { value: num, rule: "dot-decimal-v1", status: "located", reason: null }
      : { value: null, rule: "dot-decimal-v1", status: "ambiguous", reason: "NUMBER_OVERFLOW" };
  }
  return { value: null, rule: null, status: "ambiguous", reason: "UNSUPPORTED_LOCALE" };
}

/** Expand merged rowspan/colspan cells and produce fully attributed fields. */
export function normalizeEvidenceTable(input: TableEvidenceInput): { fields: AttributedField[]; limits: { truncated: boolean; unreadRanges: string[]; page: number; dedupeMode: string | null } } {
  const grid = new Map<string, TableCellInput>();
  for (const cell of input.cells) {
    const rs = Math.max(1, cell.rowspan ?? 1);
    const cs = Math.max(1, cell.colspan ?? 1);
    for (let dr = 0; dr < rs; dr++) {
      for (let dc = 0; dc < cs; dc++) {
        grid.set(`${cell.row + dr}:${cell.col + dc}`, cell);
      }
    }
  }
  const limits = {
    truncated: input.truncated === true,
    unreadRanges: [...(input.unreadRanges ?? [])],
    dedupeMode: input.dedupeMode ?? null,
  };
  const fields: AttributedField[] = [];
  for (const cell of input.cells) {
    if (cell.isHeader) continue;
    const colHeaderCell = grid.get(`0:${cell.col}`);
    const rowHeaderCell = grid.get(`${cell.row}:0`);
    const colHeader = colHeaderCell?.isHeader ? colHeaderCell.raw : null;
    const rowHeader = rowHeaderCell?.isHeader ? rowHeaderCell.raw : null;
    const columnMeaning = colHeader ? input.columnMeanings?.[colHeader] : undefined;
    const footnoteTexts = (cell.footnoteKeys ?? [])
      .map((k) => input.footnotes?.[k] ?? `missing-footnote:${k}`);
    const hasMissingHeader = !colHeader && !cell.semanticPath;
    const zhDate = parseChineseDate(cell.raw);
    let value: string | number | null = cell.raw;
    let rule: string | null = null;
    let sourceStatus: FieldSourceStatus = hasMissingHeader ? "missing_source" : "located";
    let reason: string | null = hasMissingHeader ? "HEADER_MISSING" : null;
    if (zhDate.iso) {
      value = zhDate.iso;
      rule = zhDate.rule;
    } else if (zhDate.reason === "INVALID_CALENDAR_DATE") {
      value = null;
      rule = zhDate.rule;
      sourceStatus = "ambiguous";
      reason = zhDate.reason;
    } else {
      const parsed = parseLocalizedNumber(cell.raw, {
        locale: input.locale,
        currency: input.currency,
        unit: input.unit,
        columnMeaning,
      });
      if (parsed.status === "ambiguous") {
        value = null;
        rule = parsed.rule;
        sourceStatus = "ambiguous";
        reason = parsed.reason;
      } else if (parsed.value !== null) {
        value = parsed.value;
        rule = parsed.rule;
      }
    }
    fields.push({
      row: cell.row,
      col: cell.col,
      rowHeader,
      colHeader,
      raw: cell.raw,
      value,
      unit: input.unit ?? null,
      currency: input.currency ?? null,
      locale: input.locale ?? null,
      origin: input.origin,
      frameId: input.frameId,
      page: input.page,
      observedAt: input.observedAt,
      expiresAt: input.expiresAt ?? null,
      revision: input.revision ?? null,
      semanticPath: cell.semanticPath ?? null,
      footnotes: footnoteTexts,
      rule,
      limits,
      sourceStatus,
      reason,
    });
  }
  return { fields, limits: { ...limits, page: input.page } };
}

/** Retain both observations whenever DOM text and visual/OCR output disagree. */
export function alignFieldConflict(domRaw: string, visualRaw: string) {
  const same = String(domRaw).trim() === String(visualRaw).trim();
  return same
    ? { status: "located" as const, value: String(domRaw).trim(), observations: { dom: domRaw, visual: visualRaw }, conflict: false }
    : { status: "conflict" as const, value: null, observations: { dom: domRaw, visual: visualRaw }, conflict: true, reason: "DOM_VISUAL_MISMATCH" };
}

export function recheckEvidenceSource(
  record: Pick<AttributedField, "origin" | "revision" | "raw" | "semanticPath" | "expiresAt">,
  live: { origin?: string; revision?: string; raw?: string; found: boolean; permitted: boolean; now: number },
) {
  if (!live.permitted) return { status: "unauthorized" as const, usableAsProof: false };
  if (record.expiresAt !== null && live.now >= record.expiresAt) return { status: "expired" as const, usableAsProof: false };
  if (!live.found) return { status: "missing" as const, usableAsProof: false };
  if (live.origin !== record.origin || (record.revision !== null && live.revision !== record.revision) || live.raw !== record.raw) {
    return { status: "changed" as const, usableAsProof: false, priorRaw: record.raw, liveRaw: live.raw ?? null };
  }
  return { status: "verified" as const, usableAsProof: true };
}

export interface ArtifactRecord {
  artifactId: string;
  taskId: string;
  originalFilename: string;
  currentFilename: string;
  version: number;
  bytes: number;
  sha256: string | null;
  downloadGuid: string | null;
  frameId: string | null;
  targetId: string | null;
  observedAt: number;
  relations: {
    download: RelationStatus;
    localFile: RelationStatus;
    selectedForUpload: RelationStatus;
    siteReceipt: RelationStatus;
  };
  fingerprintScope: {
    provesByteEquality: boolean;
    provesAuthor: false;
    provesSiteIdentity: false;
    provesBusinessValidity: false;
  };
  reasons: string[];
}

function realInside(rootDir: string, candidatePath: string): string {
  const realRoot = fs.realpathSync(rootDir);
  const realTarget = fs.realpathSync(candidatePath);
  const rel = path.relative(realRoot, realTarget);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error("ARTIFACT_PATH_OUTSIDE_ROOT");
  }
  return realTarget;
}

function hashFile(filePath: string): { bytes: number; sha256: string } {
  const data = fs.readFileSync(filePath);
  return { bytes: data.byteLength, sha256: crypto.createHash("sha256").update(data).digest("hex") };
}

/** Task-scoped file artifact lineage ledger (C07). Keeps each relation
 * independent, rejects guessing by filename/time, enforces rootDir boundary,
 * and never deletes user files when clearing task records. */
export function createArtifactLedger(options: { rootDir: string }) {
  const rootDir = path.resolve(options.rootDir);
  const records = new Map<string, ArtifactRecord>();
  const byGuid = new Map<string, string>();

  const makeScope = (hasHash: boolean) => ({
    provesByteEquality: hasHash,
    provesAuthor: false as const,
    provesSiteIdentity: false as const,
    provesBusinessValidity: false as const,
  });

  return {
    registerDownload(entry: {
      taskId: string;
      downloadGuid?: string;
      frameId?: string;
      targetId?: string;
      filename: string;
      state: "complete" | "failed" | "canceled";
      filePath?: string;
      concurrentSameNameCount?: number;
      observedAt?: number;
    }): ArtifactRecord {
      const artifactId = "art-" + crypto.randomUUID();
      const reasons: string[] = [];
      let download: RelationStatus = "confirmed";
      let localFile: RelationStatus = "unknown";
      let bytes = 0;
      let sha256: string | null = null;
      if (!entry.downloadGuid || !entry.frameId || !entry.targetId) {
        download = "unknown";
        reasons.push("DOWNLOAD_ATTRIBUTION_MISSING");
      } else if (entry.state !== "complete") {
        download = "rejected";
        reasons.push("DOWNLOAD_" + entry.state.toUpperCase());
      } else if ((entry.concurrentSameNameCount ?? 1) > 1 && byGuid.has(entry.downloadGuid)) {
        download = "ambiguous";
        reasons.push("CONCURRENT_DUPLICATE_GUID");
      } else if ((entry.concurrentSameNameCount ?? 1) > 1 && !entry.filePath) {
        download = "ambiguous";
        reasons.push("CONCURRENT_SAME_NAME");
      }
      if (download === "confirmed" && entry.filePath) {
        const verifiedPath = realInside(rootDir, entry.filePath);
        const info = hashFile(verifiedPath);
        bytes = info.bytes;
        sha256 = info.sha256;
        if (bytes === 0) {
          localFile = "unknown";
          reasons.push("ZERO_BYTE_FILE");
        } else {
          localFile = "confirmed";
        }
      }
      const record: ArtifactRecord = {
        artifactId,
        taskId: entry.taskId,
        originalFilename: path.basename(entry.filename),
        currentFilename: path.basename(entry.filename),
        version: 1,
        bytes,
        sha256,
        downloadGuid: entry.downloadGuid ?? null,
        frameId: entry.frameId ?? null,
        targetId: entry.targetId ?? null,
        observedAt: entry.observedAt ?? Date.now(),
        relations: {
          download,
          localFile,
          selectedForUpload: "unknown",
          siteReceipt: "unknown",
        },
        fingerprintScope: makeScope(Boolean(sha256)),
        reasons,
      };
      records.set(artifactId, record);
      if (entry.downloadGuid && !byGuid.has(entry.downloadGuid)) byGuid.set(entry.downloadGuid, artifactId);
      return structuredClone(record);
    },

    verifyLocalFile(artifactId: string, filePath: string, observedAt = Date.now()) {
      const record = records.get(artifactId);
      if (!record) throw new Error("ARTIFACT_NOT_FOUND");
      const verifiedPath = realInside(rootDir, filePath);
      const info = hashFile(verifiedPath);
      const name = path.basename(verifiedPath);
      if (info.bytes === 0) {
        record.relations.localFile = "unknown";
        record.reasons.push("ZERO_BYTE_FILE");
        return { status: "unknown" as const, requiresReconfirm: true, reason: "ZERO_BYTE_FILE", record: structuredClone(record) };
      }
      if (record.sha256 && info.sha256 === record.sha256) {
        const renamed = name !== record.currentFilename;
        if (renamed) {
          record.currentFilename = name;
          record.observedAt = observedAt;
          record.reasons.push("RENAMED_FINGERPRINT_MATCH");
        }
        record.relations.localFile = "confirmed";
        return { status: "confirmed" as const, renamed, requiresReconfirm: false, record: structuredClone(record) };
      }
      // Same filename (or different file) with changed bytes must reconfirm.
      record.relations.localFile = "ambiguous";
      record.relations.selectedForUpload = "unknown";
      record.relations.siteReceipt = "unknown";
      record.version += 1;
      record.observedAt = observedAt;
      record.reasons.push("CONTENT_REPLACED");
      return { status: "ambiguous" as const, requiresReconfirm: true, reason: "CONTENT_REPLACED", newBytes: info.bytes, newSha256: info.sha256, record: structuredClone(record) };
    },

    markSelectedForUpload(artifactId: string, observedFilePath?: string) {
      const record = records.get(artifactId);
      if (!record) throw new Error("ARTIFACT_NOT_FOUND");
      if (observedFilePath) {
        const check = this.verifyLocalFile(artifactId, observedFilePath);
        if (check.status !== "confirmed") {
          record.relations.selectedForUpload = "ambiguous";
          return structuredClone(record);
        }
      }
      if (record.relations.localFile !== "confirmed") {
        record.relations.selectedForUpload = "unknown";
        record.reasons.push("LOCAL_FILE_UNCONFIRMED");
        return structuredClone(record);
      }
      record.relations.selectedForUpload = "confirmed";
      // Selecting in <input type="file"> never proves upload completion.
      record.relations.siteReceipt = "unknown";
      return structuredClone(record);
    },

    recordSiteReceipt(artifactId: string, receipt: { accepted: boolean; matchedArtifactId?: string; bytes?: number; sha256?: string }) {
      const record = records.get(artifactId);
      if (!record) throw new Error("ARTIFACT_NOT_FOUND");
      if (!receipt.accepted) {
        record.relations.siteReceipt = "rejected";
        record.reasons.push("SITE_REJECTED_UPLOAD");
        return structuredClone(record);
      }
      const matched = receipt.matchedArtifactId === artifactId &&
        (receipt.bytes === undefined || receipt.bytes === record.bytes) &&
        (receipt.sha256 === undefined || receipt.sha256 === record.sha256);
      record.relations.siteReceipt = matched ? "confirmed" : "ambiguous";
      if (!matched) record.reasons.push("SITE_RECEIPT_MISMATCH");
      return structuredClone(record);
    },

    get(artifactId: string) {
      const r = records.get(artifactId);
      return r ? structuredClone(r) : null;
    },

    clearTaskRecords(taskId: string) {
      let cleared = 0;
      for (const [id, r] of [...records.entries()]) {
        if (r.taskId === taskId) {
          records.delete(id);
          if (r.downloadGuid && byGuid.get(r.downloadGuid) === id) byGuid.delete(r.downloadGuid);
          cleared++;
        }
      }
      return { taskId, clearedRecords: cleared, deletedUserFiles: 0 };
    },
  };
}
