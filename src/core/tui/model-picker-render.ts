import { sliceByColumn } from "@earendil-works/pi-tui";
import type { EffectsDisplayMode } from "../config-schema.js";
import { sanitizeTerminalInlineText } from "../guard/terminal-sanitize.js";
import {
  type ActionHintItem,
  type MouseHitBox,
  computeBoundedListWindow,
  renderFittedActionHints,
  renderPanelBottomRule,
  renderPanelDivider,
  resolveAdaptivePanelViewport,
} from "./action-hint.js";
import {
  EFFORT_LAUNCH_FRAME_MS,
  EFFORT_MAX_BLIP_MS,
  EFFORT_MAX_LAUNCH_MS,
  EFFORT_PULSE_DURATION_MS,
  EFFORT_SHIMMER_FRAME_MS,
  type EffortKinematics,
  evaluateEffortKinematics,
  getEffortAnimationNextDelayMs,
  isEffortPulseActive,
  isEffortShimmerTier,
} from "./effort/engine.js";
import {
  EFFORT_TIER_DESCRIPTIONS,
  EFFORT_TIER_GLYPHS,
  type EffortSliderHit,
  type EffortSliderRenderResult,
  renderEffortSliderLine,
} from "./effort/render.js";
import {
  renderEffortPanelBottomRule,
  renderEffortPanelDivider,
  renderEffortTelemetryStage,
} from "./effort/stage-render.js";
import type { GroupedModelPickerState, ModelPickerRow, ModelPickerTab } from "./model-picker-state.js";
import { alignRow } from "./row-layout.js";
import { type FooterThemeAdapter, measureVisibleWidth, truncateAnsiToWidth } from "./tui-primitives.js";

export {
  EFFORT_LAUNCH_FRAME_MS,
  EFFORT_MAX_BLIP_MS,
  EFFORT_MAX_LAUNCH_MS,
  EFFORT_PULSE_DURATION_MS,
  EFFORT_SHIMMER_FRAME_MS,
  EFFORT_TIER_DESCRIPTIONS,
  EFFORT_TIER_GLYPHS,
  evaluateEffortKinematics,
  getEffortAnimationNextDelayMs,
  isEffortPulseActive,
  isEffortShimmerTier,
  renderEffortPanelBottomRule,
  renderEffortPanelDivider,
  renderEffortSliderLine,
  renderEffortTelemetryStage,
  type EffortKinematics,
  type EffortSliderHit,
  type EffortSliderRenderResult,
};

const MAX_PICKER_ROWS = 12;

export type ModelPickerTabHit = { readonly kind: "group"; readonly index: number } | { readonly kind: "prev" } | { readonly kind: "next" };
export interface ModelPickerHitMap {
  readonly tabHits: readonly MouseHitBox<ModelPickerTabHit>[];
  readonly rowMap: ReadonlyMap<number, number>;
  readonly effortHits?: readonly MouseHitBox<EffortSliderHit>[];
}
export interface ModelPickerRenderOptions {
  readonly terminalRows?: number;
  readonly hoveredTab?: ModelPickerTabHit;
  readonly hoveredEffort?: EffortSliderHit;
  readonly effectsMode?: EffectsDisplayMode;
  readonly nowMs?: number;
  readonly windowStart?: number;
  readonly onWindowStart?: (start: number) => void;
  readonly onHitMap?: (map: ModelPickerHitMap) => void;
}

function clamp(line: string, width: number): string {
  return measureVisibleWidth(line) <= width ? line : truncateAnsiToWidth(line, width, "");
}

function isSameTabHit(a: ModelPickerTabHit | undefined, b: ModelPickerTabHit): boolean {
  if (!a || a.kind !== b.kind) return false;
  return a.kind !== "group" || (b.kind === "group" && a.index === b.index);
}

function formatTabChipPlain(tab: ModelPickerTab, active: boolean): string {
  const safeName = sanitizeTerminalInlineText(tab.name);
  const core = `${tab.isCustom ? "★ " : ""}${safeName} (${tab.count})`;
  return active ? `[${core}]` : core;
}

