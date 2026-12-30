import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import { exportPlanArtifactAtomic, readManagedPlanFile } from "../../core/config/plan-store.js";
import { findProtectedPathHitForFile, formatProtectedPathBlockReason } from "../../core/protected-paths.js";
import { evaluateWorkflowStateGuard } from "../../core/guard/workflow-run-guard.js";
import { readSessionActiveWorkflowRunPaths } from "../workflow/active-run-state.js";
import {
  type TuiMouseEventLike,
  type TuiMouseResultLike,
  findMouseHit,
  isLeftClick,
  isPointerHoverOrPress,
  resolvePositiveTerminalRows,
} from "../../core/tui/action-hint.js";
import {
  type PlanBodyMarkdownRenderer,
  type PlanPanelAction,
  type PlanPanelHitMap,
  type PlanPanelInput,
  PlanReviewPanelState,
  renderPlanReviewPanel,
} from "../../core/tui/plan-panel.js";
import type { FooterThemeAdapter } from "../../core/tui/tui-primitives.js";
import { isInteractiveTuiMode, readSessionReadonlyMode } from "../session/branch-state.js";
import type { TeaInteractionBridge } from "../session/interaction-bridge.js";
import type { TeaTurnOrigin } from "../session/turn-origin.js";
import { resolvePlanReviewPanelWorkerPreview } from "./plan-handoff.js";
import { type PlanBranchState, formatPlanNonTuiReviewText, formatPlanOptionsMarkdown, readSessionPlanState } from "./plan-state.js";
import {
  type AssistantMarkdownOptions,
  isPiTheme,
  renderThemedMarkdownLines,
} from "../tui/markdown/assistant.js";

export interface PlanPanelTui {
  requestRender(): void;
  readonly terminal?: { readonly rows?: number };
}

export interface TeaPlanReviewPanelOptions {
  readonly getMarkdownOptions?: () => AssistantMarkdownOptions;
}

export class TeaPlanReviewPanel {
  focused = false;
  readonly capturesViewportInput = true;
  readonly state: PlanReviewPanelState;
  private readonly tui: PlanPanelTui;
  private readonly theme: FooterThemeAdapter;
  private readonly onDone: (action: PlanPanelAction) => void;
  private readonly renderBodyLines?: PlanBodyMarkdownRenderer;
  private lastHitMap: PlanPanelHitMap | null = null;
  private closed = false;

  constructor(
    input: PlanPanelInput,
    tui: PlanPanelTui,
    theme: FooterThemeAdapter | Theme,
    onDone: (action: PlanPanelAction) => void,
    options?: TeaPlanReviewPanelOptions,
  ) {
    this.state = new PlanReviewPanelState(input);
    this.tui = tui;
    this.theme = theme;
    this.onDone = onDone;
    if (isPiTheme(theme)) {
      this.renderBodyLines = (content, bodyWidth) =>
        renderThemedMarkdownLines(content, bodyWidth, theme, options?.getMarkdownOptions?.());
    }
  }

  handleInput(data: string): void {
    if (this.closed) return;
    const action = this.state.handleInput(data);
    if (action) {
      this.closeWith(action);
      return;
    }
    this.tui.requestRender();
  }

  handleMouse(event: TuiMouseEventLike): TuiMouseResultLike | undefined {
    if (this.closed) return undefined;
    if (event.type === "wheel" && event.wheelDelta) {
      this.state.scrollByDelta(event.wheelDelta);
      this.tui.requestRender();
      return { handled: true };
    }
    if (this.lastHitMap?.optionHits && (isPointerHoverOrPress(event) || isLeftClick(event))) {
      const hitOpt = findMouseHit(this.lastHitMap.optionHits, event.x, event.y);
      if (hitOpt !== undefined) {
        if (this.state.selectOption(hitOpt)) this.tui.requestRender();
        if (isLeftClick(event)) return { handled: true };
      }
    }
    if (isLeftClick(event) && this.lastHitMap?.canResize) {
      const hitHeader = this.lastHitMap.headerRow >= 0 && event.y === this.lastHitMap.headerRow;
      const hitToggle = findMouseHit(this.lastHitMap.sizeToggleHits, event.x, event.y) === "Shift+Tab";
      if (hitHeader || hitToggle) {
        this.state.toggleSizeMode();
        this.tui.requestRender();
        return { handled: true };
      }
    }
    return undefined;
  }

