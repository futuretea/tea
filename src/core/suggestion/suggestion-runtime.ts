import { CURSOR_MARKER, renderFakeCursor, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { stripAllTerminalEscapes } from "../guard/terminal-sanitize.js";
import {
  type PromptSuggestionMessageLike,
  buildPromptSuggestionStreamOptions,
  validatePromptSuggestions,
} from "./prompt-suggestion.js";
import {
  type SamePrefixSuggestionPlan,
  buildSamePrefixSuggestionStreamOptions,
} from "./same-prefix-suggestion.js";
import { type PromptSuggestionContextEntryLike, findActiveCompactionEntry } from "./suggestion-context.js";

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export interface GhostThemeLike {
  fg(color: string, text: string): string;
}

export interface PromptSuggestionPrefixMatch {
  readonly fullText: string;
  readonly suffix: string;
  readonly index: number;
  readonly total: number;
}

export interface InlineGhostLineOptions {
  readonly typed?: string;
  readonly suffix: string;
  readonly badge?: string;
  readonly fallbackBadge?: string;
  readonly innerWidth: number;
  readonly paddingX: number;
  readonly focused: boolean;
  readonly theme?: GhostThemeLike;
}

export interface GhostBadgeSelection {
  readonly badge?: string;
  readonly fallbackBadge?: string;
}

export function resolveGhostSuggestionBadges(
  typed: string,
  match: PromptSuggestionPrefixMatch,
  showOffHint: boolean,
): GhostBadgeSelection {
  if (typed.length > 0) return {};
  const countBadge = match.total > 1 ? ` · ${match.index + 1}/${match.total}` : undefined;
  if (!showOffHint) return countBadge ? { badge: countBadge } : {};
  return {
    badge: `${countBadge ?? ""} · /suggestions off`,
    ...(countBadge ? { fallbackBadge: countBadge } : {}),
  };
}

export function matchPrefixSuggestionInList(
  candidates: readonly string[],
  typed: string,
): PromptSuggestionPrefixMatch | undefined {
  if (candidates.length === 0) return undefined;
  if (typed.length === 0) {
    const first = candidates[0]!;
    return { fullText: first, suffix: first, index: 0, total: candidates.length };
  }
  if (typed.includes("\n") || typed.includes("\t") || typed.trim().length === 0) return undefined;
  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i]!;
    if (candidate.length > typed.length && candidate.startsWith(typed)) {
      return { fullText: candidate, suffix: candidate.slice(typed.length), index: i, total: candidates.length };
    }
  }
  return undefined;
}

function fitGhostSuffixAndBadge(
  suffix: string,
  badge: string,
  fallbackBadge: string,
  available: number,
): { readonly fittedSuffix: string; readonly badgeText: string; readonly badgeWidth: number } {
  const minBodyWidth = suffix ? visibleWidth(suffix) : 1;
  for (const candidate of [badge, fallbackBadge]) {
    const w = candidate ? visibleWidth(candidate) : 0;
    if (w > 0 && minBodyWidth + w <= available) {
      return { fittedSuffix: suffix, badgeText: candidate, badgeWidth: w };
    }
  }
  return {
    fittedSuffix: stripAllTerminalEscapes(truncateToWidth(suffix, available, "…")),
    badgeText: "",
    badgeWidth: 0,
  };
}

function renderGhostSegment(
  fittedSuffix: string,
  focused: boolean,
  dim: (text: string) => string,
): { readonly body: string; readonly width: number } {
  const firstGrapheme = graphemeSegmenter.segment(fittedSuffix)[Symbol.iterator]().next().value?.segment ?? "";
  const marker = focused ? CURSOR_MARKER : "";
  if (!firstGrapheme) {
    return { body: `${marker}${renderFakeCursor(" ")}`, width: 1 };
  }
  const rest = fittedSuffix.slice(firstGrapheme.length);
  return {
    body: `${marker}${renderFakeCursor(dim(firstGrapheme))}${dim(rest)}`,
    width: visibleWidth(fittedSuffix),
  };
}

