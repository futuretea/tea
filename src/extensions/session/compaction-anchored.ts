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
import {
  buildIdentifierChecklistPrompt,
  extractIdentifiersFromCompactionInput,
} from "../../core/config/compaction/identifiers.js";
import {
  extractCompactedRealUserMessages,
  renderPreservedUserMessagesBlock,
  selectHeadTailUserMessages,
} from "../../core/config/compaction/preserved-user-messages.js";
import { runCompactionWithProgressiveRetry } from "../../core/config/compaction/retry-budget.js";
import {
  type WireTranscriptSnapshot,
  buildSamePrefixCorrectionMessages,
  buildSamePrefixStreamCallOptions,
  classifySamePrefixResponse,
  resolveSamePrefixPlan,
} from "../../core/config/compaction/same-prefix.js";
import {
  type CompactionModelLike,
  type SnapshotAssistantResponseLike,
  type SnapshotRetryPolicyLike,
  boundToolCallArgumentsForSerialization,
  buildSnapshotCompactionPrompt,
  buildSnapshotStreamContext,
  buildStandaloneStreamCallOptions,
  stripMechanicalCompactionBlocks,
  validateStandaloneSnapshotResponse,
} from "../../core/config/compaction/snapshot-prompt.js";
import { captureWorkspaceGitSnapshot } from "../../core/config/compaction/workspace-git-snapshot.js";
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

function resolveCompactionRetryPolicy(pi: ExtensionAPI): SnapshotRetryPolicyLike | undefined {
  try {
    const raw = typeof pi.getSettings === "function" ? pi.getSettings().retry : undefined;
    return raw && typeof raw === "object" ? (raw as SnapshotRetryPolicyLike) : undefined;
  } catch (err) {
    void err;
    return undefined;
  }
}

