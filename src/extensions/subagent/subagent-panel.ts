import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type ResolvedAgentCards, formatModelRef } from "../../core/agent-cards.js";
import type { SubagentEffort, TeaEffectiveConfig } from "../../core/config-layers.js";
import type { SubagentRunHistoryStore } from "../../core/subagent-activity.js";
import { renderSubagentDashboard } from "../../core/subagent/panel-render.js";
import {
  type DashboardAgentItem,
  type SubagentDashboardAction,
  type SubagentDashboardData,
  SubagentDashboardState,
} from "../../core/subagent/panel-state.js";
import { DEFAULT_SUBAGENT_MAX_TURNS, DEFAULT_SUBAGENT_TIMEOUT_MS } from "../../core/subagent/subagent-isolation.js";
import type { FooterThemeAdapter } from "../../core/tui-footer.js";
import { isInteractiveTuiMode } from "../session/branch-state.js";
import {
  cloneSessionOverrides,
  createEmptySessionOverrides,
  isForbiddenRoleKey,
  listAuthenticatedModelRefs,
  persistSessionSubagentOverrides,
  pruneEmptyRoleOverride,
  readSessionSubagentOverrides,
  resolveEffectiveSubagentEffort,
  resolveEffectiveSubagentModel,
} from "../subagent-overrides.js";
import type { BackgroundSubagentManager } from "./background-manager.js";

const LIVE_TICK_MS = 1000;