export function formatInlineGhostLine(options: InlineGhostLineOptions): string {
  const safeWidth = Math.max(1, Math.floor(options.innerWidth));
  const maxPadding = Math.max(0, Math.floor((safeWidth - 1) / 2));
  const clampedPad = Math.min(Math.max(0, options.paddingX), maxPadding);
  const contentWidth = Math.max(1, safeWidth - clampedPad * 2);
  const lrPad = " ".repeat(clampedPad);
  const typed = options.typed ?? "";
  const typedWidth = visibleWidth(typed);
  if (typedWidth >= contentWidth) {
    const clippedTyped = stripAllTerminalEscapes(truncateToWidth(typed, contentWidth, ""));
    const padRight = " ".repeat(Math.max(0, contentWidth - visibleWidth(clippedTyped)));
    return `${lrPad}${clippedTyped}${padRight}${lrPad}`;
  }
  const dim = (text: string) => (options.theme && text ? options.theme.fg("dim", text) : text);
  const badge = options.badge ?? "";
  const fallbackBadge = options.fallbackBadge ?? "";
  const { fittedSuffix, badgeText, badgeWidth } = fitGhostSuffixAndBadge(options.suffix, badge, fallbackBadge, contentWidth - typedWidth);
  const ghost = renderGhostSegment(fittedSuffix, options.focused, dim);
  const renderedBadge = badgeWidth > 0 ? dim(badgeText) : "";
  const padRight = " ".repeat(Math.max(0, contentWidth - typedWidth - ghost.width - badgeWidth));
  return `${lrPad}${typed}${ghost.body}${renderedBadge}${padRight}${lrPad}`;
}

export interface SuggestionCtxLike {
  readonly isIdle?: () => boolean;
  readonly hasPendingMessages?: () => boolean;
  readonly sessionManager?: {
    readonly buildContextEntries?: () => readonly unknown[];
    readonly getBranch?: () => readonly unknown[];
    readonly getSessionId?: () => string;
    readonly getLeafId?: () => string | null;
  };
}

export function readSuggestionBranchEntries(ctx: SuggestionCtxLike): readonly PromptSuggestionEntryWithId[] {
  const sm = ctx.sessionManager;
  const entries =
    typeof sm?.buildContextEntries === "function"
      ? sm.buildContextEntries()
      : typeof sm?.getBranch === "function"
        ? sm.getBranch()
        : [];
  return (entries ?? []) as readonly PromptSuggestionEntryWithId[];
}

export function readSuggestionSessionId(ctx: SuggestionCtxLike): string {
  const sm = ctx.sessionManager;
  return (typeof sm?.getSessionId === "function" ? sm.getSessionId() : "").trim() || "unknown";
}

export function isSuggestionCtxIdle(ctx: SuggestionCtxLike): boolean {
  const idleOk = typeof ctx.isIdle !== "function" || ctx.isIdle();
  const pending = typeof ctx.hasPendingMessages === "function" && ctx.hasPendingMessages();
  return idleOk && !pending;
}

export function formatGhostPlaceholderLine(
  suggestion: string,
  innerWidth: number,
  paddingX: number,
  focused: boolean,
  theme?: GhostThemeLike,
): string {
  return formatInlineGhostLine({ suffix: suggestion, innerWidth, paddingX, focused, theme });
}

export const PROMPT_SUGGESTION_CACHE_TTL_MS = 10 * 60_000;
export const PROMPT_SUGGESTION_CACHE_MAX_ENTRIES = 32;
export const MODE_A_CACHE_MISS_MIN_TOKENS = 4_000;
export const MODE_A_CACHE_MISS_THRESHOLD = 2;

const SHARED_SUGGESTION_CACHE_SYMBOL = Symbol.for("tea.promptSuggestionCache.v1");

export interface PromptSuggestionEntryWithId extends PromptSuggestionContextEntryLike {
  readonly id?: string;
}

interface CachedSuggestionRecord {
  readonly suggestions: readonly string[];
  readonly createdAtMs: number;
  retired: boolean;
}

function summarizeMessageSnippet(content: unknown): string {
  if (typeof content === "string") return `${content.length}:${content.slice(0, 48)}`;
  if (!Array.isArray(content)) return "0:";
  let text = "";
  for (const part of content) {
    if (part && typeof part === "object" && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string") {
      text += (part as { text: string }).text;
      if (text.length >= 48) break;
    }
  }
  return `${text.length}:${text.slice(0, 48)}`;
}

function describeAnchorEntry(entry: PromptSuggestionEntryWithId, count: number): string {
  if (typeof entry.id === "string" && entry.id.trim()) {
    return `${count}:${entry.id.trim()}`;
  }
  if (entry.type === "branch_summary") {
    const summary = typeof entry.summary === "string" ? entry.summary : "";
    return `${count}:branch_summary:${summary.length}:${summary.slice(0, 48)}`;
  }
  const role = entry.message?.role ?? "msg";
  return `${count}:${role}:${summarizeMessageSnippet(entry.message?.content)}`;
}

