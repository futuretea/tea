import { matchesKey } from "@earendil-works/pi-tui";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { type FooterThemeAdapter, measureVisibleWidth, truncateAnsiToWidth } from "../tui-primitives.js";
import {
  type ActionHintItem,
  type MouseHitBox,
  computeBoundedListWindow,
  renderFittedActionHints,
  renderPanelBottomRule,
  renderPanelDivider,
  resolveAdaptivePanelViewport,
  resolveListNavigationIndex,
} from "../action-hint.js";
import type { ExtractedCodeBlock, SessionCodeBlockItem } from "./extract.js";

const MAX_INLINE_COPY_BUTTONS = 3;
const DEFAULT_PICKER_LIST_ROWS = 6;
const DEFAULT_PREVIEW_LINES = 8;

export type CodeBlockBarHit =
  | { readonly kind: "top" }
  | { readonly kind: "reply" }
  | { readonly kind: "copy"; readonly index: number }
  | { readonly kind: "more" };

export interface CodeBlockCopyBarRenderResult {
  readonly lines: string[];
  readonly hits: readonly MouseHitBox<CodeBlockBarHit>[];
}

export function isSameCodeBlockBarHit(a: CodeBlockBarHit | undefined, b: CodeBlockBarHit | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  return a.kind !== "copy" || (b.kind === "copy" && a.index === b.index);
}

function clamp(line: string, width: number): string {
  return measureVisibleWidth(line) <= width ? line : truncateAnsiToWidth(line, width, "");
}

function formatReplyCopyButtonPlain(hasCodeBlocks: boolean, copied: boolean): string {
  if (copied) return hasCodeBlocks ? "[copied reply ✓]" : "[copied ✓]";
  return hasCodeBlocks ? "[copy reply]" : "[copy]";
}

function formatBlockButtonPlain(
  block: { readonly lang: string; readonly lineCount: number },
  index: number,
  total: number,
  copied: boolean,
): string {
  if (copied) return total > 1 ? `[copied #${index + 1} ✓]` : "[copied ✓]";
  const lang = block.lang || "code";
  const prefix = total > 1 ? `copy #${index + 1} ` : "copy ";
  return `[${prefix}${lang} · ${block.lineCount}L]`;
}

function styleBarButton(
  plain: string,
  copied: boolean,
  hovered: boolean,
  theme: FooterThemeAdapter,
): string {
  if (copied) return theme.fg("success", plain);
  if (hovered) return theme.fg("text", plain);
  return theme.fg("dim", plain);
}

function countVisibleCopyButtons(
  blocks: ReadonlyArray<{ readonly lang: string; readonly lineCount: number }>,
  safeWidth: number,
  padLen: number,
  copiedIndex: number | undefined,
): number {
  const total = blocks.length;
  const maxDirect = Math.min(total, MAX_INLINE_COPY_BUTTONS);
  const sepW = 2;
  let shown = 0;
  let usedW = padLen;
  for (let i = 0; i < maxDirect; i += 1) {
    const plain = formatBlockButtonPlain(blocks[i]!, i, total, copiedIndex === i);
    const btnW = measureVisibleWidth(plain);
    const remainingAfter = total - (i + 1);
    const moreW = remainingAfter > 0 ? sepW + measureVisibleWidth(`[+${remainingAfter} more…]`) : 0;
    const nextW = usedW + (shown > 0 ? sepW : 0) + btnW;
    if (shown > 0 && nextW + moreW > safeWidth) break;
    usedW = nextW;
    shown = i + 1;
  }
  return shown;
}

