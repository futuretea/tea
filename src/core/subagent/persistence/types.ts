import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import type { SubagentCapability } from "../../config-schema.js";
import { truncateHeadTail } from "../../guard/output-truncation.js";
import { clipRedactedPreview } from "../../guard/redacted-preview.js";
import { redactHighConfidenceSecrets } from "../../guard/secret-redact.js";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import type { SubagentUsageTotals } from "../activity-log.js";

export const DEFAULT_MAX_PERSISTED_SUBAGENT_RUNS = 128;
export const DEFAULT_PERSISTED_SUBAGENT_TTL_MS = 24 * 60 * 60 * 1_000;
export const MAX_PERSISTED_SUBAGENT_SUMMARY_CHARS = 16_000;
export const MAX_PERSISTED_SUBAGENT_PROMPT_CHARS = 8_000;
export const MAX_SUBAGENT_ARTIFACTS = 16;
const SPILL_ANCHOR_RE = /tea-subagent-[A-Za-z0-9._-]{1,64}(?:\/output\.log|\.txt)(?![A-Za-z0-9_/-]|\.[A-Za-z0-9])/g;
const SPILL_PREFIX_STOP_RE = /[\r\n\t"'`<>[\]{},;:=|?!：，。、；！？（）【】《》“”‘’]/;
const SPILL_CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff]/;
const SPILL_SAVED_PHRASE_PREFIX_RE = /full output saved to\s+$/i;
const MAX_SPILL_PATH_PREFIX_SCAN_CHARS = 1_024;

export interface SubagentArtifactRef {
  readonly kind: "spill" | "file" | "output";
  readonly path: string;
  readonly label?: string;
}

export interface PersistedSubagentRunRecord {
  readonly id: string;
  readonly parentSessionId?: string;
  readonly parentRunId?: string;
  readonly parentToolCallId?: string;
  readonly batchId?: string;
  readonly role: string;
  readonly agent?: string;
  readonly capability: SubagentCapability;
  readonly cwd: string;
  readonly model?: string;
  readonly effort?: string;
  readonly prompt: string;
  readonly promptHash: string;
  readonly status: string;
  readonly summary: string;
  readonly turnsUsed: number;
  readonly durationMs: number;
  readonly toolCalls: number;
  readonly usage: SubagentUsageTotals;
  readonly mutated: boolean;
  readonly resumedCount: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly completedAt?: number;
  readonly expiresAt: number;
  readonly checkpointFile?: string;
  readonly checkpointMessageCount: number;
  readonly childSessionId?: string;
  readonly disclosedContextPaths?: readonly string[];
  readonly artifacts: readonly SubagentArtifactRef[];
}

export interface PersistedSubagentEntrySnapshot {
  id: string;
  role: string;
  agent?: string;
  capability: SubagentCapability;
  cwd: string;
  model?: string;
  effort?: string;
  prompt: string;
  status: string;
  summary: string;
  turnsUsed: number;
  durationMs: number;
  toolCalls: number;
  usage: SubagentUsageTotals;
  mutated: boolean;
  resumedCount: number;
  completedAt: number;
  sessionId?: string;
  disclosedContextPaths?: string[];
  artifacts?: SubagentArtifactRef[];
  messages: unknown[];
}

export interface PersistedSubagentCheckpoint {
  readonly version: number;
  readonly id: string;
  readonly savedAt: number;
  readonly messages: readonly unknown[];
}

export type PersistedRecoveryFailureCode =
  | "not_found"
  | "expired"
  | "cwd_mismatch"
  | "agent_mismatch"
  | "write_confirmation_required"
  | "missing_checkpoint";

export type PersistedRecoveryResult =
  | { readonly ok: true; readonly entry: PersistedSubagentEntrySnapshot; readonly record: PersistedSubagentRunRecord }
  | { readonly ok: false; readonly code: PersistedRecoveryFailureCode; readonly error: string; readonly record?: PersistedSubagentRunRecord };

export interface SubagentPersistenceStoreOptions {
  readonly maxEntries?: number;
  readonly ttlMs?: number;
  readonly now?: () => number;
}

export interface SubagentPersistenceContext {
  readonly parentSessionId?: string;
  readonly parentRunId?: string;
  readonly parentToolCallId?: string;
  readonly batchId?: string;
  readonly artifacts?: readonly SubagentArtifactRef[];
}

