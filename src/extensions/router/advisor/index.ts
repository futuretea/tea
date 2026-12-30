import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { AdvisorModelDescriptor } from "../../../core/config/advisor/config.js";
import type { AdvisorSituation } from "../../../core/config/advisor/context.js";
import {
  type AdvisorModelRegistryLike,
  runAdvisorConsultation,
} from "../../../core/config/advisor/engine.js";
import {
  type AdvisorCardDetails,
  renderAdvisorCallLines,
  renderAdvisorResultLines,
} from "../../../core/config/advisor/render.js";
import { makeCachedLinesComponent } from "../../../core/tui/action-hint.js";
import type { FooterThemeAdapter } from "../../../core/tui/tui-primitives.js";
import { registerAdvisorCommands } from "./commands.js";
import {
  type AdvisorSessionRuntime,
  buildAdvisorTransitionNotice,
  collectAdvisorSessionState,
  createAdvisorSessionRuntime,
  readAdvisorContextEntries,
  recordAdvisorUsageAndStats,
  resolveCurrentExecutionPhysicalSignature,
  resolveEffectiveAdvisorState,
  restoreLastAnnouncedAdvisorKey,
  syncAdvisorUiStatus,
} from "./state.js";

const AdvisorParams = Type.Object({
  question: Type.String({
    description:
      "Specific strategic question, architectural tradeoff, failure diagnosis, or blind-spot review to ask the advisor.",
  }),
  situation: Type.Optional(
    Type.Union(
      [
        Type.Literal("architecture"),
        Type.Literal("stuck"),
        Type.Literal("review"),
        Type.Literal("tradeoff"),
      ],
      {
        description: "Optional consultation focus category.",
      },
    ),
  ),
  relevant_context: Type.Optional(
    Type.String({
      description:
        "Optional key snippets, hypotheses, or options to highlight alongside the budgeted session transcript.",
    }),
  ),
});

function firstResultText(result: { content: ReadonlyArray<{ type: string; text?: string }> }): string {
  const hit = result.content.find((p) => p.type === "text" && typeof p.text === "string");
  return hit?.text ?? "";
}

function makeToolError(text: string, details?: Partial<AdvisorCardDetails>) {
  return {
    content: [{ type: "text" as const, text }],
    details: { ...details, isError: true } satisfies AdvisorCardDetails,
    isError: true,
  };
}

function validateAdvisorToolCall(
  params: { question: string; situation?: string; relevant_context?: string },
  signal: AbortSignal | undefined,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  runtime: AdvisorSessionRuntime,
): { ok: true; state: ReturnType<typeof resolveEffectiveAdvisorState>; question: string } | { ok: false; response: ReturnType<typeof makeToolError> } {
  if (signal?.aborted) return { ok: false, response: makeToolError("Advisor consultation aborted.") };
  const state = resolveEffectiveAdvisorState(ctx, env);
  if (!state.enabled) {
    return {
      ok: false,
      response: makeToolError("Model Advisor is currently disabled. Continue without calling advisor (or ask the user to enable it with /advisor on or /team)."),
    };
  }
  if (!state.model) {
    return {
      ok: false,
      response: makeToolError("Model Advisor has no target model resolved. Configure one via /team or /advisor."),
    };
  }
  if (state.standbyReason === "same-as-current") {
    return {
      ok: false,
      response: makeToolError("Model Advisor is in standby because the active model matches the advisor model. Continue directly without calling advisor."),
    };
  }
  if (runtime.callsThisTurn >= state.maxCallsPerTurn) {
    return {
      ok: false,
      response: makeToolError(
        `Advisor per-turn limit reached (${runtime.callsThisTurn}/${state.maxCallsPerTurn}). Proceed using local verification and existing findings.`,
        { modelRef: state.model, effort: state.effort },
      ),
    };
  }
  const question = params.question.trim();
  if (!question) {
    return {
      ok: false,
      response: makeToolError("Advisor question must not be empty.", { modelRef: state.model, effort: state.effort }),
    };
  }
  return { ok: true, state, question };
}

