import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import type { SubagentCapability } from "../../config-schema.js";
import { truncateHeadTail } from "../../guard/output-truncation.js";
import { redactHighConfidenceSecrets } from "../../guard/secret-redact.js";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import type { SubagentUsageTotals } from "../activity-log.js";

export const DEFAULT_MAX_PERSISTED_SUBAGENT_RUNS = 128;
export const DEFAULT_PERSISTED_SUBAGENT_TTL_MS = 24 * 60 * 60 * 1_000;
export const MAX_PERSISTED_SUBAGENT_SUMMARY_CHARS = 16_000;
export const MAX_PERSISTED_SUBAGENT_PROMPT_CHARS = 8_000;
export const MAX_SUBAGENT_ARTIFACTS = 16;
const SPILL_PATH_RE = /(?:^|[\s"'`<>()[\]])(\/[^\s"'`<>()[\]]*tea-subagent-[A-Za-z0-9._-]+(?:\/output\.log|\.txt))(?=$|[\s"'`<>()[\].,;:])/g;
const SPILL_SAVED_PHRASE_RE =
  /(full output saved to\s+)(\/[^\s"'`<>()[\]]*tea-subagent-[A-Za-z0-9._-]+(?:\/output\.log|\.txt))(?=$|[\s"'`<>()[\].,;:])/gi;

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
    return `[${ref.kind}] ${sanitizeTerminalInlineText(ref.path)}`;
  }
  const safeLabel = ref.label ? sanitizeTerminalInlineText(ref.label) : "output file";
  return `[${ref.kind}] (${safeLabel} expired — temporary file cleaned up; summary retained)`;
}

export function rewriteExpiredSpillPathsInText(
  text: string,
  checkAvailable: (filePath: string) => boolean = isSubagentArtifactAvailable,
): string {
  if (!text || !text.includes("tea-subagent-")) return text;
  SPILL_SAVED_PHRASE_RE.lastIndex = 0;
  const afterPhrase = text.replace(SPILL_SAVED_PHRASE_RE, (full, _prefix: string, filePath: string) =>
    checkAvailable(filePath) ? full : "full output expired (temporary file cleaned up)",
  );
  SPILL_PATH_RE.lastIndex = 0;
  return afterPhrase.replace(SPILL_PATH_RE, (full, filePath: string) => {
    if (checkAvailable(filePath)) return full;
    const leading = full.slice(0, full.length - filePath.length);
    return `${leading}[expired temporary output file]`;
  });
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
  SPILL_PATH_RE.lastIndex = 0;
  for (const match of summary.matchAll(SPILL_PATH_RE)) {
    const path = match[1]?.trim();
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
  const safeSummary = record.summary ? rewriteExpiredSpillPathsInText(record.summary) : "";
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
