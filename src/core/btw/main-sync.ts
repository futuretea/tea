import {
  type ProjectedSessionEntry,
  SessionManager,
  buildSessionProjection,
} from "@earendil-works/pi-coding-agent";
import {
  applyMonotonicToolOutputClearing,
  readLatestCompactionWatermarkForBranch,
} from "../config/compaction/tool-output-clearing.js";
import {
  applyShakeDeltasToMessages,
  readActiveShakeDeltasForBranch,
} from "../guard/shake/project.js";
import { truncateHeadTail } from "../guard/output-truncation.js";
import { sanitizeTerminalInlineText, sanitizeTerminalMultilineText } from "../guard/terminal-sanitize.js";
import { redactHighConfidenceSecrets } from "../guard/secret-redact.js";

export const BTW_MAIN_SYNC_MESSAGE_TYPE = "tea-btw-main-sync";

const MAX_DELTA_TOTAL_CHARS = 12_000;
const MAX_USER_TEXT_CHARS = 2_000;
const MAX_ASSISTANT_TEXT_CHARS = 3_000;
const MAX_TOOL_RESULT_CHARS = 1_500;
const MAX_CUSTOM_TEXT_CHARS = 1_200;
const MAX_SUMMARY_TEXT_CHARS = 2_500;
const MAX_STREAMING_PREVIEW_CHARS = 1_000;
const MAX_TOOL_ARG_CHARS = 120;

export interface BtwMainInFlightTool {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly argsSummary?: string;
}

export interface BtwMainActivitySnapshot {
  readonly busy: boolean;
  readonly activeTools: readonly BtwMainInFlightTool[];
  readonly streamingText?: string;
}

export interface BtwMainSessionSnapshot {
  readonly entries: ReadonlyArray<unknown>;
  readonly leafId: string | null;
  readonly activity?: BtwMainActivitySnapshot;
}

export interface SeededBtwSession {
  readonly sessionManager: SessionManager;
  readonly parentSystemMessageCount: number;
}

function sanitizeAndTruncate(raw: string, maxChars: number, headRatio = 0.45): string {
  const cleaned = sanitizeTerminalMultilineText(raw, { tabReplacement: " " });
  const redacted = redactHighConfidenceSecrets(cleaned).text.trim();
  if (!redacted) return "";
  return truncateHeadTail(redacted, { maxChars, headRatio }).text;
}

function extractTextAndImageSummary(content: unknown): { text: string; imageCount: number } {
  if (typeof content === "string") return { text: content, imageCount: 0 };
  if (!Array.isArray(content)) return { text: "", imageCount: 0 };
  const texts: string[] = [];
  let imageCount = 0;
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const block = part as { type?: unknown; text?: unknown };
    if (block.type === "text" && typeof block.text === "string") texts.push(block.text);
    else if (block.type === "image") imageCount += 1;
  }
  return { text: texts.join(""), imageCount };
}

function summarizeSingleToolArg(rawVal: unknown): string | undefined {
  if (typeof rawVal !== "string") return undefined;
  const firstLine = rawVal.split(/\r?\n/u).find((line) => line.trim().length > 0)?.trim() ?? "";
  if (!firstLine) return undefined;
  const cleaned = sanitizeTerminalInlineText(firstLine);
  if (!cleaned) return undefined;
  const redacted = redactHighConfidenceSecrets(cleaned).text.replace(/\s+/gu, " ").trim();
  if (!redacted) return undefined;
  if (redacted.length <= MAX_TOOL_ARG_CHARS) return redacted;
  let cut = MAX_TOOL_ARG_CHARS - 1;
  const lastCode = redacted.charCodeAt(cut - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) cut -= 1;
  return `${redacted.slice(0, cut)}…`;
}

export function formatBtwMainToolArgsSummary(toolName: string, args: unknown): string | undefined {
  if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
  const rec = args as Record<string, unknown>;
  const candidates: Array<readonly [string, unknown]> =
    toolName === "bash" || toolName === "powershell"
      ? [["command", rec.command]]
      : [
          ["path", rec.path ?? rec.file_path],
          ["command", rec.command],
          ["pattern", rec.pattern],
          ["query", rec.query],
          ["url", rec.url],
          ["agent", rec.agent],
          ["task", rec.task],
          ["action", rec.action],
        ];
  for (const [, rawVal] of candidates) {
    const summary = summarizeSingleToolArg(rawVal);
    if (summary) return summary;
  }
  return undefined;
}

