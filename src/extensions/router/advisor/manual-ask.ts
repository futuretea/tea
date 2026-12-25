import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import type { AdvisorModelDescriptor } from "../../../core/config/advisor/config.js";
import {
  type AdvisorModelRegistryLike,
  runAdvisorConsultation,
} from "../../../core/config/advisor/engine.js";
import {
  type AdvisorCardDetails,
  renderAdvisorResultLines,
} from "../../../core/config/advisor/render.js";
import { sanitizeTerminalInlineText, sanitizeTerminalMultilineText } from "../../../core/guard/terminal-sanitize.js";
import { redactHighConfidenceSecrets } from "../../../core/guard/secret-redact.js";
import { makeToggleableLinesComponent } from "../../../core/tui/action-hint.js";
import { type FooterThemeAdapter, measureVisibleWidth, truncateAnsiToWidth } from "../../../core/tui/tui-primitives.js";
import { isInteractiveTuiMode } from "../../session/branch-state.js";
import {
  ADVISOR_MANUAL_MESSAGE_TYPE,
  type AdvisorSessionRuntime,
  collectAdvisorSessionState,
  readAdvisorContextEntries,
  recordAdvisorUsageAndStats,
  resolveEffectiveAdvisorState,
  syncAdvisorUiStatus,
} from "./state.js";

export function safeNotifyAdvisor(
  ctx: ExtensionContext,
  message: string,
  level: "info" | "warning" | "error" = "info",
): void {
  try {
    const clean = sanitizeTerminalMultilineText(redactHighConfidenceSecrets(message).text);
    (ctx.ui as { notify?: (msg: string, lvl?: "info" | "warning" | "error") => void } | undefined)?.notify?.(clean, level);
  } catch (err) {
    void err;
  }
}

function deliverManualAdvisorMessage(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  advice: string,
  details: AdvisorCardDetails,
): void {
  if (typeof pi.sendMessage === "function") {
    pi.sendMessage({ customType: ADVISOR_MANUAL_MESSAGE_TYPE, content: advice, display: true, details }, { triggerTurn: false });
  } else {
    safeNotifyAdvisor(ctx, `[advisor ${details.modelRef ?? ""}]\n${advice}`, "info");
  }
}

function mountManualAskProgressPanel(
  ctx: ExtensionContext,
  modelRef: string,
  controller: AbortController,
): {
  setPhase: (phase: "summarizing" | "consulting") => void;
  close: () => void;
  done: Promise<void>;
} {
  let phase: "summarizing" | "consulting" = "consulting";
  let settled = false;
  let closed = false;
  let requestRender: (() => void) | undefined;
  let finishUi: (() => void) | undefined;

  const close = () => {
    settled = true;
    if (closed) return;
    closed = true;
    finishUi?.();
  };

  if (!isInteractiveTuiMode(ctx) || typeof ctx.ui?.custom !== "function") {
    return { setPhase: (next) => { phase = next; }, close, done: Promise.resolve() };
  }

  const safeModel = sanitizeTerminalInlineText(modelRef);
  const done = Promise.resolve(
    ctx.ui.custom<void>((tui, theme, _kb, resolveDone) => {
      requestRender = () => tui.requestRender();
      const onAbort = () => close();
      finishUi = () => {
        controller.signal.removeEventListener("abort", onAbort);
        resolveDone(undefined);
      };
      if (settled || controller.signal.aborted) {
        closed = true;
        queueMicrotask(() => finishUi?.());
      } else {
        controller.signal.addEventListener("abort", onAbort, { once: true });
      }
      const t = theme as unknown as FooterThemeAdapter;
      return {
        capturesViewportInput: true,
        render(width: number): string[] {
          const safeWidth = Math.max(1, Math.floor(width));
          const verb = phase === "summarizing" ? "Summarizing" : "Consulting";
          const cue = "(Esc cancel)";
          const budgetForModel = safeWidth - measureVisibleWidth(`◇ ${verb} advisor `) - measureVisibleWidth(cue) - 2;
          if (budgetForModel >= 4) {
            const clippedModel = truncateAnsiToWidth(safeModel, budgetForModel);
            const line = `${t.fg("accent", "◇")} ${verb} advisor ${t.fg("text", clippedModel)}… ${t.fg("dim", cue)}`;
            return [truncateAnsiToWidth(line, safeWidth)];
          }
          return [truncateAnsiToWidth(`${t.fg("accent", "◇")} ${t.fg("dim", cue)}`, safeWidth)];
        },
        handleInput(data: string): void {
          if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
            controller.abort();
            close();
          }
        },
        invalidate(): void {},
        dispose(): void {
          controller.signal.removeEventListener("abort", onAbort);
        },
      };
    }),
  ).catch(() => undefined);

  return {
    setPhase: (next) => {
      phase = next;
      requestRender?.();
    },
    close,
    done,
  };
}