function appendBarChip(args: {
  readonly rawPlain: string;
  readonly maxBudget: number;
  readonly cursorX: number;
  readonly safeWidth: number;
  readonly copied: boolean;
  readonly hovered: boolean;
  readonly hit: CodeBlockBarHit;
  readonly theme: FooterThemeAdapter;
  readonly parts: string[];
  readonly hits: MouseHitBox<CodeBlockBarHit>[];
}): number {
  const fitted = measureVisibleWidth(args.rawPlain) <= args.maxBudget
    ? args.rawPlain
    : truncateAnsiToWidth(args.rawPlain, args.maxBudget, "…");
  const w = measureVisibleWidth(fitted);
  args.parts.push(styleBarButton(fitted, args.copied, args.hovered, args.theme));
  if (args.cursorX < args.safeWidth && w > 0) {
    args.hits.push({ row: 0, startX: args.cursorX, endX: Math.min(args.safeWidth, args.cursorX + w), value: args.hit });
  }
  return args.cursorX + w;
}

function appendCopyBlockChips(args: {
  readonly blocks: ReadonlyArray<{ readonly lang: string; readonly lineCount: number }>;
  readonly safeWidth: number;
  readonly cursorX: number;
  readonly hoveredHit?: CodeBlockBarHit;
  readonly copiedIndex?: number;
  readonly theme: FooterThemeAdapter;
  readonly parts: string[];
  readonly hits: MouseHitBox<CodeBlockBarHit>[];
}): void {
  const { blocks, safeWidth, hoveredHit, copiedIndex, theme, parts, hits } = args;
  let cursorX = args.cursorX;
  const total = blocks.length;
  const shown = countVisibleCopyButtons(blocks, safeWidth, cursorX, copiedIndex);
  const hidden = total - shown;
  const morePlain = hidden > 0 ? `[+${hidden} more…]` : "";
  const reservedMoreW = hidden > 0 ? 2 + measureVisibleWidth(morePlain) : 0;

  for (let i = 0; i < shown; i += 1) {
    if (i > 0) {
      parts.push("  ");
      cursorX += 2;
    }
    const copied = copiedIndex === i;
    const hit: CodeBlockBarHit = { kind: "copy", index: i };
    const reserveTail = i === shown - 1 ? reservedMoreW : 0;
    cursorX = appendBarChip({
      rawPlain: formatBlockButtonPlain(blocks[i]!, i, total, copied),
      maxBudget: Math.max(1, safeWidth - cursorX - reserveTail),
      cursorX, safeWidth, copied, hovered: isSameCodeBlockBarHit(hoveredHit, hit), hit, theme, parts, hits,
    });
  }

  if (hidden > 0 && cursorX + 2 < safeWidth) {
    parts.push("  ");
    cursorX += 2;
    const hit: CodeBlockBarHit = { kind: "more" };
    appendBarChip({
      rawPlain: morePlain,
      maxBudget: Math.max(1, safeWidth - cursorX),
      cursorX, safeWidth, copied: false, hovered: isSameCodeBlockBarHit(hoveredHit, hit), hit, theme, parts, hits,
    });
  }
}

interface BarRenderCursor {
  cursorX: number;
  hasChip: boolean;
}

function appendLeadingBarChip(
  state: BarRenderCursor,
  args: {
    readonly rawPlain: string;
    readonly copied: boolean;
    readonly hit: CodeBlockBarHit;
    readonly hoveredHit?: CodeBlockBarHit;
    readonly safeWidth: number;
    readonly theme: FooterThemeAdapter;
    readonly parts: string[];
    readonly hits: MouseHitBox<CodeBlockBarHit>[];
  },
): void {
  if (state.hasChip && state.cursorX + 6 > args.safeWidth) return;
  if (state.hasChip) {
    args.parts.push("  ");
    state.cursorX += 2;
  }
  state.cursorX = appendBarChip({
    rawPlain: args.rawPlain,
    maxBudget: Math.max(1, args.safeWidth - state.cursorX),
    cursorX: state.cursorX,
    safeWidth: args.safeWidth,
    copied: args.copied,
    hovered: isSameCodeBlockBarHit(args.hoveredHit, args.hit),
    hit: args.hit,
    theme: args.theme,
    parts: args.parts,
    hits: args.hits,
  });
  state.hasChip = true;
}

/**
 * Renders a quiet, single-line clickable action bar placed underneath an assistant reply
 * (jump-to-top chip for long replies, full-reply copy chip, and/or copy chips for fenced code blocks).
 */