function styleTabChip(
  tab: ModelPickerTab,
  plain: string,
  active: boolean,
  hovered: boolean,
  theme: FooterThemeAdapter,
): string {
  if (active) return theme.bold(theme.fg(tab.isCustom ? "warning" : "accent", plain));
  if (hovered) return theme.fg("text", plain);
  return theme.fg("dim", plain);
}

function computeVisibleTabRange(widths: readonly number[], activeIndex: number, maxWidth: number): { readonly start: number; readonly end: number } {
  const total = widths.length;
  if (total === 0) return { start: 0, end: 0 };
  const sumRange = (s: number, e: number): number => {
    let w = (s > 0 ? 2 : 0) + (e < total ? 2 : 0);
    for (let i = s; i < e; i += 1) w += (widths[i] ?? 0) + (i > s ? 2 : 0);
    return w;
  };
  let start = Math.max(0, Math.min(total - 1, activeIndex));
  let end = start + 1;
  while (true) {
    let grew = false;
    if (end < total && sumRange(start, end + 1) <= maxWidth) { end += 1; grew = true; }
    if (start > 0 && sumRange(start - 1, end) <= maxWidth) { start -= 1; grew = true; }
    if (!grew) break;
  }
  return { start, end };
}

function renderGroupTabBar(
  groups: readonly ModelPickerTab[], activeIndex: number, hoveredTab: ModelPickerTabHit | undefined,
  width: number, theme: FooterThemeAdapter, tabRow: number,
): { readonly line?: string; readonly tabHits: readonly MouseHitBox<ModelPickerTabHit>[] } {
  if (groups.length === 0) return { tabHits: [] };
  const plains = groups.map((g, idx) => formatTabChipPlain(g, idx === activeIndex));
  const { start, end } = computeVisibleTabRange(plains.map(measureVisibleWidth), activeIndex, Math.max(1, width - 2));
  const hasPrev = start > 0;
  const hasNext = end < groups.length;
  const tabHits: MouseHitBox<ModelPickerTabHit>[] = [];
  const parts: string[] = [];
  let cursorX = 2;

  if (hasPrev) {
    const hit: ModelPickerTabHit = { kind: "prev" };
    parts.push(theme.fg(isSameTabHit(hoveredTab, hit) ? "text" : "muted", "‹"), " ");
    if (cursorX < width) tabHits.push({ row: tabRow, startX: cursorX, endX: Math.min(width, cursorX + 1), value: hit });
    cursorX += 2;
  }

  for (let i = start; i < end; i += 1) {
    if (i > start) { parts.push("  "); cursorX += 2; }
    const hit: ModelPickerTabHit = { kind: "group", index: i };
    const maxChipBudget = Math.max(1, width - cursorX - (hasNext ? 2 : 0));
    const rawPlain = plains[i]!;
    const fittedPlain = measureVisibleWidth(rawPlain) <= maxChipBudget ? rawPlain : truncateAnsiToWidth(rawPlain, maxChipBudget, "…");
    const chipWidth = measureVisibleWidth(fittedPlain);
    parts.push(styleTabChip(groups[i]!, fittedPlain, i === activeIndex, isSameTabHit(hoveredTab, hit), theme));
    if (cursorX < width && chipWidth > 0) tabHits.push({ row: tabRow, startX: cursorX, endX: Math.min(width, cursorX + chipWidth), value: hit });
    cursorX += chipWidth;
  }

  if (hasNext && cursorX + 1 < width) {
    const hit: ModelPickerTabHit = { kind: "next" };
    parts.push(" ", theme.fg(isSameTabHit(hoveredTab, hit) ? "text" : "muted", "›"));
    tabHits.push({ row: tabRow, startX: cursorX + 1, endX: Math.min(width, cursorX + 2), value: hit });
  }
  return { line: clamp(`  ${parts.join("")}`, width), tabHits };
}

function fitModelLabel(label: string, budget: number): string {
  const width = measureVisibleWidth(label);
  if (width <= budget) return label;
  // Keep both the provider and the release suffix without splitting wide characters.
  const tail = Math.floor((budget - 1) / 2);
  return truncateAnsiToWidth(label, budget, "…" + sliceByColumn(label, width - tail, tail, true));
}

