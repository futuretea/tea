import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type ResolvedAgentCards, formatModelRef } from "../../core/agent-cards.js";
import type { EffectsDisplayMode, SubagentEffort, TeaEffectiveConfig } from "../../core/config-schema.js";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import {
  DEFAULT_EFFECTS_MODE,
  TUI_EFFECTS_CHANGED_EVENT,
  isTerminalColorDisabled,
  normalizeEffectsDisplayMode,
  resolveEffectiveEffectsState,
} from "../../core/config/display-config.js";
import { resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import { isVirtualModelLike } from "../../core/config/routing/config.js";
import { FLOW_RAIL_MIN_PANEL_WIDTH, hasActiveFlowRailAnimation } from "../../core/subagent/flow-rail.js";
import type { SubagentRunHistoryStore } from "../../core/subagent/run-history.js";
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
  computeBoundedListWindow,
  resolvePositiveTerminalRows,
} from "../../core/tui/action-hint.js";
import type { FooterThemeAdapter } from "../../core/tui/tui-primitives.js";
import { isInteractiveTuiMode } from "../session/branch-state.js";
import { resolveSessionTeam } from "../router/team/session-state.js";
import type { BackgroundSubagentManager } from "./background-manager.js";
import type { ForegroundSubagentTracker } from "./foreground-tracker.js";
import {
  readSessionSubagentOverrides,
  resolveEffectiveSubagentEffort,
  resolveEffectiveSubagentModel,
} from "./subagent-overrides.js";
import { applyDashboardAction, createDashboardLiveActionHandler } from "./subagent-panel-actions.js";

const LIVE_TICK_MS = 1000;
const FLOW_ANIM_TICK_MS = 80;

export interface SubagentDashboardTui {
  requestRender(): void;
  readonly terminal?: { readonly rows?: number; readonly columns?: number };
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
  private tickIntervalMs = 0;
  private lastRenderWidth = 0;
  private modalPaused = false;
  private effectsMode: EffectsDisplayMode;

  constructor(
    data: SubagentDashboardData,
    tui: SubagentDashboardTui,
    theme: FooterThemeAdapter,
    onAction: (action: SubagentDashboardAction) => void,
    initialRunId?: string,
    onLiveAction?: (action: SubagentDashboardAction) => void,
    effectsMode: EffectsDisplayMode = DEFAULT_EFFECTS_MODE,
  ) {
    this.state = new SubagentDashboardState(data, initialRunId);
    this.tui = tui;
    this.theme = theme;
    this.onAction = onAction;
    this.onLiveAction = onLiveAction;
    this.effectsMode = effectsMode;
    this.syncTicker();
  }

  setEffectsMode(mode: EffectsDisplayMode): void {
    if (this.closed || this.effectsMode === mode) return;
    this.effectsMode = mode;
    this.syncTicker();
    this.tui.requestRender();
  }

  setModalPaused(paused: boolean): void {
    if (this.closed || this.modalPaused === paused) return;
    this.modalPaused = paused;
    this.syncTicker();
    if (!paused) this.tui.requestRender();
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
          action.kind === "steer_running" ||
          action.kind === "clear_overrides")
      ) {
        this.onLiveAction(action);
        return;
      }
      this.closeWith(action);
      return;
    }
    this.syncTicker();
    this.tui.requestRender();
  }

  render(width: number): string[] {
    this.lastRenderWidth = width;
    const terminalRows = resolvePositiveTerminalRows(this.tui.terminal?.rows, process.stdout.rows);
    const lines = renderSubagentDashboard(this.state, width, this.theme, undefined, {
      terminalRows,
      effectsMode: this.effectsMode,
      onHitMap: (map) => { this.lastHitMap = map; },
    });
    this.syncTicker();
    return lines;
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
    if (outcome.render) {
      this.syncTicker();
      this.tui.requestRender();
    }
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
      this.tickIntervalMs = 0;
    }
  }

  forceClose(): void {
    this.closeWith({ kind: "close" });
  }

  closeWithAction(action: SubagentDashboardAction): void {
    this.closeWith(action);
  }

  private resolveDesiredTickMs(nowMs = Date.now()): number {
    if (this.modalPaused) return 0;
    const snap = this.state.snapshot;
    const knownWidth = this.lastRenderWidth > 0 ? this.lastRenderWidth : this.tui.terminal?.columns;
    const wideEnough = knownWidth === undefined || knownWidth >= FLOW_RAIL_MIN_PANEL_WIDTH;
    const win = computeBoundedListWindow(
      snap.runRows.length,
      snap.runIndex,
      this.state.getListViewportRows(),
      this.state.getRunWindowStart(),
    );
    const visibleRows = snap.runRows.slice(win.start, win.end);
    const animateFlow =
      wideEnough &&
      snap.view === "list" &&
      snap.tab === "runs" &&
      hasActiveFlowRailAnimation(visibleRows, nowMs, this.effectsMode);
    if (animateFlow) return FLOW_ANIM_TICK_MS;
    return snap.data.running.length > 0 ? LIVE_TICK_MS : 0;
  }

  private syncTicker(): void {
    const desired = this.closed ? 0 : this.resolveDesiredTickMs();
    if (desired === this.tickIntervalMs) return;
    if (this.tickTimer !== null) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    this.tickIntervalMs = desired;
    if (desired > 0) {
      this.tickTimer = setInterval(() => {
        if (this.closed) return;
        this.syncTicker();
        this.tui.requestRender();
      }, desired);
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
    team: TeaEffectiveConfig["team"];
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
    card: row.card, team: shared.team, overrides: shared.overrides,
    ctx: shared.ctx, capability: row.capability, routingRoutes: shared.routingRoutes,
  });
  const e = resolveEffectiveSubagentEffort({
    card: row.card, team: shared.team, inferredTeamRole: m.ok ? m.inferredTeamRole : undefined, overrides: shared.overrides,
    parentThinkingLevel: (m.ok ? m.thinkingLevel : undefined) ?? shared.parentThinking,
  });
  const modelLabel = !m.ok
    ? row.unresolvedLabel
    : m.routeBinding
      ? `tea/${m.routeBinding.route.id}`
      : formatModelRef(m.model) ?? shared.parentModelLabel;
  return {
    name: row.name, isDefault: row.isDefault, capability: row.capability, description: row.description,
    modelLabel,
    effortLabel: m.ok && m.routeBinding ? "route" : (e.thinkingLevel ?? "default"),
    effortPolicy: e.effortPolicy,
  };
}

