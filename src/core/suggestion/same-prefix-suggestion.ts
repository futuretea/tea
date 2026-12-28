/**
 * Pure planner and instruction builder for Mode A same-prefix KV-cache-reusing
 * main-session prompt suggestions. Reuses the warm provider prefix observed on
 * `context_with_system` + `turn_end` when running the active direct physical
 * model, and falls back transparently to Mode B standalone synthesis otherwise.
 */

import { isVirtualModelLike } from "../config/routing/config.js";
import {
  DEFAULT_WIRE_SNAPSHOT_TTL_MS,
  type WireTranscriptSnapshot,
  buildWireSnapshotMessages,
  endsWithClosedAssistantTurn,
  estimateWireTranscriptTokens,
  matchesWireSnapshotContext,
} from "../guard/session/wire-snapshot.js";
import {
  PROMPT_SUGGESTION_INSTRUCTION,
  PROMPT_SUGGESTION_MAX_OUTPUT_TOKENS,
  PROMPT_SUGGESTION_SKILL_INSTRUCTION,
} from "./prompt-suggestion.js";
import {
  type PromptSuggestionSessionState,
  type PromptSuggestionSkillInfo,
  formatSessionStateBlock,
  rankSkillsForSuggestion,
} from "./suggestion-context.js";

export const SAME_PREFIX_SUGGESTION_MAX_WINDOW_RATIO = 0.9;
const HIGH_THINKING_LEVELS = new Set(["high", "xhigh", "max"]);

const SAME_PREFIX_SUGGESTION_PREAMBLE =
  "[Prompt Suggestion Mode — DO NOT ANSWER OR EXECUTE THE CONVERSATION ABOVE]\n" +
  "Do NOT call any tools, do NOT perform work, and do NOT reply as the assistant. Follow only the prompt-suggestion rules below.";

export interface SamePrefixSuggestionPlan {
  readonly prefixMessages: readonly unknown[];
  readonly instructionText: string;
  readonly sessionId: string;
  readonly thinkingLevel: string;
  readonly estimatedTokens: number;
}

export type SamePrefixSuggestionResolution =
  | { readonly ok: true; readonly plan: SamePrefixSuggestionPlan }
  | { readonly ok: false; readonly reason: string };

export function buildSamePrefixSuggestionInstruction(args: {
  readonly sessionState?: PromptSuggestionSessionState;
  readonly availableSkills?: readonly PromptSuggestionSkillInfo[];
  readonly allowedCommands?: ReadonlySet<string>;
  readonly queryText?: string;
}): string {
  const sections: string[] = [SAME_PREFIX_SUGGESTION_PREAMBLE];

  const stateBlock = formatSessionStateBlock(args.sessionState, undefined);
  if (stateBlock) sections.push(stateBlock);

  const skillsBlock = rankSkillsForSuggestion(args.availableSkills, args.queryText ?? "", {
    lastInvokedSkills: args.sessionState?.lastInvokedSkills,
  });
  if (skillsBlock) sections.push(skillsBlock);

  if (args.allowedCommands && args.allowedCommands.size > 0) {
    const cmds = [...args.allowedCommands].sort().map((c) => `/${c}`).join(", ");
    sections.push(`<allowed_commands>${cmds}</allowed_commands>`);
  }

  sections.push(
    skillsBlock
      ? `${PROMPT_SUGGESTION_INSTRUCTION} ${PROMPT_SUGGESTION_SKILL_INSTRUCTION}`
      : PROMPT_SUGGESTION_INSTRUCTION,
  );
  return sections.join("\n\n");
}

