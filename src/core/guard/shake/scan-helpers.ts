import { sanitizeTerminalInlineText } from "../terminal-sanitize.js";
import { estimateTextTokens } from "./text-compact.js";
import type { ShakeDeadWeightReason, ShakeWorkingSet } from "./types.js";

const HARD_PROTECTED_TOOLS = new Set(["skill", "ask_user", "plan_submit", "todo_write", "advisor"]);
const PROTECTED_READ_BASENAMES = new Set(["skill.md", "review.md", "contract.md", "agents.md", "claude.md"]);
export const IMAGE_FALLBACK_TOKENS = 1_200;

export interface ReadLineRange {
  readonly start: number;
  readonly end: number;
}

export interface ToolCallMeta {
  readonly id: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly serializedArgs: string;
  readonly assistantMsgIndex: number;
  readonly largestStringArgTokens: number;
  readonly totalCallTokens: number;
  readonly assistantHasThinking: boolean;
}

export interface DeadWeightTrackers {
  readonly latestMutateByPath: ReadonlyMap<string, number>;
  readonly readsByPath: ReadonlyMap<string, readonly { readonly index: number; readonly range: ReadLineRange }[]>;
  readonly latestSuccessByCmd: ReadonlyMap<string, number>;
  readonly latestListingByKey: ReadonlyMap<string, number>;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeTargetPath(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().replace(/\\/g, "/");
  return trimmed ? trimmed.replace(/^\.\//, "") : undefined;
}

export function extractTextFromMessageContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (isRecord(part) && part.type === "text" && typeof part.text === "string") parts.push(part.text);
  }
  return parts.join("\n");
}

function estimateThinkingPartTokens(part: Record<string, unknown>): number {
  const body = typeof part.thinking === "string" ? part.thinking : typeof part.text === "string" ? part.text : "";
  const sig = typeof part.thinkingSignature === "string" ? part.thinkingSignature : "";
  return estimateTextTokens(body) + estimateTextTokens(sig);
}

export function hasThinkingBlocks(content: unknown): { count: number; tokens: number } {
  if (!Array.isArray(content)) return { count: 0, tokens: 0 };
  let count = 0;
  let tokens = 0;
  for (const part of content) {
    if (!isRecord(part)) continue;
    if (part.type === "thinking" || part.type === "redactedThinking" || part.type === "redacted_thinking") {
      count += 1;
      tokens += estimateThinkingPartTokens(part);
    }
  }
  return { count, tokens };
}

export function countImageBlocks(content: unknown): number {
  if (!Array.isArray(content)) return 0;
  let count = 0;
  for (const part of content) {
    if (isRecord(part) && part.type === "image") count += 1;
  }
  return count;
}

function estimatePartTokens(part: Record<string, unknown>): number {
  if (part.type === "text" && typeof part.text === "string") return estimateTextTokens(part.text);
  if (part.type === "thinking" || part.type === "redactedThinking" || part.type === "redacted_thinking") {
    return estimateThinkingPartTokens(part);
  }
  if (part.type === "image") return IMAGE_FALLBACK_TOKENS;
  if (part.type === "toolCall") {
    const name = typeof part.name === "string" ? part.name : "";
    let argsStr = "";
    try { argsStr = JSON.stringify(part.arguments ?? {}); } catch { argsStr = ""; }
    return estimateTextTokens(name) + estimateTextTokens(argsStr) + 8;
  }
  return 0;
}

export function estimateMessageTokens(msg: unknown): number {
  if (!isRecord(msg)) return 0;
  const content = msg.content;
  if (typeof content === "string") return estimateTextTokens(content) + 4;
  if (!Array.isArray(content)) return 4;
  let tokens = 4;
  for (const part of content) {
    if (isRecord(part)) tokens += estimatePartTokens(part);
  }
  return tokens;
}

function findLargestStringArgTokens(value: unknown, depth = 0): number {
  if (depth > 4 || value === null || value === undefined) return 0;
  if (typeof value === "string") return estimateTextTokens(value);
  if (Array.isArray(value)) {
    return value.reduce((best, item) => Math.max(best, findLargestStringArgTokens(item, depth + 1)), 0);
  }
  if (isRecord(value)) {
    return Object.values(value).reduce<number>((best, v) => Math.max(best, findLargestStringArgTokens(v, depth + 1)), 0);
  }
  return 0;
}

