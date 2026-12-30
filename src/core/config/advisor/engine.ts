import type { RouteDefinitionConfig, SubagentEffort } from "../../config-schema.js";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { redactHighConfidenceSecrets } from "../../guard/secret-redact.js";
import type { UsageRecordInput } from "../../guard/session/usage-bridge.js";
import type { RoutingModelRegistryLike } from "../routing/config.js";
import {
  type ModelPrimarySignature,
  areModelTargetsEquivalent,
} from "../routing/team-resolver.js";
import {
  type AdvisorModelDescriptor,
  DEFAULT_ADVISOR_MAX_OUTPUT_TOKENS,
  DEFAULT_ADVISOR_TIMEOUT_MS,
  DEFAULT_SUMMARY_MAX_OUTPUT_TOKENS,
  DEFAULT_SUMMARY_TIMEOUT_MS,
  resolveAdvisorSummaryModel,
  resolveAdvisorTarget,
} from "./config.js";
import {
  type AdvisorContextEntryLike,
  type AdvisorRequestInput,
  type AdvisorSessionStateSnapshot,
  buildAdvisorSummarySystemPrompt,
  buildAdvisorSystemPrompt,
  buildAdvisorUserPrompt,
  packAdvisorContext,
} from "./context.js";

export type AdvisorSummaryMode = "none" | "deterministic" | "llm" | "llm-cached" | "deterministic-fallback";

export interface AdvisorStreamMessageLike {
  readonly stopReason?: string;
  readonly errorMessage?: string;
  readonly content?: unknown;
  readonly usage?: UsageRecordInput["usage"];
}

export interface AdvisorStreamLike {
  result(): Promise<AdvisorStreamMessageLike>;
}

export interface AdvisorModelRegistryLike<TModel extends AdvisorModelDescriptor = AdvisorModelDescriptor>
  extends RoutingModelRegistryLike<TModel> {
  streamSimple(
    model: TModel,
    context: {
      systemPrompt: string;
      messages: Array<{ role: "user"; content: string; timestamp: number }>;
    },
    options?: Record<string, unknown>,
  ): AdvisorStreamLike;
}

export interface AdvisorContextTelemetry {
  readonly packedChars: number;
  readonly budgetChars: number;
  readonly recentTurns: number;
  readonly earlierTurns: number;
  readonly summaryMode: AdvisorSummaryMode;
  readonly summaryModelRef?: string;
  readonly summaryFallbackReason?: string;
  readonly redactedSecretsCount: number;
}

export interface AdvisorConsultationSuccess {
  readonly ok: true;
  readonly advice: string;
  readonly modelRef: string;
  readonly effort?: SubagentEffort;
  readonly durationMs: number;
  readonly usage?: UsageRecordInput["usage"];
  readonly summaryUsage?: {
    readonly modelRef: string;
    readonly usage?: UsageRecordInput["usage"];
  };
  readonly contextStats: AdvisorContextTelemetry;
}

export interface AdvisorConsultationFailure {
  readonly ok: false;
  readonly error: string;
  readonly aborted?: boolean;
  readonly modelRef?: string;
  readonly durationMs: number;
}

export type AdvisorConsultationResult = AdvisorConsultationSuccess | AdvisorConsultationFailure;

export class AdvisorSummaryCache {
  private key: string | null = null;
  private summary = "";

  get(key: string): string | undefined {
    return this.key === key ? this.summary : undefined;
  }

  set(key: string, summary: string): void {
    this.key = key;
    this.summary = summary;
  }

  clear(): void {
    this.key = null;
    this.summary = "";
  }
}

