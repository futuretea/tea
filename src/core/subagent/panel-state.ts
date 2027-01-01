import { matchesKey } from "@earendil-works/pi-tui";
import type { SubagentCapability, SubagentEffort } from "../config-schema.js";
import type { SubagentStepRecord, SubagentUsageTotals } from "./activity-log.js";
import type { SubagentRunHistoryEntry } from "./run-history.js";
import {
  type MouseHitBox,
  type TuiMouseEventLike,
  type TuiMouseResultLike,
  findMouseHit,
  isLeftClick,
  isPointerHoverOrPress,
  resolveListNavigationIndex,
} from "../tui/action-hint.js";

export type SubagentDashboardTab = "runs" | "agents" | "settings";

export interface DashboardRunningItem {
  readonly id: string;
  readonly role: string;
  readonly capability: SubagentCapability;
  readonly prompt: string;
  readonly model?: string;
  readonly effort?: string;
  readonly startedAt: number;
  readonly lastActivityAt?: number;
  readonly turn: number;
  readonly maxTurns?: number;
  readonly toolCalls: number;
  readonly detail: string;
  readonly usage?: SubagentUsageTotals;
  readonly steps?: readonly SubagentStepRecord[];
  readonly preview?: string;
  readonly streamLines?: readonly string[];
  readonly stoppable?: boolean;
  readonly steerable?: boolean;
}

export interface DashboardAgentItem {
  readonly name: string;
  readonly isDefault: boolean;
  readonly capability: SubagentCapability;
  readonly modelLabel: string;
  readonly effortLabel: string;
  readonly effortPolicy: string;
  readonly description?: string;
}

export interface DashboardSettingsInfo {
  readonly defaultModelLabel: string;
  readonly defaultEffortLabel: string;
  readonly sessionOverrideCount: number;
  readonly defaultMaxTurns?: number;
  readonly defaultTimeoutSec: number;
}

export interface SubagentDashboardData {
  readonly running: readonly DashboardRunningItem[];
  readonly history: readonly SubagentRunHistoryEntry[];
  readonly agents: readonly DashboardAgentItem[];
  readonly settings: DashboardSettingsInfo;
  readonly completedIdMap?: Readonly<Record<string, string>>;
}

export type SubagentDashboardRunRow =
  | { readonly kind: "running"; readonly item: DashboardRunningItem }
  | { readonly kind: "history"; readonly item: SubagentRunHistoryEntry };

export type SubagentDashboardAction =
  | { readonly kind: "close" }
  | { readonly kind: "prefill_resume"; readonly runId: string }
  | { readonly kind: "prefill_launch"; readonly agentName?: string }
  | { readonly kind: "stop_bg"; readonly bgId: string }
  | { readonly kind: "steer_running"; readonly runId: string; readonly role: string }
  | { readonly kind: "prefill_steer"; readonly runId: string }
  | { readonly kind: "cycle_effort"; readonly role?: string; readonly nextEffort: SubagentEffort | "clear" }
  | { readonly kind: "select_model"; readonly role?: string }
  | { readonly kind: "prefill_model"; readonly role?: string }
  | { readonly kind: "clear_overrides" };

export interface SubagentDashboardSnapshot {
  readonly tab: SubagentDashboardTab;
  readonly view: "list" | "detail";
  readonly runRows: readonly SubagentDashboardRunRow[];
  readonly runIndex: number;
  readonly agentIndex: number;
  readonly detailScroll: number;
  readonly followTail: boolean;
  readonly selectedRun: SubagentDashboardRunRow | undefined;
  readonly data: SubagentDashboardData;
}

const EFFORT_CYCLE: ReadonlyArray<SubagentEffort | "clear"> = ["low", "medium", "high", "xhigh", "clear"];

export function nextCycledEffort(currentLabel: string): SubagentEffort | "clear" {
  const clean = currentLabel.toLowerCase().trim();
  const idx = EFFORT_CYCLE.indexOf(clean as SubagentEffort);
  return EFFORT_CYCLE[(idx + 1) % EFFORT_CYCLE.length] ?? "medium";
}

