import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import { isVirtualModelLike } from "../../core/config/routing/config.js";
import { type RouteBranchEntryLike, readLatestRouteBranchState } from "../../core/config/routing/engine.js";
import {
  CacheControlFallbackTracker,
  extractProviderStreamErrorText,
  stripCacheControlFromPayload,
} from "../../core/guard/stream/cache-control-fallback.js";
import {
  StreamInactivityWatchdog,
  isStreamActivityDeltaEvent,
  resolveStreamWatchdogPolicy,
} from "../../core/guard/stream/inactivity-watchdog.js";
import { sanitizeTerminalInlineText } from "../../core/guard/terminal-sanitize.js";
import { getSessionBranchEntries } from "../session/branch-state.js";

interface ResolvedModelEndpoint {
  readonly provider?: string;
  readonly baseUrl?: string;
  readonly modelId?: string;
  readonly reasoning?: boolean;
}

function toResolvedEndpoint(
  raw: unknown,
  fallbackProvider?: string,
  fallbackModelId?: string,
): ResolvedModelEndpoint | undefined {
  if (!raw || typeof raw !== "object" || isVirtualModelLike(raw)) return undefined;
  const m = raw as { provider?: unknown; baseUrl?: unknown; id?: unknown; reasoning?: unknown };
  return {
    provider: typeof m.provider === "string" ? m.provider : fallbackProvider,
    baseUrl: typeof m.baseUrl === "string" ? m.baseUrl : undefined,
    modelId: typeof m.id === "string" ? m.id : fallbackModelId,
    reasoning: m.reasoning === true,
  };
}

function lookupRegistryModel(
  ctx: ExtensionContext,
  provider: string | undefined,
  modelId: string | undefined,
): ResolvedModelEndpoint | undefined {
  const reg = ctx.modelRegistry;
  if (!reg) return undefined;
  if (provider && modelId && typeof reg.find === "function") {
    const direct = toResolvedEndpoint(reg.find(provider, modelId), provider, modelId);
    if (direct) return direct;
  }
  if (modelId && typeof reg.getAll === "function") {
    const matches = reg.getAll().filter((m) => !isVirtualModelLike(m) && m.id === modelId && (!provider || m.provider === provider));
    if (matches.length === 1) return toResolvedEndpoint(matches[0], provider, modelId);
  }
  return provider || modelId ? { provider, modelId } : undefined;
}

function parseProviderModelRef(ref: string | undefined): { provider: string; modelId: string } | undefined {
  if (!ref) return undefined;
  const idx = ref.indexOf("/");
  return idx > 0 && idx < ref.length - 1 ? { provider: ref.slice(0, idx), modelId: ref.slice(idx + 1) } : undefined;
}

function endpointMatchesHint(
  endpoint: ResolvedModelEndpoint,
  hint: { readonly provider?: string; readonly modelId?: string },
): boolean {
  if (hint.provider && endpoint.provider !== hint.provider) return false;
  if (hint.modelId && endpoint.modelId !== hint.modelId) return false;
  return true;
}

function resolveVirtualRouteEndpoint(ctx: ExtensionContext, active: unknown): ResolvedModelEndpoint {
  const rec = active as { provider?: unknown; id?: unknown } | undefined;
  if (!rec || typeof rec.provider !== "string" || typeof rec.id !== "string") return {};
  const routeState = readLatestRouteBranchState(
    getSessionBranchEntries(ctx) as readonly RouteBranchEntryLike[],
    rec.provider,
    rec.id,
  );
  const parsed = parseProviderModelRef(routeState?.modelRef);
  if (!parsed) return {};
  return lookupRegistryModel(ctx, parsed.provider, parsed.modelId) ?? parsed;
}

function resolvePhysicalEndpoint(
  ctx: ExtensionContext,
  hint?: { readonly provider?: string; readonly modelId?: string },
): ResolvedModelEndpoint {
  const activePhysical = toResolvedEndpoint(ctx.model);
  if (hint?.provider || hint?.modelId) {
    if (activePhysical && endpointMatchesHint(activePhysical, hint)) return activePhysical;
    if (!activePhysical && !hint.provider) {
      const virtualEp = resolveVirtualRouteEndpoint(ctx, ctx.model);
      if (virtualEp.provider && endpointMatchesHint(virtualEp, hint)) return virtualEp;
    }
    return lookupRegistryModel(ctx, hint.provider, hint.modelId) ?? { provider: hint.provider, modelId: hint.modelId };
  }
  return activePhysical ?? resolveVirtualRouteEndpoint(ctx, ctx.model);
}

function formatTimeoutNotice(tier: "delta_idle" | "keepalive_dead_socket", elapsedMs: number, localStall: boolean): string {
  const secs = Math.max(1, Math.round(elapsedMs / 1000));
  const detail = localStall
    ? "local event-loop stall or system sleep detected"
    : tier === "keepalive_dead_socket"
      ? "stream keepalives stopped arriving"
      : "no model output deltas received";
  return sanitizeTerminalInlineText(`Stream watchdog aborted stalled request after ${secs}s (${detail}).`);
}

