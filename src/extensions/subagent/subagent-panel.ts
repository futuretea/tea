import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type ResolvedAgentCards, formatModelRef } from "../../core/agent-cards.js";
import {
  type SubagentEffort,
  type TeaEffectiveConfig,
  resolveTeaHome,
} from "../../core/config-layers.js";
import { isVirtualModelLike } from "../../core/config/routing/config.js";
import {
  type SubagentConfigTarget,
  persistSubagentConfigUpdate,
} from "../../core/subagent/config-store.js";
import type { SubagentRunHistoryStore } from "../../core/subagent-activity.js";
import { type SubagentDashboardHitMap, renderSubagentDashboard } from "../../core/subagent/panel-render.js";
import {
  type DashboardAgentItem,
  type SubagentDashboardAction,
  type SubagentDashboardData,
  SubagentDashboardState,
} from "../../core/subagent/panel-state.js";
import { DEFAULT_SUBAGENT_MAX_TURNS, DEFAULT_SUBAGENT_TIMEOUT_MS } from "../../core/subagent/subagent-isolation.js";
import {
  type TuiMouseEventLike,
  type TuiMouseResultLike,
  resolvePositiveTerminalRows,
} from "../../core/tui/action-hint.js";
import type { FooterThemeAdapter } from "../../core/tui-footer.js";
import { isInteractiveTuiMode } from "../session/branch-state.js";
import {
  cloneSessionOverrides,
  createEmptySessionOverrides,
  isForbiddenRoleKey,
  persistSessionSubagentOverrides,
  pruneEmptyRoleOverride,
  readSessionSubagentOverrides,
  resolveEffectiveSubagentEffort,
  resolveEffectiveSubagentModel,
} from "./subagent-overrides.js";
import type { BackgroundSubagentManager } from "./background-manager.js";
import type { ForegroundSubagentTracker } from "./foreground-tracker.js";
import {
  buildSubagentConfigPatch,
  loadModelGroupsSafe,
  persistSubagentModelAndEffort,
  pickSubagentEffortOnly,
  pickSubagentModelWithEffortCascade,
  promptSubagentSaveTarget,
} from "./subagent-model-cascade.js";

const LIVE_TICK_MS = 1000;

export interface SubagentDashboardTui {
  requestRender(): void;
  readonly terminal?: { readonly rows?: number };
}

export class TeaSubagentDashboard {
  focused = false;
  readonly capturesViewportInput = true;
  readonly state: SubagentDashboardState;
  private readonly tui: SubagentDashboardTui;
  private readonly theme: FooterThemeAdapter;
  private readonly onAction: (action: SubagentDashboardAction) => void;
  private readonly onLiveAction?: (action: SubagentDashboardAction) => void;
  private closed = false;
  private lastHitMap: SubagentDashboardHitMap | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    data: SubagentDashboardData,
    tui: SubagentDashboardTui,
    theme: FooterThemeAdapter,
    onAction: (action: SubagentDashboardAction) => void,
    initialRunId?: string,
    onLiveAction?: (action: SubagentDashboardAction) => void,
  ) {
    this.state = new SubagentDashboardState(data, initialRunId);
    this.tui = tui;
    this.theme = theme;
    this.onAction = onAction;
    this.onLiveAction = onLiveAction;
    this.syncTicker();
  }

  refreshData(next: SubagentDashboardData): void {
    if (this.closed) return;
    this.state.updateData(next);
    this.syncTicker();
    this.tui.requestRender();
  }

  refreshLiveRuns(next: Pick<SubagentDashboardData, "running" | "history" | "completedIdMap">): void {
    if (this.closed) return;
    this.state.updateLiveRuns(next);
    this.syncTicker();
    this.tui.requestRender();
  }

  handleInput(data: string): void {
    if (this.closed) return;
    const action = this.state.handleInput(data);
    if (action) {
      if (
        this.onLiveAction &&
        (action.kind === "cycle_effort" ||
          action.kind === "select_model" ||
          action.kind === "stop_bg" ||
          action.kind === "clear_overrides")
      ) {
        this.onLiveAction(action);
        return;
      }
      this.closeWith(action);
      return;
    }
    this.tui.requestRender();
  }

  render(width: number): string[] {
    const terminalRows = resolvePositiveTerminalRows(this.tui.terminal?.rows, process.stdout.rows);
    return renderSubagentDashboard(this.state, width, this.theme, undefined, {
      terminalRows,
      onHitMap: (map) => { this.lastHitMap = map; },
    });
  }

  handleMouse(event: TuiMouseEventLike): TuiMouseResultLike | undefined {
    if (this.closed) return undefined;
    if (event.type === "wheel" && event.wheelDelta) {
      if (this.state.snapshot.view === "detail") this.state.scrollDetailByDelta(event.wheelDelta);
      else this.state.scrollListByDelta(event.wheelDelta);
      this.tui.requestRender();
      return { handled: true };
    }
    const outcome = this.state.handleListMouse(event, this.lastHitMap);
    if (outcome.action) {
      this.closeWith(outcome.action);
      return outcome.result;
    }
    if (outcome.render) this.tui.requestRender();
    return outcome.result;
  }

  invalidate(): void {
    this.state.invalidateDetailCache();
  }

  dispose(): void {
    this.closed = true;
    if (this.tickTimer !== null) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  forceClose(): void {
    this.closeWith({ kind: "close" });
  }

  closeWithAction(action: SubagentDashboardAction): void {
    this.closeWith(action);
  }

  private syncTicker(): void {
    const hasRunning = this.state.snapshot.data.running.length > 0;
    if (!hasRunning && this.tickTimer !== null) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
      return;
    }
    if (hasRunning && this.tickTimer === null) {
      this.tickTimer = setInterval(() => {
        if (!this.closed) this.tui.requestRender();
      }, LIVE_TICK_MS);
      this.tickTimer.unref?.();
    }
  }

  private closeWith(action: SubagentDashboardAction): void {
    if (this.closed) return;
    this.closed = true;
    this.dispose();
    this.onAction(action);
  }
}