export interface RunAdvisorConsultationArgs<TModel extends AdvisorModelDescriptor = AdvisorModelDescriptor> {
  readonly modelRef: string;
  readonly effort?: SubagentEffort;
  readonly teamFastModelRef?: string;
  readonly maxContextChars: number;
  readonly entries: readonly AdvisorContextEntryLike[];
  readonly request: AdvisorRequestInput;
  readonly sessionState?: AdvisorSessionStateSnapshot;
  readonly sessionModel?: TModel;
  readonly routingRoutes?: readonly RouteDefinitionConfig[];
  readonly avoidModelSignature?: ModelPrimarySignature;
  readonly registry: AdvisorModelRegistryLike<TModel> | undefined;
  readonly summaryCache?: AdvisorSummaryCache;
  readonly signal?: AbortSignal;
  readonly advisorTimeoutMs?: number;
  readonly summaryTimeoutMs?: number;
  readonly onPhase?: (phase: "summarizing" | "consulting", modelRef: string) => void;
}

function sanitizeAdvisorError(raw: string): string {
  const safe = sanitizeTerminalInlineText(redactHighConfidenceSecrets(raw).text);
  return safe || "advisor request failed";
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (part): part is { type: "text"; text: string } =>
        Boolean(part && typeof part === "object" && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string"),
    )
    .map((part) => part.text)
    .join("");
}