export function isReadonlyPersistedCapability(capability: SubagentCapability): boolean {
  return capability === "readonly" || capability === "readonly-shell";
}

export function computeSubagentPromptHash(prompt: string): string {
  return createHash("sha256").update(prompt.trim()).digest("hex").slice(0, 16);
}

export function redactPersistedText(raw: string): string {
  return raw ? redactHighConfidenceSecrets(raw).text : raw;
}

/**
 * Redacts high-confidence secrets BEFORE bounding length with head+tail truncation
 * (never spilling to extra temp files) so stored summaries/prompts stay bounded.
 */
export function boundStoredSubagentText(raw: string, maxChars: number, alreadyRedacted = false): string {
  if (!raw) return raw;
  const redacted = alreadyRedacted ? raw : redactPersistedText(raw);
  if (redacted.length <= maxChars) return redacted;
  return truncateHeadTail(redacted, { maxChars }).text;
}

export function isSubagentArtifactAvailable(filePath: string): boolean {
  const trimmed = filePath.trim();
  if (!trimmed) return false;
  try {
    const st = lstatSync(trimmed);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

export function formatSubagentArtifactLine(
  ref: SubagentArtifactRef,
  checkAvailable: (filePath: string) => boolean = isSubagentArtifactAvailable,
): string {
  if (checkAvailable(ref.path)) {
    return `[${ref.kind}] ${sanitizeTerminalInlineText(ref.path, { collapseWhitespace: false })}`;
  }
  const safeLabel = ref.label ? sanitizeTerminalInlineText(ref.label) : "output file";
  return `[${ref.kind}] (${safeLabel} expired — temporary file cleaned up; summary retained)`;
}

interface SpillPathSpan {
  readonly start: number;
  readonly end: number;
  readonly path: string;
}

type SpillSlashKind = "skip_url" | "root_stop" | "root_continue" | "inner";

function isPrecededBySlashSegment(text: string, slashIdx: number, minIndex: number): boolean {
  for (let j = slashIdx - 1; j >= minIndex; j -= 1) {
    const c = text[j]!;
    if (c === "/") return true;
    if (SPILL_PREFIX_STOP_RE.test(c) || c === "(" || c === ")") return false;
    if (/\s/.test(c)) {
      let k = j - 1;
      while (k >= minIndex && /\s/.test(text[k]!)) k -= 1;
      if (k >= minIndex && SPILL_CJK_CHAR_RE.test(text[k]!)) {
        j = k + 1;
        continue;
      }
      return false;
    }
  }
  return false;
}

function classifySpillSlash(
  text: string,
  i: number,
  slashBeforeAnchor: number,
  minIndex: number,
): SpillSlashKind {
  if (i > 1 && text[i - 1] === "/") {
    if (text[i - 2] === ":") return "skip_url";
    if (text[i - 2] === "/") return "root_stop";
  }
  const prev = i > 0 ? text[i - 1]! : "";
  if (
    i < slashBeforeAnchor &&
    prev &&
    SPILL_CJK_CHAR_RE.test(prev) &&
    /[A-Za-z0-9]/.test(text[i + 1] ?? "") &&
    !isPrecededBySlashSegment(text, i, minIndex)
  ) {
    return "root_stop";
  }
  return i === 0 || !/[A-Za-z0-9._/-]/.test(prev) ? "root_continue" : "inner";
}

function isSpillPrefixBoundary(text: string, i: number): boolean {
  const ch = text[i]!;
  if (SPILL_PREFIX_STOP_RE.test(ch)) return true;
  if (/\s/.test(ch)) return text[i + 1] === "/";
  return ch === "." && /\s/.test(text[i + 1] ?? "");
}

function findSpillPathStart(text: string, slashBeforeAnchor: number, minIndex: number): number {
  const scanFloor = Math.max(minIndex, slashBeforeAnchor - MAX_SPILL_PATH_PREFIX_SCAN_CHARS);
  let bestRootSlash = -1;
  let parenDepth = 0;
  for (let i = slashBeforeAnchor; i >= scanFloor; i -= 1) {
    const ch = text[i]!;
    if (ch === ")") {
      parenDepth += 1;
      continue;
    }
    if (ch === "(") {
      if (parenDepth === 0) break;
      parenDepth -= 1;
      continue;
    }
    if (ch === "/") {
      if (parenDepth > 0) continue;
      const kind = classifySpillSlash(text, i, slashBeforeAnchor, scanFloor);
      if (kind === "skip_url") return -1;
      if (kind === "root_stop") return i;
      if (kind === "root_continue") bestRootSlash = i;
      continue;
    }
    if (isSpillPrefixBoundary(text, i)) break;
  }
  return bestRootSlash;
}

function isOverlappingAnySpan(start: number, end: number, spans: readonly SpillPathSpan[]): boolean {
  return spans.some((s) => start < s.end && end > s.start);
}

function hasValidKnownPathBoundaries(text: string, start: number, end: number): boolean {
  if (start > 0) {
    const prev = text[start - 1]!;
    const isFileUriRoot = start > 1 && prev === "/" && text[start - 2] === "/";
    if (!isFileUriRoot && /[A-Za-z0-9._/-]/.test(prev)) return false;
  }
  if (end < text.length && /^(?:[A-Za-z0-9_/-]|\.[A-Za-z0-9])/.test(text.slice(end, end + 2))) {
    return false;
  }
  return true;
}

function findKnownSpillArtifactSpans(
  text: string,
  knownArtifacts?: readonly SubagentArtifactRef[],
): SpillPathSpan[] {
  if (!text || !knownArtifacts || knownArtifacts.length === 0) return [];
  const uniquePaths = Array.from(
    new Set(knownArtifacts.filter((a) => a.kind === "spill").map((a) => a.path.trim()).filter(Boolean)),
  ).sort((a, b) => b.length - a.length);
  const spans: SpillPathSpan[] = [];
  for (const path of uniquePaths) {
    let from = 0;
    while (from < text.length) {
      const idx = text.indexOf(path, from);
      if (idx < 0) break;
      const end = idx + path.length;
      if (hasValidKnownPathBoundaries(text, idx, end) && !isOverlappingAnySpan(idx, end, spans)) {
        spans.push({ start: idx, end, path });
      }
      from = end;
    }
  }
  return spans;
}

function findSpillPathSpans(text: string): SpillPathSpan[] {
  if (!text || !text.includes("tea-subagent-")) return [];
  const spans: SpillPathSpan[] = [];
  SPILL_ANCHOR_RE.lastIndex = 0;
  for (const match of text.matchAll(SPILL_ANCHOR_RE)) {
    const anchorStart = match.index ?? -1;
    if (anchorStart <= 0 || text[anchorStart - 1] !== "/") continue;
    const minIndex = spans.length > 0 ? spans[spans.length - 1]!.end : 0;
    const start = findSpillPathStart(text, anchorStart - 1, minIndex);
    if (start < 0) continue;
    const end = anchorStart + match[0].length;
    if (start < minIndex) continue;
    spans.push({ start, end, path: text.slice(start, end) });
  }
  return spans;
}

function collectSpillPathSpans(
  text: string,
  knownArtifacts?: readonly SubagentArtifactRef[],
): SpillPathSpan[] {
  const known = findKnownSpillArtifactSpans(text, knownArtifacts);
  const scanned = findSpillPathSpans(text).filter((s) => !isOverlappingAnySpan(s.start, s.end, known));
  if (known.length === 0) return scanned;
  if (scanned.length === 0) return known.sort((a, b) => a.start - b.start);
  return [...known, ...scanned].sort((a, b) => a.start - b.start);
}

export function rewriteExpiredSpillPathsInText(
  text: string,
  checkAvailable: (filePath: string) => boolean = isSubagentArtifactAvailable,
  knownArtifacts?: readonly SubagentArtifactRef[],
): string {
  const spans = collectSpillPathSpans(text, knownArtifacts);
  if (spans.length === 0) return text;
  let out = "";
  let cursor = 0;
  for (const span of spans) {
    if (checkAvailable(span.path)) {
      out += text.slice(cursor, span.end);
      cursor = span.end;
      continue;
    }
    const before = text.slice(cursor, span.start);
    const phrase = SPILL_SAVED_PHRASE_PREFIX_RE.exec(before);
    if (phrase) {
      out += before.slice(0, before.length - phrase[0].length);
      out += "full output expired (temporary file cleaned up)";
    } else {
      out += before;
      out += "[expired temporary output file]";
    }
    cursor = span.end;
  }
  out += text.slice(cursor);
  return out;
}

/**
 * Validates and rewrites expired temporary spill paths BEFORE redacting and clipping
 * a summary/prompt preview so CLI lists, tab completions, and TUI previews never leak
 * dead spill paths (even partial prefixes split across the clip boundary).
 */
export function formatSubagentSummaryPreview(
  text: string,
  maxChars: number,
  checkAvailable: (filePath: string) => boolean = isSubagentArtifactAvailable,
  knownArtifacts?: readonly SubagentArtifactRef[],
): string {
  return clipRedactedPreview(rewriteExpiredSpillPathsInText(text, checkAvailable, knownArtifacts), maxChars);
}

export function extractSubagentArtifactRefs(
  summary: string,
  extra?: readonly SubagentArtifactRef[],
): SubagentArtifactRef[] {
  const seen = new Set<string>();
  const out: SubagentArtifactRef[] = [];
  for (const ref of extra ?? []) {
    const cleanPath = ref.path.trim();
    if (!cleanPath || seen.has(cleanPath)) continue;
    seen.add(cleanPath);
    out.push({ kind: ref.kind, path: cleanPath, ...(ref.label ? { label: redactPersistedText(ref.label) } : {}) });
  }
  for (const span of collectSpillPathSpans(summary, extra)) {
    const path = span.path.trim();
    if (!path || seen.has(path)) continue;
    seen.add(path);
    out.push({ kind: "spill", path, label: "spilled output" });
  }
  return out.length > MAX_SUBAGENT_ARTIFACTS ? out.slice(-MAX_SUBAGENT_ARTIFACTS) : out;
}

export function formatDuplicateDispatchMessage(record: PersistedSubagentRunRecord, toolCallId: string): string {
  if (record.status === "running") {
    return `[subagent] Duplicate dispatch prevented for tool call ${toolCallId}: run #${record.id} (@${record.role} [${record.capability}]) is already recorded as running. Inspect workspace state or resume explicitly with resume="${record.id}".`;
  }
  if (!isReadonlyPersistedCapability(record.capability) || record.mutated) {
    return `[subagent] Duplicate mutating dispatch prevented for tool call ${toolCallId}: run #${record.id} (@${record.role} [${record.capability}], status=${record.status}) was already dispatched. Inspect workspace state before re-running or resuming explicitly with allowWriteRecovery=true.`;
  }
  const safeSummary = record.summary
    ? rewriteExpiredSpillPathsInText(record.summary, isSubagentArtifactAvailable, record.artifacts)
    : "";
  const summaryPart = safeSummary ? `\n\nRecorded summary:\n${safeSummary}` : "";
  return `[subagent] Duplicate read-only dispatch prevented for tool call ${toolCallId}: run #${record.id} (@${record.role} [${record.capability}], status=${record.status}) already completed. Resume explicitly with resume="${record.id}" to continue.${summaryPart}`;
}

export function buildPersistedRunSnapshot(
  record: PersistedSubagentRunRecord,
  messages: readonly unknown[],
): PersistedSubagentEntrySnapshot {
  return {
    id: record.id,
    role: record.role,
    agent: record.agent,
    capability: record.capability,
    cwd: record.cwd,
    model: record.model,
    effort: record.effort,
    prompt: record.prompt,
    status: record.status === "running" ? "aborted" : record.status,
    summary: record.summary,
    turnsUsed: record.turnsUsed,
    durationMs: record.durationMs,
    toolCalls: record.toolCalls,
    usage: { ...record.usage },
    mutated: record.mutated,
    resumedCount: record.resumedCount,
    completedAt: record.completedAt ?? record.updatedAt,
    ...(record.childSessionId ? { sessionId: record.childSessionId } : {}),
    ...(record.disclosedContextPaths ? { disclosedContextPaths: [...record.disclosedContextPaths] } : {}),
    ...(record.artifacts.length > 0 ? { artifacts: record.artifacts.map((a) => ({ ...a })) } : {}),
    messages: [...messages],
  };
}
