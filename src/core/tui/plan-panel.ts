import { matchesKey, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { sanitizeTerminalInlineText, sanitizeTerminalMultilineText } from "../guard/terminal-sanitize.js";
import {
  type ActionHintItem,
  type MouseHitBox,
  renderFittedActionHintsWithHits,
  renderPanelBottomRule,
  renderPanelDivider,
  resolvePositiveTerminalRows,
} from "./action-hint.js";
import { type FooterThemeAdapter, measureVisibleWidth, truncateAnsiToWidth } from "./tui-primitives.js";

export type PlanPanelMode = "review" | "view";
export type PlanPanelSizeMode = "expanded" | "compact";

export interface PlanPanelHitMap {
  readonly canResize: boolean;
  readonly headerRow: number;
  readonly sizeToggleHits: readonly MouseHitBox<string>[];
}

export interface PlanPanelRenderOptions {
  readonly terminalRows?: number;
  readonly onHitMap?: (map: PlanPanelHitMap) => void;
}

export type PlanPanelAction =
  | { readonly kind: "approve" }
  | { readonly kind: "revise" }
  | { readonly kind: "export" }
  | { readonly kind: "close" };

export interface PlanPanelInput {
  readonly title: string;
  readonly planPath: string;
  readonly content: string;
  readonly mode: PlanPanelMode;
  readonly revision?: number;
  readonly summary?: string;
}

const DEFAULT_FALLBACK_TERMINAL_ROWS = 36;
const MIN_COMPACT_VIEWPORT_ROWS = 4;

function clamp(line: string, width: number): string {
  return measureVisibleWidth(line) <= width ? line : truncateAnsiToWidth(line, width, "");
}

function sanitizeDisplayLine(raw: string): string {
  return sanitizeTerminalMultilineText(raw, { tabReplacement: "  " });
}

function sanitizeInlineText(raw: string): string {
  return sanitizeTerminalInlineText(raw);
}

interface PlanWrapCache {
  readonly width: number;
  readonly theme: FooterThemeAdapter;
  readonly lines: string[];
}

export class PlanReviewPanelState {
  readonly input: PlanPanelInput;
  private scrollOffset = 0;
  private maxScroll = 0;
  private viewportRows = 16;
  private sizeMode: PlanPanelSizeMode = "expanded";
  private wrapCache: PlanWrapCache | null = null;

  constructor(input: PlanPanelInput) {
    this.input = input;
  }

  getWrappedLines(bodyWidth: number, theme: FooterThemeAdapter): string[] {
    if (this.wrapCache && this.wrapCache.width === bodyWidth && this.wrapCache.theme === theme) {
      return this.wrapCache.lines;
    }
    const lines = buildWrappedPlanLines(this.input.content, bodyWidth, theme);
    this.wrapCache = { width: bodyWidth, theme, lines };
    return lines;
  }

  invalidateWrapCache(): void {
    this.wrapCache = null;
  }

  get snapshot(): {
    readonly scrollOffset: number;
    readonly maxScroll: number;
    readonly mode: PlanPanelMode;
    readonly sizeMode: PlanPanelSizeMode;
  } {
    return {
      scrollOffset: this.scrollOffset,
      maxScroll: this.maxScroll,
      mode: this.input.mode,
      sizeMode: this.sizeMode,
    };
  }

  toggleSizeMode(): void {
    this.sizeMode = this.sizeMode === "expanded" ? "compact" : "expanded";
  }

  setMaxScroll(maxScroll: number, viewportRows?: number): void {
    this.maxScroll = Math.max(0, maxScroll);
    if (viewportRows !== undefined && viewportRows > 0) this.viewportRows = Math.floor(viewportRows);
    if (this.scrollOffset > this.maxScroll) this.scrollOffset = this.maxScroll;
  }

  scrollByDelta(delta: number): void {
    if (delta === 0) return;
    this.scrollOffset = Math.max(0, Math.min(this.maxScroll, this.scrollOffset + delta));
  }

  private handleScrollKey(data: string): boolean {
    const pageStep = Math.max(1, this.viewportRows - 1);
    if (matchesKey(data, "up") || data === "k") { this.scrollByDelta(-1); return true; }
    if (matchesKey(data, "down") || data === "j") { this.scrollByDelta(1); return true; }
    if (matchesKey(data, "pageUp")) { this.scrollByDelta(-pageStep); return true; }
    if (matchesKey(data, "pageDown")) { this.scrollByDelta(pageStep); return true; }
    if (matchesKey(data, "home") || data === "g") { this.scrollOffset = 0; return true; }
    if (matchesKey(data, "end") || data === "G") { this.scrollOffset = this.maxScroll; return true; }
    return false;
  }

  handleInput(data: string): PlanPanelAction | null {
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || data === "q") return { kind: "close" };
    if (matchesKey(data, "shift+tab")) { this.toggleSizeMode(); return null; }
    if (this.handleScrollKey(data)) return null;
    if (data === "e") return { kind: "export" };
    if (this.input.mode === "review") {
      if (data === "y" || matchesKey(data, "enter")) return { kind: "approve" };
      if (data === "r") return { kind: "revise" };
    }
    return null;
  }
}

