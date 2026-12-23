import { sanitizeAskUserText } from "../ask-user/schema.js";
import { alignRow } from "../subagent/subagent-render-helpers.js";
import {
  type ActionHintItem,
  renderFittedActionHints,
  renderPanelBottomRule,
  renderPanelDivider,
  resolveAdaptivePanelViewport,
} from "./action-hint.js";
import { type FooterThemeAdapter, measureVisibleWidth, truncateAnsiToWidth } from "../tui-footer.js";
import type { GroupedModelPickerState, ModelPickerRow } from "./model-picker-state.js";

const MAX_PICKER_ROWS = 12;

export interface ModelPickerHitMap {
  readonly rowMap: ReadonlyMap<number, number>;
}

export interface ModelPickerRenderOptions {
  readonly terminalRows?: number;
  readonly onHitMap?: (map: ModelPickerHitMap) => void;
}

function clamp(line: string, width: number): string {
  return measureVisibleWidth(line) <= width ? line : truncateAnsiToWidth(line, width, "");
}

function computePickerWindow(
  rows: readonly ModelPickerRow[],
  selectedIndex: number,
  maxTotalRows: number,
): { start: number; end: number } {
  if (rows.length <= maxTotalRows) return { start: 0, end: rows.length };
  const anchor = selectedIndex >= 0 ? selectedIndex : 0;
  const innerSlots = Math.max(1, maxTotalRows - 2);
  let start = Math.max(0, Math.min(anchor - Math.floor(innerSlots / 2), rows.length - innerSlots));
  // Keep the group header visible when anchored right underneath it.
  if (start > 0 && anchor === start && rows[start - 1]?.kind === "group") {
    start -= 1;
  }
  const hasAbove = start > 0;
  const slotsAfterTop = maxTotalRows - (hasAbove ? 1 : 0);
  const hasBelow = start + slotsAfterTop < rows.length;
  const visibleCount = hasBelow ? Math.max(1, slotsAfterTop - 1) : rows.length - start;
  const end = Math.min(rows.length, start + visibleCount);
  if (!hasBelow && end - start < slotsAfterTop) {
    start = Math.max(0, end - slotsAfterTop);
  }
  return { start, end };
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
  const isCurrent = Boolean(currentRef && refLower === currentRef.toLowerCase());
  const isDefault = Boolean(defaultRef && refLower === defaultRef.toLowerCase());
  const dot = isCurrent ? theme.fg("success", "●") : theme.fg("dim", "·");
  const rawLabel = row.groupName.toLowerCase() === row.item.provider.toLowerCase() ? row.item.id : row.item.ref;
  const label = sanitizeAskUserText(rawLabel);
  const styledLabel = focused ? theme.bold(theme.fg("accent", label)) : theme.fg("text", label);
  const safeName = row.item.name ? sanitizeAskUserText(row.item.name) : "";
  const displayName =
    safeName && safeName.toLowerCase() !== sanitizeAskUserText(row.item.id).toLowerCase()
      ? ` ${theme.fg("dim", `(${safeName})`)}`
      : "";
  const badges: string[] = [];
  if (isCurrent) badges.push(theme.fg("success", "current"));
  if (isDefault) badges.push(theme.fg("muted", "default"));
  const left = `   ${cursor} ${dot} ${styledLabel}${displayName}`;
  if (badges.length === 0) return clamp(left, width);
  const right = `${badges.join(theme.fg("dim", " · "))} `;
  return clamp(alignRow(left, right, width), width);
}

function renderPickerRow(
  row: ModelPickerRow,
  focused: boolean,
  currentRef: string | undefined,
  defaultRef: string | undefined,
  width: number,
  theme: FooterThemeAdapter,
): string {
  if (row.kind === "group") {
    const icon = row.isCustom ? "★" : "▾";
    const badge = theme.fg("dim", `(${row.count})`);
    const safeGroupName = sanitizeAskUserText(row.name);
    return clamp(`  ${theme.bold(theme.fg(row.isCustom ? "warning" : "accent", `${icon} ${safeGroupName}`))} ${badge}`, width);
  }
  if (row.kind === "clear") {
    const cursor = focused ? theme.bold(theme.fg("accent", "›")) : " ";
    return clamp(` ${cursor} ${theme.fg(focused ? "accent" : "muted", sanitizeAskUserText(row.label))}`, width);
  }
  return renderModelRow(row, focused, currentRef, defaultRef, width, theme);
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
    chromeRows: 6,
    ratio: 0.65,
    minRows: 5,
    maxRows: 28,
    defaultRows: MAX_PICKER_ROWS,
  });
  state.setPageStep(Math.max(1, maxPickerRows - 2));
  const countTag =
    snap.query.trim().length > 0 ? ` (${snap.matchingModels}/${snap.totalModels})` : ` (${snap.totalModels})`;
  const safeQuery = sanitizeAskUserText(snap.query);
  const searchLine = safeQuery
    ? `  ${theme.fg("muted", "Filter:")} ${theme.fg("text", safeQuery)}${theme.fg("accent", "▏")}`
    : `  ${theme.fg("dim", "Filter: type to search models or groups…")}`;
  const safeStatus = snap.statusMessage ? sanitizeAskUserText(snap.statusMessage) : "";
  const headerLine = safeStatus
    ? clamp(alignRow(searchLine, `${theme.fg("dim", safeStatus)} `, safeWidth), safeWidth)
    : clamp(searchLine, safeWidth);

  const lines: string[] = [renderPanelDivider(`${sanitizeAskUserText(snap.title)}${countTag}`, safeWidth, theme), headerLine, ""];
  const rowMap = new Map<number, number>();

  if (snap.rows.length === 0) {
    lines.push(clamp(`  ${theme.fg("muted", "No matching models.")}`, safeWidth));
  } else {
    const win = computePickerWindow(snap.rows, snap.selectedRowIndex, maxPickerRows);
    if (win.start > 0) lines.push(clamp(`  ${theme.fg("dim", `… ${win.start} above`)}`, safeWidth));
    for (let i = win.start; i < win.end; i += 1) {
      const row = snap.rows[i]!;
      if (row.kind !== "group") rowMap.set(lines.length, i);
      lines.push(
        renderPickerRow(
          row,
          i === snap.selectedRowIndex,
          snap.currentModelRef,
          snap.defaultModelRef,
          safeWidth,
          theme,
        ),
      );
    }
    if (win.end < snap.rows.length) {
      lines.push(clamp(`  ${theme.fg("dim", `… ${snap.rows.length - win.end} below`)}`, safeWidth));
    }
  }
  options?.onHitMap?.({ rowMap });

  const hints: ActionHintItem[] = [
    { key: "↑↓", label: "move", priority: "optional" },
    { key: "Tab", label: "group", priority: "secondary" },
    ...(snap.canRefresh ? [{ key: "Ctrl+R", label: "refresh", priority: "secondary" as const }] : []),
    ...(snap.query.length > 0 ? [{ key: "Ctrl+U", label: "clear", priority: "optional" as const }] : []),
    { key: "Enter", label: "select", priority: "primary" },
    { key: "Esc", label: "cancel", priority: "primary" },
  ];
  lines.push("", renderFittedActionHints(hints, safeWidth, theme), renderPanelBottomRule(safeWidth, theme));
  return lines;
}