function collectToolCallIds(content: unknown): Set<string> {
  const ids = new Set<string>();
  if (!Array.isArray(content)) return ids;
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const block = part as { type?: unknown; id?: unknown };
    if (block.type === "toolCall" && typeof block.id === "string" && block.id.length > 0) {
      ids.add(block.id);
    }
  }
  return ids;
}

function hasAnyToolCallPart(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  return content.some((part) => Boolean(part && typeof part === "object" && (part as { type?: unknown }).type === "toolCall"));
}

interface FlatProjectedMessage {
  readonly entryIdx: number;
  readonly msg: Record<string, unknown>;
}

function flattenProjectedMessages(projected: readonly ProjectedSessionEntry[]): FlatProjectedMessage[] {
  const flat: FlatProjectedMessage[] = [];
  for (let i = 0; i < projected.length; i += 1) {
    const entry = projected[i];
    if (!entry) continue;
    for (const msg of entry.messages) {
      if (msg && typeof msg === "object") {
        flat.push({ entryIdx: i, msg: msg as unknown as Record<string, unknown> });
      }
    }
  }
  return flat;
}

function areAllToolCallsSatisfied(assistantContent: unknown, resultIds: ReadonlySet<string>): boolean {
  const callIds = collectToolCallIds(assistantContent);
  if (callIds.size === 0) return false;
  for (const id of callIds) {
    if (!resultIds.has(id)) return false;
  }
  return true;
}

function findUnclosedToolTurnEntryIdx(flat: readonly FlatProjectedMessage[], endFlat: number): number {
  const tail = flat[endFlat - 1]!;
  if (tail.msg.role === "assistant" && hasAnyToolCallPart(tail.msg.content)) {
    return tail.entryIdx;
  }
  if (tail.msg.role !== "toolResult") return -1;

  const resultIds = new Set<string>();
  let idx = endFlat - 1;
  while (idx >= 0 && flat[idx]!.msg.role === "toolResult") {
    const id = flat[idx]!.msg.toolCallId;
    if (typeof id === "string" && id.length > 0) resultIds.add(id);
    idx -= 1;
  }
  const prev = idx >= 0 ? flat[idx] : undefined;
  if (!prev || prev.msg.role !== "assistant" || !hasAnyToolCallPart(prev.msg.content)) {
    return flat[idx + 1]!.entryIdx;
  }
  return areAllToolCallsSatisfied(prev.msg.content, resultIds) ? -1 : prev.entryIdx;
}

/**
 * Counts how many leading projected entries can be safely seeded into the BTW
 * SessionManager without leaving dangling (unanswered) toolCall blocks at the tail.
 */
export function countSafeSeedEntries(projected: readonly ProjectedSessionEntry[]): number {
  const flat = flattenProjectedMessages(projected);
  let limitEntryCount = projected.length;
  let endFlat = flat.length;
  while (endFlat > 0) {
    const trimTo = findUnclosedToolTurnEntryIdx(flat, endFlat);
    if (trimTo < 0) break;
    limitEntryCount = trimTo;
    while (endFlat > 0 && flat[endFlat - 1]!.entryIdx >= limitEntryCount) {
      endFlat -= 1;
    }
  }
  return limitEntryCount;
}

function formatAssistantToolCalls(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const calls: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const block = part as { type?: unknown; name?: unknown; arguments?: unknown };
    if (block.type !== "toolCall" || typeof block.name !== "string") continue;
    const name = sanitizeTerminalInlineText(block.name).trim();
    if (!name) continue;
    const summary = formatBtwMainToolArgsSummary(name, block.arguments);
    calls.push(summary ? `${name}(${JSON.stringify(summary)})` : `${name}()`);
  }
  return calls;
}

