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
import type { WireTranscriptSnapshot } from "../../core/config/compaction/same-prefix.js";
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
import { getSessionBranchEntries } from "./branch-state.js";
import { type CompactionBeforeEventLike, runAnchoredCompaction } from "./compaction-anchored.js";
import type { WireSnapshotReader } from "./wire-snapshot-hub.js";

interface CompactionCacheRuntime {
  activeWatermark?: string;
  thrashState: CompactionThrashState;
  pendingResumeHint?: string;
  lastWireSnapshot?: WireTranscriptSnapshot;
  readonly externalWireSnapshotReader?: WireSnapshotReader;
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

function resolveWireSessionId(ctx: ExtensionContext): string {
  const id = typeof ctx.sessionManager?.getSessionId === "function" ? ctx.sessionManager.getSessionId() : "";
  return typeof id === "string" && id.trim() ? id.trim() : "unknown";
}

function captureWireTranscriptSnapshot(
  runtime: CompactionCacheRuntime,
  pi: ExtensionAPI,
  event: unknown,
  ctx: ExtensionContext,
): void {
  const active = ctx.model;
  if (!active || isVirtualModelLike(active)) {
    runtime.lastWireSnapshot = undefined;
    return;
  }
  const messages = (event as { messages?: readonly unknown[] } | undefined)?.messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    runtime.lastWireSnapshot = undefined;
    return;
  }
  const first = messages[0] as { role?: unknown } | undefined;
  if (!first || first.role !== "system") {
    runtime.lastWireSnapshot = undefined;
    return;
  }

  const thinkingLevel = typeof pi.getThinkingLevel === "function" ? String(pi.getThinkingLevel() ?? "off") : "off";
  runtime.lastWireSnapshot = {
    sessionId: resolveWireSessionId(ctx),
    modelKey: `${active.provider}/${active.id}`,
    thinkingLevel,
    capturedAtMs: Date.now(),
    messages: messages.slice(),
  };
}

function attachTurnEndToWireSnapshot(
  runtime: CompactionCacheRuntime,
  event: unknown,
  ctx: ExtensionContext,
): void {
  const snap = runtime.lastWireSnapshot;
  const active = ctx.model;
  if (!snap || !active || isVirtualModelLike(active)) return;
  if (snap.sessionId !== resolveWireSessionId(ctx) || snap.modelKey !== `${active.provider}/${active.id}`) {
    return;
  }
  const typed = event as {
    message?: { role?: unknown; stopReason?: unknown };
    toolResults?: readonly unknown[];
  } | undefined;
  const msg = typed?.message;
  if (!msg || msg.role !== "assistant" || msg.stopReason === "aborted" || msg.stopReason === "error") {
    return;
  }
  const tail: unknown[] = [msg];
  if (Array.isArray(typed?.toolResults) && typed.toolResults.length > 0) {
    tail.push(...typed.toolResults);
  }
  snap.turnEndMessages = tail;
}

function handleTurnEnd(
  runtime: CompactionCacheRuntime,
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv,
  event: unknown,
  ctx: ExtensionContext,
): void {
  attachTurnEndToWireSnapshot(runtime, event, ctx);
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

  if (cfg.antiThrash && typed?.reason) {
    const physical = resolveEffectivePhysicalModel(ctx, branchEntries);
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

  if ((!cfg.preserveActiveWork && !cfg.archiveTranscript) || !typed) return undefined;
  const wireSnapshot = runtime.externalWireSnapshotReader
    ? runtime.externalWireSnapshotReader.getSnapshot()
    : runtime.lastWireSnapshot;
  return runAnchoredCompaction(pi, ctx, env, effective, typed, branchEntries, wireSnapshot);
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
  runtime.lastWireSnapshot = undefined;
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

/**
 * Compaction cache & anti-amnesia optimizations layered over Pi's native compaction lifecycle:
 * 1. Monotonic watermark clearing of older kept tool outputs on compaction boundaries.
 * 2. Convergence circuit breaker + hysteresis re-arm for repeated threshold auto-compactions.
 * 3. Deterministic `<identifiers>`, `## Constraints`, `## Active Work`, progressive retry, and one-shot resume hint.
 */
export function registerCompactionCacheExtension(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv = process.env,
  wireSnapshotReader?: WireSnapshotReader,
): void {
  const runtime: CompactionCacheRuntime = {
    activeWatermark: undefined,
    thrashState: createIdleCompactionThrashState(),
    pendingResumeHint: undefined,
    externalWireSnapshotReader: wireSnapshotReader,
  };

  const resyncFromBranch = (ctx: ExtensionContext): void => {
    runtime.activeWatermark = readLatestCompactionWatermark(getSessionBranchEntries(ctx));
    runtime.thrashState = createIdleCompactionThrashState();
    runtime.pendingResumeHint = undefined;
    runtime.lastWireSnapshot = undefined;
  };

  pi.on("session_start", (_event, ctx) => resyncFromBranch(ctx));
  pi.on("session_tree", (_event, ctx) => resyncFromBranch(ctx));
  if (!wireSnapshotReader) {
    pi.on("model_select", () => {
      runtime.lastWireSnapshot = undefined;
    });
    pi.on("thinking_level_select", () => {
      runtime.lastWireSnapshot = undefined;
    });
    pi.on("context_with_system", (event, ctx) => {
      captureWireTranscriptSnapshot(runtime, pi, event, ctx);
      return undefined;
    });
  }
  pi.on("session_shutdown", () => {
    runtime.activeWatermark = undefined;
    runtime.thrashState = createIdleCompactionThrashState();
    runtime.pendingResumeHint = undefined;
    runtime.lastWireSnapshot = undefined;
  });
  pi.on("turn_end", (event, ctx) => handleTurnEnd(runtime, pi, env, event, ctx));
  pi.on("session_before_compact", (event, ctx) => handleBeforeCompact(runtime, pi, env, event, ctx));
  pi.on("session_compact", (event, ctx) => handleSessionCompact(runtime, pi, env, event, ctx));
  pi.on("context", (event, ctx) => {
    const cfg = readCompactionCacheConfig(ctx, env);
    let nextMessages: unknown[] = event.messages;
    let changed = false;

    if (runtime.activeWatermark && cfg.toolOutputClearing) {
      const cleared = applyMonotonicToolOutputClearing(nextMessages, runtime.activeWatermark);
      if (cleared.clearedCount > 0) {
        nextMessages = cleared.messages;
        changed = true;
      }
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

    return changed ? { messages: nextMessages as typeof event.messages } : undefined;
  });
}