  render(width: number): string[] {
    const terminalRows = resolvePositiveTerminalRows(this.tui.terminal?.rows, process.stdout.rows);
    return renderPlanReviewPanel(this.state, width, this.theme, {
      terminalRows,
      onHitMap: (map) => { this.lastHitMap = map; },
      ...(this.renderBodyLines ? { renderBodyLines: this.renderBodyLines } : {}),
    });
  }

  invalidate(): void {
    this.state.invalidateWrapCache();
  }

  forceClose(): void {
    this.closeWith({ kind: "close" });
  }

  private closeWith(action: PlanPanelAction): void {
    if (this.closed) return;
    this.closed = true;
    this.onDone(action);
  }
}

export async function openPlanReviewPanel(params: {
  pi?: ExtensionAPI;
  ctx: ExtensionContext;
  input: PlanPanelInput;
  signal?: AbortSignal;
  getEpoch: () => number;
  setActiveCloser: (closer: (() => void) | null) => void;
  clearActiveCloser?: (closer: () => void) => void;
}): Promise<PlanPanelAction | undefined> {
  const { pi, ctx, input, signal, getEpoch, setActiveCloser, clearActiveCloser } = params;
  if (!isInteractiveTuiMode(ctx) || typeof ctx.ui?.custom !== "function") return undefined;
  if (signal?.aborted) return undefined;

  const getMarkdownOptions = (): AssistantMarkdownOptions => {
    const md = pi?.getSettings?.()?.markdown;
    return {
      cwd: ctx.cwd,
      ...(md?.codeBlockIndent !== undefined ? { codeBlockIndent: md.codeBlockIndent } : {}),
      ...(md?.showLinkUrls !== undefined ? { showLinkUrls: md.showLinkUrls } : {}),
    };
  };

  const startEpoch = getEpoch();
  let panelRef: TeaPlanReviewPanel | null = null;
  let myCloser: (() => void) | null = null;
  const onAbort = () => panelRef?.forceClose();
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const action = await ctx.ui.custom<PlanPanelAction>(
      (tui, theme, _kb, done) => {
        const panel = new TeaPlanReviewPanel(
          input,
          tui,
          theme as FooterThemeAdapter | Theme,
          done,
          { getMarkdownOptions },
        );
        panelRef = panel;
        myCloser = () => panel.forceClose();
        setActiveCloser(myCloser);
        if (signal?.aborted) panel.forceClose();
        return panel;
      },
      input.mode === "review" ? { blocked: { kind: "question", message: "Review implementation plan" } } : undefined,
    );
    if (getEpoch() !== startEpoch || signal?.aborted) return undefined;
    return action;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (myCloser && clearActiveCloser) clearActiveCloser(myCloser);
    else setActiveCloser(null);
    panelRef = null;
  }
}

interface InputUiLike {
  notify?: (msg: string, level?: "info" | "warning" | "error") => void;
  input?: (title: string, placeholder?: string, opts?: { signal?: AbortSignal }) => Promise<string | undefined>;
}

