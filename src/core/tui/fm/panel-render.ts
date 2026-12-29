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
import { type FooterThemeAdapter, measureVisibleWidth, truncateAnsiToWidth } from "../tui-primitives.js";
import { BUILTIN_FM_STATIONS } from "./catalog.js";
import type { FmPanelState } from "./panel-state.js";
import type { FmPanelTab, FmPlaybackSnapshot, FmPlaybackStatus, FmStation } from "./types.js";

export interface FmPanelHitMap {
  readonly rowMap: ReadonlyMap<number, number>;
  readonly tabHits: readonly MouseHitBox<FmPanelTab>[];
}

export interface FmPanelRenderOptions {
  readonly terminalRows?: number;
  readonly windowStart?: number;
  readonly onWindowStart?: (start: number) => void;
  readonly onHitMap?: (map: FmPanelHitMap) => void;
}

const BROWSE_HINTS: readonly ActionHintItem[] = [
  { key: "Enter", label: "play", priority: "primary" },
  { key: "Space", label: "pause", priority: "primary" },
  { key: "/", label: "search", priority: "primary" },
  { key: "+/-", label: "vol", priority: "secondary" },
  { key: "f", label: "fav", priority: "secondary" },
  { key: "s", label: "stop", priority: "secondary" },
  { key: "Tab", label: "views", priority: "secondary" },
  { key: "a", label: "add URL", priority: "optional" },
  { key: "m", label: "mute", priority: "optional" },
  { key: "Esc", label: "close", priority: "primary" },
];

const SAVED_HINTS: readonly ActionHintItem[] = [
  { key: "Enter", label: "play", priority: "primary" },
  { key: "Space", label: "pause", priority: "primary" },
  { key: "a", label: "add URL", priority: "primary" },
  { key: "d", label: "remove", priority: "secondary" },
  { key: "+/-", label: "vol", priority: "secondary" },
  { key: "s", label: "stop", priority: "secondary" },
  { key: "Tab", label: "views", priority: "secondary" },
  { key: "Esc", label: "close", priority: "primary" },
];

const INPUT_HINTS: readonly ActionHintItem[] = [
  { key: "Enter", label: "confirm", priority: "primary" },
  { key: "Ctrl+U", compactKey: "^U", label: "clear", priority: "secondary" },
  { key: "Esc", label: "cancel", priority: "primary" },
];

export function computeFmBodyRows(terminalRows?: number): number {
  return resolveAdaptivePanelViewport({
    terminalRows,
    chromeRows: 10,
    ratio: 0.65,
    minRows: 3,
    maxRows: 18,
    defaultRows: 10,
  });
}

function statusGlyph(status: FmPlaybackStatus): { readonly glyph: string; readonly label: string; readonly color: "accent" | "warning" | "error" | "muted" | "success" } {
  switch (status) {
    case "playing":
      return { glyph: "▶", label: "LIVE", color: "success" };
    case "connecting":
      return { glyph: "◌", label: "CONNECTING", color: "warning" };
    case "buffering":
      return { glyph: "◔", label: "BUFFERING", color: "warning" };
    case "paused":
      return { glyph: "⏸", label: "PAUSED", color: "warning" };
    case "error":
      return { glyph: "!", label: "ERROR", color: "error" };
    case "stopped":
      return { glyph: "■", label: "STOPPED", color: "muted" };
  }
}

function formatVolumeText(volume: number, muted: boolean, compact: boolean): string {
  if (muted) return compact ? "mute" : "Vol mute";
  return compact ? `${volume}%` : `Vol ${volume}%`;
}

function isSameStation(a: FmStation | null, b: FmStation): boolean {
  if (!a) return false;
  return a.id === b.id || a.url === b.url;
}

