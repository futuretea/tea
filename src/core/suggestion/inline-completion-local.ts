import { looksLikeHandle } from "../config/compaction/identifiers.js";
import { redactHighConfidenceSecrets, scanHighConfidenceSecrets } from "../guard/secret-redact.js";
import {
  type PromptSuggestionContextEntryLike,
  findActiveCompactionEntry,
  sanitizeSuggestionText,
} from "./suggestion-context.js";
import type { PromptSuggestionPrefixMatch } from "./suggestion-runtime.js";
import { readSuggestionTextContent } from "./suggestion-validation.js";

export const LOCAL_COMPLETION_MAX_PROMPTS = 64;
export const LOCAL_COMPLETION_MAX_PROMPT_CHARS = 160;
export const LOCAL_COMPLETION_MAX_TOKENS = 128;
export const LOCAL_COMPLETION_MAX_TOKEN_CHARS = 120;
export const LOCAL_HISTORY_STORE_MAX_SCOPES = 16;
export const LOCAL_HISTORY_MIN_CJK_CHARS = 2;
export const LOCAL_HISTORY_MIN_ASCII_CHARS = 3;

const SHARED_RECENT_PROMPT_HISTORY_SYMBOL = Symbol.for("tea.recentPromptHistory.v1");
const MAX_ASSISTANT_MESSAGES_FOR_TOKENS = 8;
const MAX_ASSISTANT_TEXT_CHARS_FOR_TOKENS = 8_000;