function resolveDashboardAgentRow(
  shared: {
    configDefaultModel?: string; configDefaultEffort?: SubagentEffort;
    overrides: ReturnType<typeof readSessionSubagentOverrides>; ctx: ExtensionContext;
    routingRoutes: TeaEffectiveConfig["routing"]["routes"] | undefined;
    parentModelLabel: string; parentThinking: unknown;
  },
  row: {
    name: string; isDefault: boolean; capability: DashboardAgentItem["capability"];
    description: string; card?: ResolvedAgentCards["agents"][number]; unresolvedLabel: string;
  },
): DashboardAgentItem {
  const m = resolveEffectiveSubagentModel({
    card: row.card, configDefaultModel: shared.configDefaultModel, overrides: shared.overrides,
    ctx: shared.ctx, capability: row.capability, routingRoutes: shared.routingRoutes,
  });
  const e = resolveEffectiveSubagentEffort({
    card: row.card, configDefaultEffort: shared.configDefaultEffort, overrides: shared.overrides,
    parentThinkingLevel: (m.ok ? m.thinkingLevel : undefined) ?? shared.parentThinking,
  });
  return {
    name: row.name, isDefault: row.isDefault, capability: row.capability, description: row.description,
    modelLabel: m.ok ? formatModelRef(m.model) ?? shared.parentModelLabel : row.unresolvedLabel,
    effortLabel: e.thinkingLevel ?? "default", effortPolicy: e.effortPolicy,
  };
}

