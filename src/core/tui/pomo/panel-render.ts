import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import {
  type ActionHintItem,
  type MouseHitBox,
  computeBoundedListWindow,
  renderDockHairline,
  renderFittedActionHints,
  renderPanelBottomRule,
  renderPanelDivider,
  resolveAdaptivePanelViewport,
} from "../action-hint.js";
import { alignRow, alignRowWithDroppableHint } from "../row-layout.js";
import {
  type FooterThemeAdapter,
  type FooterThemeColor,
  measureVisibleWidth,
  truncateAnsiToWidth,
} from "../tui-primitives.js";
import type { PomoPanelState, PomoTimerActionItem } from "./panel-state.js";
import {
  BUILTIN_POMO_PRESETS,
  type PomoHistoryEntry,
  type PomoPanelTab,
  type PomoPreset,
  type PomoSettings,
  type PomoSnapshot,
  addDaysToDateKey,
  formatFocusMinutesTotal,
  formatLocalDateKey,
  formatPomoClock,
  formatPomoPhaseLabel,
  getPhaseDurationMinutes,
} from "./types.js";

export interface PomoPanelHitMap {
  readonly rowMap: ReadonlyMap<number, number>;
  readonly tabHits: readonly MouseHitBox<PomoPanelTab>[];
}

export interface PomoPanelRenderOptions {
  readonly terminalRows?: number;
  readonly windowStart?: number;
  readonly onWindowStart?: (start: number) => void;
  readonly onHitMap?: (map: PomoPanelHitMap) => void;
}

const TIMER_HINTS: readonly ActionHintItem[] = [
  { key: "Space", label: "start/pause", priority: "primary" },
  { key: "Enter", label: "select", priority: "primary" },
  { key: "s", label: "skip", priority: "secondary" },
  { key: "r", label: "reset", priority: "secondary" },
  { key: "x", label: "stop", priority: "secondary" },
  { key: "e", label: "label", priority: "optional" },
  { key: "b", label: "bell", priority: "optional" },
  { key: "Tab", label: "views", priority: "secondary" },
  { key: "Esc", label: "close", priority: "primary" },
];

const PRESETS_HINTS: readonly ActionHintItem[] = [
  { key: "Enter", label: "apply", priority: "primary" },
  { key: "+/-", label: "focus ±5m", priority: "secondary" },
  { key: "c", label: "custom", priority: "secondary" },
  { key: "Space", label: "start/pause", priority: "secondary" },
  { key: "Tab", label: "views", priority: "secondary" },
  { key: "Esc", label: "close", priority: "primary" },
];

const STATS_HINTS: readonly ActionHintItem[] = [
  { key: "↑↓", label: "scroll", priority: "secondary" },
  { key: "Space", label: "start/pause", priority: "primary" },
  { key: "Tab", label: "views", priority: "secondary" },
  { key: "Esc", label: "close", priority: "primary" },
];

const INPUT_HINTS: readonly ActionHintItem[] = [
  { key: "Enter", label: "confirm", priority: "primary" },
  { key: "Ctrl+U", compactKey: "^U", label: "clear", priority: "secondary" },
  { key: "Esc", label: "cancel", priority: "primary" },
];

export function computePomoBodyRows(terminalRows?: number): number {
  return resolveAdaptivePanelViewport({
    terminalRows,
    chromeRows: 10,
    ratio: 0.65,
    minRows: 3,
    maxRows: 16,
    defaultRows: 9,
  });
}

function statusMeta(snapshot: PomoSnapshot): {
  readonly glyph: string;
  readonly badge: string;
  readonly color: FooterThemeColor;
} {
  if (snapshot.status === "idle") {
    return { glyph: "○", badge: "READY", color: "muted" };
  }
  if (snapshot.status === "awaiting_next") {
    const completed = snapshot.lastCompletedPhase;
    const badge = completed === "focus" ? "FOCUS DONE" : completed ? "BREAK DONE" : "NEXT READY";
    return { glyph: "✓", badge, color: "success" };
  }
  if (snapshot.status === "paused") {
    return { glyph: "⏸", badge: "PAUSED", color: "warning" };
  }
  if (snapshot.phase === "focus") {
    return { glyph: "●", badge: "FOCUS", color: "accent" };
  }
  return {
    glyph: "☕",
    badge: snapshot.phase === "long_break" ? "LONG BREAK" : "BREAK",
    color: "success",
  };
}