const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff]/gu;
const BACKTICK_SPAN_RE = /`([^`\r\n]{3,120})`/gu;
const CODE_IDENTIFIER_TOKEN_RE = /^[A-Za-z_][A-Za-z0-9_]{3,}$/u;
const INTERNAL_CODE_SHAPE_RE = /(?:[a-z][A-Z]|[A-Z]{2,}[a-z]|[_0-9])/u;
const TRAILING_TOKEN_RE = /([A-Za-z0-9._/-]+)$/u;
const TOKEN_BOUNDARY_BEFORE_RE = /^$|[\s\u3400-\u4dbf\u4e00-\u9fff(\[{"'`：，、:,]$/u;
const PRE_SKILL_PATH_CHAR_RE = /[A-Za-z0-9._~:/\\\-?&=+#%]/u;
const SKILL_AUTOCOMPLETE_SUFFIX_RE = /(\/(?:skill(?:s)?:[^\s/]*|sk(?:i(?:l(?:l(?:s)?)?)?)?))$/iu;
const AT_OR_HASH_TRIGGER_RE = /(?:^|[\s\u3400-\u4dbf\u4e00-\u9fff(\[{"'`：，、:,])(?:@[^\s]*|#[^\s]*)$/u;
const REDACTED_MARKER_RE = /\[REDACTED/iu;
const PATH_TOOL_NAMES = new Set(["read", "edit", "write", "grep", "find", "ls"]);

export interface LocalCompletionIndex {
  readonly prompts: readonly string[];
  readonly tokens: readonly string[];
}

export interface ExtractLocalCompletionOptions {
  readonly recentPrompts?: readonly string[];
  readonly workspacePaths?: readonly string[];
}

export function countCjkChars(text: string): number {
  const matches = text.match(CJK_CHAR_RE);
  return matches ? matches.length : 0;
}

function removeTaggedBlocks(value: string, openPrefix: string, closeTag: string): string {
  let out = "";
  let cursor = 0;
  for (;;) {
    const start = value.indexOf(openPrefix, cursor);
    if (start === -1) break;
    const end = value.indexOf(closeTag, start + openPrefix.length);
    if (end === -1) break;
    out += value.slice(cursor, start);
    cursor = end + closeTag.length;
  }
  return out + value.slice(cursor);
}

function hasTrailingSkillAutocomplete(typed: string): boolean {
  const match = SKILL_AUTOCOMPLETE_SUFFIX_RE.exec(typed);
  if (!match) return false;
  const beforeIdx = match.index - 1;
  if (beforeIdx < 0) return true;
  return !PRE_SKILL_PATH_CHAR_RE.test(typed[beforeIdx]!);
}

/**
 * Returns true when mid-typing inline completion should stay inactive so it
 * never fights empty drafts, multi-line edits, leading slash/bash commands,
 * or active `@` / `#ref:` / `/skill:` autocomplete popups.
 */
export function shouldSkipInlineDraftCompletion(typed: string): boolean {
  if (!typed || typed.trim().length === 0) return true;
  if (typed.includes("\n") || typed.includes("\r") || typed.includes("\t")) return true;
  const trimmedStart = typed.trimStart();
  if (trimmedStart.startsWith("/") || trimmedStart.startsWith("!")) return true;
  if (AT_OR_HASH_TRIGGER_RE.test(typed)) return true;
  return hasTrailingSkillAutocomplete(typed);
}

function normalizePromptHistoryItem(raw: string): string | undefined {
  const stripped = removeTaggedBlocks(
    removeTaggedBlocks(
      removeTaggedBlocks(raw, "<system-reminder>", "</system-reminder>"),
      "<tea-runaway-hint>",
      "</tea-runaway-hint>",
    ),
    "<skill ",
    "</skill>",
  ).trim();
  if (!stripped || /[\r\n\t]/u.test(stripped)) return undefined;
  const clean = sanitizeSuggestionText(stripped);
  if (!clean || clean.length > LOCAL_COMPLETION_MAX_PROMPT_CHARS) return undefined;
  if (scanHighConfidenceSecrets(stripped).length > 0 || scanHighConfidenceSecrets(clean).length > 0) return undefined;
  if (clean.startsWith("/") || clean.startsWith("!") || REDACTED_MARKER_RE.test(clean)) return undefined;
  return clean;
}

function isCodeIdentifierToken(value: string): boolean {
  return CODE_IDENTIFIER_TOKEN_RE.test(value) && INTERNAL_CODE_SHAPE_RE.test(value);
}

function normalizeTokenCandidate(raw: string, requirePathOrHandle: boolean): string | undefined {
  const clean = sanitizeSuggestionText(raw).replace(/^\.\//u, "");
  if (clean.length < 4 || clean.length > LOCAL_COMPLETION_MAX_TOKEN_CHARS) return undefined;
  if (/\s/u.test(clean) || REDACTED_MARKER_RE.test(clean)) return undefined;
  if (scanHighConfidenceSecrets(raw).length > 0 || scanHighConfidenceSecrets(clean).length > 0) return undefined;
  if (requirePathOrHandle && !looksLikeHandle(clean) && !isCodeIdentifierToken(clean)) return undefined;
  return clean;
}

function pushUniqueBounded(target: string[], seen: Set<string>, value: string | undefined, limit: number): void {
  if (!value || target.length >= limit || seen.has(value)) return;
  seen.add(value);
  target.push(value);
}

function readPathArg(rawArgs: unknown): string | undefined {
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) return undefined;
  const rec = rawArgs as Record<string, unknown>;
  if (typeof rec.path === "string" && rec.path.trim()) return rec.path.trim();
  if (typeof rec.file_path === "string" && rec.file_path.trim()) return rec.file_path.trim();
  return undefined;
}

function collectAssistantToolCallPaths(
  content: readonly { readonly type?: string; readonly name?: string; readonly arguments?: unknown }[],
  tokens: string[],
  seen: Set<string>,
): void {
  for (let i = content.length - 1; i >= 0; i -= 1) {
    const part = content[i];
    if (part?.type !== "toolCall" || typeof part.name !== "string" || !PATH_TOOL_NAMES.has(part.name)) continue;
    const rawPath = readPathArg(part.arguments);
    if (rawPath) pushUniqueBounded(tokens, seen, normalizeTokenCandidate(rawPath, false), LOCAL_COMPLETION_MAX_TOKENS);
  }
}

function collectNestedToolResultPaths(
  calls: readonly { readonly name?: string; readonly arguments?: unknown }[],
  tokens: string[],
  seen: Set<string>,
): void {
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    const nested = calls[i];
    if (typeof nested?.name !== "string" || !PATH_TOOL_NAMES.has(nested.name)) continue;
    const rawPath = readPathArg(nested.arguments);
    if (rawPath) pushUniqueBounded(tokens, seen, normalizeTokenCandidate(rawPath, false), LOCAL_COMPLETION_MAX_TOKENS);
  }
}

function collectToolPathsFromEntry(
  entry: PromptSuggestionContextEntryLike,
  tokens: string[],
  seen: Set<string>,
): void {
  if (entry.type !== "message" || !entry.message) return;
  const msg = entry.message;
  if (msg.role === "assistant" && Array.isArray(msg.content)) {
    collectAssistantToolCallPaths(msg.content, tokens, seen);
  } else if (msg.role === "toolResult" && Array.isArray(msg.nestedCalls?.calls)) {
    collectNestedToolResultPaths(msg.nestedCalls.calls, tokens, seen);
  }
}

function collectCodeSpanTokens(rawText: string, tokens: string[], seen: Set<string>): void {
  if (!rawText || tokens.length >= LOCAL_COMPLETION_MAX_TOKENS) return;
  const redacted = redactHighConfidenceSecrets(rawText).text;
  const bounded =
    redacted.length > MAX_ASSISTANT_TEXT_CHARS_FOR_TOKENS
      ? redacted.slice(redacted.length - MAX_ASSISTANT_TEXT_CHARS_FOR_TOKENS)
      : redacted;
  const spans: string[] = [];
  for (const match of bounded.matchAll(BACKTICK_SPAN_RE)) {
    const val = (match[1] ?? "").trim();
    if (val) spans.push(val);
  }
  for (let i = spans.length - 1; i >= 0; i -= 1) {
    pushUniqueBounded(tokens, seen, normalizeTokenCandidate(spans[i]!, true), LOCAL_COMPLETION_MAX_TOKENS);
  }
}

function collectPromptsFromSources(
  entries: readonly PromptSuggestionContextEntryLike[],
  recentPrompts: readonly string[] | undefined,
): string[] {
  const prompts: string[] = [];
  const seen = new Set<string>();
  for (const raw of recentPrompts ?? []) {
    pushUniqueBounded(prompts, seen, normalizePromptHistoryItem(raw), LOCAL_COMPLETION_MAX_PROMPTS);
  }
  for (let i = entries.length - 1; i >= 0 && prompts.length < LOCAL_COMPLETION_MAX_PROMPTS; i -= 1) {
    const entry = entries[i];
    if (entry?.type !== "message" || entry.message?.role !== "user") continue;
    const text = readSuggestionTextContent(entry.message.content);
    pushUniqueBounded(prompts, seen, normalizePromptHistoryItem(text), LOCAL_COMPLETION_MAX_PROMPTS);
  }
  return prompts;
}

function collectTokensFromSources(
  entries: readonly PromptSuggestionContextEntryLike[],
  workspacePaths: readonly string[] | undefined,
): string[] {
  const tokens: string[] = [];
  const seen = new Set<string>();

  for (let i = entries.length - 1; i >= 0 && tokens.length < LOCAL_COMPLETION_MAX_TOKENS; i -= 1) {
    const entry = entries[i];
    if (entry) collectToolPathsFromEntry(entry, tokens, seen);
  }
  for (const path of workspacePaths ?? []) {
    pushUniqueBounded(tokens, seen, normalizeTokenCandidate(path, false), LOCAL_COMPLETION_MAX_TOKENS);
  }

  let assistantCount = 0;
  for (let i = entries.length - 1; i >= 0 && tokens.length < LOCAL_COMPLETION_MAX_TOKENS; i -= 1) {
    const entry = entries[i];
    if (entry?.type === "message" && entry.message?.role === "assistant") {
      if (assistantCount >= MAX_ASSISTANT_MESSAGES_FOR_TOKENS) continue;
      assistantCount += 1;
      collectCodeSpanTokens(readSuggestionTextContent(entry.message.content), tokens, seen);
    } else if (entry?.type === "branch_summary" && typeof entry.summary === "string") {
      collectCodeSpanTokens(entry.summary, tokens, seen);
    }
  }
  const activeCompaction = findActiveCompactionEntry(entries);
  if (activeCompaction && typeof activeCompaction.entry.summary === "string") {
    const summaryBody = removeTaggedBlocks(
      activeCompaction.entry.summary,
      "<compaction_archives>",
      "</compaction_archives>",
    );
    collectCodeSpanTokens(summaryBody, tokens, seen);
  }
  return tokens;
}

/**
 * Extracts recency-ordered, secret-redacted, terminal-sanitized local completion
 * candidates (submitted prompts + session/workspace file paths & code handles).
 */
export function extractLocalCompletionIndex(
  entries: readonly PromptSuggestionContextEntryLike[],
  options?: ExtractLocalCompletionOptions,
): LocalCompletionIndex {
  return {
    prompts: collectPromptsFromSources(entries, options?.recentPrompts),
    tokens: collectTokensFromSources(entries, options?.workspacePaths),
  };
}

function meetsLocalHistoryMinLength(typed: string): boolean {
  if (countCjkChars(typed) >= LOCAL_HISTORY_MIN_CJK_CHARS) return true;
  return typed.replace(/\s+/gu, "").length >= LOCAL_HISTORY_MIN_ASCII_CHARS;
}

function extractEligibleTrailingToken(typed: string): string | undefined {
  if (/\s$/u.test(typed)) return undefined;
  const match = TRAILING_TOKEN_RE.exec(typed);
  if (!match?.[1]) return undefined;
  const token = match[1];
  const before = match.index > 0 ? typed[match.index - 1]! : "";
  if (!TOKEN_BOUNDARY_BEFORE_RE.test(before)) return undefined;
  const isPathOrJoined = token.length >= 3 && /[/_.-]/u.test(token) && /[A-Za-z0-9]/u.test(token);
  if (isPathOrJoined) return token;
  if (token.length >= 4 && CODE_IDENTIFIER_TOKEN_RE.test(token) && INTERNAL_CODE_SHAPE_RE.test(token)) {
    return token;
  }
  return undefined;
}

function matchTokenPrefix(token: string, candidates: readonly string[]): string | undefined {
  const normalizedToken = token.startsWith("./") ? token.slice(2) : token;
  if (normalizedToken.length < 2) return undefined;
  for (const candidate of candidates) {
    if (candidate.length > normalizedToken.length && candidate.startsWith(normalizedToken)) {
      return candidate.slice(normalizedToken.length);
    }
  }
  return undefined;
}

/**
 * Matches a live single-line draft at 0ms / 0 tokens against:
 * 1) recent submitted prompt history (whole-draft prefix), then
 * 2) trailing file path or code identifier tokens from session & workspace.
 */
export function matchLocalInlineCompletion(
  typed: string,
  index: LocalCompletionIndex,
): PromptSuggestionPrefixMatch | undefined {
  if (shouldSkipInlineDraftCompletion(typed)) return undefined;
  if (typed.length >= LOCAL_COMPLETION_MAX_PROMPT_CHARS) return undefined;

  if (meetsLocalHistoryMinLength(typed)) {
    for (const prompt of index.prompts) {
      if (prompt.length > typed.length && prompt.startsWith(typed)) {
        return { fullText: prompt, suffix: prompt.slice(typed.length), index: 0, total: 1 };
      }
    }
  }

  const trailing = extractEligibleTrailingToken(typed);
  if (!trailing) return undefined;
  const suffix = matchTokenPrefix(trailing, index.tokens);
  if (!suffix || typed.length + suffix.length > LOCAL_COMPLETION_MAX_PROMPT_CHARS) return undefined;
  return { fullText: `${typed}${suffix}`, suffix, index: 0, total: 1 };
}

/**
 * Process-scoped bounded LRU store of recent sanitized user prompts keyed by
 * `(teaHome, cwd)` for instant 0ms history prefix completion across turns and `/reload`.
 * Strictly in-memory (never persisted to disk or session JSONL).
 */
export class RecentPromptHistoryStore {
  private readonly scopes = new Map<string, string[]>();
  private readonly maxScopes: number;
  private readonly maxPromptsPerScope: number;

  constructor(options?: { readonly maxScopes?: number; readonly maxPromptsPerScope?: number }) {
    this.maxScopes = options?.maxScopes ?? LOCAL_HISTORY_STORE_MAX_SCOPES;
    this.maxPromptsPerScope = options?.maxPromptsPerScope ?? LOCAL_COMPLETION_MAX_PROMPTS;
  }

  record(scopeKey: string, rawPrompt: string): boolean {
    if (!scopeKey) return false;
    const normalized = normalizePromptHistoryItem(rawPrompt);
    if (!normalized) return false;
    const existing = this.scopes.get(scopeKey) ?? [];
    const next = [normalized, ...existing.filter((item) => item !== normalized)].slice(0, this.maxPromptsPerScope);
    this.scopes.delete(scopeKey);
    this.scopes.set(scopeKey, next);
    while (this.scopes.size > this.maxScopes) {
      const oldest = this.scopes.keys().next().value;
      if (oldest === undefined) break;
      this.scopes.delete(oldest);
    }
    return true;
  }

  list(scopeKey: string): readonly string[] {
    if (!scopeKey) return [];
    const existing = this.scopes.get(scopeKey);
    if (!existing) return [];
    this.scopes.delete(scopeKey);
    this.scopes.set(scopeKey, existing);
    return existing;
  }

  clear(scopeKey?: string): void {
    if (scopeKey !== undefined) {
      this.scopes.delete(scopeKey);
      return;
    }
    this.scopes.clear();
  }
}

export function getSharedRecentPromptHistoryStore(): RecentPromptHistoryStore {
  const g = globalThis as Record<symbol, unknown>;
  let store = g[SHARED_RECENT_PROMPT_HISTORY_SYMBOL] as RecentPromptHistoryStore | undefined;
  if (!store) {
    store = new RecentPromptHistoryStore();
    g[SHARED_RECENT_PROMPT_HISTORY_SYMBOL] = store;
  }
  return store;
}
