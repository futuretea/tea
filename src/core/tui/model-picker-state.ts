import { matchesKey } from "@earendil-works/pi-tui";
import { type ModelGroupConfig, type SubagentEffort } from "../config-schema.js";
import { type GroupableModelItem, groupModels } from "../config/model-groups.js";
import { sanitizeTerminalInlineText } from "../guard/terminal-sanitize.js";
import {
  type EffortPulseKind,
  type ModelPickerEffortSnapshot,
  clampEffortToAvailable,
  classifyEffortPulse,
  normalizeEffortList,
} from "./effort/picker-state.js";

export {
  type EffortPulseKind,
  type ModelPickerEffortSnapshot,
  clampEffortToAvailable,
  classifyEffortPulse,
  normalizeEffortList,
};

export interface PickerModelItem extends GroupableModelItem {
  readonly ref: string;
  readonly raw?: unknown;
}

export interface ModelPickerEffortConfig {
  readonly initialEffort?: SubagentEffort;
  readonly optional?: boolean;
  readonly resolveEfforts: (item: PickerModelItem) => readonly SubagentEffort[];
  readonly fixedReason?: (item: PickerModelItem) => string | undefined;
}

export interface ModelPickerTab {
  readonly name: string;
  readonly isCustom: boolean;
  readonly count: number;
}

export type ModelPickerRow =
  | { readonly kind: "clear"; readonly label: string }
  | { readonly kind: "group"; readonly name: string; readonly isCustom: boolean; readonly count: number }
  | { readonly kind: "model"; readonly groupName: string; readonly item: PickerModelItem };

export type ModelPickerAction =
  | {
      readonly kind: "select";
      readonly item: PickerModelItem;
      readonly effort?: SubagentEffort;
      readonly effortHandled?: boolean;
    }
  | { readonly kind: "clear" }
  | { readonly kind: "cancel" };

export interface ModelPickerSnapshot {
  readonly title: string;
  readonly query: string;
  readonly groups: readonly ModelPickerTab[];
  readonly activeGroupIndex: number;
  readonly rows: readonly ModelPickerRow[];
  readonly selectedRowIndex: number;
  readonly totalModels: number;
  readonly matchingModels: number;
  readonly currentModelRef?: string;
  readonly defaultModelRef?: string;
  readonly statusMessage?: string;
  readonly canRefresh?: boolean;
  readonly effort?: ModelPickerEffortSnapshot;
}

function isSelectableRow(row: ModelPickerRow | undefined): boolean {
  return row !== undefined && row.kind !== "group";
}

interface IndexedPickerModel {
  readonly item: PickerModelItem;
  readonly searchText: string;
}

interface IndexedModelGroup {
  readonly name: string;
  readonly isCustom: boolean;
  readonly items: readonly IndexedPickerModel[];
}

function buildIndexedModelGroups(
  models: readonly PickerModelItem[],
  customGroups: readonly ModelGroupConfig[],
): IndexedModelGroup[] {
  return groupModels(models, customGroups).map((bucket) => ({
    name: bucket.name,
    isCustom: bucket.isCustom,
    items: bucket.models.map((item) => ({
      item,
      searchText: `${bucket.name} ${item.provider} ${item.id} ${item.ref} ${item.name ?? ""}`.toLowerCase(),
    })),
  }));
}

function matchesSearchTokens(searchText: string, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return true;
  return tokens.every((tok) => searchText.includes(tok));
}

function matchesClearTokens(clearLabel: string, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return true;
  const hay = `clear reset inherit default ${clearLabel}`.toLowerCase();
  return tokens.every((tok) => hay.includes(tok));
}

function extractPickerInsertText(data: string): string | null {
  const hasPasteMarker = data.includes("\x1b[200~") || data.includes("\x1b[201~");
  if (!hasPasteMarker && data.startsWith("\x1b")) return null;
  const cleaned = sanitizeTerminalInlineText(data, {
    newlineReplacement: " ",
    tabReplacement: "",
    collapseWhitespace: false,
    trim: false,
  });
  return cleaned.length > 0 ? cleaned : null;
}

