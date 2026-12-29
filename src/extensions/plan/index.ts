import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import {
  createPlanId,
  ensureManagedPlanDir,
  readManagedPlanFile,
  resolveManagedPlanFilePath,
} from "../../core/config/plan-store.js";
import { makeCachedLinesComponent } from "../../core/tui/action-hint.js";
import { renderPlanSubmitCallLines, renderPlanSubmitResultLines } from "../../core/tui/plan-panel.js";
import type { FooterThemeAdapter } from "../../core/tui/tui-primitives.js";
import { isInteractiveTuiMode } from "../session/branch-state.js";
import type { TeaInteractionBridge } from "../session/interaction-bridge.js";
import type { TeaTurnOrigin } from "../session/turn-origin.js";
import { openPlanReviewPanel, promptPlanRevisionFeedback, runPlanExportFlow } from "./plan-panel-host.js";
import {
  type PlanBranchState,
  buildPlanApprovalPrompt,
  buildPlanTransitionNotice,
  countPlanningAssistantTurnsSinceLastNotice,
  formatPlanNonTuiReviewText,
  formatPlanOptionsMarkdown,
  isPlanExtensionEnabled,
  normalizePlanSubmitOptions,
  persistSessionPlanState,
  readSessionPlanState,
  resolvePlanApproveOptionArg,
  restoreLastAnnouncedPlanKey,
  syncPlanUiStatus,
} from "./plan-state.js";

const PLAN_SUBCOMMANDS = [
  { value: "start", label: "start", description: "Enter Plan mode (read-only project exploration)" },
  { value: "show", label: "show", description: "Inspect the current plan artifact" },
  { value: "approve", label: "approve", description: "Approve the submitted plan and start implementation" },
  { value: "revise", label: "revise", description: "Request revisions to the submitted plan" },
  { value: "export", label: "export", description: "Export the current plan to a target file path" },
  { value: "status", label: "status", description: "Show current Plan mode phase and artifact path" },
  { value: "exit", label: "exit", description: "Exit Plan mode and restore normal editing" },
  { value: "help", label: "help", description: "Show Plan mode usage and subcommands" },
] as const;

const PLAN_HELP_TOKENS = new Set(["help", "-h", "--help"]);
const PLAN_USAGE =
  "Usage: /plan [start [prompt] | show | approve [1..N] | revise [feedback] | export [path] | status | exit | help | <prompt>]";

const PlanSubmitParams = Type.Object({
  summary: Type.Optional(Type.String({ description: "Optional 1-line summary of the implementation plan shown on the submission card." })),
  options: Type.Optional(
    Type.Array(
      Type.Object({ label: Type.String({ description: "Short approach label." }), description: Type.Optional(Type.String({ description: "Optional tradeoff summary." })) }),
      { minItems: 2, maxItems: 6, description: "Optional mutually exclusive approaches for the user to choose from when approving." },
    ),
  ),
});

interface PlanRuntime {
  sessionEpoch: number;
  activeCloser: (() => void) | null;
  activeReviewAbort: AbortController | null;
  pendingReview: {
    readonly epoch: number;
    readonly planId: string;
    readonly revision: number;
    readonly origin?: TeaTurnOrigin;
  } | null;
  readonly interactionBridge?: TeaInteractionBridge;
}

function cancelActiveReview(runtime: PlanRuntime): void {
  runtime.pendingReview = null;
  const closer = runtime.activeCloser;
  runtime.activeCloser = null;
  closer?.();
  const reviewAbort = runtime.activeReviewAbort;
  runtime.activeReviewAbort = null;
  reviewAbort?.abort();
}

function firstResultText(result: { content: ReadonlyArray<{ type: string; text?: string }> }): string {
  const hit = result.content.find((p) => p.type === "text" && typeof p.text === "string");
  return hit?.text ?? "";
}