export function buildSubagentDashboardData(params: {
  ctx: ExtensionContext; effective: TeaEffectiveConfig; mounted: ResolvedAgentCards;
  historyStore: SubagentRunHistoryStore; bgManager: BackgroundSubagentManager;
  foregroundTracker?: ForegroundSubagentTracker;
}): SubagentDashboardData {
  const overrides = readSessionSubagentOverrides(params.ctx);
  const shared = {
    configDefaultModel: params.effective.subagents.defaultModel,
    configDefaultEffort: params.effective.subagents.defaultEffort,
    overrides, ctx: params.ctx, routingRoutes: params.effective.routing?.routes,
    parentModelLabel: formatModelRef(params.ctx.model) ?? "(parent)",
    parentThinking: isVirtualModelLike(params.ctx.model) ? undefined : (params.ctx as { thinkingLevel?: unknown }).thinkingLevel,
  };
  const defaultAgent = resolveDashboardAgentRow(shared, {
    name: "default", isDefault: true, capability: params.effective.subagents.defaultCapability,
    description: "Built-in isolated subagent when no @role is specified", unresolvedLabel: "invalid",
  });
  const roleAgents: DashboardAgentItem[] = params.mounted.agents.map((card) =>
    resolveDashboardAgentRow(shared, {
      name: card.name, isDefault: false, capability: card.capability,
      description: card.description, card, unresolvedLabel: "unresolved",
    }),
  );

  const overrideCount =
    (overrides.defaultModel ? 1 : 0) +
    (overrides.defaultEffort ? 1 : 0) +
    Object.keys(overrides.profiles).length;

  return {
    running: [...params.bgManager.listRunning(), ...(params.foregroundTracker?.listRunning() ?? [])],
    history: params.historyStore.list(),
    agents: [defaultAgent, ...roleAgents],
    completedIdMap: {
      ...params.bgManager.getCompletedHistoryIdMap(),
      ...(params.foregroundTracker?.getCompletedHistoryIdMap() ?? {}),
    },
    settings: {
      defaultModelLabel: defaultAgent.modelLabel,
      defaultEffortLabel: defaultAgent.effortLabel,
      sessionOverrideCount: overrideCount,
      defaultMaxTurns: DEFAULT_SUBAGENT_MAX_TURNS,
      defaultTimeoutSec: Math.round(DEFAULT_SUBAGENT_TIMEOUT_MS / 1000),
    },
  };
}

function applyEffortCycle(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  role: string | undefined,
  nextEffort: SubagentEffort | "clear",
): void {
  if (role && isForbiddenRoleKey(role)) return;
  updateSessionOverrideField(pi, ctx, "effort", role, nextEffort === "clear" ? null : nextEffort);
  const target = role ? `@${role}` : "default";
  ctx.ui.notify(
    nextEffort === "clear" ? `Cleared session effort override for ${target}.` : `Set session effort for ${target} to ${nextEffort}.`,
    "info",
  );
}

const CLEAR_OVERRIDE_LABEL = "(clear override — inherit default)";

interface SelectUiLike {
  select?: (title: string, options: string[], opts?: { signal?: AbortSignal }) => Promise<string | undefined>;
}

function updateSessionOverrideField(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  kind: "model" | "effort",
  role: string | undefined,
  value: string | null,
): void {
  if (role && isForbiddenRoleKey(role)) return;
  const next = cloneSessionOverrides(readSessionSubagentOverrides(ctx));
  if (role) {
    const existing = Object.hasOwn(next.profiles, role) ? next.profiles[role] : undefined;
    const roleEntry = { ...(existing ?? {}) };
    if (value === null) delete roleEntry[kind];
    else if (kind === "model") roleEntry.model = value;
    else roleEntry.effort = value as SubagentEffort;
    next.profiles[role] = roleEntry;
    pruneEmptyRoleOverride(next, role);
  } else if (kind === "model") {
    if (value === null) delete next.defaultModel;
    else next.defaultModel = value;
  } else if (value === null) {
    delete next.defaultEffort;
  } else {
    next.defaultEffort = value as SubagentEffort;
  }
  persistSessionSubagentOverrides(pi, ctx, next);
}

async function commitDashboardOverrideSelection(params: {
  pi: ExtensionAPI; ctx: ExtensionContext; env: NodeJS.ProcessEnv;
  kind: "model" | "effort"; role: string | undefined; value: string | null; saveTarget?: SubagentConfigTarget;
  panel: TeaSubagentDashboard; loadData: () => SubagentDashboardData; isCurrent: () => boolean;
}): Promise<void> {
  const { pi, ctx, env, kind, role, value, saveTarget, panel, loadData, isCurrent } = params;
  const targetLabel = role ? `@${role}` : "default";
  if (saveTarget) {
    const saved = await persistSubagentConfigUpdate(resolveTeaHome(env), buildSubagentConfigPatch(kind, role, value), env, saveTarget);
    if (!isCurrent()) return;
    if (!saved.ok) {
      ctx.ui?.notify?.(saved.error, "warning");
      return;
    }
    updateSessionOverrideField(pi, ctx, kind, role, null);
    const verb = value === null ? `Cleared ${targetLabel} ${kind}` : `Set ${targetLabel} ${kind} to ${value}`;
    ctx.ui?.notify?.(`${verb} and saved to ${saved.configPath}.`, "info");
    panel.refreshData(loadData());
    return;
  }
  updateSessionOverrideField(pi, ctx, kind, role, value);
  const verb = value === null ? `Cleared session ${kind} override for ${targetLabel}.` : `Set session ${kind} for ${targetLabel} to ${value}.`;
  ctx.ui?.notify?.(verb, "info");
  panel.refreshData(loadData());
}

