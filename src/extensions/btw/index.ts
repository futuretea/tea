import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sanitizeAskUserText } from "../../core/ask-user/schema.js";
import { type BtwSideSession, type BtwThreadMode, createBtwSideSession, formatBtwHandoffThread } from "../../core/btw/side-session.js";
import { resolveTeaHome } from "../../core/config-layers.js";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import { redactHighConfidenceSecrets } from "../../core/guardrails.js";
import { type TuiMouseEventLike, type TuiMouseResultLike, isLeftClick } from "../../core/tui/action-hint.js";
import { SessionModelRuntimeCache } from "../../core/subagent/usage-bridge.js";
import { isInteractiveTuiMode, readSessionReadonlyMode } from "../session/branch-state.js";
import { isSessionPlanReadonlyActive } from "../plan/plan-state.js";
import { readSessionActiveWorkflowRunPaths } from "../workflow/active-run-state.js";
import { type BtwDrawerSize, type BtwOverlayTheme, type BtwOverlayTui, TeaBtwOverlay } from "./overlay.js";
import { registerBtwToggleShortcuts, renderMinimizedBtwDockLines } from "./overlay-format.js";
import { BtwSuggestionController, resolveBtwSessionModelAndEffort } from "./suggestion.js";

const BTW_DOCK_WIDGET_KEY = "tea-btw-dock";

function formatBtwErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return sanitizeAskUserText(redactHighConfidenceSecrets(raw).text);
}

interface UiWithDrawer {
  custom?: <T>(
    factory: (tui: BtwOverlayTui, theme: BtwOverlayTheme, keybindings: unknown, done: (v: T) => void) => TeaBtwOverlay,
  ) => Promise<T>;
  setWidget?: (
    key: string,
    content:
      | ((tui: { requestRender(): void }, theme: BtwOverlayTheme) => {
          render(width: number): string[];
          invalidate(): void;
          handleMouse?(event: TuiMouseEventLike): TuiMouseResultLike | undefined;
          dispose?(): void;
        })
      | undefined,
    options?: { placement?: "aboveEditor" | "belowEditor" },
  ) => void;
}

class BtwSessionSupersededError extends Error {
  constructor() {
    super("BTW side session superseded before initialization completed.");
  }
}

interface PendingSessionEntry {
  readonly mode: BtwThreadMode;
  readonly gen: number;
  readonly promise: Promise<BtwSideSession>;
}

interface BtwController {
  readonly pi: ExtensionAPI;
  readonly env: NodeJS.ProcessEnv;
  session: BtwSideSession | null;
  pendingSession: PendingSessionEntry | null;
  pendingQuestion: Promise<BtwSideSession> | null;
  sessionGen: number;
  overlay: TeaBtwOverlay | null;
  mounted: boolean;
  closeDone: (() => void) | null;
  openingDrawer: boolean;
  sizeMode: BtwDrawerSize;
  activeMode: BtwThreadMode;
  activeCtx: ExtensionContext | null;
  dockWidgetMounted: boolean;
  dockWidgetRender: (() => void) | null;
  readonly suggestions: BtwSuggestionController;
  readonly runtimeCache: SessionModelRuntimeCache;
}

function resolveMetaLabel(ctrl: BtwController, pi: ExtensionAPI): string {
  const modelId = ctrl.session ? ctrl.session.modelId : ctrl.activeCtx?.model?.id;
  const level = ctrl.session?.thinkingLevel ?? pi.getThinkingLevel?.();
  return [modelId, level && level !== "off" ? level : undefined].filter(Boolean).join(" · ");
}

function clearMinimizedDockWidget(ctrl: BtwController): void {
  const ctx = ctrl.activeCtx;
  if (ctrl.dockWidgetMounted && ctx && isInteractiveTuiMode(ctx)) {
    const ui = ctx.ui as unknown as UiWithDrawer;
    ui.setWidget?.(BTW_DOCK_WIDGET_KEY, undefined);
  }
  ctrl.dockWidgetMounted = false;
  ctrl.dockWidgetRender = null;
}