async function executeAdvisorTool(args: {
  pi: ExtensionAPI;
  env: NodeJS.ProcessEnv;
  runtime: AdvisorSessionRuntime;
  params: { question: string; situation?: string; relevant_context?: string };
  signal?: AbortSignal;
  onUpdate?: (partial: { content: Array<{ type: "text"; text: string }>; details: AdvisorCardDetails }) => void;
  ctx: ExtensionContext;
}) {
  const checked = validateAdvisorToolCall(args.params, args.signal, args.ctx, args.env, args.runtime);
  if (!checked.ok) return checked.response;
  const { state, question } = checked;
  const modelRef = state.model!;
  const startedAt = Date.now();
  args.runtime.callsThisTurn += 1;

  const emitProgress = (phase: "summarizing" | "consulting", phaseModelRef: string) => {
    args.onUpdate?.({
      content: [{ type: "text", text: `[advisor] ${phase} (${phaseModelRef})...` }],
      details: {
        modelRef,
        effort: state.effort,
        question,
        situation: args.params.situation,
        phase,
        phaseModelRef,
        durationMs: Date.now() - startedAt,
      },
    });
  };
  emitProgress("consulting", modelRef);

  const avoidModelSignature = resolveCurrentExecutionPhysicalSignature(args.ctx, state.routingRoutes);
  const result = await runAdvisorConsultation({
    modelRef,
    effort: state.effort,
    teamFastModelRef: state.teamFastModelRef,
    maxContextChars: state.maxContextChars,
    entries: readAdvisorContextEntries(args.ctx),
    request: {
      question,
      situation: args.params.situation as AdvisorSituation | undefined,
      relevantContext: args.params.relevant_context,
    },
    sessionState: collectAdvisorSessionState(args.ctx, args.env),
    sessionModel: args.ctx.model as AdvisorModelDescriptor | undefined,
    routingRoutes: state.routingRoutes,
    avoidModelSignature,
    registry: args.ctx.modelRegistry,
    summaryCache: args.runtime.summaryCache,
    signal: args.signal,
    onPhase: emitProgress,
  });

  if (!result.ok) {
    return makeToolError(`[advisor] ${result.error}`, {
      modelRef: result.modelRef ?? modelRef,
      effort: state.effort,
      question,
      situation: args.params.situation,
      durationMs: result.durationMs,
    });
  }

  const usageTotals = recordAdvisorUsageAndStats(args.pi, args.runtime, result, false);
  return {
    content: [{ type: "text" as const, text: result.advice }],
    details: {
      modelRef: result.modelRef,
      effort: result.effort,
      question,
      situation: args.params.situation,
      durationMs: result.durationMs,
      inputTokens: usageTotals.inputTokens,
      outputTokens: usageTotals.outputTokens,
      costUsd: usageTotals.costUsd,
      contextStats: result.contextStats,
    } satisfies AdvisorCardDetails,
  };
}

function registerAdvisorTool(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv,
  runtime: AdvisorSessionRuntime,
): void {
  pi.registerTool({
    name: "advisor",
    label: "Advisor",
    description:
      "Consult a stronger or cross-provider advisor model (single-shot, tool-free) with budgeted session context for strategic guidance, debugging deadlocks, or final blind-spot review. Only call when an advisor notice indicates Model Advisor is active.",
    promptSnippet:
      "Consult the configured Model Advisor (single-shot, no tools) on complex decisions, recurring failures, or final review when active.",
    parameters: AdvisorParams,
    exposure: "model-only",
    executionMode: "sequential",
    annotations: { readOnlyHint: true },
    renderShell: "self",
    renderCall: (args, theme, context) => {
      const state = (context as { state?: Record<string, unknown> }).state;
      if (state) state.__teaHasAdvisorResult = false;
      return makeCachedLinesComponent(
        (w) =>
          state?.__teaHasAdvisorResult
            ? []
            : renderAdvisorCallLines(args as Record<string, unknown> | undefined, undefined, w, theme, context.outputPad),
        () => (state?.__teaHasAdvisorResult ? 1 : 0),
      );
    },
    renderResult: (result, options, theme, context) => {
      const state = (context as { state?: Record<string, unknown> }).state;
      const details = (result.details ?? undefined) as AdvisorCardDetails | undefined;
      if (state) state.__teaHasAdvisorResult = true;
      if (options.isPartial) {
        return makeCachedLinesComponent((w) =>
          renderAdvisorCallLines(undefined, details, w, theme, context.outputPad),
        );
      }
      return makeCachedLinesComponent((w) =>
        renderAdvisorResultLines(details, firstResultText(result), options.expanded, w, theme, context.outputPad),
      );
    },
    execute: (_toolCallId, params, signal, onUpdate, ctx) =>
      executeAdvisorTool({ pi, env, runtime, params, signal, onUpdate, ctx }),
  });
}

