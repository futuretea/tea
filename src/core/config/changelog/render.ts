import { matchesKey } from "@earendil-works/pi-tui";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import {
  type ActionHintItem,
  renderFittedActionHints,
  renderPanelBottomRule,
  renderPanelDivider,
  resolveAdaptivePanelViewport,
} from "../../tui/action-hint.js";
import { alignRowWithDroppableHint } from "../../tui/row-layout.js";
import { type FooterThemeAdapter, measureVisibleWidth, truncateAnsiToWidth } from "../../tui/tui-primitives.js";
import { wrapPlainLineToWidth } from "../../tui/turn-telemetry.js";
import { type TeaChangelogEntry, normalizeChangelogVersion } from "./index.js";

const MAX_STARTUP_BODY_LINES = 10;
const COMPACT_STARTUP_BODY_LINES = 6;
const TALL_STARTUP_MIN_ROWS = 34;
const MIN_STARTUP_EXPANDED_ROWS = 18;
const MIN_STARTUP_EXPANDED_WIDTH = 36;
const DEFAULT_PANEL_BODY_ROWS = 12;

export interface StartupChangelogRenderParams {
  readonly previousVersion: string;
  readonly currentVersion: string;
  readonly entries: readonly TeaChangelogEntry[];
  readonly width: number;
  readonly terminalRows?: number;
  readonly collapsed?: boolean;
  readonly theme: FooterThemeAdapter;
}

function formatVersionHeading(entry: TeaChangelogEntry, theme: FooterThemeAdapter): string {
  const version = normalizeChangelogVersion(entry.version);
  const label = entry.unreleased ? "Unreleased" : `v${version}`;
  const styled = theme.bold(theme.fg("accent", label));
  const date = entry.date ? sanitizeTerminalInlineText(entry.date) : "";
  return date ? `${styled} ${theme.fg("dim", `· ${date}`)}` : styled;
}

function appendFormattedEntryLine(
  out: string[],
  rawLine: string,
  safeBody: number,
  theme: FooterThemeAdapter,
  preserveBlankLines: boolean,
): void {
  const clean = sanitizeTerminalInlineText(rawLine);
  if (!clean.trim()) {
    if (preserveBlankLines && out.at(-1) !== "") out.push("");
    return;
  }
  if (clean.startsWith("### ")) {
    out.push(truncateAnsiToWidth(theme.bold(theme.fg("muted", clean.slice(4).trim())), safeBody));
    return;
  }
  const bulletMatch = /^(\s*)[-*]\s+(.*)$/.exec(clean);
  if (bulletMatch) {
    const indentLen = Math.min(4, bulletMatch[1]?.length ?? 0);
    const contPrefix = " ".repeat(indentLen + 2);
    const wrapped = wrapPlainLineToWidth(bulletMatch[2] ?? "", Math.max(6, safeBody - indentLen - 2));
    for (let i = 0; i < wrapped.length; i += 1) {
      const line =
        i === 0
          ? `${" ".repeat(indentLen)}${theme.fg("accent", "•")} ${theme.fg("text", wrapped[i]!)}`
          : `${contPrefix}${theme.fg("text", wrapped[i]!)}`;
      out.push(truncateAnsiToWidth(line, safeBody));
    }
    return;
  }
  for (const wrapped of wrapPlainLineToWidth(clean, safeBody)) {
    out.push(truncateAnsiToWidth(theme.fg("muted", wrapped), safeBody));
  }
}

function formatEntryContentLines(
  entries: readonly TeaChangelogEntry[],
  bodyWidth: number,
  theme: FooterThemeAdapter,
  options: { readonly includeBlankBetweenVersions?: boolean } = {},
): string[] {
  const safeBody = Math.max(8, bodyWidth);
  const preserveBlankLines = Boolean(options.includeBlankBetweenVersions);
  const out: string[] = [];
  for (let idx = 0; idx < entries.length; idx += 1) {
    const entry = entries[idx]!;
    if (idx > 0 && preserveBlankLines) out.push("");
    out.push(truncateAnsiToWidth(formatVersionHeading(entry, theme), safeBody));
    for (const rawLine of entry.lines) {
      appendFormattedEntryLine(out, rawLine, safeBody, theme, preserveBlankLines);
    }
  }
  return out;
}

/**
 * Renders the startup "What's New in Tea" section mounted below the Tea wordmark
 * when Tea upgraded since the previous fresh TUI launch.
 */
export function renderTeaStartupChangelogLines(params: StartupChangelogRenderParams): string[] {
  const { entries, theme } = params;
  if (entries.length === 0) return [];
  const previousVersion = normalizeChangelogVersion(params.previousVersion);
  const currentVersion = normalizeChangelogVersion(params.currentVersion);
  const safeWidth = Math.max(1, Math.floor(params.width));
  const compact =
    Boolean(params.collapsed) ||
    safeWidth < MIN_STARTUP_EXPANDED_WIDTH ||
    (params.terminalRows !== undefined && params.terminalRows < MIN_STARTUP_EXPANDED_ROWS);

  if (compact) {
    const summary = ` ${theme.fg("accent", "✦")} ${theme.fg("text", `Updated Tea v${previousVersion} → v${currentVersion}`)} ${theme.fg("dim", "· /changelog")}`;
    return ["", truncateAnsiToWidth(summary, safeWidth)];
  }

  const title = `What's New in Tea (v${previousVersion} → v${currentVersion})`;
  const bodyWidth = Math.max(8, safeWidth - 4);
  const allBody = formatEntryContentLines(entries, bodyWidth, theme);
  const maxBodyLines =
    params.terminalRows !== undefined && params.terminalRows < TALL_STARTUP_MIN_ROWS
      ? COMPACT_STARTUP_BODY_LINES
      : MAX_STARTUP_BODY_LINES;
  const overflow = Math.max(0, allBody.length - maxBodyLines);
  const visibleBody = allBody.slice(0, maxBodyLines);

  const lines: string[] = [
    "",
    renderPanelDivider(title, safeWidth, theme),
    ...visibleBody.map((line) => truncateAnsiToWidth(`  ${line}`, safeWidth)),
  ];
  if (overflow > 0) {
    const more = theme.fg(
      "dim",
      `… ${overflow} more ${overflow === 1 ? "line" : "lines"} · run /changelog for full history`,
    );
    lines.push(truncateAnsiToWidth(`  ${more}`, safeWidth));
  } else {
    lines.push(truncateAnsiToWidth(`  ${theme.fg("dim", "Run /changelog anytime to view full Tea release notes.")}`, safeWidth));
  }
  lines.push(renderPanelBottomRule(safeWidth, theme));
  return lines;
}