export function collectToolCalls(messages: readonly unknown[]): Map<string, ToolCallMeta> {
  const map = new Map<string, ToolCallMeta>();
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (!isRecord(msg) || msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
    const assistantHasThinking = hasThinkingBlocks(msg.content).count > 0;
    for (const part of msg.content) {
      if (!isRecord(part) || part.type !== "toolCall") continue;
      const id = typeof part.id === "string" ? part.id.trim() : "";
      const name = typeof part.name === "string" ? part.name.trim() : "";
      if (!id || !name) continue;
      const args = isRecord(part.arguments) ? part.arguments : {};
      let serializedArgs = "";
      try { serializedArgs = JSON.stringify(args, null, 2); } catch { serializedArgs = ""; }
      map.set(id, {
        id,
        name,
        args,
        serializedArgs,
        assistantMsgIndex: i,
        largestStringArgTokens: findLargestStringArgTokens(args),
        totalCallTokens: estimateTextTokens(name) + estimateTextTokens(serializedArgs) + 8,
        assistantHasThinking,
      });
    }
  }
  return map;
}

export function extractToolTargetPath(toolName: string, args: Record<string, unknown> | undefined): string | undefined {
  if (!args) return undefined;
  const lower = toolName.toLowerCase();
  if (lower === "read" || lower === "edit" || lower === "write" || lower === "lens" || lower === "grep") {
    return normalizeTargetPath(args.path ?? args.file_path ?? args.file);
  }
  return undefined;
}

export function extractReadLineRange(args: Record<string, unknown> | undefined): ReadLineRange {
  const rawOffset = typeof args?.offset === "number" && Number.isFinite(args.offset) && args.offset > 0 ? Math.floor(args.offset) : undefined;
  const rawLimit = typeof args?.limit === "number" && Number.isFinite(args.limit) && args.limit > 0 ? Math.floor(args.limit) : undefined;
  const start = rawOffset ?? 1;
  const end = rawLimit !== undefined ? start + rawLimit - 1 : Number.POSITIVE_INFINITY;
  return { start, end };
}

export function extractNormalizedCommandKey(
  toolName: string,
  args: Record<string, unknown> | undefined,
): string | undefined {
  if (!args) return undefined;
  const lower = toolName.toLowerCase();
  if (lower === "bash" || lower === "powershell") {
    const cmd = typeof args.command === "string" ? args.command.trim().replace(/\s+/g, " ") : "";
    return cmd ? `cmd:${cmd.slice(0, 120)}` : undefined;
  }
  if (lower === "ls" || lower === "find" || lower === "grep") {
    const p = normalizeTargetPath(args.path) ?? ".";
    const pat = typeof args.pattern === "string" ? args.pattern.trim() : "";
    return `${lower}:${p}:${pat}`;
  }
  return undefined;
}

function isArchiveRecoveryPath(lowerPath: string, workingSet: ShakeWorkingSet | undefined): boolean {
  if (lowerPath.includes("/compaction-archive/")) return true;
  const archivePrefix = workingSet?.archiveRootPrefix?.replace(/\\/g, "/").toLowerCase();
  return Boolean(archivePrefix && lowerPath.startsWith(archivePrefix));
}

export function detectProtectedToolReason(
  toolName: string,
  targetPath: string | undefined,
  workingSet: ShakeWorkingSet | undefined,
): string | undefined {
  const lowerTool = toolName.toLowerCase();
  if (HARD_PROTECTED_TOOLS.has(lowerTool)) return `protected tool (${lowerTool})`;
  if (!targetPath) return undefined;
  const lowerPath = targetPath.toLowerCase();
  if ((lowerTool === "read" || lowerTool === "grep") && isArchiveRecoveryPath(lowerPath, workingSet)) {
    return "recovery archive read (loop guard)";
  }
  if (lowerTool !== "read") return undefined;
  const base = lowerPath.slice(lowerPath.lastIndexOf("/") + 1);
  if (PROTECTED_READ_BASENAMES.has(base)) return `protected instruction/contract (${base})`;
  if (lowerPath.includes("/plans/") && lowerPath.endsWith("plan.md")) return "active plan artifact";
  return undefined;
}

function recordSuccessfulCommandTrackers(
  lowerTool: string,
  cmdKey: string | undefined,
  index: number,
  latestSuccessByCmd: Map<string, number>,
  latestListingByKey: Map<string, number>,
): void {
  if (!cmdKey) return;
  if (lowerTool === "bash" || lowerTool === "powershell") latestSuccessByCmd.set(cmdKey, index);
  if (lowerTool === "ls" || lowerTool === "find") latestListingByKey.set(cmdKey, index);
  if (lowerTool === "bash" && /^cmd:git\s+status\b/.test(cmdKey)) latestListingByKey.set("git-status", index);
}

