import { matchesKey } from "@earendil-works/pi-tui";
import { sanitizeTerminalInlineText } from "../guard/terminal-sanitize.js";
import { measureVisibleWidth, truncateAnsiToWidth } from "./tui-primitives.js";

export interface ActionHintTheme {
  fg(color: string, text: string): string;
  bold(text: string): string;
}

export type ActionHintPriority = "primary" | "secondary" | "optional";

export interface ActionHintItem {
  readonly key: string;
  readonly label?: string;
  readonly compactKey?: string;
  readonly priority?: ActionHintPriority;
}

/**
 * Renders operable keyboard shortcuts with clear visual hierarchy:
 * bold primary text for keycaps, muted for descriptions, dim for separators.
 */
export function formatActionHintItem(item: ActionHintItem, theme: ActionHintTheme): string {
  const key = theme.bold(theme.fg("text", item.key));
  return item.label ? `${key} ${theme.fg("muted", item.label)}` : key;
}

export function formatActionHintItems(items: readonly ActionHintItem[], theme: ActionHintTheme): string {
  const sep = theme.fg("dim", " · ");
  return items.map((item) => formatActionHintItem(item, theme)).join(sep);
}

function measurePlainHintItemsWidth(items: readonly ActionHintItem[], indent: string): number {
  if (items.length === 0) return measureVisibleWidth(indent);
  const plain = items.map((item) => (item.label ? `${item.key} ${item.label}` : item.key)).join(" · ");
  return measureVisibleWidth(`${indent}${plain}`);
}

function compactHintKeys(items: readonly ActionHintItem[], includePrimary: boolean): ActionHintItem[] {
  return items.map((item) => {
    if (!item.compactKey) return item;
    const priority = item.priority ?? "primary";
    if (!includePrimary && priority === "primary") return item;
    return { ...item, key: item.compactKey };
  });
}

function selectFittedActionHints(
  items: readonly ActionHintItem[],
  safeWidth: number,
  indent: string,
): readonly ActionHintItem[] {
  if (measurePlainHintItemsWidth(items, indent) <= safeWidth) return items;

  const nonPrimaryCompact = compactHintKeys(items, false);
  if (measurePlainHintItemsWidth(nonPrimaryCompact, indent) <= safeWidth) return nonPrimaryCompact;

  const withoutOptional = nonPrimaryCompact.filter((item) => item.priority !== "optional");
  if (measurePlainHintItemsWidth(withoutOptional, indent) <= safeWidth) return withoutOptional;

  // Drop secondary hints from right to left so primary actions + Esc survive narrow panes.
  const trimmed = [...withoutOptional];
  for (let i = trimmed.length - 1; i >= 0; i -= 1) {
    if (trimmed[i]?.priority !== "secondary") continue;
    trimmed.splice(i, 1);
    if (measurePlainHintItemsWidth(trimmed, indent) <= safeWidth) return trimmed;
  }

  const primaryCompact = compactHintKeys(trimmed, true);
  return primaryCompact.length > 0 ? primaryCompact : items.slice(-1);
}

export interface TuiMouseEventLike {
  readonly type?: string;
  readonly button?: string;
  readonly x?: number;
  readonly y?: number;
  readonly screenX?: number;
  readonly screenY?: number;
  readonly wheelDelta?: number;
}

export interface TuiMouseResultLike {
  readonly handled?: boolean;
  readonly render?: boolean;
  readonly focus?: boolean;
}

export interface MouseHitBox<T> {
  readonly row: number;
  readonly startX: number;
  readonly endX: number;
  readonly value: T;
}

export function isLeftClick(event: TuiMouseEventLike): boolean {
  return event.type === "click" && event.button === "left";
}

export function isPointerHoverOrPress(event: TuiMouseEventLike): boolean {
  return event.type === "move" || (event.type === "press" && event.button === "left");
}

/**
 * Shared vertical list navigation key handler (`↑↓`, `j`/`k`, `PgUp`/`PgDn`, `Home`/`End`, `g`/`G`).
 * Returns the next item index if `data` matched a navigation key, otherwise `undefined`.
 */