function computeProgressRatio(snapshot: PomoSnapshot): number {
  if (snapshot.status === "idle") return 0;
  if (snapshot.status === "awaiting_next") return 1;
  if (snapshot.totalDurationMs <= 0) return 0;
  return Math.max(0, Math.min(1, 1 - snapshot.remainingMs / snapshot.totalDurationMs));
}

function renderProgressBar(ratio: number, slots: number, color: FooterThemeColor, theme: FooterThemeAdapter): string {
  const filled = Math.max(0, Math.min(slots, Math.round(ratio * slots)));
  const empty = slots - filled;
  return `${theme.fg(color, "█".repeat(filled))}${theme.fg("borderMuted", "░".repeat(empty))}`;
}

function renderCycleDots(completed: number, total: number, theme: FooterThemeAdapter): string {
  const safeTotal = Math.max(1, total);
  const clamped = Math.max(0, Math.min(safeTotal, completed));
  const dots: string[] = [];
  for (let i = 0; i < safeTotal; i += 1) {
    dots.push(i < clamped ? theme.fg("accent", "●") : theme.fg("dim", "○"));
  }
  return `${dots.join(" ")} ${theme.fg("dim", `${clamped}/${safeTotal}`)}`;
}

function sliceTrailingToWidth(text: string, maxCols: number): string {
  if (maxCols <= 0 || !text) return "";
  if (measureVisibleWidth(text) <= maxCols) return text;
  if (maxCols === 1) return "…";
  const chars = Array.from(text);
  let used = 1;
  let start = chars.length;
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const chW = Math.max(1, measureVisibleWidth(chars[i]!));
    if (used + chW > maxCols) break;
    used += chW;
    start = i;
  }
  return `…${chars.slice(start).join("")}`;
}

function renderTimerHero(snapshot: PomoSnapshot, safeWidth: number, theme: FooterThemeAdapter): string[] {
  const lines: string[] = [];
  const meta = statusMeta(snapshot);
  const clock = snapshot.status === "awaiting_next"
    ? "00:00"
    : formatPomoClock(snapshot.remainingMs);
  const ratio = computeProgressRatio(snapshot);
  const barSlots = safeWidth >= 100 ? 18 : safeWidth >= 72 ? 12 : 0;
  const barPart = barSlots > 0 ? `  ${renderProgressBar(ratio, barSlots, meta.color, theme)}` : "";
  const badge = theme.bold(theme.fg(meta.color, `${meta.glyph} ${meta.badge}`));
  const left = `  ${badge}  ${theme.bold(theme.fg("text", clock))}${barPart}`;

  const cyclePart = renderCycleDots(snapshot.completedInCycle, snapshot.settings.longBreakInterval, theme);
  const todayPart = theme.fg("dim", `Today ${snapshot.todayCompleted}`);
  const rightMeta = safeWidth >= 82 ? `${cyclePart}  ${todayPart}` : todayPart;
  lines.push(safeWidth >= 56 ? alignRow(left, rightMeta, safeWidth) : alignRowWithDroppableHint(left, rightMeta, safeWidth));

  const s = snapshot.settings;
  const cfgMeta = theme.fg(
    "dim",
    `${s.focusMinutes}/${s.shortBreakMinutes}/${s.longBreakMinutes}m · bell ${s.bellEnabled ? "on" : "off"}`,
  );

  if (snapshot.status === "awaiting_next") {
    const nextMins = getPhaseDurationMinutes(snapshot.nextPhase, s);
    const nextLabel = formatPomoPhaseLabel(snapshot.nextPhase);
    const leftSub = `    ${theme.fg("success", `Next: ${nextLabel} (${nextMins}m)`)} ${theme.fg("dim", "— press Space or Enter")}`;
    lines.push(alignRowWithDroppableHint(leftSub, cfgMeta, safeWidth));
  } else if (snapshot.label) {
    const cleanLabel = sanitizeTerminalInlineText(snapshot.label);
    const leftSub = `    ${theme.fg("muted", "Task:")} ${theme.fg("text", cleanLabel)}`;
    lines.push(alignRowWithDroppableHint(leftSub, cfgMeta, safeWidth));
  } else if (safeWidth >= 52) {
    const hint = snapshot.status === "idle" ? "Press Space or Enter to begin focusing" : formatPomoPhaseLabel(snapshot.phase);
    lines.push(alignRowWithDroppableHint(`    ${theme.fg("dim", hint)}`, cfgMeta, safeWidth));
  }

  return lines;
}

