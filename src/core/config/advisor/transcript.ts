import { parseSkillBlock } from "@earendil-works/pi-coding-agent";
import { sanitizeTerminalInlineText, sanitizeTerminalMultilineText } from "../../guard/terminal-sanitize.js";
import { redactHighConfidenceSecrets } from "../../guard/secret-redact.js";

export interface AdvisorContextContentPart {
  readonly type: string;
  readonly text?: string;
  readonly id?: string;
  readonly name?: string;
  readonly arguments?: unknown;
}

export interface AdvisorNestedToolCallLike {
  readonly id?: string;
  readonly name?: string;
  readonly arguments?: unknown;
  readonly status?: string;
  readonly error?: string;
}

export interface AdvisorContextMessageLike {
  readonly role?: string;
  readonly content?: string | readonly AdvisorContextContentPart[];
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly isError?: boolean;
  readonly customType?: string;
  readonly nestedCalls?: { readonly calls?: readonly AdvisorNestedToolCallLike[] };
}

export interface AdvisorContextEntryLike {
  readonly id?: string;
  readonly type?: string;
  readonly customType?: string;
  readonly content?: unknown;
  readonly summary?: unknown;
  readonly details?: Record<string, unknown>;
  readonly message?: AdvisorContextMessageLike;
}

export interface ParsedToolAction {
  readonly id?: string;
  readonly name: string;
  readonly argsSummary: string;
  readonly targetPath?: string;
  readonly command?: string;
}

export interface ParsedToolOutcome {
  readonly toolCallId?: string;
  readonly toolName: string;
  readonly isError: boolean;
  readonly text: string;
}

export interface ParsedTurn {
  readonly index: number;
  readonly cutoffId: string;
  readonly userTexts: string[];
  readonly assistantTexts: string[];
  readonly toolCalls: ParsedToolAction[];
  readonly toolResults: ParsedToolOutcome[];
}

const MAX_NORMAL_TOOL_RESULT_CHARS = 1_200;
const MAX_ERROR_TOOL_RESULT_CHARS = 3_200;
const MAX_TOOL_ARGS_CHARS = 240;
const MAX_PRIOR_ADVISOR_NOTES = 3;
const MAX_PRIOR_NOTE_CHARS = 450;
const MAX_USER_TURN_CHARS = 2_400;
const MAX_ASSISTANT_TURN_CHARS = 2_800;

const SKILL_TAG_RE = /<skill\b[^>]*>[\s\S]*?<\/skill>/gi;
const NOISE_TAG_RE = /<(?:system-reminder|tea-runaway-hint)\b[^>]*>[\s\S]*?<\/(?:system-reminder|tea-runaway-hint)>/gi;

function unwrapLeadingSkillBlocks(raw: string): string {
  let remaining = raw;
  for (let i = 0; i < 8; i += 1) {
    const parsed = parseSkillBlock(remaining);
    if (!parsed) break;
    remaining = parsed.userMessage ?? "";
  }
  return remaining;
}

function stripNoiseBlocks(raw: string): string {
  return raw.replace(SKILL_TAG_RE, "").replace(NOISE_TAG_RE, "").trim();
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((p): p is { type: "text"; text: string } => Boolean(p && typeof p === "object" && (p as { type?: unknown }).type === "text" && typeof (p as { text?: unknown }).text === "string"))
    .map((p) => p.text)
    .join("\n");
}

export function redactAndSliceHeadTail(
  raw: string,
  maxChars: number,
  counter: { count: number },
  headRatio = 0.45,
  stripNoise = true,
): string {
  const prepped = stripNoise ? stripNoiseBlocks(raw) : raw;
  const cleaned = sanitizeTerminalMultilineText(prepped, { tabReplacement: "  " }).trim();
  if (!cleaned) return "";
  const redacted = redactHighConfidenceSecrets(cleaned);
  counter.count += redacted.matchedRuleIds.length;
  const safe = redacted.text;
  if (safe.length <= maxChars) return safe;
  const marker = "\n...[truncated]...\n";
  const bodyBudget = Math.max(40, maxChars - marker.length);
  const headChars = Math.max(20, Math.floor(bodyBudget * headRatio));
  const tailChars = Math.max(20, bodyBudget - headChars);
  return `${safe.slice(0, headChars).trimEnd()}${marker}${safe.slice(safe.length - tailChars).trimStart()}`;
}

export function redactInline(raw: string, maxChars: number, counter: { count: number }): string {
  const cleaned = sanitizeTerminalInlineText(stripNoiseBlocks(raw));
  if (!cleaned) return "";
  const redacted = redactHighConfidenceSecrets(cleaned);
  counter.count += redacted.matchedRuleIds.length;
  const safe = redacted.text;
  if (safe.length <= maxChars) return safe;
  return `${safe.slice(0, Math.max(1, maxChars - 1))}…`;
}

