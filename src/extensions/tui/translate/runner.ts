import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { RouteDefinitionConfig, TranslateConfig, TranslateStyle } from "../../../core/config-schema.js";
import { recordSubagentUsage } from "../../../core/guard/session/usage-bridge.js";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import type { TranslateHistoryStore } from "../../../core/tui/translate/history.js";
import { type TranslateTargetMode, resolveTranslationDirection } from "../../../core/tui/translate/lang.js";
import { buildTranslateStreamOptions, resolveTranslateModel } from "../../../core/tui/translate/model.js";
import {
  type TranslateInputKind,
  type TranslateMessageLike,
  buildTranslatePrompts,
  isUnsupportedTranslateInput,
  sanitizeTranslateError,
  stripAccidentalTranslationWrapper,
  validateTranslateResult,
} from "../../../core/tui/translate/prompt.js";
import { readSelectedModel } from "../../session/branch-state.js";

export type TranslateRunOutcome =
  | { readonly ok: true; readonly text: string; readonly modelRef: string }
  | { readonly ok: false; readonly aborted: boolean; readonly error: string };

interface StreamEventLike {
  readonly type?: string;
  readonly delta?: string;
}

function createAbortPromise(signal: AbortSignal): { readonly promise: Promise<"aborted">; readonly cleanup: () => void } {
  if (signal.aborted) {
    return { promise: Promise.resolve("aborted"), cleanup: () => {} };
  }
  let onAbort: (() => void) | null = null;
  const promise = new Promise<"aborted">((resolve) => {
    onAbort = () => resolve("aborted");
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return {
    promise,
    cleanup: () => {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    },
  };
}

async function consumeStreamDeltas(args: {
  readonly stream: unknown;
  readonly signal: AbortSignal;
  readonly abortPromise: Promise<"aborted">;
  readonly onDelta?: (partialText: string) => void;
}): Promise<string> {
  const { stream, signal, abortPromise, onDelta } = args;
  const iterFn =
    stream && typeof stream === "object"
      ? (stream as Record<symbol, unknown>)[Symbol.asyncIterator]
      : undefined;
  if (typeof iterFn !== "function") return "";

  let streamed = "";
  const iterator = (stream as AsyncIterable<StreamEventLike>)[Symbol.asyncIterator]();
  try {
    while (!signal.aborted) {
      const raced = await Promise.race([iterator.next(), abortPromise]);
      if (raced === "aborted" || raced.done) break;
      const ev = raced.value;
      if (ev?.type === "text_delta" && typeof ev.delta === "string" && ev.delta) {
        streamed += ev.delta;
        onDelta?.(stripAccidentalTranslationWrapper(streamed));
      }
    }
  } finally {
    if (signal.aborted) {
      void iterator.return?.().catch(() => {});
    }
  }
  return streamed;
}

function finalizeTranslateMessage(
  pi: ExtensionAPI,
  modelRef: string,
  rawMessage: unknown,
  streamedText: string,
): TranslateRunOutcome {
  const msg = rawMessage as TranslateMessageLike & { readonly usage?: unknown };
  if (msg.usage) {
    recordSubagentUsage(
      pi,
      { model: modelRef, usage: msg.usage as Parameters<typeof recordSubagentUsage>[1]["usage"] },
      "translate",
    );
  }
  const verdict = validateTranslateResult(msg, streamedText);
  if (!verdict.ok) {
    return { ok: false, aborted: msg.stopReason === "aborted", error: verdict.reason };
  }
  return { ok: true, text: verdict.text, modelRef };
}

export async function runTranslateStream(args: {
  readonly pi: ExtensionAPI;
  readonly ctx: ExtensionContext;
  readonly model: NonNullable<ExtensionContext["model"]>;
  readonly sourceText: string;
  readonly sourceLangHint: string;
  readonly targetLang: string;
  readonly style: TranslateStyle;
  readonly glossary?: readonly string[];
  readonly kind: TranslateInputKind;
  readonly signal: AbortSignal;
  readonly now: () => number;
  readonly onDelta?: (partialText: string) => void;
}): Promise<TranslateRunOutcome> {
  const { pi, ctx, model, sourceText, sourceLangHint, targetLang, style, glossary, kind, signal, now, onDelta } = args;
  const modelRef = `${model.provider}/${model.id}`;
  if (signal.aborted) return { ok: false, aborted: true, error: "Translation was cancelled." };

  const { systemPrompt, userPrompt } = buildTranslatePrompts({
    sourceText, sourceLangHint, targetLang, style, glossary, kind,
  });

  const abortWait = createAbortPromise(signal);
  try {
    const stream = ctx.modelRegistry.streamSimple(
      model,
      { systemPrompt, messages: [{ role: "user", content: userPrompt, timestamp: now() }] } as Parameters<typeof ctx.modelRegistry.streamSimple>[1],
      buildTranslateStreamOptions(model, sourceText.length, signal) as Parameters<typeof ctx.modelRegistry.streamSimple>[2],
    );
    const resultPromise = stream.result();
    void resultPromise.catch(() => {});

    const streamedText = await consumeStreamDeltas({ stream, signal, abortPromise: abortWait.promise, onDelta });
    if (signal.aborted) return { ok: false, aborted: true, error: "Translation was cancelled." };

    const settled = await Promise.race([
      resultPromise.then((msg) => ({ kind: "msg" as const, msg })),
      abortWait.promise.then(() => ({ kind: "aborted" as const })),
    ]);
    if (settled.kind === "aborted" || signal.aborted) {
      return { ok: false, aborted: true, error: "Translation was cancelled." };
    }
    return finalizeTranslateMessage(pi, modelRef, settled.msg, streamedText);
  } catch (err) {
    if (signal.aborted) return { ok: false, aborted: true, error: "Translation was cancelled." };
    const raw = err instanceof Error ? err.message : String(err);
    return { ok: false, aborted: false, error: sanitizeTranslateError(raw) };
  } finally {
    abortWait.cleanup();
  }
}

export async function runHeadlessTranslationRequest(args: {
  readonly pi: ExtensionAPI;
  readonly ctx: ExtensionContext;
  readonly cfg: TranslateConfig;
  readonly routingRoutes: readonly RouteDefinitionConfig[];
  readonly history: TranslateHistoryStore;
  readonly sourceText: string;
  readonly targetMode: TranslateTargetMode;
  readonly origin: TranslateInputKind;
  readonly timeoutMs: number;
  readonly now: () => number;
}): Promise<void> {
  const { pi, ctx, cfg, routingRoutes, history, sourceText, targetMode, origin, timeoutMs, now } = args;
  const unsupported = isUnsupportedTranslateInput(sourceText, origin);
  if (unsupported) { ctx.ui?.notify?.(unsupported, "warning"); return; }
  const modelRes = resolveTranslateModel({
    configuredModelRef: cfg.model,
    sessionModel: readSelectedModel(ctx),
    registry: ctx.modelRegistry,
    routingRoutes,
  });
  if (!modelRes.ok) { ctx.ui?.notify?.(sanitizeTerminalInlineText(modelRes.error), "error"); return; }
  const dir = resolveTranslationDirection({
    text: sourceText, targetMode, primaryLang: cfg.primaryLang, secondaryLang: cfg.secondaryLang,
  });
  const abort = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; abort.abort(); }, timeoutMs);
  timer.unref?.();
  const combined = ctx.signal ? AbortSignal.any([ctx.signal, abort.signal]) : abort.signal;
  try {
    const outcome = await runTranslateStream({
      pi, ctx, model: modelRes.model, sourceText, sourceLangHint: dir.sourceLang,
      targetLang: dir.targetLang, style: cfg.style, glossary: cfg.glossary,
      kind: origin, signal: combined, now,
    });
    if (!outcome.ok) {
      if (timedOut) ctx.ui?.notify?.("Translation timed out.", "warning");
      else ctx.ui?.notify?.(sanitizeTerminalInlineText(outcome.error), outcome.aborted ? "info" : "error");
      return;
    }
    history.push({
      sourceText, translatedText: outcome.text, sourceLang: dir.sourceLang, targetLang: dir.targetLang,
      style: cfg.style, modelRef: outcome.modelRef, origin, timestamp: now(),
    });
    ctx.ui?.notify?.(outcome.text, "info");
  } finally {
    clearTimeout(timer);
  }
}