function renderTabRow(
  state: PomoPanelState,
  rowIndex: number,
  safeWidth: number,
  theme: FooterThemeAdapter,
): { readonly line: string; readonly hits: readonly MouseHitBox<PomoPanelTab>[] } {
  const tabs: ReadonlyArray<{ readonly id: PomoPanelTab; readonly label: string }> = [
    { id: "timer", label: "Timer" },
    { id: "presets", label: "Presets" },
    { id: "stats", label: `Stats (${state.pomo.todayCompleted})` },
  ];

  const indent = "  ";
  const sep = "  ";
  const parts: string[] = [];
  const hits: MouseHitBox<PomoPanelTab>[] = [];
  let cursorX = measureVisibleWidth(indent);

  for (let i = 0; i < tabs.length; i += 1) {
    if (i > 0) cursorX += measureVisibleWidth(sep);
    const tab = tabs[i]!;
    const active = state.tab === tab.id;
    const hovered = state.hoveredTab === tab.id && !active;
    const rawLabel = active ? `[${tab.label}]` : tab.label;
    const labelW = measureVisibleWidth(rawLabel);
    if (cursorX < safeWidth) {
      hits.push({ row: rowIndex, startX: cursorX, endX: Math.min(safeWidth, cursorX + labelW), value: tab.id });
    }
    cursorX += labelW;
    if (active) parts.push(theme.bold(theme.fg("accent", rawLabel)));
    else if (hovered) parts.push(theme.fg("text", rawLabel));
    else parts.push(theme.fg("muted", rawLabel));
  }

  return { line: truncateAnsiToWidth(`${indent}${parts.join(sep)}`, safeWidth, ""), hits };
}

function renderInputBox(state: PomoPanelState, safeWidth: number, theme: FooterThemeAdapter): string[] {
  const safeInput = sanitizeTerminalInlineText(state.inputBuffer, { collapseWhitespace: false, trim: false });
  const isLabel = state.inputMode === "label";
  const label = isLabel ? "Focus label: " : "Durations: ";
  const budget = Math.max(1, safeWidth - 2 - measureVisibleWidth(label) - 1);
  const visible = sliceTrailingToWidth(safeInput, budget);
  const prompt = `  ${theme.bold(theme.fg("accent", label))}${theme.fg("text", visible)}${theme.fg("accent", "▏")}`;
  const hint = isLabel
    ? "  Describe your focus task (leave empty and press Enter to clear)"
    : "  focus/short/long[/cycles] in minutes (e.g. 25/5/15 or 50 10 20 3)";
  return [
    truncateAnsiToWidth(prompt, safeWidth, ""),
    truncateAnsiToWidth(theme.fg("dim", hint), safeWidth, ""),
  ];
}

function renderTimerActionRow(
  item: PomoTimerActionItem,
  selected: boolean,
  safeWidth: number,
  theme: FooterThemeAdapter,
): string {
  const cursor = selected ? theme.bold(theme.fg("accent", "› ")) : "  ";
  const textColor: FooterThemeColor = item.tone ?? "text";
  const label = selected ? theme.bold(theme.fg(textColor, item.label)) : theme.fg(textColor, item.label);
  const detail = item.detail && safeWidth >= 68
    ? `  ${theme.fg("dim", sanitizeTerminalInlineText(item.detail))}`
    : "";
  const left = `  ${cursor}${label}${detail}`;
  if (!item.shortcut) return truncateAnsiToWidth(left, safeWidth, "");
  return alignRowWithDroppableHint(left, theme.fg("dim", item.shortcut), safeWidth);
}

function isPresetActive(preset: PomoPreset, settings: PomoSettings): boolean {
  return (
    preset.focusMinutes === settings.focusMinutes &&
    preset.shortBreakMinutes === settings.shortBreakMinutes &&
    preset.longBreakMinutes === settings.longBreakMinutes &&
    preset.longBreakInterval === settings.longBreakInterval
  );
}

