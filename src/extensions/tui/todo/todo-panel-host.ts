import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import { resolveEffectiveConfigCached } from "../../../core/config/config-cache.js";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import { verifyProjectTrust } from "../../../core/trust-ledger.js";
import type { FooterThemeAdapter } from "../../../core/tui/tui-primitives.js";
import {
  type TuiMouseEventLike,
  type TuiMouseResultLike,
  isLeftClick,
  isPointerHoverOrPress,
  resolvePositiveTerminalRows,
} from "../../../core/tui/action-hint.js";
import {
  TODO_PANEL_FLASH_DURATION_MS,
  type TodoCompletionEffect,
  evaluateTodoEffectFrame,
  getTodoEffectNextDelayMs,
} from "../../../core/tui/todo/effects.js";
import {
  type TodoBranchState,
  buildTwlFromTodoTasks,
} from "../../../core/tui/todo/graph.js";
import {
  type TodoPanelHitMap,
  renderTodoPanel,
} from "../../../core/tui/todo/panel-render.js";
import {
  type TodoPanelAction,
  TodoPanelState,
} from "../../../core/tui/todo/panel-state.js";
import {
  isValidWorkflowName,
  preflightWorkflowSave,
  saveWorkflowDefinition,
} from "../../../core/workflow/catalog.js";
import { validateTwlTextAsync } from "../../../core/workflow/twl-cli.js";
import { isEffectiveSessionReadonly, isSessionPlanReadonlyActive } from "../../plan/plan-state.js";
import { isInteractiveTuiMode } from "../../session/branch-state.js";

export interface TodoPanelTui {
  requestRender(): void;
  readonly terminal?: { readonly rows?: number };
}

export class TeaTodoPanel {
  focused = false;
  readonly capturesViewportInput = true;
  readonly state: TodoPanelState;
  private readonly tui: TodoPanelTui;
  private readonly theme: FooterThemeAdapter;
  private readonly canExportTwl: boolean;
  private readonly onDone: (action: TodoPanelAction) => void;
  private readonly now: () => number;
  private closed = false;
  private lastHitMap: TodoPanelHitMap | null = null;
  private lastWindowStart: number | undefined = undefined;
  private activeEffect: TodoCompletionEffect | null = null;
  private effectTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(params: {
    initialState: TodoBranchState;
    tui: TodoPanelTui;
    theme: FooterThemeAdapter;
    canExportTwl: boolean;
    onDone: (action: TodoPanelAction) => void;
    now?: () => number;
  }) {
    this.state = new TodoPanelState(params.initialState, { canExportTwl: params.canExportTwl });
    this.tui = params.tui;
    this.theme = params.theme;
    this.canExportTwl = params.canExportTwl;
    this.onDone = params.onDone;
    this.now = params.now ?? Date.now;
  }

  updateState(next: TodoBranchState, effect?: TodoCompletionEffect | null): void {
    if (this.closed) return;
    this.state.updateState(next);
    if (effect) {
      this.activeEffect = effect;
      this.scheduleEffectTick();
    } else if (effect === null) {
      this.clearEffect(false);
    }
    this.tui.requestRender();
  }

  clearEffect(requestRender = true): void {
    if (this.effectTimer !== null) {
      clearTimeout(this.effectTimer);
      this.effectTimer = null;
    }
    this.activeEffect = null;
    if (requestRender && !this.closed) this.tui.requestRender();
  }

  private scheduleEffectTick(): void {
    if (this.effectTimer !== null) {
      clearTimeout(this.effectTimer);
      this.effectTimer = null;
    }
    if (this.closed || !this.activeEffect) return;
    const delay = getTodoEffectNextDelayMs(this.activeEffect, this.now(), TODO_PANEL_FLASH_DURATION_MS);
    if (delay === null) {
      this.activeEffect = null;
      return;
    }
    this.effectTimer = setTimeout(() => {
      this.effectTimer = null;
      if (this.closed) return;
      if (getTodoEffectNextDelayMs(this.activeEffect, this.now(), TODO_PANEL_FLASH_DURATION_MS) === null) {
        this.activeEffect = null;
      }
      this.tui.requestRender();
      if (this.activeEffect) this.scheduleEffectTick();
    }, delay);
    this.effectTimer.unref?.();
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
    if (typeof event.y !== "number") return undefined;
    const idx = this.lastHitMap?.taskRowMap.get(event.y);
    if (idx === undefined) return undefined;
    if (isPointerHoverOrPress(event) || isLeftClick(event)) {
      if (this.state.hoverRowAt(idx)) {
        this.tui.requestRender();
        return { handled: true, render: true };
      }
      return { handled: true, render: false };
    }
    return undefined;
  }