function recordToolResultTrackers(
  msg: Record<string, unknown>,
  index: number,
  toolCalls: ReadonlyMap<string, ToolCallMeta>,
  latestMutateByPath: Map<string, number>,
  readsByPath: Map<string, Array<{ index: number; range: ReadLineRange }>>,
  latestSuccessByCmd: Map<string, number>,
  latestListingByKey: Map<string, number>,
): void {
  // Failed tool calls never supersede prior valid reads or listings.
  if (msg.isError === true) return;
  const callId = typeof msg.toolCallId === "string" ? msg.toolCallId.trim() : "";
  const meta = callId ? toolCalls.get(callId) : undefined;
  const toolName = (typeof msg.toolName === "string" ? msg.toolName : meta?.name ?? "").trim();
  const lowerTool = toolName.toLowerCase();
  const targetPath = extractToolTargetPath(toolName, meta?.args);
  if (targetPath && (lowerTool === "edit" || lowerTool === "write")) {
    latestMutateByPath.set(targetPath, index);
  } else if (targetPath && lowerTool === "read") {
    const list = readsByPath.get(targetPath) ?? [];
    list.push({ index, range: extractReadLineRange(meta?.args) });
    readsByPath.set(targetPath, list);
  }
  const cmdKey = extractNormalizedCommandKey(toolName, meta?.args);
  recordSuccessfulCommandTrackers(lowerTool, cmdKey, index, latestSuccessByCmd, latestListingByKey);
}

export function buildDeadWeightTrackers(
  messages: readonly unknown[],
  toolCalls: ReadonlyMap<string, ToolCallMeta>,
): DeadWeightTrackers {
  const latestMutateByPath = new Map<string, number>();
  const readsByPath = new Map<string, Array<{ index: number; range: ReadLineRange }>>();
  const latestSuccessByCmd = new Map<string, number>();
  const latestListingByKey = new Map<string, number>();
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (isRecord(msg) && msg.role === "toolResult") {
      recordToolResultTrackers(msg, i, toolCalls, latestMutateByPath, readsByPath, latestSuccessByCmd, latestListingByKey);
    }
  }
  return { latestMutateByPath, readsByPath, latestSuccessByCmd, latestListingByKey };
}

function isSupersededRead(
  targetPath: string,
  msgIndex: number,
  readRange: ReadLineRange,
  trackers: DeadWeightTrackers,
): boolean {
  const mutatedAt = trackers.latestMutateByPath.get(targetPath);
  if (mutatedAt !== undefined && mutatedAt > msgIndex) return true;
  const reads = trackers.readsByPath.get(targetPath);
  if (!reads) return false;
  return reads.some(
    (entry) => entry.index > msgIndex && entry.range.start <= readRange.start && entry.range.end >= readRange.end,
  );
}

function isRedundantListing(lowerTool: string, cmdKey: string | undefined, msgIndex: number, trackers: DeadWeightTrackers): boolean {
  if (!cmdKey) return false;
  const key =
    lowerTool === "ls" || lowerTool === "find"
      ? cmdKey
      : lowerTool === "bash" && /^cmd:git\s+status\b/.test(cmdKey)
        ? "git-status"
        : undefined;
  if (!key) return false;
  const latest = trackers.latestListingByKey.get(key);
  return latest !== undefined && latest > msgIndex;
}

export function classifyToolDeadWeight(args: {
  readonly msgIndex: number;
  readonly toolName: string;
  readonly targetPath?: string;
  readonly readRange?: ReadLineRange;
  readonly cmdKey?: string;
  readonly isError: boolean;
  readonly trackers: DeadWeightTrackers;
}): ShakeDeadWeightReason | undefined {
  const lower = args.toolName.toLowerCase();
  if (lower === "read" && args.targetPath && !args.isError) {
    const range = args.readRange ?? { start: 1, end: Number.POSITIVE_INFINITY };
    if (isSupersededRead(args.targetPath, args.msgIndex, range, args.trackers)) return "superseded-read";
  }
  if (args.isError && args.cmdKey) {
    const resolvedAt = args.trackers.latestSuccessByCmd.get(args.cmdKey);
    if (resolvedAt !== undefined && resolvedAt > args.msgIndex) return "resolved-error";
  }
  return !args.isError && isRedundantListing(lower, args.cmdKey, args.msgIndex, args.trackers)
    ? "redundant-listing"
    : undefined;
}

export function makePreview(raw: string, fallback: string): string {
  const firstLine = raw.split(/\r?\n/).find((l) => l.trim().length > 0) ?? fallback;
  const clean = sanitizeTerminalInlineText(firstLine).trim();
  return clean.length > 72 ? `${clean.slice(0, 71)}…` : clean || fallback;
}

export function matchesWorkingSet(
  targetPath: string | undefined,
  text: string,
  workingSet: ShakeWorkingSet | undefined,
): boolean {
  const active = workingSet?.activeFiles;
  if (!active || active.size === 0) return false;
  if (targetPath) {
    if (active.has(targetPath)) return true;
    for (const file of active) {
      if (targetPath.endsWith(`/${file}`) || file.endsWith(`/${targetPath}`)) return true;
    }
  }
  if (text.length > 0 && text.length <= 40_000) {
    for (const file of active) {
      if (file.length >= 6 && text.includes(file)) return true;
    }
  }
  return false;
}
