import { highlightCode } from "@earendil-works/pi-coding-agent";
import { Markdown, type MarkdownTheme, matchesKey } from "@earendil-works/pi-tui";
import { sanitizeTerminalInlineText, sanitizeTerminalMultilineText } from "../guard/terminal-sanitize.js";
import {
  type ActionHintItem,
  type MouseHitBox,
  renderFittedActionHintsWithHits,
  renderPanelBottomRule,
  renderPanelDivider,
  resolvePositiveTerminalRows,
} from "./action-hint.js";
import { type FooterThemeAdapter, measureVisibleWidth, stripAnsi, truncateAnsiToWidth } from "./tui-primitives.js";

export type PlanPanelMode = "review" | "view";
export type PlanPanelSizeMode = "expanded" | "compact";

export interface PlanPanelApproachOption {
  readonly label: string;
  readonly description?: string;
}

export interface PlanPanelHitMap {
  readonly canResize: boolean;
  readonly headerRow: number;
  readonly sizeToggleHits: readonly MouseHitBox<string>[];
  readonly optionHits?: readonly MouseHitBox<number>[];
}

export type PlanBodyMarkdownRenderer = (
  content: string,
  width: number,
  theme: FooterThemeAdapter,
) => readonly string[];

export interface PlanPanelRenderOptions {
  readonly terminalRows?: number;
  readonly onHitMap?: (map: PlanPanelHitMap) => void;
  readonly renderBodyLines?: PlanBodyMarkdownRenderer;
}

export type PlanPanelAction =
  | { readonly kind: "approve"; readonly selectedOptionLabel?: string; readonly handoffMode?: "compact" | "keep" }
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
  readonly options?: readonly PlanPanelApproachOption[];
  readonly workerLabel?: string;
  readonly defaultHandoffMode?: "compact" | "keep";
}

const DEFAULT_FALLBACK_TERMINAL_ROWS = 36;
const MIN_COMPACT_VIEWPORT_ROWS = 4;

function clamp(line: string, width: number): string {
  return measureVisibleWidth(line) <= width ? line : truncateAnsiToWidth(line, width, "");
}

function sanitizeInlineText(raw: string): string {
  return sanitizeTerminalInlineText(raw);
}

interface PlanWrapCache {
  readonly width: number;
  readonly theme: FooterThemeAdapter;
  readonly renderer: PlanBodyMarkdownRenderer | undefined;
  readonly lines: string[];
}

export class PlanReviewPanelState {
  readonly input: PlanPanelInput;
  private scrollOffset = 0;
  private maxScroll = 0;
  private viewportRows = 16;
  private sizeMode: PlanPanelSizeMode = "expanded";
  private selectedOptionIdx = 0;
  private wrapCache: PlanWrapCache | null = null;

  constructor(input: PlanPanelInput) {
    this.input = input;
  }

  getWrappedLines(
    bodyWidth: number,
    theme: FooterThemeAdapter,
    renderBodyLines?: PlanBodyMarkdownRenderer,
  ): string[] {
    if (
      this.wrapCache &&
      this.wrapCache.width === bodyWidth &&
      this.wrapCache.theme === theme &&
      this.wrapCache.renderer === renderBodyLines
    ) {
      return this.wrapCache.lines;
    }
    const sanitized = sanitizeTerminalMultilineText(this.input.content);
    const raw = renderBodyLines
      ? renderBodyLines(sanitized, bodyWidth, theme)
      : buildWrappedPlanLines(sanitized, bodyWidth, theme);
    const lines = finalizePlanBodyLines(raw, bodyWidth, theme);
    this.wrapCache = { width: bodyWidth, theme, renderer: renderBodyLines, lines };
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
    readonly selectedOptionIdx: number;
  } {
    return {
      scrollOffset: this.scrollOffset,
      maxScroll: this.maxScroll,
      mode: this.input.mode,
      sizeMode: this.sizeMode,
      selectedOptionIdx: this.selectedOptionIdx,
    };
  }

  get hasApproachOptions(): boolean {
    return this.input.mode === "review" && Boolean(this.input.options && this.input.options.length >= 2);
  }

  selectOption(idx: number): boolean {
    if (!this.hasApproachOptions || !this.input.options) return false;
    const clamped = Math.max(0, Math.min(this.input.options.length - 1, idx));
    if (clamped === this.selectedOptionIdx) return false;
    this.selectedOptionIdx = clamped;
    return true;
  }