function enterPlanningPhase(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  runtime: PlanRuntime,
  prompt?: string,
): { ok: true; state: PlanBranchState; planPath: string } | { ok: false; error: string } {
  const teaHome = resolveTeaHome(env);
  const planId = createPlanId();
  const prepared = ensureManagedPlanDir(teaHome, planId);
  if (!prepared.ok) return prepared;
  cancelActiveReview(runtime);
  const next: PlanBranchState = { phase: "planning", planId, revision: 0 };
  persistSessionPlanState(pi, next);
  syncPlanUiStatus(ctx, next, true);
  if (prompt && typeof pi.sendUserMessage === "function") {
    const expandSkill = prompt.startsWith("/skill:");
    pi.sendUserMessage(prompt, {
      deliverAs: "followUp",
      ...(expandSkill ? { expandPromptTemplates: true } : {}),
    });
  }
  return { ok: true, state: next, planPath: prepared.planPath };
}

function approveSubmittedPlan(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  state: PlanBranchState,
  runtime?: PlanRuntime,
  origin?: TeaTurnOrigin,
  selectedOption?: string,
): boolean {
  if (state.phase !== "reviewing" || !state.planId) {
    ctx.ui?.notify?.("No submitted plan is awaiting approval (call plan_submit first).", "warning");
    return false;
  }
  const teaHome = resolveTeaHome(env);
  const loaded = readManagedPlanFile(teaHome, state.planId);
  if (!loaded.ok) {
    ctx.ui?.notify?.(`Cannot approve plan: ${loaded.error}`, "warning");
    return false;
  }
  if (runtime) cancelActiveReview(runtime);
  const resolvedOption = selectedOption?.trim() || state.options?.[0]?.label;
  const next: PlanBranchState = {
    phase: "executing", planId: state.planId, revision: state.revision,
    ...(state.summary ? { summary: state.summary } : {}),
    approvedRevision: state.revision,
    ...(resolvedOption ? { selectedOption: resolvedOption } : {}),
  };
  persistSessionPlanState(pi, next);
  syncPlanUiStatus(ctx, next, true);
  ctx.ui?.notify?.(resolvedOption ? `Plan rev ${state.revision} approved (${resolvedOption}). Starting implementation.` : `Plan rev ${state.revision} approved. Starting implementation.`, "info");
  if (typeof pi.sendUserMessage === "function") {
    const prompt = buildPlanApprovalPrompt(resolvedOption);
    if (origin) runtime?.interactionBridge?.enqueueOrigin(origin, prompt);
    pi.sendUserMessage(prompt, { deliverAs: "followUp" });
  }
  return true;
}

function applyPlanRevision(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  runtime: PlanRuntime,
  feedback: string | undefined,
  origin?: TeaTurnOrigin,
): void {
  if (!feedback) return;
  const current = readSessionPlanState(ctx);
  if (current.phase !== "reviewing" || !current.planId) return;
  cancelActiveReview(runtime);
  const revised: PlanBranchState = { ...current, phase: "planning" };
  persistSessionPlanState(pi, revised);
  syncPlanUiStatus(ctx, revised, true);
  if (typeof pi.sendUserMessage === "function") {
    if (origin) runtime.interactionBridge?.enqueueOrigin(origin, feedback);
    pi.sendUserMessage(feedback, { deliverAs: "followUp" });
  }
}

