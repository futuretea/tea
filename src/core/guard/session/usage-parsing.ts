import { sanitizeTerminalInlineText } from "../terminal-sanitize.js";

export type PrefixDriftKind = "system" | "tools" | "system+tools";
export type SessionUsageSidecarBucket = "subagent" | "auxiliary";

export interface SessionTokenTotals {
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly promptTokens: number;
  readonly uncachedInput: number;
  readonly output: number;
  readonly totalTokens: number;
  readonly cost: number;
}

export interface ParsedSessionUsage {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly costTotal: number;
  readonly costInput: number;
  readonly costCacheRead: number;
  readonly costCacheWrite: number;
  readonly hasReportedCost: boolean;
}

export interface MutableUsageBucket {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  cost: number;
}

export const SIDECAR_USAGE_LABELS: Readonly<Record<string, string>> = {
  subagent: "Subagents",
  advisor: "Advisor",
  "advisor-summary": "Advisor summary",
  compaction: "Compaction",
  branch_summary: "Branch summary",
  btw: "/btw side session",
  "prompt-suggestion": "Prompt suggestions",
  polish: "Prompt polish",
  "voice-polish": "Prompt polish",
  translate: "Translate",
  cache_warm: "Cache warming",
  tool_result: "Tool calls",
};

export function positiveFinite(val: unknown): number {
  return typeof val === "number" && Number.isFinite(val) && val > 0 ? val : 0;
}

function isNonNegativeFinite(val: unknown): val is number {
  return typeof val === "number" && Number.isFinite(val) && val >= 0;
}

export function parseSessionUsage(raw: unknown): ParsedSessionUsage | null {
  if (!raw || typeof raw !== "object") return null;
  const u = raw as Record<string, unknown>;
  const input = positiveFinite(u.input);
  const output = positiveFinite(u.output);
  const cacheRead = positiveFinite(u.cacheRead);
  const cacheWrite = positiveFinite(u.cacheWrite);
  let costTotal = 0;
  let costInput = 0;
  let costCacheRead = 0;
  let costCacheWrite = 0;
  let hasReportedCost = false;
  if (isNonNegativeFinite(u.cost)) {
    costTotal = u.cost;
    hasReportedCost = true;
  } else if (u.cost && typeof u.cost === "object") {
    const c = u.cost as Record<string, unknown>;
    costInput = positiveFinite(c.input);
    costCacheRead = positiveFinite(c.cacheRead);
    costCacheWrite = positiveFinite(c.cacheWrite);
    if (isNonNegativeFinite(c.total)) {
      costTotal = c.total;
      hasReportedCost = true;
    }
  }
  if (input + output + cacheRead + cacheWrite + costTotal <= 0) return null;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    costTotal,
    costInput,
    costCacheRead,
    costCacheWrite,
    hasReportedCost,
  };
}

export function createUsageBucket(): MutableUsageBucket {
  return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, cost: 0 };
}

export function addParsedUsageToBucket(bucket: MutableUsageBucket, u: ParsedSessionUsage): void {
  bucket.input += u.input;
  bucket.cacheRead += u.cacheRead;
  bucket.cacheWrite += u.cacheWrite;
  bucket.output += u.output;
  bucket.cost += u.costTotal;
}

export function freezeUsageBucket(b: MutableUsageBucket): SessionTokenTotals {
  const promptTokens = b.input + b.cacheRead + b.cacheWrite;
  return {
    input: b.input,
    cacheRead: b.cacheRead,
    cacheWrite: b.cacheWrite,
    promptTokens,
    uncachedInput: b.input + b.cacheWrite,
    output: b.output,
    totalTokens: promptTokens + b.output,
    cost: b.cost,
  };
}

export function readEntryTimestampMs(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === "string") {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

export function formatSessionModelKey(providerRaw: unknown, modelRaw: unknown, responseModelRaw?: unknown): string {
  const provider = typeof providerRaw === "string" ? sanitizeTerminalInlineText(providerRaw) : "";
  const model =
    (typeof responseModelRaw === "string" && sanitizeTerminalInlineText(responseModelRaw))
    || (typeof modelRaw === "string" && sanitizeTerminalInlineText(modelRaw))
    || "";
  if (provider && model) return `${provider}/${model}`;
  return model || provider || "unknown";
}

export function classifyUsageSidecarKind(rawKind: unknown): SessionUsageSidecarBucket {
  const normalized = typeof rawKind === "string" ? rawKind.trim().toLowerCase() : "";
  return normalized === "subagent" ? "subagent" : "auxiliary";
}

export function formatSidecarKindLabel(rawKind: string): string {
  const clean = sanitizeTerminalInlineText(rawKind);
  return SIDECAR_USAGE_LABELS[clean.toLowerCase()] ?? (clean || "Sidecar");
}