  cycleOption(delta: number): void {
    if (!this.hasApproachOptions || !this.input.options) return;
    const len = this.input.options.length;
    this.selectedOptionIdx = (this.selectedOptionIdx + delta + len) % len;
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

  private handleOptionKey(data: string): boolean {
    if (!this.hasApproachOptions || !this.input.options) return false;
    if (matchesKey(data, "tab") || matchesKey(data, "right")) { this.cycleOption(1); return true; }
    if (matchesKey(data, "left")) { this.cycleOption(-1); return true; }
    if (/^[1-9]$/.test(data)) {
      const idx = Number(data) - 1;
      if (idx < this.input.options.length) {
        this.selectedOptionIdx = idx;
        return true;
      }
    }
    return false;
  }

  private buildReviewApproveAction(alternateHandoff: boolean): PlanPanelAction {
    const selectedOptionLabel = this.hasApproachOptions
      ? this.input.options?.[this.selectedOptionIdx]?.label
      : undefined;
    const primaryMode = this.input.workerLabel ? (this.input.defaultHandoffMode ?? "compact") : undefined;
    const altMode = primaryMode === "compact" ? "keep" : primaryMode === "keep" ? "compact" : undefined;
    const handoffMode = alternateHandoff ? (altMode ?? "keep") : primaryMode;
    return {
      kind: "approve",
      ...(selectedOptionLabel ? { selectedOptionLabel } : {}),
      ...(handoffMode ? { handoffMode } : {}),
    };
  }

  handleInput(data: string): PlanPanelAction | null {
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || data === "q") return { kind: "close" };
    if (matchesKey(data, "shift+tab")) { this.toggleSizeMode(); return null; }
    if (this.handleOptionKey(data) || this.handleScrollKey(data)) return null;
    if (data === "e") return { kind: "export" };
    if (this.input.mode !== "review") return null;
    if (data === "y" || matchesKey(data, "enter") || data === "Y") {
      return this.buildReviewApproveAction(data === "Y");
    }
    return data === "r" ? { kind: "revise" } : null;
  }
}

function buildPlanMarkdownTheme(theme: FooterThemeAdapter): MarkdownTheme {
  return {
    heading: (t) => theme.bold(theme.fg("accent", t)),
    link: (t) => theme.fg("accent", t),
    linkUrl: (t) => theme.fg("dim", t),
    code: (t) => theme.fg("accent", t),
    codeBlock: (t) => theme.fg("muted", t),
    codeBlockBorder: (t) => theme.fg("borderMuted", t),
    quote: (t) => theme.fg("muted", t),
    quoteBorder: (t) => theme.fg("borderMuted", t),
    hr: (t) => theme.fg("borderMuted", t),
    listBullet: (t) => theme.fg("accent", t),
    bold: (t) => theme.bold(t),
    italic: (t) => t,
    strikethrough: (t) => theme.fg("dim", t),
    underline: (t) => t,
    highlightCode: (code, lang) => {
      const plain = () => code.split("\n").map((line) => theme.fg("muted", line));
      if (!lang) return plain();
      try {
        const highlighted = highlightCode(code, lang);
        return Array.isArray(highlighted) && highlighted.length > 0 ? highlighted : plain();
      } catch {
        return plain();
      }
    },
  };
}

function finalizePlanBodyLines(
  rawLines: readonly string[],
  bodyWidth: number,
  theme: FooterThemeAdapter,
): string[] {
  const out = rawLines.map((row) => clamp(row.replace(/ +$/, ""), bodyWidth));
  while (out.length > 0 && stripAnsi(out[out.length - 1] ?? "").trim() === "") {
    out.pop();
  }
  return out.length > 0 ? out : [theme.fg("dim", "(empty plan)")];
}

function buildWrappedPlanLines(sanitizedContent: string, bodyWidth: number, theme: FooterThemeAdapter): string[] {
  if (!sanitizedContent.trim()) return [];
  const md = new Markdown(sanitizedContent, 0, 0, buildPlanMarkdownTheme(theme), {
    color: (t) => theme.fg("text", t),
  });
  const rows = md.render(Math.max(1, bodyWidth));
  return rows.length === 1 && rows[0] === "" ? [] : [...rows];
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
  input: PlanPanelInput,
  scrollable: boolean,
  hasOptions: boolean,
  sizeToggleLabel: "compact" | "tall" | undefined,
  safeWidth: number,
  theme: FooterThemeAdapter,
  footerRow: number,
): { readonly line: string; readonly hits: readonly MouseHitBox<string>[] } {
  const mode = input.mode;
  const hasWorkerSwitch = Boolean(input.workerLabel);
  const defaultHandoff = input.defaultHandoffMode ?? "compact";
  const approveItems: ActionHintItem[] =
    mode !== "review"
      ? []
      : hasWorkerSwitch
        ? [
            {
              key: "y/Enter",
              compactKey: "y",
              label: defaultHandoff === "compact" ? "approve (compact→worker)" : "approve (keep→worker)",
              priority: "primary",
            },
            {
              key: "Y",
              label: defaultHandoff === "compact" ? "keep ctx" : "compact ctx",
              priority: "secondary",
            },
            { key: "r", label: "revise", priority: "primary" },
          ]
        : [
            { key: "y/Enter", compactKey: "y", label: "approve", priority: "primary" },
            { key: "r", label: "revise", priority: "primary" },
          ];
  const items: ActionHintItem[] = [
    ...(scrollable
      ? [{ key: "↑↓/PgUp/PgDn", compactKey: "↑↓", label: "scroll", priority: "optional" as const }]
      : []),
    ...(hasOptions ? [{ key: "1-6/Tab", compactKey: "Tab", label: "approach", priority: "primary" as const }] : []),
    ...approveItems,
    { key: "e", label: "export", priority: "secondary" },
    ...(sizeToggleLabel ? [{ key: "Shift+Tab", label: sizeToggleLabel, priority: "secondary" as const }] : []),
    { key: "Esc", label: "close", priority: "primary" },
  ];
  return renderFittedActionHintsWithHits(items, safeWidth, theme, footerRow);
}