async function presentReviewViaBridge(params: {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  env: NodeJS.ProcessEnv;
  runtime: PlanRuntime;
  state: PlanBranchState & { readonly planId: string };
  loaded: { readonly path: string; readonly content: string };
  title: string;
  canUseTui: boolean;
  origin?: TeaTurnOrigin;
  runTui: (raceSignal: AbortSignal | undefined) => ReturnType<typeof openPlanReviewPanel>;
}): Promise<Awaited<ReturnType<typeof openPlanReviewPanel>> | "handled"> {
  const { pi, ctx, env, runtime, state, loaded, title, canUseTui, origin, runTui } = params;
  const startEpoch = runtime.sessionEpoch;
  const reviewController = new AbortController();
  const forwardParentAbort = () => reviewController.abort();
  ctx.signal?.addEventListener("abort", forwardParentAbort, { once: true });
  if (ctx.signal?.aborted) reviewController.abort();
  runtime.activeReviewAbort = reviewController;

  let raced;
  try {
    raced = await runtime.interactionBridge!.requestPlanReview({
      planId: state.planId,
      revision: state.revision,
      title,
      ...(state.summary ? { summary: state.summary } : {}),
      content: `${loaded.content}${formatPlanOptionsMarkdown(state.options)}`,
      ...(state.options ? { options: state.options } : {}),
      ...(origin ? { origin } : {}),
      signal: reviewController.signal,
      canUseTui,
      runTui,
    });
  } finally {
    ctx.signal?.removeEventListener("abort", forwardParentAbort);
    if (runtime.activeReviewAbort === reviewController) runtime.activeReviewAbort = null;
  }

  if (runtime.sessionEpoch !== startEpoch || raced.source === "aborted") return "handled";
  if (raced.source === "unclaimed") {
    ctx.ui?.notify?.(formatPlanNonTuiReviewText(loaded.content, state.options, true), "info");
    return "handled";
  }
  if (raced.source === "external") {
    const current = readSessionPlanState(ctx);
    if (current.phase !== "reviewing" || current.planId !== state.planId || current.revision !== state.revision) {
      return "handled";
    }
    if (raced.response.kind === "approve") {
      approveSubmittedPlan(pi, ctx, env, current, runtime, origin, raced.response.selectedOptionLabel);
    } else if (raced.response.kind === "revise") {
      applyPlanRevision(pi, ctx, runtime, raced.response.feedback, origin);
    }
    return "handled";
  }
  return raced.value;
}

async function applyPlanPanelAction(params: {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  env: NodeJS.ProcessEnv;
  runtime: PlanRuntime;
  planId: string;
  action: Awaited<ReturnType<typeof openPlanReviewPanel>>;
}): Promise<void> {
  const { pi, ctx, env, runtime, planId, action } = params;
  if (!action || action.kind === "close") return;
  if (action.kind === "approve") {
    approveSubmittedPlan(pi, ctx, env, readSessionPlanState(ctx), runtime, undefined, action.selectedOptionLabel);
    return;
  }
  if (action.kind === "export") {
    await runPlanExportFlow({ ctx, env, planId, signal: ctx.signal, getEpoch: () => runtime.sessionEpoch });
    return;
  }
  const feedback = await promptPlanRevisionFeedback({ ctx, signal: ctx.signal, getEpoch: () => runtime.sessionEpoch });
  applyPlanRevision(pi, ctx, runtime, feedback);
}

async function presentPlanPanel(params: {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  env: NodeJS.ProcessEnv;
  runtime: PlanRuntime;
  state: PlanBranchState;
  mode: "review" | "view";
  origin?: TeaTurnOrigin;
}): Promise<void> {
  const { pi, ctx, env, runtime, state, mode, origin } = params;
  if (!state.planId) {
    ctx.ui?.notify?.("No plan artifact exists in this session yet.", "info");
    return;
  }
  const loaded = readManagedPlanFile(resolveTeaHome(env), state.planId);
  if (!loaded.ok) {
    ctx.ui?.notify?.(loaded.error, "warning");
    return;
  }

  const canUseTui = isInteractiveTuiMode(ctx) && typeof ctx.ui?.custom === "function";
  const title = mode === "review" ? "Plan Review" : state.phase === "executing" ? "Approved Plan" : "Plan Draft";
  const runTui = (raceSignal: AbortSignal | undefined) =>
    openPlanReviewPanel({
      pi,
      ctx,
      input: { title, planPath: loaded.path, content: loaded.content, mode, revision: state.revision || undefined, summary: state.summary, ...(state.options ? { options: state.options } : {}) },
      signal: raceSignal,
      getEpoch: () => runtime.sessionEpoch,
      setActiveCloser: (closer) => { runtime.activeCloser = closer; },
      clearActiveCloser: (closer) => { if (runtime.activeCloser === closer) runtime.activeCloser = null; },
    });

  let action: Awaited<ReturnType<typeof openPlanReviewPanel>>;
  if (mode === "review" && runtime.interactionBridge) {
    const bridged = await presentReviewViaBridge({
      pi, ctx, env, runtime, state: { ...state, planId: state.planId }, loaded, title, canUseTui, origin, runTui,
    });
    if (bridged === "handled") return;
    action = bridged;
  } else if (!canUseTui) {
    ctx.ui?.notify?.(formatPlanNonTuiReviewText(loaded.content, state.options, mode === "review"), "info");
    return;
  } else {
    action = await runTui(ctx.signal);
  }

  await applyPlanPanelAction({ pi, ctx, env, runtime, planId: state.planId, action });
}