export interface SubagentDashboardTui {
  requestRender(): void;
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
    return renderSubagentDashboard(this.state, width, this.theme);
  }

  invalidate(): void {
    // Stateless per-width rendering.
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

export function buildSubagentDashboardData(params: {
  ctx: ExtensionContext;
  effective: TeaEffectiveConfig;
  mounted: ResolvedAgentCards;
  historyStore: SubagentRunHistoryStore;
  bgManager: BackgroundSubagentManager;
}): SubagentDashboardData {
  const overrides = readSessionSubagentOverrides(params.ctx);
  const parentModelLabel = formatModelRef(params.ctx.model) ?? "(parent)";
  const parentThinking = (params.ctx as { thinkingLevel?: unknown }).thinkingLevel;
  const defaultModelResolved = resolveEffectiveSubagentModel({
    card: undefined,
    configDefaultModel: params.effective.subagents.defaultModel,
    overrides,
    ctx: params.ctx,
  });
  const defaultEffortResolved = resolveEffectiveSubagentEffort({
    card: undefined,
    configDefaultEffort: params.effective.subagents.defaultEffort,
    overrides,
    parentThinkingLevel: parentThinking,
  });

  const defaultAgent: DashboardAgentItem = {
    name: "default",
    isDefault: true,
    capability: params.effective.subagents.defaultCapability,
    modelLabel: defaultModelResolved.ok ? formatModelRef(defaultModelResolved.model) ?? parentModelLabel : "invalid",
    effortLabel: defaultEffortResolved.thinkingLevel ?? "default",
    effortPolicy: defaultEffortResolved.effortPolicy,
    description: "Built-in isolated subagent when no @role is specified",
  };

  const roleAgents: DashboardAgentItem[] = params.mounted.agents.map((card) => {
    const m = resolveEffectiveSubagentModel({
      card,
      configDefaultModel: params.effective.subagents.defaultModel,
      overrides,
      ctx: params.ctx,
    });
    const e = resolveEffectiveSubagentEffort({
      card,
      configDefaultEffort: params.effective.subagents.defaultEffort,
      overrides,
      parentThinkingLevel: parentThinking,
    });
    return {
      name: card.name,
      isDefault: false,
      capability: card.capability,
      modelLabel: m.ok ? formatModelRef(m.model) ?? parentModelLabel : "unresolved",
      effortLabel: e.thinkingLevel ?? "default",
      effortPolicy: e.effortPolicy,
      description: card.description,
    };
  });

  const overrideCount =
    (overrides.defaultModel ? 1 : 0) +
    (overrides.defaultEffort ? 1 : 0) +
    Object.keys(overrides.profiles).length;

  return {
    running: params.bgManager.listRunning(),
    history: params.historyStore.list(),
    agents: [defaultAgent, ...roleAgents],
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
  const next = cloneSessionOverrides(readSessionSubagentOverrides(ctx));
  if (role) {
    const existing = Object.hasOwn(next.profiles, role) ? next.profiles[role] : undefined;
    const roleEntry = { ...(existing ?? {}) };
    if (nextEffort === "clear") delete roleEntry.effort;
    else roleEntry.effort = nextEffort;
    next.profiles[role] = roleEntry;
    pruneEmptyRoleOverride(next, role);
  } else if (nextEffort === "clear") {
    delete next.defaultEffort;
  } else {
    next.defaultEffort = nextEffort;
  }
  persistSessionSubagentOverrides(pi, ctx, next);
  const target = role ? `@${role}` : "default";
  ctx.ui.notify(
    nextEffort === "clear" ? `Cleared session effort override for ${target}.` : `Set session effort for ${target} to ${nextEffort}.`,
    "info",
  );
}

const CLEAR_MODEL_OVERRIDE_LABEL = "(clear override — inherit default)";

function applyModelOverrideUpdate(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  role: string | undefined,
  modelRef: string | "clear",
): void {
  if (role && isForbiddenRoleKey(role)) return;
  const next = cloneSessionOverrides(readSessionSubagentOverrides(ctx));
  if (role) {
    const existing = Object.hasOwn(next.profiles, role) ? next.profiles[role] : undefined;
    const roleEntry = { ...(existing ?? {}) };
    if (modelRef === "clear") delete roleEntry.model;
    else roleEntry.model = modelRef;
    next.profiles[role] = roleEntry;
    pruneEmptyRoleOverride(next, role);
  } else if (modelRef === "clear") {
    delete next.defaultModel;
  } else {
    next.defaultModel = modelRef;
  }
  persistSessionSubagentOverrides(pi, ctx, next);
  const target = role ? `@${role}` : "default";
  ctx.ui.notify(
    modelRef === "clear" ? `Cleared session model override for ${target}.` : `Set session model for ${target} to ${modelRef}.`,
    "info",
  );
}

async function selectModelInPlace(params: {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  role: string | undefined;
  panel: TeaSubagentDashboard;
  loadData: () => SubagentDashboardData;
  signal: AbortSignal;
  isCurrent: () => boolean;
}): Promise<void> {
  const { pi, ctx, role, panel, loadData, signal, isCurrent } = params;
  const uiWithSelect = ctx.ui as {
    select?: (title: string, options: string[], opts?: { signal?: AbortSignal }) => Promise<string | undefined>;
  };
  const models = listAuthenticatedModelRefs(ctx.modelRegistry);
  if (typeof uiWithSelect.select !== "function" || models.length === 0) {
    panel.closeWithAction({ kind: "prefill_model", role });
    return;
  }
  const target = role ? `@${role}` : "default subagents";
  const chosen = await uiWithSelect.select(`Select model for ${target}`, [CLEAR_MODEL_OVERRIDE_LABEL, ...models], { signal });
  if (!chosen || signal.aborted || !isCurrent()) return;
  applyModelOverrideUpdate(pi, ctx, role, chosen === CLEAR_MODEL_OVERRIDE_LABEL ? "clear" : chosen);
  panel.refreshData(loadData());
}

function applyDashboardAction(
  action: SubagentDashboardAction,
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  bgManager: BackgroundSubagentManager,
): void {
  if (action.kind === "close") return;
  if (action.kind === "prefill_resume") {
    ctx.ui.setEditorText(`/subagent resume #${action.runId} `);
    return;
  }
  if (action.kind === "prefill_launch") {
    ctx.ui.setEditorText(action.agentName ? `/subagent @${action.agentName} ` : "/subagent ");
    return;
  }
  if (action.kind === "prefill_model" || action.kind === "select_model") {
    ctx.ui.setEditorText(action.role ? `/subagent model @${action.role} ` : "/subagent model ");
    return;
  }
  if (action.kind === "stop_bg") {
    const ok = bgManager.stop(action.bgId);
    ctx.ui.notify(ok ? `Stopping background subagent #${action.bgId}...` : `Background subagent #${action.bgId} is no longer running.`, ok ? "info" : "warning");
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
  bgManager: BackgroundSubagentManager;
  panel: TeaSubagentDashboard;
  loadData: () => SubagentDashboardData;
  isCurrent: () => boolean;
  selectAbortRef: { current: AbortController | null };
}): (liveAction: SubagentDashboardAction) => void {
  const { pi, ctx, bgManager, panel, loadData, isCurrent, selectAbortRef } = params;
  let modalOpen = false;
  return (liveAction) => {
    if (!isCurrent()) return;
    if (liveAction.kind !== "select_model") {
      applyDashboardAction(liveAction, pi, ctx, bgManager);
      panel.refreshData(loadData());
      return;
    }
    if (modalOpen) return;
    modalOpen = true;
    const ac = new AbortController();
    selectAbortRef.current = ac;
    void selectModelInPlace({
      pi,
      ctx,
      role: liveAction.role,
      panel,
      loadData,
      signal: ac.signal,
      isCurrent,
    })
      .catch((err) => {
        if (isCurrent() && !ac.signal.aborted) {
          const msg = err instanceof Error ? err.message : String(err);
          ctx.ui?.notify?.(`Failed to select subagent model: ${msg}`, "warning");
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
  bgManager: BackgroundSubagentManager;
  initialRunId?: string;
  getEpoch?: () => number;
  setActiveCloser?: (close: (() => void) | null) => void;
}): Promise<void> {
  const { pi, ctx, loadData, bgManager, initialRunId, getEpoch, setActiveCloser } = params;
  if (!isInteractiveTuiMode(ctx) || typeof ctx.ui?.custom !== "function") {
    ctx.ui?.notify?.("Interactive /subagent dashboard requires TUI mode.", "warning");
    return;
  }

  const startEpoch = getEpoch ? getEpoch() : 0;
  let panelRef: TeaSubagentDashboard | null = null;
  let closed = false;
  const selectAbortRef: { current: AbortController | null } = { current: null };
  const isCurrent = () => !closed && (!getEpoch || getEpoch() === startEpoch);
  bgManager.setOnChange(() => panelRef?.refreshData(loadData()));
  let action: SubagentDashboardAction | undefined;
  try {
    action = await ctx.ui.custom<SubagentDashboardAction>((tui, theme, _kb, done) => {
      let liveHandler: ((liveAction: SubagentDashboardAction) => void) | undefined;
      const panel = new TeaSubagentDashboard(
        loadData(),
        tui,
        theme as FooterThemeAdapter,
        done,
        initialRunId,
        (liveAction) => liveHandler?.(liveAction),
      );
      liveHandler = createDashboardLiveActionHandler({
        pi,
        ctx,
        bgManager,
        panel,
        loadData,
        isCurrent,
        selectAbortRef,
      });
      panelRef = panel;
      setActiveCloser?.(() => {
        selectAbortRef.current?.abort();
        panel.forceClose();
      });
      return panel;
    });
  } finally {
    closed = true;
    selectAbortRef.current?.abort();
    selectAbortRef.current = null;
    setActiveCloser?.(null);
    bgManager.setOnChange(undefined);
    const activePanel = panelRef as TeaSubagentDashboard | null;
    activePanel?.dispose();
    panelRef = null;
  }

  if ((getEpoch && getEpoch() !== startEpoch) || !action) return;
  applyDashboardAction(action, pi, ctx, bgManager);
}