export async function runPlanExportFlow(params: {
  ctx: ExtensionContext;
  env: NodeJS.ProcessEnv;
  planId: string;
  rawDestPath?: string;
  signal?: AbortSignal;
  getEpoch: () => number;
}): Promise<boolean> {
  const { ctx, env, planId, rawDestPath, signal, getEpoch } = params;
  const ui = ctx.ui as InputUiLike | undefined;
  const teaHome = resolveTeaHome(env);
  const { effective } = resolveEffectiveConfigCached(teaHome, ctx.cwd, env);
  if (readSessionReadonlyMode(ctx) || effective.guardrails.readonly) {
    ui?.notify?.("[guard-readonly] Blocked /plan export while read-only guardrail mode is ON.", "warning");
    return false;
  }

  let destInput = rawDestPath?.trim() ?? "";
  if (!destInput) {
    if (!ctx.hasUI || typeof ui?.input !== "function") {
      ui?.notify?.("Usage: /plan export <path>", "warning");
      return false;
    }
    const startEpoch = getEpoch();
    const entered = await ui.input("Export plan to file path", "/tmp/implementation-plan.md", { signal });
    if (getEpoch() !== startEpoch || signal?.aborted || !entered?.trim()) return false;
    destInput = entered.trim();
  }

  const resolvedDest = resolve(ctx.cwd, destInput);
  const protectedHit = findProtectedPathHitForFile(resolvedDest, effective.guardrails.protectedPaths ?? [], ctx.cwd);
  if (protectedHit) {
    ui?.notify?.(formatProtectedPathBlockReason(protectedHit), "warning");
    return false;
  }
  if (effective.guardrails.protectWorkflowState !== false) {
    const wfBlocked = evaluateWorkflowStateGuard(
      { toolName: "write", input: { path: resolvedDest }, cwd: ctx.cwd },
      readSessionActiveWorkflowRunPaths(ctx),
    );
    if (wfBlocked?.action === "block") {
      ui?.notify?.(wfBlocked.reason, "warning");
      return false;
    }
  }

  const exported = exportPlanArtifactAtomic(teaHome, planId, resolvedDest, ctx.cwd);
  if (!exported.ok) {
    ui?.notify?.(`Failed to export plan: ${exported.error}`, "warning");
    return false;
  }
  ui?.notify?.(`Exported plan to ${exported.destPath}.`, "info");
  return true;
}

export async function promptPlanRevisionFeedback(params: {
  ctx: ExtensionContext;
  signal?: AbortSignal;
  getEpoch: () => number;
}): Promise<string | undefined> {
  const { ctx, signal, getEpoch } = params;
  const ui = ctx.ui as InputUiLike | undefined;
  if (!ctx.hasUI || typeof ui?.input !== "function") return undefined;
  const startEpoch = getEpoch();
  const feedback = await ui.input("Plan revision feedback", "Describe what should change in the plan", { signal });
  if (getEpoch() !== startEpoch || signal?.aborted) return undefined;
  const trimmed = feedback?.trim();
  return trimmed ? trimmed : undefined;
}

export interface PlanPanelPresentationCallbacks {
  readonly getEpoch: () => number;
  readonly setActiveCloser: (closer: (() => void) | null) => void;
  readonly clearActiveCloser: (closer: () => void) => void;
  readonly setActiveReviewAbort: (ac: AbortController | null, expected?: AbortController) => void;
  readonly interactionBridge?: TeaInteractionBridge;
  readonly onApprove: (option?: string, handoffMode?: "compact" | "keep", origin?: TeaTurnOrigin) => Promise<void>;
  readonly onRevise: (feedback: string | undefined, origin?: TeaTurnOrigin) => void;
}