function waitForStreamResult(
  stream: AdvisorStreamLike,
  signal: AbortSignal,
  timeoutMessage: string,
): Promise<AdvisorStreamMessageLike> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new Error(timeoutMessage));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error(timeoutMessage));
    signal.addEventListener("abort", onAbort, { once: true });
    stream.result().then(
      (msg) => {
        signal.removeEventListener("abort", onAbort);
        resolve(msg);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function buildAdvisorStreamOptions(
  model: AdvisorModelDescriptor,
  effort: SubagentEffort | undefined,
  signal: AbortSignal,
): Record<string, unknown> {
  const opts: Record<string, unknown> = {
    signal,
    cacheRetention: "short",
    maxRetries: 1,
    disableContinuation: true,
  };
  if (model.reasoning) {
    if (effort && effort !== "off") {
      opts.reasoning = effort;
    }
  } else {
    opts.maxTokens = DEFAULT_ADVISOR_MAX_OUTPUT_TOKENS;
  }
  return opts;
}

function buildSummaryStreamOptions(
  model: AdvisorModelDescriptor,
  signal: AbortSignal,
): Record<string, unknown> {
  return model.reasoning
    ? {
        signal,
        cacheRetention: "none",
        maxRetries: 0,
        disableContinuation: true,
        reasoning: "minimal",
      }
    : {
        signal,
        cacheRetention: "none",
        maxRetries: 0,
        disableContinuation: true,
        maxTokens: DEFAULT_SUMMARY_MAX_OUTPUT_TOKENS,
      };
}

type EarlierSummaryOutcome =
  | {
      readonly ok: true;
      readonly summaryText?: string;
      readonly mode: AdvisorSummaryMode;
      readonly modelRef?: string;
      readonly fallbackReason?: string;
      readonly usage?: UsageRecordInput["usage"];
    }
  | { readonly ok: false; readonly error: string; readonly aborted?: boolean };

async function runSummaryModelCall<TModel extends AdvisorModelDescriptor>(args: {
  readonly summaryModel: TModel;
  readonly summaryModelRef: string;
  readonly cacheKey: string;
  readonly summaryRequest: NonNullable<ReturnType<typeof packAdvisorContext>["summaryRequest"]>;
  readonly registry: AdvisorModelRegistryLike<TModel>;
  readonly summaryCache?: AdvisorSummaryCache;
  readonly signal?: AbortSignal;
  readonly summaryTimeoutMs: number;
}): Promise<EarlierSummaryOutcome> {
  const timeoutSignal = AbortSignal.timeout(args.summaryTimeoutMs);
  const combinedSignal = args.signal ? AbortSignal.any([args.signal, timeoutSignal]) : timeoutSignal;
  try {
    const stream = args.registry.streamSimple(
      args.summaryModel,
      {
        systemPrompt: buildAdvisorSummarySystemPrompt(),
        messages: [
          {
            role: "user",
            content: `Summarize these ${args.summaryRequest.earlierTurnCount} earlier turns concisely:\n\n${args.summaryRequest.inputText}`,
            timestamp: Date.now(),
          },
        ],
      },
      buildSummaryStreamOptions(args.summaryModel, combinedSignal),
    );
    const msg = await waitForStreamResult(stream, combinedSignal, "advisor summary timed out");
    if (args.signal?.aborted) return { ok: false, error: "Advisor consultation aborted.", aborted: true };
    if (msg.stopReason === "error" || msg.stopReason === "aborted") {
      return {
        ok: true,
        mode: "deterministic-fallback",
        modelRef: args.summaryModelRef,
        fallbackReason: sanitizeAdvisorError(msg.errorMessage || msg.stopReason),
        usage: msg.usage,
      };
    }
    const rawSummary = extractMessageText(msg.content).trim();
    if (!rawSummary) {
      return {
        ok: true,
        mode: "deterministic-fallback",
        modelRef: args.summaryModelRef,
        fallbackReason: "empty summary response",
        usage: msg.usage,
      };
    }
    const redacted = redactHighConfidenceSecrets(rawSummary).text;
    const bounded =
      redacted.length > args.summaryRequest.maxOutputChars
        ? `${redacted.slice(0, Math.max(80, args.summaryRequest.maxOutputChars - 1))}…`
        : redacted;
    args.summaryCache?.set(args.cacheKey, bounded);
    return { ok: true, summaryText: bounded, mode: "llm", modelRef: args.summaryModelRef, usage: msg.usage };
  } catch (err) {
    if (args.signal?.aborted) return { ok: false, error: "Advisor consultation aborted.", aborted: true };
    const raw = err instanceof Error ? err.message : String(err);
    return {
      ok: true,
      mode: "deterministic-fallback",
      modelRef: args.summaryModelRef,
      fallbackReason: sanitizeAdvisorError(raw),
    };
  }
}

async function resolveEarlierSummary<TModel extends AdvisorModelDescriptor>(args: {
  readonly summaryRequest: NonNullable<ReturnType<typeof packAdvisorContext>["summaryRequest"]>;
  readonly teamFastModelRef?: string;
  readonly sessionModel?: TModel;
  readonly routingRoutes?: readonly RouteDefinitionConfig[];
  readonly registry: AdvisorModelRegistryLike<TModel>;
  readonly summaryCache?: AdvisorSummaryCache;
  readonly signal?: AbortSignal;
  readonly summaryTimeoutMs: number;
  readonly onPhase?: (phase: "summarizing" | "consulting", modelRef: string) => void;
}): Promise<EarlierSummaryOutcome> {
  const resolved = resolveAdvisorSummaryModel({
    teamFastModelRef: args.teamFastModelRef,
    sessionModel: args.sessionModel,
    routes: args.routingRoutes,
    registry: args.registry,
  });
  if (!resolved.ok) {
    return resolved.configured
      ? { ok: false, error: resolved.error }
      : { ok: true, mode: "deterministic-fallback", fallbackReason: sanitizeAdvisorError(resolved.error) };
  }
  const summaryModelRef = `${resolved.model.provider}/${resolved.model.id}`;
  const cacheKey = `${args.summaryRequest.cutoffKey}|${summaryModelRef}`;
  const cached = args.summaryCache?.get(cacheKey);
  if (cached) {
    const fitted =
      cached.length > args.summaryRequest.maxOutputChars
        ? `${cached.slice(0, Math.max(80, args.summaryRequest.maxOutputChars - 1))}…`
        : cached;
    return { ok: true, summaryText: fitted, mode: "llm-cached", modelRef: summaryModelRef };
  }
  if (args.signal?.aborted) return { ok: false, error: "Advisor consultation aborted.", aborted: true };

  args.onPhase?.("summarizing", summaryModelRef);
  return runSummaryModelCall({
    summaryModel: resolved.model,
    summaryModelRef,
    cacheKey,
    summaryRequest: args.summaryRequest,
    registry: args.registry,
    summaryCache: args.summaryCache,
    signal: args.signal,
    summaryTimeoutMs: args.summaryTimeoutMs,
  });
}

async function executeMainAdvisorStream<TModel extends AdvisorModelDescriptor>(args: {
  readonly advisorModel: TModel;
  readonly advisorModelRef: string;
  readonly effort?: SubagentEffort;
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly registry: AdvisorModelRegistryLike<TModel>;
  readonly signal?: AbortSignal;
  readonly timeoutMs: number;
  readonly startedAt: number;
}): Promise<
  | { readonly ok: true; readonly advice: string; readonly usage?: UsageRecordInput["usage"] }
  | AdvisorConsultationFailure
> {
  const timeoutSignal = AbortSignal.timeout(args.timeoutMs);
  const combinedSignal = args.signal ? AbortSignal.any([args.signal, timeoutSignal]) : timeoutSignal;
  try {
    const stream = args.registry.streamSimple(
      args.advisorModel,
      {
        systemPrompt: args.systemPrompt,
        messages: [{ role: "user", content: args.userPrompt, timestamp: Date.now() }],
      },
      buildAdvisorStreamOptions(args.advisorModel, args.effort, combinedSignal),
    );
    const msg = await waitForStreamResult(stream, combinedSignal, "advisor request timed out");
    if (args.signal?.aborted) {
      return { ok: false, error: "Advisor consultation aborted.", aborted: true, modelRef: args.advisorModelRef, durationMs: Date.now() - args.startedAt };
    }
    if (msg.stopReason === "error" || msg.stopReason === "aborted") {
      return {
        ok: false,
        error: sanitizeAdvisorError(msg.errorMessage || `advisor stopped (${msg.stopReason})`),
        modelRef: args.advisorModelRef,
        durationMs: Date.now() - args.startedAt,
      };
    }
    const advice = extractMessageText(msg.content).trim();
    if (!advice) {
      return { ok: false, error: "Advisor returned an empty response.", modelRef: args.advisorModelRef, durationMs: Date.now() - args.startedAt };
    }
    return { ok: true, advice, usage: msg.usage };
  } catch (err) {
    if (args.signal?.aborted) {
      return { ok: false, error: "Advisor consultation aborted.", aborted: true, modelRef: args.advisorModelRef, durationMs: Date.now() - args.startedAt };
    }
    const raw = err instanceof Error ? err.message : String(err);
    return { ok: false, error: sanitizeAdvisorError(raw), modelRef: args.advisorModelRef, durationMs: Date.now() - args.startedAt };
  }
}

function buildAdvisorSuccessResult(args: {
  readonly advice: string;
  readonly advisorModel: AdvisorModelDescriptor;
  readonly advisorModelRef: string;
  readonly effort?: SubagentEffort;
  readonly startedAt: number;
  readonly usage?: UsageRecordInput["usage"];
  readonly packed: ReturnType<typeof packAdvisorContext>;
  readonly summary: Extract<EarlierSummaryOutcome, { ok: true }>;
}): AdvisorConsultationSuccess {
  const { packed, summary } = args;
  const effectivePackedChars = summary.summaryText
    ? Math.max(0, packed.packedChars - packed.earlierDigest.length + summary.summaryText.length)
    : packed.packedChars;
  return {
    ok: true,
    advice: args.advice,
    modelRef: args.advisorModelRef,
    ...(args.effort && args.advisorModel.reasoning ? { effort: args.effort } : {}),
    durationMs: Date.now() - args.startedAt,
    usage: args.usage,
    ...(summary.usage && summary.modelRef ? { summaryUsage: { modelRef: summary.modelRef, usage: summary.usage } } : {}),
    contextStats: {
      packedChars: effectivePackedChars,
      budgetChars: packed.effectiveBudgetChars,
      recentTurns: packed.recentTurnCount,
      earlierTurns: packed.earlierTurnCount,
      summaryMode: summary.mode,
      ...(summary.modelRef ? { summaryModelRef: summary.modelRef } : {}),
      ...(summary.fallbackReason ? { summaryFallbackReason: summary.fallbackReason } : {}),
      redactedSecretsCount: packed.redactedSecretsCount,
    },
  };
}

interface AdvisorCandidate<TModel extends AdvisorModelDescriptor> {
  readonly model: TModel;
  readonly modelRef: string;
  readonly effort?: SubagentEffort;
}

function buildAdvisorCandidateChain<TModel extends AdvisorModelDescriptor>(
  resolved: Extract<ReturnType<typeof resolveAdvisorTarget<TModel>>, { ok: true }>,
  requestedEffort: SubagentEffort | undefined,
): AdvisorCandidate<TModel>[] {
  if (resolved.kind === "physical") {
    return [{ model: resolved.model, modelRef: resolved.modelRef, effort: requestedEffort }];
  }
  const chain: AdvisorCandidate<TModel>[] = [
    { model: resolved.primaryModel, modelRef: resolved.primaryModelRef, effort: resolved.primaryEffort },
  ];
  for (const fb of resolved.fallbackModels) {
    chain.push({
      model: fb,
      modelRef: `${fb.provider}/${fb.id}`,
      effort: resolved.primaryEffort,
    });
  }
  return chain;
}

function isCandidateSameAsAvoided<TModel extends AdvisorModelDescriptor>(
  candidate: AdvisorCandidate<TModel>,
  avoid: ModelPrimarySignature | undefined,
): boolean {
  if (!avoid) return false;
  const sig: ModelPrimarySignature = {
    modelRef: candidate.modelRef,
    ...(candidate.model.reasoning === false ? { effort: "off" } : candidate.effort ? { effort: candidate.effort } : {}),
  };
  return areModelTargetsEquivalent(sig, avoid);
}

function resolveAdvisorCandidateChain<TModel extends AdvisorModelDescriptor>(
  args: RunAdvisorConsultationArgs<TModel>,
  startedAt: number,
):
  | { readonly ok: true; readonly candidates: readonly AdvisorCandidate<TModel>[] }
  | { readonly ok: false; readonly failure: AdvisorConsultationFailure } {
  const resolvedAdvisor = resolveAdvisorTarget({
    modelRef: args.modelRef, effort: args.effort, routes: args.routingRoutes, registry: args.registry, label: "Advisor",
  });
  if (!resolvedAdvisor.ok) return { ok: false, failure: { ok: false, error: resolvedAdvisor.error, durationMs: Date.now() - startedAt } };
  if (args.teamFastModelRef?.trim()) {
    const resolvedFast = resolveAdvisorSummaryModel({
      teamFastModelRef: args.teamFastModelRef, routes: args.routingRoutes, registry: args.registry,
    });
    if (!resolvedFast.ok && resolvedFast.configured) {
      return { ok: false, failure: { ok: false, error: resolvedFast.error, durationMs: Date.now() - startedAt } };
    }
  }
  const allCandidates = buildAdvisorCandidateChain(resolvedAdvisor, args.effort);
  const candidates = args.avoidModelSignature
    ? allCandidates.filter((c) => !isCandidateSameAsAvoided(c, args.avoidModelSignature))
    : allCandidates;
  if (candidates.length === 0) {
    return {
      ok: false,
      failure: {
        ok: false,
        error: "Advisor consultation skipped: active execution model matches the advisor model.",
        modelRef: allCandidates[0]?.modelRef,
        durationMs: Date.now() - startedAt,
      },
    };
  }
  return { ok: true, candidates };
}

async function runAdvisorCandidateChain<TModel extends AdvisorModelDescriptor>(params: {
  readonly candidates: readonly AdvisorCandidate<TModel>[];
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly packed: ReturnType<typeof packAdvisorContext>;
  readonly summary: Extract<EarlierSummaryOutcome, { readonly ok: true }>;
  readonly args: RunAdvisorConsultationArgs<TModel>;
  readonly startedAt: number;
}): Promise<AdvisorConsultationResult> {
  const { candidates, systemPrompt, userPrompt, packed, summary, args, startedAt } = params;
  let lastFailure: AdvisorConsultationFailure | undefined;
  for (const candidate of candidates) {
    args.onPhase?.("consulting", candidate.modelRef);
    const mainOut = await executeMainAdvisorStream({
      advisorModel: candidate.model, advisorModelRef: candidate.modelRef, effort: candidate.effort,
      systemPrompt, userPrompt, registry: args.registry!, signal: args.signal,
      timeoutMs: args.advisorTimeoutMs ?? DEFAULT_ADVISOR_TIMEOUT_MS, startedAt,
    });
    if (mainOut.ok) {
      return buildAdvisorSuccessResult({
        advice: mainOut.advice, advisorModel: candidate.model, advisorModelRef: candidate.modelRef,
        effort: candidate.effort, startedAt, usage: mainOut.usage, packed, summary,
      });
    }
    lastFailure = mainOut;
    if (mainOut.aborted || args.signal?.aborted) return mainOut;
  }
  return lastFailure ?? { ok: false, error: "Advisor request failed.", durationMs: Date.now() - startedAt };
}

export async function runAdvisorConsultation<TModel extends AdvisorModelDescriptor = AdvisorModelDescriptor>(
  args: RunAdvisorConsultationArgs<TModel>,
): Promise<AdvisorConsultationResult> {
  const startedAt = Date.now();
  if (args.signal?.aborted) return { ok: false, error: "Advisor consultation aborted.", aborted: true, durationMs: 0 };
  const question = args.request.question.trim();
  if (!question) return { ok: false, error: "Advisor question must not be empty.", durationMs: 0 };
  if (!args.registry) return { ok: false, error: "Cannot consult advisor: model registry is unavailable.", durationMs: 0 };

  const chainRes = resolveAdvisorCandidateChain(args, startedAt);
  if (!chainRes.ok) return chainRes.failure;
  const primaryCandidate = chainRes.candidates[0]!;
  const packed = packAdvisorContext({
    entries: args.entries, request: { ...args.request, question }, sessionState: args.sessionState,
    maxContextChars: args.maxContextChars, advisorContextWindow: primaryCandidate.model.contextWindow,
  });

  const summary: EarlierSummaryOutcome = packed.summaryRequest
    ? await resolveEarlierSummary({
        summaryRequest: packed.summaryRequest, teamFastModelRef: args.teamFastModelRef, sessionModel: args.sessionModel,
        routingRoutes: args.routingRoutes, registry: args.registry, summaryCache: args.summaryCache,
        signal: args.signal, summaryTimeoutMs: args.summaryTimeoutMs ?? DEFAULT_SUMMARY_TIMEOUT_MS, onPhase: args.onPhase,
      })
    : { ok: true, mode: packed.earlierTurnCount > 0 ? "deterministic" : "none" };
  if (!summary.ok) {
    return { ok: false, error: summary.error, aborted: summary.aborted, modelRef: primaryCandidate.modelRef, durationMs: Date.now() - startedAt };
  }
  if (args.signal?.aborted) {
    return { ok: false, error: "Advisor consultation aborted.", aborted: true, modelRef: primaryCandidate.modelRef, durationMs: Date.now() - startedAt };
  }

  return await runAdvisorCandidateChain({
    candidates: chainRes.candidates,
    systemPrompt: buildAdvisorSystemPrompt(args.request.situation, args.request.manual),
    userPrompt: buildAdvisorUserPrompt(packed, summary.summaryText),
    packed, summary, args, startedAt,
  });
}
