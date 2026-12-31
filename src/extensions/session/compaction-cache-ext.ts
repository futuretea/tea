import {
  type CompactionResult,
  type CompactionSettings,
  DEFAULT_COMPACTION_SETTINGS,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionEntry,
  buildSessionProjection,
  calculateContextTokens,
  sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent";
import { extractBranchActiveWorkSnapshot } from "../../core/config/compaction/active-work.js";
import {
  COMPACTION_RESUME_HINT_MESSAGE_TYPE,
  buildPostCompactionResumeHint,
} from "../../core/config/compaction/constraints.js";
import {
  type CompactionThrashState,
  createIdleCompactionThrashState,
  evaluateThresholdCompactionGate,
  recordAnsweredTurnConvergence,
  recordCompactionCompleted,
} from "../../core/config/compaction/thrash-breaker.js";
import {
  COMPACTION_CACHE_WATERMARK_ENTRY_TYPE,
  type CompactionCacheWatermarkData,
  applyMonotonicToolOutputClearing,
  planMonotonicToolOutputClearing,
  readLatestCompactionWatermark,
} from "../../core/config/compaction/tool-output-clearing.js";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import { isVirtualModelLike } from "../../core/config/routing/config.js";
import { type RouteBranchEntryLike, readLatestRouteBranchState } from "../../core/config/routing/engine.js";
import { resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import type { CompactionCacheConfig, TeaEffectiveConfig } from "../../core/config-schema.js";
import { TEA_SHAKE_CHANGED_EVENT } from "../../core/guard/shake/types.js";
import { getSessionBranchEntries } from "./branch-state.js";
import { type CompactionBeforeEventLike, runAnchoredCompaction } from "./compaction-anchored.js";
import {
  type BranchShakeCacheState,
  createBranchShakeCacheState,
  invalidateBranchShakeCache,
  maybeRunColdResumeAutoShake,
  maybeRunThresholdTier1Shake,
  projectBranchShakeMessages,
  resetBranchShakeCache,
} from "./shake/auto-tier.js";
import { type WireSnapshotReader, registerWireSnapshotHub } from "./wire-snapshot-hub.js";

interface CompactionCacheRuntime {
  activeWatermark?: string;
  readonly shakeCache: BranchShakeCacheState;
  thrashState: CompactionThrashState;
  pendingResumeHint?: string;
  wireSnapshotReader?: WireSnapshotReader;
}

interface EffectivePhysicalModel {
  readonly provider?: string;
  readonly id?: string;
  readonly contextWindow?: number;
}

interface MessageModelHint {
  readonly provider?: unknown;
  readonly model?: unknown;
}

function readEffectiveConfig(ctx: ExtensionContext, env: NodeJS.ProcessEnv): TeaEffectiveConfig {
  return resolveEffectiveConfigCached(resolveTeaHome(env), ctx.cwd, env).effective;
}

function readCompactionCacheConfig(ctx: ExtensionContext, env: NodeJS.ProcessEnv): CompactionCacheConfig {
  return readEffectiveConfig(ctx, env).compactionCache;
}

function lookupPhysicalInRegistry(
  ctx: ExtensionContext,
  provider: string | undefined,
  modelId: string | undefined,
): EffectivePhysicalModel | undefined {
  if (!provider || !modelId) return undefined;
  const reg = ctx.modelRegistry;
  if (reg && typeof reg.find === "function") {
    const found = reg.find(provider, modelId);
    if (found && !isVirtualModelLike(found) && typeof found.contextWindow === "number" && found.contextWindow > 0) {
      return { provider: found.provider, id: found.id, contextWindow: found.contextWindow };
    }
  }
  return { provider, id: modelId, contextWindow: undefined };
}

function parseProviderModelRef(ref: string | undefined): { provider: string; id: string } | undefined {
  if (!ref) return undefined;
  const idx = ref.indexOf("/");
  if (idx <= 0 || idx >= ref.length - 1) return undefined;
  return { provider: ref.slice(0, idx), id: ref.slice(idx + 1) };
}

function findLatestAssistantPhysicalRef(branchEntries: readonly unknown[]): { provider: string; id: string } | undefined {
  for (let i = branchEntries.length - 1; i >= 0; i -= 1) {
    const entry = branchEntries[i];
    if (!entry || typeof entry !== "object" || (entry as { type?: unknown }).type !== "message") continue;
    const msg = (entry as { message?: { role?: unknown; provider?: unknown; model?: unknown } }).message;
    if (msg?.role !== "assistant" || typeof msg.provider !== "string" || typeof msg.model !== "string") continue;
    if (msg.provider && msg.model) return { provider: msg.provider, id: msg.model };
  }
  return undefined;
}

function resolveFromVirtualRouteState(
  ctx: ExtensionContext,
  branchEntries: readonly unknown[],
  active: { provider?: unknown; id?: unknown } | undefined,
): EffectivePhysicalModel | undefined {
  if (!active || typeof active.provider !== "string" || typeof active.id !== "string") return undefined;
  const routeState = readLatestRouteBranchState(branchEntries as readonly RouteBranchEntryLike[], active.provider, active.id);
  const parsed = parseProviderModelRef(routeState?.modelRef);
  return parsed ? lookupPhysicalInRegistry(ctx, parsed.provider, parsed.id) : undefined;
}

function resolveEffectivePhysicalModel(
  ctx: ExtensionContext,
  branchEntries: readonly unknown[],
  hint?: MessageModelHint,
): EffectivePhysicalModel {
  const active = ctx.model;
  if (active && !isVirtualModelLike(active) && typeof active.contextWindow === "number" && active.contextWindow > 0) {
    return { provider: active.provider, id: active.id, contextWindow: active.contextWindow };
  }
  const fromHint =
    hint && typeof hint.provider === "string" && typeof hint.model === "string"
      ? lookupPhysicalInRegistry(ctx, hint.provider, hint.model)
      : undefined;
  if (fromHint) return fromHint;
  const fromRoute = resolveFromVirtualRouteState(ctx, branchEntries, active);
  if (fromRoute) return fromRoute;
  const latestRef = findLatestAssistantPhysicalRef(branchEntries);
  const fromBranch = latestRef ? lookupPhysicalInRegistry(ctx, latestRef.provider, latestRef.id) : undefined;
  return fromBranch ?? { provider: active?.provider, id: active?.id, contextWindow: active?.contextWindow };
}

function pickNonNegative(primary: unknown, secondary: unknown, fallback: number): number {
  if (typeof primary === "number" && Number.isFinite(primary) && primary >= 0) return primary;
  if (typeof secondary === "number" && Number.isFinite(secondary) && secondary >= 0) return secondary;
  return fallback;
}

function resolvePiCompactionSettings(pi: ExtensionAPI, model: EffectivePhysicalModel): CompactionSettings {
  try {
    const raw = typeof pi.getSettings === "function" ? pi.getSettings().compaction : undefined;
    if (!raw || typeof raw !== "object") return { ...DEFAULT_COMPACTION_SETTINGS };
    const modelKey = model.provider && model.id ? `${model.provider}/${model.id}` : undefined;
    const override = modelKey && raw.modelOverrides && typeof raw.modelOverrides === "object"
      ? raw.modelOverrides[modelKey]
      : undefined;
    return {
      enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_COMPACTION_SETTINGS.enabled,
      reserveTokens: pickNonNegative(override?.reserveTokens, raw.reserveTokens, DEFAULT_COMPACTION_SETTINGS.reserveTokens),
      keepRecentTokens: pickNonNegative(override?.keepRecentTokens, raw.keepRecentTokens, DEFAULT_COMPACTION_SETTINGS.keepRecentTokens),
    };
  } catch {
    return { ...DEFAULT_COMPACTION_SETTINGS };
  }
}

function extractKeptMessagesRaw(
  branchEntries: readonly unknown[],
  firstKeptEntryId: string,
  compactionEntryId?: string,
): unknown[] {
  const startIdx = branchEntries.findIndex(
    (entry) => Boolean(entry && typeof entry === "object" && (entry as { id?: unknown }).id === firstKeptEntryId),
  );
  if (startIdx < 0) return [];
  const messages: unknown[] = [];
  for (let i = startIdx; i < branchEntries.length; i += 1) {
    const entry = branchEntries[i];
    if (!entry || typeof entry !== "object") continue;
    const typed = entry as SessionEntry;
    if (typed.type === "compaction" || (compactionEntryId && typed.id === compactionEntryId)) continue;
    for (const msg of sessionEntryToContextMessages(typed)) messages.push(msg);
  }
  return messages;
}

function extractKeptCompactionMessages(
  branchEntries: readonly unknown[],
  firstKeptEntryId: string,
  compactionEntryId?: string,
): unknown[] {
  const leafEntry = branchEntries.at(-1) as { id?: unknown } | undefined;
  const leafId = typeof leafEntry?.id === "string" && leafEntry.id.length > 0 ? leafEntry.id : compactionEntryId;
  if (leafId) {
    try {
      const projection = buildSessionProjection(branchEntries as SessionEntry[], leafId);
      const projected = projection.entries
        .filter((item) => item.sourceEntry.type !== "compaction")
        .flatMap((item) => item.messages);
      if (projected.length > 0) return projected;
    } catch (err) {
      void err;
      return extractKeptMessagesRaw(branchEntries, firstKeptEntryId, compactionEntryId);
    }
  }
  return extractKeptMessagesRaw(branchEntries, firstKeptEntryId, compactionEntryId);
}

function hasWatermarkToolResult(messages: readonly unknown[], watermarkToolCallId: string): boolean {
  for (const msg of messages) {
    if (
      msg &&
      typeof msg === "object" &&
      (msg as { role?: unknown }).role === "toolResult" &&
      typeof (msg as { toolCallId?: unknown }).toolCallId === "string" &&
      (msg as { toolCallId: string }).toolCallId.trim() === watermarkToolCallId
    ) {
      return true;
    }
  }
  return false;
}

function formatCompactTokenCount(tokens: number): string {
  return tokens >= 1_000 ? `${Math.round(tokens / 1_000)}k` : String(tokens);
}

function handleTurnEnd(
  runtime: CompactionCacheRuntime,
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv,
  event: unknown,
  ctx: ExtensionContext,
): void {
  const msg = (event as { message?: { role?: unknown; stopReason?: unknown; usage?: unknown; provider?: unknown; model?: unknown } } | undefined)?.message;
  if (msg?.role === "assistant") {
    // One-shot post-compaction resume hint expires as soon as any assistant turn responds.
    runtime.pendingResumeHint = undefined;
  }
  if (!msg || msg.role !== "assistant" || msg.stopReason === "aborted" || msg.stopReason === "error" || !msg.usage) {
    return;
  }
  if (!readCompactionCacheConfig(ctx, env).antiThrash) return;
  const physical = resolveEffectivePhysicalModel(ctx, getSessionBranchEntries(ctx), msg);
  const usageTokens = calculateContextTokens(msg.usage as Parameters<typeof calculateContextTokens>[0]);
  runtime.thrashState = recordAnsweredTurnConvergence(runtime.thrashState, {
    usageTokens,
    contextWindow: physical.contextWindow,
    modelId: physical.id,
    compactionSettings: resolvePiCompactionSettings(pi, physical),
  });
}

function tryTier1ThresholdShake(
  runtime: CompactionCacheRuntime,
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv,
  ctx: ExtensionContext,
  physical: EffectivePhysicalModel,
  typed: CompactionBeforeEventLike | undefined,
  branchEntries: readonly unknown[],
  autoShakeEnabled: boolean,
): boolean {
  if (!autoShakeEnabled || typed?.reason !== "threshold") return false;
  const settings = resolvePiCompactionSettings(pi, physical);
  const outcome = maybeRunThresholdTier1Shake({
    pi,
    ctx,
    env,
    enabled: autoShakeEnabled,
    reason: typed.reason,
    tokensBefore: typed.preparation?.tokensBefore ?? 0,
    contextWindow: physical.contextWindow,
    reserveTokens: settings.reserveTokens ?? DEFAULT_COMPACTION_SETTINGS.reserveTokens,
    branchEntries,
  });
  if (outcome.action === "applied") {
    invalidateBranchShakeCache(runtime.shakeCache);
    return true;
  }
  return outcome.action === "deferred";
}

async function handleBeforeCompact(
  runtime: CompactionCacheRuntime,
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv,
  event: unknown,
  ctx: ExtensionContext,
): Promise<{ cancel: true } | { compaction: CompactionResult } | undefined> {
  const typed = event as CompactionBeforeEventLike | undefined;
  // PM-469: user aborts MUST cancel immediately before advancing/tripping anti-thrash state.
  if (typed?.signal?.aborted) return { cancel: true };

  const effective = readEffectiveConfig(ctx, env);
  const cfg = effective.compactionCache;
  const branchEntries = Array.isArray(typed?.branchEntries) ? typed.branchEntries : getSessionBranchEntries(ctx);
  const physical = resolveEffectivePhysicalModel(ctx, branchEntries);

  if (cfg.antiThrash && typed?.reason) {
    const decision = evaluateThresholdCompactionGate(runtime.thrashState, {
      reason: typed.reason,
      tokensBefore: typed.preparation?.tokensBefore ?? 0,
      contextWindow: physical.contextWindow,
      modelId: physical.id,
    });
    runtime.thrashState = decision.nextState;
    if (!decision.allow) {
      if (decision.trippedNow) {
        const reArmLabel = decision.reArmTokens ? `~${formatCompactTokenCount(decision.reArmTokens)} tokens` : "further growth";
        ctx.ui.notify(
          `Threshold auto-compaction paused to preserve prompt cache (context stayed above trigger after compaction; will re-arm at ${reArmLabel}, /compact, or overflow).`,
          "info",
        );
      }
      return { cancel: true };
    }
  }

  if (tryTier1ThresholdShake(runtime, pi, env, ctx, physical, typed, branchEntries, cfg.autoShake)) {
    return { cancel: true };
  }

  if ((!cfg.preserveActiveWork && !cfg.archiveTranscript) || !typed) return undefined;
  return runAnchoredCompaction(pi, ctx, env, effective, typed, branchEntries, runtime.wireSnapshotReader?.getSnapshot());
}

function updateWatermarkAfterCompact(
  runtime: CompactionCacheRuntime,
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  branchEntries: readonly unknown[],
  physical: EffectivePhysicalModel,
  compactionEntry: { id?: string; firstKeptEntryId?: string } | undefined,
): void {
  if (!compactionEntry?.firstKeptEntryId) {
    runtime.activeWatermark = readLatestCompactionWatermark(branchEntries);
    return;
  }
  const keptMessages = extractKeptCompactionMessages(branchEntries, compactionEntry.firstKeptEntryId, compactionEntry.id);
  const prevWatermark = runtime.activeWatermark ?? readLatestCompactionWatermark(branchEntries);
  const alreadyCleared = applyMonotonicToolOutputClearing(keptMessages, prevWatermark).messages;
  const plan = planMonotonicToolOutputClearing(alreadyCleared, physical.contextWindow);

  if (plan) {
    const payload: CompactionCacheWatermarkData = {
      watermarkToolCallId: plan.watermarkToolCallId,
      ...(compactionEntry.id ? { compactionEntryId: compactionEntry.id } : {}),
      clearedCount: plan.clearedCount,
      savedTokens: plan.savedTokens,
    };
    pi.appendEntry(COMPACTION_CACHE_WATERMARK_ENTRY_TYPE, payload);
    runtime.activeWatermark = plan.watermarkToolCallId;
    return;
  }

  runtime.activeWatermark = prevWatermark && hasWatermarkToolResult(keptMessages, prevWatermark) ? prevWatermark : undefined;
}

function handleSessionCompact(
  runtime: CompactionCacheRuntime,
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv,
  event: unknown,
  ctx: ExtensionContext,
): void {
  const cfg = readCompactionCacheConfig(ctx, env);
  const branchEntries = getSessionBranchEntries(ctx);
  const physical = resolveEffectivePhysicalModel(ctx, branchEntries);
  const typed = event as { reason?: "manual" | "threshold" | "overflow"; compactionEntry?: { id?: string; firstKeptEntryId?: string } } | undefined;
  runtime.thrashState = cfg.antiThrash
    ? recordCompactionCompleted(runtime.thrashState, {
        reason: typed?.reason ?? "manual",
        compactionEntryId: typed?.compactionEntry?.id,
        modelId: physical.id,
        contextWindow: physical.contextWindow,
      })
    : createIdleCompactionThrashState();

  runtime.pendingResumeHint = cfg.preserveActiveWork
    ? buildPostCompactionResumeHint(extractBranchActiveWorkSnapshot(branchEntries))
    : undefined;

  if (!cfg.toolOutputClearing) {
    runtime.activeWatermark = undefined;
    return;
  }
  updateWatermarkAfterCompact(runtime, pi, ctx, branchEntries, physical, typed?.compactionEntry);
}

function shouldAttachResumeHint(messages: readonly unknown[]): boolean {
  const last = messages.at(-1) as { role?: unknown; content?: unknown } | undefined;
  if (!last || last.role === "assistant") return false;
  return true;
}

function handleBeforeAgentStart(
  runtime: CompactionCacheRuntime,
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv,
  ctx: ExtensionContext,
): undefined {
  const cfg = readCompactionCacheConfig(ctx, env);
  if (!cfg.autoShake) return undefined;
  const physical = resolveEffectivePhysicalModel(ctx, getSessionBranchEntries(ctx));
  const shaken = maybeRunColdResumeAutoShake({
    pi,
    ctx,
    env,
    enabled: cfg.autoShake,
    contextWindow: physical.contextWindow,
  });
  if (shaken?.applied) {
    invalidateBranchShakeCache(runtime.shakeCache);
  }
  return undefined;
}

function handleContextProjection(
  runtime: CompactionCacheRuntime,
  env: NodeJS.ProcessEnv,
  messages: readonly unknown[],
  ctx: ExtensionContext,
): { messages: unknown[] } | undefined {
  const cfg = readCompactionCacheConfig(ctx, env);
  let nextMessages: unknown[] = messages as unknown[];
  let changed = false;

  if (runtime.activeWatermark && cfg.toolOutputClearing) {
    const cleared = applyMonotonicToolOutputClearing(nextMessages, runtime.activeWatermark);
    if (cleared.clearedCount > 0) {
      nextMessages = cleared.messages;
      changed = true;
    }
  }

  const shaken = projectBranchShakeMessages(runtime.shakeCache, ctx, nextMessages);
  if (shaken.appliedCount > 0) {
    nextMessages = shaken.messages;
    changed = true;
  }

  if (runtime.pendingResumeHint && cfg.preserveActiveWork && shouldAttachResumeHint(nextMessages)) {
    nextMessages = [
      ...nextMessages,
      {
        role: "custom",
        customType: COMPACTION_RESUME_HINT_MESSAGE_TYPE,
        content: runtime.pendingResumeHint,
        display: false,
        timestamp: Date.now(),
      },
    ];
    changed = true;
  }
  return changed ? { messages: nextMessages } : undefined;
}

/**
 * Compaction cache, Tier 1 shake & anti-amnesia optimizations layered over Pi's compaction lifecycle.
 */
export function registerCompactionCacheExtension(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv = process.env,
  wireSnapshotReader?: WireSnapshotReader,
): void {
  const runtime: CompactionCacheRuntime = {
    activeWatermark: undefined,
    shakeCache: createBranchShakeCacheState(),
    thrashState: createIdleCompactionThrashState(),
    pendingResumeHint: undefined,
    wireSnapshotReader,
  };
  let unsubShake: (() => void) | null = null;

  const subscribeShake = (): void => {
    if (unsubShake || typeof pi.events?.on !== "function") return;
    const unsub = pi.events.on(TEA_SHAKE_CHANGED_EVENT, () => {
      invalidateBranchShakeCache(runtime.shakeCache);
    });
    unsubShake = typeof unsub === "function" ? unsub : null;
  };
  subscribeShake();

  const resyncFromBranch = (ctx: ExtensionContext): void => {
    runtime.activeWatermark = readLatestCompactionWatermark(getSessionBranchEntries(ctx));
    invalidateBranchShakeCache(runtime.shakeCache);
    runtime.thrashState = createIdleCompactionThrashState();
    runtime.pendingResumeHint = undefined;
  };

  pi.on("session_start", (_event, ctx) => {
    resyncFromBranch(ctx);
    subscribeShake();
  });
  pi.on("session_tree", (_event, ctx) => resyncFromBranch(ctx));
  pi.on("before_agent_start", (_event, ctx) => handleBeforeAgentStart(runtime, pi, env, ctx));
  pi.on("session_shutdown", () => {
    runtime.activeWatermark = undefined;
    resetBranchShakeCache(runtime.shakeCache);
    runtime.thrashState = createIdleCompactionThrashState();
    runtime.pendingResumeHint = undefined;
    unsubShake?.();
    unsubShake = null;
  });
  pi.on("turn_end", (event, ctx) => handleTurnEnd(runtime, pi, env, event, ctx));
  pi.on("session_before_compact", (event, ctx) => handleBeforeCompact(runtime, pi, env, event, ctx));
  pi.on("session_compact", (event, ctx) => {
    handleSessionCompact(runtime, pi, env, event, ctx);
    invalidateBranchShakeCache(runtime.shakeCache);
  });
  pi.on("context", (event, ctx) => {
    const projected = handleContextProjection(runtime, env, event.messages, ctx);
    return projected ? { messages: projected.messages as typeof event.messages } : undefined;
  });
  // Register fallback hub AFTER compaction-cache hooks so standalone harnesses keep index [0] on compaction handlers.
  if (!runtime.wireSnapshotReader) {
    runtime.wireSnapshotReader = registerWireSnapshotHub(pi);
  }
}