async function commitDashboardModelAndEffort(params: {
  pi: ExtensionAPI; ctx: ExtensionContext; env: NodeJS.ProcessEnv;
  role: string | undefined; modelValue: string | null; effortValue?: SubagentEffort; saveTarget?: SubagentConfigTarget;
  panel: TeaSubagentDashboard; loadData: () => SubagentDashboardData; isCurrent: () => boolean;
}): Promise<void> {
  const { pi, ctx, env, role, modelValue, effortValue, saveTarget, panel, loadData, isCurrent } = params;
  const targetLabel = role ? `@${role}` : "default";
  const effortSuffix = effortValue ? ` · effort: ${effortValue}` : "";
  if (saveTarget) {
    const saved = await persistSubagentModelAndEffort({
      teaHome: resolveTeaHome(env), env, target: saveTarget, role, modelValue, effortValue,
    });
    if (!isCurrent()) return;
    if (!saved.ok) {
      if (saved.modelSaved) {
        updateSessionOverrideField(pi, ctx, "model", role, null);
        panel.refreshData(loadData());
      }
      ctx.ui?.notify?.(saved.error, "warning");
      return;
    }
    updateSessionOverrideField(pi, ctx, "model", role, null);
    if (effortValue !== undefined) updateSessionOverrideField(pi, ctx, "effort", role, null);
    const verb = modelValue === null ? `Cleared ${targetLabel} model` : `Set ${targetLabel} model to ${modelValue}${effortSuffix}`;
    ctx.ui?.notify?.(`${verb} and saved to ${saved.configPath}.`, "info");
    panel.refreshData(loadData());
    return;
  }
  updateSessionOverrideField(pi, ctx, "model", role, modelValue);
  if (effortValue !== undefined) updateSessionOverrideField(pi, ctx, "effort", role, effortValue);
  const verb = modelValue === null
    ? `Cleared session model override for ${targetLabel}.`
    : `Set session model for ${targetLabel} to ${modelValue}${effortSuffix}.`;
  ctx.ui?.notify?.(verb, "info");
  panel.refreshData(loadData());
}

async function selectSubagentModelInPlace(params: {
  pi: ExtensionAPI; ctx: ExtensionContext; env: NodeJS.ProcessEnv;
  role: string | undefined; target: string;
  panel: TeaSubagentDashboard; loadData: () => SubagentDashboardData;
  signal: AbortSignal; isCurrent: () => boolean;
}): Promise<void> {
  const { pi, ctx, env, role, target, panel, loadData, signal, isCurrent } = params;
  const agentRow = panel.state.snapshot.data.agents.find((a) => (role ? a.name === role : a.isDefault));
  const currentModelRef = agentRow?.modelLabel.includes("/") ? agentRow.modelLabel : undefined;
  const currentEffort = agentRow?.effortLabel.split(" ")[0];
  const picked = await pickSubagentModelWithEffortCascade({
    ctx, title: `Select model for ${target}`, targetLabel: target,
    customGroups: loadModelGroupsSafe(ctx.cwd, env), currentModelRef, currentEffort, clearLabel: CLEAR_OVERRIDE_LABEL, signal, env,
  });
  if (!isCurrent() || signal.aborted) return;
  if (picked.kind === "no_models") { panel.closeWithAction({ kind: "prefill_model", role }); return; }
  if (picked.kind === "cancel") return;
  const persistence =
    picked.kind === "select" && picked.skipSavePrompt
      ? { cancelled: false as const, saveTarget: undefined }
      : await promptSubagentSaveTarget(ctx.ui as SelectUiLike, env, signal);
  if (persistence.cancelled || signal.aborted || !isCurrent()) return;
  await commitDashboardModelAndEffort({
    pi, ctx, env, role,
    modelValue: picked.kind === "clear" ? null : picked.modelRef,
    effortValue: picked.kind === "select" ? picked.effort : undefined,
    saveTarget: persistence.saveTarget, panel, loadData, isCurrent,
  });
}

