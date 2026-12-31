export const TEA_SHAKE_DELTA_ENTRY_TYPE = "tea-shake-delta" as const;
export const TEA_SHAKE_CHANGED_EVENT = "tea:shake-changed" as const;

export type ShakeMode = "auto" | "dead" | "tools" | "thinking" | "images";
export type ShakeRegionKind = "toolResult" | "toolExchange" | "block" | "prose" | "thinking" | "image";
export type ShakeActionLevel = "compact" | "elide" | "collapse";
export type ShakeDeadWeightReason = "superseded-read" | "resolved-error" | "redundant-listing";
export type ShakeTriggerReason = "manual" | "cold-resume" | "threshold-tier1" | "context-panel";

export interface ShakePresetConfig {
  /** Keep the most recent context tokens intact during Stages 1–3. */
  readonly protectTokens: number;
  /** Minimum estimated tokens freed required for the plan to activate. */
  readonly minSavings: number;
  /** Minimum token size for a toolResult to be eligible. */
  readonly toolResultMinTokens: number;
  /** Minimum token size for a fenced/XML block to be eligible. */
  readonly blockMinTokens: number;
  /** Minimum token size for an older prose paragraph to be eligible in Stage 4. */
  readonly proseMinTokens: number;
  /** Minimum token size for one string toolCall argument to make its exchange collapsible. */
  readonly toolCallArgMinTokens: number;
  /** Optional target post-shake context token budget (escalates Stages 1–4 until met). */
  readonly targetTokens?: number;
  /** Enable Stage 2 structural compaction before Stage 3 full elision. */
  readonly compactStage?: boolean;
  /** Allow Stage 4 to relax the recent protectTokens tail (enabled only for rescue presets, never auto Tier 1). */
  readonly allowTailRelaxation?: boolean;
}

export const DEFAULT_AUTO_SHAKE_CONFIG: ShakePresetConfig = {
  protectTokens: 16_000,
  minSavings: 8_000,
  toolResultMinTokens: 150,
  blockMinTokens: 400,
  proseMinTokens: 600,
  toolCallArgMinTokens: 200,
  compactStage: true,
};

export const MANUAL_SHAKE_CONFIG: ShakePresetConfig = {
  protectTokens: 4_000,
  minSavings: 0,
  toolResultMinTokens: 150,
  blockMinTokens: 400,
  proseMinTokens: 600,
  toolCallArgMinTokens: 200,
  compactStage: true,
};

export const DEAD_ONLY_SHAKE_CONFIG: ShakePresetConfig = {
  protectTokens: 1_500,
  minSavings: 0,
  toolResultMinTokens: 100,
  blockMinTokens: 400,
  proseMinTokens: 600,
  toolCallArgMinTokens: 200,
  compactStage: false,
};

export const RESCUE_SHAKE_CONFIG: ShakePresetConfig = {
  protectTokens: 0,
  minSavings: 0,
  toolResultMinTokens: 120,
  blockMinTokens: 300,
  proseMinTokens: 500,
  toolCallArgMinTokens: 180,
  compactStage: false,
  allowTailRelaxation: true,
};

export interface ShakeWorkingSet {
  /** Normalized workspace file paths currently active (from /plan, recent edits, active errors, repo contracts). */
  readonly activeFiles?: ReadonlySet<string>;
  /** Extra archive root prefix whose reads must remain protected against shake recovery loops. */
  readonly archiveRootPrefix?: string;
}

export interface ShakeRegion {
  /** Deterministic structural key for selection, external scoring, and deduplication. */
  readonly id: string;
  readonly kind: ShakeRegionKind;
  /** Index of the message in the scanned array (for toolExchange, the toolResult message index). */
  readonly msgIndex: number;
  /** For toolExchange, the owning assistant message index. */
  readonly assistantMsgIndex?: number;
  /** 1-based user turn number. */
  readonly turnIndex: number;
  readonly role: string;
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly targetPath?: string;
  readonly commandSummary?: string;
  /** Content array block index (-1 for string-form message content). */
  readonly blockIndex?: number;
  /** Character offsets into text for block/prose regions. */
  readonly start?: number;
  readonly end?: number;
  /** Estimated removable/compactable tokens. */
  readonly tokens: number;
  /** For toolExchange, estimated toolCall argument tokens vs toolResult tokens. */
  readonly callTokens?: number;
  readonly resultTokens?: number;
  /** Count of thinking or image blocks removed by this region. */
  readonly blockCount?: number;
  readonly originalText: string;
  readonly label: string;
  readonly previewSummary: string;
  readonly isError: boolean;
  readonly deadWeightReason?: ShakeDeadWeightReason;
  readonly inProtectTail: boolean;
  readonly protectedReason?: string;
  readonly workingSetHit: boolean;
  /** Stability fingerprint of the message text/content at scan time. */
  readonly contentFingerprint: string;
  /** For assistant messages containing thinking blocks, whether a rewrite must also strip thinking. */
  readonly hasThinking?: boolean;
}