function resolvePreferredGroupIndex(
  groups: readonly IndexedModelGroup[],
  preferRef: string | undefined,
  preferGroupName: string | undefined,
): number {
  if (groups.length === 0) return -1;
  if (preferRef) {
    const target = preferRef.toLowerCase();
    const byModel = groups.findIndex((g) => g.items.some((e) => e.item.ref.toLowerCase() === target));
    if (byModel >= 0) return byModel;
  }
  if (preferGroupName) {
    const target = preferGroupName.toLowerCase();
    const byName = groups.findIndex((g) => g.name.toLowerCase() === target);
    if (byName >= 0) return byName;
  }
  return 0;
}

export class GroupedModelPickerState {
  private readonly title: string;
  private allModels: readonly PickerModelItem[];
  private readonly customGroups: readonly ModelGroupConfig[];
  private indexedGroups: readonly IndexedModelGroup[] = [];
  private visibleGroups: readonly IndexedModelGroup[] = [];
  private activeGroupIndex = -1;
  private readonly currentModelRef?: string;
  private readonly defaultModelRef?: string;
  private readonly allowClear: boolean;
  private readonly clearLabel: string;
  private readonly canRefresh: boolean;
  private readonly effortConfig?: ModelPickerEffortConfig;
  private desiredEffort?: SubagentEffort;
  private effortTouched = false;
  private pulseStartedAtMs?: number;
  private pulseDirection?: -1 | 1;
  private pulseFrom?: SubagentEffort;
  private pulseKind?: EffortPulseKind;
  private statusMessage?: string;
  private query: string;
  private rows: ModelPickerRow[] = [];
  private selectedRowIndex = -1;
  private matchingModels = 0;
  private pageStep = 8;

  constructor(params: {
    title: string;
    models: readonly PickerModelItem[];
    customGroups?: readonly ModelGroupConfig[];
    currentModelRef?: string;
    defaultModelRef?: string;
    allowClear?: boolean;
    clearLabel?: string;
    initialQuery?: string;
    canRefresh?: boolean;
    effort?: ModelPickerEffortConfig;
  }) {
    this.title = params.title;
    this.allModels = params.models;
    this.customGroups = params.customGroups ?? [];
    this.currentModelRef = params.currentModelRef;
    this.defaultModelRef = params.defaultModelRef;
    this.allowClear = Boolean(params.allowClear);
    this.clearLabel = params.clearLabel ?? "(clear override — inherit default)";
    this.canRefresh = Boolean(params.canRefresh);
    this.effortConfig = params.effort;
    this.desiredEffort = params.effort?.initialEffort;
    this.query = params.initialQuery?.trim() ?? "";
    this.indexedGroups = buildIndexedModelGroups(this.allModels, this.customGroups);
    this.rebuildView(this.currentModelRef, undefined, false);
  }

  updateModels(models: readonly PickerModelItem[]): void {
    const preferClear = this.rows[this.selectedRowIndex]?.kind === "clear";
    const preferRef = preferClear ? undefined : (this.selectedModelRef() ?? this.currentModelRef);
    const preferGroup = this.activeGroupName();
    this.allModels = models;
    this.indexedGroups = buildIndexedModelGroups(this.allModels, this.customGroups);
    this.rebuildView(preferRef, preferGroup, preferClear);
  }

  setStatusMessage(message: string | undefined): void {
    const cleaned = message ? sanitizeTerminalInlineText(message, { controlReplacement: " " }) : "";
    this.statusMessage = cleaned ? cleaned : undefined;
  }

  private activeGroupName(): string | undefined {
    return this.visibleGroups[this.activeGroupIndex]?.name;
  }

  private queryTokens(): string[] {
    return this.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  }

  private clearEffortPulse(): void {
    this.pulseStartedAtMs = undefined;
    this.pulseDirection = undefined;
    this.pulseFrom = undefined;
    this.pulseKind = undefined;
  }

  private rebuildView(preferRef?: string, preferGroupName?: string, preferClear = false): void {
    const prevRef = this.selectedModelRef();
    const tokens = this.queryTokens();
    const filteredGroups: IndexedModelGroup[] = [];
    let matching = 0;
    for (const bucket of this.indexedGroups) {
      const filtered =
        tokens.length === 0
          ? bucket.items
          : bucket.items.filter((entry) => matchesSearchTokens(entry.searchText, tokens));
      if (filtered.length === 0) continue;
      filteredGroups.push({ name: bucket.name, isCustom: bucket.isCustom, items: filtered });
      matching += filtered.length;
    }
    this.visibleGroups = filteredGroups;
    this.matchingModels = matching;
    this.activeGroupIndex = resolvePreferredGroupIndex(filteredGroups, preferRef, preferGroupName);
    this.rebuildActiveRows(tokens, preferRef, preferClear);
    if (this.selectedModelRef() !== prevRef) this.clearEffortPulse();
  }

