import { matchesKey, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { alignRow, formatDurationMs as formatSubagentDuration } from "./row-layout.js";
import {
  type FooterThemeAdapter,
  type FooterThemeColor,
  measureVisibleWidth,
  truncateAnsiToWidth,
} from "./tui-primitives.js";
import {
  type ActionHintItem,
  computeBoundedListWindow,
  renderDockHairline,
  renderFittedActionHints,
  renderPanelBottomRule,
  renderPanelDivider,
  resolveAdaptivePanelViewport,
  resolveListNavigationIndex,
} from "./action-hint.js";
import { type BgTaskRecord, type BgTaskStatus, formatBgTaskLabel, sanitizeBgLogLine } from "./bg-process-manager.js";

const MAX_LIST_ROWS = 8;
const MAX_LOG_VIEWPORT_ROWS = 14;

export interface BgTasksPanelHitMap {
  readonly taskRowMap: ReadonlyMap<number, number>;
}

export interface BgTasksPanelRenderOptions {
  readonly terminalRows?: number;
  readonly windowStart?: number;
  readonly onWindowStart?: (start: number) => void;
  readonly onHitMap?: (map: BgTasksPanelHitMap) => void;
}

export type BgTasksPanelAction =
  | { readonly kind: "close" }
  | { readonly kind: "stop"; readonly taskId: string }
  | { readonly kind: "clear_completed" }
  | { readonly kind: "prefill_run" };

export interface BgTasksPanelSnapshot {
  readonly view: "list" | "logs";
  readonly tasks: readonly BgTaskRecord[];
  readonly selectedIndex: number;
  readonly selectedTask: BgTaskRecord | undefined;
  readonly logScroll: number;
  readonly followTail: boolean;
}

interface BgLogWrapCache {
  readonly taskId: string;
  readonly droppedLines: number;
  readonly isRunning: boolean;
  readonly bodyWidth: number;
  readonly theme: FooterThemeAdapter;
  readonly sourceLines: readonly string[];
  readonly wrapped: string[];
  readonly lineWraps: Map<string, string[]>;
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a === b || (a.length === b.length && a.every((v, i) => v === b[i]));
}

function wrapLogLinesIncremental(
  logLines: readonly string[],
  bodyWidth: number,
  theme: FooterThemeAdapter,
  prevLineWraps: ReadonlyMap<string, string[]> | null,
): { wrapped: string[]; lineWraps: Map<string, string[]> } {
  const lineWraps = new Map<string, string[]>();
  const wrapped: string[] = [];
  for (const line of logLines) {
    if (!line) {
      wrapped.push("");
      continue;
    }
    const rows = prevLineWraps?.get(line) ?? lineWraps.get(line) ?? wrapTextWithAnsi(theme.fg("text", line), bodyWidth);
    lineWraps.set(line, rows);
    wrapped.push(...rows);
  }
  return { wrapped, lineWraps };
}

function isLogWrapCacheHit(
  cached: BgLogWrapCache,
  task: BgTaskRecord,
  isRunning: boolean,
  bodyWidth: number,
  theme: FooterThemeAdapter,
  logLines: readonly string[],
): boolean {
  return (
    cached.taskId === task.id &&
    cached.droppedLines === task.droppedLines &&
    cached.isRunning === isRunning &&
    cached.bodyWidth === bodyWidth &&
    cached.theme === theme &&
    sameStringList(cached.sourceLines, logLines)
  );
}

export class BgTasksPanelState {
  private tasks: readonly BgTaskRecord[];
  private view: "list" | "logs" = "list";
  private selectedIndex = 0;
  private logScroll = 0;
  private maxLogScroll = 0;
  private logViewportRows = MAX_LOG_VIEWPORT_ROWS;
  private listViewportRows = MAX_LIST_ROWS;
  private followTail = true;
  private logWrapCache: BgLogWrapCache | null = null;

  constructor(tasks: readonly BgTaskRecord[], initialLogTaskId?: string) {
    this.tasks = tasks;
    if (initialLogTaskId) {
      const target = initialLogTaskId.trim().replace(/^#/, "");
      const idx = tasks.findIndex((t) => t.id === target);
      if (idx >= 0) this.openLogsFor(idx);
    }
  }

  private openLogsFor(index: number): void {
    this.selectedIndex = index;
    this.view = "logs";
    this.followTail = true;
  }

  private resetToListView(): void {
    this.view = "list";
    this.logScroll = 0;
    this.followTail = true;
    this.logWrapCache = null;
  }

  updateTasks(next: readonly BgTaskRecord[]): void {
    const prevId = this.tasks[this.selectedIndex]?.id;
    this.tasks = next;
    if (next.length === 0) {
      this.selectedIndex = 0;
      this.resetToListView();
      return;
    }
    if (prevId) {
      const found = next.findIndex((t) => t.id === prevId);
      if (found >= 0) {
        this.selectedIndex = found;
        return;
      }
      if (this.view === "logs") this.resetToListView();
    }
    if (this.selectedIndex >= next.length) this.selectedIndex = next.length - 1;
  }

  syncListBounds(viewportRows: number): void {
    if (Number.isFinite(viewportRows) && viewportRows > 0) this.listViewportRows = Math.floor(viewportRows);
  }

  scrollListByDelta(delta: number): void {
    const total = this.tasks.length;
    if (this.view !== "list" || total === 0 || delta === 0) return;
    this.selectedIndex = Math.max(0, Math.min(total - 1, this.selectedIndex + (delta > 0 ? 1 : -1)));
  }

  hoverTaskAt(index: number): boolean {
    if (this.view !== "list" || index < 0 || index >= this.tasks.length || this.selectedIndex === index) return false;
    this.selectedIndex = index;
    return true;
  }

  openTaskLogsAt(index: number): boolean {
    if (this.view !== "list" || index < 0 || index >= this.tasks.length) return false;
    this.openLogsFor(index);
    return true;
  }

  syncLogBounds(maxScroll: number, viewportRows?: number): void {
    this.maxLogScroll = Math.max(0, maxScroll);
    if (viewportRows !== undefined && viewportRows > 0) this.logViewportRows = Math.floor(viewportRows);
    if (this.followTail) this.logScroll = this.maxLogScroll;
    else if (this.logScroll > this.maxLogScroll) this.logScroll = this.maxLogScroll;
  }

  scrollLogsByDelta(delta: number): void {
    if (this.view !== "logs" || delta === 0) return;
    if (delta < 0) this.followTail = false;
    this.logScroll = Math.max(0, Math.min(this.maxLogScroll, this.logScroll + delta));
    if (delta > 0 && this.logScroll >= this.maxLogScroll) this.followTail = true;
  }

  invalidateWrapCache(): void {
    this.logWrapCache = null;
  }

  getWrappedLogLines(
    task: BgTaskRecord,
    logLines: readonly string[],
    bodyWidth: number,
    theme: FooterThemeAdapter,
  ): string[] {
    const isRunning = task.status === "running";
    const cached = this.logWrapCache;
    if (cached && isLogWrapCacheHit(cached, task, isRunning, bodyWidth, theme, logLines)) {
      return cached.wrapped;
    }
    const prevLineWraps =
      cached && cached.taskId === task.id && cached.bodyWidth === bodyWidth && cached.theme === theme
        ? cached.lineWraps
        : null;
    const wrapped: string[] = [];
    if (task.droppedLines > 0) {
      wrapped.push(theme.fg("dim", `… ${task.droppedLines} earlier line(s) trimmed from ring buffer`));
    }
    let lineWraps = new Map<string, string[]>();
    if (logLines.length === 0) {
      wrapped.push(theme.fg("dim", isRunning ? "(waiting for output…)" : "(no output captured)"));
    } else {
      const inc = wrapLogLinesIncremental(logLines, bodyWidth, theme, prevLineWraps);
      wrapped.push(...inc.wrapped);
      lineWraps = inc.lineWraps;
    }
    this.logWrapCache = {
      taskId: task.id,
      droppedLines: task.droppedLines,
      isRunning,
      bodyWidth,
      theme,
      sourceLines: [...logLines],
      wrapped,
      lineWraps,
    };
    return wrapped;
  }

  get snapshot(): BgTasksPanelSnapshot {
    return {
      view: this.view,
      tasks: this.tasks,
      selectedIndex: this.selectedIndex,
      selectedTask: this.tasks[this.selectedIndex],
      logScroll: this.logScroll,
      followTail: this.followTail,
    };
  }

  handleInput(data: string): BgTasksPanelAction | null {
    if (matchesKey(data, "ctrl+c")) return { kind: "close" };
    return this.view === "logs" ? this.handleLogsInput(data) : this.handleListInput(data);
  }

  private handleListSelectionKey(data: string, total: number): boolean {
    const nextIdx = resolveListNavigationIndex(data, this.selectedIndex, total, this.listViewportRows - 1);
    if (nextIdx !== undefined) {
      this.selectedIndex = nextIdx;
      return true;
    }
    if (/^[1-9]$/.test(data)) {
      const idx = Number(data) - 1;
      if (idx < total) this.openLogsFor(idx);
      return true;
    }
    if (matchesKey(data, "enter") || matchesKey(data, "right")) {
      this.openLogsFor(this.selectedIndex);
      return true;
    }
    return false;
  }

  private handleListInput(data: string): BgTasksPanelAction | null {
    if (matchesKey(data, "escape") || data === "q") return { kind: "close" };
    if (data === "r") return { kind: "prefill_run" };
    if (data === "c" && this.tasks.some((t) => t.status !== "running")) return { kind: "clear_completed" };
    const total = this.tasks.length;
    if (total === 0 || this.handleListSelectionKey(data, total)) return null;
    const current = this.tasks[this.selectedIndex];
    return data === "x" && current?.status === "running" ? { kind: "stop", taskId: current.id } : null;
  }

  private applyLogScrollKey(data: string): boolean {
    const pageStep = Math.max(1, this.logViewportRows - 1);
    if (matchesKey(data, "up") || data === "k") { this.scrollLogsByDelta(-1); return true; }
    if (matchesKey(data, "down") || data === "j") { this.scrollLogsByDelta(1); return true; }
    if (matchesKey(data, "pageUp")) { this.scrollLogsByDelta(-pageStep); return true; }
    if (matchesKey(data, "pageDown")) { this.scrollLogsByDelta(pageStep); return true; }
    if (matchesKey(data, "home") || data === "g") { this.followTail = false; this.logScroll = 0; return true; }
    if (matchesKey(data, "end") || data === "G") { this.followTail = true; this.logScroll = this.maxLogScroll; return true; }
    return false;
  }

  private handleLogsInput(data: string): BgTasksPanelAction | null {
    if (matchesKey(data, "escape") || matchesKey(data, "left") || data === "b") {
      this.view = "list";
      return null;
    }
    if (data === "q") return { kind: "close" };
    if (this.applyLogScrollKey(data)) return null;
    const current = this.tasks[this.selectedIndex];
    if (data === "x" && current?.status === "running") {
      return { kind: "stop", taskId: current.id };
    }
    return null;
  }
}

function clamp(line: string, width: number): string {
  return measureVisibleWidth(line) <= width ? line : truncateAnsiToWidth(line, width, "");
}

const BG_STATUS_BADGE_WIDTH = 7;

const STATUS_STYLES: Record<BgTaskStatus, { glyph: string; color: FooterThemeColor; label: string }> = {
  running: { glyph: "●", color: "warning", label: "running" },
  exited: { glyph: "✓", color: "success", label: "done" },
  stopped: { glyph: "○", color: "dim", label: "stopped" },
  failed: { glyph: "✗", color: "error", label: "failed" },
};

function formatTaskMeta(task: BgTaskRecord, nowMs: number, includePid = true): string {
  const elapsed = formatSubagentDuration(Math.max(0, (task.endedAt ?? nowMs) - task.startedAt));
  if (task.status === "running") {
    return [includePid && task.pid ? `pid ${task.pid}` : undefined, elapsed, `${task.lineCount} lines`].filter(Boolean).join(" · ");
  }
  const cleanSignal = task.signal ? sanitizeBgLogLine(task.signal) : "";
  const exitTag = task.exitCode !== null ? `exit ${task.exitCode}` : cleanSignal || task.status;
  return [exitTag, elapsed].filter(Boolean).join(" · ");
}

function renderListView(
  state: BgTasksPanelState,
  width: number,
  theme: FooterThemeAdapter,
  nowMs: number,
  options?: BgTasksPanelRenderOptions,
): string[] {
  const snap = state.snapshot;
  const runningCount = snap.tasks.filter((t) => t.status === "running").length;
  const title = runningCount > 0 ? `Background Tasks · ${runningCount} running` : "Background Tasks";
  const lines: string[] = [renderPanelDivider(title, width, theme), ""];
  const taskRowMap = new Map<number, number>();

  if (snap.tasks.length === 0) {
    options?.onHitMap?.({ taskRowMap });
    lines.push(
      clamp(`  ${theme.fg("muted", "No managed background processes yet.")}`, width),
      clamp(`  ${theme.fg("dim", "Start one with /tasks run <command>.")}`, width),
      "",
      renderFittedActionHints(
        [
          { key: "r", label: "new", priority: "primary" },
          { key: "Esc", label: "close", priority: "primary" },
        ],
        width,
        theme,
      ),
      renderPanelBottomRule(width, theme),
    );
    return lines;
  }

  const maxListRows = resolveAdaptivePanelViewport({
    terminalRows: options?.terminalRows,
    chromeRows: 5,
    ratio: 0.5,
    minRows: 4,
    maxRows: 18,
    defaultRows: MAX_LIST_ROWS,
  });
  state.syncListBounds(maxListRows);
  const { start, end } = computeBoundedListWindow(snap.tasks.length, snap.selectedIndex, maxListRows, options?.windowStart);
  options?.onWindowStart?.(start);
  if (start > 0) lines.push(clamp(`  ${theme.fg("dim", `… ${start} above`)}`, width));

  for (let i = start; i < end; i += 1) {
    const task = snap.tasks[i]!;
    const focused = i === snap.selectedIndex;
    const st = STATUS_STYLES[task.status];
    const cursor = focused ? theme.bold(theme.fg("accent", "›")) : " ";
    const num = i < 9 ? String(i + 1) : "·";
    const idStyled = theme.bold(theme.fg(focused ? "accent" : "text", sanitizeBgLogLine(task.id)));
    const right = theme.fg("dim", formatTaskMeta(task, nowMs, false));
    const statusBadge = `${theme.fg(st.color, st.glyph)} ${theme.fg(st.color, st.label.padEnd(BG_STATUS_BADGE_WIDTH))}`;
    const leftPrefix = ` ${cursor} ${theme.fg(focused ? "accent" : "dim", num)} ${statusBadge} ${idStyled}  `;
    const prefixW = measureVisibleWidth(leftPrefix);
    const rightW = measureVisibleWidth(right);
    const showRight = width - prefixW - rightW - 2 >= 10;
    const labelBudget = Math.max(4, showRight ? width - prefixW - rightW - 2 : width - prefixW - 1);
    const label = truncateAnsiToWidth(sanitizeBgLogLine(task.label), labelBudget, "…");
    const leftText = `${leftPrefix}${theme.fg(focused ? "text" : "muted", label)}`;
    taskRowMap.set(lines.length, i);
    lines.push(clamp(showRight ? alignRow(leftText, right, width) : leftText, width));
  }
  if (end < snap.tasks.length) lines.push(clamp(`  ${theme.fg("dim", `… ${snap.tasks.length - end} below`)}`, width));
  options?.onHitMap?.({ taskRowMap });

  const selected = snap.selectedTask;
  const finished = snap.tasks.length - runningCount;
  const hints: ActionHintItem[] = [
    { key: "↑↓", label: "move", priority: "optional" },
    { key: "Enter", label: "logs", priority: "primary" },
    ...(selected?.status === "running" ? [{ key: "x", label: "stop", priority: "primary" as const }] : []),
    ...(finished ? [{ key: "c", label: `clear finished (${finished})`, priority: "secondary" as const }] : []),
    { key: "r", label: "new", priority: "secondary" },
    { key: "Esc", label: "close", priority: "primary" },
  ];
  lines.push("", renderFittedActionHints(hints, width, theme), renderPanelBottomRule(width, theme));
  return lines;
}

function renderLogHeader(
  task: BgTaskRecord,
  followTail: boolean,
  rangeTag: string,
  nowMs: number,
  width: number,
  theme: FooterThemeAdapter,
): string {
  const running = task.status === "running";
  const status = running ? (followTail ? "● LIVE" : "◐ PAUSED") : formatTaskMeta(task, nowMs);
  const label = task.label === formatBgTaskLabel(task.command) ? "" : ` · ${sanitizeBgLogLine(task.label)}`;
  const title = `${sanitizeBgLogLine(task.id)}   ${status}${rangeTag}${label}`;
  const meta = running ? ` · ${formatTaskMeta(task, nowMs)}` : "";
  const budget = Math.max(0, width - 4);
  const fitted = measureVisibleWidth(title + meta) <= budget ? title + meta : truncateAnsiToWidth(title, budget);
  return renderPanelDivider(fitted, width, theme, running && !followTail ? "warning" : "accent");
}

function renderLogsView(
  state: BgTasksPanelState,
  logLines: readonly string[],
  width: number,
  theme: FooterThemeAdapter,
  nowMs: number,
  options?: BgTasksPanelRenderOptions,
): string[] {
  const task = state.snapshot.selectedTask;
  if (!task) return renderListView(state, width, theme, nowMs, options);
  options?.onHitMap?.({ taskRowMap: new Map() });

  const bodyWidth = Math.max(12, width - 4);
  const wrapped = state.getWrappedLogLines(task, logLines, bodyWidth, theme);
  const viewportRows = resolveAdaptivePanelViewport({
    terminalRows: options?.terminalRows,
    chromeRows: 6,
    ratio: 0.72,
    minRows: 4,
    maxRows: 48,
    defaultRows: MAX_LOG_VIEWPORT_ROWS,
  });

  state.syncLogBounds(Math.max(0, wrapped.length - viewportRows), viewportRows);
  const snap = state.snapshot;
  const visible = wrapped.slice(snap.logScroll, snap.logScroll + viewportRows);
  const rangeTag =
    wrapped.length > viewportRows
      ? ` · ${snap.logScroll + 1}-${Math.min(wrapped.length, snap.logScroll + viewportRows)}/${wrapped.length}`
      : "";
  const paused = task.status === "running" && !snap.followTail;
  const lines: string[] = [
    renderLogHeader(task, snap.followTail, rangeTag, nowMs, width, theme),
    truncateAnsiToWidth(`  ${theme.fg("dim", `$ ${sanitizeBgLogLine(task.command)}`)}`, width),
    "",
    ...visible.map((l) => clamp(`  ${l}`, width)),
  ];
  const hints: ActionHintItem[] = [
    { key: "↑↓/PgUp/PgDn", compactKey: "↑↓", label: "scroll", priority: "optional" },
    paused ? { key: "End", label: "resume", priority: "primary" } : { key: "g/End", label: "top/tail", priority: "optional" },
    ...(task.status === "running" ? [{ key: "x", label: "stop", priority: "primary" as const }] : []),
    { key: "Esc", label: "back", priority: "primary" },
  ];
  lines.push("", renderFittedActionHints(hints, width, theme), renderPanelBottomRule(width, theme));
  return lines;
}

export function formatBgTaskSummaryLine(task: BgTaskRecord, nowMs = Date.now()): string {
  const detail = formatTaskMeta(task, nowMs);
  return `${sanitizeBgLogLine(task.id)} [${task.status}] ${sanitizeBgLogLine(task.label)} (${detail})`;
}

export function renderBgCallLines(args: unknown, width: number, theme: FooterThemeAdapter, padX: number): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const pad = " ".repeat(Math.max(0, padX));
  const rec = (args ?? {}) as { action?: unknown; label?: unknown; command?: unknown; id?: unknown };
  const rawAction = typeof rec.action === "string" ? sanitizeBgLogLine(rec.action).trim() : "";
  const action = rawAction || "task";
  const target =
    typeof rec.label === "string" && rec.label.trim()
      ? sanitizeBgLogLine(rec.label)
      : typeof rec.command === "string" && rec.command.trim()
        ? sanitizeBgLogLine(rec.command)
        : typeof rec.id === "string" && rec.id.trim()
          ? sanitizeBgLogLine(rec.id)
          : "";
  const suffix = target ? ` ${theme.fg("muted", target)}` : "";
  return [
    truncateAnsiToWidth(`${pad}${theme.fg("accent", "●")} ${theme.bold(theme.fg("text", `bg ${action}`))}${suffix}`, safeWidth),
  ];
}

export function renderBgResultLines(
  resultText: string,
  width: number,
  theme: FooterThemeAdapter,
  options: { expanded: boolean; isError: boolean; padX: number },
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const pad = " ".repeat(Math.max(0, options.padX));
  const allLines = resultText
    .split(/\r?\n/)
    .map((line) => sanitizeBgLogLine(line))
    .filter((line) => line.length > 0);
  if (allLines.length === 0) return [];
  const limit = options.expanded ? 24 : 3;
  const shown = allLines.slice(0, limit);
  const color = options.isError ? "error" : "dim";
  const rendered = shown.map((line) => truncateAnsiToWidth(`${pad}  ${theme.fg(color, line)}`, safeWidth));
  if (allLines.length > limit) {
    rendered.push(truncateAnsiToWidth(`${pad}  ${theme.fg("dim", `… +${allLines.length - limit} more line(s)`)}`, safeWidth));
  }
  return rendered;
}

const MAX_ACTIVE_BG_WIDGET_ROWS = 3;

export function renderActiveBgTasksWidgetLines(
  runningTasks: readonly BgTaskRecord[],
  width: number,
  theme: FooterThemeAdapter,
  now: () => number = () => Date.now(),
): string[] {
  if (runningTasks.length === 0) return [];
  const safeWidth = Math.max(1, Math.floor(width));
  const nowMs = now();
  const visible = runningTasks.slice(0, MAX_ACTIVE_BG_WIDGET_ROWS);
  const overflow = runningTasks.length - visible.length;
  const prefix = ` ${theme.bold(theme.fg("accent", "▸ /tasks"))}  ${theme.fg("muted", `${runningTasks.length} running`)}   `;
  const indent = " ".repeat(measureVisibleWidth(prefix));
  const lines = visible.map((task, idx) => {
    const id = theme.fg("dim", sanitizeBgLogLine(task.id));
    const label = theme.fg("text", sanitizeBgLogLine(task.label));
    const elapsed = formatSubagentDuration(Math.max(0, nowMs - task.startedAt));
    const left = `${idx === 0 ? prefix : indent}${theme.fg("accent", "●")}  ${id}  ${label}`;
    return alignRow(left, theme.fg("dim", `${elapsed} `), safeWidth);
  });
  if (overflow > 0) {
    lines.push(truncateAnsiToWidth(` ${theme.fg("dim", `… +${overflow} more background tasks`)}`, safeWidth));
  }
  lines.push(renderDockHairline(safeWidth, theme));
  return lines;
}

export function renderBgTasksPanel(
  state: BgTasksPanelState,
  getTaskLogs: (taskId: string) => readonly string[],
  width: number,
  theme: FooterThemeAdapter,
  now: () => number = () => Date.now(),
  options?: BgTasksPanelRenderOptions,
): string[] {
  const safeWidth = Math.max(0, Math.floor(width));
  if (safeWidth === 0) return [];
  const nowMs = now();
  if (state.snapshot.view === "logs") {
    const task = state.snapshot.selectedTask;
    return renderLogsView(state, task ? getTaskLogs(task.id) : [], safeWidth, theme, nowMs, options);
  }
  return renderListView(state, safeWidth, theme, nowMs, options);
}