function syncMinimizedDockWidget(ctrl: BtwController): void {
  const ctx = ctrl.activeCtx;
  const shouldShow = !ctrl.mounted && !ctrl.openingDrawer && (isBtwBusy(ctrl) || ctrl.overlay !== null);
  if (!shouldShow || !ctx || !isInteractiveTuiMode(ctx)) {
    clearMinimizedDockWidget(ctrl);
    return;
  }
  if (ctrl.dockWidgetMounted) {
    ctrl.dockWidgetRender?.();
    return;
  }
  const ui = ctx.ui as unknown as UiWithDrawer;
  if (typeof ui.setWidget !== "function") return;
  ctrl.dockWidgetMounted = true;
  ui.setWidget(
    BTW_DOCK_WIDGET_KEY,
    (tui, theme) => {
      ctrl.dockWidgetRender = () => tui.requestRender();
      return {
        render: (width: number) =>
          renderMinimizedBtwDockLines(
            {
              activeMode: ctrl.activeMode,
              busy: isBtwBusy(ctrl),
              turns: ctrl.session?.getExchanges().length ?? 0,
              hasDraft: Boolean(ctrl.overlay?.hasDraft()),
            },
            width,
            theme,
          ),
        handleMouse: (event: TuiMouseEventLike) => {
          if (!isLeftClick(event) || event.y !== 0 || ctrl.mounted || ctrl.openingDrawer) return undefined;
          const liveCtx = ctrl.activeCtx;
          if (!liveCtx) return undefined;
          ensureDrawerOpen(ctrl, ctrl.pi, liveCtx, ctrl.env, ctrl.activeMode);
          return { handled: true };
        },
        invalidate() {},
        dispose: () => {
          ctrl.dockWidgetRender = null;
          ctrl.dockWidgetMounted = false;
        },
      };
    },
    { placement: "belowEditor" },
  );
}

function closeDrawer(ctrl: BtwController, keepOverlayInstance = false): void {
  const done = ctrl.closeDone;
  const overlay = ctrl.overlay;
  ctrl.closeDone = null;
  ctrl.mounted = false;
  ctrl.openingDrawer = false;
  if (!keepOverlayInstance) {
    ctrl.suggestions.cancelAndClear();
    ctrl.overlay = null;
    overlay?.dispose();
  } else {
    overlay?.setMounted(false);
  }
  done?.();
  syncMinimizedDockWidget(ctrl);
}

function isBtwBusy(ctrl: BtwController): boolean {
  return ctrl.pendingQuestion !== null || Boolean(ctrl.session?.isBusy());
}

