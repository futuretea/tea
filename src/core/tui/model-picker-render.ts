import { sliceByColumn } from "@earendil-works/pi-tui";
import { sanitizeTerminalInlineText } from "../guard/terminal-sanitize.js";
import { alignRow } from "./row-layout.js";
import {
  type ActionHintItem,
  type MouseHitBox,
  computeBoundedListWindow,
  renderFittedActionHints,
  renderPanelBottomRule,
  renderPanelDivider,
  resolveAdaptivePanelViewport,
} from "./action-hint.js";
import { type FooterThemeAdapter, measureVisibleWidth, truncateAnsiToWidth } from "./tui-primitives.js";
import type { GroupedModelPickerState, ModelPickerRow, ModelPickerTab } from "./model-picker-state.js";

const MAX_PICKER_ROWS = 12;

export type ModelPickerTabHit =
  | { readonly kind: "group"; readonly index: number }
  | { readonly kind: "prev" }
  | { readonly kind: "next" };

export interface ModelPickerHitMap {
  readonly tabHits: readonly MouseHitBox<ModelPickerTabHit>[];
  readonly rowMap: ReadonlyMap<number, number>;
}

export interface ModelPickerRenderOptions {
  readonly terminalRows?: number;
  readonly hoveredTab?: ModelPickerTabHit;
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

function computeVisibleTabRange(
  widths: readonly number[],
  activeIndex: number,
  maxWidth: number,
): { readonly start: number; readonly end: number } {
  const total = widths.length;
  if (total === 0) return { start: 0, end: 0 };
  const sep = 2;
  const sumRange = (s: number, e: number): number => {
    let w = 0;
    for (let i = s; i < e; i += 1) w += (widths[i] ?? 0) + (i > s ? sep : 0);
    if (s > 0) w += 2; // "‹ "
    if (e < total) w += 2; // " ›"
    return w;
  };
  const anchor = Math.max(0, Math.min(total - 1, activeIndex));
  let start = anchor;
  let end = anchor + 1;
  while (true) {
    let grew = false;
    if (end < total && sumRange(start, end + 1) <= maxWidth) {
      end += 1;
      grew = true;
    }
    if (start > 0 && sumRange(start - 1, end) <= maxWidth) {
      start -= 1;
      grew = true;
    }
    if (!grew) break;
  }
  return { start, end };
}

function renderGroupTabBar(
  groups: readonly ModelPickerTab[],
  activeIndex: number,
  hoveredTab: ModelPickerTabHit | undefined,
  width: number,
  theme: FooterThemeAdapter,
  tabRow: number,
): { readonly line?: string; readonly tabHits: readonly MouseHitBox<ModelPickerTabHit>[] } {
  if (groups.length === 0) return { tabHits: [] };
  const innerBudget = Math.max(1, width - 2);
  const plains = groups.map((g, idx) => formatTabChipPlain(g, idx === activeIndex));
  const widths = plains.map((p) => measureVisibleWidth(p));
  const { start, end } = computeVisibleTabRange(widths, activeIndex, innerBudget);
  const hasPrev = start > 0;
  const hasNext = end < groups.length;
  const tabHits: MouseHitBox<ModelPickerTabHit>[] = [];
  const parts: string[] = [];
  let cursorX = 2;

  if (hasPrev) {
    const hit: ModelPickerTabHit = { kind: "prev" };
    parts.push(theme.fg(isSameTabHit(hoveredTab, hit) ? "text" : "muted", "‹"));
    if (cursorX < width) tabHits.push({ row: tabRow, startX: cursorX, endX: Math.min(width, cursorX + 1), value: hit });
    parts.push(" ");
    cursorX += 2;
  }

  for (let i = start; i < end; i += 1) {
    if (i > start) {
      parts.push("  ");
      cursorX += 2;
    }
    const g = groups[i]!;
    const hit: ModelPickerTabHit = { kind: "group", index: i };
    const maxChipBudget = Math.max(1, width - cursorX - (hasNext ? 2 : 0));
    const rawPlain = plains[i]!;
    const fittedPlain = measureVisibleWidth(rawPlain) <= maxChipBudget
      ? rawPlain
      : truncateAnsiToWidth(rawPlain, maxChipBudget, "…");
    const chipWidth = measureVisibleWidth(fittedPlain);
    parts.push(styleTabChip(g, fittedPlain, i === activeIndex, isSameTabHit(hoveredTab, hit), theme));
    if (cursorX < width && chipWidth > 0) {
      tabHits.push({ row: tabRow, startX: cursorX, endX: Math.min(width, cursorX + chipWidth), value: hit });
    }
    cursorX += chipWidth;
  }

  if (hasNext && cursorX + 1 < width) {
    const hit: ModelPickerTabHit = { kind: "next" };
    parts.push(" ");
    cursorX += 1;
    parts.push(theme.fg(isSameTabHit(hoveredTab, hit) ? "text" : "muted", "›"));
    tabHits.push({ row: tabRow, startX: cursorX, endX: Math.min(width, cursorX + 1), value: hit });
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
  row: Extract<ModelPickerRow, { kind: "model" }>,
  focused: boolean,
  currentRef: string | undefined,
  defaultRef: string | undefined,
  width: number,
  theme: FooterThemeAdapter,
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
  row: ModelPickerRow,
  focused: boolean,
  currentRef: string | undefined,
  defaultRef: string | undefined,
  width: number,
  theme: FooterThemeAdapter,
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
  return [
    { key: "↑↓", label: "move", priority: "optional" },
    ...(snap.groups.length > 1
      ? [{ key: "←→/Tab", compactKey: "Tab", label: "group", priority: "secondary" as const }]
      : []),
    ...(snap.canRefresh ? [{ key: "Ctrl+R", label: "refresh", priority: "secondary" as const }] : []),
    ...(snap.query.length > 0 ? [{ key: "Ctrl+U", label: "clear", priority: "optional" as const }] : []),
    { key: "Enter", label: "select", priority: "primary" },
    { key: "Esc", label: "cancel", priority: "primary" },
  ];
}

function renderPickerBodyLines(
  snap: GroupedModelPickerState["snapshot"],
  maxPickerRows: number,
  safeWidth: number,
  theme: FooterThemeAdapter,
  baseRow: number,
  options?: ModelPickerRenderOptions,
): { readonly lines: string[]; readonly rowMap: ReadonlyMap<number, number> } {
  const rowMap = new Map<number, number>();
  if (snap.rows.length === 0) {
    return { lines: [clamp(`  ${theme.fg("muted", "No matching models.")}`, safeWidth)], rowMap };
  }
  const win = computeBoundedListWindow(
    snap.rows.length,
    Math.max(0, snap.selectedRowIndex),
    maxPickerRows,
    options?.windowStart,
  );
  options?.onWindowStart?.(win.start);
  const out: string[] = [];
  if (win.start > 0) out.push(clamp(`  ${theme.fg("dim", `… ${win.start} above`)}`, safeWidth));
  for (let i = win.start; i < win.end; i += 1) {
    const row = snap.rows[i]!;
    if (row.kind !== "group") rowMap.set(baseRow + out.length, i);
    out.push(
      renderPickerRow(row, i === snap.selectedRowIndex, snap.currentModelRef, snap.defaultModelRef, safeWidth, theme),
    );
  }
  if (win.end < snap.rows.length) {
    out.push(clamp(`  ${theme.fg("dim", `… ${snap.rows.length - win.end} below`)}`, safeWidth));
  }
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
    chromeRows: snap.groups.length > 0 ? 7 : 6,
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

  const lines: string[] = [renderPanelDivider(`${sanitizeTerminalInlineText(snap.title)}${countTag}`, safeWidth, theme), headerLine];
  const tabs = renderGroupTabBar(snap.groups, snap.activeGroupIndex, options?.hoveredTab, safeWidth, theme, lines.length);
  if (tabs.line !== undefined) lines.push(tabs.line);
  lines.push("");

  const body = renderPickerBodyLines(snap, maxPickerRows, safeWidth, theme, lines.length, options);
  lines.push(...body.lines);
  options?.onHitMap?.({ tabHits: tabs.tabHits, rowMap: body.rowMap });

  lines.push("", renderFittedActionHints(buildModelPickerHints(snap), safeWidth, theme), renderPanelBottomRule(safeWidth, theme));
  return lines;
}