function reportPlanStatus(ctx: ExtensionContext, env: NodeJS.ProcessEnv, state: PlanBranchState): void {
  if (state.phase === "idle") {
    ctx.ui?.notify?.("Plan mode is idle.", "info");
    return;
  }
  const path = state.planId ? resolveManagedPlanFilePath(resolveTeaHome(env), state.planId) : "(none)";
  ctx.ui?.notify?.(`Plan mode: ${state.phase} (rev ${state.revision}) · ${path}`, "info");
}

async function handleReviseSubcommand(params: {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  runtime: PlanRuntime;
  state: PlanBranchState;
  inlineFeedback: string;
}): Promise<void> {
  const { pi, ctx, runtime, state, inlineFeedback } = params;
  if (state.phase !== "reviewing" || !state.planId) {
    ctx.ui?.notify?.("No submitted plan is awaiting revision.", "warning");
    return;
  }
  const feedback =
    inlineFeedback ||
    (await promptPlanRevisionFeedback({ ctx, signal: ctx.signal, getEpoch: () => runtime.sessionEpoch }));
  applyPlanRevision(pi, ctx, runtime, feedback);
}

function exitPlanMode(pi: ExtensionAPI, ctx: ExtensionContext, runtime: PlanRuntime, state: PlanBranchState): void {
  cancelActiveReview(runtime);
  const idle: PlanBranchState = { phase: "idle", revision: state.revision };
  persistSessionPlanState(pi, idle);
  syncPlanUiStatus(ctx, idle, true);
  ctx.ui?.notify?.("Exited Plan mode.", "info");
}

function startOrReportPlan(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  runtime: PlanRuntime,
  state: PlanBranchState,
): void {
  if (state.phase === "planning" && state.planId) {
    const path = resolveManagedPlanFilePath(resolveTeaHome(env), state.planId);
    ctx.ui?.notify?.(`Plan mode is already active. Draft path: ${path}`, "info");
    return;
  }
  const started = enterPlanningPhase(pi, ctx, env, runtime);
  ctx.ui?.notify?.(started.ok ? `Plan mode enabled (read-only repo). Draft: ${started.planPath}` : started.error, started.ok ? "info" : "warning");
}

async function handleBarePlanCommand(params: {
  pi: ExtensionAPI; ctx: ExtensionContext; env: NodeJS.ProcessEnv; runtime: PlanRuntime; state: PlanBranchState;
}): Promise<void> {
  const { pi, ctx, env, runtime, state } = params;
  if (state.phase === "idle") { startOrReportPlan(pi, ctx, env, runtime, state); return; }
  if (state.phase === "reviewing") { await presentPlanPanel({ pi, ctx, env, runtime, state, mode: "review" }); return; }
  if (state.planId && readManagedPlanFile(resolveTeaHome(env), state.planId).ok) {
    await presentPlanPanel({ pi, ctx, env, runtime, state, mode: "view" });
    return;
  }
  const path = state.planId ? resolveManagedPlanFilePath(resolveTeaHome(env), state.planId) : "";
  ctx.ui?.notify?.(`Plan mode is active (${state.phase}). No plan draft written yet at ${path}.`, "info");
}