function styleMarkdownLine(line: string, inFence: boolean, theme: FooterThemeAdapter): string {
  if (inFence) return theme.fg("muted", line);
  if (/^#{1,6}\s+/.test(line)) return theme.bold(theme.fg("accent", line));
  if (/^\s*[-*+]\s+/.test(line) || /^\s*\d+\.\s+/.test(line)) return theme.fg("text", line);
  if (/^\s*>/.test(line)) return theme.fg("muted", line);
  return theme.fg("text", line);
}

function buildWrappedPlanLines(content: string, bodyWidth: number, theme: FooterThemeAdapter): string[] {
  const out: string[] = [];
  let inFence = false;
  for (const rawLine of content.split(/\r?\n/)) {
    const clean = sanitizeDisplayLine(rawLine);
    if (/^\s*```/.test(clean)) {
      inFence = !inFence;
      out.push(clamp(theme.fg("dim", clean), bodyWidth));
      continue;
    }
    if (!clean.trim()) {
      out.push("");
      continue;
    }
    const styled = styleMarkdownLine(clean, inFence, theme);
    for (const wrapped of wrapTextWithAnsi(styled, bodyWidth)) {
      out.push(clamp(wrapped, bodyWidth));
    }
  }
  return out.length > 0 ? out : [theme.fg("dim", "(empty plan)")];
}

interface PlanViewportLayout {
  readonly compactChrome: boolean;
  readonly maxPanelRows: number;
  readonly expandedViewportRows: number;
  readonly compactViewportRows: number;
  readonly canResize: boolean;
}

function resolvePlanViewportLayout(
  terminalRows: number | undefined,
  fullChromeRows: number,
): PlanViewportLayout {
  const rows = resolvePositiveTerminalRows(terminalRows) ?? DEFAULT_FALLBACK_TERMINAL_ROWS;
  const reservedOuter = rows >= 30 ? 8 : rows >= 20 ? 6 : rows >= 12 ? 4 : rows >= 6 ? 2 : 1;
  const maxPanelRows = Math.max(1, rows - reservedOuter);

  if (maxPanelRows <= fullChromeRows) {
    const bodyRows = Math.max(0, maxPanelRows - 2);
    return {
      compactChrome: true,
      maxPanelRows,
      expandedViewportRows: bodyRows,
      compactViewportRows: bodyRows,
      canResize: false,
    };
  }

  const expandedViewportRows = maxPanelRows - fullChromeRows;
  const compactPanelRows = Math.min(
    maxPanelRows,
    Math.max(fullChromeRows + MIN_COMPACT_VIEWPORT_ROWS, Math.floor(rows * 0.45)),
  );
  const compactViewportRows = Math.min(expandedViewportRows, Math.max(1, compactPanelRows - fullChromeRows));
  return {
    compactChrome: false,
    maxPanelRows,
    expandedViewportRows,
    compactViewportRows,
    canResize: expandedViewportRows > compactViewportRows,
  };
}

function renderPlanFooterHintsLine(
  mode: PlanPanelMode,
  scrollable: boolean,
  sizeToggleLabel: "compact" | "tall" | undefined,
  safeWidth: number,
  theme: FooterThemeAdapter,
  footerRow: number,
): { readonly line: string; readonly hits: readonly MouseHitBox<string>[] } {
  const items: ActionHintItem[] = [
    ...(scrollable
      ? [{ key: "↑↓/PgUp/PgDn", compactKey: "↑↓", label: "scroll", priority: "optional" as const }]
      : []),
    ...(mode === "review"
      ? [
          { key: "y/Enter", compactKey: "y", label: "approve", priority: "primary" as const },
          { key: "r", label: "revise", priority: "primary" as const },
        ]
      : []),
    { key: "e", label: "export", priority: "secondary" },
    ...(sizeToggleLabel ? [{ key: "Shift+Tab", label: sizeToggleLabel, priority: "secondary" as const }] : []),
    { key: "Esc", label: "close", priority: "primary" },
  ];
  return renderFittedActionHintsWithHits(items, safeWidth, theme, footerRow);
}

function buildPlanHeaderTitle(
  input: PlanPanelInput,
  start: number,
  viewportRows: number,
  totalLines: number,
): string {
  const revTag = input.revision !== undefined ? ` · rev ${input.revision}` : "";
  const rangeTag =
    viewportRows > 0 && totalLines > viewportRows
      ? ` (${start + 1}-${Math.min(totalLines, start + viewportRows)}/${totalLines})`
      : "";
  return `${sanitizeInlineText(input.title)}${revTag}${rangeTag}`;
}

function resolveSizeToggleLabel(
  layout: PlanViewportLayout,
  sizeMode: PlanPanelSizeMode,
  totalLines: number,
): "compact" | "tall" | undefined {
  if (!layout.canResize || totalLines <= layout.compactViewportRows) return undefined;
  return sizeMode === "expanded" ? "compact" : "tall";
}

export function renderPlanReviewPanel(
  state: PlanReviewPanelState,
  width: number,
  theme: FooterThemeAdapter,
  options?: PlanPanelRenderOptions,
): string[] {
  const safeWidth = Math.max(0, Math.floor(width));
  if (safeWidth === 0) return [];

  const bodyWidth = Math.max(12, safeWidth - 4);
  const allLines = state.getWrappedLines(bodyWidth, theme);
  const fullChromeRows = state.input.summary ? 7 : 6;
  const layout = resolvePlanViewportLayout(options?.terminalRows, fullChromeRows);
  const viewportRows =
    state.snapshot.sizeMode === "compact" ? layout.compactViewportRows : layout.expandedViewportRows;
  const maxScroll = Math.max(0, allLines.length - Math.max(1, viewportRows));
  state.setMaxScroll(maxScroll, Math.max(1, viewportRows));
  const start = state.snapshot.scrollOffset;
  const visible = viewportRows > 0 ? allLines.slice(start, start + viewportRows) : [];

  const sizeToggleLabel = resolveSizeToggleLabel(layout, state.snapshot.sizeMode, allLines.length);
  const canResize = Boolean(sizeToggleLabel);
  if (layout.compactChrome && layout.maxPanelRows <= 1) {
    const hints = renderPlanFooterHintsLine(state.input.mode, viewportRows > 0 && maxScroll > 0, sizeToggleLabel, safeWidth, theme, 0);
    options?.onHitMap?.({ canResize, headerRow: -1, sizeToggleHits: hints.hits });
    return [hints.line];
  }

  const header = renderPanelDivider(buildPlanHeaderTitle(state.input, start, viewportRows, allLines.length), safeWidth, theme);
  if (layout.compactChrome) {
    const bodyLines = visible.map((row) => clamp(`  ${row}`, safeWidth));
    const footerRow = 1 + bodyLines.length;
    const hints = renderPlanFooterHintsLine(state.input.mode, viewportRows > 0 && maxScroll > 0, sizeToggleLabel, safeWidth, theme, footerRow);
    options?.onHitMap?.({ canResize, headerRow: 0, sizeToggleHits: hints.hits });
    return [header, ...bodyLines, hints.line];
  }

  const lines: string[] = [header];
  if (state.input.summary) {
    lines.push(clamp(`  ${theme.fg("muted", sanitizeInlineText(state.input.summary))}`, safeWidth));
  }
  lines.push(clamp(`  ${theme.fg("dim", sanitizeInlineText(state.input.planPath))}`, safeWidth), "");
  for (const row of visible) lines.push(clamp(`  ${row}`, safeWidth));
  lines.push("");
  const hints = renderPlanFooterHintsLine(state.input.mode, viewportRows > 0 && maxScroll > 0, sizeToggleLabel, safeWidth, theme, lines.length);
  options?.onHitMap?.({ canResize, headerRow: 0, sizeToggleHits: hints.hits });
  lines.push(hints.line, renderPanelBottomRule(safeWidth, theme));
  return lines;
}

export function renderPlanSubmitCallLines(
  args: Record<string, unknown> | undefined,
  width: number,
  theme: FooterThemeAdapter,
  padX = 0,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const pad = " ".repeat(Math.max(0, padX));
  const summary = typeof args?.summary === "string" ? sanitizeInlineText(args.summary) : "";
  const detail = summary ? ` · ${theme.fg("muted", summary)}` : "";
  return [clamp(`${pad}${theme.fg("accent", "◆")} ${theme.bold(theme.fg("text", "Submitting plan"))}${detail}`, safeWidth)];
}

export function renderPlanSubmitResultLines(
  details: unknown,
  fallbackText: string,
  width: number,
  theme: FooterThemeAdapter,
  padX = 0,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const pad = " ".repeat(Math.max(0, padX));
  const rec = details && typeof details === "object" ? (details as Record<string, unknown>) : undefined;
  if (!rec || typeof rec.revision !== "number") {
    return [clamp(`${pad}${theme.fg("warning", "!")} ${theme.fg("muted", sanitizeInlineText(fallbackText))}`, safeWidth)];
  }
  const summary = typeof rec.summary === "string" && rec.summary.trim() ? ` · ${sanitizeInlineText(rec.summary)}` : "";
  const linesMeta = typeof rec.lineCount === "number" ? ` (${rec.lineCount} lines)` : "";
  const head = `${pad}${theme.fg("success", "✓")} ${theme.bold(theme.fg("accent", `Plan ready · rev ${rec.revision}`))}${theme.fg("dim", linesMeta)}${theme.fg("muted", summary)}`;
  return [clamp(head, safeWidth)];
}