function resolveSummarizationTarget(
  ctx: ExtensionContext,
  pi: ExtensionAPI,
  effective: TeaEffectiveConfig,
): { model: CompactModelParam; thinkingLevel: CompactThinkingParam; isDirectPhysical: boolean } | undefined {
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
      isDirectPhysical: false,
    };
  }

  if (isVirtualModelLike(active)) return undefined;
  const thinkingLevel = typeof pi.getThinkingLevel === "function" ? pi.getThinkingLevel() : undefined;
  return {
    model: active as CompactModelParam,
    thinkingLevel: thinkingLevel as CompactThinkingParam,
    isDirectPhysical: true,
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

function finalizeAnchoredSummary(args: {
  summary: string;
  cfg: CompactionCacheConfig;
  prep: CompactPreparationParam;
  branchEntries: readonly unknown[];
  snapshot: ReturnType<typeof extractBranchActiveWorkSnapshot> | undefined;
  identifiers: ReturnType<typeof extractIdentifiersFromCompactionInput>;
  contextWindow: number | undefined;
  cwd: string;
  env: NodeJS.ProcessEnv;
  teaHome: string;
  sessionId: string;
}): string {
  // Strip any echoed mechanical blocks before anchoring so spoofed/stale tags never survive.
  const cleanedSummary = stripMechanicalCompactionBlocks(args.summary);
  let anchored = cleanedSummary;
  if (args.cfg.preserveActiveWork && args.snapshot) {
    const workspaceGit = captureWorkspaceGitSnapshot(args.cwd, args.env);
    const snapshotWithGit = workspaceGit ? { ...args.snapshot, workspaceGit } : args.snapshot;
    const compactedUsers = extractCompactedRealUserMessages(args.branchEntries, args.prep.firstKeptEntryId);
    const preservedUserMessagesBlock = renderPreservedUserMessagesBlock(
      selectHeadTailUserMessages(compactedUsers, { contextWindow: args.contextWindow }),
    );
    anchored = applyActiveWorkAnchor(cleanedSummary, {
      snapshot: snapshotWithGit,
      identifiers: args.identifiers,
      previousSummary: args.prep.previousSummary,
      preservedUserMessagesBlock,
    });
  }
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
  const response = (await stream.result()) as SnapshotAssistantResponseLike;
  const validated = validateStandaloneSnapshotResponse(response, args.signal, args.model.contextWindow);
  return { summary: validated.summary, usage: validated.usage as CompactionResult["usage"] };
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
  readonly retryPolicy: SnapshotRetryPolicyLike | undefined;
}): Promise<{ summary: string; usage: CompactionResult["usage"] }> {
  const firstAttemptOptions = buildStandaloneStreamCallOptions({
    model: args.target.model as CompactionModelLike,
    thinkingLevel: args.target.thinkingLevel,
    signal: args.signal,
    sessionId: args.sessionId,
    retryPolicy: args.retryPolicy,
  }) as StreamSimpleOptionsParam;
  // Disable inner SDK retries on outer retries so attempts never multiply.
  const retryAttemptOptions = buildStandaloneStreamCallOptions({
    model: args.target.model as CompactionModelLike,
    thinkingLevel: args.target.thinkingLevel,
    signal: args.signal,
    sessionId: args.sessionId,
    retryPolicy: { ...args.retryPolicy, enabled: false, maxRetries: 0 },
  }) as StreamSimpleOptionsParam;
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

class SamePrefixAbortError extends Error {
  constructor() {
    super("Compaction aborted");
    this.name = "SamePrefixAbortError";
  }
}

async function trySamePrefixCompaction(args: {
  readonly ctx: ExtensionContext;
  readonly prep: CompactPreparationParam;
  readonly target: { model: CompactModelParam; thinkingLevel: CompactThinkingParam; isDirectPhysical: boolean };
  readonly wireSnapshot: WireTranscriptSnapshot | undefined;
  readonly instructions: string | undefined;
  readonly signal: AbortSignal | undefined;
  readonly sessionId: string;
  readonly retryPolicy: SnapshotRetryPolicyLike | undefined;
}): Promise<{ summary: string; usage: CompactionResult["usage"] } | undefined> {
  if (!args.target.isDirectPhysical) return undefined;
  const plan = resolveSamePrefixPlan({
    snapshot: args.wireSnapshot,
    sessionId: args.sessionId,
    modelKey: `${args.target.model.provider}/${args.target.model.id}`,
    modelApi: args.target.model.api,
    thinkingLevel: String(args.target.thinkingLevel ?? "off"),
    contextWindow: args.target.model.contextWindow,
    messagesToSummarize: args.prep.messagesToSummarize ?? [],
    turnPrefixMessages: args.prep.turnPrefixMessages ?? [],
    isSplitTurn: args.prep.isSplitTurn,
    customInstructions: args.instructions,
  });
  if (!plan.ok) return undefined;

  let conversation: unknown[] = [
    ...plan.prefixMessages,
    { role: "user" as const, content: [{ type: "text" as const, text: plan.instructionText }], timestamp: Date.now() },
  ];

  try {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      if (args.signal?.aborted) throw new SamePrefixAbortError();
      const llmMessages = convertToLlm(conversation as Parameters<typeof convertToLlm>[0]);
      const options = buildSamePrefixStreamCallOptions({
        model: args.target.model as CompactionModelLike,
        thinkingLevel: args.target.thinkingLevel,
        signal: args.signal,
        sessionId: args.sessionId,
        retryPolicy: args.retryPolicy,
        isCorrectiveRetry: attempt > 1,
      }) as StreamSimpleOptionsParam;
      const stream = args.ctx.modelRegistry.streamSimple(args.target.model, { messages: llmMessages }, options);
      const response = (await stream.result()) as SnapshotAssistantResponseLike;
      const verdict = classifySamePrefixResponse(response, args.signal, args.target.model.contextWindow);
      if (verdict.kind === "abort") throw new SamePrefixAbortError();
      if (verdict.kind === "ok") {
        return { summary: verdict.summary, usage: verdict.usage as CompactionResult["usage"] };
      }
      if (verdict.kind === "fallback" || attempt === 2) return undefined;
      conversation = [...conversation, ...buildSamePrefixCorrectionMessages(response, verdict.reason)];
    }
    return undefined;
  } catch (err) {
    if (args.signal?.aborted || err instanceof SamePrefixAbortError) throw err;
    // Any non-abort same-prefix error falls back transparently to standalone rolling snapshot.
    return undefined;
  }
}

async function runDualModeSummarization(args: {
  readonly ctx: ExtensionContext;
  readonly prep: CompactPreparationParam;
  readonly initial: InitialSnapshotContent;
  readonly target: { model: CompactModelParam; thinkingLevel: CompactThinkingParam; isDirectPhysical: boolean };
  readonly wireSnapshot: WireTranscriptSnapshot | undefined;
  readonly instructions: string | undefined;
  readonly signal: AbortSignal | undefined;
  readonly sessionId: string;
  readonly retryPolicy: SnapshotRetryPolicyLike | undefined;
}): Promise<{ summary: string; usage: CompactionResult["usage"] }> {
  const samePrefixResult = await trySamePrefixCompaction(args);
  if (samePrefixResult) return samePrefixResult;
  return runSnapshotRetryLoop(args);
}

export async function runAnchoredCompaction(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  effective: TeaEffectiveConfig,
  typed: CompactionBeforeEventLike,
  branchEntries: readonly unknown[],
  wireSnapshot?: WireTranscriptSnapshot,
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
    const result = await runDualModeSummarization({
      ctx,
      prep,
      initial,
      target,
      wireSnapshot,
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
      branchEntries,
      snapshot,
      identifiers,
      contextWindow: target.model.contextWindow,
      cwd: ctx.cwd,
      env,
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