async function handleExportSubcommand(params: {
  ctx: ExtensionContext; env: NodeJS.ProcessEnv; runtime: PlanRuntime; state: PlanBranchState; destArg?: string;
}): Promise<void> {
  const { ctx, env, runtime, state, destArg } = params;
  if (!state.planId) { ctx.ui?.notify?.("No plan artifact exists to export.", "warning"); return; }
  await runPlanExportFlow({ ctx, env, planId: state.planId, rawDestPath: destArg, signal: ctx.signal, getEpoch: () => runtime.sessionEpoch });
}

const ZERO_ARG_PLAN_SUBCOMMANDS = new Set(["exit", "off", "show", "status"]);

async function runZeroArgPlanSubcommand(params: {
  head: string; pi: ExtensionAPI; ctx: ExtensionContext; env: NodeJS.ProcessEnv; runtime: PlanRuntime; state: PlanBranchState;
}): Promise<void> {
  const { head, pi, ctx, env, runtime, state } = params;
  if (head === "exit" || head === "off") { exitPlanMode(pi, ctx, runtime, state); return; }
  if (head === "show") { await presentPlanPanel({ pi, ctx, env, runtime, state, mode: state.phase === "reviewing" ? "review" : "view" }); return; }
  reportPlanStatus(ctx, env, state);
}

function handleApproveSubcommand(params: {
  pi: ExtensionAPI; ctx: ExtensionContext; env: NodeJS.ProcessEnv; runtime: PlanRuntime; state: PlanBranchState; optionArg: string;
}): void {
  const { pi, ctx, env, runtime, state, optionArg } = params;
  if (state.phase !== "reviewing" || !state.planId) {
    approveSubmittedPlan(pi, ctx, env, state, runtime);
    return;
  }
  const resolved = resolvePlanApproveOptionArg(optionArg, state.options);
  if (!resolved.ok) { ctx.ui?.notify?.(resolved.error, "warning"); return; }
  approveSubmittedPlan(pi, ctx, env, state, runtime, undefined, resolved.selectedOption);
}

async function handlePlanSlashCommand(params: {
  pi: ExtensionAPI; ctx: ExtensionContext; env: NodeJS.ProcessEnv; runtime: PlanRuntime; rawArgs: string;
}): Promise<void> {
  const { pi, ctx, env, runtime, rawArgs } = params;
  if (!isPlanExtensionEnabled(ctx.cwd, env)) {
    ctx.ui?.notify?.("Built-in Plan mode is disabled (bundledExtensions.plan = false).", "warning");
    return;
  }
  const trimmed = rawArgs.trim();
  const [headRaw = "", ...rest] = trimmed.split(/\s+/);
  const head = headRaw.toLowerCase();
  const tail = trimmed.slice(headRaw.length).trim();
  const state = readSessionPlanState(ctx);

  if (!trimmed) { await handleBarePlanCommand({ pi, ctx, env, runtime, state }); return; }
  if (PLAN_HELP_TOKENS.has(head) && rest.length === 0) {
    ctx.ui?.notify?.(PLAN_USAGE, "info");
    return;
  }
  if (head === "approve") { handleApproveSubcommand({ pi, ctx, env, runtime, state, optionArg: tail }); return; }
  if (ZERO_ARG_PLAN_SUBCOMMANDS.has(head)) {
    if (rest.length > 0) { ctx.ui?.notify?.(`Usage: /plan ${head}`, "warning"); return; }
    await runZeroArgPlanSubcommand({ head, pi, ctx, env, runtime, state });
    return;
  }
  if (head === "start") {
    if (!tail) { startOrReportPlan(pi, ctx, env, runtime, state); return; }
    const started = enterPlanningPhase(pi, ctx, env, runtime, tail);
    if (!started.ok) ctx.ui?.notify?.(started.error, "warning");
    return;
  }
  if (head === "revise") { await handleReviseSubcommand({ pi, ctx, runtime, state, inlineFeedback: tail }); return; }
  if (head === "export") { await handleExportSubcommand({ ctx, env, runtime, state, destArg: tail || undefined }); return; }
  const started = enterPlanningPhase(pi, ctx, env, runtime, trimmed);
  if (!started.ok) ctx.ui?.notify?.(started.error, "warning");
}