  render(width: number): string[] {
    const terminalRows = resolvePositiveTerminalRows(this.tui.terminal?.rows, process.stdout.rows);
    return renderTodoPanel(this.state, width, this.theme, {
      terminalRows,
      windowStart: this.lastWindowStart,
      canExportTwl: this.canExportTwl,
      effectFrame: evaluateTodoEffectFrame(this.activeEffect, this.now()),
      onWindowStart: (start) => { this.lastWindowStart = start; },
      onHitMap: (map) => { this.lastHitMap = map; },
    });
  }

  invalidate(): void {
    // Stateless per-width rendering; nothing to flush.
  }

  dispose(): void {
    this.clearEffect(false);
  }

  forceClose(): void {
    this.closeWith({ kind: "close" });
  }

  private closeWith(action: TodoPanelAction): void {
    if (this.closed) return;
    this.closed = true;
    this.clearEffect(false);
    this.onDone(action);
  }
}

export async function openTodoInlinePanel(params: {
  ctx: ExtensionContext;
  state: TodoBranchState;
  canExportTwl: boolean;
  signal?: AbortSignal;
  getEpoch: () => number;
  setActivePanel: (panel: TeaTodoPanel | null) => void;
  clearActivePanel: (panel: TeaTodoPanel) => void;
  now?: () => number;
}): Promise<TodoPanelAction | undefined> {
  const { ctx, state, canExportTwl, signal, getEpoch, setActivePanel, clearActivePanel, now } = params;
  if (!isInteractiveTuiMode(ctx) || typeof ctx.ui?.custom !== "function") return undefined;
  if (signal?.aborted) return undefined;

  const startEpoch = getEpoch();
  const mounted: { panel: TeaTodoPanel | null } = { panel: null };
  const onAbort = () => mounted.panel?.forceClose();
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const action = await ctx.ui.custom<TodoPanelAction>(
      (tui, theme, _kb, done) => {
        const panel = new TeaTodoPanel({
          initialState: state,
          tui: tui as TodoPanelTui,
          theme: theme as FooterThemeAdapter,
          canExportTwl,
          onDone: (res) => done(res),
          now,
        });
        mounted.panel = panel;
        setActivePanel(panel);
        if (signal?.aborted || getEpoch() !== startEpoch) {
          panel.forceClose();
        }
        return panel;
      },
    );
    return getEpoch() === startEpoch ? action : undefined;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (mounted.panel) {
      mounted.panel.dispose();
      clearActivePanel(mounted.panel);
    }
  }
}

export interface TodoExportCommandOptions {
  readonly name?: string;
  readonly scope: "project" | "user";
  readonly overwrite: boolean;
}

export function parseTodoExportArgs(rawTail: string): { ok: true; options: TodoExportCommandOptions } | { ok: false; error: string } {
  const tokens = rawTail.trim().split(/\s+/).filter(Boolean);
  let name: string | undefined;
  let scope: "project" | "user" = "project";
  let overwrite = false;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok === "--overwrite") {
      overwrite = true;
      continue;
    }
    if (tok === "--scope") {
      const next = tokens[i + 1];
      if (next !== "project" && next !== "user") {
        return { ok: false, error: 'Usage: /todo export [name] [--scope project|user] [--overwrite]' };
      }
      scope = next;
      i += 1;
      continue;
    }
    if (tok.startsWith("--scope=")) {
      const val = tok.slice("--scope=".length);
      if (val !== "project" && val !== "user") {
        return { ok: false, error: 'Usage: /todo export [name] [--scope project|user] [--overwrite]' };
      }
      scope = val;
      continue;
    }
    if (tok.startsWith("-")) {
      return { ok: false, error: `Unknown flag "${tok}". Usage: /todo export [name] [--scope project|user] [--overwrite]` };
    }
    if (name) {
      return { ok: false, error: "Too many positional arguments. Usage: /todo export [name] [--scope project|user] [--overwrite]" };
    }
    name = tok;
  }
  return { ok: true, options: { name, scope, overwrite } };
}

function notifySafe(
  ctx: ExtensionContext,
  message: string,
  level: "info" | "warning" | "error",
): void {
  const safe = sanitizeTerminalInlineText(message);
  if (safe) ctx.ui?.notify?.(safe, level);
}