function renderModelRow(
  row: Extract<ModelPickerRow, { kind: "model" }>, focused: boolean, currentRef: string | undefined,
  defaultRef: string | undefined, width: number, theme: FooterThemeAdapter,
): string {
  const cursor = focused ? theme.bold(theme.fg("accent", "›")) : " ";
  const refLower = row.item.ref.toLowerCase();
  const isCurrent = refLower === currentRef?.toLowerCase();
  const isDefault = refLower === defaultRef?.toLowerCase();
  const dot = isCurrent ? theme.fg("success", "●") : theme.fg("dim", "·");
  const rawLabel = row.groupName.toLowerCase() === row.item.provider.toLowerCase() ? row.item.id : row.item.ref;
  const prefix = ` ${cursor} ${dot} `;
  const space = width - measureVisibleWidth(prefix);
  if (space <= 0) return clamp(prefix, width);

  const badges: string[] = [];
  if (isCurrent) badges.push(theme.fg("success", "current"));
  if (isDefault) badges.push(theme.fg("muted", "default"));
  const right = width >= 60 ? badges.join(theme.fg("dim", " · ")) : "";
  const budget = space - (right ? measureVisibleWidth(right) + 2 : 0);
  const label = fitModelLabel(sanitizeTerminalInlineText(rawLabel), budget);
  const styled = focused ? theme.bold(theme.fg("accent", label)) : theme.fg("text", label);
  const name = sanitizeTerminalInlineText(row.item.name ?? "");
  const showName = name && measureVisibleWidth(label + name) + 3 <= budget
    && name.toLowerCase() !== sanitizeTerminalInlineText(row.item.id).toLowerCase();
  const left = prefix + styled + (showName ? theme.fg("dim", ` (${name})`) : "");
  return alignRow(left, right, width);
}

function renderPickerRow(
  row: ModelPickerRow, focused: boolean, currentRef: string | undefined,
  defaultRef: string | undefined, width: number, theme: FooterThemeAdapter,
): string {
  if (row.kind === "clear") {
    const cursor = focused ? theme.bold(theme.fg("accent", "›")) : " ";
    return clamp(` ${cursor} ${theme.fg(focused ? "accent" : "muted", sanitizeTerminalInlineText(row.label))}`, width);
  }
  if (row.kind === "group") {
    const icon = row.isCustom ? "★" : "▾";
    return clamp(`  ${theme.bold(theme.fg(row.isCustom ? "warning" : "accent", `${icon} ${sanitizeTerminalInlineText(row.name)}`))} ${theme.fg("dim", `(${row.count})`)}`, width);
  }
  return renderModelRow(row, focused, currentRef, defaultRef, width, theme);
}

function buildModelPickerHints(snap: GroupedModelPickerState["snapshot"]): ActionHintItem[] {
  const hasEffort = snap.effort !== undefined;
  return [
    { key: "↑↓", label: "move", priority: "optional" },
    ...(snap.groups.length > 1
      ? [hasEffort
          ? { key: "Tab", label: "group", priority: "secondary" as const }
          : { key: "←→/Tab", compactKey: "Tab", label: "group", priority: "secondary" as const }]
      : []),
    ...(hasEffort ? [{ key: "←→", label: "effort", priority: "secondary" as const }] : []),
    ...(snap.canRefresh ? [{ key: "Ctrl+R", label: "refresh", priority: "secondary" as const }] : []),
    ...(snap.query.length > 0 ? [{ key: "Ctrl+U", label: "clear", priority: "optional" as const }] : []),
    { key: "Enter", label: "select", priority: "primary" },
    { key: "Esc", label: "cancel", priority: "primary" },
  ];
}

