import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import { resolveLocalConfigPath, resolveSharedConfigPath, resolveTeaHome } from "../../../core/config-layers.js";
import { type SubagentEffort, VALID_SUBAGENT_EFFORTS } from "../../../core/config-schema.js";
import {
  type AdvisorModelDescriptor,
  persistAdvisorConfig,
  resolveAdvisorModel,
} from "../../../core/config/advisor/config.js";
import {
  type AdvisorModelRegistryLike,
  runAdvisorConsultation,
} from "../../../core/config/advisor/engine.js";
import {
  type AdvisorCardDetails,
  formatAdvisorStatusText,
  renderAdvisorResultLines,
} from "../../../core/config/advisor/render.js";
import { sanitizeTerminalInlineText, sanitizeTerminalMultilineText } from "../../../core/guard/terminal-sanitize.js";
import { redactHighConfidenceSecrets } from "../../../core/guardrails.js";
import { makeToggleableLinesComponent } from "../../../core/tui/action-hint.js";
import { truncateAnsiToWidth } from "../../../core/tui/turn-telemetry.js";
import { type FooterThemeAdapter, measureVisibleWidth } from "../../../core/tui/tui-primitives.js";
import { isInteractiveTuiMode } from "../../session/branch-state.js";
import {
  loadModelGroupsSafe,
  pickSubagentModelWithEffortCascade,
  promptSubagentSaveTarget,
  resolveSubagentModelEfforts,
} from "../../subagent/subagent-model-cascade.js";
import {
  ADVISOR_MANUAL_MESSAGE_TYPE,
  type AdvisorSessionRuntime,
  type EffectiveAdvisorState,
  collectAdvisorSessionState,
  readAdvisorContextEntries,
  recordAdvisorUsageAndStats,
  resolveEffectiveAdvisorState,
  syncAdvisorUiStatus,
  updateSessionAdvisorOverride,
} from "./state.js";

const ADVISOR_USAGE =
  "Usage: /advisor [on | off | status | reset | ask <question> | cancel | help | <provider/model> [effort]]";

const ADVISOR_SUBCOMMANDS = [
  { value: "on", label: "on", description: "Enable autonomous Model Advisor on this branch" },
  { value: "off", label: "off", description: "Disable autonomous Model Advisor on this branch" },
  { value: "status", label: "status", description: "Show Advisor configuration and session usage" },
  { value: "ask ", label: "ask <question>", description: "Manually consult the Advisor model once" },
  { value: "cancel", label: "cancel", description: "Cancel an in-flight /advisor ask consultation" },
  { value: "reset", label: "reset", description: "Reset branch overrides back to tea.config.json/tea.local.json" },
  { value: "help", label: "help", description: "Show /advisor usage" },
] as const;

const VALID_EFFORT_SET = new Set<string>(VALID_SUBAGENT_EFFORTS);

function safeNotify(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error" = "info"): void {
  try {
    const clean = sanitizeTerminalMultilineText(redactHighConfidenceSecrets(message).text);
    (ctx.ui as { notify?: (msg: string, lvl?: "info" | "warning" | "error") => void } | undefined)?.notify?.(clean, level);
  } catch (err) {
    void err;
  }
}

function buildStatusSnapshot(state: EffectiveAdvisorState, runtime: AdvisorSessionRuntime) {
  return {
    enabled: state.enabled,
    modelRef: state.model,
    effort: state.effort,
    summaryModelRef: state.summaryModel,
    maxContextChars: state.maxContextChars,
    maxCallsPerTurn: state.maxCallsPerTurn,
    source: state.source,
    sessionCalls: runtime.sessionCalls,
    manualCalls: runtime.manualCalls,
    totalInputTokens: runtime.totalInputTokens,
    totalOutputTokens: runtime.totalOutputTokens,
    totalCostUsd: runtime.totalCostUsd,
  };
}

function maybeWarnSameAsMainModel(
  ctx: ExtensionContext,
  advisorModelRef: string,
  advisorEffort: SubagentEffort | undefined,
): void {
  const main = ctx.model as { provider?: unknown; id?: unknown } | undefined;
  if (typeof main?.provider !== "string" || typeof main?.id !== "string") return;
  const mainRef = `${main.provider}/${main.id}`;
  if (mainRef.toLowerCase() !== advisorModelRef.toLowerCase()) return;
  const sessionThinking = (ctx as { thinkingLevel?: unknown }).thinkingLevel;
  if (!advisorEffort || (typeof sessionThinking === "string" && sessionThinking.toLowerCase() === advisorEffort.toLowerCase())) {
    safeNotify(
      ctx,
      `Note: advisor model (${advisorModelRef}) matches your current main model and effort. Consider pairing a stronger or different-provider model (or higher effort).`,
      "warning",
    );
  }
}

