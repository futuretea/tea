import { matchesKey } from "@earendil-works/pi-tui";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { type FooterThemeAdapter, measureVisibleWidth, truncateAnsiToWidth } from "../tui-primitives.js";
import {
  type ActionHintItem,
  computeBoundedListWindow,
  renderFittedActionHints,
  renderPanelBottomRule,
  renderPanelDivider,
  resolveAdaptivePanelViewport,
  resolveListNavigationIndex,
} from "../action-hint.js";
import type { ExtractedCodeBlock, SessionCodeBlockItem } from "./extract.js";

export {
  type CodeBlockBarHit,
  type CodeBlockCopyBarRenderResult,
  isSameCodeBlockBarHit,
  renderCodeBlockCopyBar,
} from "./bar-render.js";

const DEFAULT_PICKER_LIST_ROWS = 6;
const DEFAULT_PREVIEW_LINES = 8;

function clamp(line: string, width: number): string {
  return measureVisibleWidth(line) <= width ? line : truncateAnsiToWidth(line, width, "");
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