function formatCompactionAnchorPrefix(entry: PromptSuggestionEntryWithId | undefined): string {
  if (!entry) return "";
  const id = typeof entry.id === "string" ? entry.id.trim() : "";
  if (id) return `compaction:${id}|`;
  const summary = typeof entry.summary === "string" ? entry.summary : "";
  return `compaction:${summary.length}:${summary.slice(0, 48)}|`;
}

function isConversationalAnchorEntry(entry: PromptSuggestionEntryWithId | undefined): boolean {
  if (entry?.type === "branch_summary") return true;
  if (entry?.type !== "message" || !entry.message) return false;
  return entry.message.role === "user" || entry.message.role === "assistant";
}

/**
 * Anchors prompt-suggestion staleness and caching to the active compaction
 * checkpoint and latest conversational `user`/`assistant`/`branch_summary`
 * entry rather than raw `leafId`, so trailing extension custom/usage entries
 * do not falsely invalidate or break restore of a valid suggestion.
 */
export function resolveConversationAnchor(
  entries: readonly PromptSuggestionEntryWithId[],
  fallbackLeafId?: string | null,
): string {
  const activeCompaction = findActiveCompactionEntry(entries);
  const compactionPrefix = formatCompactionAnchorPrefix(activeCompaction?.entry);
  let conversationalCount = 0;
  let lastConversational: PromptSuggestionEntryWithId | undefined;
  const startIdx = activeCompaction ? activeCompaction.index + 1 : 0;
  for (let i = startIdx; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!isConversationalAnchorEntry(entry)) continue;
    conversationalCount += 1;
    lastConversational = entry;
  }
  if (!lastConversational) {
    if (compactionPrefix) return `${compactionPrefix}0`;
    return fallbackLeafId ? `leaf:${fallbackLeafId}` : "";
  }
  return `${compactionPrefix}${describeAnchorEntry(lastConversational, conversationalCount)}`;
}

/**
 * Process-scoped bounded LRU cache for validated prompt suggestions keyed by
 * `(scopeKey, sessionId, conversationAnchor)`. Survives `/reload` and branch
 * revisits at zero token cost without writing ephemeral entries to session JSONL.
 */
export class PromptSuggestionResultCache {
  private readonly entries = new Map<string, CachedSuggestionRecord>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(options?: { readonly ttlMs?: number; readonly maxEntries?: number }) {
    this.ttlMs = options?.ttlMs ?? PROMPT_SUGGESTION_CACHE_TTL_MS;
    this.maxEntries = options?.maxEntries ?? PROMPT_SUGGESTION_CACHE_MAX_ENTRIES;
  }

  private buildKey(scopeKey: string, sessionId: string, anchor: string): string {
    return `${scopeKey}\0${sessionId}\0${anchor}`;
  }

  get(scopeKey: string, sessionId: string, anchor: string, nowMs: number = Date.now()): readonly string[] | undefined {
    if (!anchor) return undefined;
    const key = this.buildKey(scopeKey, sessionId, anchor);
    const rec = this.entries.get(key);
    if (!rec) return undefined;
    if (nowMs - rec.createdAtMs > this.ttlMs) {
      this.entries.delete(key);
      return undefined;
    }
    if (rec.retired) return undefined;
    // Refresh LRU order.
    this.entries.delete(key);
    this.entries.set(key, rec);
    return rec.suggestions;
  }