export function resolveListNavigationIndex(
  data: string,
  currentIndex: number,
  total: number,
  pageStep: number,
): number | undefined {
  if (total <= 0) return undefined;
  const step = Math.max(1, Math.floor(pageStep));
  if (matchesKey(data, "up") || data === "k") return (currentIndex - 1 + total) % total;
  if (matchesKey(data, "down") || data === "j") return (currentIndex + 1) % total;
  if (matchesKey(data, "pageUp")) return Math.max(0, currentIndex - step);
  if (matchesKey(data, "pageDown")) return Math.min(total - 1, currentIndex + step);
  if (matchesKey(data, "home") || data === "g") return 0;
  if (matchesKey(data, "end") || data === "G") return total - 1;
  return undefined;
}

export function findMouseHit<T>(
  hits: readonly MouseHitBox<T>[],
  x: number | undefined,
  y: number | undefined,
): T | undefined {
  if (typeof x !== "number" || typeof y !== "number") return undefined;
  for (const hit of hits) {
    if (hit.row === y && x >= hit.startX && x < hit.endX) return hit.value;
  }
  return undefined;
}

export interface PlainRenderComponent {
  render(width: number): string[];
  invalidate(): void;
  dispose?(): void;
}

export function makeLinesComponent(renderFn: (width: number) => string[]): PlainRenderComponent {
  return {
    invalidate() {},
    render(width: number): string[] {
      return renderFn(width);
    },
  };
}

export function makeCachedLinesComponent(
  renderFn: (width: number) => string[],
  getKey?: () => string | number,
  onInvalidate?: () => void,
): PlainRenderComponent {
  let cachedWidth = -1;
  let cachedKey: string | number | undefined;
  let cachedLines: string[] | null = null;
  return {
    invalidate() {
      cachedLines = null;
      onInvalidate?.();
    },
    render(width: number): string[] {
      const key = getKey ? getKey() : undefined;
      if (cachedLines !== null && cachedWidth === width && cachedKey === key) {
        return cachedLines;
      }
      cachedWidth = width;
      cachedKey = key;
      cachedLines = renderFn(width);
      return cachedLines;
    },
  };
}

export interface ToggleableLinesComponentOptions {
  readonly canToggle?: boolean;
  readonly getCacheKey?: (expanded: boolean) => unknown;
}

export function makeToggleableLinesComponent(
  initialExpanded: boolean,
  build: (width: number, expanded: boolean) => string[],
  options?: ToggleableLinesComponentOptions,
): {
  render(width: number): string[];
  invalidate(): void;
  handleMouse(event: TuiMouseEventLike): TuiMouseResultLike | undefined;
} {
  let localExpanded = initialExpanded;
  let cachedWidth = -1;
  let cachedExpanded = localExpanded;
  let cachedKey: unknown;
  let cachedLines: string[] | null = null;
  const canToggle = options?.canToggle !== false;
  return {
    render(width: number): string[] {
      const key = options?.getCacheKey ? options.getCacheKey(localExpanded) : undefined;
      if (cachedLines && cachedWidth === width && cachedExpanded === localExpanded && cachedKey === key) {
        return cachedLines;
      }
      cachedWidth = width;
      cachedExpanded = localExpanded;
      cachedKey = key;
      cachedLines = build(width, localExpanded);
      return cachedLines;
    },
    invalidate(): void {
      cachedLines = null;
    },
    handleMouse(event: TuiMouseEventLike): TuiMouseResultLike | undefined {
      if (!canToggle || !isLeftClick(event)) return undefined;
      localExpanded = !localExpanded;
      cachedLines = null;
      return { handled: true, render: true };
    },
  };
}

/**
 * Renders footer action hints fitted to `maxWidth` and returns exact clickable column
 * hitboxes for each rendered item on `row`.
 */