function renderPresetRow(
  preset: PomoPreset | null,
  selected: boolean,
  settings: PomoSettings,
  safeWidth: number,
  theme: FooterThemeAdapter,
): string {
  const cursor = selected ? theme.bold(theme.fg("accent", "› ")) : "  ";
  if (!preset) {
    const label = selected ? theme.bold(theme.fg("accent", "Custom durations…")) : theme.fg("accent", "Custom durations…");
    const cur = `${settings.focusMinutes}/${settings.shortBreakMinutes}/${settings.longBreakMinutes}m × ${settings.longBreakInterval}`;
    return alignRowWithDroppableHint(`  ${cursor}  ${label}`, theme.fg("dim", `c · ${cur}`), safeWidth);
  }
  const active = isPresetActive(preset, settings);
  const marker = active ? theme.fg("success", "● ") : "  ";
  const name = selected ? theme.bold(theme.fg("text", preset.name)) : theme.fg("text", preset.name);
  const cadence = `${preset.focusMinutes}/${preset.shortBreakMinutes}/${preset.longBreakMinutes}m × ${preset.longBreakInterval}`;
  const desc = safeWidth >= 96 ? `  ${theme.fg("dim", preset.description)}` : "";
  const left = `  ${cursor}${marker}${name}${desc}`;
  return alignRowWithDroppableHint(left, theme.fg(active ? "success" : "dim", cadence), safeWidth);
}

function formatHistoryTimestamp(tsMs: number, todayDate: string): string {
  const dateKey = formatLocalDateKey(tsMs);
  const d = new Date(tsMs);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (dateKey === todayDate) return `Today ${hh}:${mm}`;
  return `${dateKey.slice(5)} ${hh}:${mm}`;
}

function renderWeekActivity(snapshot: PomoSnapshot, theme: FooterThemeAdapter): string {
  const blocks: string[] = [];
  for (let offset = -6; offset <= 0; offset += 1) {
    const key = addDaysToDateKey(snapshot.todayDate, offset);
    const count = snapshot.stats.dailyCounts[key] ?? 0;
    if (count === 0) blocks.push(theme.fg("dim", "·"));
    else if (count === 1) blocks.push(theme.fg("muted", "▄"));
    else if (count <= 3) blocks.push(theme.fg("accent", "▆"));
    else blocks.push(theme.bold(theme.fg("success", "█")));
  }
  return `${theme.fg("dim", "7d ")}[${blocks.join("")}]`;
}

function renderStatsTab(
  state: PomoPanelState,
  safeWidth: number,
  bodyRows: number,
  theme: FooterThemeAdapter,
  lines: string[],
  rowMap: Map<number, number>,
  options: PomoPanelRenderOptions,
): void {
  const snap = state.pomo;
  const stats = snap.stats;
  const todayMins = snap.stats.recent
    .filter((entry) => formatLocalDateKey(entry.completedAt) === snap.todayDate)
    .reduce((sum, entry) => sum + entry.durationMinutes, 0);
  const todaySummary = `${theme.bold(theme.fg("accent", String(snap.todayCompleted)))} today${todayMins > 0 ? theme.fg("dim", ` (${formatFocusMinutesTotal(todayMins)})`) : ""}`;
  const streakSummary = `${theme.bold(theme.fg("text", `${snap.activeStreakDays}d`))} streak${stats.bestStreakDays > 0 ? theme.fg("dim", ` (best ${stats.bestStreakDays}d)`) : ""}`;
  const totalSummary = `${theme.bold(theme.fg("text", String(stats.totalCompleted)))} total${stats.totalFocusMinutes > 0 ? theme.fg("dim", ` · ${formatFocusMinutesTotal(stats.totalFocusMinutes)}`) : ""}`;
  const summaryLeft = safeWidth >= 68
    ? `  ${todaySummary}  ${theme.fg("dim", "·")}  ${streakSummary}  ${theme.fg("dim", "·")}  ${totalSummary}`
    : `  ${todaySummary} · ${streakSummary}`;
  lines.push(
    safeWidth >= 80
      ? alignRowWithDroppableHint(summaryLeft, renderWeekActivity(snap, theme), safeWidth)
      : truncateAnsiToWidth(summaryLeft, safeWidth, ""),
  );

  const recent = stats.recent;
  if (recent.length === 0) {
    lines.push(truncateAnsiToWidth(`  ${theme.fg("muted", "No completed focus sessions recorded yet.")}`, safeWidth, ""));
    return;
  }

  const listBudget = Math.max(1, bodyRows - 1);
  const win = computeBoundedListWindow(recent.length, state.cursor, listBudget, options.windowStart);
  options.onWindowStart?.(win.start);
  if (win.start > 0) {
    lines.push(truncateAnsiToWidth(`  ${theme.fg("dim", `↑ ${win.start} more above`)}`, safeWidth, ""));
  }
  for (let i = win.start; i < win.end; i += 1) {
    rowMap.set(lines.length, i);
    const entry: PomoHistoryEntry = recent[i]!;
    const selected = i === state.cursor;
    const cursor = selected ? theme.bold(theme.fg("accent", "› ")) : "  ";
    const dur = theme.fg("success", `${entry.durationMinutes}m`);
    const labelText = entry.label
      ? `  ${selected ? theme.bold(theme.fg("text", sanitizeTerminalInlineText(entry.label))) : theme.fg("text", sanitizeTerminalInlineText(entry.label))}`
      : `  ${theme.fg("muted", "Focus session")}`;
    const when = theme.fg("dim", formatHistoryTimestamp(entry.completedAt, snap.todayDate));
    lines.push(alignRowWithDroppableHint(`  ${cursor}✓ ${dur}${labelText}`, when, safeWidth));
  }
  if (win.end < recent.length) {
    lines.push(truncateAnsiToWidth(`  ${theme.fg("dim", `↓ ${recent.length - win.end} more below`)}`, safeWidth, ""));
  }
}