  set(
    scopeKey: string,
    sessionId: string,
    anchor: string,
    suggestions: readonly string[],
    nowMs: number = Date.now(),
  ): void {
    if (!anchor || suggestions.length === 0) return;
    const key = this.buildKey(scopeKey, sessionId, anchor);
    this.entries.delete(key);
    this.entries.set(key, { suggestions: [...suggestions], createdAtMs: nowMs, retired: false });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  retire(scopeKey: string, sessionId: string, anchor: string): void {
    if (!anchor) return;
    const key = this.buildKey(scopeKey, sessionId, anchor);
    const existing = this.entries.get(key);
    if (existing) {
      existing.retired = true;
      return;
    }
    // Insert a short-lived tombstone so an in-flight/revisited entry on the same anchor stays retired.
    this.entries.set(key, { suggestions: [], createdAtMs: Date.now(), retired: true });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  clear(): void {
    this.entries.clear();
  }
}

export function getSharedPromptSuggestionCache(): PromptSuggestionResultCache {
  const g = globalThis as Record<symbol, unknown>;
  let cache = g[SHARED_SUGGESTION_CACHE_SYMBOL] as PromptSuggestionResultCache | undefined;
  if (!cache) {
    cache = new PromptSuggestionResultCache();
    g[SHARED_SUGGESTION_CACHE_SYMBOL] = cache;
  }
  return cache;
}

export interface ModeAUsageObservation {
  readonly input?: number;
  readonly cacheRead?: number;
}

/**
 * Tracks consecutive Mode A same-prefix KV-cache misses per model key.
 * If a provider/gateway returns `cacheRead === 0` twice in a row for large
 * prefixes (`>= 4,000` tokens), Mode A is bypassed for the rest of the session
 * so prompt suggestions route straight to compact 3-turn Mode B instead of
 * paying repeated uncached full-history prefill.
 */
export class ModeACacheMissTracker {
  private readonly missStreaks = new Map<string, number>();
  private readonly minTokens: number;
  private readonly threshold: number;

  constructor(options?: { readonly minTokens?: number; readonly threshold?: number }) {
    this.minTokens = options?.minTokens ?? MODE_A_CACHE_MISS_MIN_TOKENS;
    this.threshold = options?.threshold ?? MODE_A_CACHE_MISS_THRESHOLD;
  }

  isBypassed(modelKey: string): boolean {
    return (this.missStreaks.get(modelKey) ?? 0) >= this.threshold;
  }

  record(modelKey: string, usage: ModeAUsageObservation | undefined, estimatedPrefixTokens: number): void {
    if (!usage || estimatedPrefixTokens < this.minTokens) return;
    const cacheRead = typeof usage.cacheRead === "number" && Number.isFinite(usage.cacheRead) ? usage.cacheRead : 0;
    if (cacheRead > 0) {
      this.missStreaks.set(modelKey, 0);
      return;
    }
    const input = typeof usage.input === "number" && Number.isFinite(usage.input) ? usage.input : 0;
    if (input < this.minTokens) return;
    this.missStreaks.set(modelKey, (this.missStreaks.get(modelKey) ?? 0) + 1);
  }

  reset(): void {
    this.missStreaks.clear();
  }
}

export interface DualModeSuggestionStreamResult {
  readonly message: PromptSuggestionMessageLike;
  readonly usages: readonly unknown[];
}

export interface DualModeSuggestionRequestArgs {
  readonly model: { readonly provider: string; readonly id: string; readonly reasoning?: boolean };
  readonly samePrefixPlan?: SamePrefixSuggestionPlan;
  readonly prompt: string;
  readonly latestUserText: string;
  readonly allowedSkillNames: ReadonlySet<string>;
  readonly allowedCommands: ReadonlySet<string>;
  readonly signal: AbortSignal;
  readonly modeACacheTracker: ModeACacheMissTracker;
  readonly callStream: (
    messages: readonly unknown[],
    options: Record<string, unknown>,
  ) => Promise<PromptSuggestionMessageLike & { readonly usage?: unknown }>;
}

/**
 * Executes Mode A (same-prefix warm KV cache) when eligible and falls back
 * transparently to Mode B (standalone compact synthesis) only on non-abort
 * transport errors or retryable protocol/mode-confusion replies, stopping
 * immediately without retry on valid suggestions, abstentions, or content-
 * filtered no-value replies while recording all incurred usages and Mode A
 * cache-miss telemetry.
 */
export async function executeDualModeSuggestionRequest(
  args: DualModeSuggestionRequestArgs,
): Promise<DualModeSuggestionStreamResult | null> {
  const { model, samePrefixPlan, prompt, latestUserText, allowedSkillNames, allowedCommands, signal, modeACacheTracker, callStream } = args;
  const usages: unknown[] = [];
  if (samePrefixPlan) {
    try {
      const msg = await callStream(
        [...samePrefixPlan.prefixMessages, { role: "user", content: samePrefixPlan.instructionText, timestamp: Date.now() }],
        buildSamePrefixSuggestionStreamOptions(model, samePrefixPlan.sessionId, samePrefixPlan.thinkingLevel, signal),
      );
      if (msg.usage) {
        usages.push(msg.usage);
        modeACacheTracker.record(`${model.provider}/${model.id}`, msg.usage as ModeAUsageObservation, samePrefixPlan.estimatedTokens);
      }
      if (signal.aborted || msg.stopReason === "aborted") return null;
      const verdict = validatePromptSuggestions(msg, latestUserText, { allowedSkillNames, allowedCommands });
      if (verdict.ok || !verdict.retryable) return { message: msg, usages };
    } catch (err) {
      if (signal.aborted) return null;
      void err;
    }
  }
  if (signal.aborted) return null;
  const fallbackMsg = await callStream(
    [{ role: "user", content: prompt, timestamp: Date.now() }],
    buildPromptSuggestionStreamOptions(model, signal),
  );
  if (fallbackMsg.usage) usages.push(fallbackMsg.usage);
  return { message: fallbackMsg, usages };
}