async function selectSubagentSettingInPlace(params: {
  pi: ExtensionAPI; ctx: ExtensionContext; env: NodeJS.ProcessEnv;
  kind: "model" | "effort"; role: string | undefined;
  panel: TeaSubagentDashboard; loadData: () => SubagentDashboardData;
  signal: AbortSignal; isCurrent: () => boolean;
}): Promise<void> {
  const { pi, ctx, env, kind, role, panel, loadData, signal, isCurrent } = params;
  const target = role ? `@${role}` : "default subagents";
  if (kind === "model") {
    await selectSubagentModelInPlace({ pi, ctx, env, role, target, panel, loadData, signal, isCurrent });
    return;
  }
  const agentRow = panel.state.snapshot.data.agents.find((a) => (role ? a.name === role : a.isDefault));
  const picked = await pickSubagentEffortOnly({
    ctx,
    targetLabel: target,
    currentModelRef: agentRow?.modelLabel.includes("/") ? agentRow.modelLabel : undefined,
    currentEffort: agentRow?.effortLabel.split(" ")[0],
    canClear: agentRow?.effortPolicy !== "inherit_parent",
    clearLabel: CLEAR_OVERRIDE_LABEL,
    signal,
  });
  if (!isCurrent() || signal.aborted || picked.kind === "cancel") return;
  if (picked.kind === "unsupported") {
    ctx.ui?.notify?.(`Model for ${target} does not support adjustable effort.`, "info");
    return;
  }
  const persistence = await promptSubagentSaveTarget(ctx.ui as SelectUiLike, env, signal);
  if (persistence.cancelled || signal.aborted || !isCurrent()) return;
  await commitDashboardOverrideSelection({
    pi, ctx, env, kind: "effort", role,
    value: picked.kind === "select" ? picked.effort : null,
    saveTarget: persistence.saveTarget, panel, loadData, isCurrent,
  });
}

function applyDashboardAction(
  action: SubagentDashboardAction,
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  bgManager: BackgroundSubagentManager,
  foregroundTracker?: ForegroundSubagentTracker,
): void {
  if (action.kind === "close") return;
  if (action.kind === "prefill_resume") {
    ctx.ui.setEditorText(`/agents resume #${action.runId} `);
    return;
  }
  if (action.kind === "prefill_launch") {
    ctx.ui.setEditorText(action.agentName ? `/agents @${action.agentName} ` : "/agents ");
    return;
  }
  if (action.kind === "prefill_model" || action.kind === "select_model") {
    ctx.ui.setEditorText(action.role ? `/agents model @${action.role} ` : "/agents model ");
    return;
  }
  if (action.kind === "stop_bg") {
    const ok = bgManager.stop(action.bgId) || (foregroundTracker?.stop(action.bgId) ?? false);
    ctx.ui.notify(ok ? `Stopping subagent #${action.bgId}...` : `Subagent #${action.bgId} is no longer running.`, ok ? "info" : "warning");
    return;
  }
  if (action.kind === "cycle_effort") {
    applyEffortCycle(pi, ctx, action.role, action.nextEffort);
    return;
  }
  persistSessionSubagentOverrides(pi, ctx, createEmptySessionOverrides());
  ctx.ui.notify("Cleared all session subagent overrides.", "info");
}