  private rebuildActiveRows(tokens: readonly string[], preferRef?: string, preferClear = false): void {
    const rows: ModelPickerRow[] = [];
    if (this.allowClear && matchesClearTokens(this.clearLabel, tokens)) {
      rows.push({ kind: "clear", label: this.clearLabel });
    }
    const activeGroup = this.visibleGroups[this.activeGroupIndex];
    if (activeGroup) {
      for (const entry of activeGroup.items) {
        rows.push({ kind: "model", groupName: activeGroup.name, item: entry.item });
      }
    }
    this.rows = rows;
    if (preferClear) {
      const clearIdx = rows.findIndex((r) => r.kind === "clear");
      if (clearIdx >= 0) {
        this.selectedRowIndex = clearIdx;
        return;
      }
    }
    if (preferRef) {
      const hit = rows.findIndex((r) => r.kind === "model" && r.item.ref.toLowerCase() === preferRef.toLowerCase());
      if (hit >= 0) {
        this.selectedRowIndex = hit;
        return;
      }
    }
    const firstModel = rows.findIndex((r) => r.kind === "model");
    this.selectedRowIndex = firstModel >= 0 ? firstModel : rows.findIndex(isSelectableRow);
  }

  selectGroup(index: number): boolean {
    if (index < 0 || index >= this.visibleGroups.length || index === this.activeGroupIndex) return false;
    this.activeGroupIndex = index;
    this.clearEffortPulse();
    this.rebuildActiveRows(this.queryTokens(), this.currentModelRef, false);
    return true;
  }

  stepGroup(delta: -1 | 1): boolean {
    const total = this.visibleGroups.length;
    if (total <= 1) return false;
    const next = this.activeGroupIndex < 0 ? 0 : (this.activeGroupIndex + delta + total) % total;
    return this.selectGroup(next);
  }

  private moveSelection(delta: -1 | 1): void {
    const total = this.rows.length;
    if (total === 0 || this.selectedRowIndex < 0) return;
    let idx = this.selectedRowIndex;
    for (let step = 0; step < total; step += 1) {
      idx = (idx + delta + total) % total;
      if (isSelectableRow(this.rows[idx])) {
        if (idx !== this.selectedRowIndex) this.clearEffortPulse();
        this.selectedRowIndex = idx;
        return;
      }
    }
  }

  setPageStep(step: number): void {
    if (Number.isFinite(step) && step > 0) this.pageStep = Math.floor(step);
  }

  private movePage(delta: -1 | 1): void {
    if (this.selectedRowIndex < 0) return;
    let remaining = this.pageStep;
    let idx = this.selectedRowIndex;
    while (remaining > 0) {
      let next = idx + delta;
      while (next >= 0 && next < this.rows.length && !isSelectableRow(this.rows[next])) {
        next += delta;
      }
      if (next < 0 || next >= this.rows.length) break;
      idx = next;
      remaining -= 1;
    }
    if (idx !== this.selectedRowIndex) this.clearEffortPulse();
    this.selectedRowIndex = idx;
  }

  private resolveCurrentEffort(): ModelPickerEffortSnapshot | undefined {
    const cfg = this.effortConfig;
    if (!cfg) return undefined;
    const optional = Boolean(cfg.optional);
    const untouched = optional && !this.effortTouched;
    const row = this.rows[this.selectedRowIndex];
    if (!row || row.kind === "group") {
      return { available: [], adjustable: false, optional, untouched, fixedLabel: "select a model" };
    }
    if (row.kind === "clear") {
      return { available: [], adjustable: false, optional, untouched, fixedLabel: "inherit default" };
    }
    const available = normalizeEffortList(cfg.resolveEfforts(row.item));
    const fixedReason = cfg.fixedReason?.(row.item);
    if (fixedReason || available.length <= 1) {
      const fallback = available[0] ? `${available[0]} (fixed)` : "fixed";
      return { available, selected: available[0], adjustable: false, optional, untouched, fixedLabel: fixedReason ?? fallback };
    }
    return {
      available,
      selected: clampEffortToAvailable(this.desiredEffort, available),
      adjustable: true,
      optional,
      untouched,
      ...(this.pulseStartedAtMs !== undefined ? { pulseStartedAtMs: this.pulseStartedAtMs } : {}),
      ...(this.pulseDirection !== undefined ? { pulseDirection: this.pulseDirection } : {}),
      ...(this.pulseFrom !== undefined ? { pulseFrom: this.pulseFrom } : {}),
      ...(this.pulseKind !== undefined ? { pulseKind: this.pulseKind } : {}),
    };
  }