export function renderFittedActionHintsWithHits(
  items: readonly ActionHintItem[],
  maxWidth: number,
  theme: ActionHintTheme,
  row = 0,
  indent = "  ",
): { readonly line: string; readonly hits: readonly MouseHitBox<string>[] } {
  const safeWidth = clampSafeWidth(maxWidth);
  if (safeWidth === 0 || items.length === 0) return { line: "", hits: [] };
  const chosen = selectFittedActionHints(items, safeWidth, indent);
  const hits: MouseHitBox<string>[] = [];
  let cursorX = measureVisibleWidth(indent);
  const sepW = measureVisibleWidth(" · ");
  for (let i = 0; i < chosen.length; i += 1) {
    if (i > 0) cursorX += sepW;
    const item = chosen[i]!;
    const itemW = measureVisibleWidth(item.label ? `${item.key} ${item.label}` : item.key);
    const startX = cursorX;
    const endX = Math.min(safeWidth, startX + itemW);
    if (startX < safeWidth && endX > startX) {
      hits.push({ row, startX, endX, value: item.key });
    }
    cursorX += itemW;
  }
  const rendered = `${indent}${formatActionHintItems(chosen, theme)}`;
  const line = measureVisibleWidth(rendered) <= safeWidth ? rendered : truncateAnsiToWidth(rendered, safeWidth, "");
  return { line, hits };
}

/**
 * Renders footer action hints fitted to `maxWidth` by compacting keys and dropping
 * optional/secondary hints before clamping. Measures plain widths first to avoid
 * redundant `theme.fg` calls during scroll re-renders.
 */
export function renderFittedActionHints(
  items: readonly ActionHintItem[],
  maxWidth: number,
  theme: ActionHintTheme,
  indent = "  ",
): string {
  const safeWidth = clampSafeWidth(maxWidth);
  if (safeWidth === 0 || items.length === 0) return "";
  const chosen = selectFittedActionHints(items, safeWidth, indent);
  const rendered = `${indent}${formatActionHintItems(chosen, theme)}`;
  return measureVisibleWidth(rendered) <= safeWidth ? rendered : truncateAnsiToWidth(rendered, safeWidth, "");
}

export function resolvePositiveTerminalRows(...candidates: ReadonlyArray<number | undefined>): number | undefined {
  for (const value of candidates) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value);
  }
  return undefined;
}

export interface AdaptivePanelViewportParams {
  readonly terminalRows?: number;
  readonly chromeRows: number;
  readonly ratio: number;
  readonly minRows: number;
  readonly maxRows: number;
  readonly defaultRows: number;
}

/**
 * Computes a bounded body row budget scaled to terminal height while preserving
 * deterministic `defaultRows` when `terminalRows` is omitted.
 */
export function resolveAdaptivePanelViewport(params: AdaptivePanelViewportParams): number {
  const rows = resolvePositiveTerminalRows(params.terminalRows);
  if (rows === undefined) return params.defaultRows;
  const reservedOuter = rows >= 30 ? 8 : rows >= 20 ? 6 : rows >= 12 ? 4 : rows >= 6 ? 2 : 1;
  const availablePanelRows = Math.max(1, rows - reservedOuter);
  const maxBodyRows = Math.max(1, availablePanelRows - params.chromeRows);
  const targetBodyRows = Math.floor(rows * params.ratio) - params.chromeRows;
  const boundedTarget = Math.min(params.maxRows, Math.max(params.minRows, targetBodyRows));
  return Math.min(maxBodyRows, boundedTarget);
}

function computeWindowEnd(total: number, start: number, budget: number): number {
  const slotsAfterTop = Math.max(1, budget - (start > 0 ? 1 : 0));
  const hasBelow = start + slotsAfterTop < total;
  const visibleCount = hasBelow ? Math.max(1, slotsAfterTop - 1) : total - start;
  return Math.min(total, start + visibleCount);
}

function clampStickyWindowStart(total: number, start: number, budget: number): number {
  const maxTailStart = Math.max(0, total - Math.max(1, budget - 1));
  return Math.max(0, Math.min(start, maxTailStart));
}

/**
 * Computes a `[start, end)` slice whose rendered rows plus optional
 * `… above`/`… below` overflow indicators stay within `maxTotalRows`.
 * When `stickyStart` is provided, keeps the existing viewport fixed while
 * `cursor` remains visible (preventing scroll jitter on mouse hover), and
 * slides minimally when `cursor` moves outside the viewport.
 */