function armWatchdogForContext(
  watchdog: StreamInactivityWatchdog,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  hint?: { readonly provider?: string; readonly modelId?: string },
): void {
  const { effective } = resolveEffectiveConfigCached(resolveTeaHome(env), ctx.cwd, env);
  const policy = resolveStreamWatchdogPolicy(effective.guardrails.streamInactivityWatchdog);
  if (!policy.enabled) {
    watchdog.disarm();
    return;
  }
  const endpoint = resolvePhysicalEndpoint(ctx, hint);
  watchdog.arm({
    idleMs: endpoint.reasoning ? policy.reasoningIdleMs : policy.idleMs,
    keepaliveDeadMs: policy.keepaliveDeadMs,
    onTimeout: (info) => {
      if (ctx.hasUI) ctx.ui.notify(formatTimeoutNotice(info.tier, info.elapsedMs, info.localStall), "warning");
      if (typeof ctx.abort === "function") ctx.abort();
    },
  });
}

function handleProviderStreamEvent(
  event: { provider?: unknown; model?: unknown; data?: unknown } | undefined,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  watchdog: StreamInactivityWatchdog,
  tracker: CacheControlFallbackTracker,
): void {
  watchdog.onProviderStreamEvent(event?.data);
  const { effective } = resolveEffectiveConfigCached(resolveTeaHome(env), ctx.cwd, env);
  if (effective.guardrails.cacheControlFallback === false) return;
  const errorText = extractProviderStreamErrorText(event?.data);
  if (!errorText) return;
  const hint = {
    provider: typeof event?.provider === "string" ? event.provider : undefined,
    modelId: typeof event?.model === "string" ? event.model : undefined,
  };
  tracker.recordRejectionIfMatched(resolvePhysicalEndpoint(ctx, hint), errorText);
}

function handleBeforeProviderRequest(
  event: { payload?: unknown } | undefined,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  tracker: CacheControlFallbackTracker,
): unknown {
  const { effective } = resolveEffectiveConfigCached(resolveTeaHome(env), ctx.cwd, env);
  if (effective.guardrails.cacheControlFallback === false) return undefined;
  const payloadModel =
    event?.payload && typeof event.payload === "object" && typeof (event.payload as { model?: unknown }).model === "string"
      ? (event.payload as { model: string }).model
      : undefined;
  const endpoint = resolvePhysicalEndpoint(
    ctx,
    payloadModel && isVirtualModelLike(ctx.model) ? { modelId: payloadModel } : undefined,
  );
  if (!tracker.shouldStrip(endpoint)) return undefined;
  const stripped = stripCacheControlFromPayload(event?.payload);
  return stripped.changed ? stripped.payload : undefined;
}

function handleAssistantMessageEnd(
  event: { message?: unknown } | undefined,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  watchdog: StreamInactivityWatchdog,
  tracker: CacheControlFallbackTracker,
): void {
  const msg = event?.message as {
    role?: unknown;
    stopReason?: unknown;
    errorMessage?: unknown;
    provider?: unknown;
    model?: unknown;
  } | undefined;
  if (msg?.role !== "assistant") return;
  watchdog.disarm();
  if (msg.stopReason !== "error" || typeof msg.errorMessage !== "string") return;
  const { effective } = resolveEffectiveConfigCached(resolveTeaHome(env), ctx.cwd, env);
  if (effective.guardrails.cacheControlFallback === false) return;
  const hint = {
    provider: typeof msg.provider === "string" ? msg.provider : undefined,
    modelId: typeof msg.model === "string" ? msg.model : undefined,
  };
  tracker.recordRejectionIfMatched(resolvePhysicalEndpoint(ctx, hint), msg.errorMessage);
}

/**
 * Registers two runtime stream-resilience guards:
 * 1. Two-tier stream inactivity watchdog (delta idle + post-keepalive dead-socket) with
 *    local event-loop lag tolerance and pauses during tool execution and blocking UI prompts.
 * 2. Per-(provider, baseUrl, model) `cache_control` rejection fallback for non-standard gateways.
 */
export function registerStreamResilienceExtension(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const watchdog = new StreamInactivityWatchdog();
  const tracker = new CacheControlFallbackTracker();

  pi.on("session_start", () => watchdog.dispose());
  pi.on("session_tree", () => watchdog.dispose());
  pi.on("session_shutdown", () => {
    watchdog.dispose();
    tracker.clear();
  });
  pi.on("agent_settled", () => watchdog.dispose());
  pi.on("turn_start", (_event, ctx) => armWatchdogForContext(watchdog, ctx, env));
  pi.on("message_start", (event, ctx) => {
    const msg = event?.message as { role?: unknown; provider?: unknown; model?: unknown } | undefined;
    if (msg?.role !== "assistant") return;
    armWatchdogForContext(watchdog, ctx, env, {
      provider: typeof msg.provider === "string" ? msg.provider : undefined,
      modelId: typeof msg.model === "string" ? msg.model : undefined,
    });
  });
  pi.on("message_update", (event) => {
    const delta = (event as { assistantMessageEvent?: unknown }).assistantMessageEvent;
    if (isStreamActivityDeltaEvent(delta)) watchdog.onModelDelta();
  });
  pi.on("provider_stream_event", (event, ctx) => handleProviderStreamEvent(event, ctx, env, watchdog, tracker));
  pi.on("before_provider_request", (event, ctx) => handleBeforeProviderRequest(event, ctx, env, tracker));
  pi.on("message_end", (event, ctx) => {
    handleAssistantMessageEnd(event, ctx, env, watchdog, tracker);
    return undefined;
  });
  pi.on("tool_execution_start", () => watchdog.pauseToolExecution());
  pi.on("tool_execution_end", () => watchdog.resumeToolExecution());
  pi.on("ui_prompt_start", () => watchdog.pauseUiPrompt());
  pi.on("ui_prompt_end", () => watchdog.resumeUiPrompt());
}
