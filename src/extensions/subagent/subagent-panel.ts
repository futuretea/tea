import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type ResolvedAgentCards, formatModelRef } from "../../core/agent-cards.js";
import type { SubagentEffort, TeaEffectiveConfig } from "../../core/config-schema.js";
import { isVirtualModelLike } from "../../core/config/routing/config.js";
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
  resolvePositiveTerminalRows,
} from "../../core/tui/action-hint.js";
import type { FooterThemeAdapter } from "../../core/tui/tui-primitives.js";
import { isInteractiveTuiMode } from "../session/branch-state.js";
import type { BackgroundSubagentManager } from "./background-manager.js";
import type { ForegroundSubagentTracker } from "./foreground-tracker.js";
import {
  readSessionSubagentOverrides,
  resolveEffectiveSubagentEffort,
  resolveEffectiveSubagentModel,
} from "./subagent-overrides.js";
import { applyDashboardAction, createDashboardLiveActionHandler } from "./subagent-panel-actions.js";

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
          action.kind === "steer_running" ||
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
}): SubagentDashboardData {
  const overrides = readSessionSubagentOverrides(params.ctx);
  const shared = {
    team: params.effective.team,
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