export class SubagentDashboardState {
  private data: SubagentDashboardData;
  private tab: SubagentDashboardTab = "runs";
  private view: "list" | "detail" = "list";
  private runIndex = 0;
  private agentIndex = 0;
  private runWindowStart: number | undefined = undefined;
  private agentWindowStart: number | undefined = undefined;
  private hoveredTab: SubagentDashboardTab | undefined = undefined;
  private detailScroll = 0;
  private detailMaxScroll = 0;
  private detailViewportRows = 14;
  private listViewportRows = 8;
  private followTail = false;
  private detailCache: { rowItem: unknown; bodyWidth: number; theme: unknown; lines: string[] } | null = null;

  constructor(data: SubagentDashboardData, initialRunId?: string) {
    this.data = data;
    if (initialRunId) {
      const target = initialRunId.replace(/^#/, "");
      const rows = this.buildRunRows();
      const idx = rows.findIndex((r) => r.item.id === target);
      if (idx >= 0) {
        this.runIndex = idx;
        this.view = "detail";
        this.followTail = true;
      }
    }
  }

  updateLiveRuns(
    next: Pick<SubagentDashboardData, "running" | "history" | "completedIdMap">,
  ): void {
    this.updateData({
      ...this.data,
      running: next.running,
      history: next.history,
      completedIdMap: next.completedIdMap,
    });
  }

  getDetailBodyLines<TTheme>(
    row: SubagentDashboardRunRow,
    bodyWidth: number,
    theme: TTheme,
    build: () => string[],
  ): string[] {
    const hit = this.detailCache;
    if (hit && hit.rowItem === row.item && hit.bodyWidth === bodyWidth && hit.theme === theme) {
      return hit.lines;
    }
    const lines = build();
    this.detailCache = { rowItem: row.item, bodyWidth, theme, lines };
    return lines;
  }

  invalidateDetailCache(): void {
    this.detailCache = null;
  }

  updateData(next: SubagentDashboardData): void {
    this.detailCache = null;
    const prev = this.buildRunRows()[this.runIndex];
    const prevFollowTail = this.followTail;
    this.data = next;
    const runs = this.buildRunRows();
    if (runs.length === 0) {
      this.runIndex = 0;
      this.view = "list";
      this.followTail = false;
    } else {
      let anchored = prev ? runs.findIndex((r) => r.kind === prev.kind && r.item.id === prev.item.id) : -1;
      if (anchored < 0 && prev?.kind === "running") {
        const mappedHistoryId = next.completedIdMap?.[prev.item.id];
        if (mappedHistoryId) {
          anchored = runs.findIndex((r) => r.kind === "history" && r.item.id === mappedHistoryId);
        }
      }
      if (anchored >= 0) {
        this.runIndex = anchored;
        this.followTail = prevFollowTail;
      } else {
        if (this.runIndex >= runs.length) this.runIndex = runs.length - 1;
        if (runs[this.runIndex]?.kind !== "running") this.followTail = false;
      }
    }
    if (this.data.agents.length === 0) this.agentIndex = 0;
    else if (this.agentIndex >= this.data.agents.length) this.agentIndex = this.data.agents.length - 1;
  }

  getListViewportRows(): number {
    return this.listViewportRows;
  }

  setListViewportRows(viewportRows: number): void {
    if (Number.isFinite(viewportRows) && viewportRows > 0) this.listViewportRows = Math.floor(viewportRows);
  }

  selectTab(tab: SubagentDashboardTab): boolean {
    if (this.view !== "list" || this.tab === tab) return false;
    this.tab = tab;
    return true;
  }

  scrollListByDelta(delta: number): boolean {
    if (this.view !== "list" || delta === 0) return false;
    this.hoveredTab = undefined;
    const step = delta > 0 ? 1 : -1;
    if (this.tab === "runs") {
      const total = this.buildRunRows().length;
      if (total === 0) return false;
      const next = Math.max(0, Math.min(total - 1, this.runIndex + step));
      this.runIndex = next;
      return true;
    }
    if (this.tab === "agents") {
      const total = this.data.agents.length;
      if (total === 0) return false;
      const next = Math.max(0, Math.min(total - 1, this.agentIndex + step));
      this.agentIndex = next;
      return true;
    }
    return false;
  }

  getHoveredTab(): SubagentDashboardTab | undefined {
    return this.hoveredTab;
  }

  getRunWindowStart(): number | undefined {
    return this.runWindowStart;
  }

  setRunWindowStart(start: number): void {
    this.runWindowStart = start;
  }

  getAgentWindowStart(): number | undefined {
    return this.agentWindowStart;
  }

  setAgentWindowStart(start: number): void {
    this.agentWindowStart = start;
  }

  hoverRunAt(index: number): boolean {
    const rows = this.buildRunRows();
    if (this.view !== "list" || this.tab !== "runs" || index < 0 || index >= rows.length || this.runIndex === index) {
      return false;
    }
    this.runIndex = index;
    return true;
  }

  hoverAgentAt(index: number): boolean {
    const agents = this.data.agents;
    if (this.view !== "list" || this.tab !== "agents" || index < 0 || index >= agents.length || this.agentIndex === index) {
      return false;
    }
    this.agentIndex = index;
    return true;
  }

  private handleListHoverMouse(
    event: TuiMouseEventLike,
    hitMap: {
      readonly tabHits: readonly MouseHitBox<SubagentDashboardTab>[];
      readonly runRowMap: ReadonlyMap<number, number>;
      readonly agentRowMap: ReadonlyMap<number, number>;
    },
  ): { readonly result?: TuiMouseResultLike; readonly render?: boolean } {
    const tab = findMouseHit(hitMap.tabHits, event.x, event.y);
    let changed = tab !== this.hoveredTab;
    this.hoveredTab = tab;
    const y = typeof event.y === "number" ? event.y : -1;
    const runIdx = tab === undefined ? hitMap.runRowMap.get(y) : undefined;
    const agentIdx = tab === undefined ? hitMap.agentRowMap.get(y) : undefined;
    if (runIdx !== undefined && this.hoverRunAt(runIdx)) changed = true;
    if (agentIdx !== undefined && event.type === "move" && this.hoverAgentAt(agentIdx)) changed = true;
    if (changed) return { result: { handled: true, render: true }, render: true };
    const hit = tab !== undefined || runIdx !== undefined || agentIdx !== undefined;
    return hit ? { result: { handled: true, render: false } } : {};
  }

  private handleListClickMouse(
    event: TuiMouseEventLike,
    hitMap: {
      readonly tabHits: readonly MouseHitBox<SubagentDashboardTab>[];
      readonly runRowMap: ReadonlyMap<number, number>;
      readonly agentRowMap: ReadonlyMap<number, number>;
    },
  ): { readonly result?: TuiMouseResultLike; readonly render?: boolean; readonly action?: SubagentDashboardAction } {
    const tab = findMouseHit(hitMap.tabHits, event.x, event.y);
    if (tab) {
      this.hoveredTab = undefined;
      return this.selectTab(tab) ? { result: { handled: true }, render: true } : {};
    }
    const y = typeof event.y === "number" ? event.y : -1;
    const runIdx = hitMap.runRowMap.get(y);
    if (runIdx !== undefined && this.openRunDetailAt(runIdx)) return { result: { handled: true }, render: true };
    const agentIdx = hitMap.agentRowMap.get(y);
    if (agentIdx === undefined) return {};
    const action = this.clickAgentAt(agentIdx);
    return action ? { result: { handled: true }, action } : { result: { handled: true }, render: true };
  }

  handleListMouse(
    event: TuiMouseEventLike,
    hitMap: {
      readonly tabHits: readonly MouseHitBox<SubagentDashboardTab>[];
      readonly runRowMap: ReadonlyMap<number, number>;
      readonly agentRowMap: ReadonlyMap<number, number>;
    } | null,
  ): { readonly result?: TuiMouseResultLike; readonly render?: boolean; readonly action?: SubagentDashboardAction } {
    if (this.view !== "list" || !hitMap) return {};
    if (isPointerHoverOrPress(event)) return this.handleListHoverMouse(event, hitMap);
    return isLeftClick(event) ? this.handleListClickMouse(event, hitMap) : {};
  }

  openRunDetailAt(index: number): boolean {
    const rows = this.buildRunRows();
    if (this.view !== "list" || this.tab !== "runs" || index < 0 || index >= rows.length) return false;
    this.hoveredTab = undefined;
    this.detailCache = null;
    this.runIndex = index;
    this.detailScroll = 0;
    this.followTail = true;
    this.view = "detail";
    return true;
  }

  clickAgentAt(index: number): SubagentDashboardAction | null {
    const agents = this.data.agents;
    if (this.view !== "list" || this.tab !== "agents" || index < 0 || index >= agents.length) return null;
    if (this.agentIndex !== index) {
      this.agentIndex = index;
      return null;
    }
    const current = agents[index]!;
    return { kind: "prefill_launch", agentName: current.isDefault ? undefined : current.name };
  }

  setDetailMaxScroll(maxScroll: number, viewportRows?: number): void {
    this.detailMaxScroll = Math.max(0, maxScroll);
    if (viewportRows !== undefined && viewportRows > 0) this.detailViewportRows = Math.floor(viewportRows);
    if (this.followTail) this.detailScroll = this.detailMaxScroll;
    else if (this.detailScroll > this.detailMaxScroll) this.detailScroll = this.detailMaxScroll;
  }

  private buildRunRows(): SubagentDashboardRunRow[] {
    return [
      ...this.data.running.map((item): SubagentDashboardRunRow => ({ kind: "running", item })),
      ...this.data.history.map((item): SubagentDashboardRunRow => ({ kind: "history", item })),
    ];
  }

  get snapshot(): SubagentDashboardSnapshot {
    const runRows = this.buildRunRows();
    return {
      tab: this.tab,
      view: this.view,
      runRows,
      runIndex: this.runIndex,
      agentIndex: this.agentIndex,
      detailScroll: this.detailScroll,
      followTail: this.followTail,
      selectedRun: runRows[this.runIndex],
      data: this.data,
    };
  }

  handleInput(data: string): SubagentDashboardAction | null {
    this.hoveredTab = undefined;
    if (matchesKey(data, "ctrl+c")) return { kind: "close" };
    if (this.view === "detail") return this.handleDetailInput(data);
    if (matchesKey(data, "escape") || data === "q") return { kind: "close" };
    if (matchesKey(data, "tab") || matchesKey(data, "right")) {
      this.cycleTab(1);
      return null;
    }
    if (matchesKey(data, "shift+tab") || matchesKey(data, "left")) {
      this.cycleTab(-1);
      return null;
    }
    if (data === "1") { this.tab = "runs"; return null; }
    if (data === "2") { this.tab = "agents"; return null; }
    if (data === "3") { this.tab = "settings"; return null; }
    if (this.tab === "runs") return this.handleRunsInput(data);
    if (this.tab === "agents") return this.handleAgentsInput(data);
    return this.handleSettingsInput(data);
  }

  private cycleTab(delta: -1 | 1): void {
    const tabs: SubagentDashboardTab[] = ["runs", "agents", "settings"];
    const idx = tabs.indexOf(this.tab);
    this.tab = tabs[(idx + delta + tabs.length) % tabs.length] ?? "runs";
  }

  private handleRunsInput(data: string): SubagentDashboardAction | null {
    const rows = this.buildRunRows();
    if (rows.length === 0) return null;
    const navIdx = resolveListNavigationIndex(data, this.runIndex, rows.length, Math.max(1, this.listViewportRows - 1));
    if (navIdx !== undefined) {
      this.runIndex = navIdx;
      return null;
    }
    const current = rows[this.runIndex];
    if (!current) return null;
    if (matchesKey(data, "enter")) {
      this.detailCache = null;
      this.detailScroll = 0;
      this.followTail = true;
      this.view = "detail";
      return null;
    }
    if (data === "r" && current.kind === "history" && current.item.messages.length > 0) {
      return { kind: "prefill_resume", runId: current.item.id };
    }
    if (data === "s" && current.kind === "running" && current.item.steerable) {
      return { kind: "steer_running", runId: current.item.id, role: current.item.role };
    }
    if (data === "x" && current.kind === "running" && current.item.stoppable !== false) {
      return { kind: "stop_bg", bgId: current.item.id };
    }
    return null;
  }

  scrollDetailByDelta(delta: number): void {
    if (this.view !== "detail" || delta === 0) return;
    this.scrollDetailTo(this.detailScroll + delta, delta > 0);
  }

  private scrollDetailTo(target: number, allowFollow: boolean): void {
    this.detailScroll = Math.max(0, Math.min(this.detailMaxScroll, target));
    this.followTail = allowFollow && this.detailScroll >= this.detailMaxScroll;
  }

  private applyDetailScrollKey(data: string): boolean {
    const pageStep = Math.max(1, this.detailViewportRows - 1);
    if (matchesKey(data, "up") || data === "k") {
      this.scrollDetailTo(this.detailScroll - 1, false);
      return true;
    }
    if (matchesKey(data, "down") || data === "j") {
      this.scrollDetailTo(this.detailScroll + 1, true);
      return true;
    }
    if (matchesKey(data, "pageUp")) {
      this.scrollDetailTo(this.detailScroll - pageStep, false);
      return true;
    }
    if (matchesKey(data, "pageDown")) {
      this.scrollDetailTo(this.detailScroll + pageStep, true);
      return true;
    }
    if (matchesKey(data, "home") || data === "g") {
      this.scrollDetailTo(0, false);
      return true;
    }
    if (matchesKey(data, "end") || data === "G") {
      this.scrollDetailTo(this.detailMaxScroll, true);
      return true;
    }
    return false;
  }

  private handleDetailInput(data: string): SubagentDashboardAction | null {
    if (matchesKey(data, "escape") || matchesKey(data, "left") || data === "b") {
      this.detailCache = null;
      this.view = "list";
      return null;
    }
    if (data === "q") return { kind: "close" };
    if (this.applyDetailScrollKey(data)) return null;
    const current = this.buildRunRows()[this.runIndex];
    if (data === "r" && current?.kind === "history" && current.item.messages.length > 0) {
      return { kind: "prefill_resume", runId: current.item.id };
    }
    if (data === "s" && current?.kind === "running" && current.item.steerable) {
      return { kind: "steer_running", runId: current.item.id, role: current.item.role };
    }
    if (data === "x" && current?.kind === "running" && current.item.stoppable !== false) {
      return { kind: "stop_bg", bgId: current.item.id };
    }
    return null;
  }

  private handleAgentsInput(data: string): SubagentDashboardAction | null {
    const agents = this.data.agents;
    if (agents.length === 0) return null;
    const navIdx = resolveListNavigationIndex(data, this.agentIndex, agents.length, Math.max(1, Math.floor(this.listViewportRows / 2)));
    if (navIdx !== undefined) {
      this.agentIndex = navIdx;
      return null;
    }
    const current = agents[this.agentIndex];
    if (!current) return null;
    const role = current.isDefault ? undefined : current.name;
    if (matchesKey(data, "enter")) return { kind: "prefill_launch", agentName: role };
    if (data === "e") return { kind: "cycle_effort", role, nextEffort: nextCycledEffort(current.effortLabel) };
    if (data === "m") return { kind: "select_model", role };
    return null;
  }

  private handleSettingsInput(data: string): SubagentDashboardAction | null {
    if (data === "e") {
      return { kind: "cycle_effort", nextEffort: nextCycledEffort(this.data.settings.defaultEffortLabel) };
    }
    if (data === "m") return { kind: "select_model" };
    if (data === "c" && this.data.settings.sessionOverrideCount > 0) return { kind: "clear_overrides" };
    return null;
  }
}