  private recordEffortPulse(nowMs: number, dir: -1 | 1, from: SubagentEffort | undefined, kind: EffortPulseKind): void {
    this.pulseStartedAtMs = nowMs;
    this.pulseDirection = dir;
    this.pulseFrom = from;
    this.pulseKind = kind;
  }

  stepEffort(delta: -1 | 1, nowMs = Date.now()): boolean {
    const eff = this.resolveCurrentEffort();
    if (!eff || !eff.adjustable || !eff.selected) return false;
    const idx = eff.available.indexOf(eff.selected);
    const nextIdx = Math.max(0, Math.min(eff.available.length - 1, idx + delta));
    const nextLevel = eff.available[nextIdx]!;
    if (nextIdx === idx && !eff.untouched) {
      if (delta === 1 && eff.selected === "max") {
        this.recordEffortPulse(nowMs, 1, "max", "blip");
        return true;
      }
      return false;
    }
    this.desiredEffort = nextLevel;
    this.effortTouched = true;
    this.recordEffortPulse(nowMs, delta, eff.selected, classifyEffortPulse(eff.selected, nextLevel, delta));
    return true;
  }

  setEffort(level: SubagentEffort, nowMs = Date.now()): boolean {
    const eff = this.resolveCurrentEffort();
    if (!eff || !eff.adjustable || !eff.available.includes(level)) return false;
    if (eff.selected === level && !eff.untouched) {
      if (level === "max") {
        this.recordEffortPulse(nowMs, 1, "max", "blip");
        return true;
      }
      return false;
    }
    const prevIdx = eff.selected ? eff.available.indexOf(eff.selected) : 0;
    const dir: -1 | 1 = eff.available.indexOf(level) >= prevIdx ? 1 : -1;
    this.desiredEffort = level;
    this.effortTouched = true;
    this.recordEffortPulse(nowMs, dir, eff.selected, classifyEffortPulse(eff.selected, level, dir));
    return true;
  }

  private buildSelectAction(item: PickerModelItem): ModelPickerAction {
    if (!this.effortConfig) return { kind: "select", item };
    const eff = this.resolveCurrentEffort();
    if (!eff || !eff.adjustable || !eff.selected || eff.untouched) {
      return { kind: "select", item, effortHandled: true };
    }
    return { kind: "select", item, effort: eff.selected, effortHandled: true };
  }

  get snapshot(): ModelPickerSnapshot {
    const effort = this.resolveCurrentEffort();
    return {
      title: this.title,
      query: this.query,
      groups: this.visibleGroups.map((g) => ({ name: g.name, isCustom: g.isCustom, count: g.items.length })),
      activeGroupIndex: this.activeGroupIndex,
      rows: this.rows,
      selectedRowIndex: this.selectedRowIndex,
      totalModels: this.allModels.length,
      matchingModels: this.matchingModels,
      currentModelRef: this.currentModelRef,
      defaultModelRef: this.defaultModelRef,
      ...(this.statusMessage ? { statusMessage: this.statusMessage } : {}),
      ...(this.canRefresh ? { canRefresh: true } : {}),
      ...(effort ? { effort } : {}),
    };
  }

  private selectedModelRef(): string | undefined {
    const row = this.rows[this.selectedRowIndex];
    return row?.kind === "model" ? row.item.ref : undefined;
  }