function summarizeToolArgs(rawArgs: unknown, counter: { count: number }): {
  summary: string;
  targetPath?: string;
  command?: string;
} {
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
    return { summary: "" };
  }
  const rec = rawArgs as Record<string, unknown>;
  const targetPath =
    typeof rec.path === "string"
      ? redactInline(rec.path, 96, counter)
      : typeof rec.file_path === "string"
        ? redactInline(rec.file_path, 96, counter)
        : undefined;
  const command = typeof rec.command === "string" ? redactInline(rec.command, 140, counter) : undefined;
  if (command) return { summary: `command="${command}"`, targetPath, command };
  if (targetPath) return { summary: `path="${targetPath}"`, targetPath };
  if (typeof rec.pattern === "string") {
    return { summary: `pattern="${redactInline(rec.pattern, 100, counter)}"` };
  }
  if (typeof rec.question === "string") {
    return { summary: `question="${redactInline(rec.question, 120, counter)}"` };
  }
  try {
    return { summary: redactInline(JSON.stringify(rec), MAX_TOOL_ARGS_CHARS, counter) };
  } catch {
    return { summary: "" };
  }
}

interface TurnAccumulator {
  readonly turns: ParsedTurn[];
  readonly priorAdvisorNotes: string[];
  readonly compactedSummaries: string[];
  current: ParsedTurn | null;
}

function ensureActiveTurn(acc: TurnAccumulator, cutoffId: string): ParsedTurn {
  if (!acc.current) {
    acc.current = { index: acc.turns.length + 1, cutoffId, userTexts: [], assistantTexts: [], toolCalls: [], toolResults: [] };
    acc.turns.push(acc.current);
  }
  return acc.current;
}

function ingestUserMessage(acc: TurnAccumulator, entryId: string, content: unknown, counter: { count: number }): void {
  const unwrapped = unwrapLeadingSkillBlocks(extractTextFromContent(content));
  const text = redactAndSliceHeadTail(unwrapped, MAX_USER_TURN_CHARS, counter, 0.75);
  if (!text) return;
  const cur = acc.current;
  if (!cur || cur.assistantTexts.length > 0 || cur.toolCalls.length > 0 || cur.toolResults.length > 0) {
    acc.current = { index: acc.turns.length + 1, cutoffId: entryId, userTexts: [text], assistantTexts: [], toolCalls: [], toolResults: [] };
    acc.turns.push(acc.current);
  } else {
    cur.userTexts.push(text);
  }
}

function ingestAssistantMessage(
  acc: TurnAccumulator,
  entryId: string,
  content: unknown,
  counter: { count: number },
): void {
  const turn = ensureActiveTurn(acc, entryId);
  const text = redactAndSliceHeadTail(extractTextFromContent(content), MAX_ASSISTANT_TURN_CHARS, counter, 0.45);
  if (text) turn.assistantTexts.push(text);
  if (!Array.isArray(content)) return;
  for (const part of content) {
    if (part?.type !== "toolCall" || typeof part.name !== "string" || !part.name.trim()) continue;
    const argsInfo = summarizeToolArgs(part.arguments, counter);
    turn.toolCalls.push({
      id: typeof part.id === "string" ? part.id : undefined,
      name: part.name.trim(),
      argsSummary: argsInfo.summary,
      targetPath: argsInfo.targetPath,
      command: argsInfo.command,
    });
  }
}

function ingestCodemodeNestedCalls(
  turn: ParsedTurn,
  nestedCalls: AdvisorContextMessageLike["nestedCalls"],
  counter: { count: number },
): void {
  const calls = nestedCalls?.calls;
  if (!Array.isArray(calls) || calls.length === 0) return;
  for (const call of calls.slice(0, 16)) {
    const name = typeof call?.name === "string" && call.name.trim() ? call.name.trim() : "";
    if (!name) continue;
    const argsInfo = summarizeToolArgs(call.arguments, counter);
    turn.toolCalls.push({
      id: typeof call.id === "string" ? call.id : undefined,
      name,
      argsSummary: argsInfo.summary,
      targetPath: argsInfo.targetPath,
      command: argsInfo.command,
    });
    if (call.status === "error" || (typeof call.error === "string" && call.error.trim())) {
      const errText = redactAndSliceHeadTail(call.error ?? "(nested tool error)", 600, counter, 0.5);
      turn.toolResults.push({ toolCallId: typeof call.id === "string" ? call.id : undefined, toolName: name, isError: true, text: errText || "(nested tool error)" });
    }
  }
}