function registerPlanSubmitTool(pi: ExtensionAPI, env: NodeJS.ProcessEnv, runtime: PlanRuntime): void {
  pi.registerTool({
    name: "plan_submit",
    label: "Submit Plan",
    description:
      "Submit the completed implementation plan written to the managed Plan file for interactive user review and approval. Only available while Plan mode is active.",
    promptSnippet: "Submit the completed Markdown plan file for user review and approval (Plan mode only).",
    parameters: PlanSubmitParams,
    exposure: "model-only",
    executionMode: "sequential",
    renderShell: "self",
    renderCall: (args, theme, context) => {
      const state = (context as { state?: Record<string, unknown> }).state;
      if (state) state.__teaHasPlanSubmitResult = false;
      return makeCachedLinesComponent(
        (w) =>
          state?.__teaHasPlanSubmitResult
            ? []
            : renderPlanSubmitCallLines(args as Record<string, unknown> | undefined, w, theme as FooterThemeAdapter, context.outputPad),
        () => (state?.__teaHasPlanSubmitResult ? 1 : 0),
      );
    },
    renderResult: (result, _options, theme, context) => {
      const state = (context as { state?: Record<string, unknown> }).state;
      if (state) state.__teaHasPlanSubmitResult = true;
      return makeCachedLinesComponent((w) =>
        renderPlanSubmitResultLines(result.details, firstResultText(result), w, theme as FooterThemeAdapter, context.outputPad),
      );
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (!isPlanExtensionEnabled(ctx.cwd, env)) {
        return { content: [{ type: "text", text: "Built-in Plan mode is disabled (bundledExtensions.plan = false)." }], details: undefined, isError: true };
      }
      const state = readSessionPlanState(ctx);
      if (state.phase !== "planning" || !state.planId) {
        return { content: [{ type: "text", text: "plan_submit is only available while Plan mode is active in planning phase." }], details: undefined, isError: true };
      }
      const loaded = readManagedPlanFile(resolveTeaHome(env), state.planId);
      if (!loaded.ok) {
        return { content: [{ type: "text", text: `Cannot submit plan: ${loaded.error}` }], details: undefined, isError: true };
      }
      const revision = state.revision + 1;
      const summary = params.summary?.trim() || undefined;
      const options = normalizePlanSubmitOptions(params.options);
      const next: PlanBranchState = {
        phase: "reviewing",
        planId: state.planId,
        revision,
        ...(summary ? { summary } : {}),
        ...(options ? { options } : {}),
      };
      persistSessionPlanState(pi, next);
      syncPlanUiStatus(ctx, next, true);
      cancelActiveReview(runtime);
      const activeOrigin = runtime.interactionBridge?.getActiveOrigin();
      runtime.pendingReview = {
        epoch: runtime.sessionEpoch,
        planId: state.planId,
        revision,
        ...(activeOrigin ? { origin: activeOrigin } : {}),
      };
      const lineCount = loaded.content.split(/\r?\n/).length;
      return {
        content: [{ type: "text", text: `Submitted implementation plan (rev ${revision}, ${lineCount} lines) for user review. Stop here and wait for user approval or feedback.` }],
        details: { planId: state.planId, revision, summary, lineCount, path: loaded.path },
      };
    },
  });
}

