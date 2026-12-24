import { basename } from "node:path";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import {
  type MouseHitBox,
  computeBoundedListWindow,
  renderFittedActionHints,
  renderPanelBottomRule,
  renderPanelDivider,
  resolveAdaptivePanelViewport,
} from "../action-hint.js";
import { type FooterThemeAdapter, measureVisibleWidth, truncateAnsiToWidth } from "../../tui-footer.js";
import type { SessionRefPanelSnapshot, SessionRefPanelState } from "./panel-state.js";
import type { SessionListItem } from "./service.js";
import type { SessionDiscoverScope } from "./types.js";

const DEFAULT_VISIBLE_ROWS = 8;

export interface SessionRefPanelHitMap {
  readonly tabHits: readonly MouseHitBox<SessionDiscoverScope>[];
  readonly rowMap: ReadonlyMap<number, number>;
}

export interface SessionRefPanelRenderOptions {
  readonly terminalRows?: number;
  readonly windowStart?: number;
  readonly hoveredTab?: SessionDiscoverScope;
  readonly nowMs?: number;
  readonly onWindowStart?: (start: number) => void;
  readonly onHitMap?: (map: SessionRefPanelHitMap) => void;
}

function clamp(line: string, width: number): string {
  return measureVisibleWidth(line) <= width ? line : truncateAnsiToWidth(line, width, "");
}

function formatRelativeAge(updatedAtMs: number, nowMs: number): string {
  const diffSec = Math.max(0, Math.floor((nowMs - updatedAtMs) / 1000));
  if (diffSec < 60) return "now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d`;
  return `${Math.floor(diffDay / 30)}mo`;
}

function shortProjectLabel(cwd: string): string {
  const safe = sanitizeTerminalInlineText(cwd).replace(/[/\\]+$/, "");
  return safe ? basename(safe) || safe : "";
}

function renderScopeTabsLine(
  snap: SessionRefPanelSnapshot,
  hoveredTab: SessionDiscoverScope | undefined,
  rowIndex: number,
  width: number,
  theme: FooterThemeAdapter,
): { line: string; hits: MouseHitBox<SessionDiscoverScope>[] } {
  const currentLabel = `Current Project (${snap.currentCount})`;
  const allSuffix = snap.loadingAll ? "…" : snap.allCount !== null ? `${snap.allCount}` : "+";
  const allLabel = `All Projects (${allSuffix})`;

  const styleTab = (tab: SessionDiscoverScope, label: string): string => {
    if (snap.scope === tab) return theme.bold(theme.fg("accent", `[${label}]`));
    if (hoveredTab === tab) return theme.fg("text", ` ${label} `);
    return theme.fg("muted", ` ${label} `);
  };

  const prefix = "  ";
  const curStyled = styleTab("current", currentLabel);
  const sep = theme.fg("dim", "  ");
  const allStyled = styleTab("all", allLabel);

  const curStart = measureVisibleWidth(prefix);
  const curWidth = measureVisibleWidth(curStyled);
  const allStart = curStart + curWidth + measureVisibleWidth(sep);
  const allWidth = measureVisibleWidth(allStyled);

  const hits: MouseHitBox<SessionDiscoverScope>[] = [
    { row: rowIndex, startX: curStart, endX: curStart + curWidth, value: "current" },
    { row: rowIndex, startX: allStart, endX: allStart + allWidth, value: "all" },
  ];

  const left = `${prefix}${curStyled}${sep}${allStyled}`;
  const attachedCount = snap.attachedKeys.size;
  const right = attachedCount > 0 ? theme.fg("accent", `Attached: ${attachedCount}`) : theme.fg("dim", "Attached: 0");
  const gap = width - measureVisibleWidth(left) - measureVisibleWidth(right);
  const line = gap >= 2 ? `${left}${" ".repeat(gap)}${right}` : left;
  return { line: clamp(line, width), hits };
}

function renderSessionRow(
  item: SessionListItem,
  focused: boolean,
  attached: boolean,
  showProject: boolean,
  nowMs: number,
  width: number,
  theme: FooterThemeAdapter,
): string {
  const cursor = focused ? theme.bold(theme.fg("accent", "›")) : " ";
  const mark = attached ? theme.bold(theme.fg("accent", "●")) : theme.fg("dim", "○");
  const age = formatRelativeAge(item.updatedAtMs, nowMs).padStart(3, " ");
  const shortId = sanitizeTerminalInlineText(item.id).slice(0, 8);
  const proj = showProject ? shortProjectLabel(item.cwd) : "";
  const meta = theme.fg("dim", proj ? `${proj} · ${shortId} · ${age}` : `${shortId} · ${age}`);

  const prefix = ` ${cursor} ${mark}  `;
  const prefixW = measureVisibleWidth(prefix);
  const metaW = measureVisibleWidth(meta);
  const safeTitle = sanitizeTerminalInlineText(item.title) || shortId;

  const availForTitle = width - prefixW - metaW - 2;
  if (availForTitle < 12) {
    const clipped = truncateAnsiToWidth(safeTitle, Math.max(8, width - prefixW), "…");
    const styled = focused ? theme.bold(theme.fg("accent", clipped)) : theme.fg("text", clipped);
    return clamp(`${prefix}${styled}`, width);
  }

  const clipped = truncateAnsiToWidth(safeTitle, availForTitle, "…");
  const styled = focused ? theme.bold(theme.fg("accent", clipped)) : theme.fg("text", clipped);
  const pad = " ".repeat(Math.max(2, width - prefixW - measureVisibleWidth(clipped) - metaW));
  return clamp(`${prefix}${styled}${pad}${meta}`, width);
}

