import {
  type CompactionResult,
  type CompactionSettings,
  DEFAULT_COMPACTION_SETTINGS,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionEntry,
  buildSessionProjection,
  calculateContextTokens,
  compact,
  sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent";
import {
  applyActiveWorkAnchor,
  extractBranchActiveWorkSnapshot,
  mergePriorHookCompactionFileOps,
} from "../../core/config/compaction/active-work.js";
import {
  applyCompactionArchiveBlock,
  parseArchiveRefs,
  stripArchiveBlocks,
  writeCompactionArchive,
} from "../../core/config/compaction/archive.js";
import {
  buildIdentifierChecklistPrompt,
  extractIdentifiersFromCompactionInput,
} from "../../core/config/compaction/identifiers.js";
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
import {
  isTeaVirtualRouteModel,
  isVirtualModelLike,
  unwrapVirtualRouteTarget,
} from "../../core/config/routing/config.js";
import { type RouteBranchEntryLike, readLatestRouteBranchState } from "../../core/config/routing/engine.js";
import { resolveTeaHome } from "../../core/config-layers.js";
import type { CompactionCacheConfig, TeaEffectiveConfig } from "../../core/config-schema.js";
import { redactHighConfidenceSecrets } from "../../core/guard/secret-redact.js";
import { sanitizeTerminalInlineText } from "../../core/guard/terminal-sanitize.js";
import { getSessionBranchEntries } from "./branch-state.js";

interface CompactionCacheRuntime {
  activeWatermark?: string;
  thrashState: CompactionThrashState;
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

function readEffectiveConfig(
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
): TeaEffectiveConfig {
  return resolveEffectiveConfigCached(resolveTeaHome(env), ctx.cwd, env).effective;
}

function readCompactionCacheConfig(
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
): CompactionCacheConfig {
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

function resolvePiCompactionSettings(
  pi: ExtensionAPI,
  model: EffectivePhysicalModel,
): CompactionSettings {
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
    for (const msg of sessionEntryToContextMessages(typed)) {
      messages.push(msg);
    }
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

type CompactPreparationParam = Parameters<typeof compact>[0];
type CompactModelParam = Parameters<typeof compact>[1];
type CompactThinkingParam = Parameters<typeof compact>[6];
type CompactStreamFnParam = Parameters<typeof compact>[7];
type CompactRetryParam = Parameters<typeof compact>[9];

interface CompactionBeforeEventLike {
  readonly reason?: "manual" | "threshold" | "overflow";
  readonly preparation?: CompactPreparationParam;
  readonly branchEntries?: readonly unknown[];
  readonly customInstructions?: string;
  readonly signal?: AbortSignal;
}

function resolveCompactionRetryPolicy(pi: ExtensionAPI): CompactRetryParam {
  try {
    const raw = typeof pi.getSettings === "function" ? pi.getSettings().retry : undefined;
    return raw && typeof raw === "object" ? (raw as CompactRetryParam) : undefined;
  } catch (err) {
    void err;
    return undefined;
  }
}

function resolveSummarizationTarget(
  ctx: ExtensionContext,
  pi: ExtensionAPI,
  effective: TeaEffectiveConfig,
): { model: CompactModelParam; thinkingLevel: CompactThinkingParam } | undefined {
  const active = ctx.model;
  const registry = ctx.modelRegistry;
  if (!active || !registry || typeof registry.streamSimple !== "function") return undefined;

  if (isTeaVirtualRouteModel(active)) {
    if (typeof registry.getAll !== "function" || typeof registry.hasConfiguredAuth !== "function") {
      return undefined;
    }
    const unwrapped = unwrapVirtualRouteTarget({
      sessionModel: active,
      routes: effective.routing.routes,
      consumerTier: "economy",
      registry: {
        getAll: () => registry.getAll(),
        hasConfiguredAuth: (m) => registry.hasConfiguredAuth(m),
      },
    });
    if (!unwrapped.ok) return undefined;
    return {
      model: unwrapped.model as CompactModelParam,
      thinkingLevel: unwrapped.thinkingLevel as CompactThinkingParam,
    };
  }

  if (isVirtualModelLike(active)) return undefined;
  const thinkingLevel = typeof pi.getThinkingLevel === "function" ? pi.getThinkingLevel() : undefined;
  return {
    model: active as CompactModelParam,
    thinkingLevel: thinkingLevel as CompactThinkingParam,
  };
}

function combineCompactionInstructions(
  baseInstructions: string | undefined,
  checklistPrompt: string,
): string | undefined {
  const base = baseInstructions?.trim() ?? "";
  if (!base && !checklistPrompt) return undefined;
  if (!base) return checklistPrompt;
  if (!checklistPrompt) return base;
  return `${base}\n\n${checklistPrompt}`;
}

function formatSafeCompactionError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const redacted = redactHighConfidenceSecrets(raw).text;
  const cleaned = sanitizeTerminalInlineText(redacted).replace(/\s+/gu, " ").trim();
  const cps = Array.from(cleaned);
  return cps.length > 240 ? `${cps.slice(0, 239).join("")}…` : cleaned || "Unknown error";
}

function resolveCompactionSessionId(ctx: ExtensionContext): string {
  const id = typeof ctx.sessionManager?.getSessionId === "function" ? ctx.sessionManager.getSessionId() : "";
  return typeof id === "string" && id.trim() ? id.trim() : "unknown";
}

function finalizeAnchoredSummary(args: {
  summary: string;
  cfg: CompactionCacheConfig;
  prep: CompactPreparationParam;
  snapshot: ReturnType<typeof extractBranchActiveWorkSnapshot> | undefined;
  identifiers: ReturnType<typeof extractIdentifiersFromCompactionInput>;
  teaHome: string;
  sessionId: string;
}): string {
  // Always strip LLM-echoed `<compaction_archives>` before anchoring so spoofed paths never survive.
  const cleanedSummary = stripArchiveBlocks(args.summary);
  const anchored = args.cfg.preserveActiveWork && args.snapshot
    ? applyActiveWorkAnchor(cleanedSummary, { snapshot: args.snapshot, identifiers: args.identifiers })
    : cleanedSummary;
  if (!args.cfg.archiveTranscript) return anchored;
  const priorRefs = parseArchiveRefs(args.prep.previousSummary ?? "", args.teaHome);
  const archive = writeCompactionArchive({
    teaHome: args.teaHome,
    sessionId: args.sessionId,
    messages: [...(args.prep.messagesToSummarize ?? []), ...(args.prep.turnPrefixMessages ?? [])],
    previous: priorRefs,
  });
  const allRefs = archive
    ? [...priorRefs, { path: archive.path, messageCount: archive.messageCount }]
    : priorRefs;
  return allRefs.length > 0 ? applyCompactionArchiveBlock(anchored, allRefs) : anchored;
}

function prepareAnchoredInputs(
  cfg: CompactionCacheConfig,
  prep: CompactPreparationParam,
  branchEntries: readonly unknown[],
  baseCustomInstructions: string | undefined,
) {
  if (!cfg.preserveActiveWork) {
    return {
      snapshot: undefined,
      identifiers: [] as ReturnType<typeof extractIdentifiersFromCompactionInput>,
      augmentedInstructions: combineCompactionInstructions(baseCustomInstructions, ""),
    };
  }
  const snapshot = extractBranchActiveWorkSnapshot(branchEntries, prep.previousSummary);
  const identifiers = extractIdentifiersFromCompactionInput({
    messagesToSummarize: prep.messagesToSummarize ?? [],
    turnPrefixMessages: prep.turnPrefixMessages ?? [],
    previousSummary: prep.previousSummary,
    priorHardFacts: snapshot.priorHardFacts,
  });
  const checklist = buildIdentifierChecklistPrompt(identifiers);
  return {
    snapshot,
    identifiers,
    augmentedInstructions: combineCompactionInstructions(baseCustomInstructions, checklist),
  };
}

async function runAnchoredCompaction(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  effective: TeaEffectiveConfig,
  typed: CompactionBeforeEventLike,
  branchEntries: readonly unknown[],
): Promise<{ compaction: CompactionResult } | { cancel: true } | undefined> {
  if (typed.signal?.aborted) return { cancel: true };
  const prep = typed.preparation;
  const msgCount = (prep?.messagesToSummarize?.length ?? 0) + (prep?.turnPrefixMessages?.length ?? 0);
  if (!prep || msgCount === 0) return undefined;

  const target = resolveSummarizationTarget(ctx, pi, effective);
  if (!target) return undefined;

  const cfg = effective.compactionCache;
  const { snapshot, identifiers, augmentedInstructions } = prepareAnchoredInputs(cfg, prep, branchEntries, typed.customInstructions);
  const registry = ctx.modelRegistry;
  const streamFn: CompactStreamFnParam = (model, context, options) => registry.streamSimple(model, context, options);
  const mergedPrep = { ...prep, fileOps: mergePriorHookCompactionFileOps(prep.fileOps, branchEntries) };

  try {
    const result = await compact(
      mergedPrep,
      target.model,
      undefined,
      undefined,
      augmentedInstructions,
      typed.signal,
      target.thinkingLevel,
      streamFn,
      undefined,
      resolveCompactionRetryPolicy(pi),
    );
    if (typed.signal?.aborted) return { cancel: true };
    const summary = finalizeAnchoredSummary({
      summary: result.summary,
      cfg,
      prep,
      snapshot,
      identifiers,
      teaHome: resolveTeaHome(env),
      sessionId: resolveCompactionSessionId(ctx),
    });
    return { compaction: { ...result, summary } };
  } catch (err) {
    // Never rethrow after compact() ran: Pi's ExtensionRunner catches errors and falls through to
    // _runDefaultCompaction(), which would issue a duplicate LLM call and retry loop.
    if (!typed.signal?.aborted && ctx.hasUI) {
      ctx.ui.notify(`Compaction failed: ${formatSafeCompactionError(err)}`, "error");
    }
    return { cancel: true };
  }
}

async function handleBeforeCompact(
  runtime: CompactionCacheRuntime,
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv,
  event: unknown,
  ctx: ExtensionContext,
): Promise<{ cancel: true } | { compaction: CompactionResult } | undefined> {
  const effective = readEffectiveConfig(ctx, env);
  const cfg = effective.compactionCache;
  const typed = event as CompactionBeforeEventLike | undefined;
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
  return runAnchoredCompaction(pi, ctx, env, effective, typed, branchEntries);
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
  const keptMessages = extractKeptCompactionMessages(
    branchEntries,
    compactionEntry.firstKeptEntryId,
    compactionEntry.id,
  );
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

  if (!cfg.toolOutputClearing) {
    runtime.activeWatermark = undefined;
    return;
  }
  updateWatermarkAfterCompact(runtime, pi, ctx, branchEntries, physical, typed?.compactionEntry);
}

/**
 * Compaction cache & anti-amnesia optimizations layered over Pi's native compaction lifecycle:
 * 1. Monotonic watermark clearing of older kept tool outputs on compaction boundaries.
 * 2. Convergence circuit breaker + hysteresis re-arm for repeated threshold auto-compactions.
 * 3. Deterministic `<identifiers>` preservation & bounded `## Active Work` anchor injection.
 */
export function registerCompactionCacheExtension(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const runtime: CompactionCacheRuntime = {
    activeWatermark: undefined,
    thrashState: createIdleCompactionThrashState(),
  };

  const resyncFromBranch = (ctx: ExtensionContext): void => {
    runtime.activeWatermark = readLatestCompactionWatermark(getSessionBranchEntries(ctx));
    runtime.thrashState = createIdleCompactionThrashState();
  };

  pi.on("session_start", (_event, ctx) => resyncFromBranch(ctx));
  pi.on("session_tree", (_event, ctx) => resyncFromBranch(ctx));
  pi.on("session_shutdown", () => {
    runtime.activeWatermark = undefined;
    runtime.thrashState = createIdleCompactionThrashState();
  });
  pi.on("turn_end", (event, ctx) => handleTurnEnd(runtime, pi, env, event, ctx));
  pi.on("session_before_compact", (event, ctx) => handleBeforeCompact(runtime, pi, env, event, ctx));
  pi.on("session_compact", (event, ctx) => handleSessionCompact(runtime, pi, env, event, ctx));
  pi.on("context", (event, ctx) => {
    if (!runtime.activeWatermark || !readCompactionCacheConfig(ctx, env).toolOutputClearing) return undefined;
    const { messages, clearedCount } = applyMonotonicToolOutputClearing(event.messages, runtime.activeWatermark);
    return clearedCount > 0 ? { messages } : undefined;
  });
}
