import {
  type CompactionResult,
  type ExtensionAPI,
  type ExtensionContext,
  compact,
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
import { runCompactionWithProgressiveRetry } from "../../core/config/compaction/retry-budget.js";
import {
  isTeaVirtualRouteModel,
  isVirtualModelLike,
  unwrapVirtualRouteTarget,
} from "../../core/config/routing/config.js";
import { resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import type { CompactionCacheConfig, TeaEffectiveConfig } from "../../core/config-schema.js";
import { redactHighConfidenceSecrets } from "../../core/guard/secret-redact.js";
import { sanitizeTerminalInlineText } from "../../core/guard/terminal-sanitize.js";

export type CompactPreparationParam = Parameters<typeof compact>[0];
type CompactModelParam = Parameters<typeof compact>[1];
type CompactThinkingParam = Parameters<typeof compact>[6];
type CompactStreamFnParam = Parameters<typeof compact>[7];
type CompactRetryParam = Parameters<typeof compact>[9];

export interface CompactionBeforeEventLike {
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
    ? applyActiveWorkAnchor(cleanedSummary, {
        snapshot: args.snapshot,
        identifiers: args.identifiers,
        previousSummary: args.prep.previousSummary,
      })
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
  const snapshot = extractBranchActiveWorkSnapshot(branchEntries, prep.previousSummary, {
    messagesToSummarize: prep.messagesToSummarize ?? [],
    turnPrefixMessages: prep.turnPrefixMessages ?? [],
  });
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

export async function runAnchoredCompaction(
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
  const retryPolicy = resolveCompactionRetryPolicy(pi);

  try {
    const result = await runCompactionWithProgressiveRetry({
      prep: mergedPrep,
      customInstructions: augmentedInstructions,
      signal: typed.signal,
      invoke: (attemptPrep, attemptInstructions) =>
        compact(
          attemptPrep,
          target.model,
          undefined,
          undefined,
          attemptInstructions,
          typed.signal,
          target.thinkingLevel,
          streamFn,
          undefined,
          retryPolicy,
        ),
    });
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