function renderHighlightedPreview(item: SessionListItem | undefined, width: number, theme: FooterThemeAdapter): string[] {
  if (!item) return [];
  const cwdText = sanitizeTerminalInlineText(item.cwd || "(unknown)");
  const files = item.filesTouched.slice(0, 3).map((f) => sanitizeTerminalInlineText(basename(f) || f));
  const filesPart = files.length > 0 ? ` · files: ${files.join(", ")}` : "";
  const out = [clamp(`  ${theme.fg("dim", `${item.turnCount} turns · ${cwdText}${filesPart}`)}`, width)];
  const topic = item.recentTopics[item.recentTopics.length - 1];
  out.push(topic ? clamp(`  ${theme.fg("muted", `↳ ${sanitizeTerminalInlineText(topic)}`)}`, width) : "");
  return out;
}

function formatEmptyStateMessage(snap: SessionRefPanelSnapshot): string {
  if (snap.loadingAll) return "Loading sessions across all projects…";
  if (snap.query) return "No sessions match the current filter.";
  if (snap.scope === "current") return "No other sessions in this project yet. Press Tab for All Projects.";
  return "No historical sessions found.";
}

function appendSessionListBody(
  state: SessionRefPanelState,
  snap: SessionRefPanelSnapshot,
  lines: string[],
  width: number,
  theme: FooterThemeAdapter,
  nowMs: number,
  options?: SessionRefPanelRenderOptions,
): Map<number, number> {
  const rowMap = new Map<number, number>();
  if (snap.filtered.length === 0) {
    lines.push(clamp(`  ${theme.fg("muted", formatEmptyStateMessage(snap))}`, width));
    return rowMap;
  }

  const maxVisible = resolveAdaptivePanelViewport({
    terminalRows: options?.terminalRows,
    chromeRows: lines.length + 6,
    ratio: 0.52,
    minRows: 4,
    maxRows: 16,
    defaultRows: DEFAULT_VISIBLE_ROWS,
  });
  state.setListViewportRows(maxVisible);
  const win = computeBoundedListWindow(snap.filtered.length, snap.selectedIndex, maxVisible, options?.windowStart);
  options?.onWindowStart?.(win.start);

  if (win.start > 0) lines.push(clamp(`  ${theme.fg("dim", `… ${win.start} above`)}`, width));
  const showProject = snap.scope === "all";
  for (let i = win.start; i < win.end; i += 1) {
    const item = snap.filtered[i]!;
    rowMap.set(lines.length, i);
    lines.push(renderSessionRow(item, i === snap.selectedIndex, snap.attachedKeys.has(item.refKey), showProject, nowMs, width, theme));
  }
  if (win.end < snap.filtered.length) lines.push(clamp(`  ${theme.fg("dim", `… ${snap.filtered.length - win.end} below`)}`, width));

  const preview = renderHighlightedPreview(snap.filtered[snap.selectedIndex], width, theme);
  if (preview.length > 0) lines.push("", ...preview);
  return rowMap;
}

export function renderSessionRefPanel(
  state: SessionRefPanelState,
  width: number,
  theme: FooterThemeAdapter,
  options?: SessionRefPanelRenderOptions,
): string[] {
  const snap = state.snapshot;
  const nowMs = options?.nowMs ?? Date.now();
  const lines: string[] = [renderPanelDivider("Session References", width, theme, "accent")];

  const tabs = renderScopeTabsLine(snap, options?.hoveredTab, lines.length, width, theme);
  lines.push(tabs.line);

  const filterDisplay = snap.query
    ? `${theme.fg("muted", "Filter: ")}${theme.fg("text", sanitizeTerminalInlineText(snap.query))}${theme.fg("accent", "▏")}`
    : theme.fg("dim", "Filter: type to search title, id, project, or file…");
  lines.push(clamp(`  ${filterDisplay}`, width));

  if (snap.loadError) lines.push(clamp(`  ${theme.fg("warning", sanitizeTerminalInlineText(snap.loadError))}`, width));
  lines.push("");

  const rowMap = appendSessionListBody(state, snap, lines, width, theme, nowMs, options);
  options?.onHitMap?.({ tabHits: tabs.hits, rowMap });

  lines.push("");
  lines.push(
    renderFittedActionHints(
      [
        { key: "↑↓", label: "move", priority: "optional" },
        { key: "Tab", label: "scope", priority: "secondary" },
        ...(snap.query.length === 0 ? [{ key: "Space", label: "toggle", priority: "secondary" as const }] : []),
        { key: "Enter", label: snap.dirty ? "apply" : "toggle & apply", priority: "primary" },
        { key: "Esc", label: "cancel", priority: "primary" },
      ],
      width,
      theme,
    ),
  );
  lines.push(renderPanelBottomRule(width, theme));
  return lines;
}