function formatUserMessage(msg: Record<string, unknown>): string | null {
  const { text, imageCount } = extractTextAndImageSummary(msg.content);
  const body = sanitizeAndTruncate(text, MAX_USER_TEXT_CHARS);
  const imgTag = imageCount > 0 ? `[${imageCount} ${imageCount === 1 ? "image" : "images"}]` : "";
  const combined = [body, imgTag].filter(Boolean).join(" ");
  return combined ? `User: ${combined}` : null;
}

function formatAssistantMessage(msg: Record<string, unknown>): string | null {
  const { text } = extractTextAndImageSummary(msg.content);
  const body = sanitizeAndTruncate(text, MAX_ASSISTANT_TEXT_CHARS);
  const toolCalls = formatAssistantToolCalls(msg.content);
  const stopReason = typeof msg.stopReason === "string" ? msg.stopReason : undefined;
  const errText =
    typeof msg.errorMessage === "string" && msg.errorMessage.trim()
      ? sanitizeAndTruncate(msg.errorMessage, 240)
      : "";
  const lines: string[] = [];
  if (body) lines.push(`Assistant: ${body}`);
  if (toolCalls.length > 0) lines.push(`Assistant called tools: ${toolCalls.join(", ")}`);
  if (stopReason === "error" || stopReason === "aborted" || stopReason === "length") {
    lines.push(`[Assistant stopped: ${stopReason}${errText ? ` — ${errText}` : ""}]`);
  }
  return lines.length > 0 ? lines.join("\n") : null;
}

function formatToolResultMessage(msg: Record<string, unknown>): string | null {
  const cleanName = typeof msg.toolName === "string" ? sanitizeTerminalInlineText(msg.toolName).trim() : "";
  const toolName = cleanName || "tool";
  const status = msg.isError ? "error" : "ok";
  const { text, imageCount } = extractTextAndImageSummary(msg.content);
  const body = sanitizeAndTruncate(text, MAX_TOOL_RESULT_CHARS);
  const imgTag = imageCount > 0 ? `[${imageCount} ${imageCount === 1 ? "image" : "images"}]` : "";
  const combined = [body, imgTag].filter(Boolean).join(" ");
  return combined
    ? `Tool result (${toolName}, ${status}): ${combined}`
    : `Tool result (${toolName}, ${status}): (empty output)`;
}

function formatBashExecutionMessage(msg: Record<string, unknown>): string | null {
  if (msg.excludeFromContext === true) return null;
  const command = typeof msg.command === "string" ? sanitizeAndTruncate(msg.command, 200) : "";
  const output = typeof msg.output === "string" ? sanitizeAndTruncate(msg.output, MAX_TOOL_RESULT_CHARS) : "";
  const status = msg.cancelled
    ? "cancelled"
    : typeof msg.exitCode === "number"
      ? `exit ${msg.exitCode}`
      : "done";
  const header = `User shell (! ${command || "<command>"}, ${status})`;
  return output ? `${header}:\n${output}` : header;
}

function formatSummaryMessage(header: string, msg: Record<string, unknown>): string | null {
  const summary = typeof msg.summary === "string" ? sanitizeAndTruncate(msg.summary, MAX_SUMMARY_TEXT_CHARS) : "";
  return summary ? `${header}\n${summary}` : null;
}

function formatCustomMessage(msg: Record<string, unknown>): string | null {
  const cleanType = typeof msg.customType === "string" ? sanitizeTerminalInlineText(msg.customType).trim() : "";
  const customType = cleanType || "notice";
  const { text } = extractTextAndImageSummary(msg.content);
  const body = sanitizeAndTruncate(text, MAX_CUSTOM_TEXT_CHARS);
  return body ? `[Notice (${customType})]: ${body}` : null;
}

const PROJECTED_MESSAGE_FORMATTERS: Readonly<Record<string, (msg: Record<string, unknown>) => string | null>> = {
  user: formatUserMessage,
  assistant: formatAssistantMessage,
  toolResult: formatToolResultMessage,
  bashExecution: formatBashExecutionMessage,
  compactionSummary: (msg) => formatSummaryMessage("[Main session compacted earlier history]", msg),
  branchSummary: (msg) => formatSummaryMessage("[Main session branch summary]", msg),
  custom: formatCustomMessage,
};