  private jumpBoundary(toEnd: boolean): void {
    if (this.rows.length === 0) return;
    if (!toEnd) {
      const first = this.rows.findIndex(isSelectableRow);
      if (first >= 0) {
        if (first !== this.selectedRowIndex) this.clearEffortPulse();
        this.selectedRowIndex = first;
      }
      return;
    }
    for (let i = this.rows.length - 1; i >= 0; i -= 1) {
      if (isSelectableRow(this.rows[i])) {
        if (i !== this.selectedRowIndex) this.clearEffortPulse();
        this.selectedRowIndex = i;
        return;
      }
    }
  }

  hoverRow(rowIndex: number): boolean {
    const row = this.rows[rowIndex];
    if (!isSelectableRow(row) || this.selectedRowIndex === rowIndex) return false;
    this.clearEffortPulse();
    this.selectedRowIndex = rowIndex;
    return true;
  }

  activateRow(rowIndex: number): ModelPickerAction | null {
    const row = this.rows[rowIndex];
    if (!row || row.kind === "group") return null;
    this.selectedRowIndex = rowIndex;
    return row.kind === "clear" ? { kind: "clear" } : this.buildSelectAction(row.item);
  }

  scrollByDelta(delta: number): void {
    if (this.selectedRowIndex < 0 || delta === 0) return;
    const step: -1 | 1 = delta > 0 ? 1 : -1;
    let remaining = Math.abs(delta);
    let idx = this.selectedRowIndex;
    while (remaining > 0) {
      let next = idx + step;
      while (next >= 0 && next < this.rows.length && !isSelectableRow(this.rows[next])) {
        next += step;
      }
      if (next < 0 || next >= this.rows.length) break;
      idx = next;
      remaining -= 1;
    }
    if (idx !== this.selectedRowIndex) this.clearEffortPulse();
    this.selectedRowIndex = idx;
  }

  private handleNavigationKey(data: string, nowMs: number): boolean {
    if (matchesKey(data, "up")) { this.moveSelection(-1); return true; }
    if (matchesKey(data, "down")) { this.moveSelection(1); return true; }
    if (matchesKey(data, "pageUp")) { this.movePage(-1); return true; }
    if (matchesKey(data, "pageDown")) { this.movePage(1); return true; }
    if (matchesKey(data, "home")) { this.jumpBoundary(false); return true; }
    if (matchesKey(data, "end")) { this.jumpBoundary(true); return true; }
    if (matchesKey(data, "tab")) { this.stepGroup(1); return true; }
    if (matchesKey(data, "shift+tab")) { this.stepGroup(-1); return true; }
    if (matchesKey(data, "right")) {
      if (this.effortConfig) this.stepEffort(1, nowMs);
      else this.stepGroup(1);
      return true;
    }
    if (matchesKey(data, "left")) {
      if (this.effortConfig) this.stepEffort(-1, nowMs);
      else this.stepGroup(-1);
      return true;
    }
    return false;
  }

  private handleQueryEditKey(data: string): boolean {
    if (matchesKey(data, "backspace")) {
      if (this.query.length > 0) {
        this.query = Array.from(this.query).slice(0, -1).join("");
        this.rebuildView(this.selectedModelRef(), this.activeGroupName());
      }
      return true;
    }
    if (matchesKey(data, "ctrl+w")) {
      if (this.query.length > 0) {
        this.query = this.query.trim() === "" ? "" : this.query.replace(/\s*\S+\s*$/, "");
        this.rebuildView(this.selectedModelRef(), this.activeGroupName());
      }
      return true;
    }
    if (matchesKey(data, "ctrl+u")) {
      if (this.query.length > 0) {
        this.query = "";
        this.rebuildView(this.selectedModelRef(), this.activeGroupName());
      }
      return true;
    }
    const inserted = extractPickerInsertText(data);
    if (inserted) {
      this.query += inserted;
      this.rebuildView(this.selectedModelRef(), this.activeGroupName());
      return true;
    }
    return false;
  }

  handleInput(data: string, nowMs = Date.now()): ModelPickerAction | null {
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) return { kind: "cancel" };
    if (matchesKey(data, "enter")) {
      const row = this.rows[this.selectedRowIndex];
      if (!row || row.kind === "group") return null;
      return row.kind === "clear" ? { kind: "clear" } : this.buildSelectAction(row.item);
    }
    if (this.handleNavigationKey(data, nowMs)) return null;
    this.handleQueryEditKey(data);
    return null;
  }
}