export function getAdvisorArgumentCompletions(prefix: string) {
  if (prefix.trimStart().toLowerCase().startsWith("ask ")) return null;
  const normalized = prefix.trimStart().toLowerCase();
  const matched = ADVISOR_SUBCOMMANDS.filter((c) => c.value.trim().startsWith(normalized));
  return matched.length > 0 ? matched.map((c) => ({ ...c })) : null;
}

async function maybePersistInteractiveUpdate(args: {
  ctx: ExtensionContext;
  env: NodeJS.ProcessEnv;
  runtime: AdvisorSessionRuntime;
  epoch: number;
  signal: AbortSignal;
  update: { enabled: boolean; model?: string; effort?: SubagentEffort | null };
  sessionSummary: string;
  savedPrefix: string;
}): Promise<void> {
  const { ctx, env, runtime, epoch, signal, update, sessionSummary, savedPrefix } = args;
  const saveChoice = await promptSubagentSaveTarget(ctx.ui as never, env, signal);
  if (runtime.sessionEpoch !== epoch || signal.aborted) return;
  if (saveChoice.cancelled || !saveChoice.saveTarget) {
    safeNotify(ctx, sessionSummary, "info");
    return;
  }
  const teaHome = resolveTeaHome(env);
  const targetPath =
    saveChoice.saveTarget === "shared" ? resolveSharedConfigPath(teaHome, env) : resolveLocalConfigPath(teaHome);
  const saved = await persistAdvisorConfig(targetPath, saveChoice.saveTarget, update);
  if (runtime.sessionEpoch !== epoch || signal.aborted) return;
  if (!saved.ok) {
    safeNotify(ctx, `${sessionSummary} Failed to save: ${saved.error}`, "warning");
    return;
  }
  safeNotify(ctx, `${savedPrefix} and saved to ${saved.configPath}.`, "info");
}

function resolveModelSupportsReasoning(ctx: ExtensionContext, modelRef: string): boolean {
  const resolved = resolveAdvisorModel(
    modelRef,
    ctx.modelRegistry as unknown as AdvisorModelRegistryLike | undefined,
    "Advisor",
  );
  if (!resolved.ok) return true;
  return resolveSubagentModelEfforts(resolved.model).length > 1;
}

async function applyInteractivePickerSelection(args: {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  env: NodeJS.ProcessEnv;
  runtime: AdvisorSessionRuntime;
  epoch: number;
  signal: AbortSignal;
  state: EffectiveAdvisorState;
  modelRef: string;
  pickedEffort?: SubagentEffort;
  skipSavePrompt?: boolean;
}): Promise<void> {
  const { pi, ctx, env, runtime, epoch, signal, state, modelRef, pickedEffort, skipSavePrompt } = args;
  const supportsReasoning = resolveModelSupportsReasoning(ctx, modelRef);
  const effort: SubagentEffort | null | undefined = supportsReasoning ? (pickedEffort ?? state.effort) : null;
  const displayEffort = typeof effort === "string" ? effort : undefined;
  const label = `${modelRef}${displayEffort ? ` (${displayEffort})` : ""}`;
  updateSessionAdvisorOverride(pi, ctx, {
    enabled: true,
    model: modelRef,
    ...(effort !== undefined ? { effort } : {}),
  });
  syncAdvisorUiStatus(ctx, resolveEffectiveAdvisorState(ctx, env));
  maybeWarnSameAsMainModel(ctx, modelRef, displayEffort);

  if (skipSavePrompt) {
    safeNotify(ctx, `Advisor enabled for this branch: ${label}.`, "info");
    return;
  }
  await maybePersistInteractiveUpdate({
    ctx,
    env,
    runtime,
    epoch,
    signal,
    update: { enabled: true, model: modelRef, ...(effort !== undefined ? { effort } : {}) },
    sessionSummary: `Advisor enabled for this branch: ${label}.`,
    savedPrefix: `Advisor set to ${label}`,
  });
}