function formatProjectedMessage(raw: unknown): string | null {
  if (!raw || typeof raw !== "object") return null;
  const msg = raw as Record<string, unknown>;
  const role = typeof msg.role === "string" ? msg.role : "";
  const formatter = Object.hasOwn(PROJECTED_MESSAGE_FORMATTERS, role) ? PROJECTED_MESSAGE_FORMATTERS[role] : undefined;
  return formatter ? formatter(msg) : null;
}

function formatLiveActivitySection(
  activity: BtwMainActivitySnapshot | undefined,
  wasBusy: boolean,
): string | null {
  if (activity?.busy) {
    const lines: string[] = [];
    if (activity.activeTools.length > 0) {
      const formattedTools = activity.activeTools.map((tool) => {
        const safeName = sanitizeTerminalInlineText(tool.toolName).trim() || "tool";
        const safeArgs = tool.argsSummary
          ? redactHighConfidenceSecrets(sanitizeTerminalInlineText(tool.argsSummary)).text.replace(/\s+/gu, " ").trim()
          : "";
        return safeArgs ? `${safeName}(${JSON.stringify(safeArgs)})` : `${safeName}()`;
      });
      lines.push(`Main session status: busy — running tools: ${formattedTools.join(", ")}`);
    } else {
      lines.push("Main session status: busy (generating response).");
    }
    const preview = activity.streamingText
      ? sanitizeAndTruncate(activity.streamingText, MAX_STREAMING_PREVIEW_CHARS, 0.25)
      : "";
    if (preview) lines.push(`Main session streaming draft (in progress):\n${preview}`);
    return lines.join("\n");
  }
  if (wasBusy) {
    return "Main session status: idle (previous run finished).";
  }
  return null;
}

function assembleDeltaNotice(blocks: readonly string[], liveStatus: string | null): string | null {
  if (blocks.length === 0 && !liveStatus) return null;
  const header = `[${BTW_MAIN_SYNC_MESSAGE_TYPE}]\nMain session updates since the last BTW turn (read-only background context):`;
  const statusPart = liveStatus ? `\n\n${liveStatus}` : "";
  const availableForBlocks = Math.max(400, MAX_DELTA_TOTAL_CHARS - header.length - statusPart.length - 96);

  const keptReversed: string[] = [];
  let used = 0;
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i]!;
    const sep = keptReversed.length > 0 ? 2 : 0;
    if (used + sep + block.length <= availableForBlocks) {
      keptReversed.push(block);
      used += sep + block.length;
    } else if (keptReversed.length === 0) {
      keptReversed.push(truncateHeadTail(block, { maxChars: availableForBlocks, headRatio: 0.35 }).text);
      used = availableForBlocks;
      break;
    } else {
      break;
    }
  }

  const kept = keptReversed.reverse();
  const omittedCount = blocks.length - kept.length;
  const parts: string[] = [header];
  if (omittedCount > 0) {
    parts.push(`...(${omittedCount} older main-session updates omitted; showing latest ${kept.length})...`);
  }
  if (kept.length > 0) parts.push(kept.join("\n\n"));
  if (liveStatus) parts.push(liveStatus);
  return parts.join("\n\n");
}

function projectMainSessionSafely(snapshot: BtwMainSessionSnapshot | undefined): ProjectedSessionEntry[] {
  if (!snapshot || !Array.isArray(snapshot.entries) || snapshot.entries.length === 0) return [];
  try {
    return buildSessionProjection(
      snapshot.entries as Parameters<typeof buildSessionProjection>[0],
      snapshot.leafId ?? null,
    ).entries;
  } catch {
    return [];
  }
}

function collectSafeSeedMessages(
  projected: readonly ProjectedSessionEntry[],
  safeCount: number,
  seenEntryIds: Set<string>,
): { rawMessages: unknown[]; parentSystemMessageCount: number; startsWithSystem: boolean } {
  let parentSystemMessageCount = 0;
  let firstRole: unknown = undefined;
  const rawMessages: unknown[] = [];

  for (let i = 0; i < safeCount; i += 1) {
    const entry = projected[i]!;
    const entryId = (entry.sourceEntry as { id?: unknown }).id;
    if (typeof entryId === "string" && entryId.length > 0) seenEntryIds.add(entryId);
    for (const msg of entry.messages) {
      const role = (msg as { role?: unknown }).role;
      if (firstRole === undefined) firstRole = role;
      if (role === "system") parentSystemMessageCount += 1;
      rawMessages.push(msg);
    }
  }
  return { rawMessages, parentSystemMessageCount, startsWithSystem: firstRole === "system" };
}