function suggestWorkflowName(state: TodoBranchState): string {
  if (state.planRef) return `plan-rev-${state.planRef.revision}`;
  return "todo-workflow";
}

async function resolveExportWorkflowName(params: {
  ctx: ExtensionContext;
  state: TodoBranchState;
  rawName: string | undefined;
  signal: AbortSignal | undefined;
  startEpoch: number;
  getEpoch: () => number;
}): Promise<{ ok: true; name: string } | { ok: false; cancelled?: boolean; error?: string }> {
  const { ctx, state, rawName, signal, startEpoch, getEpoch } = params;
  if (signal?.aborted || getEpoch() !== startEpoch) return { ok: false, cancelled: true };
  let workflowName = rawName?.trim();
  if (!workflowName) {
    if (!isInteractiveTuiMode(ctx) || typeof ctx.ui?.input !== "function") {
      const msg = "Usage: /todo export <name> [--scope project|user] [--overwrite]";
      notifySafe(ctx, msg, "warning");
      return { ok: false, error: msg };
    }
    const prompted = await ctx.ui.input("Export todo graph as TWL workflow name", suggestWorkflowName(state), { signal });
    if (signal?.aborted || getEpoch() !== startEpoch || prompted === undefined) return { ok: false, cancelled: true };
    workflowName = prompted.trim();
  }
  if (!workflowName || !isValidWorkflowName(workflowName)) {
    const safeName = sanitizeTerminalInlineText(workflowName ?? "");
    const msg = `Invalid workflow name "${safeName}". Use lowercase [a-z0-9._-] without "..".`;
    notifySafe(ctx, msg, "warning");
    return { ok: false, error: msg };
  }
  return { ok: true, name: workflowName };
}

async function authorizeWorkflowExport(params: {
  ctx: ExtensionContext;
  teaHome: string;
  workflowName: string;
  targetPath: string;
  nodeIds: readonly string[];
  skippedCount: number;
  options: TodoExportCommandOptions;
  signal: AbortSignal | undefined;
  startEpoch: number;
  getEpoch: () => number;
}): Promise<{ ok: true } | { ok: false; cancelled?: boolean; error?: string }> {
  const { ctx, teaHome, workflowName, targetPath, nodeIds, skippedCount, options, signal, startEpoch, getEpoch } = params;
  if (signal?.aborted || getEpoch() !== startEpoch) return { ok: false, cancelled: true };
  if (ctx.hasUI && typeof ctx.ui?.confirm === "function") {
    const chain = nodeIds.join(" -> ");
    const skipNote = skippedCount > 0 ? `\nSkipped tasks omitted: ${skippedCount}` : "";
    const overwriteNote = options.overwrite ? "\n(overwrites existing file)" : "";
    const safeTargetPath = sanitizeTerminalInlineText(targetPath);
    const ok = await ctx.ui.confirm(
      "Export todo graph to TWL?",
      `Write validated TWL workflow "${workflowName}" (${nodeIds.length} nodes) to:\n${safeTargetPath}\nChain: ${chain}${skipNote}${overwriteNote}`,
      { blockedKind: "permission", signal },
    );
    return !signal?.aborted && getEpoch() === startEpoch && ok ? { ok: true } : { ok: false, cancelled: true };
  }
  if (options.scope === "project" && verifyProjectTrust(teaHome, ctx.cwd).status !== "trusted") {
    const msg = "Project workflow export blocked in non-TUI mode until project is trusted (tea trust approve).";
    notifySafe(ctx, msg, "warning");
    return { ok: false, error: msg };
  }
  return { ok: true };
}

async function prepareValidatedTwlExport(params: {
  ctx: ExtensionContext;
  env: NodeJS.ProcessEnv;
  teaHome: string;
  workflowName: string;
  state: TodoBranchState;
  options: TodoExportCommandOptions;
  guardrails: ReturnType<typeof resolveEffectiveConfigCached>["effective"]["guardrails"];
  readonlyModeEnabled: boolean;
  signal: AbortSignal | undefined;
  startEpoch: number;
  getEpoch: () => number;
}): Promise<
  | { ok: true; twlContent: string; targetPath: string; nodeIds: readonly string[]; skippedCount: number }
  | { ok: false; cancelled?: boolean; error?: string }
