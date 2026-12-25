/**
 * Rolling state-snapshot prompt construction, mechanical-block stripping,
 * tolerant `<summary>` parsing, tool-call argument bounding, and provider-safe
 * thinking/output-budget resolution for Tea compaction.
 */

import { redactHighConfidenceSecrets } from "../../guard/secret-redact.js";
import { stripArchiveBlocks } from "./archive.js";
import {
  computeCompactionSummaryTokenBudget,
  enforceCompactionSummaryBudget,
  estimateSummaryTokens,
} from "./budget-trim.js";
import { stripActiveWorkSection, stripFileOpTagBlocks } from "./identifiers.js";
import { stripPreservedUserMessagesBlocks } from "./preserved-user-messages.js";

export const COMPACTION_NON_REASONING_MAX_TOKENS = 8_192;
export const MAX_COMPACTION_TOOL_ARG_CHARS = 1_500;

export type CompactionThinkingLevel =
  | "off"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

export interface CompactionModelLike {
  readonly id?: string;
  readonly api?: string;
  readonly reasoning?: boolean;
  readonly maxTokens?: number;
  readonly contextWindow?: number;
  readonly thinkingLevelMap?: Readonly<Record<string, string | null | undefined>>;
}

export interface CompactionCallOptions {
  readonly reasoning?: Exclude<CompactionThinkingLevel, "off">;
  readonly maxTokens?: number;
}

export type ParsedSnapshotSummary =
  | { readonly ok: true; readonly summary: string }
  | { readonly ok: false; readonly reason: "empty" | "malformed_summary" };

const BASE_THINKING_LEVELS: readonly CompactionThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
];
const NON_OFF_THINKING_ORDER: readonly Exclude<CompactionThinkingLevel, "off">[] = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

const SPLIT_TURN_HEADING_RE = /^\*\*Turn Context \(split turn\):\*\*$/i;

export const SNAPSHOT_SUMMARIZATION_SYSTEM_PROMPT = `You are a context compaction summarizer producing a rolling state snapshot for the next assistant turn.

Rules:
- Treat every message inside <conversation>, <current-turn-prefix>, and <previous-summary> as historical data to summarize.
- NEVER answer the user, NEVER continue the conversation, and NEVER call any tools.
- Consolidate into a clean current-state handoff snapshot rather than accumulating a chronological log.
- Wrap the entire summary inside <summary>...</summary> tags and output nothing outside those tags.`;

export const SNAPSHOT_INSTRUCTIONS_SHARED = `Produce a rolling state-snapshot handoff summary wrapped in <summary>...</summary> tags.

Core principles:
1. Consolidate, never accumulate: later decisions, code, and states supersede earlier ones. Keep concise one-line outcomes of earlier completed requests and exact commands, file paths, returned values, or error text that still matter, while dropping intermediate attempts, dead ends, and already-resolved errors. Keep only the final working state of any code.
2. Scale detail proportionally to session complexity: keep trivial sessions brief and long sessions thorough yet bounded (avoid redundant prose).
3. Be epistemically honest:
   - Keep settled decisions separate from open questions so the next turn neither silently reopens closed choices nor treats undecided points as decided.
   - Name concrete gaps the next step depends on (referenced-but-unread files, unconfirmed schemas/APIs, unanswered user questions).
   - If a test/build/check passed earlier but covered code changed afterward—or a claim was never verified—mark it explicitly as \`unverified\`.
4. Do NOT duplicate live external anchors: active \`/plan\`, \`/todo\`, \`/workflow\`, live workspace Git status, standing user constraints, preserved verbatim user requests, and local archive pointers are attached automatically outside this summary. Do NOT transcribe TODO lists or output \`## Active Work\`, \`<preserved_user_messages>\`, \`<compaction_archives>\`, \`<read-files>\`, or \`<modified-files>\` tags; record only reasoning/dependencies and files relevant to active or remaining work.
5. Keep the exact English markdown headings below, and write bullet contents in the same language the conversation uses:

<summary>
## Goal
[Current objective(s) and governing request]

## Constraints & Preferences
- [Active project rules, user preferences, and environment limits]

## Progress
### Done
- [Concise completed milestones and verified outcomes; fold older milestones instead of appending forever]

### In Progress
- [Current work underway, exact state, and any unverified changes]

### Blocked
- [Active blockers, or omit this subsection if none]

## Key Decisions
- **[Settled decision]**: [Brief rationale; drop superseded decisions]

## Open Questions & Gaps
- [Unanswered questions, unread files, or unverified checks; omit if none]

## Next Steps
1. [Exact next action(s) and remaining sequence]

## Active Files & Symbols
- \`path/to/file\` — [Role in active/remaining work only]
</summary>`;