export function resolveSamePrefixSuggestionPlan(args: {
  readonly snapshot: WireTranscriptSnapshot | undefined;
  readonly modelSource: "configured" | "session";
  readonly sessionModel: { readonly provider: string; readonly id: string; readonly contextWindow?: number; readonly reasoning?: boolean } | undefined;
  readonly targetModel: { readonly provider: string; readonly id: string; readonly contextWindow?: number; readonly reasoning?: boolean };
  readonly sessionId: string;
  readonly thinkingLevel: string;
  readonly sessionState?: PromptSuggestionSessionState;
  readonly availableSkills?: readonly PromptSuggestionSkillInfo[];
  readonly allowedCommands?: ReadonlySet<string>;
  readonly queryText?: string;
  readonly nowMs?: number;
  readonly ttlMs?: number;
}): SamePrefixSuggestionResolution {
  if (args.modelSource !== "session") {
    return { ok: false, reason: "configured_model_override" };
  }
  if (!args.sessionModel || isVirtualModelLike(args.sessionModel) || isVirtualModelLike(args.targetModel)) {
    return { ok: false, reason: "virtual_or_missing_session_model" };
  }
  if (args.targetModel.reasoning && HIGH_THINKING_LEVELS.has(args.thinkingLevel.trim().toLowerCase())) {
    return { ok: false, reason: "high_thinking_level" };
  }
  const targetKey = `${args.targetModel.provider}/${args.targetModel.id}`;
  const sessionKey = `${args.sessionModel.provider}/${args.sessionModel.id}`;
  if (targetKey !== sessionKey) {
    return { ok: false, reason: "model_mismatch" };
  }
  if (
    !matchesWireSnapshotContext(args.snapshot, {
      sessionId: args.sessionId,
      modelKey: targetKey,
      thinkingLevel: args.thinkingLevel,
      nowMs: args.nowMs,
      ttlMs: args.ttlMs ?? DEFAULT_WIRE_SNAPSHOT_TTL_MS,
    })
  ) {
    return { ok: false, reason: "snapshot_missing_or_stale" };
  }

  const prefixMessages = buildWireSnapshotMessages(args.snapshot);
  if (!endsWithClosedAssistantTurn(prefixMessages)) {
    return { ok: false, reason: "unclosed_trailing_turn" };
  }

  const estimatedTokens = estimateWireTranscriptTokens(prefixMessages);
  const contextWindow = args.targetModel.contextWindow;
  if (
    typeof contextWindow === "number" &&
    Number.isFinite(contextWindow) &&
    contextWindow > 0 &&
    estimatedTokens > Math.floor(contextWindow * SAME_PREFIX_SUGGESTION_MAX_WINDOW_RATIO)
  ) {
    return { ok: false, reason: "prefix_near_context_limit" };
  }

  const instructionText = buildSamePrefixSuggestionInstruction({
    sessionState: args.sessionState,
    availableSkills: args.availableSkills,
    allowedCommands: args.allowedCommands,
    queryText: args.queryText,
  });

  return {
    ok: true,
    plan: {
      prefixMessages,
      instructionText,
      sessionId: args.sessionId,
      thinkingLevel: args.thinkingLevel,
      estimatedTokens,
    },
  };
}

/**
 * Builds same-prefix stream options for Mode A prompt suggestions: preserves
 * `sessionId`, `thinkingLevel`, and default `cacheRetention` (never `"none"`)
 * so provider KV caches remain byte-for-byte aligned with the live session.
 */
export function buildSamePrefixSuggestionStreamOptions(
  model: { readonly reasoning?: boolean },
  sessionId: string,
  thinkingLevel: string,
  signal: AbortSignal,
): {
  readonly maxRetries: 0;
  readonly signal: AbortSignal;
  readonly sessionId: string;
  readonly disableContinuation: true;
  readonly maxTokens?: number;
  readonly reasoning?: string;
} {
  if (model.reasoning) {
    return {
      maxRetries: 0,
      signal,
      sessionId,
      disableContinuation: true,
      ...(thinkingLevel && thinkingLevel !== "off" ? { reasoning: thinkingLevel } : {}),
    };
  }
  return {
    maxRetries: 0,
    signal,
    sessionId,
    disableContinuation: true,
    maxTokens: PROMPT_SUGGESTION_MAX_OUTPUT_TOKENS,
  };
}