export type TeaChangelogPanelAction = { readonly kind: "close" };

export class TeaChangelogPanelState {
  readonly entries: readonly TeaChangelogEntry[];
  readonly query?: string;
  scrollOffset = 0;
  private lastViewportRows = DEFAULT_PANEL_BODY_ROWS;
  private lastTotalLines = 0;

  constructor(entries: readonly TeaChangelogEntry[], query?: string) {
    this.entries = entries;
    const trimmed = query?.trim();
    this.query = trimmed || undefined;
  }

  syncLayout(viewportRows: number, totalLines: number): void {
    this.lastViewportRows = Math.max(1, viewportRows);
    this.lastTotalLines = Math.max(0, totalLines);
    this.clampScroll();
  }

  private maxScroll(): number {
    return Math.max(0, this.lastTotalLines - this.lastViewportRows);
  }

  private clampScroll(): void {
    this.scrollOffset = Math.max(0, Math.min(this.maxScroll(), this.scrollOffset));
  }

  scrollBy(delta: number): boolean {
    const before = this.scrollOffset;
    this.scrollOffset += delta;
    this.clampScroll();
    return this.scrollOffset !== before;
  }

  private scrollDelta(data: string): number | undefined {
    if (matchesKey(data, "up") || data === "k") return -1;
    if (matchesKey(data, "down") || data === "j") return 1;
    const page = Math.max(1, this.lastViewportRows - 1);
    if (matchesKey(data, "pageUp")) return -page;
    if (matchesKey(data, "pageDown") || data === " ") return page;
    return undefined;
  }

  handleInput(data: string): TeaChangelogPanelAction | null {
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || data === "q" || data === "Q") {
      return { kind: "close" };
    }
    const delta = this.scrollDelta(data);
    if (delta !== undefined) this.scrollBy(delta);
    else if (matchesKey(data, "home") || data === "g") this.scrollOffset = 0;
    else if (matchesKey(data, "end") || data === "G") this.scrollOffset = this.maxScroll();
    return null;
  }
}

export function renderTeaChangelogPanel(
  state: TeaChangelogPanelState,
  width: number,
  theme: FooterThemeAdapter,
  options: { readonly terminalRows?: number } = {},
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const title = state.query ? `Tea Changelog · ${sanitizeTerminalInlineText(state.query)}` : "Tea Changelog";
  const bodyWidth = Math.max(8, safeWidth - 4);
  const emptyMessage = state.query
    ? `No Tea changelog entries matched "${sanitizeTerminalInlineText(state.query)}".`
    : "No Tea changelog entries available.";
  const allBody =
    state.entries.length > 0
      ? formatEntryContentLines(state.entries, bodyWidth, theme, { includeBlankBetweenVersions: true })
      : wrapPlainLineToWidth(emptyMessage, bodyWidth).map((line) => theme.fg("muted", line));

  const bodyBudget = resolveAdaptivePanelViewport({
    terminalRows: options.terminalRows,
    chromeRows: 5,
    ratio: 0.6,
    minRows: 4,
    maxRows: 28,
    defaultRows: DEFAULT_PANEL_BODY_ROWS,
  });
  const visibleRows = Math.min(bodyBudget, Math.max(1, allBody.length));
  state.syncLayout(visibleRows, allBody.length);
  const slice = allBody.slice(state.scrollOffset, state.scrollOffset + visibleRows);

  const canScroll = allBody.length > visibleRows;
  const scrollInfo = canScroll
    ? `${state.scrollOffset + 1}–${Math.min(allBody.length, state.scrollOffset + visibleRows)}/${allBody.length}`
    : `${state.entries.length} ${state.entries.length === 1 ? "release" : "releases"}`;

  const hintItems: ActionHintItem[] = [
    ...(canScroll
      ? [
          { key: "↑↓", label: "scroll", priority: "secondary" as const },
          { key: "PgUp/PgDn", label: "page", priority: "optional" as const },
        ]
      : []),
    { key: "Esc/q", label: "close", compactKey: "Esc", priority: "primary" },
  ];
  const rightHint = `${theme.fg("dim", scrollInfo)} `;
  const rightReserve = safeWidth >= 30 ? measureVisibleWidth(rightHint) + 2 : 0;
  const hintsLeft = renderFittedActionHints(hintItems, Math.max(1, safeWidth - Math.max(2, rightReserve)), theme, "  ");
  const footerLine = alignRowWithDroppableHint(hintsLeft, rightHint, safeWidth);

  return [
    renderPanelDivider(title, safeWidth, theme),
    "",
    ...slice.map((line) => (line ? truncateAnsiToWidth(`  ${line}`, safeWidth) : "")),
    "",
    footerLine,
    renderPanelBottomRule(safeWidth, theme),
  ];
}