export interface ShakePlannedItem {
  readonly region: ShakeRegion;
  readonly level: ShakeActionLevel;
  readonly replacement: string;
  readonly replacementTokens: number;
  readonly savedTokens: number;
  readonly score: number;
  readonly stage: 1 | 2 | 3 | 4;
  readonly regionNumber: number;
}

export interface ShakePlanSummary {
  readonly tokensBefore: number;
  readonly tokensAfter: number;
  readonly tokensFreed: number;
  readonly stageReached: 0 | 1 | 2 | 3 | 4;
  readonly deadWeightDropped: number;
  readonly toolResultsCompacted: number;
  readonly toolResultsElided: number;
  readonly exchangesCollapsed: number;
  readonly blocksCompacted: number;
  readonly blocksElided: number;
  readonly proseCompacted: number;
  readonly proseElided: number;
  readonly thinkingTurnsDropped: number;
  readonly imagesDropped: number;
  readonly earliestAffectedMsgIndex: number;
}

export interface ShakePlan extends ShakePlanSummary {
  readonly mode: ShakeMode;
  readonly items: readonly ShakePlannedItem[];
  /** All eligible (non-protected) candidate regions with scores, for preview & /context X-Ray UI. */
  readonly candidates: readonly (ShakeRegion & { readonly score: number })[];
  /** Protected regions recorded for transparency in preview / X-Ray. */
  readonly protectedCount: number;
}

export interface ShakeCacheContext {
  /** Timestamp (ms) of the last answered assistant turn, if any. */
  readonly lastTurnAtMs?: number;
  /** Current timestamp (ms). Defaults to Date.now(). */
  readonly nowMs?: number;
  /** Warm prompt-cache TTL in ms (default 5 minutes). */
  readonly warmTtlMs?: number;
  /** True when the session model just changed since the last turn. */
  readonly modelChanged?: boolean;
  /** True when the session just completed a compaction with no answered turn yet. */
  readonly justCompacted?: boolean;
  /** True when the session has observed actual prompt cache activity (or unknown -> assume warm within TTL). */
  readonly hasCacheActivity?: boolean;
  /** True when nearing compaction threshold or overflow (elevates recommendation). */
  readonly nearThreshold?: boolean;
}

export interface ShakeCacheImpact {
  readonly prefixWarm: boolean;
  readonly warmReason: string;
  readonly idleMs?: number;
  readonly estimatedFreedTokens: number;
  readonly invalidatedPrefixTokens: number;
  readonly breakEvenTurns: number;
  readonly recommendation: "free-cold" | "worthwhile" | "cache-expensive" | "noop";
}

export type ShakeDeltaOp =
  | {
      readonly kind: "toolResult";
      readonly toolCallId: string;
      readonly fingerprint: string;
      readonly level: "compact" | "elide";
      readonly replacement: string;
    }
  | {
      readonly kind: "toolExchange";
      readonly toolCallId: string;
      readonly toolName: string;
      readonly fingerprint: string;
      readonly note: string;
    }
  | {
      readonly kind: "block" | "prose";
      readonly role: string;
      readonly fingerprint: string;
      readonly blockIndex: number;
      readonly start: number;
      readonly end: number;
      readonly replacement: string;
    }
  | {
      readonly kind: "thinking";
      readonly fingerprint: string;
    }
  | {
      readonly kind: "image";
      readonly role: string;
      readonly fingerprint: string;
      readonly toolCallId?: string;
    };

export interface ShakeApplyDeltaData {
  readonly kind: "apply";
  readonly deltaId: string;
  readonly at: number;
  readonly mode: ShakeMode;
  readonly reason: ShakeTriggerReason;
  readonly ops: readonly ShakeDeltaOp[];
  readonly tokensBefore: number;
  readonly tokensAfter: number;
  readonly tokensFreed: number;
  readonly archivePath?: string;
}

export interface ShakeUndoDeltaData {
  readonly kind: "undo";
  readonly at: number;
  readonly targetDeltaId: string;
}

export type ShakeDeltaEntryData = ShakeApplyDeltaData | ShakeUndoDeltaData;

export const COLLAPSED_CALL_STUB_TOKENS = 12;
export const COLLAPSED_NOTE_STUB_TOKENS = 20;
export const COLLAPSED_EXCHANGE_STUB_TOKENS = COLLAPSED_CALL_STUB_TOKENS + COLLAPSED_NOTE_STUB_TOKENS;
export const DEFAULT_WARM_CACHE_TTL_MS = 5 * 60 * 1_000;
export const DEFAULT_SHAKE_TARGET_RATIO = 0.72;
export const IDLE_COLD_SHAKE_MIN_SAVINGS_RATIO = 0.2;
export const IDLE_COLD_SHAKE_MIN_CONTEXT_TOKENS = 48_000;