export function computeBoundedListWindow(
  total: number,
  cursor: number,
  maxTotalRows: number,
  stickyStart?: number,
): { readonly start: number; readonly end: number } {
  const budget = Math.max(1, Math.floor(maxTotalRows));
  if (total <= budget) return { start: 0, end: total };
  const clampedCursor = Math.max(0, Math.min(total - 1, cursor));
  if (stickyStart !== undefined && Number.isFinite(stickyStart) && budget >= 3) {
    let start = clampStickyWindowStart(total, Math.floor(stickyStart), budget);
    let end = computeWindowEnd(total, start, budget);
    if (clampedCursor < start) {
      start = clampStickyWindowStart(total, clampedCursor, budget);
      end = computeWindowEnd(total, start, budget);
    } else if (clampedCursor >= end) {
      const targetStart = clampedCursor - Math.max(1, budget - 2) + 1;
      start = clampStickyWindowStart(total, targetStart, budget);
      end = computeWindowEnd(total, start, budget);
      while (clampedCursor >= end && start < total - 1) {
        start += 1;
        end = computeWindowEnd(total, start, budget);
      }
    }
    return { start, end };
  }
  const innerSlots = Math.max(1, budget - 2);
  let start = Math.max(0, Math.min(clampedCursor - Math.floor(innerSlots / 2), total - innerSlots));
  const end = computeWindowEnd(total, start, budget);
  const slotsAfterTop = Math.max(1, budget - (start > 0 ? 1 : 0));
  if (end >= total && end - start < slotsAfterTop) {
    start = Math.max(0, end - slotsAfterTop);
  }
  return { start, end };
}

function clampSafeWidth(width: number): number {
  return typeof width === "number" && Number.isFinite(width) && width > 0 ? Math.floor(width) : 0;
}

/**
 * Shared top divider for transient inline TUI panels (` ╌ Title ───`).
 */
export function renderPanelDivider(
  title: string,
  width: number,
  theme: ActionHintTheme,
  tone: "accent" | "warning" = "accent",
): string {
  const safeWidth = clampSafeWidth(width);
  if (safeWidth === 0) return "";
  const left = ` ${theme.fg("dim", "╌")} ${theme.bold(theme.fg(tone, title))} `;
  const fill = Math.max(0, safeWidth - measureVisibleWidth(left));
  const line = `${left}${theme.fg("borderMuted", "─".repeat(fill))}`;
  return measureVisibleWidth(line) <= safeWidth ? line : truncateAnsiToWidth(line, safeWidth, "");
}

/**
 * Shared bottom rule for transient inline TUI panels (` ╌╌╌╌`).
 */
export function renderPanelBottomRule(width: number, theme: ActionHintTheme): string {
  const safeWidth = clampSafeWidth(width);
  if (safeWidth === 0) return "";
  const line = ` ${theme.fg("borderMuted", "╌".repeat(Math.max(0, safeWidth - 2)))}`;
  return measureVisibleWidth(line) <= safeWidth ? line : truncateAnsiToWidth(line, safeWidth, "");
}

/**
 * Shared inset hairline separating `belowEditor` dock widgets from the footer (` ╶───╴ `).
 */
export function renderDockHairline(width: number, theme: ActionHintTheme): string {
  const safeWidth = clampSafeWidth(width);
  if (safeWidth === 0) return "";
  if (safeWidth < 6) return theme.fg("borderMuted", "─".repeat(safeWidth));
  return ` ${theme.fg("borderMuted", `╶${"─".repeat(safeWidth - 4)}╴`)} `;
}

/**
 * Formats a transcript expand cue like "ctrl+o to expand" or "Ctrl+O to expand"
 * into a quiet dim "(ctrl+o to expand)" with normalized lowercase keycap so it
 * never competes visually with transcript content.
 */
export function formatExpandCue(expandHint: string | undefined, theme: ActionHintTheme): string {
  const plain = sanitizeTerminalInlineText(expandHint ?? "");
  if (!plain) return "";
  const spaceIdx = plain.indexOf(" ");
  const normalized =
    spaceIdx <= 0
      ? plain.toLowerCase()
      : `${plain.slice(0, spaceIdx).toLowerCase()} ${plain.slice(spaceIdx + 1)}`;
  return theme.fg("dim", `(${normalized})`);
}