export class BtwMainSyncTracker {
  private readonly enabled: boolean;
  private readonly toolOutputClearing: boolean;
  private readonly seenEntryIds = new Set<string>();
  private lastRawLeafId: string | null | undefined = undefined;
  private lastRawEntryCount = -1;
  private lastReportedBusy = false;

  constructor(enabled: boolean, toolOutputClearing = true) {
    this.enabled = enabled;
    this.toolOutputClearing = toolOutputClearing;
  }

  seedSession(cwd: string, snapshot?: BtwMainSessionSnapshot): SeededBtwSession {
    const sm = SessionManager.inMemory(cwd);
    if (!this.enabled) return { sessionManager: sm, parentSystemMessageCount: 0 };

    const projected = projectMainSessionSafely(snapshot);
    if (projected.length === 0) {
      this.lastRawLeafId = snapshot?.leafId ?? null;
      this.lastRawEntryCount = snapshot?.entries.length ?? 0;
      return { sessionManager: sm, parentSystemMessageCount: 0 };
    }

    const safeCount = countSafeSeedEntries(projected);
    const { rawMessages, parentSystemMessageCount, startsWithSystem } = collectSafeSeedMessages(
      projected,
      safeCount,
      this.seenEntryIds,
    );
    const watermark =
      this.toolOutputClearing && snapshot
        ? readLatestCompactionWatermarkForBranch(snapshot.entries, snapshot.leafId)
        : undefined;
    const cleared = applyMonotonicToolOutputClearing(rawMessages, watermark).messages;
    const activeShakeDeltas = snapshot
      ? readActiveShakeDeltasForBranch(snapshot.entries, snapshot.leafId)
      : [];
    const projectedSeed = applyShakeDeltasToMessages(cleared, activeShakeDeltas).messages;
    for (const msg of projectedSeed) {
      sm.appendMessage(msg as Parameters<SessionManager["appendMessage"]>[0]);
    }

    // Only freeze fast-path leaf tracking when every projected entry was seeded cleanly.
    if (safeCount === projected.length) {
      this.lastRawLeafId = snapshot?.leafId ?? null;
      this.lastRawEntryCount = snapshot?.entries.length ?? 0;
    }

    return {
      sessionManager: sm,
      parentSystemMessageCount: startsWithSystem ? parentSystemMessageCount : 0,
    };
  }

  private collectUnseenDeltaBlocks(snapshot: BtwMainSessionSnapshot): string[] {
    const blocks: string[] = [];
    for (const entry of projectMainSessionSafely(snapshot)) {
      const entryId = (entry.sourceEntry as { id?: unknown }).id;
      const hasId = typeof entryId === "string" && entryId.length > 0;
      if (hasId && this.seenEntryIds.has(entryId)) continue;
      if (hasId) this.seenEntryIds.add(entryId);
      for (const msg of entry.messages) {
        const formatted = formatProjectedMessage(msg);
        if (formatted) blocks.push(formatted);
      }
    }
    return blocks;
  }

  consumeDelta(snapshot: BtwMainSessionSnapshot | undefined): string | null {
    if (!this.enabled || !snapshot) return null;
    const isBusy = Boolean(snapshot.activity?.busy);
    const sameLeafAndCount =
      snapshot.leafId !== null &&
      snapshot.leafId === this.lastRawLeafId &&
      snapshot.entries.length === this.lastRawEntryCount;

    if (sameLeafAndCount && !isBusy && !this.lastReportedBusy) {
      return null;
    }

    const blocks = sameLeafAndCount ? [] : this.collectUnseenDeltaBlocks(snapshot);

    const liveStatus = formatLiveActivitySection(snapshot.activity, this.lastReportedBusy);
    this.lastRawLeafId = snapshot.leafId;
    this.lastRawEntryCount = snapshot.entries.length;
    this.lastReportedBusy = isBusy;

    return assembleDeltaNotice(blocks, liveStatus);
  }
}