function createDashboardLiveActionHandler(params: {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  env: NodeJS.ProcessEnv;
  bgManager: BackgroundSubagentManager;
  foregroundTracker?: ForegroundSubagentTracker;
  panel: TeaSubagentDashboard;
  loadData: () => SubagentDashboardData;
  isCurrent: () => boolean;
  selectAbortRef: { current: AbortController | null };
}): (liveAction: SubagentDashboardAction) => void {
  const { pi, ctx, env, bgManager, foregroundTracker, panel, loadData, isCurrent, selectAbortRef } = params;
  let modalOpen = false;
  return (liveAction) => {
    if (!isCurrent()) return;
    const hasSelectUi = typeof (ctx.ui as SelectUiLike | undefined)?.select === "function";
    const selectKind: "model" | "effort" | null =
      liveAction.kind === "select_model"
        ? "model"
        : liveAction.kind === "cycle_effort" && hasSelectUi
          ? "effort"
          : null;
    if (!selectKind) {
      applyDashboardAction(liveAction, pi, ctx, bgManager, foregroundTracker);
      panel.refreshData(loadData());
      return;
    }
    if (modalOpen) return;
    modalOpen = true;
    const ac = new AbortController();
    selectAbortRef.current = ac;
    const role = liveAction.kind === "select_model" || liveAction.kind === "cycle_effort" ? liveAction.role : undefined;
    void selectSubagentSettingInPlace({
      pi,
      ctx,
      env,
      kind: selectKind,
      role,
      panel,
      loadData,
      signal: ac.signal,
      isCurrent,
    })
      .catch((err) => {
        if (isCurrent() && !ac.signal.aborted) {
          const msg = err instanceof Error ? err.message : String(err);
          ctx.ui?.notify?.(`Failed to select subagent ${selectKind}: ${msg}`, "warning");
        }
      })
      .finally(() => {
        if (selectAbortRef.current === ac) selectAbortRef.current = null;
        modalOpen = false;
      });
  };
}

export async function openSubagentDashboard(params: {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  loadData: () => SubagentDashboardData;
  loadLiveRuns?: () => Pick<SubagentDashboardData, "running" | "history" | "completedIdMap">;
  bgManager: BackgroundSubagentManager;
  foregroundTracker?: ForegroundSubagentTracker;
  env?: NodeJS.ProcessEnv;
  initialRunId?: string;
  getEpoch?: () => number;
  setActiveCloser?: (close: (() => void) | null) => void;
}): Promise<void> {
  const { pi, ctx, loadData, loadLiveRuns, bgManager, foregroundTracker, env = process.env, initialRunId, getEpoch, setActiveCloser } = params;
  if (!isInteractiveTuiMode(ctx) || typeof ctx.ui?.custom !== "function") {
    ctx.ui?.notify?.("Interactive /agents dashboard requires TUI mode.", "warning");
    return;
  }

  const initialData = loadData();
  if (initialRunId) {
    const normalizedId = initialRunId.trim().replace(/^#/, "");
    const found = initialData.running.some((r) => r.id === normalizedId) || initialData.history.some((h) => h.id === normalizedId);
    if (!found) { ctx.ui?.notify?.(`No subagent run found with id "${initialRunId}".`, "warning"); return; }
  }

  const startEpoch = getEpoch ? getEpoch() : 0;
  let panelRef: TeaSubagentDashboard | null = null;
  let closed = false;
  const selectAbortRef: { current: AbortController | null } = { current: null };
  const isCurrent = () => !closed && (!getEpoch || getEpoch() === startEpoch);
  const onRunsChange = () => {
    if (isCurrent()) (loadLiveRuns ? panelRef?.refreshLiveRuns(loadLiveRuns()) : panelRef?.refreshData(loadData()));
  };
  bgManager.setOnChange(onRunsChange);
  foregroundTracker?.setOnChange(onRunsChange);
  let action: SubagentDashboardAction | undefined;
  try {
    action = await ctx.ui.custom<SubagentDashboardAction>((tui, theme, _kb, done) => {
      let liveHandler: ((liveAction: SubagentDashboardAction) => void) | undefined;
      const panel = new TeaSubagentDashboard(initialData, tui, theme as FooterThemeAdapter, done, initialRunId, (a) => liveHandler?.(a));
      liveHandler = createDashboardLiveActionHandler({ pi, ctx, env, bgManager, foregroundTracker, panel, loadData, isCurrent, selectAbortRef });
      panelRef = panel;
      setActiveCloser?.(() => { selectAbortRef.current?.abort(); panel.forceClose(); });
      return panel;
    });
  } finally {
    closed = true;
    selectAbortRef.current?.abort();
    selectAbortRef.current = null;
    setActiveCloser?.(null);
    bgManager.setOnChange(undefined);
    foregroundTracker?.setOnChange(undefined);
    const activePanel = panelRef as TeaSubagentDashboard | null;
    activePanel?.dispose();
    panelRef = null;
  }

  if ((getEpoch && getEpoch() !== startEpoch) || !action) return;
  applyDashboardAction(action, pi, ctx, bgManager, foregroundTracker);
}