function isStationFavorite(snapshot: FmPlaybackSnapshot, station: FmStation): boolean {
  return snapshot.favorites.some((item) => item.id === station.id || item.url === station.url);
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

function renderNowPlayingHeader(
  snapshot: FmPlaybackSnapshot,
  safeWidth: number,
  theme: FooterThemeAdapter,
): string[] {
  const lines: string[] = [];
  const meta = statusGlyph(snapshot.status);
  const volText = formatVolumeText(snapshot.volume, snapshot.muted, safeWidth < 60);
  const backendSuffix = safeWidth >= 88 && snapshot.backend ? ` · ${snapshot.backend.label}` : "";
  const rightMeta = theme.fg("dim", `${volText}${backendSuffix}`);

  if (snapshot.station) {
    const name = sanitizeTerminalInlineText(snapshot.station.name);
    const badge = theme.bold(theme.fg(meta.color, `${meta.glyph} ${meta.label}`));
    const left = `  ${badge}  ${theme.bold(theme.fg("text", name))}`;
    lines.push(safeWidth >= 56 ? alignRow(left, rightMeta, safeWidth) : alignRowWithDroppableHint(left, rightMeta, safeWidth));
  } else {
    const badge = theme.fg("muted", `${meta.glyph} Stopped`);
    const hint = safeWidth >= 56 ? `  ${theme.fg("dim", "Select a station and press Enter")}` : "";
    lines.push(alignRowWithDroppableHint(`  ${badge}${hint}`, rightMeta, safeWidth));
  }

  if (snapshot.error) {
    const err = sanitizeTerminalInlineText(snapshot.error);
    lines.push(truncateAnsiToWidth(`    ${theme.fg("error", `! ${err}`)}`, safeWidth, ""));
  } else if (snapshot.nowPlaying) {
    const track = sanitizeTerminalInlineText(snapshot.nowPlaying);
    lines.push(truncateAnsiToWidth(`    ${theme.fg("accent", "♫")} ${theme.fg("muted", track)}`, safeWidth, ""));
  } else if (snapshot.station?.description && safeWidth >= 60) {
    const desc = sanitizeTerminalInlineText(snapshot.station.description);
    lines.push(truncateAnsiToWidth(`    ${theme.fg("dim", desc)}`, safeWidth, ""));
  }

  return lines;
}

function renderTabRow(
  state: FmPanelState,
  rowIndex: number,
  safeWidth: number,
  theme: FooterThemeAdapter,
): { readonly line: string; readonly hits: readonly MouseHitBox<FmPanelTab>[] } {
  const savedCount = state.getSavedStations().length;
  const searchCount = state.searchResults.length;
  const tabs: ReadonlyArray<{ readonly id: FmPanelTab; readonly label: string }> = [
    { id: "presets", label: `Presets (${BUILTIN_FM_STATIONS.length})` },
    { id: "saved", label: `Saved (${savedCount})` },
    { id: "search", label: searchCount > 0 ? `Search (${searchCount})` : "Search" },
  ];

  const indent = "  ";
  const sep = "  ";
  const parts: string[] = [];
  const hits: MouseHitBox<FmPanelTab>[] = [];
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

  const line = truncateAnsiToWidth(`${indent}${parts.join(sep)}`, safeWidth, "");
  return { line, hits };
}

function renderInputBox(state: FmPanelState, safeWidth: number, theme: FooterThemeAdapter): string[] {
  const safeInput = sanitizeTerminalInlineText(state.inputBuffer, { collapseWhitespace: false, trim: false });
  const isSearch = state.inputMode === "search";
  const label = isSearch ? "Search: " : "Add URL: ";
  const budget = Math.max(1, safeWidth - 2 - measureVisibleWidth(label) - 1);
  const visible = sliceTrailingToWidth(safeInput, budget);
  const prompt = `  ${theme.bold(theme.fg("accent", label))}${theme.fg("text", visible)}${theme.fg("accent", "▏")}`;
  const hint = isSearch
    ? "  Keywords or #tag (e.g. #coding, #lofi, #focus, #jazz, #classical); empty Enter = Top"
    : "  Enter http(s)://... or https://stream.example/live.mp3 | My Station";
  return [
    truncateAnsiToWidth(prompt, safeWidth, ""),
    truncateAnsiToWidth(theme.fg("dim", hint), safeWidth, ""),
  ];
}

function formatStationSecondaryMeta(station: FmStation, safeWidth: number): string {
  const pieces: string[] = [];
  if (safeWidth >= 96 && station.tags && station.tags.length > 0) {
    pieces.push(station.tags.slice(0, 2).map((t) => `#${sanitizeTerminalInlineText(t)}`).join(" "));
  }
  if (safeWidth >= 72) {
    const codecPart = [station.codec, station.bitrate ? `${station.bitrate}k` : ""].filter(Boolean).join(" ");
    if (codecPart) pieces.push(sanitizeTerminalInlineText(codecPart));
  }
  if (safeWidth >= 84 && station.country) {
    pieces.push(sanitizeTerminalInlineText(station.country));
  }
  if (station.source === "custom" && safeWidth >= 60) {
    pieces.push("custom");
  }
  return pieces.join(" · ");
}

function renderStationRow(
  station: FmStation,
  selected: boolean,
  snapshot: FmPlaybackSnapshot,
  safeWidth: number,
  theme: FooterThemeAdapter,
): string {
  const cursor = selected ? theme.bold(theme.fg("accent", "› ")) : "  ";
  const isCurrent = isSameStation(snapshot.station, station) && snapshot.status !== "stopped";
  const isFav = isStationFavorite(snapshot, station);
  const leadIcon = isCurrent
    ? theme.fg(statusGlyph(snapshot.status).color, `${statusGlyph(snapshot.status).glyph} `)
    : isFav
      ? theme.fg("warning", "★ ")
      : "  ";
  const favBadge = isCurrent && isFav ? theme.fg("warning", " ★") : "";
  const cleanName = sanitizeTerminalInlineText(station.name);
  const styledName = selected ? theme.bold(theme.fg("text", cleanName)) : theme.fg("text", cleanName);
  const left = `  ${cursor}${leadIcon}${styledName}${favBadge}`;
  const secondary = formatStationSecondaryMeta(station, safeWidth);
  if (!secondary) return truncateAnsiToWidth(left, safeWidth, "");
  return alignRowWithDroppableHint(left, theme.fg("dim", secondary), safeWidth);
}

function renderEmptyListMessage(state: FmPanelState, safeWidth: number, theme: FooterThemeAdapter): string[] {
  if (state.tab === "saved") {
    return [
      truncateAnsiToWidth(`  ${theme.fg("muted", "No saved favorites or custom stations yet.")}`, safeWidth, ""),
      truncateAnsiToWidth(`  ${theme.fg("dim", "Press f on any station to favorite, or a to add a custom stream URL.")}`, safeWidth, ""),
    ];
  }
  if (state.searchLoading) {
    const q = state.searchQuery ? ` for "${sanitizeTerminalInlineText(state.searchQuery)}"` : "";
    return [truncateAnsiToWidth(`  ${theme.fg("warning", `Searching Radio Browser${q}…`)}`, safeWidth, "")];
  }
  if (state.searchError) {
    return [
      truncateAnsiToWidth(`  ${theme.fg("error", sanitizeTerminalInlineText(state.searchError))}`, safeWidth, ""),
      truncateAnsiToWidth(`  ${theme.fg("dim", "Press / to try another search or switch to Presets.")}`, safeWidth, ""),
    ];
  }
  if (state.searchQuery) {
    return [
      truncateAnsiToWidth(`  ${theme.fg("muted", `No stations matched "${sanitizeTerminalInlineText(state.searchQuery)}".`)}`, safeWidth, ""),
      truncateAnsiToWidth(`  ${theme.fg("dim", "Press / to search again (try #coding, #lofi, #ambient, #jazz).")}`, safeWidth, ""),
    ];
  }
  return [
    truncateAnsiToWidth(`  ${theme.fg("muted", "Search 30,000+ public internet radio stations via Radio Browser.")}`, safeWidth, ""),
    truncateAnsiToWidth(`  ${theme.fg("dim", "Press / to search (#coding, #lofi, #focus, #classical) or Enter for Top.")}`, safeWidth, ""),
  ];
}

export function renderFmPanel(
  state: FmPanelState,
  width: number,
  theme: FooterThemeAdapter,
  options: FmPanelRenderOptions = {},
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const bodyRows = computeFmBodyRows(options.terminalRows);
  const compactHeight = options.terminalRows !== undefined && options.terminalRows <= 13;
  const lines: string[] = [];
  const rowMap = new Map<number, number>();

  lines.push(renderPanelDivider("FM Radio", safeWidth, theme));
  if (!compactHeight) lines.push("");
  lines.push(...renderNowPlayingHeader(state.playback, safeWidth, theme));

  if (state.noticeMessage) {
    lines.push(truncateAnsiToWidth(`  ${theme.fg("accent", sanitizeTerminalInlineText(state.noticeMessage))}`, safeWidth, ""));
  }

  const tabRowIndex = lines.length;
  const tabRow = renderTabRow(state, tabRowIndex, safeWidth, theme);
  lines.push(tabRow.line);
  if (!compactHeight) lines.push("");

  if (state.inputMode !== "none") {
    lines.push(...renderInputBox(state, safeWidth, theme));
  } else {
    const stations = state.getTabStations();
    if (stations.length === 0) {
      lines.push(...renderEmptyListMessage(state, safeWidth, theme));
    } else {
      const win = computeBoundedListWindow(stations.length, state.cursor, bodyRows, options.windowStart);
      options.onWindowStart?.(win.start);
      if (win.start > 0) {
        lines.push(truncateAnsiToWidth(`  ${theme.fg("dim", `↑ ${win.start} more above`)}`, safeWidth, ""));
      }
      for (let i = win.start; i < win.end; i += 1) {
        rowMap.set(lines.length, i);
        lines.push(renderStationRow(stations[i]!, i === state.cursor, state.playback, safeWidth, theme));
      }
      if (win.end < stations.length) {
        lines.push(truncateAnsiToWidth(`  ${theme.fg("dim", `↓ ${stations.length - win.end} more below`)}`, safeWidth, ""));
      }
    }
  }

  if (!compactHeight) lines.push("");
  const hints = state.inputMode !== "none" ? INPUT_HINTS : state.tab === "saved" ? SAVED_HINTS : BROWSE_HINTS;
  lines.push(renderFittedActionHints(hints, safeWidth, theme));
  lines.push(renderPanelBottomRule(safeWidth, theme));

  options.onHitMap?.({ rowMap, tabHits: tabRow.hits });
  return lines;
}

/**
 * Renders the compact single-row belowEditor status strip shown while FM plays in background.
 */
export function renderFmDockWidgetLines(
  snapshot: FmPlaybackSnapshot,
  width: number,
  theme: FooterThemeAdapter,
): string[] {
  if (!snapshot.station || snapshot.status === "stopped") return [];
  const safeWidth = Math.max(1, Math.floor(width));
  const meta = statusGlyph(snapshot.status);
  const stationName = sanitizeTerminalInlineText(snapshot.station.name);
  const prefix = ` ${theme.bold(theme.fg("accent", "♫ /fm"))}  ${theme.fg(meta.color, meta.glyph)} ${theme.fg("text", stationName)}`;
  const trackText =
    snapshot.error
      ? ` ${theme.fg("error", `— ${sanitizeTerminalInlineText(snapshot.error)}`)}`
      : snapshot.nowPlaying && safeWidth >= 60
        ? ` ${theme.fg("dim", "—")} ${theme.fg("muted", sanitizeTerminalInlineText(snapshot.nowPlaying))}`
        : "";
  const volText = formatVolumeText(snapshot.volume, snapshot.muted, true);
  const rightHint = safeWidth >= 72
    ? theme.fg("dim", `${volText} · click /fm `)
    : theme.fg("dim", `${volText} `);

  const row = safeWidth >= 56
    ? alignRow(`${prefix}${trackText}`, rightHint, safeWidth)
    : alignRowWithDroppableHint(`${prefix}${trackText}`, rightHint, safeWidth);
  return [row, renderDockHairline(safeWidth, theme)];
}
