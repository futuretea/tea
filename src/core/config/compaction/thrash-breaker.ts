import { type CompactionSettings, DEFAULT_COMPACTION_SETTINGS, shouldCompact } from "@earendil-works/pi-coding-agent";

export type CompactionThrashPhase = "idle" | "verify" | "suspended";

export interface CompactionThrashState {
  readonly phase: CompactionThrashPhase;
  readonly lastCompactionId?: string;
  readonly suspendedAtTokens?: number;
  readonly modelFamily?: string;
  readonly contextWindow?: number;
}

export interface ThresholdCompactionGateInput {
  readonly reason: "manual" | "threshold" | "overflow";
  readonly tokensBefore: number;
  readonly contextWindow: number | undefined;
  readonly modelId: string | undefined;
}

export interface ThresholdCompactionGateDecision {
  readonly allow: boolean;
  readonly trippedNow: boolean;
  readonly reArmTokens?: number;
  readonly nextState: CompactionThrashState;
}

const REARM_GROWTH_RATIO = 0.1;
const REARM_GROWTH_MAX_TOKENS = 50_000;
const REARM_MIN_GROWTH_RATIO = 0.25;
const REARM_CEILING_RATIO = 0.95;

function toPositiveFinite(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function toNonNegativeFinite(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function createIdleCompactionThrashState(
  modelFamily?: string,
  contextWindow?: number,
): CompactionThrashState {
  const validWindow = toPositiveFinite(contextWindow);
  return {
    phase: "idle",
    ...(modelFamily ? { modelFamily } : {}),
    ...(validWindow !== undefined ? { contextWindow: validWindow } : {}),
  };
}

/**
 * Coarse tokenizer family bucket so switching across distinct model families
 * (e.g. Gemini <-> Claude on CJK or code logs) resets prior thrash baselines.
 */
export function detectModelTokenizerFamily(modelId: string | undefined): string {
  const raw = (modelId ?? "").trim().toLowerCase();
  if (!raw) return "";
  const slashIdx = raw.lastIndexOf("/");
  const id = slashIdx >= 0 ? raw.slice(slashIdx + 1) : raw;
  if (id.includes("claude")) return "claude";
  if (id.includes("gemini")) return "gemini";
  if (id.includes("deepseek")) return "deepseek";
  if (id.includes("qwen")) return "qwen";
  if (id.includes("glm")) return "glm";
  if (id.includes("kimi") || id.includes("moonshot")) return "kimi";
  if (id.includes("gpt-") || id.includes("codex") || /^o[1345](?:\b|-)/.test(id)) return "openai";
  return "";
}

export function isCrossTokenizerFamily(
  prevFamily: string | undefined,
  nextFamily: string | undefined,
): boolean {
  return Boolean(prevFamily && nextFamily && prevFamily !== nextFamily);
}

/**
 * Computes the token level at which a suspended anti-thrash breaker re-arms:
 * `suspendedAtTokens + min(50k, 10% * contextWindow)`, capped at 95% window while
 * preserving at least 25% of the growth margin so high baselines never thrash immediately.
 */
export function computeThrashReArmThreshold(contextWindow: number, suspendedAtTokens: number): number {
  if (!toPositiveFinite(contextWindow) || !toPositiveFinite(suspendedAtTokens)) return 0;
  const growth = Math.min(REARM_GROWTH_MAX_TOKENS, Math.max(1, Math.floor(contextWindow * REARM_GROWTH_RATIO)));
  const minGrowth = Math.max(1, Math.floor(growth * REARM_MIN_GROWTH_RATIO));
  const ceiling = Math.floor(contextWindow * REARM_CEILING_RATIO);
  return Math.min(suspendedAtTokens + growth, Math.max(suspendedAtTokens + minGrowth, ceiling));
}

function shouldResetForModelChange(
  state: CompactionThrashState,
  nextFamily: string,
  contextWindow: number,
): boolean {
  if (isCrossTokenizerFamily(state.modelFamily, nextFamily)) return true;
  return state.contextWindow !== undefined && contextWindow < state.contextWindow;
}

function evaluateVerifyPhase(
  state: CompactionThrashState,
  tokensBefore: number,
  validWindow: number,
  nextFamily: string,
): ThresholdCompactionGateDecision {
  const baseline = tokensBefore > 0 ? tokensBefore : Math.floor(validWindow * 0.8);
  const reArmTokens = computeThrashReArmThreshold(validWindow, baseline);
  return {
    allow: false,
    trippedNow: true,
    reArmTokens,
    nextState: {
      phase: "suspended",
      ...(state.lastCompactionId ? { lastCompactionId: state.lastCompactionId } : {}),
      suspendedAtTokens: baseline,
      ...(nextFamily ? { modelFamily: nextFamily } : {}),
      contextWindow: validWindow,
    },
  };
}

function evaluateSuspendedPhase(
  state: CompactionThrashState,
  tokensBefore: number,
  validWindow: number,
  nextFamily: string,
): ThresholdCompactionGateDecision {
  const baseline = state.suspendedAtTokens ?? tokensBefore;
  const reArmTokens = computeThrashReArmThreshold(validWindow, baseline);
  if (reArmTokens > 0 && tokensBefore < reArmTokens) {
    return { allow: false, trippedNow: false, reArmTokens, nextState: state };
  }
  return {
    allow: true,
    trippedNow: false,
    reArmTokens,
    nextState: createIdleCompactionThrashState(nextFamily, validWindow),
  };
}

/**
 * Evaluates whether a `session_before_compact` trigger should proceed or be cancelled
 * to prevent repeated non-convergent threshold compactions from thrashing the prompt cache.
 * Manual and overflow compactions are NEVER blocked.
 */
export function evaluateThresholdCompactionGate(
  state: CompactionThrashState,
  input: ThresholdCompactionGateInput,
): ThresholdCompactionGateDecision {
  if (input.reason !== "threshold") {
    return { allow: true, trippedNow: false, nextState: state };
  }
  const nextFamily = detectModelTokenizerFamily(input.modelId);
  const validWindow = toPositiveFinite(input.contextWindow);
  if (!validWindow) {
    return { allow: true, trippedNow: false, nextState: createIdleCompactionThrashState(nextFamily, undefined) };
  }
  if (state.phase !== "idle" && shouldResetForModelChange(state, nextFamily, validWindow)) {
    return { allow: true, trippedNow: false, nextState: createIdleCompactionThrashState(nextFamily, validWindow) };
  }

  const tokensBefore = toPositiveFinite(input.tokensBefore) ?? 0;
  if (state.phase === "verify") return evaluateVerifyPhase(state, tokensBefore, validWindow, nextFamily);
  if (state.phase === "suspended") return evaluateSuspendedPhase(state, tokensBefore, validWindow, nextFamily);
  return { allow: true, trippedNow: false, nextState: createIdleCompactionThrashState(nextFamily, validWindow) };
}

/**
 * Transitions the anti-thrash state after a compaction completes.
 * Automatic (`threshold`/`overflow`) compactions enter `verify` so an immediate
 * non-convergent threshold re-trigger trips the breaker; manual `/compact` resets to `idle`.
 */
export function recordCompactionCompleted(
  _state: CompactionThrashState,
  input: {
    readonly reason: "manual" | "threshold" | "overflow";
    readonly compactionEntryId?: string;
    readonly modelId: string | undefined;
    readonly contextWindow: number | undefined;
  },
): CompactionThrashState {
  const modelFamily = detectModelTokenizerFamily(input.modelId);
  const validWindow = toPositiveFinite(input.contextWindow);
  if (input.reason === "manual") {
    return createIdleCompactionThrashState(modelFamily, validWindow);
  }
  return {
    phase: "verify",
    ...(input.compactionEntryId ? { lastCompactionId: input.compactionEntryId } : {}),
    ...(modelFamily ? { modelFamily } : {}),
    ...(validWindow !== undefined ? { contextWindow: validWindow } : {}),
  };
}

function normalizeCompactionSettings(raw: CompactionSettings): {
  enabled: true;
  reserveTokens: number;
  keepRecentTokens: number;
} {
  return {
    enabled: true,
    reserveTokens: toNonNegativeFinite(raw.reserveTokens) ?? DEFAULT_COMPACTION_SETTINGS.reserveTokens,
    keepRecentTokens: toNonNegativeFinite(raw.keepRecentTokens) ?? DEFAULT_COMPACTION_SETTINGS.keepRecentTokens,
  };
}

/**
 * Resets `verify`/`suspended` back to `idle` once an answered assistant turn reports
 * real provider usage genuinely below Pi's compaction threshold.
 */
export function recordAnsweredTurnConvergence(
  state: CompactionThrashState,
  input: {
    readonly usageTokens: number;
    readonly contextWindow: number | undefined;
    readonly modelId: string | undefined;
    readonly compactionSettings: CompactionSettings;
  },
): CompactionThrashState {
  if (state.phase === "idle") return state;
  const validWindow = toPositiveFinite(input.contextWindow);
  if (!validWindow || !toPositiveFinite(input.usageTokens)) return state;

  const modelFamily = detectModelTokenizerFamily(input.modelId);
  if (shouldResetForModelChange(state, modelFamily, validWindow)) {
    return createIdleCompactionThrashState(modelFamily, validWindow);
  }
  if (!shouldCompact(input.usageTokens, validWindow, normalizeCompactionSettings(input.compactionSettings))) {
    return createIdleCompactionThrashState(modelFamily, validWindow);
  }
  return state;
}
