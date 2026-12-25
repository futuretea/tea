import {
  type CompactionResult,
  type ExtensionAPI,
  type ExtensionContext,
  type FileOperations,
  type compact,
  convertToLlm,
  serializeConversation,
} from "@earendil-works/pi-coding-agent";
import {
  applyActiveWorkAnchor,
  extractBranchActiveWorkSnapshot,
} from "../../core/config/compaction/active-work.js";
import {
  applyCompactionArchiveBlock,
  parseArchiveRefs,
  writeCompactionArchive,
} from "../../core/config/compaction/archive.js";
import { enforceCompactionSummaryBudget } from "../../core/config/compaction/budget-trim.js";
import {
  buildIdentifierChecklistPrompt,
  extractIdentifiersFromCompactionInput,
} from "../../core/config/compaction/identifiers.js";
import { runCompactionWithProgressiveRetry } from "../../core/config/compaction/retry-budget.js";
import {
  type CompactionModelLike,
  boundToolCallArgumentsForSerialization,
  buildSnapshotCompactionPrompt,
  buildSnapshotStreamContext,
  parseSnapshotSummaryText,
  resolveCompactionCallOptions,
  stripMechanicalCompactionBlocks,
} from "../../core/config/compaction/snapshot-prompt.js";
import { resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import {
  isTeaVirtualRouteModel,
  isVirtualModelLike,
  unwrapVirtualRouteTarget,
} from "../../core/config/routing/config.js";
import type { CompactionCacheConfig, TeaEffectiveConfig } from "../../core/config-schema.js";
import { redactHighConfidenceSecrets } from "../../core/guard/secret-redact.js";
import { sanitizeTerminalInlineText } from "../../core/guard/terminal-sanitize.js";

export type CompactPreparationParam = Parameters<typeof compact>[0];
type CompactModelParam = Parameters<typeof compact>[1];
type CompactThinkingParam = Parameters<typeof compact>[6];
type StreamSimpleOptionsParam = Parameters<ExtensionContext["modelRegistry"]["streamSimple"]>[2];

export interface CompactionBeforeEventLike {
  readonly reason?: "manual" | "threshold" | "overflow";
  readonly preparation?: CompactPreparationParam;
  readonly branchEntries?: readonly unknown[];
  readonly customInstructions?: string;
  readonly signal?: AbortSignal;
}

interface RetrySettingsLike {
  readonly enabled?: boolean;
  readonly maxRetries?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
}

interface StreamAssistantMessageLike {
  readonly stopReason?: string;
  readonly errorMessage?: string;
  readonly content?: readonly unknown[];
  readonly usage?: CompactionResult["usage"];
}

function resolveCompactionRetryPolicy(pi: ExtensionAPI): RetrySettingsLike | undefined {
  try {
    const raw = typeof pi.getSettings === "function" ? pi.getSettings().retry : undefined;
    return raw && typeof raw === "object" ? (raw as RetrySettingsLike) : undefined;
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

function computeCurrentRoundFileLists(fileOps: FileOperations | undefined): {
  readFiles: string[];
  modifiedFiles: string[];
} {
  if (!fileOps) return { readFiles: [], modifiedFiles: [] };
  const modified = new Set<string>([...fileOps.edited, ...fileOps.written]);
  const readFiles = [...fileOps.read].filter((f) => !modified.has(f)).sort();
  const modifiedFiles = [...modified].sort();
  return { readFiles, modifiedFiles };
}

function serializePreboundedMessages(messages: readonly unknown[] | undefined): string {
  if (!messages || messages.length === 0) return "";
  const llmMessages = convertToLlm(messages as Parameters<typeof convertToLlm>[0]);
  return serializeConversation(llmMessages).trim();
}

function extractResponseVisibleText(response: StreamAssistantMessageLike): string {
  if (!Array.isArray(response.content)) return "";
  const parts: string[] = [];
  for (const block of response.content) {
    if (block && typeof block === "object") {
      const rec = block as { type?: unknown; text?: unknown };
      if (rec.type === "text" && typeof rec.text === "string") parts.push(rec.text);
    }
  }
  return parts.join("");
}

function hasToolCallBlock(response: StreamAssistantMessageLike): boolean {
  if (!Array.isArray(response.content)) return false;
  return response.content.some(
    (block) => block !== null && typeof block === "object" && (block as { type?: unknown }).type === "toolCall",
  );
}

function validateSnapshotResponse(
  response: StreamAssistantMessageLike,
  signal: AbortSignal | undefined,
  contextWindow: number | undefined,
): { summary: string; usage: CompactionResult["usage"] } {
  if (signal?.aborted || response.stopReason === "aborted") {
    throw new Error("Compaction aborted");
  }
  if (response.stopReason === "error") {
    throw new Error(`Summarization failed: ${response.errorMessage || "Unknown error"}`);
  }
  if (response.stopReason === "length") {
    throw new Error("Summarization failed: generation hit the token cap and the summary is incomplete");
  }
  if (hasToolCallBlock(response)) {
    throw new Error("Summarization attempted to call a tool");
  }

  const parsed = parseSnapshotSummaryText(extractResponseVisibleText(response));
  if (!parsed.ok) {
    throw new Error(
      parsed.reason === "empty"
        ? "Summarization returned an empty summary"
        : "Summarization returned malformed <summary> tags",
    );
  }
  const cleaned = stripMechanicalCompactionBlocks(parsed.summary);
  if (!cleaned) {
    throw new Error("Summarization returned an empty summary");
  }
  const bounded = enforceCompactionSummaryBudget(cleaned, { contextWindow });
  return { summary: bounded, usage: response.usage };
}

function buildStreamCallOptions(args: {
  readonly model: CompactModelParam;
  readonly thinkingLevel: CompactThinkingParam;
  readonly signal: AbortSignal | undefined;
  readonly sessionId: string;
  readonly retryPolicy: RetrySettingsLike | undefined;
}): StreamSimpleOptionsParam {
  const modelBudget = resolveCompactionCallOptions(
    args.model as CompactionModelLike,
    args.thinkingLevel,
  );
  const opts: Record<string, unknown> = {
    signal: args.signal,
    cacheRetention: "none",
    disableContinuation: true,
    ...(args.sessionId !== "unknown" ? { sessionId: args.sessionId } : {}),
    ...(modelBudget.reasoning ? { reasoning: modelBudget.reasoning } : {}),
    ...(modelBudget.maxTokens !== undefined ? { maxTokens: modelBudget.maxTokens } : {}),
  };
  if (args.retryPolicy) {
    if (args.retryPolicy.enabled === false) {
      opts.maxRetries = 0;
    } else if (typeof args.retryPolicy.maxRetries === "number" && Number.isFinite(args.retryPolicy.maxRetries)) {
      opts.maxRetries = Math.max(0, Math.min(3, Math.floor(args.retryPolicy.maxRetries)));
    }
    if (typeof args.retryPolicy.maxDelayMs === "number" && Number.isFinite(args.retryPolicy.maxDelayMs) && args.retryPolicy.maxDelayMs > 0) {
      opts.maxRetryDelayMs = Math.floor(args.retryPolicy.maxDelayMs);
    }
  }
  return opts as StreamSimpleOptionsParam;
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
  // Strip any echoed mechanical blocks before anchoring so spoofed/stale tags never survive.
  const cleanedSummary = stripMechanicalCompactionBlocks(args.summary);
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
  // Intentionally omit `priorHardFacts` from the LLM `<identifiers>` checklist so handles
  // legitimately dropped by rolling snapshot consolidation do not loop back as zombie facts.
  const identifiers = extractIdentifiersFromCompactionInput({
    messagesToSummarize: prep.messagesToSummarize ?? [],
    turnPrefixMessages: prep.turnPrefixMessages ?? [],
    previousSummary: prep.previousSummary,
  });
  const checklist = buildIdentifierChecklistPrompt(identifiers);
  return {
    snapshot,
    identifiers,
    augmentedInstructions: combineCompactionInstructions(baseCustomInstructions, checklist),
  };
}

async function executeSnapshotStreamAttempt(args: {
  readonly registry: ExtensionContext["modelRegistry"];
  readonly model: CompactModelParam;
  readonly streamOptions: StreamSimpleOptionsParam;
  readonly signal: AbortSignal | undefined;
  readonly conversationText: string;
  readonly turnPrefixText: string;
  readonly previousSummary: string | undefined;
  readonly customInstructions: string | undefined;
}): Promise<{ summary: string; usage: CompactionResult["usage"] }> {
  const { systemPrompt, userPrompt } = buildSnapshotCompactionPrompt({
    conversationText: args.conversationText,
    turnPrefixText: args.turnPrefixText,
    previousSummary: args.previousSummary,
    customInstructions: args.customInstructions,
    contextWindow: args.model.contextWindow,
  });
  const context = buildSnapshotStreamContext({ systemPrompt, userPrompt });
  const stream = args.registry.streamSimple(args.model, context, args.streamOptions);
  const response = (await stream.result()) as StreamAssistantMessageLike;
  return validateSnapshotResponse(response, args.signal, args.model.contextWindow);
}

interface InitialSnapshotContent {
  readonly promptPrep: CompactPreparationParam;
  readonly conversationText: string;
  readonly turnPrefixText: string;
}

function serializeInitialSnapshotContent(prep: CompactPreparationParam): InitialSnapshotContent | undefined {
  // Pre-bound toolCall.arguments once on a copy so shrinkCompactionPreparation measures real
  // prompt sizes without mutating `prep` (raw messages stay intact for disk archiving).
  const promptPrep: CompactPreparationParam = {
    ...prep,
    messagesToSummarize: boundToolCallArgumentsForSerialization(prep.messagesToSummarize ?? []),
    turnPrefixMessages: boundToolCallArgumentsForSerialization(prep.turnPrefixMessages ?? []),
  };
  const conversationText = serializePreboundedMessages(promptPrep.messagesToSummarize);
  const turnPrefixText = promptPrep.isSplitTurn ? serializePreboundedMessages(promptPrep.turnPrefixMessages) : "";
  const previousBody = stripMechanicalCompactionBlocks(promptPrep.previousSummary ?? "");
  if (!conversationText && !turnPrefixText && !previousBody) return undefined;
  return { promptPrep, conversationText, turnPrefixText };
}

function runSnapshotRetryLoop(args: {
  readonly ctx: ExtensionContext;
  readonly initial: InitialSnapshotContent;
  readonly target: { model: CompactModelParam; thinkingLevel: CompactThinkingParam };
  readonly instructions: string | undefined;
  readonly signal: AbortSignal | undefined;
  readonly sessionId: string;
  readonly retryPolicy: RetrySettingsLike | undefined;
}): Promise<{ summary: string; usage: CompactionResult["usage"] }> {
  const firstAttemptOptions = buildStreamCallOptions({
    model: args.target.model,
    thinkingLevel: args.target.thinkingLevel,
    signal: args.signal,
    sessionId: args.sessionId,
    retryPolicy: args.retryPolicy,
  });
  // Disable inner SDK retries on outer retries so attempts never multiply.
  const retryAttemptOptions = buildStreamCallOptions({
    model: args.target.model,
    thinkingLevel: args.target.thinkingLevel,
    signal: args.signal,
    sessionId: args.sessionId,
    retryPolicy: { ...args.retryPolicy, enabled: false, maxRetries: 0 },
  });
  const allowOuterTransientRetry =
    args.retryPolicy?.enabled !== false &&
    args.retryPolicy?.maxRetries !== 0;

  return runCompactionWithProgressiveRetry({
    prep: args.initial.promptPrep,
    customInstructions: args.instructions,
    signal: args.signal,
    allowTransientRetry: allowOuterTransientRetry,
    transientRetryDelayMs: args.retryPolicy?.baseDelayMs,
    invoke: (attemptPrep, attemptInstructions, attempt) => {
      const conversationText = attempt === 1
        ? args.initial.conversationText
        : serializePreboundedMessages(attemptPrep.messagesToSummarize);
      const turnPrefixText = attempt === 1
        ? args.initial.turnPrefixText
        : attemptPrep.isSplitTurn
          ? serializePreboundedMessages(attemptPrep.turnPrefixMessages)
          : "";
      return executeSnapshotStreamAttempt({
        registry: args.ctx.modelRegistry,
        model: args.target.model,
        streamOptions: attempt === 1 ? firstAttemptOptions : retryAttemptOptions,
        signal: args.signal,
        conversationText,
        turnPrefixText,
        previousSummary: attemptPrep.previousSummary,
        customInstructions: attemptInstructions,
      });
    },
  });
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
  if (!prep || msgCount === 0 || !prep.firstKeptEntryId) return undefined;

  const target = resolveSummarizationTarget(ctx, pi, effective);
  const initial = target ? serializeInitialSnapshotContent(prep) : undefined;
  if (!target || !initial) return undefined;

  const cfg = effective.compactionCache;
  const { snapshot, identifiers, augmentedInstructions } = prepareAnchoredInputs(
    cfg,
    prep,
    branchEntries,
    typed.customInstructions,
  );
  const sessionId = resolveCompactionSessionId(ctx);

  try {
    const result = await runSnapshotRetryLoop({
      ctx,
      initial,
      target,
      instructions: augmentedInstructions,
      signal: typed.signal,
      sessionId,
      retryPolicy: resolveCompactionRetryPolicy(pi),
    });
    if (typed.signal?.aborted) return { cancel: true };

    const summary = finalizeAnchoredSummary({
      summary: result.summary,
      cfg,
      prep,
      snapshot,
      identifiers,
      teaHome: resolveTeaHome(env),
      sessionId,
    });
    return {
      compaction: {
        summary,
        firstKeptEntryId: prep.firstKeptEntryId,
        tokensBefore: prep.tokensBefore,
        usage: result.usage,
        details: computeCurrentRoundFileLists(prep.fileOps),
      },
    };
  } catch (err) {
    // Never rethrow after summarization started: Pi's ExtensionRunner catches errors and falls
    // through to _runDefaultCompaction(), which would issue a duplicate LLM call and retry loop.
    if (!typed.signal?.aborted && ctx.hasUI) {
      ctx.ui.notify(`Compaction failed: ${formatSafeCompactionError(err)}`, "error");
    }
    return { cancel: true };
  }
}