function handlePlanBeforeAgentStart(
  pi: ExtensionAPI, env: NodeJS.ProcessEnv, runtime: PlanRuntime, event: unknown, ctx: ExtensionContext,
) {
  if (!isPlanExtensionEnabled(ctx.cwd, env)) {
    syncPlanUiStatus(ctx, { phase: "idle", revision: 0 }, false);
    return undefined;
  }
  let state = readSessionPlanState(ctx);
  if (state.phase === "reviewing" && (event as { messageType?: unknown } | undefined)?.messageType === "user") {
    state = { ...state, phase: "planning" };
    persistSessionPlanState(pi, state);
    cancelActiveReview(runtime);
  }
  syncPlanUiStatus(ctx, state, true);
  const planningTurns = state.phase === "planning" ? countPlanningAssistantTurnsSinceLastNotice(ctx) : 0;
  const notice = buildPlanTransitionNotice(state, resolveTeaHome(env), restoreLastAnnouncedPlanKey(ctx), planningTurns);
  return notice.message ? { message: notice.message } : undefined;
}

async function handlePlanAgentSettled(
  pi: ExtensionAPI, env: NodeJS.ProcessEnv, runtime: PlanRuntime, event: unknown, ctx: ExtensionContext,
): Promise<void> {
  const pending = runtime.pendingReview;
  if (!pending || pending.epoch !== runtime.sessionEpoch) return;
  if ((event as { aborted?: unknown } | undefined)?.aborted) { runtime.pendingReview = null; return; }
  if (typeof ctx.isIdle === "function" && !ctx.isIdle()) return;
  if (typeof ctx.hasPendingMessages === "function" && ctx.hasPendingMessages()) return;
  runtime.pendingReview = null;
  if (!isPlanExtensionEnabled(ctx.cwd, env)) return;
  const state = readSessionPlanState(ctx);
  if (state.phase !== "reviewing" || state.planId !== pending.planId) return;
  await presentPlanPanel({ pi, ctx, env, runtime, state, mode: "review", origin: pending.origin });
}

function registerPlanLifecycleHooks(pi: ExtensionAPI, env: NodeJS.ProcessEnv, runtime: PlanRuntime): void {
  const resetSession = (ctx: ExtensionContext) => {
    runtime.sessionEpoch += 1;
    cancelActiveReview(runtime);
    syncPlanUiStatus(ctx, readSessionPlanState(ctx), isPlanExtensionEnabled(ctx.cwd, env));
  };
  pi.on("session_start", (_event, ctx) => resetSession(ctx));
  pi.on("session_tree", (_event, ctx) => resetSession(ctx));
  pi.on("session_compact", () => {});
  pi.on("session_shutdown", (_event, ctx) => {
    runtime.sessionEpoch += 1;
    cancelActiveReview(runtime);
    syncPlanUiStatus(ctx, { phase: "idle", revision: 0 }, false);
  });
  pi.on("before_agent_start", (event, ctx) => handlePlanBeforeAgentStart(pi, env, runtime, event, ctx));
  pi.on("agent_settled", (event, ctx) => handlePlanAgentSettled(pi, env, runtime, event, ctx));
}

export function registerPlanExtension(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv = process.env,
  options?: { readonly interactionBridge?: TeaInteractionBridge },
): void {
  const runtime: PlanRuntime = {
    sessionEpoch: 0,
    activeCloser: null,
    activeReviewAbort: null,
    pendingReview: null,
    ...(options?.interactionBridge ? { interactionBridge: options.interactionBridge } : {}),
  };
  registerPlanSubmitTool(pi, env, runtime);
  registerPlanLifecycleHooks(pi, env, runtime);
  pi.registerCommand("plan", {
    description:
      "Enter or manage Tea native Plan mode: /plan [start | show | approve | revise [feedback] | export [path] | status | exit | <prompt>]",
    getArgumentCompletions: (prefix) => {
      if (prefix.includes(" ")) return null;
      const needle = prefix.trim().toLowerCase();
      const matched = PLAN_SUBCOMMANDS.filter((c) => c.value.startsWith(needle));
      return matched.length > 0 ? [...matched] : null;
    },
    async handler(args, ctx) {
      await handlePlanSlashCommand({ pi, ctx, env, runtime, rawArgs: args });
    },
  });
}