export async function handleManualAdvisorAsk(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  runtime: AdvisorSessionRuntime,
  question: string,
): Promise<void> {
  if (ctx.signal?.aborted) return;
  const trimmed = question.trim();
  if (!trimmed) { safeNotifyAdvisor(ctx, "Usage: /advisor ask <question>", "warning"); return; }
  if (runtime.manualAbort) { safeNotifyAdvisor(ctx, "A manual /advisor ask consultation is already in progress. Run /advisor cancel to abort it.", "warning"); return; }
  const state = resolveEffectiveAdvisorState(ctx, env);
  if (!state.model) {
    safeNotifyAdvisor(ctx, "No advisor model is configured. Run /advisor <provider/model> or /advisor first.", "warning");
    return;
  }

  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  ctx.signal?.addEventListener("abort", onParentAbort, { once: true });
  runtime.manualAbort = controller;
  const epoch = runtime.sessionEpoch;
  syncAdvisorUiStatus(ctx, state, "consulting…");
  let progressPanel: ReturnType<typeof mountManualAskProgressPanel> | undefined;

  try {
    progressPanel = mountManualAskProgressPanel(ctx, state.model, controller);
    const result = await runAdvisorConsultation({
      modelRef: state.model,
      effort: state.effort,
      summaryModelRef: state.summaryModel,
      maxContextChars: state.maxContextChars,
      entries: readAdvisorContextEntries(ctx),
      request: { question: trimmed, manual: true },
      sessionState: collectAdvisorSessionState(ctx, env),
      sessionModel: ctx.model as AdvisorModelDescriptor | undefined,
      routingRoutes: state.routingRoutes,
      registry: ctx.modelRegistry as unknown as AdvisorModelRegistryLike | undefined,
      summaryCache: runtime.summaryCache,
      signal: controller.signal,
      onPhase: (phase) => {
        if (runtime.sessionEpoch !== epoch) return;
        progressPanel?.setPhase(phase);
        syncAdvisorUiStatus(ctx, state, phase === "summarizing" ? "summarizing…" : "consulting…");
      },
    });
    progressPanel.close();
    await progressPanel.done;
    if (runtime.sessionEpoch !== epoch) return;
    if (!result.ok) { safeNotifyAdvisor(ctx, `[advisor] ${result.error}`, result.aborted ? "info" : "error"); return; }

    const usageTotals = recordAdvisorUsageAndStats(pi, runtime, result, true);
    deliverManualAdvisorMessage(pi, ctx, result.advice, {
      modelRef: result.modelRef,
      effort: result.effort,
      question: trimmed,
      durationMs: result.durationMs,
      inputTokens: usageTotals.inputTokens,
      outputTokens: usageTotals.outputTokens,
      costUsd: usageTotals.costUsd,
      contextStats: result.contextStats,
      manual: true,
    });
  } finally {
    progressPanel?.close();
    await progressPanel?.done;
    ctx.signal?.removeEventListener("abort", onParentAbort);
    if (runtime.manualAbort === controller) runtime.manualAbort = null;
    if (runtime.sessionEpoch === epoch) syncAdvisorUiStatus(ctx, resolveEffectiveAdvisorState(ctx, env));
  }
}

export function registerAdvisorManualRenderer(pi: ExtensionAPI): void {
  if (typeof pi.registerMessageRenderer !== "function") return;
  pi.registerMessageRenderer(ADVISOR_MANUAL_MESSAGE_TYPE, (message, { expanded }, theme) => {
    const content = typeof message.content === "string" ? message.content : "";
    const details = (message.details ?? undefined) as AdvisorCardDetails | undefined;
    return makeToggleableLinesComponent(expanded, (w, isExpanded) =>
      renderAdvisorResultLines(details, content, isExpanded, w, theme as unknown as FooterThemeAdapter),
    );
  });
}