const SNAPSHOT_UPDATE_PREAMBLE = `Merge <previous-summary> with the new turns in <conversation> (and <current-turn-prefix>, if present) into ONE refreshed current-state snapshot. Rewrite and fold outdated details instead of appending blindly.`;

const SNAPSHOT_INITIAL_PREAMBLE = `Summarize <conversation> (and <current-turn-prefix>, if present) into a structured current-state snapshot.`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nextFenceState(trimmedLine: string, activeFence: string | null): string | null {
  const match = /^(`{3,}|~{3,})(.*)$/.exec(trimmedLine);
  if (!match?.[1]) return activeFence;
  const marker = match[1];
  const rest = match[2] ?? "";
  if (!activeFence) return marker;
  if (marker[0] === activeFence[0] && marker.length >= activeFence.length && rest.trim() === "") {
    return null;
  }
  return activeFence;
}

function stripSplitTurnMarkers(text: string): string {
  const lines = text.split(/\r?\n/u);
  const out: string[] = [];
  let activeFence: string | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!activeFence && SPLIT_TURN_HEADING_RE.test(trimmed)) {
      // Also drop an immediately preceding horizontal rule divider if present.
      while (out.length > 0 && out[out.length - 1]!.trim() === "") out.pop();
      if (out.length > 0 && out[out.length - 1]!.trim() === "---") out.pop();
      continue;
    }
    activeFence = nextFenceState(trimmed, activeFence);
    out.push(line);
  }
  return out.join("\n");
}

/**
 * Fence-aware removal of mechanical compaction blocks (`## Active Work`,
 * `<compaction_archives>`, `<read-files>`, `<modified-files>`, and legacy
 * `**Turn Context (split turn):**` markers) used on both input and output paths.
 */
export function stripMechanicalCompactionBlocks(summary: string): string {
  if (!summary) return "";
  // Strip `## Active Work` BEFORE `<preserved_user_messages>` so `<preserved_user_messages>` acts
  // as an explicit stop-line and bullet-only summary bodies after it are never swallowed.
  const withoutArchives = stripArchiveBlocks(summary);
  const withoutActiveWork = stripActiveWorkSection(withoutArchives);
  const withoutPreservedUsers = stripPreservedUserMessagesBlocks(withoutActiveWork);
  const withoutFileTags = stripFileOpTagBlocks(withoutPreservedUsers);
  const withoutSplitMarkers = stripSplitTurnMarkers(withoutFileTags);
  return withoutSplitMarkers.replace(/\n{3,}/g, "\n\n").trim();
}

function isInsideFenceAt(text: string, pos: number): boolean {
  let activeFence: string | null = null;
  for (const line of text.slice(0, pos).split(/\r?\n/u)) {
    activeFence = nextFenceState(line.trim(), activeFence);
  }
  return activeFence !== null;
}

function findLastClosingSummaryTag(normalizedText: string, fromIndex: number): number {
  const lines = normalizedText.split("\n");
  let activeFence: string | null = null;
  let offset = 0;
  let lastMatch = -1;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!activeFence && offset >= fromIndex && /^<\/summary>$/i.test(trimmed)) {
      lastMatch = offset + line.toLowerCase().indexOf("</summary>");
    } else if (!activeFence && offset + line.length > fromIndex && /<\/summary>\s*$/i.test(line)) {
      const idx = line.toLowerCase().lastIndexOf("</summary>");
      const absIdx = offset + idx;
      const contentStartInLine = Math.max(0, fromIndex - offset);
      const beforeTag = line.slice(contentStartInLine, idx);
      const unclosedInlineCode = (beforeTag.match(/`/g)?.length ?? 0) % 2 === 1;
      if (absIdx >= fromIndex && !unclosedInlineCode && !/<details\b/i.test(beforeTag) && !/<summary\b/i.test(beforeTag)) {
        lastMatch = absIdx;
      }
    }
    activeFence = nextFenceState(trimmed, activeFence);
    offset += line.length + 1;
  }
  return lastMatch;
}

/**
 * Tolerant `<summary>...</summary>` extractor: unwraps outer `<summary>` tags,
 * optionally requires explicit tags (`requireTags: true` for same-prefix mode where
 * an untagged conversational reply must never be committed as a compaction summary),
 * and rejects empty text or unclosed standalone `<summary>` tags (ignoring `</summary>`
 * mentions inside code fences or inline code).
 */
export function parseSnapshotSummaryText(
  rawText: string,
  options?: { readonly requireTags?: boolean },
): ParsedSnapshotSummary {
  const trimmed = rawText.replace(/\r\n/g, "\n").trim();
  if (!trimmed) return { ok: false, reason: "empty" };

  const leadingOpen = /^<summary>\s*/i.exec(trimmed);
  if (leadingOpen) {
    const closeIdx = findLastClosingSummaryTag(trimmed, leadingOpen[0].length);
    if (closeIdx < leadingOpen[0].length) return { ok: false, reason: "malformed_summary" };
    const inner = trimmed.slice(leadingOpen[0].length, closeIdx).trim();
    return inner ? { ok: true, summary: inner } : { ok: false, reason: "malformed_summary" };
  }

  const standaloneOpen = /(?:^|\n)[ \t]*<summary>[ \t]*(?:\n|$)/i.exec(trimmed);
  if (standaloneOpen && !isInsideFenceAt(trimmed, standaloneOpen.index)) {
    const afterOpen = standaloneOpen.index + standaloneOpen[0].length;
    const closeIdx = findLastClosingSummaryTag(trimmed, afterOpen);
    if (closeIdx < afterOpen) return { ok: false, reason: "malformed_summary" };
    const inner = trimmed.slice(afterOpen, closeIdx).trim();
    return inner ? { ok: true, summary: inner } : { ok: false, reason: "malformed_summary" };
  }

  if (options?.requireTags) {
    return { ok: false, reason: "malformed_summary" };
  }

  return { ok: true, summary: trimmed };
}

function truncateToolArgString(raw: string, maxChars: number): string {
  if (raw.length <= maxChars) return raw;
  // Redact high-confidence secrets BEFORE slicing (REVIEW.md #10).
  const redacted = redactHighConfidenceSecrets(raw).text;
  if (redacted.length <= maxChars) return redacted;
  const omitted = redacted.length - maxChars;
  return `${redacted.slice(0, maxChars)}\n[... ${omitted} chars omitted from compaction prompt]`;
}

function boundToolArgValue(value: unknown, maxChars: number, depth: number): { value: unknown; changed: boolean } {
  if (typeof value === "string") {
    if (value.length <= maxChars) return { value, changed: false };
    return { value: truncateToolArgString(value, maxChars), changed: true };
  }
  if (depth >= 4) return { value, changed: false };
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const res = boundToolArgValue(item, maxChars, depth + 1);
      if (res.changed) changed = true;
      return res.value;
    });
    return changed ? { value: next, changed: true } : { value, changed: false };
  }
  if (!isRecord(value)) return { value, changed: false };
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    const res = boundToolArgValue(v, maxChars, depth + 1);
    if (res.changed) changed = true;
    next[k] = res.value;
  }
  return changed ? { value: next, changed: true } : { value, changed: false };
}

/**
 * Returns a shallow copy of messages with oversized `toolCall.arguments` string
 * fields redacted-then-truncated so Pi's `serializeConversation` cannot blow up
 * compaction prompt inputs on large `write`/`edit` tool calls.
 */
export function boundToolCallArgumentsForSerialization<T>(
  messages: readonly T[],
  maxArgChars = MAX_COMPACTION_TOOL_ARG_CHARS,
): T[] {
  return messages.map((msg) => {
    if (!isRecord(msg) || msg.role !== "assistant" || !Array.isArray(msg.content)) return msg;
    let msgChanged = false;
    const nextContent = msg.content.map((block: unknown) => {
      if (!isRecord(block) || block.type !== "toolCall" || !isRecord(block.arguments)) return block;
      const bounded = boundToolArgValue(block.arguments, maxArgChars, 0);
      if (!bounded.changed) return block;
      msgChanged = true;
      return { ...block, arguments: bounded.value };
    });
    return msgChanged ? ({ ...msg, content: nextContent } as T) : msg;
  });
}

function isThinkingLevelSupported(model: CompactionModelLike, level: CompactionThinkingLevel): boolean {
  if (!model.reasoning) return level === "off";
  if (
    level === "off" &&
    (model.api === "google-generative-ai" || model.api === "google-vertex") &&
    (!model.thinkingLevelMap || (model.thinkingLevelMap.off === undefined && /2\.5-pro/i.test(model.id ?? "")))
  ) {
    // pi-ai google-shared.ts sends thinkingBudget: 0 when off on legacy Google models without
    // explicit off support (e.g. gemini-2.5-pro), which rejects budget 0.
    return false;
  }
  const mapped = model.thinkingLevelMap?.[level];
  if (level === "xhigh" || level === "max") {
    return mapped !== undefined && mapped !== null;
  }
  return BASE_THINKING_LEVELS.includes(level) && mapped !== null;
}

function lowestSupportedNonOffLevel(model: CompactionModelLike): Exclude<CompactionThinkingLevel, "off"> {
  for (const level of NON_OFF_THINKING_ORDER) {
    if (isThinkingLevelSupported(model, level)) return level;
  }
  return "low";
}

function resolveNonReasoningMaxTokens(modelMaxTokens: number | undefined): number {
  if (typeof modelMaxTokens === "number" && Number.isFinite(modelMaxTokens) && modelMaxTokens > 0) {
    return Math.min(Math.floor(modelMaxTokens), COMPACTION_NON_REASONING_MAX_TOKENS);
  }
  return COMPACTION_NON_REASONING_MAX_TOKENS;
}

/**
 * Resolves provider-safe compaction `reasoning` and `maxTokens` options matching
 * `pi-ai`'s sparse `thinkingLevelMap` contract:
 * - Never forces thinking off on mandatory-reasoning or unmapped Google models.
 * - Caps `medium`/`high`/`xhigh`/`max` down to `low` (or `minimal` / model floor).
 * - Sets a runaway `maxTokens` cap ONLY on non-reasoning models; omits `maxTokens`
 *   on reasoning-capable models (matching advisor/engine.ts & Pi #9512) so proxies
 *   or models whose thinking shares `maxTokens` never trigger `length` stops.
 */
export function resolveCompactionCallOptions(
  model: CompactionModelLike,
  requestedThinkingLevel?: string,
): CompactionCallOptions {
  if (!model.reasoning) {
    return { maxTokens: resolveNonReasoningMaxTokens(model.maxTokens) };
  }
  const req = requestedThinkingLevel as CompactionThinkingLevel | undefined;
  if (!req || req === "off") {
    if (isThinkingLevelSupported(model, "off")) {
      return {};
    }
    return { reasoning: lowestSupportedNonOffLevel(model) };
  }
  if (req === "minimal" || req === "low") {
    return {
      reasoning: isThinkingLevelSupported(model, req) ? req : lowestSupportedNonOffLevel(model),
    };
  }
  if (isThinkingLevelSupported(model, "low")) return { reasoning: "low" };
  if (isThinkingLevelSupported(model, "minimal")) return { reasoning: "minimal" };
  return { reasoning: lowestSupportedNonOffLevel(model) };
}

/**
 * Builds the standalone user prompt for single-pass rolling state-snapshot compaction.
 * Strips mechanical blocks from `previousSummary` and pre-trims oversized legacy
 * summaries (e.g. from pre-upgrade sessions) to `2x` output budget.
 */
export function buildSnapshotCompactionPrompt(args: {
  readonly conversationText: string;
  readonly turnPrefixText?: string;
  readonly previousSummary?: string;
  readonly customInstructions?: string;
  readonly contextWindow?: number;
}): { readonly systemPrompt: string; readonly userPrompt: string } {
  const parts: string[] = [];
  const conv = args.conversationText.trim();
  const prefix = args.turnPrefixText?.trim() ?? "";

  if (conv) parts.push(`<conversation>\n${conv}\n</conversation>`);
  if (prefix) parts.push(`<current-turn-prefix>\n${prefix}\n</current-turn-prefix>`);

  const cleanedPrev = stripMechanicalCompactionBlocks(args.previousSummary ?? "");
  if (cleanedPrev) {
    const legacyInputCap = computeCompactionSummaryTokenBudget({ contextWindow: args.contextWindow }) * 2;
    const boundedPrev =
      estimateSummaryTokens(cleanedPrev) > legacyInputCap
        ? enforceCompactionSummaryBudget(cleanedPrev, { maxTokens: legacyInputCap })
        : cleanedPrev;
    parts.push(`<previous-summary>\n${boundedPrev}\n</previous-summary>`);
  }

  const preamble = cleanedPrev ? SNAPSHOT_UPDATE_PREAMBLE : SNAPSHOT_INITIAL_PREAMBLE;
  let instructions = `${preamble}\n\n${SNAPSHOT_INSTRUCTIONS_SHARED}`;
  const focus = args.customInstructions?.trim();
  if (focus) {
    instructions = `${instructions}\n\nAdditional focus:\n${focus}`;
  }
  parts.push(instructions);

  return {
    systemPrompt: SNAPSHOT_SUMMARIZATION_SYSTEM_PROMPT,
    userPrompt: parts.join("\n\n"),
  };
}

/**
 * Builds the standalone Pi `streamSimple` context payload for rolling snapshot compaction.
 */
export function buildSnapshotStreamContext(args: {
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly timestamp?: number;
}) {
  return {
    systemPrompt: args.systemPrompt,
    messages: [
      {
        role: "user" as const,
        content: [{ type: "text" as const, text: args.userPrompt }],
        timestamp: args.timestamp ?? Date.now(),
      },
    ],
  };
}

export interface SnapshotRetryPolicyLike {
  readonly enabled?: boolean;
  readonly maxRetries?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
}

export interface SnapshotAssistantResponseLike {
  readonly stopReason?: string;
  readonly errorMessage?: string;
  readonly content?: readonly unknown[];
  readonly usage?: unknown;
}

/**
 * Builds standalone `streamSimple` options (`cacheRetention: "none"`, `disableContinuation: true`,
 * provider-safe thinking/maxTokens, and bounded SDK retry forwarding).
 */
export function buildStandaloneStreamCallOptions(args: {
  readonly model: CompactionModelLike;
  readonly thinkingLevel: string | undefined;
  readonly signal: AbortSignal | undefined;
  readonly sessionId: string;
  readonly retryPolicy: SnapshotRetryPolicyLike | undefined;
}): Record<string, unknown> {
  const modelBudget = resolveCompactionCallOptions(args.model, args.thinkingLevel);
  const opts: Record<string, unknown> = {
    signal: args.signal,
    cacheRetention: "none",
    disableContinuation: true,
    ...(args.sessionId !== "unknown" ? { sessionId: args.sessionId } : {}),
    ...(modelBudget.reasoning ? { reasoning: modelBudget.reasoning } : {}),
    ...(modelBudget.maxTokens !== undefined ? { maxTokens: modelBudget.maxTokens } : {}),
  };
  if (args.retryPolicy) {
    if (args.retryPolicy.enabled === false) {
      opts.maxRetries = 0;
    } else if (typeof args.retryPolicy.maxRetries === "number" && Number.isFinite(args.retryPolicy.maxRetries)) {
      opts.maxRetries = Math.max(0, Math.min(3, Math.floor(args.retryPolicy.maxRetries)));
    }
    if (typeof args.retryPolicy.maxDelayMs === "number" && Number.isFinite(args.retryPolicy.maxDelayMs) && args.retryPolicy.maxDelayMs > 0) {
      opts.maxRetryDelayMs = Math.floor(args.retryPolicy.maxDelayMs);
    }
  }
  return opts;
}

/**
 * Validates a standalone snapshot summarization response, unwrapping `<summary>`,
 * stripping echoed mechanical blocks, and enforcing the O(1) summary budget.
 */
export function validateStandaloneSnapshotResponse(
  response: SnapshotAssistantResponseLike,
  signal: AbortSignal | undefined,
  contextWindow: number | undefined,
): { summary: string; usage: unknown } {
  if (signal?.aborted || response.stopReason === "aborted") {
    throw new Error("Compaction aborted");
  }
  if (response.stopReason === "error") {
    throw new Error(`Summarization failed: ${response.errorMessage || "Unknown error"}`);
  }
  if (response.stopReason === "length") {
    throw new Error("Summarization failed: generation hit the token cap and the summary is incomplete");
  }
  if (
    Array.isArray(response.content) &&
    response.content.some((b) => isRecord(b) && b.type === "toolCall")
  ) {
    throw new Error("Summarization attempted to call a tool");
  }
  const rawText = Array.isArray(response.content)
    ? response.content
        .filter((b): b is { type: string; text: string } => isRecord(b) && b.type === "text" && typeof b.text === "string")
        .map((b) => b.text)
        .join("")
    : "";
  const parsed = parseSnapshotSummaryText(rawText);
  if (!parsed.ok) {
    throw new Error(
      parsed.reason === "empty"
        ? "Summarization returned an empty summary"
        : "Summarization returned malformed <summary> tags",
    );
  }
  const cleaned = stripMechanicalCompactionBlocks(parsed.summary);
  if (!cleaned) {
    throw new Error("Summarization returned an empty summary");
  }
  return {
    summary: enforceCompactionSummaryBudget(cleaned, { contextWindow }),
    usage: response.usage,
  };
}
