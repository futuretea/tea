import { basename } from "node:path";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import {
  type ActionHintItem,
  type MouseHitBox,
  computeBoundedListWindow,
  renderFittedActionHints,
  renderPanelBottomRule,
  renderPanelDivider,
  resolveAdaptivePanelViewport,
} from "../action-hint.js";
import { type FooterThemeAdapter, measureVisibleWidth, truncateAnsiToWidth } from "../tui-primitives.js";
import type { SessionRefPanelSnapshot, SessionRefPanelState, SessionRefPanelTab } from "./panel-state.js";
import type { SessionListItem } from "./service.js";

const DEFAULT_VISIBLE_ROWS = 8;

export interface SessionRefPanelHitMap {
  readonly tabHits: readonly MouseHitBox<SessionRefPanelTab>[];
  readonly rowMap: ReadonlyMap<number, number>;
}

export interface SessionRefPanelRenderOptions {
  readonly terminalRows?: number;
  readonly windowStart?: number;
  readonly hoveredTab?: SessionRefPanelTab;
  readonly nowMs?: number;
  readonly onWindowStart?: (start: number) => void;
  readonly onHitMap?: (map: SessionRefPanelHitMap) => void;
}

function clamp(line: string, width: number): string {
  return measureVisibleWidth(line) <= width ? line : truncateAnsiToWidth(line, width, "");
}