export function renderCodeBlockCopyBar(params: {
  readonly blocks: ReadonlyArray<{ readonly lang: string; readonly lineCount: number }>;
  readonly width: number;
  readonly outputPad?: number;
  readonly hoveredHit?: CodeBlockBarHit;
  readonly copiedIndex?: number;
  readonly showScrollTop?: boolean;
  readonly showCopyReply?: boolean;
  readonly copiedReply?: boolean;
  readonly theme: FooterThemeAdapter;
}): CodeBlockCopyBarRenderResult {
  const safeWidth = Math.max(0, Math.floor(params.width));
  const showTop = params.showScrollTop === true;
  const showCopyReply = params.showCopyReply === true;
  if (safeWidth === 0 || (!showTop && !showCopyReply && params.blocks.length === 0)) return { lines: [], hits: [] };

  const rawPad = Math.max(0, Math.floor(params.outputPad ?? 1));
  const padLen = safeWidth > rawPad ? rawPad : 0;
  const parts: string[] = [" ".repeat(padLen)];
  const hits: MouseHitBox<CodeBlockBarHit>[] = [];
  const state: BarRenderCursor = { cursorX: padLen, hasChip: false };

  if (showTop) {
    appendLeadingBarChip(state, {
      rawPlain: "[↑ Top]", copied: false, hit: { kind: "top" },
      hoveredHit: params.hoveredHit, safeWidth, theme: params.theme, parts, hits,
    });
  }

  if (showCopyReply) {
    appendLeadingBarChip(state, {
      rawPlain: formatReplyCopyButtonPlain(params.blocks.length > 0, params.copiedReply === true),
      copied: params.copiedReply === true, hit: { kind: "reply" },
      hoveredHit: params.hoveredHit, safeWidth, theme: params.theme, parts, hits,
    });
  }

  if (params.blocks.length > 0 && (!state.hasChip || state.cursorX + 6 <= safeWidth)) {
    if (state.hasChip) {
      parts.push("  ");
      state.cursorX += 2;
    }
    appendCopyBlockChips({
      blocks: params.blocks, safeWidth, cursorX: state.cursorX, hoveredHit: params.hoveredHit, copiedIndex: params.copiedIndex, theme: params.theme, parts, hits,
    });
  }

  return { lines: [clamp(parts.join(""), safeWidth)], hits };
}

export type CodeBlockPickerAction =
  | { readonly kind: "copy_one"; readonly block: SessionCodeBlockItem }
  | { readonly kind: "copy_all"; readonly blocks: readonly SessionCodeBlockItem[] }
  | { readonly kind: "cancel" };

export interface CodeBlockPickerSnapshot {
  readonly title: string;
  readonly blocks: readonly SessionCodeBlockItem[];
  readonly selectedIndex: number;
  readonly selectedBlock: SessionCodeBlockItem | undefined;
}

export interface CodeBlockPickerHitMap {
  readonly rowMap: ReadonlyMap<number, number>;
}

export interface CodeBlockPickerRenderOptions {
  readonly terminalRows?: number;
  readonly windowStart?: number;
  readonly onWindowStart?: (start: number) => void;
  readonly onHitMap?: (map: CodeBlockPickerHitMap) => void;
}

export class CodeBlockPickerState {
  private readonly title: string;
  private readonly blocks: readonly SessionCodeBlockItem[];
  readonly latestBlocks: readonly SessionCodeBlockItem[];
  private selectedIndex = 0;
  private listViewportRows = DEFAULT_PICKER_LIST_ROWS;

  constructor(blocks: readonly SessionCodeBlockItem[], title = "Code Blocks") {
    this.title = title;
    this.blocks = blocks;
    const latest = blocks[0]?.messageIndex;
    this.latestBlocks = blocks.filter((block) => block.messageIndex === latest);
  }

  get snapshot(): CodeBlockPickerSnapshot {
    return {
      title: this.title,
      blocks: this.blocks,
      selectedIndex: this.selectedIndex,
      selectedBlock: this.blocks[this.selectedIndex],
    };
  }

