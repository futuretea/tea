import { matchesKey, stripTerminalSequences, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { type ActionHintItem, formatActionHintItems } from "./action-hint.js";
import { type FooterThemeAdapter, measureVisibleWidth, truncateAnsiToWidth } from "../tui-footer.js";

export type PlanPanelMode = "review" | "view";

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

const MAX_VIEWPORT_ROWS = 16;
const UNSAFE_TERMINAL_CHARS_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

function clamp(line: string, width: number): string {
  return measureVisibleWidth(line) <= width ? line : truncateAnsiToWidth(line, width, "");
}

function sanitizeDisplayLine(raw: string): string {
  return stripTerminalSequences(raw)
    .replace(/\t/g, "  ")
    .replace(UNSAFE_TERMINAL_CHARS_RE, "");
}

function sanitizeInlineText(raw: string): string {
  return sanitizeDisplayLine(raw).replace(/\s+/g, " ").trim();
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

  get snapshot(): { readonly scrollOffset: number; readonly maxScroll: number; readonly mode: PlanPanelMode } {
    return { scrollOffset: this.scrollOffset, maxScroll: this.maxScroll, mode: this.input.mode };
  }

  setMaxScroll(maxScroll: number): void {
    this.maxScroll = Math.max(0, maxScroll);
    if (this.scrollOffset > this.maxScroll) this.scrollOffset = this.maxScroll;
  }

  scrollByDelta(delta: number): void {
    if (delta === 0) return;
    this.scrollOffset = Math.max(0, Math.min(this.maxScroll, this.scrollOffset + delta));
  }

  private handleScrollKey(data: string): boolean {
    if (matchesKey(data, "up") || data === "k") { this.scrollByDelta(-1); return true; }
    if (matchesKey(data, "down") || data === "j") { this.scrollByDelta(1); return true; }
    if (matchesKey(data, "pageUp")) { this.scrollByDelta(-8); return true; }
    if (matchesKey(data, "pageDown")) { this.scrollByDelta(8); return true; }
    if (matchesKey(data, "home") || data === "g") { this.scrollOffset = 0; return true; }
    if (matchesKey(data, "end") || data === "G") { this.scrollOffset = this.maxScroll; return true; }
    return false;
  }

  handleInput(data: string): PlanPanelAction | null {
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || data === "q") return { kind: "close" };
    if (this.handleScrollKey(data)) return null;
    if (data === "e") return { kind: "export" };
    if (this.input.mode === "review") {
      if (data === "y" || matchesKey(data, "enter")) return { kind: "approve" };
      if (data === "r") return { kind: "revise" };
    }
    return null;
  }
}

function renderDivider(title: string, width: number, theme: FooterThemeAdapter): string {
  const left = ` ${theme.fg("dim", "╌")} ${theme.bold(theme.fg("accent", title))} `;
  const fill = Math.max(0, width - measureVisibleWidth(left));
  return clamp(`${left}${theme.fg("borderMuted", "─".repeat(fill))}`, width);
}

function renderBottomRule(width: number, theme: FooterThemeAdapter): string {
  return clamp(` ${theme.fg("borderMuted", "╌".repeat(Math.max(0, width - 2)))}`, width);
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

function buildPlanFooterHints(mode: PlanPanelMode, scrollable: boolean): ActionHintItem[] {
  const hints: ActionHintItem[] = [];
  if (scrollable) hints.push({ key: "↑↓/PgUp/PgDn", label: "scroll" });
  if (mode === "review") {
    hints.push({ key: "y/Enter", label: "approve" });
    hints.push({ key: "r", label: "revise" });
  }
  hints.push({ key: "e", label: "export" });
  hints.push({ key: "Esc", label: "close" });
  return hints;
}

export function renderPlanReviewPanel(
  state: PlanReviewPanelState,
  width: number,
  theme: FooterThemeAdapter,
): string[] {
  const safeWidth = Math.max(0, Math.floor(width));
  if (safeWidth === 0) return [];

  const bodyWidth = Math.max(12, safeWidth - 4);
  const allLines = state.getWrappedLines(bodyWidth, theme);
  const maxScroll = Math.max(0, allLines.length - MAX_VIEWPORT_ROWS);
  state.setMaxScroll(maxScroll);
  const start = state.snapshot.scrollOffset;
  const visible = allLines.slice(start, start + MAX_VIEWPORT_ROWS);

  const revTag = state.input.revision !== undefined ? ` · rev ${state.input.revision}` : "";
  const rangeTag =
    allLines.length > MAX_VIEWPORT_ROWS
      ? ` (${start + 1}-${Math.min(allLines.length, start + MAX_VIEWPORT_ROWS)}/${allLines.length})`
      : "";
  const lines: string[] = [renderDivider(`${sanitizeInlineText(state.input.title)}${revTag}${rangeTag}`, safeWidth, theme)];

  if (state.input.summary) {
    lines.push(clamp(`  ${theme.fg("muted", sanitizeInlineText(state.input.summary))}`, safeWidth));
  }
  lines.push(clamp(`  ${theme.fg("dim", sanitizeInlineText(state.input.planPath))}`, safeWidth), "");
  for (const row of visible) lines.push(clamp(`  ${row}`, safeWidth));

  const hints = buildPlanFooterHints(state.input.mode, maxScroll > 0);
  lines.push("", clamp(`  ${formatActionHintItems(hints, theme)}`, safeWidth), renderBottomRule(safeWidth, theme));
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