async function handleInteractiveAdvisorPicker(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  runtime: AdvisorSessionRuntime,
): Promise<void> {
  const state = resolveEffectiveAdvisorState(ctx, env);
  if (!isInteractiveTuiMode(ctx)) {
    safeNotify(ctx, `${formatAdvisorStatusText(buildStatusSnapshot(state, runtime))}\n${ADVISOR_USAGE}`, "info");
    return;
  }

  runtime.pickerAbort?.abort();
  const pickerController = new AbortController();
  runtime.pickerAbort = pickerController;
  const epoch = runtime.sessionEpoch;
  try {
    const picked = await pickSubagentModelWithEffortCascade({
      ctx,
      title: "Select Advisor Model",
      targetLabel: "advisor",
      customGroups: loadModelGroupsSafe(ctx.cwd, env),
      currentModelRef: state.model,
      currentEffort: state.effort,
      clearLabel: "(disable advisor)",
      signal: pickerController.signal,
      env,
    });
    if (runtime.sessionEpoch !== epoch || pickerController.signal.aborted) return;
    if (picked.kind === "cancel") return;
    if (picked.kind === "no_models") {
      safeNotify(ctx, "No authenticated physical models found in model registry.", "warning");
      return;
    }

    if (picked.kind === "clear") {
      updateSessionAdvisorOverride(pi, ctx, { enabled: false });
      syncAdvisorUiStatus(ctx, resolveEffectiveAdvisorState(ctx, env));
      await maybePersistInteractiveUpdate({
        ctx,
        env,
        runtime,
        epoch,
        signal: pickerController.signal,
        update: { enabled: false },
        sessionSummary: "Advisor disabled for this branch.",
        savedPrefix: "Advisor disabled",
      });
      return;
    }

    await applyInteractivePickerSelection({
      pi,
      ctx,
      env,
      runtime,
      epoch,
      signal: pickerController.signal,
      state,
      modelRef: picked.modelRef,
      pickedEffort: picked.effort,
      skipSavePrompt: picked.skipSavePrompt,
    });
  } finally {
    if (runtime.pickerAbort === pickerController) runtime.pickerAbort = null;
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
    safeNotify(ctx, `[advisor ${details.modelRef ?? ""}]\n${advice}`, "info");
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

async function handleManualAdvisorAsk(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  runtime: AdvisorSessionRuntime,
  question: string,
): Promise<void> {
  if (ctx.signal?.aborted) return;
  const trimmed = question.trim();
  if (!trimmed) { safeNotify(ctx, "Usage: /advisor ask <question>", "warning"); return; }
  if (runtime.manualAbort) { safeNotify(ctx, "A manual /advisor ask consultation is already in progress. Run /advisor cancel to abort it.", "warning"); return; }
  const state = resolveEffectiveAdvisorState(ctx, env);
  if (!state.model) {
    safeNotify(ctx, "No advisor model is configured. Run /advisor <provider/model> or /advisor first.", "warning");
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
    if (!result.ok) { safeNotify(ctx, `[advisor] ${result.error}`, result.aborted ? "info" : "error"); return; }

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

async function handleAdvisorModelArg(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  rawParts: readonly string[],
): Promise<void> {
  const modelArg = rawParts[0] ?? "";
  const effortArg = rawParts[1]?.toLowerCase();
  if (rawParts.length > 2) {
    safeNotify(ctx, ADVISOR_USAGE, "warning");
    return;
  }
  if (effortArg && !VALID_EFFORT_SET.has(effortArg)) {
    safeNotify(ctx, `Invalid effort "${effortArg}". Valid values: ${VALID_SUBAGENT_EFFORTS.join(", ")}.`, "warning");
    return;
  }
  const resolved = resolveAdvisorModel(
    modelArg,
    ctx.modelRegistry as unknown as AdvisorModelRegistryLike | undefined,
    "Advisor",
  );
  if (!resolved.ok) {
    safeNotify(ctx, `[advisor] ${resolved.error}`, "error");
    return;
  }

  const canonicalRef = `${resolved.model.provider}/${resolved.model.id}`;
  const state = resolveEffectiveAdvisorState(ctx, env);
  const supportedEfforts = resolveSubagentModelEfforts(resolved.model);
  const supportsReasoning = supportedEfforts.length > 1;
  if (effortArg && !supportsReasoning) {
    safeNotify(ctx, `Model ${sanitizeTerminalInlineText(canonicalRef)} does not support reasoning effort; ignoring "${effortArg}".`, "warning");
  } else if (effortArg && !supportedEfforts.includes(effortArg as SubagentEffort)) {
    safeNotify(
      ctx,
      `Effort "${effortArg}" is not supported by ${sanitizeTerminalInlineText(canonicalRef)} (supported: ${supportedEfforts.join(", ")}).`,
      "warning",
    );
    return;
  }
  const effortPatch: SubagentEffort | null | undefined = supportsReasoning
    ? (effortArg as SubagentEffort | undefined)
    : null;
  const nextEffort = supportsReasoning
    ? ((effortArg as SubagentEffort | undefined) ?? state.effort)
    : undefined;
  updateSessionAdvisorOverride(pi, ctx, {
    enabled: true,
    model: canonicalRef,
    ...(effortPatch !== undefined ? { effort: effortPatch } : {}),
  });
  syncAdvisorUiStatus(ctx, resolveEffectiveAdvisorState(ctx, env));
  maybeWarnSameAsMainModel(ctx, canonicalRef, nextEffort);
  safeNotify(
    ctx,
    `Advisor enabled on this branch: ${sanitizeTerminalInlineText(canonicalRef)}${nextEffort ? ` (${nextEffort})` : ""}. Run /advisor to save persistently.`,
    "info",
  );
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

const HELP_FLAGS = new Set(["help", "-h", "--help"]);
const NO_ARG_SUBCOMMANDS = new Set(["status", "off", "reset", "cancel"]);

function handleNoArgAdvisorSubcommand(
  head: string,
  parts: readonly string[],
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  runtime: AdvisorSessionRuntime,
): boolean {
  if (HELP_FLAGS.has(head)) {
    safeNotify(ctx, ADVISOR_USAGE, parts.length > 1 ? "warning" : "info");
    return true;
  }
  if (!NO_ARG_SUBCOMMANDS.has(head)) return false;
  if (parts.length > 1) {
    safeNotify(ctx, ADVISOR_USAGE, "warning");
    return true;
  }
  if (head === "status") {
    safeNotify(ctx, formatAdvisorStatusText(buildStatusSnapshot(resolveEffectiveAdvisorState(ctx, env), runtime)), "info");
    return true;
  }
  if (head === "cancel") {
    const active = runtime.manualAbort;
    active?.abort();
    safeNotify(ctx, active ? "Cancelling in-flight /advisor ask consultation…" : "No /advisor ask consultation is currently in progress.", "info");
    return true;
  }
  if (head === "off") {
    updateSessionAdvisorOverride(pi, ctx, { enabled: false });
    syncAdvisorUiStatus(ctx, resolveEffectiveAdvisorState(ctx, env));
    safeNotify(ctx, "Advisor disabled on this branch.", "info");
    return true;
  }
  updateSessionAdvisorOverride(pi, ctx, { reset: true });
  const next = resolveEffectiveAdvisorState(ctx, env);
  syncAdvisorUiStatus(ctx, next);
  safeNotify(ctx, `Advisor reset to config defaults (${next.enabled ? `enabled: ${next.model ?? "unset"}` : "disabled"}).`, "info");
  return true;
}

export function registerAdvisorCommands(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv,
  runtime: AdvisorSessionRuntime,
): void {
  registerAdvisorManualRenderer(pi);

  pi.registerCommand("advisor", {
    description: "Configure or consult Model Advisor: /advisor [on | off | status | reset | ask <question> | cancel | help | <provider/model> [effort]]",
    getArgumentCompletions: getAdvisorArgumentCompletions,
    async handler(args, ctx) {
      const trimmed = args.trim();
      if (!trimmed) {
        await handleInteractiveAdvisorPicker(pi, ctx, env, runtime);
        return;
      }

      const parts = trimmed.split(/\s+/);
      const head = (parts[0] ?? "").toLowerCase();

      if (handleNoArgAdvisorSubcommand(head, parts, pi, ctx, env, runtime)) return;

      if (head === "on") {
        if (parts.length > 1) {
          await handleAdvisorModelArg(pi, ctx, env, parts.slice(1));
          return;
        }
        const current = resolveEffectiveAdvisorState(ctx, env);
        if (!current.model) {
          await handleInteractiveAdvisorPicker(pi, ctx, env, runtime);
          return;
        }
        const resolved = resolveAdvisorModel(
          current.model,
          ctx.modelRegistry as unknown as AdvisorModelRegistryLike | undefined,
          "Advisor",
        );
        if (!resolved.ok) {
          safeNotify(ctx, `[advisor] ${resolved.error}`, "error");
          return;
        }
        updateSessionAdvisorOverride(pi, ctx, { enabled: true });
        syncAdvisorUiStatus(ctx, resolveEffectiveAdvisorState(ctx, env));
        safeNotify(ctx, `Advisor enabled on this branch: ${resolved.model.provider}/${resolved.model.id}.`, "info");
        return;
      }

      if (head === "ask") {
        await handleManualAdvisorAsk(pi, ctx, env, runtime, trimmed.slice(parts[0]!.length).trim());
        return;
      }

      await handleAdvisorModelArg(pi, ctx, env, parts);
    },
  });
}