function renderTimerTab(
  state: PomoPanelState,
  safeWidth: number,
  bodyRows: number,
  theme: FooterThemeAdapter,
  lines: string[],
  rowMap: Map<number, number>,
  options: PomoPanelRenderOptions,
): void {
  const actions = state.getTimerActions();
  const win = computeBoundedListWindow(actions.length, state.cursor, bodyRows, options.windowStart);
  options.onWindowStart?.(win.start);
  if (win.start > 0) lines.push(truncateAnsiToWidth(`  ${theme.fg("dim", `↑ ${win.start} more above`)}`, safeWidth, ""));
  for (let i = win.start; i < win.end; i += 1) {
    rowMap.set(lines.length, i);
    lines.push(renderTimerActionRow(actions[i]!, i === state.cursor, safeWidth, theme));
  }
  if (win.end < actions.length) {
    lines.push(truncateAnsiToWidth(`  ${theme.fg("dim", `↓ ${actions.length - win.end} more below`)}`, safeWidth, ""));
  }
}

function renderPresetsTab(
  state: PomoPanelState,
  safeWidth: number,
  bodyRows: number,
  theme: FooterThemeAdapter,
  lines: string[],
  rowMap: Map<number, number>,
  options: PomoPanelRenderOptions,
): void {
  const total = BUILTIN_POMO_PRESETS.length + 1;
  const win = computeBoundedListWindow(total, state.cursor, bodyRows, options.windowStart);
  options.onWindowStart?.(win.start);
  if (win.start > 0) lines.push(truncateAnsiToWidth(`  ${theme.fg("dim", `↑ ${win.start} more above`)}`, safeWidth, ""));
  for (let i = win.start; i < win.end; i += 1) {
    rowMap.set(lines.length, i);
    const preset = BUILTIN_POMO_PRESETS[i] ?? null;
    lines.push(renderPresetRow(preset, i === state.cursor, state.pomo.settings, safeWidth, theme));
  }
  if (win.end < total) {
    lines.push(truncateAnsiToWidth(`  ${theme.fg("dim", `↓ ${total - win.end} more below`)}`, safeWidth, ""));
  }
}

function resolvePanelHints(state: PomoPanelState): readonly ActionHintItem[] {
  if (state.inputMode !== "none") return INPUT_HINTS;
  if (state.tab === "presets") return PRESETS_HINTS;
  if (state.tab === "stats") return STATS_HINTS;
  return TIMER_HINTS;
}

