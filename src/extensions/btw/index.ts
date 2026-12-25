import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type BtwSideSession, type BtwThreadMode, createBtwSideSession, formatBtwHandoffThread } from "../../core/btw/side-session.js";
import { resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import { SessionModelRuntimeCache } from "../../core/guard/session/usage-bridge.js";
import { isInteractiveTuiMode, readSessionReadonlyMode } from "../session/branch-state.js";
import { isSessionPlanReadonlyActive } from "../plan/plan-state.js";
import { readSessionActiveWorkflowRunPaths } from "../workflow/active-run-state.js";
import { BTW_USAGE, parseBtwCommandArgs, registerBtwSlashCommand } from "./commands.js";
import {
  type BtwController,
  closeDrawer,
  disposeAll,
  ensureDrawerOpen,
  formatBtwErrorMessage,
  isBtwBusy,
  syncMinimizedDockWidget,
} from "./drawer-host.js";
import {
  BtwMainActivityTracker,
  attachBtwMainActivityListeners,
  readBtwMainSessionSnapshot,
} from "./main-activity.js";
import { registerBtwToggleShortcuts } from "./overlay-format.js";
import { BtwSuggestionController, resolveBtwSessionModelAndEffort } from "./suggestion.js";

class BtwSessionSupersededError extends Error {
  constructor() {
    super("BTW side session superseded before initialization completed.");
  }
}

function handleBtwStreamEvent(
  ctrl: BtwController,
  ctx: ExtensionContext,
  gen: number,
  ev: Parameters<NonNullable<Parameters<typeof createBtwSideSession>[0]["onEvent"]>>[0],
): void {
  if (ctrl.sessionGen !== gen) return;
  ctrl.overlay?.pushStreamEvent(ev);
  if (ev.kind === "agent_end" || ev.kind === "error") syncMinimizedDockWidget(ctrl);
  if (ev.kind !== "agent_end" || ev.outcome !== "completed") return;
  const liveCtx = ctrl.activeCtx ?? ctx;
  ctrl.suggestions.scheduleAfterTurn({
    ctx: liveCtx,
    exchanges: ctrl.session?.getExchanges() ?? [],
    sessionModel: liveCtx.model ?? ctx.model,
    isStillValid: () =>
      ctrl.sessionGen === gen &&
      !isBtwBusy(ctrl) &&
      ctrl.overlay !== null &&
      ctrl.overlay.isDraftEmpty(),
  });
}

function createSideSessionPromise(
  ctrl: BtwController,
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  mode: BtwThreadMode,
  gen: number,
): Promise<BtwSideSession> {
  const teaHome = resolveTeaHome(env);
  const readLivePolicy = () => {
    const liveCtx = ctrl.activeCtx ?? ctx;
    const planActive = isSessionPlanReadonlyActive(liveCtx, env);
    return {
      guardrails: resolveEffectiveConfigCached(teaHome, liveCtx.cwd, env).effective.guardrails,
      readonlyModeEnabled: readSessionReadonlyMode(liveCtx),
      planMode: planActive ? { active: true, allowPlanFileWrite: false, teaHome } : undefined,
      activeWorkflowRunPaths: readSessionActiveWorkflowRunPaths(liveCtx),
    };
  };
  const initialPolicy = readLivePolicy();
  const liveCtx = ctrl.activeCtx ?? ctx;
  const initialCompactionCache = resolveEffectiveConfigCached(teaHome, liveCtx.cwd, env).effective.compactionCache;
  const readMainSession = () => readBtwMainSessionSnapshot(ctrl.activeCtx ?? ctx, ctrl.mainActivity);
  const parentSessionId =
    typeof liveCtx.sessionManager?.getSessionId === "function" ? liveCtx.sessionManager.getSessionId() : undefined;
  const modelRuntime = ctrl.runtimeCache.peek(teaHome);

  const target = resolveBtwSessionModelAndEffort({ ctx, mode, pi, teaHome, env });
  const creation = target.ok ? createBtwSideSession({
    cwd: ctx.cwd,
    agentDir: teaHome,
    mode,
    guardrails: initialPolicy.guardrails,
    readonlyModeEnabled: initialPolicy.readonlyModeEnabled,
    planMode: initialPolicy.planMode,
    resolvePolicy: readLivePolicy,
    model: target.model,
    modelRuntime,
    thinkingLevel: target.thinkingLevel,
    extraReadonlyTools: target.extraReadonlyTools,
    parentSessionId,
    toolOutputClearing: initialCompactionCache.toolOutputClearing,
    readMainSession,
    onEvent: (ev) => handleBtwStreamEvent(ctrl, ctx, gen, ev),
    onUsage: (record) => {
      if (ctrl.sessionGen !== gen || typeof pi.appendUsage !== "function") return;
      try { pi.appendUsage(record); } catch (err) { void err; }
    },
  }) : Promise.reject(new Error(target.error));
  return creation.then((created) => {
    if (ctrl.sessionGen !== gen) {
      created.dispose();
      throw new BtwSessionSupersededError();
    }
    ctrl.session = created;
    if (ctrl.pendingSession?.gen === gen) ctrl.pendingSession = null;
    return created;
  }, (err) => {
    if (ctrl.pendingSession?.gen === gen) ctrl.pendingSession = null;
    throw err;
  });
}

async function ensureSideSession(
  ctrl: BtwController,
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  mode: BtwThreadMode,
  forceFresh: boolean,
): Promise<BtwSideSession> {
  ctrl.activeCtx = ctx;
  if (!forceFresh && ctrl.session && ctrl.session.mode === mode) return ctrl.session;
  if (!forceFresh && ctrl.pendingSession && ctrl.pendingSession.mode === mode) return ctrl.pendingSession.promise;

  const replacing = forceFresh || ctrl.session !== null || ctrl.pendingSession !== null;
  ctrl.sessionGen += 1;
  const gen = ctrl.sessionGen;
  ctrl.pendingSession = null;
  ctrl.pendingQuestion = null;
  ctrl.suggestions.cancelAndClear();
  ctrl.session?.dispose();
  ctrl.session = null;
  ctrl.activeMode = mode;
  ctrl.overlay?.setMode(mode);
  if (replacing) ctrl.overlay?.clearTranscript();

  const promise = createSideSessionPromise(ctrl, pi, ctx, env, mode, gen);
  ctrl.pendingSession = { mode, gen, promise };
  return promise;
}

function submitQuestionInBackground(
  ctrl: BtwController,
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  mode: BtwThreadMode,
  question: string,
  forceFresh: boolean,
): void {
  ctrl.suggestions.cancelAndClear();
  const pending = ensureSideSession(ctrl, pi, ctx, env, mode, forceFresh);
  ctrl.pendingQuestion = pending;
  void pending.then((side) => {
    if (ctrl.pendingQuestion !== pending) return;
    ctrl.pendingQuestion = null;
    return side.ask(question);
  }).catch((err) => {
    if (ctrl.pendingQuestion === pending) ctrl.pendingQuestion = null;
    if (err instanceof BtwSessionSupersededError) return;
    const msg = formatBtwErrorMessage(err);
    if (ctrl.overlay) ctrl.overlay.pushStreamEvent({ kind: "error", text: msg });
    else ctx.ui.notify(msg, "error");
  }).finally(() => {
    syncMinimizedDockWidget(ctrl);
  });
}

function needsSessionModeReset(ctrl: BtwController, mode: BtwThreadMode, forceFresh: boolean): boolean {
  if (forceFresh) return true;
  const activeMode = ctrl.session?.mode ?? ctrl.pendingSession?.mode;
  return activeMode !== undefined && activeMode !== mode;
}

async function handleBtwAskStyleCommand(
  ctrl: BtwController,
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  mode: BtwThreadMode,
  rawArgs: string,
  forceFresh: boolean,
): Promise<void> {
  const question = rawArgs.trim();
  if (!isInteractiveTuiMode(ctx)) {
    if (!question) {
      ctx.ui.notify("Pass a question inline when running /btw outside interactive TUI.", "warning");
      return;
    }
    const side = await ensureSideSession(ctrl, pi, ctx, env, mode, forceFresh);
    const answer = await side.ask(question);
    ctx.ui.notify(answer || "(no answer)", "info");
    return;
  }
  if (!forceFresh && isBtwBusy(ctrl) && (question || mode !== ctrl.activeMode)) {
    ctx.ui.notify("BTW is busy. Wait for the current turn to finish or press Esc in BTW, then retry.", "warning");
    return;
  }
  ensureDrawerOpen(ctrl, pi, ctx, mode);
  if (question) {
    submitQuestionInBackground(ctrl, pi, ctx, env, mode, question, forceFresh);
  } else if (needsSessionModeReset(ctrl, mode, forceFresh)) {
    void ensureSideSession(ctrl, pi, ctx, env, mode, forceFresh).catch((err) => {
      if (err instanceof BtwSessionSupersededError) return;
      ctx.ui.notify(formatBtwErrorMessage(err), "error");
    });
  }
}

async function handleBtwHandoff(ctrl: BtwController, pi: ExtensionAPI, ctx: ExtensionContext, summarize: boolean): Promise<void> {
  if (isBtwBusy(ctrl)) {
    ctx.ui.notify("Wait for the current BTW turn to finish (or press Esc to stop) before handing off.", "warning");
    return;
  }
  const session = ctrl.session;
  const exchanges = session?.getExchanges() ?? [];
  if (!session || exchanges.length === 0) {
    ctx.ui.notify("No BTW side conversation to inject yet.", "warning");
    return;
  }
  let payload: string;
  if (summarize) {
    ctx.ui.notify("Summarizing BTW thread...", "info");
    try {
      payload = await session.summarize();
    } catch (err) {
      if (ctrl.session === session) ctx.ui.notify(formatBtwErrorMessage(err), "error");
      return;
    }
    if (ctrl.session !== session) return;
  } else {
    payload = formatBtwHandoffThread(exchanges);
  }
  if (!payload.trim()) {
    ctx.ui.notify("BTW summary was empty; nothing injected.", "warning");
    return;
  }
  closeDrawer(ctrl);
  pi.sendUserMessage(`[BTW side conversation handoff]\n\n${payload}`, { deliverAs: "followUp" });
  ctx.ui.notify(summarize ? "Injected BTW summary into main session." : "Injected BTW thread into main session.", "info");
}

async function dispatchBtwCommand(
  ctrl: BtwController,
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  rawArgs: string,
): Promise<void> {
  const parsed = parseBtwCommandArgs(rawArgs);
  if (parsed.kind === "help") { ctx.ui.notify(BTW_USAGE, "info"); return; }
  if (parsed.kind === "clear") { disposeAll(ctrl); ctx.ui.notify("Cleared BTW side conversation.", "info"); return; }
  if (parsed.kind === "handoff") { await handleBtwHandoff(ctrl, pi, ctx, parsed.summarize); return; }
  await handleBtwAskStyleCommand(ctrl, pi, ctx, env, parsed.mode, parsed.rest, parsed.fresh);
}

export function registerBtwExtension(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  const suggestions = new BtwSuggestionController(pi, env, () => {
    ctrl.overlay?.refreshSuggestion();
  });
  const ctrl: BtwController = {
    pi,
    session: null,
    pendingSession: null,
    pendingQuestion: null,
    sessionGen: 0,
    overlay: null,
    mounted: false,
    closeDone: null,
    openingDrawer: false,
    sizeMode: "compact",
    activeMode: "contextual",
    activeCtx: null,
    dockWidgetMounted: false,
    dockWidgetRender: null,
    suggestions,
    runtimeCache: new SessionModelRuntimeCache(),
    mainActivity: new BtwMainActivityTracker(),
    actions: {
      onSubmitQuestion: (liveCtx, mode, text) => submitQuestionInBackground(ctrl, pi, liveCtx, env, mode, text, false),
      onHandoff: (liveCtx, summarize) => handleBtwHandoff(ctrl, pi, liveCtx, summarize),
    },
  };

  pi.on("session_start", (_event, ctx) => {
    disposeAll(ctrl);
    ctrl.mainActivity.reset();
    ctrl.activeCtx = ctx;
    ctrl.runtimeCache.warm(resolveTeaHome(env));
  });
  pi.on("session_tree", (_event, ctx) => {
    disposeAll(ctrl);
    ctrl.mainActivity.reset();
    ctrl.activeCtx = ctx;
  });
  pi.on("session_shutdown", () => {
    ctrl.mainActivity.reset();
    disposeAll(ctrl);
  });
  attachBtwMainActivityListeners(pi, ctrl.mainActivity, (ctx) => {
    ctrl.activeCtx = ctx;
  });

  registerBtwSlashCommand(pi, (args, ctx) => dispatchBtwCommand(ctrl, pi, ctx, env, args));
  registerBtwToggleShortcuts(pi, (ctx) => {
    ctrl.activeCtx = ctx;
    if (ctrl.mounted) closeDrawer(ctrl, true);
    else ensureDrawerOpen(ctrl, pi, ctx, ctrl.activeMode);
  });
}