function registerAdvisorLifecycleHooks(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv,
  runtime: AdvisorSessionRuntime,
): void {
  const abortInFlightUi = () => {
    if (runtime.manualAbort) {
      runtime.manualAbort.abort();
      runtime.manualAbort = null;
    }
    if (runtime.pickerAbort) {
      runtime.pickerAbort.abort();
      runtime.pickerAbort = null;
    }
  };

  const resetSession = (ctx: ExtensionContext, clearTotals: boolean) => {
    runtime.sessionEpoch += 1;
    runtime.callsThisTurn = 0;
    runtime.summaryCache.clear();
    abortInFlightUi();
    if (clearTotals) {
      runtime.sessionCalls = 0;
      runtime.manualCalls = 0;
      runtime.totalInputTokens = 0;
      runtime.totalOutputTokens = 0;
      runtime.totalCostUsd = 0;
    }
    runtime.lastAnnouncedKey = restoreLastAnnouncedAdvisorKey(ctx);
    syncAdvisorUiStatus(ctx, resolveEffectiveAdvisorState(ctx, env));
  };

  pi.on("session_start", (_event, ctx) => resetSession(ctx, true));
  pi.on("session_tree", (_event, ctx) => resetSession(ctx, false));
  pi.on("model_select", (_event, ctx) => {
    syncAdvisorUiStatus(ctx, resolveEffectiveAdvisorState(ctx, env));
  });
  pi.on("thinking_level_select", (_event, ctx) => {
    syncAdvisorUiStatus(ctx, resolveEffectiveAdvisorState(ctx, env));
  });
  pi.on("session_compact", (_event, ctx) => {
    runtime.summaryCache.clear();
    runtime.lastAnnouncedKey = restoreLastAnnouncedAdvisorKey(ctx);
  });
  pi.on("session_shutdown", (_event, ctx) => {
    runtime.sessionEpoch += 1;
    runtime.callsThisTurn = 0;
    runtime.summaryCache.clear();
    abortInFlightUi();
    runtime.lastAnnouncedKey = null;
    const ui = ctx.ui as { setStatus?: (key: string, text: string | undefined) => void } | undefined;
    ui?.setStatus?.("tea-advisor", undefined);
  });

  pi.on("before_agent_start", (_event, ctx) => {
    runtime.callsThisTurn = 0;
    const state = resolveEffectiveAdvisorState(ctx, env);
    syncAdvisorUiStatus(ctx, state);
    const transition = buildAdvisorTransitionNotice(state, runtime.lastAnnouncedKey);
    runtime.lastAnnouncedKey = transition.nextKey;
    return transition.message ? { message: transition.message } : undefined;
  });
}

export function registerAdvisorExtension(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv = process.env,
): { canSuggestAdvisor: (ctx: ExtensionContext) => boolean } {
  const runtime = createAdvisorSessionRuntime();
  registerAdvisorTool(pi, env, runtime);
  registerAdvisorLifecycleHooks(pi, env, runtime);
  registerAdvisorCommands(pi, env, runtime);
  return {
    canSuggestAdvisor: (ctx: ExtensionContext) => {
      try {
        const state = resolveEffectiveAdvisorState(ctx, env);
        return Boolean(state.active && state.model && runtime.callsThisTurn < state.maxCallsPerTurn);
      } catch {
        return false;
      }
    },
  };
}