function ingestToolResultMessage(
  acc: TurnAccumulator,
  entryId: string,
  msg: AdvisorContextMessageLike,
  counter: { count: number },
): void {
  const toolName = typeof msg.toolName === "string" && msg.toolName.trim() ? msg.toolName.trim() : "tool";
  const isError = Boolean(msg.isError);
  const rawText = extractTextFromContent(msg.content);
  if (toolName === "advisor" && !isError) {
    const note = redactAndSliceHeadTail(rawText, MAX_PRIOR_NOTE_CHARS, counter, 0.7);
    if (note) acc.priorAdvisorNotes.push(note);
    return;
  }
  const turn = ensureActiveTurn(acc, entryId);
  if (toolName === "codemode") ingestCodemodeNestedCalls(turn, msg.nestedCalls, counter);
  const cap = isError ? MAX_ERROR_TOOL_RESULT_CHARS : MAX_NORMAL_TOOL_RESULT_CHARS;
  const text = redactAndSliceHeadTail(rawText, cap, counter, isError ? 0.35 : 0.5);
  if (!text && !isError) return;
  turn.toolResults.push({
    toolCallId: typeof msg.toolCallId === "string" ? msg.toolCallId : undefined,
    toolName,
    isError,
    text: text || "(empty error output)",
  });
}

function ingestNonMessageEntry(
  acc: TurnAccumulator,
  entry: AdvisorContextEntryLike,
  counter: { count: number },
): boolean {
  if (entry.type === "compaction" || entry.type === "branch_summary") {
    if (typeof entry.summary === "string" && entry.summary.trim()) {
      const cleaned = redactAndSliceHeadTail(entry.summary, 2_400, counter, 0.65);
      if (cleaned) acc.compactedSummaries.push(`[${entry.type}]\n${cleaned}`);
    }
    return true;
  }
  if (entry.type === "custom_message") {
    if (entry.customType === "tea-advisor-manual") {
      const note = redactAndSliceHeadTail(extractTextFromContent(entry.content), MAX_PRIOR_NOTE_CHARS, counter, 0.7);
      if (note) acc.priorAdvisorNotes.push(note);
    }
    return true;
  }
  return false;
}

export function collectTurnsAndPriorNotes(
  entries: readonly AdvisorContextEntryLike[],
  counter: { count: number },
): { turns: ParsedTurn[]; priorAdvisorNotes: string[]; compactedSummaries: string[] } {
  const acc: TurnAccumulator = { turns: [], priorAdvisorNotes: [], compactedSummaries: [], current: null };

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || ingestNonMessageEntry(acc, entry, counter)) continue;
    if (entry.type !== "message" || !entry.message) continue;
    const entryId = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : `idx-${i}`;
    if (entry.message.role === "user") ingestUserMessage(acc, entryId, entry.message.content, counter);
    else if (entry.message.role === "assistant") ingestAssistantMessage(acc, entryId, entry.message.content, counter);
    else if (entry.message.role === "toolResult") ingestToolResultMessage(acc, entryId, entry.message, counter);
  }

  return {
    turns: acc.turns,
    priorAdvisorNotes: acc.priorAdvisorNotes.slice(-MAX_PRIOR_ADVISOR_NOTES),
    compactedSummaries: acc.compactedSummaries.slice(-2),
  };
}

export function formatTurnDetailed(turn: ParsedTurn): string {
  const lines: string[] = [`### Turn ${turn.index}`];
  for (const userText of turn.userTexts) lines.push(`User: ${userText}`);
  for (const call of turn.toolCalls) lines.push(`ToolCall ${call.name}${call.argsSummary ? `(${call.argsSummary})` : ""}`);
  for (const res of turn.toolResults) {
    lines.push(`${res.isError ? `ToolError[${res.toolName}]` : `ToolResult[${res.toolName}]`}:\n${res.text}`);
  }
  for (const assistantText of turn.assistantTexts) lines.push(`Assistant: ${assistantText}`);
  return lines.join("\n");
}

export function formatTurnDigestLine(turn: ParsedTurn): string {
  const userSummary = turn.userTexts[0]?.split(/\r?\n/)[0]?.slice(0, 140) ?? "(continuation)";
  const files = [...new Set(turn.toolCalls.map((c) => c.targetPath).filter(Boolean))].slice(0, 4);
  const commands = [...new Set(turn.toolCalls.map((c) => c.command).filter(Boolean))].slice(0, 2);
  const failedTools = [...new Set(turn.toolResults.filter((r) => r.isError).map((r) => r.toolName))].slice(0, 3);
  const closingRaw = turn.assistantTexts[turn.assistantTexts.length - 1] ?? "";
  const closingLines = closingRaw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const closing = closingLines[closingLines.length - 1]?.slice(0, 140) ?? "";

  const parts = [`- Turn ${turn.index}: user="${userSummary}"`];
  if (files.length > 0) parts.push(`files=[${files.join(", ")}]`);
  if (commands.length > 0) parts.push(`cmds=[${commands.join("; ")}]`);
  if (failedTools.length > 0) parts.push(`errors=[${failedTools.join(", ")}]`);
  if (closing) parts.push(`outcome="${closing}"`);
  return parts.join(" | ");
}