function renderPickerBodyLines(
  snap: GroupedModelPickerState["snapshot"], maxPickerRows: number, safeWidth: number,
  theme: FooterThemeAdapter, baseRow: number, options?: ModelPickerRenderOptions,
): { readonly lines: string[]; readonly rowMap: ReadonlyMap<number, number> } {
  const rowMap = new Map<number, number>();
  if (snap.rows.length === 0) return { lines: [clamp(`  ${theme.fg("muted", "No matching models.")}`, safeWidth)], rowMap };
  const win = computeBoundedListWindow(snap.rows.length, Math.max(0, snap.selectedRowIndex), maxPickerRows, options?.windowStart);
  options?.onWindowStart?.(win.start);
  const out: string[] = [];
  if (win.start > 0) out.push(clamp(`  ${theme.fg("dim", `… ${win.start} above`)}`, safeWidth));
  for (let i = win.start; i < win.end; i += 1) {
    const row = snap.rows[i]!;
    if (row.kind !== "group") rowMap.set(baseRow + out.length, i);
    out.push(renderPickerRow(row, i === snap.selectedRowIndex, snap.currentModelRef, snap.defaultModelRef, safeWidth, theme));
  }
  if (win.end < snap.rows.length) out.push(clamp(`  ${theme.fg("dim", `… ${snap.rows.length - win.end} below`)}`, safeWidth));
  return { lines: out, rowMap };
}

export function renderGroupedModelPicker(
  state: GroupedModelPickerState,
  width: number,
  theme: FooterThemeAdapter,
  options?: ModelPickerRenderOptions,
): string[] {
  const safeWidth = Math.max(0, Math.floor(width));
  if (safeWidth === 0) return [];
  const snap = state.snapshot;
  const maxPickerRows = resolveAdaptivePanelViewport({
    terminalRows: options?.terminalRows,
    chromeRows: (snap.groups.length > 0 ? 7 : 6) + (snap.effort ? 1 : 0),
    ratio: 0.65,
    minRows: 5,
    maxRows: 28,
    defaultRows: MAX_PICKER_ROWS,
  });
  state.setPageStep(Math.max(1, maxPickerRows - 2));
  const countTag =
    snap.query.trim().length > 0 ? ` (${snap.matchingModels}/${snap.totalModels})` : ` (${snap.totalModels})`;
  const safeQuery = sanitizeTerminalInlineText(snap.query);
  const searchLine = safeQuery
    ? `  ${theme.fg("muted", "Filter:")} ${theme.fg("text", safeQuery)}${theme.fg("accent", "▏")}`
    : `  ${theme.fg("dim", "Filter: type to search models or groups…")}`;
  const safeStatus = snap.statusMessage ? sanitizeTerminalInlineText(snap.statusMessage) : "";
  const headerLine = safeStatus
    ? clamp(alignRow(searchLine, `${theme.fg("dim", safeStatus)} `, safeWidth), safeWidth)
    : clamp(searchLine, safeWidth);

  const dividerTitle = `${sanitizeTerminalInlineText(snap.title)}${countTag}`;
  const topDivider = snap.effort
    ? renderEffortPanelDivider({
      title: dividerTitle,
      width: safeWidth,
      theme,
      effort: snap.effort,
      effectsMode: options?.effectsMode,
      nowMs: options?.nowMs,
    })
    : renderPanelDivider(dividerTitle, safeWidth, theme);
  const lines: string[] = [topDivider, headerLine];
  const tabs = renderGroupTabBar(snap.groups, snap.activeGroupIndex, options?.hoveredTab, safeWidth, theme, lines.length);
  if (tabs.line !== undefined) lines.push(tabs.line);
  lines.push("");

  const body = renderPickerBodyLines(snap, maxPickerRows, safeWidth, theme, lines.length, options);
  lines.push(...body.lines);
  lines.push("");

  let effortHits: readonly MouseHitBox<EffortSliderHit>[] | undefined;
  if (snap.effort) {
    const slider = renderEffortSliderLine({
      effort: snap.effort,
      width: safeWidth,
      row: lines.length,
      theme,
      effectsMode: options?.effectsMode,
      nowMs: options?.nowMs,
      hoveredHit: options?.hoveredEffort,
    });
    lines.push(slider.line);
    effortHits = slider.hits;
  }
  options?.onHitMap?.({ tabHits: tabs.tabHits, rowMap: body.rowMap, ...(effortHits ? { effortHits } : {}) });

  const bottomRule = snap.effort
    ? renderEffortPanelBottomRule({
      width: safeWidth,
      theme,
      effort: snap.effort,
      effectsMode: options?.effectsMode,
      nowMs: options?.nowMs,
    })
    : renderPanelBottomRule(safeWidth, theme);
  lines.push(renderFittedActionHints(buildModelPickerHints(snap), safeWidth, theme), bottomRule);
  return lines;
}