export function formatRelativeAge(updatedAtMs: number, nowMs: number): string {
  if (!Number.isFinite(updatedAtMs) || updatedAtMs <= 0) return "-";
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
  hoveredTab: SessionRefPanelTab | undefined,
  rowIndex: number,
  width: number,
  theme: FooterThemeAdapter,
): { line: string; hits: MouseHitBox<SessionRefPanelTab>[] } {
  const curSuffix = snap.loadingCurrent && snap.currentCount === 0 ? "…" : `${snap.currentCount}`;
  const allSuffix = snap.loadingAll ? "…" : snap.allCount !== null ? `${snap.allCount}` : "all";
  const tabs: ReadonlyArray<{ readonly id: SessionRefPanelTab; readonly label: string }> = [
    { id: "current", label: `Current (${curSuffix})` },
    { id: "all", label: `All Projects (${allSuffix})` },
    { id: "attached", label: `Attached (${snap.attachedCount})` },
  ];

  const styleTab = (tab: SessionRefPanelTab, label: string): string => {
    if (snap.tab === tab) return theme.bold(theme.fg("accent", `[${label}]`));
    if (hoveredTab === tab) return theme.fg("text", ` ${label} `);
    if (tab === "attached" && snap.attachedCount > 0) return theme.fg("accent", ` ${label} `);
    return theme.fg("muted", ` ${label} `);
  };

  const sep = theme.fg("dim", " ");
  const sepW = measureVisibleWidth(sep);
  let cursorX = 2;
  const parts: string[] = ["  "];
  const hits: MouseHitBox<SessionRefPanelTab>[] = [];

  for (let i = 0; i < tabs.length; i += 1) {
    if (i > 0) {
      parts.push(sep);
      cursorX += sepW;
    }
    const t = tabs[i]!;
    const styled = styleTab(t.id, t.label);
    const w = measureVisibleWidth(styled);
    parts.push(styled);
    if (cursorX < width) {
      hits.push({ row: rowIndex, startX: cursorX, endX: Math.min(width, cursorX + w), value: t.id });
    }
    cursorX += w;
  }

  return { line: clamp(parts.join(""), width), hits };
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
  const turns = item.turnCount > 0 ? `${item.turnCount}t` : "-";
  const proj = showProject || !item.isCurrentProject ? shortProjectLabel(item.cwd) : "";
  const metaParts = [proj, turns, age].filter(Boolean);
  const meta = theme.fg("dim", metaParts.join(" · "));

  const prefix = ` ${cursor} ${mark}  `;
  const prefixW = measureVisibleWidth(prefix);
  const metaW = measureVisibleWidth(meta);
  const shortId = sanitizeTerminalInlineText(item.id).slice(0, 8);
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

function renderHighlightedPreview(
  snap: SessionRefPanelSnapshot,
  item: SessionListItem | undefined,
  width: number,
  theme: FooterThemeAdapter,
): string[] {
  if (!item) return [];
  const shortId = sanitizeTerminalInlineText(item.id).slice(0, 8);
  const cwdText = sanitizeTerminalInlineText(item.cwd || "(unknown)");
  const files = item.filesTouched.slice(0, 3).map((f) => sanitizeTerminalInlineText(basename(f) || f));
  const filesPart = files.length > 0 ? ` · files: ${files.join(", ")}` : "";
  const metaLine = clamp(`  ${theme.fg("dim", `${shortId} · ${item.turnCount} turns · ${cwdText}${filesPart}`)}`, width);

  if (snap.previewOpen) {
    const out = [metaLine];
    if (snap.previewError) {
      out.push(clamp(`  ${theme.fg("warning", snap.previewError)}`, width));
      return out;
    }
    const previewLines = snap.previewLines;
    if (!previewLines) {
      out.push(clamp(`  ${theme.fg("dim", "Loading turn outline…")}`, width));
      return out;
    }
    for (const line of previewLines.slice(0, 7)) {
      out.push(clamp(`  ${theme.fg("muted", sanitizeTerminalInlineText(line))}`, width));
    }
    return out;
  }

  const rawTopic = item.recentTopics[item.recentTopics.length - 1];
  const safeTopic = rawTopic ? sanitizeTerminalInlineText(rawTopic) : "";
  const safeTitle = sanitizeTerminalInlineText(item.title);
  const distinctTopic = safeTopic && safeTopic !== safeTitle ? safeTopic : "";
  const second = distinctTopic
    ? clamp(`  ${theme.fg("muted", `↳ ${distinctTopic}`)}`, width)
    : clamp(`  ${theme.fg("dim", "Tip: Ctrl+P to preview turns · type # in prompt for inline ref")}`, width);
  return [metaLine, second];
}

function formatEmptyStateMessage(snap: SessionRefPanelSnapshot): string {
  if (snap.tab === "current" && snap.loadingCurrent) return "Loading sessions in this project…";
  if (snap.tab === "all" && snap.loadingAll) return "Loading sessions across all projects…";
  if (snap.query) return "No sessions match the current filter.";
  if (snap.tab === "attached") return "No sessions are currently attached. Switch tabs or type # in prompt.";
  if (snap.tab === "current") return "No other sessions in this project yet. Press Tab for All Projects.";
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

  const previewReserve = snap.previewOpen ? 10 : 6;
  const maxVisible = resolveAdaptivePanelViewport({
    terminalRows: options?.terminalRows,
    chromeRows: lines.length + previewReserve,
    ratio: 0.52,
    minRows: 4,
    maxRows: 16,
    defaultRows: DEFAULT_VISIBLE_ROWS,
  });
  state.setListViewportRows(maxVisible);
  const win = computeBoundedListWindow(snap.filtered.length, snap.selectedIndex, maxVisible, options?.windowStart);
  options?.onWindowStart?.(win.start);

  if (win.start > 0) lines.push(clamp(`  ${theme.fg("dim", `… ${win.start} above`)}`, width));
  const showProject = snap.tab !== "current";
  for (let i = win.start; i < win.end; i += 1) {
    const item = snap.filtered[i]!;
    rowMap.set(lines.length, i);
    lines.push(renderSessionRow(item, i === snap.selectedIndex, snap.attachedKeys.has(item.refKey), showProject, nowMs, width, theme));
  }
  if (win.end < snap.filtered.length) lines.push(clamp(`  ${theme.fg("dim", `… ${snap.filtered.length - win.end} below`)}`, width));

  const preview = renderHighlightedPreview(snap, snap.filtered[snap.selectedIndex], width, theme);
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
    : theme.fg("dim", "Filter: type words to search title, project, file, or id…");
  lines.push(clamp(`  ${filterDisplay}`, width));

  if (snap.loadError) lines.push(clamp(`  ${theme.fg("warning", sanitizeTerminalInlineText(snap.loadError))}`, width));
  else if (snap.statusMessage) lines.push(clamp(`  ${theme.fg("accent", sanitizeTerminalInlineText(snap.statusMessage))}`, width));
  lines.push("");

  const rowMap = appendSessionListBody(state, snap, lines, width, theme, nowMs, options);
  options?.onHitMap?.({ tabHits: tabs.hits, rowMap });

  lines.push("");
  const escLabel = snap.previewOpen ? "close preview" : snap.query.length > 0 ? "clear filter" : "done";
  const hints: ActionHintItem[] = [
    { key: "↑↓", label: "move", priority: "optional" },
    { key: "Tab", label: "tabs", priority: "secondary" },
    { key: "Enter", label: "toggle", priority: "primary" },
    { key: "Ctrl+P", label: snap.previewOpen ? "hide" : "preview", priority: "secondary" },
    ...(snap.attachedCount > 0 ? [{ key: "Ctrl+X", label: "clear all", priority: "secondary" as const }] : []),
    { key: "Esc", label: escLabel, priority: "primary" },
  ];
  lines.push(renderFittedActionHints(hints, width, theme));
  lines.push(renderPanelBottomRule(width, theme));
  return lines;
}