function renderPlanOptionRows(
  options: readonly PlanPanelApproachOption[],
  selectedIdx: number,
  startRow: number,
  safeWidth: number,
  theme: FooterThemeAdapter,
): { readonly lines: string[]; readonly hits: MouseHitBox<number>[] } {
  const lines: string[] = [clamp(`  ${theme.bold(theme.fg("accent", "Approaches"))}`, safeWidth)];
  const hits: MouseHitBox<number>[] = [];
  for (let i = 0; i < options.length; i += 1) {
    const opt = options[i]!;
    const selected = i === selectedIdx;
    const cursor = selected ? theme.bold(theme.fg("accent", "›")) : " ";
    const num = theme.fg(selected ? "accent" : "dim", `${i + 1}.`);
    const label = selected ? theme.bold(theme.fg("text", sanitizeInlineText(opt.label))) : theme.fg("text", sanitizeInlineText(opt.label));
    const desc = opt.description ? theme.fg("dim", ` — ${sanitizeInlineText(opt.description)}`) : "";
    const rowIdx = startRow + lines.length;
    lines.push(clamp(`  ${cursor} ${num} ${label}${desc}`, safeWidth));
    hits.push({ row: rowIdx, startX: 0, endX: safeWidth, value: i });
  }
  return { lines, hits };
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

function renderExpandedPlanPanelBody(params: {
  readonly state: PlanReviewPanelState;
  readonly header: string;
  readonly visible: readonly string[];
  readonly scrollable: boolean;
  readonly sizeToggleLabel: "compact" | "tall" | undefined;
  readonly canResize: boolean;
  readonly safeWidth: number;
  readonly theme: FooterThemeAdapter;
  readonly onHitMap?: (map: PlanPanelHitMap) => void;
}): string[] {
  const { state, header, visible, scrollable, sizeToggleLabel, canResize, safeWidth, theme, onHitMap } = params;
  const hasOptions = state.hasApproachOptions;
  const lines: string[] = [header];
  if (state.input.summary) {
    lines.push(clamp(`  ${theme.fg("muted", sanitizeInlineText(state.input.summary))}`, safeWidth));
  }
  const pathPart = theme.fg("dim", sanitizeInlineText(state.input.planPath));
  const workerBadge = state.input.workerLabel
    ? `  ${theme.fg("dim", "·")}  ${theme.fg("accent", `Worker: ${sanitizeInlineText(state.input.workerLabel)}`)}`
    : "";
  lines.push(clamp(`  ${pathPart}${workerBadge}`, safeWidth), "");
  for (const row of visible) lines.push(clamp(`  ${row}`, safeWidth));
  lines.push("");
  let optionHits: MouseHitBox<number>[] | undefined;
  if (hasOptions && state.input.options) {
    const renderedOpts = renderPlanOptionRows(state.input.options, state.snapshot.selectedOptionIdx, lines.length, safeWidth, theme);
    lines.push(...renderedOpts.lines, "");
    optionHits = renderedOpts.hits;
  }
  const hints = renderPlanFooterHintsLine(state.input, scrollable, hasOptions, sizeToggleLabel, safeWidth, theme, lines.length);
  onHitMap?.({ canResize, headerRow: 0, sizeToggleHits: hints.hits, ...(optionHits ? { optionHits } : {}) });
  lines.push(hints.line, renderPanelBottomRule(safeWidth, theme));
  return lines;
}

function formatCompactOptionBadge(state: PlanReviewPanelState, theme: FooterThemeAdapter): string | null {
  if (!state.hasApproachOptions || !state.input.options) return null;
  const opt = state.input.options[state.snapshot.selectedOptionIdx];
  if (!opt) return null;
  return theme.fg("accent", `[${state.snapshot.selectedOptionIdx + 1}/${state.input.options.length}: ${sanitizeInlineText(opt.label)}]`);
}

function renderCompactPlanPanel(params: {
  readonly state: PlanReviewPanelState;
  readonly layout: PlanViewportLayout;
  readonly header: string;
  readonly visible: readonly string[];
  readonly scrollable: boolean;
  readonly sizeToggleLabel: "compact" | "tall" | undefined;
  readonly canResize: boolean;
  readonly safeWidth: number;
  readonly theme: FooterThemeAdapter;
  readonly onHitMap?: (map: PlanPanelHitMap) => void;
}): string[] {
  const { state, layout, header, visible, scrollable, sizeToggleLabel, canResize, safeWidth, theme, onHitMap } = params;
  const badge = formatCompactOptionBadge(state, theme);
  if (layout.maxPanelRows <= 1) {
    const hints = renderPlanFooterHintsLine(state.input, scrollable, state.hasApproachOptions, sizeToggleLabel, safeWidth, theme, 0);
    onHitMap?.({ canResize, headerRow: -1, sizeToggleHits: hints.hits });
    return [badge ? clamp(`${badge} ${hints.line}`, safeWidth) : hints.line];
  }
  const activeOpt = state.hasApproachOptions ? state.input.options?.[state.snapshot.selectedOptionIdx] : undefined;
  const reserveOptLine = activeOpt && layout.maxPanelRows >= 3 ? 1 : 0;
  const trimmedBody = visible.map((row) => clamp(`  ${row}`, safeWidth));
  const optLines = reserveOptLine && activeOpt
    ? [clamp(`  ${theme.bold(theme.fg("accent", "›"))} ${theme.fg("accent", `Approach ${state.snapshot.selectedOptionIdx + 1}/${state.input.options!.length}:`)} ${theme.bold(theme.fg("text", sanitizeInlineText(activeOpt.label)))}`, safeWidth)]
    : [];
  const footerRow = 1 + trimmedBody.length + optLines.length;
  const hints = renderPlanFooterHintsLine(state.input, scrollable, state.hasApproachOptions, sizeToggleLabel, safeWidth, theme, footerRow);
  const footerLine = !reserveOptLine && badge ? clamp(`${badge} ${hints.line}`, safeWidth) : hints.line;
  onHitMap?.({ canResize, headerRow: 0, sizeToggleHits: hints.hits });
  return [header, ...trimmedBody, ...optLines, footerLine];
}

export function renderPlanReviewPanel(
  state: PlanReviewPanelState,
  width: number,
  theme: FooterThemeAdapter,
  options?: PlanPanelRenderOptions,
): string[] {
  const safeWidth = Math.max(0, Math.floor(width));
  if (safeWidth === 0) return [];

  const bodyWidth = Math.max(1, safeWidth - 4);
  const allLines = state.getWrappedLines(bodyWidth, theme, options?.renderBodyLines);
  const hasOptions = state.hasApproachOptions;
  const optionRowsCount = hasOptions ? (state.input.options?.length ?? 0) + 2 : 0;
  const fullChromeRows = (state.input.summary ? 7 : 6) + optionRowsCount;
  const layout = resolvePlanViewportLayout(options?.terminalRows, fullChromeRows);
  const rawViewportRows = state.snapshot.sizeMode === "compact" ? layout.compactViewportRows : layout.expandedViewportRows;
  const compactOptReserve = layout.compactChrome && hasOptions && layout.maxPanelRows >= 3 ? 1 : 0;
  const viewportRows = Math.max(0, rawViewportRows - compactOptReserve);
  const maxScroll = Math.max(0, allLines.length - Math.max(1, viewportRows));
  state.setMaxScroll(maxScroll, Math.max(1, viewportRows));
  const start = state.snapshot.scrollOffset;
  const visible = viewportRows > 0 ? allLines.slice(start, start + viewportRows) : [];
  const scrollable = viewportRows > 0 && maxScroll > 0;
  const sizeToggleLabel = resolveSizeToggleLabel(layout, state.snapshot.sizeMode, allLines.length);
  const canResize = Boolean(sizeToggleLabel);
  const header = renderPanelDivider(buildPlanHeaderTitle(state.input, start, viewportRows, allLines.length), safeWidth, theme);

  if (layout.compactChrome) {
    return renderCompactPlanPanel({
      state, layout, header, visible, scrollable, sizeToggleLabel, canResize, safeWidth, theme, onHitMap: options?.onHitMap,
    });
  }
  return renderExpandedPlanPanelBody({
    state, header, visible, scrollable, sizeToggleLabel, canResize, safeWidth, theme, onHitMap: options?.onHitMap,
  });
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