  setListViewportRows(rows: number): void {
    if (Number.isFinite(rows) && rows > 0) this.listViewportRows = Math.floor(rows);
  }

  hoverRow(index: number): boolean {
    if (index < 0 || index >= this.blocks.length || this.selectedIndex === index) return false;
    this.selectedIndex = index;
    return true;
  }

  scrollByDelta(delta: number): boolean {
    if (this.blocks.length === 0 || delta === 0) return false;
    const next = Math.max(0, Math.min(this.blocks.length - 1, this.selectedIndex + (delta > 0 ? 1 : -1)));
    if (next === this.selectedIndex) return false;
    this.selectedIndex = next;
    return true;
  }

  activateRow(index: number): CodeBlockPickerAction | null {
    const picked = this.blocks[index];
    if (!picked) return null;
    this.selectedIndex = index;
    return { kind: "copy_one", block: picked };
  }

  handleInput(data: string): CodeBlockPickerAction | null {
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || data === "q") {
      return { kind: "cancel" };
    }
    if (this.blocks.length === 0) {
      return matchesKey(data, "enter") ? { kind: "cancel" } : null;
    }
    const nav = resolveListNavigationIndex(
      data,
      this.selectedIndex,
      this.blocks.length,
      Math.max(1, this.listViewportRows - 1),
    );
    if (nav !== undefined) {
      this.selectedIndex = nav;
      return null;
    }
    if (/^[1-9]$/.test(data)) {
      const idx = Number(data) - 1;
      const picked = this.blocks[idx];
      if (picked) {
        this.selectedIndex = idx;
        return { kind: "copy_one", block: picked };
      }
      return null;
    }
    if (data === "a" || data === "A") {
      return { kind: "copy_all", blocks: this.latestBlocks };
    }
    if (matchesKey(data, "enter")) {
      const picked = this.blocks[this.selectedIndex];
      return picked ? { kind: "copy_one", block: picked } : null;
    }
    return null;
  }
}

function renderPickerBlockRow(
  block: SessionCodeBlockItem,
  rowIndex: number,
  focused: boolean,
  hasMultipleMessages: boolean,
  width: number,
  theme: FooterThemeAdapter,
): string {
  const cursor = focused ? theme.bold(theme.fg("accent", "›")) : " ";
  const num = rowIndex < 9 ? String(rowIndex + 1) : "·";
  const numStyled = focused ? theme.bold(theme.fg("accent", num)) : theme.fg("dim", num);
  const lang = block.lang || "code";
  const langStyled = focused ? theme.bold(theme.fg("accent", lang)) : theme.fg("text", lang);
  const msgTag = hasMultipleMessages && block.messageIndex > 0 ? theme.fg("dim", ` · -${block.messageIndex}msg`) : "";
  const meta = `${theme.fg("dim", `${block.lineCount}L`)}${msgTag}`;
  const head = ` ${cursor} ${numStyled}  ${langStyled}  ${meta}`;
  if (!block.previewLine) return clamp(head, width);
  const remaining = width - measureVisibleWidth(head) - 2;
  if (remaining < 10) return clamp(head, width);
  const preview = truncateAnsiToWidth(block.previewLine, remaining, "…");
  return clamp(`${head}  ${theme.fg(focused ? "muted" : "dim", preview)}`, width);
}

function renderSelectedBlockPreview(
  block: ExtractedCodeBlock | undefined,
  maxLines: number,
  width: number,
  theme: FooterThemeAdapter,
): string[] {
  if (!block || maxLines <= 0) return [];
  const rule = `  ${theme.fg("borderMuted", "─".repeat(Math.max(1, width - 4)))}`;
  const codeLines = block.code.split("\n");
  const bodyBudget = Math.max(1, maxLines - 1);
  const clipped = codeLines.length > bodyBudget;
  const visibleCount = clipped ? Math.max(1, bodyBudget - 1) : codeLines.length;
  const out: string[] = [clamp(rule, width)];
  for (let i = 0; i < visibleCount; i += 1) {
    const safe = sanitizeTerminalInlineText(codeLines[i] ?? "", { collapseWhitespace: false, trim: false, tabReplacement: "  " });
    out.push(clamp(`  ${theme.fg("muted", safe)}`, width));
  }
  if (clipped) {
    const more = codeLines.length - visibleCount;
    out.push(clamp(`  ${theme.fg("dim", `… ${more} more ${more === 1 ? "line" : "lines"}`)}`, width));
  }
  return out;
}