> {
  const { ctx, env, teaHome, workflowName, state, options, guardrails, readonlyModeEnabled, signal, startEpoch, getEpoch } = params;
  if (signal?.aborted || getEpoch() !== startEpoch) return { ok: false, cancelled: true };
  const built = buildTwlFromTodoTasks(state.tasks, { workflowName, planRef: state.planRef });
  if (!built.ok) {
    notifySafe(ctx, built.error, "warning");
    return { ok: false, error: built.error };
  }
  const preflight = preflightWorkflowSave({
    name: workflowName,
    twlContent: built.twlContent,
    scope: options.scope,
    cwd: ctx.cwd,
    teaHome,
    overwrite: options.overwrite,
    guardrails,
    readonlyModeEnabled,
  });
  if (!preflight.ok) {
    notifySafe(ctx, preflight.error, "warning");
    return { ok: false, error: preflight.error };
  }
  const validated = await validateTwlTextAsync(built.twlContent, ctx.cwd, env, signal);
  if (signal?.aborted || getEpoch() !== startEpoch) return { ok: false, cancelled: true };
  if (!validated.ok) {
    const msg = `Generated TWL failed validation: ${sanitizeTerminalInlineText(validated.error)}`;
    notifySafe(ctx, msg, "error");
    return { ok: false, error: msg };
  }
  return {
    ok: true,
    twlContent: built.twlContent,
    targetPath: preflight.targetPath,
    nodeIds: built.nodeIds,
    skippedCount: built.skippedCount,
  };
}

export async function runTodoTwlExportFlow(params: {
  ctx: ExtensionContext;
  env: NodeJS.ProcessEnv;
  state: TodoBranchState;
  options: TodoExportCommandOptions;
  signal?: AbortSignal;
  getEpoch: () => number;
}): Promise<{ ok: true; filePath: string; name: string } | { ok: false; cancelled?: boolean; error?: string }> {
  const { ctx, env, state, options, getEpoch } = params;
  const signal = params.signal ?? ctx.signal;
  const startEpoch = getEpoch();
  if (signal?.aborted) return { ok: false, cancelled: true };
  const teaHome = resolveTeaHome(env);
  const { effective } = resolveEffectiveConfigCached(teaHome, ctx.cwd, env);
  if (effective.bundledExtensions.teaWorkflow === false) {
    const msg = "Bundled tea-workflow is disabled (bundledExtensions.teaWorkflow = false).";
    notifySafe(ctx, msg, "warning");
    return { ok: false, error: msg };
  }
  if (isSessionPlanReadonlyActive(ctx, env)) {
    const msg = "[guard-plan-readonly] Blocked /todo export while Plan mode is active.";
    notifySafe(ctx, msg, "warning");
    return { ok: false, error: msg };
  }

  const nameRes = await resolveExportWorkflowName({ ctx, state, rawName: options.name, signal, startEpoch, getEpoch });
  if (!nameRes.ok) return nameRes;
  const workflowName = nameRes.name;
  const readonlyModeEnabled = isEffectiveSessionReadonly(ctx, env);

  const prepared = await prepareValidatedTwlExport({
    ctx, env, teaHome, workflowName, state, options,
    guardrails: effective.guardrails, readonlyModeEnabled, signal, startEpoch, getEpoch,
  });
  if (!prepared.ok) return prepared;

  const auth = await authorizeWorkflowExport({
    ctx, teaHome, workflowName, targetPath: prepared.targetPath,
    nodeIds: prepared.nodeIds, skippedCount: prepared.skippedCount, options, signal, startEpoch, getEpoch,
  });
  if (!auth.ok) return auth;

  if (isSessionPlanReadonlyActive(ctx, env)) {
    const msg = "[guard-plan-readonly] Blocked /todo export while Plan mode is active.";
    notifySafe(ctx, msg, "warning");
    return { ok: false, error: msg };
  }
  const latestReadonlyModeEnabled = isEffectiveSessionReadonly(ctx, env);
  const { effective: latestEffective } = resolveEffectiveConfigCached(teaHome, ctx.cwd, env);

  const saved = saveWorkflowDefinition({
    name: workflowName, twlContent: prepared.twlContent, scope: options.scope,
    cwd: ctx.cwd, teaHome, overwrite: options.overwrite,
    guardrails: latestEffective.guardrails, readonlyModeEnabled: latestReadonlyModeEnabled, env, skipValidation: true,
  });
  if (!saved.ok) {
    notifySafe(ctx, saved.error, "error");
    return { ok: false, error: saved.error };
  }
  notifySafe(ctx, `Exported ${prepared.nodeIds.length} steps to ${saved.filePath}. Run anytime with: /wf run ${workflowName}`, "info");
  return { ok: true, filePath: saved.filePath, name: workflowName };
}