function disposeAll(ctrl: BtwController): void {
  ctrl.sessionGen += 1;
  ctrl.pendingSession = null;
  ctrl.pendingQuestion = null;
  ctrl.suggestions.cancelAndClear();
  closeDrawer(ctrl);
  clearMinimizedDockWidget(ctrl);
  ctrl.session?.dispose();
  ctrl.session = null;
  ctrl.activeCtx = null;
  ctrl.runtimeCache.clear();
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
  const sm = ctx.sessionManager as { getEntries?: () => unknown[]; getLeafId?: () => string | null };
  const mainEntries = typeof sm.getEntries === "function" ? sm.getEntries() : [];
  const mainLeafId = typeof sm.getLeafId === "function" ? sm.getLeafId() : null;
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
    mainEntries,
    mainLeafId,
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

function tryHandleDrawerCommand(text: string, ctrl: BtwController, pi: ExtensionAPI, ctx: ExtensionContext): boolean {
  const normalized = text.trim().toLowerCase();
  if (normalized === "/clear" || normalized === "/btw clear") {
    disposeAll(ctrl);
    ctx.ui.notify("Cleared BTW side conversation.", "info");
    return true;
  }
  if (normalized === "/inject" || normalized === "/btw inject") { void handleBtwHandoff(ctrl, pi, ctx, false); return true; }
  if (normalized === "/summarize" || normalized === "/btw summarize") { void handleBtwHandoff(ctrl, pi, ctx, true); return true; }
  return false;
}

function createDrawerComponent(
  ctrl: BtwController,
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  mode: BtwThreadMode,
  tui: BtwOverlayTui,
  theme: BtwOverlayTheme,
): TeaBtwOverlay {
  return new TeaBtwOverlay(
    tui,
    theme,
    mode,
    {
      onSubmit: (text) => {
        const liveCtx = ctrl.activeCtx ?? ctx;
        if (tryHandleDrawerCommand(text, ctrl, pi, liveCtx)) return;
        submitQuestionInBackground(ctrl, pi, liveCtx, env, ctrl.activeMode, text, false);
      },
      onAbortOrClose: () => {
        if (ctrl.pendingQuestion) {
          ctrl.pendingQuestion = null;
          tui.requestRender();
        } else if (ctrl.session?.isBusy()) {
          void ctrl.session.abort().catch(() => undefined);
        } else {
          const hasActiveThread = Boolean(ctrl.session && ctrl.session.getExchanges().length > 0);
          closeDrawer(ctrl, hasActiveThread);
        }
      },
      onUnfocus: () => closeDrawer(ctrl, true),
      onToggleSize: () => {
        ctrl.sizeMode = ctrl.sizeMode === "compact" ? "expanded" : "compact";
        tui.requestRender();
      },
      getSizeMode: () => ctrl.sizeMode,
      getMetaLabel: () => resolveMetaLabel(ctrl, pi),
      isBusy: () => isBtwBusy(ctrl),
      getSuggestion: () => ctrl.suggestions.getSuggestion((ctrl.activeCtx ?? ctx).cwd),
      onDismissSuggestion: () => ctrl.suggestions.cancelAndClear(),
    },
    ctrl.session?.mode === mode ? ctrl.session.getExchanges() : undefined,
  );
}

function mountDrawerCustomUi(
  ctrl: BtwController,
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  mode: BtwThreadMode,
  existingOverlay: TeaBtwOverlay | null,
): void {
  const ui = ctx.ui as unknown as UiWithDrawer;
  if (ctx.signal?.aborted || !isInteractiveTuiMode(ctx) || typeof ui.custom !== "function") return;
  const mountGen = ctrl.sessionGen;
  ctrl.openingDrawer = true;
  clearMinimizedDockWidget(ctrl);
  let ownCloseDone: (() => void) | null = null;

  void ui
    .custom<void>((tui, theme, _keybindings, done) => {
      if (ctrl.sessionGen !== mountGen || ctx.signal?.aborted) { ctrl.openingDrawer = false; done(undefined); return { render: () => [], invalidate() {} } as unknown as TeaBtwOverlay; }
      ownCloseDone = () => done(undefined);
      ctrl.closeDone = ownCloseDone;
      ctrl.openingDrawer = false;
      ctrl.mounted = true;
      if (existingOverlay) { existingOverlay.setMounted(true); existingOverlay.setMode(mode); ctrl.overlay = existingOverlay; return existingOverlay; }
      const overlay = createDrawerComponent(ctrl, pi, ctx, env, mode, tui, theme);
      ctrl.overlay = overlay;
      return overlay;
    })
    .catch((err) => {
      ctrl.openingDrawer = false;
      if (ownCloseDone && ctrl.closeDone === ownCloseDone) {
        ctrl.closeDone = null;
        ctrl.mounted = false;
      }
      syncMinimizedDockWidget(ctrl);
      ctx.ui.notify(formatBtwErrorMessage(err), "error");
    });
}

function ensureDrawerOpen(
  ctrl: BtwController,
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  mode: BtwThreadMode,
): void {
  ctrl.activeCtx = ctx;
  ctrl.activeMode = mode;
  if (ctrl.mounted && ctrl.overlay) {
    ctrl.overlay.setMode(mode);
    return;
  }
  if (ctrl.openingDrawer) return;
  mountDrawerCustomUi(ctrl, pi, ctx, env, mode, ctrl.overlay);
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
  ensureDrawerOpen(ctrl, pi, ctx, env, mode);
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

const BTW_USAGE = "Usage: /btw [question] | ask [question] | new [question] | tangent [question] | inject | summarize | clear";
const BTW_SUBCOMMANDS: ReadonlyArray<readonly [string, string]> = [
  ["ask", "Read-only side question (read/grep/find/ls only)"],
  ["new", "Start a fresh contextual side thread"],
  ["tangent", "Start a contextless side thread"],
  ["inject", "Inject BTW thread into the main session"],
  ["summarize", "Summarize and inject BTW thread into main session"],
  ["clear", "Clear the current BTW side thread"],
  ["help", "Show /btw usage"],
];

const BTW_MODE_SUBCOMMANDS: Readonly<Record<string, { readonly mode: BtwThreadMode; readonly fresh: boolean }>> = {
  ask: { mode: "readonly", fresh: false },
  new: { mode: "contextual", fresh: true },
  tangent: { mode: "tangent", fresh: true },
};
const BTW_HELP_TOKENS = new Set(["help", "--help", "-h"]);

async function dispatchBtwCommand(
  ctrl: BtwController,
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  rawArgs: string,
): Promise<void> {
  const trimmed = rawArgs.trim();
  const tokenMatch = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  const head = (tokenMatch?.[1] ?? "").toLowerCase();
  const rest = tokenMatch?.[2]?.trim() ?? "";

  if (!rest) {
    if (BTW_HELP_TOKENS.has(head)) { ctx.ui.notify(BTW_USAGE, "info"); return; }
    if (head === "clear") { disposeAll(ctrl); ctx.ui.notify("Cleared BTW side conversation.", "info"); return; }
    if (head === "inject") { await handleBtwHandoff(ctrl, pi, ctx, false); return; }
    if (head === "summarize") { await handleBtwHandoff(ctrl, pi, ctx, true); return; }
  }
  const modeSpec = Object.hasOwn(BTW_MODE_SUBCOMMANDS, head) ? BTW_MODE_SUBCOMMANDS[head] : undefined;
  if (modeSpec) {
    await handleBtwAskStyleCommand(ctrl, pi, ctx, env, modeSpec.mode, rest, modeSpec.fresh);
    return;
  }
  await handleBtwAskStyleCommand(ctrl, pi, ctx, env, "contextual", trimmed, false);
}

function registerBtwSlashCommands(pi: ExtensionAPI, ctrl: BtwController, env: NodeJS.ProcessEnv): void {
  pi.registerCommand("btw", {
    description: "Guarded side conversation: /btw [question | ask | new | tangent | inject | summarize | clear]",
    getArgumentCompletions(prefix: string) {
      if (prefix.includes(" ")) return null;
      const needle = prefix.trim().toLowerCase();
      const matches = BTW_SUBCOMMANDS.filter(([v]) => v.startsWith(needle)).map(([v, description]) => ({ value: v, label: v, description }));
      return matches.length > 0 ? matches : null;
    },
    async handler(args, ctx) { await dispatchBtwCommand(ctrl, pi, ctx, env, args); },
  });
}

export function registerBtwExtension(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  const suggestions = new BtwSuggestionController(pi, env, () => {
    ctrl.overlay?.refreshSuggestion();
  });
  const ctrl: BtwController = {
    pi,
    env,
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
  };

  pi.on("session_start", (_event, ctx) => {
    disposeAll(ctrl);
    ctrl.activeCtx = ctx;
    ctrl.runtimeCache.warm(resolveTeaHome(env));
  });
  pi.on("session_tree", (_event, ctx) => {
    disposeAll(ctrl);
    ctrl.activeCtx = ctx;
  });
  pi.on("session_shutdown", () => disposeAll(ctrl));

  registerBtwSlashCommands(pi, ctrl, env);
  registerBtwToggleShortcuts(pi, (ctx) => {
    ctrl.activeCtx = ctx;
    if (ctrl.mounted) closeDrawer(ctrl, true);
    else ensureDrawerOpen(ctrl, pi, ctx, env, ctrl.activeMode);
  });
}