export function renderCodeBlockPicker(
  state: CodeBlockPickerState,
  width: number,
  theme: FooterThemeAdapter,
  options?: CodeBlockPickerRenderOptions,
): string[] {
  const safeWidth = Math.max(0, Math.floor(width));
  if (safeWidth === 0) return [];
  const snap = state.snapshot;
  const title = snap.blocks.length > 0 ? `${snap.title} (${snap.blocks.length})` : snap.title;
  const lines: string[] = [renderPanelDivider(title, safeWidth, theme), ""];
  const rowMap = new Map<number, number>();

  if (snap.blocks.length === 0) {
    options?.onHitMap?.({ rowMap });
    lines.push(
      clamp(`  ${theme.fg("muted", "No fenced code blocks in recent assistant messages.")}`, safeWidth),
      "",
      renderFittedActionHints([{ key: "Esc", label: "close", priority: "primary" }], safeWidth, theme),
      renderPanelBottomRule(safeWidth, theme),
    );
    return lines;
  }

  const totalBodyBudget = resolveAdaptivePanelViewport({
    terminalRows: options?.terminalRows,
    chromeRows: 5,
    ratio: 0.65,
    minRows: 4,
    maxRows: 24,
    defaultRows: DEFAULT_PICKER_LIST_ROWS + DEFAULT_PREVIEW_LINES,
  });
  const preferredList = totalBodyBudget <= 3 ? totalBodyBudget : Math.max(3, Math.floor(totalBodyBudget * 0.45));
  const listMax = Math.max(1, Math.min(snap.blocks.length, totalBodyBudget, preferredList));
  const previewMax = Math.max(0, totalBodyBudget - listMax);
  state.setListViewportRows(listMax);

  const latestCount = state.latestBlocks.length;
  const hasMultipleMessages = latestCount < snap.blocks.length;
  const win = computeBoundedListWindow(snap.blocks.length, snap.selectedIndex, listMax, options?.windowStart);
  options?.onWindowStart?.(win.start);
  if (win.start > 0) lines.push(clamp(`  ${theme.fg("dim", `… ${win.start} above`)}`, safeWidth));
  for (let i = win.start; i < win.end; i += 1) {
    rowMap.set(lines.length, i);
    lines.push(renderPickerBlockRow(snap.blocks[i]!, i, i === snap.selectedIndex, hasMultipleMessages, safeWidth, theme));
  }
  if (win.end < snap.blocks.length) {
    lines.push(clamp(`  ${theme.fg("dim", `… ${snap.blocks.length - win.end} below`)}`, safeWidth));
  }
  options?.onHitMap?.({ rowMap });

  if (previewMax >= 2) {
    lines.push(...renderSelectedBlockPreview(snap.selectedBlock, previewMax, safeWidth, theme));
  }

  const maxKey = Math.min(9, snap.blocks.length);
  const batchLabel = hasMultipleMessages ? `copy latest (${latestCount})` : `copy all (${latestCount})`;
  const hints: ActionHintItem[] = [
    { key: "↑↓", label: "move", priority: "optional" },
    ...(maxKey > 1 ? [
      { key: `1-${maxKey}`, label: "copy", priority: "optional" as const },
      { key: "a", label: batchLabel, priority: "secondary" as const },
    ] : []),
    { key: "Enter", label: "copy selected", priority: "primary" },
    { key: "Esc", label: "close", priority: "primary" },
  ];
  lines.push("", renderFittedActionHints(hints, safeWidth, theme), renderPanelBottomRule(safeWidth, theme));
  return lines;
}