export function renderPomoPanel(
  state: PomoPanelState,
  width: number,
  theme: FooterThemeAdapter,
  options: PomoPanelRenderOptions = {},
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const bodyRows = computePomoBodyRows(options.terminalRows);
  const compactHeight = options.terminalRows !== undefined && options.terminalRows <= 13;
  const lines: string[] = [];
  const rowMap = new Map<number, number>();

  lines.push(renderPanelDivider("Pomodoro", safeWidth, theme));
  if (!compactHeight) lines.push("");
  lines.push(...renderTimerHero(state.pomo, safeWidth, theme));

  if (state.noticeMessage) {
    lines.push(truncateAnsiToWidth(`  ${theme.fg("accent", sanitizeTerminalInlineText(state.noticeMessage))}`, safeWidth, ""));
  }

  const tabRow = renderTabRow(state, lines.length, safeWidth, theme);
  lines.push(tabRow.line);
  if (!compactHeight) lines.push("");

  if (state.inputMode !== "none") {
    lines.push(...renderInputBox(state, safeWidth, theme));
  } else if (state.tab === "timer") {
    renderTimerTab(state, safeWidth, bodyRows, theme, lines, rowMap, options);
  } else if (state.tab === "presets") {
    renderPresetsTab(state, safeWidth, bodyRows, theme, lines, rowMap, options);
  } else {
    renderStatsTab(state, safeWidth, bodyRows, theme, lines, rowMap, options);
  }

  if (!compactHeight) lines.push("");
  lines.push(renderFittedActionHints(resolvePanelHints(state), safeWidth, theme));
  lines.push(renderPanelBottomRule(safeWidth, theme));

  options.onHitMap?.({ rowMap, tabHits: tabRow.hits });
  return lines;
}

/**
 * Renders the compact single-row belowEditor status strip shown while Pomodoro
 * is running, paused, or awaiting the next phase.
 */
export function renderPomoDockWidgetLines(
  snapshot: PomoSnapshot,
  width: number,
  theme: FooterThemeAdapter,
): string[] {
  if (snapshot.status === "idle") return [];
  const safeWidth = Math.max(1, Math.floor(width));
  const meta = statusMeta(snapshot);

  const prefix = ` ${theme.bold(theme.fg("accent", "◔ /pomo"))}`;
  let statusPart: string;
  if (snapshot.status === "awaiting_next") {
    const nextMins = getPhaseDurationMinutes(snapshot.nextPhase, snapshot.settings);
    const nextLabel = formatPomoPhaseLabel(snapshot.nextPhase, safeWidth < 68);
    statusPart = `  ${theme.bold(theme.fg("success", `${meta.glyph} Done`))} ${theme.fg("text", `→ ${nextLabel} ${nextMins}m`)}`;
  } else {
    const phaseLabel = formatPomoPhaseLabel(snapshot.phase, safeWidth < 68);
    const clock = formatPomoClock(snapshot.remainingMs);
    statusPart = `  ${theme.fg(meta.color, meta.glyph)} ${theme.fg("text", phaseLabel)} ${theme.bold(theme.fg("text", clock))}`;
  }

  const barPart = safeWidth >= 82
    ? `  ${renderProgressBar(computeProgressRatio(snapshot), 8, meta.color, theme)}`
    : "";
  const cyclePart = safeWidth >= 68
    ? `  ${theme.fg("dim", `#${snapshot.completedInCycle}/${snapshot.settings.longBreakInterval}`)}`
    : "";
  const labelPart = snapshot.label && safeWidth >= 92
    ? `  ${theme.fg("dim", "—")} ${theme.fg("muted", sanitizeTerminalInlineText(snapshot.label))}`
    : "";

  const rightText = snapshot.status === "awaiting_next"
    ? safeWidth >= 72
      ? "/pomo next · click /pomo "
      : "/pomo next "
    : safeWidth >= 72
      ? `Today ${snapshot.todayCompleted} · click /pomo `
      : "click /pomo ";
  const rightHint = theme.fg("dim", rightText);

  const left = `${prefix}${statusPart}${barPart}${cyclePart}${labelPart}`;
  const row = safeWidth >= 56
    ? alignRow(left, rightHint, safeWidth)
    : alignRowWithDroppableHint(left, rightHint, safeWidth);
  return [row, renderDockHairline(safeWidth, theme)];
}
