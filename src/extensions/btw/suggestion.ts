import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { BtwExchange, BtwThreadMode } from "../../core/btw/side-session.js";
import { resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import { resolveEffectivePromptSuggestionMode } from "../../core/config/prompt-suggestion-config.js";
import type { PromptSuggestionSwitchMode } from "../../core/config-schema.js";
import {
  type RouteDefinitionConfig,
  type RoutingModelRegistryLike,
  isVirtualModelLike,
  unwrapVirtualRouteTarget,
} from "../../core/config/routing/config.js";
import type { WebModelLike, WebModelRegistryLike } from "../../core/config/web/auth.js";
import { createActiveWebToolsForChildSession } from "../../core/config/web/tools.js";
import { recordSubagentUsage } from "../../core/guard/session/usage-bridge.js";
import {
  PROMPT_SUGGESTION_TIMEOUT_MS,
  type PromptSuggestionEntryLike,
  type PromptSuggestionMessageLike,
  buildPromptSuggestionStreamOptions,
  buildRecentConversationPromptFromEntries,
  resolvePromptSuggestionModel,
  validatePromptSuggestion,
} from "../../core/suggestion/prompt-suggestion.js";
import { isInteractiveTuiMode } from "../session/branch-state.js";
import { resolveSessionTeam } from "../router/team/session-state.js";
import { resolveDefaultTeamProfile } from "../../core/config/routing/team-config.js";

export function resolveBtwSessionModelAndEffort(args: {
  ctx: ExtensionContext;
  mode: BtwThreadMode;
  routes?: readonly RouteDefinitionConfig[];
  pi: ExtensionAPI;
  teaHome?: string;
  env?: NodeJS.ProcessEnv;
}):
  | {
      ok: true;
      model: unknown;
      thinkingLevel?: string;
      extraReadonlyTools?: ReadonlyArray<ToolDefinition<any, any, any>>;
    }
  | { ok: false; error: string } {
  const resolved = args.teaHome
    ? resolveEffectiveConfigCached(args.teaHome, args.ctx.cwd, args.env ?? process.env)
    : undefined;
  const routes = args.routes ?? resolved?.effective.routing?.routes ?? [];
  const extraReadonlyTools = resolved
    ? createActiveWebToolsForChildSession({
        config: resolved.effective.web,
        configErrors: resolved.errors,
        registry: args.ctx.modelRegistry as WebModelRegistryLike | undefined,
        activeModel: args.ctx.model as WebModelLike | undefined,
        env: args.env,
      })
    : undefined;
  const defaultThinking = typeof args.pi.getThinkingLevel === "function" ? args.pi.getThinkingLevel() : undefined;
  if (!isVirtualModelLike(args.ctx.model)) {
    return {
      ok: true,
      model: args.ctx.model,
      thinkingLevel: defaultThinking,
      ...(extraReadonlyTools?.length ? { extraReadonlyTools } : {}),
    };
  }
  const unwrapped = unwrapVirtualRouteTarget({
    sessionModel: args.ctx.model,
    routes,
    consumerTier: args.mode === "readonly" ? "economy" : "primary",
    registry: args.ctx.modelRegistry as RoutingModelRegistryLike | undefined,
  });
  if (!unwrapped.ok) return unwrapped;
  return {
    ok: true,
    model: unwrapped.model,
    thinkingLevel: unwrapped.thinkingLevel ?? defaultThinking,
    ...(extraReadonlyTools?.length ? { extraReadonlyTools } : {}),
  };
}

function exchangesToEntries(exchanges: readonly BtwExchange[]): PromptSuggestionEntryLike[] {
  const entries: PromptSuggestionEntryLike[] = [];
  for (const exchange of exchanges) {
    entries.push(
      { type: "message", message: { role: "user", content: exchange.user } },
      { type: "message", message: { role: "assistant", content: exchange.assistant, stopReason: "stop" } },
    );
  }
  return entries;
}

export interface ScheduleBtwSuggestionArgs {
  readonly ctx: ExtensionContext;
  readonly exchanges: readonly BtwExchange[];
  readonly sessionModel?: ExtensionContext["model"];
  readonly isStillValid: () => boolean;
}

export class BtwSuggestionController {
  private readonly pi: ExtensionAPI;
  private readonly env: NodeJS.ProcessEnv;
  private readonly onChange: (suggestion: string | null) => void;
  private activeSuggestion: string | null = null;
  private inFlight: AbortController | null = null;
  private timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private gen = 0;

  constructor(
    pi: ExtensionAPI,
    env: NodeJS.ProcessEnv,
    onChange: (suggestion: string | null) => void,
  ) {
    this.pi = pi;
    this.env = env;
    this.onChange = onChange;
  }

  getSuggestion(cwd?: string): string | null {
    if (!this.activeSuggestion) return null;
    if (cwd && this.readConfig(cwd).mode !== "on") {
      this.activeSuggestion = null;
      return null;
    }
    return this.activeSuggestion;
  }

  cancelAndClear(): void {
    this.gen += 1;
    if (this.timeoutTimer !== null) {
      clearTimeout(this.timeoutTimer);
      this.timeoutTimer = null;
    }
    if (this.inFlight) {
      const controller = this.inFlight;
      this.inFlight = null;
      controller.abort();
    }
    if (this.activeSuggestion !== null) {
      this.activeSuggestion = null;
      this.onChange(null);
    }
  }

  private readConfig(cwd: string, ctx?: ExtensionContext): {
    mode: PromptSuggestionSwitchMode;
    model?: string;
    teamFastModel?: string;
    routingRoutes: readonly RouteDefinitionConfig[];
  } {
    const effective = resolveEffectiveConfigCached(resolveTeaHome(this.env), cwd, this.env).effective;
    const activeSlots = ctx
      ? resolveSessionTeam(ctx, effective.team, this.env).slots
      : resolveDefaultTeamProfile(effective.team).slots;
    return {
      mode: resolveEffectivePromptSuggestionMode(effective.promptSuggestion, this.env).mode,
      model: effective.promptSuggestion.model,
      teamFastModel: activeSlots.fast?.model,
      routingRoutes: effective.routing?.routes ?? [],
    };
  }

  scheduleAfterTurn(args: ScheduleBtwSuggestionArgs): void {
    this.cancelAndClear();
    const { ctx, exchanges, isStillValid } = args;
    if (!isInteractiveTuiMode(ctx) || exchanges.length === 0 || !isStillValid()) return;
    if (!ctx.modelRegistry || typeof ctx.modelRegistry.streamSimple !== "function") return;

    const cfg = this.readConfig(ctx.cwd, ctx);
    if (cfg.mode !== "on") return;

    const recent = buildRecentConversationPromptFromEntries(exchangesToEntries(exchanges), { mode: "btw" });
    if (!recent.hasContext) return;

    const resolved = resolvePromptSuggestionModel({
      configuredModelRef: cfg.model,
      teamFastModelRef: cfg.teamFastModel,
      sessionModel: args.sessionModel ?? ctx.model,
      registry: ctx.modelRegistry,
      routingRoutes: cfg.routingRoutes,
    });
    if (!resolved.ok) return;

    const gen = this.gen;
    const controller = new AbortController();
    this.inFlight = controller;
    const timeoutTimer = setTimeout(() => controller.abort(), PROMPT_SUGGESTION_TIMEOUT_MS);
    timeoutTimer.unref?.();
    this.timeoutTimer = timeoutTimer;

    const sm = ctx.sessionManager as { getSessionId?: () => string; getLeafId?: () => string | null } | undefined;
    const sessionId = typeof sm?.getSessionId === "function" ? sm.getSessionId() : "";
    const leafId = typeof sm?.getLeafId === "function" ? sm.getLeafId() : undefined;

    void this.runGeneration({
      gen,
      sessionId,
      leafId,
      ctx,
      model: resolved.model,
      prompt: recent.prompt,
      latestUserText: recent.latestUserText,
      isStillValid,
      controller,
      timeoutTimer,
    });
  }

  private isStillCurrent(
    controller: AbortController,
    gen: number,
    isStillValid: () => boolean,
    ctx?: ExtensionContext,
    sessionId?: string,
    leafId?: string | null,
  ): boolean {
    if (controller.signal.aborted || gen !== this.gen || !isStillValid()) return false;
    if (ctx !== undefined && sessionId !== undefined) {
      const sm = ctx.sessionManager as { getSessionId?: () => string; getLeafId?: () => string | null } | undefined;
      const curSessionId = typeof sm?.getSessionId === "function" ? sm.getSessionId() : "";
      const curLeafId = typeof sm?.getLeafId === "function" ? sm.getLeafId() : undefined;
      if (curSessionId !== sessionId || curLeafId !== leafId) return false;
    }
    return true;
  }

  private async runGeneration(input: {
    readonly gen: number;
    readonly sessionId: string;
    readonly leafId: string | null | undefined;
    readonly ctx: ExtensionContext;
    readonly model: NonNullable<ExtensionContext["model"]>;
    readonly prompt: string;
    readonly latestUserText: string;
    readonly isStillValid: () => boolean;
    readonly controller: AbortController;
    readonly timeoutTimer: ReturnType<typeof setTimeout>;
  }): Promise<void> {
    const { gen, sessionId, leafId, ctx, model, prompt, latestUserText, isStillValid, controller, timeoutTimer } = input;
    try {
      const stream = ctx.modelRegistry.streamSimple(
        model,
        { messages: [{ role: "user", content: prompt, timestamp: Date.now() }] },
        buildPromptSuggestionStreamOptions(model, controller.signal),
      );
      const message = await stream.result();
      if (!this.isStillCurrent(controller, gen, isStillValid, ctx, sessionId, leafId)) return;
      if (this.readConfig(ctx.cwd).mode !== "on") return;

      recordSubagentUsage(
        this.pi,
        { model: `${model.provider}/${model.id}`, usage: message.usage },
        "prompt-suggestion",
      );

      const verdict = validatePromptSuggestion(
        message,
        latestUserText,
      );
      if (!verdict.ok || !this.isStillCurrent(controller, gen, isStillValid)) return;

      this.activeSuggestion = verdict.text;
      this.onChange(verdict.text);
    } catch (err) {
      // Optional background suggestion must never disrupt BTW side conversations.
      void err;
    } finally {
      clearTimeout(timeoutTimer);
      if (this.timeoutTimer === timeoutTimer) this.timeoutTimer = null;
      if (this.inFlight === controller) this.inFlight = null;
    }
  }
}