async function presentReviewViaBridge(params: {
  ctx: ExtensionContext;
  callbacks: PlanPanelPresentationCallbacks;
  state: PlanBranchState & { readonly planId: string };
  loaded: { readonly path: string; readonly content: string };
  title: string;
  canUseTui: boolean;
  origin?: TeaTurnOrigin;
  runTui: (raceSignal: AbortSignal | undefined) => ReturnType<typeof openPlanReviewPanel>;
}): Promise<PlanPanelAction | undefined | "handled"> {
  const { ctx, callbacks, state, loaded, title, canUseTui, origin, runTui } = params;
  const startEpoch = callbacks.getEpoch();
  const reviewController = new AbortController();
  const forwardParentAbort = () => reviewController.abort();
  ctx.signal?.addEventListener("abort", forwardParentAbort, { once: true });
  if (ctx.signal?.aborted) reviewController.abort();
  callbacks.setActiveReviewAbort(reviewController);

  let raced;
  try {
    raced = await callbacks.interactionBridge!.requestPlanReview({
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
    callbacks.setActiveReviewAbort(null, reviewController);
  }

  if (callbacks.getEpoch() !== startEpoch || raced.source === "aborted") return "handled";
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
      await callbacks.onApprove(raced.response.selectedOptionLabel, undefined, origin);
    } else if (raced.response.kind === "revise") {
      callbacks.onRevise(raced.response.feedback, origin);
    }
    return "handled";
  }
  return raced.value;
}

async function dispatchPlanPanelAction(params: {
  ctx: ExtensionContext;
  env: NodeJS.ProcessEnv;
  planId: string;
  callbacks: PlanPanelPresentationCallbacks;
  action: PlanPanelAction | undefined;
}): Promise<void> {
  const { ctx, env, planId, callbacks, action } = params;
  if (!action || action.kind === "close") return;
  if (action.kind === "approve") {
    await callbacks.onApprove(action.selectedOptionLabel, action.handoffMode);
    return;
  }
  if (action.kind === "export") {
    await runPlanExportFlow({ ctx, env, planId, signal: ctx.signal, getEpoch: callbacks.getEpoch });
    return;
  }
  const feedback = await promptPlanRevisionFeedback({ ctx, signal: ctx.signal, getEpoch: callbacks.getEpoch });
  callbacks.onRevise(feedback);
}

export async function presentPlanPanelHost(params: {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  env: NodeJS.ProcessEnv;
  callbacks: PlanPanelPresentationCallbacks;
  state: PlanBranchState;
  mode: "review" | "view";
  origin?: TeaTurnOrigin;
}): Promise<void> {
  const { pi, ctx, env, callbacks, state, mode, origin } = params;
  if (!state.planId) { ctx.ui?.notify?.("No plan artifact exists in this session yet.", "info"); return; }
  const loaded = readManagedPlanFile(resolveTeaHome(env), state.planId);
  if (!loaded.ok) { ctx.ui?.notify?.(loaded.error, "warning"); return; }

  const canUseTui = isInteractiveTuiMode(ctx) && typeof ctx.ui?.custom === "function";
  const title = mode === "review" ? "Plan Review" : state.phase === "executing" ? "Approved Plan" : "Plan Draft";
  const preview = mode === "review" ? resolvePlanReviewPanelWorkerPreview(ctx, env) : {};
  const runTui = (raceSignal: AbortSignal | undefined) =>
    openPlanReviewPanel({
      pi, ctx,
      input: {
        title, planPath: loaded.path, content: loaded.content, mode,
        revision: state.revision || undefined, summary: state.summary,
        ...(state.options ? { options: state.options } : {}),
        ...preview,
      },
      signal: raceSignal, getEpoch: callbacks.getEpoch,
      setActiveCloser: callbacks.setActiveCloser, clearActiveCloser: callbacks.clearActiveCloser,
    });

  let action: PlanPanelAction | undefined;
  if (mode === "review" && callbacks.interactionBridge) {
    const bridged = await presentReviewViaBridge({
      ctx, callbacks, state: { ...state, planId: state.planId }, loaded, title, canUseTui, origin, runTui,
    });
    if (bridged === "handled") return;
    action = bridged;
  } else if (!canUseTui) {
    ctx.ui?.notify?.(formatPlanNonTuiReviewText(loaded.content, state.options, mode === "review"), "info");
    return;
  } else {
    action = await runTui(ctx.signal);
  }
  await dispatchPlanPanelAction({ ctx, env, planId: state.planId, callbacks, action });
}