export function buildSubagentDashboardData(params: {
  ctx: ExtensionContext; effective: TeaEffectiveConfig; mounted: ResolvedAgentCards;
  historyStore: SubagentRunHistoryStore; bgManager: BackgroundSubagentManager;
  foregroundTracker?: ForegroundSubagentTracker;
  env?: NodeJS.ProcessEnv;
}): SubagentDashboardData {
  const overrides = readSessionSubagentOverrides(params.ctx);
  const shared = {
    team: resolveSessionTeam(params.ctx, params.effective.team, params.env).slots,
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
    history: params.historyStore.listWithPersisted(params.ctx.cwd),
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

function subscribeDashboardEffects(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  onMode: (mode: EffectsDisplayMode) => void,
): { readonly initialMode: EffectsDisplayMode; readonly unsubscribe: () => void } {
  const displayCfg = resolveEffectiveConfigCached(resolveTeaHome(env), ctx.cwd || process.cwd(), env).effective.display;
  const muted = isTerminalColorDisabled(env);
  const initialMode = muted ? "off" : resolveEffectiveEffectsState(displayCfg, env).mode;
  let offEffects: (() => void) | undefined;
  if (!muted && typeof pi.events?.on === "function") {
    offEffects = pi.events.on(TUI_EFFECTS_CHANGED_EVENT, (payload: unknown) => {
      const rec = payload as { mode?: unknown; enabled?: unknown } | undefined;
      const next = normalizeEffectsDisplayMode(rec?.mode ?? rec?.enabled);
      if (next) onMode(next);
    });
  }
  return { initialMode, unsubscribe: () => { offEffects?.(); } };
}

function hasInitialDashboardRun(data: SubagentDashboardData, initialRunId: string): boolean {
  const normalizedId = initialRunId.trim().replace(/^#/, "");
  return data.running.some((r) => r.id === normalizedId) || data.history.some((h) => h.id === normalizedId);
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
  if (initialRunId && !hasInitialDashboardRun(initialData, initialRunId)) {
    ctx.ui?.notify?.(`No subagent run found with id "${initialRunId}".`, "warning");
    return;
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
  const effectsSub = subscribeDashboardEffects(pi, ctx, env, (next) => {
    if (isCurrent()) panelRef?.setEffectsMode(next);
  });
  let action: SubagentDashboardAction | undefined;
  try {
    action = await ctx.ui.custom<SubagentDashboardAction>((tui, theme, _kb, done) => {
      let liveHandler: ((liveAction: SubagentDashboardAction) => void) | undefined;
      const panel = new TeaSubagentDashboard(
        initialData, tui, theme as FooterThemeAdapter, done, initialRunId, (a) => liveHandler?.(a), effectsSub.initialMode,
      );
      liveHandler = createDashboardLiveActionHandler({ pi, ctx, env, bgManager, foregroundTracker, panel, loadData, isCurrent, selectAbortRef });
      panelRef = panel;
      setActiveCloser?.(() => { selectAbortRef.current?.abort(); panel.forceClose(); });
      return panel;
    });
  } finally {
    closed = true;
    effectsSub.unsubscribe();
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
