import { type Color, colorToOklch, mixColors, parseColor, rgbColor, sliceByColumn, styleText } from "@earendil-works/pi-tui";
import type { EffectsDisplayMode, SubagentEffort } from "../config-schema.js";
import { sanitizeTerminalInlineText } from "../guard/terminal-sanitize.js";
import { alignRow } from "./row-layout.js";
import {
  type ActionHintItem, type MouseHitBox, computeBoundedListWindow,
  renderFittedActionHints, renderPanelBottomRule, renderPanelDivider, resolveAdaptivePanelViewport,
} from "./action-hint.js";
import { type FooterThemeAdapter, type FooterThemeColor, measureVisibleWidth, truncateAnsiToWidth } from "./tui-primitives.js";
import type { GroupedModelPickerState, ModelPickerEffortSnapshot, ModelPickerRow, ModelPickerTab } from "./model-picker-state.js";

const MAX_PICKER_ROWS = 12;
export const EFFORT_SHIMMER_FRAME_MS = 60;
export const EFFORT_PULSE_DURATION_MS = 320;
const TRUECOLOR_FG_RE = /\x1b\[38;2;(\d+);(\d+);(\d+)m/;

export const EFFORT_TIER_GLYPHS: Readonly<Record<SubagentEffort, string>> = {
  off: "·", minimal: "◌", low: "○", medium: "◐", high: "●", xhigh: "◉", max: "✦",
};
export const EFFORT_TIER_DESCRIPTIONS: Readonly<Record<SubagentEffort, string>> = {
  off: "reasoning off", minimal: "minimal thinking", low: "fast & concise", medium: "balanced",
  high: "deep reasoning", xhigh: "extended reasoning", max: "maximum reasoning",
};

const RAINBOW_DARK = ["#ff6b6b", "#ffa94d", "#ffd43b", "#69db7c", "#4dabf7", "#9775fa", "#f783ac"].map(parseColor);
const RAINBOW_LIGHT = ["#dc2626", "#d97706", "#a16207", "#15803d", "#1d4ed8", "#6d28d9", "#be185d"].map(parseColor);
const HIGH_DARK = ["#f4be6a", "#f5a25d", "#ffd466", "#f4be6a", "#f39d70"].map(parseColor);
const HIGH_LIGHT = ["#b45309", "#c2410c", "#a16207", "#b45309", "#d97706"].map(parseColor);
const GLIMMER_DARK = parseColor("#fff9eb");
const GLIMMER_LIGHT = parseColor("#111827");
const TIER_DARK: Readonly<Record<SubagentEffort, Color>> = {
  off: parseColor("#6b7280"), minimal: parseColor("#8fa1ab"), low: parseColor("#6ec6d8"),
  medium: parseColor("#63d6b6"), high: parseColor("#f4be6a"), xhigh: parseColor("#f58a5b"), max: parseColor("#f783ac"),
};
const TIER_LIGHT: Readonly<Record<SubagentEffort, Color>> = {
  off: parseColor("#6b7280"), minimal: parseColor("#5b6f7f"), low: parseColor("#0e7490"),
  medium: parseColor("#007a64"), high: parseColor("#b45309"), xhigh: parseColor("#c2410c"), max: parseColor("#be185d"),
};
const FALLBACK_RAINBOW: readonly FooterThemeColor[] = ["error", "warning", "success", "accent"];

export type ModelPickerTabHit = { readonly kind: "group"; readonly index: number } | { readonly kind: "prev" } | { readonly kind: "next" };
export type EffortSliderHit = { readonly kind: "prev" } | { readonly kind: "next" } | { readonly kind: "level"; readonly level: SubagentEffort };
export interface EffortSliderRenderResult { readonly line: string; readonly hits: readonly MouseHitBox<EffortSliderHit>[]; }
export interface ModelPickerHitMap {
  readonly tabHits: readonly MouseHitBox<ModelPickerTabHit>[];
  readonly rowMap: ReadonlyMap<number, number>;
  readonly effortHits?: readonly MouseHitBox<EffortSliderHit>[];
}
export interface ModelPickerRenderOptions {
  readonly terminalRows?: number;
  readonly hoveredTab?: ModelPickerTabHit;
  readonly hoveredEffort?: EffortSliderHit;
  readonly effectsMode?: EffectsDisplayMode;
  readonly nowMs?: number;
  readonly windowStart?: number;
  readonly onWindowStart?: (start: number) => void;
  readonly onHitMap?: (map: ModelPickerHitMap) => void;
}

function clamp(line: string, width: number): string {
  return measureVisibleWidth(line) <= width ? line : truncateAnsiToWidth(line, width, "");
}

function isSameTabHit(a: ModelPickerTabHit | undefined, b: ModelPickerTabHit): boolean {
  if (!a || a.kind !== b.kind) return false;
  return a.kind !== "group" || (b.kind === "group" && a.index === b.index);
}

function formatTabChipPlain(tab: ModelPickerTab, active: boolean): string {
  const safeName = sanitizeTerminalInlineText(tab.name);
  const core = `${tab.isCustom ? "★ " : ""}${safeName} (${tab.count})`;
  return active ? `[${core}]` : core;
}

function styleTabChip(
  tab: ModelPickerTab,
  plain: string,
  active: boolean,
  hovered: boolean,
  theme: FooterThemeAdapter,
): string {
  if (active) return theme.bold(theme.fg(tab.isCustom ? "warning" : "accent", plain));
  if (hovered) return theme.fg("text", plain);
  return theme.fg("dim", plain);
}

function computeVisibleTabRange(widths: readonly number[], activeIndex: number, maxWidth: number): { readonly start: number; readonly end: number } {
  const total = widths.length;
  if (total === 0) return { start: 0, end: 0 };
  const sumRange = (s: number, e: number): number => {
    let w = (s > 0 ? 2 : 0) + (e < total ? 2 : 0);
    for (let i = s; i < e; i += 1) w += (widths[i] ?? 0) + (i > s ? 2 : 0);
    return w;
  };
  let start = Math.max(0, Math.min(total - 1, activeIndex));
  let end = start + 1;
  while (true) {
    let grew = false;
    if (end < total && sumRange(start, end + 1) <= maxWidth) { end += 1; grew = true; }
    if (start > 0 && sumRange(start - 1, end) <= maxWidth) { start -= 1; grew = true; }
    if (!grew) break;
  }
  return { start, end };
}

function renderGroupTabBar(
  groups: readonly ModelPickerTab[], activeIndex: number, hoveredTab: ModelPickerTabHit | undefined,
  width: number, theme: FooterThemeAdapter, tabRow: number,
): { readonly line?: string; readonly tabHits: readonly MouseHitBox<ModelPickerTabHit>[] } {
  if (groups.length === 0) return { tabHits: [] };
  const plains = groups.map((g, idx) => formatTabChipPlain(g, idx === activeIndex));
  const { start, end } = computeVisibleTabRange(plains.map(measureVisibleWidth), activeIndex, Math.max(1, width - 2));
  const hasPrev = start > 0;
  const hasNext = end < groups.length;
  const tabHits: MouseHitBox<ModelPickerTabHit>[] = [];
  const parts: string[] = [];
  let cursorX = 2;

  if (hasPrev) {
    const hit: ModelPickerTabHit = { kind: "prev" };
    parts.push(theme.fg(isSameTabHit(hoveredTab, hit) ? "text" : "muted", "‹"), " ");
    if (cursorX < width) tabHits.push({ row: tabRow, startX: cursorX, endX: Math.min(width, cursorX + 1), value: hit });
    cursorX += 2;
  }

  for (let i = start; i < end; i += 1) {
    if (i > start) { parts.push("  "); cursorX += 2; }
    const hit: ModelPickerTabHit = { kind: "group", index: i };
    const maxChipBudget = Math.max(1, width - cursorX - (hasNext ? 2 : 0));
    const rawPlain = plains[i]!;
    const fittedPlain = measureVisibleWidth(rawPlain) <= maxChipBudget ? rawPlain : truncateAnsiToWidth(rawPlain, maxChipBudget, "…");
    const chipWidth = measureVisibleWidth(fittedPlain);
    parts.push(styleTabChip(groups[i]!, fittedPlain, i === activeIndex, isSameTabHit(hoveredTab, hit), theme));
    if (cursorX < width && chipWidth > 0) tabHits.push({ row: tabRow, startX: cursorX, endX: Math.min(width, cursorX + chipWidth), value: hit });
    cursorX += chipWidth;
  }

  if (hasNext && cursorX + 1 < width) {
    const hit: ModelPickerTabHit = { kind: "next" };
    parts.push(" ", theme.fg(isSameTabHit(hoveredTab, hit) ? "text" : "muted", "›"));
    tabHits.push({ row: tabRow, startX: cursorX + 1, endX: Math.min(width, cursorX + 2), value: hit });
  }
  return { line: clamp(`  ${parts.join("")}`, width), tabHits };
}

function fitModelLabel(label: string, budget: number): string {
  const width = measureVisibleWidth(label);
  if (width <= budget) return label;
  // Keep both the provider and the release suffix without splitting wide characters.
  const tail = Math.floor((budget - 1) / 2);
  return truncateAnsiToWidth(label, budget, "…" + sliceByColumn(label, width - tail, tail, true));
}

function renderModelRow(
  row: Extract<ModelPickerRow, { kind: "model" }>, focused: boolean, currentRef: string | undefined,
  defaultRef: string | undefined, width: number, theme: FooterThemeAdapter,
): string {
  const cursor = focused ? theme.bold(theme.fg("accent", "›")) : " ";
  const refLower = row.item.ref.toLowerCase();
  const isCurrent = refLower === currentRef?.toLowerCase();
  const isDefault = refLower === defaultRef?.toLowerCase();
  const dot = isCurrent ? theme.fg("success", "●") : theme.fg("dim", "·");
  const rawLabel = row.groupName.toLowerCase() === row.item.provider.toLowerCase() ? row.item.id : row.item.ref;
  const prefix = ` ${cursor} ${dot} `;
  const space = width - measureVisibleWidth(prefix);
  if (space <= 0) return clamp(prefix, width);

  const badges: string[] = [];
  if (isCurrent) badges.push(theme.fg("success", "current"));
  if (isDefault) badges.push(theme.fg("muted", "default"));
  const right = width >= 60 ? badges.join(theme.fg("dim", " · ")) : "";
  const budget = space - (right ? measureVisibleWidth(right) + 2 : 0);
  const label = fitModelLabel(sanitizeTerminalInlineText(rawLabel), budget);
  const styled = focused ? theme.bold(theme.fg("accent", label)) : theme.fg("text", label);
  const name = sanitizeTerminalInlineText(row.item.name ?? "");
  const showName = name && measureVisibleWidth(label + name) + 3 <= budget
    && name.toLowerCase() !== sanitizeTerminalInlineText(row.item.id).toLowerCase();
  const left = prefix + styled + (showName ? theme.fg("dim", ` (${name})`) : "");
  return alignRow(left, right, width);
}

function renderPickerRow(
  row: ModelPickerRow, focused: boolean, currentRef: string | undefined,
  defaultRef: string | undefined, width: number, theme: FooterThemeAdapter,
): string {
  if (row.kind === "clear") {
    const cursor = focused ? theme.bold(theme.fg("accent", "›")) : " ";
    return clamp(` ${cursor} ${theme.fg(focused ? "accent" : "muted", sanitizeTerminalInlineText(row.label))}`, width);
  }
  if (row.kind === "group") {
    const icon = row.isCustom ? "★" : "▾";
    return clamp(`  ${theme.bold(theme.fg(row.isCustom ? "warning" : "accent", `${icon} ${sanitizeTerminalInlineText(row.name)}`))} ${theme.fg("dim", `(${row.count})`)}`, width);
  }
  return renderModelRow(row, focused, currentRef, defaultRef, width, theme);
}

export function isEffortShimmerTier(level: SubagentEffort | undefined): boolean {
  return level === "high" || level === "xhigh" || level === "max";
}

export function isEffortPulseActive(pulseStartedAtMs: number | undefined, nowMs: number): boolean {
  return pulseStartedAtMs !== undefined && nowMs >= pulseStartedAtMs && nowMs - pulseStartedAtMs < EFFORT_PULSE_DURATION_MS;
}

export function getEffortAnimationNextDelayMs(
  effort: ModelPickerEffortSnapshot | undefined,
  effectsMode: EffectsDisplayMode,
  nowMs: number,
): number | null {
  if (!effort || effectsMode === "off" || !effort.adjustable || !effort.selected || effort.untouched) return null;
  if (isEffortShimmerTier(effort.selected)) return EFFORT_SHIMMER_FRAME_MS;
  if (isEffortPulseActive(effort.pulseStartedAtMs, nowMs)) {
    const remaining = effort.pulseStartedAtMs! + EFFORT_PULSE_DURATION_MS - nowMs;
    return Math.min(EFFORT_SHIMMER_FRAME_MS, Math.max(16, remaining));
  }
  return null;
}

function isSameEffortHit(a: EffortSliderHit | undefined, b: EffortSliderHit): boolean {
  if (!a || a.kind !== b.kind) return false;
  return a.kind !== "level" || (b.kind === "level" && a.level === b.level);
}

function detectEffortThemeMode(theme: FooterThemeAdapter): { readonly truecolor: boolean; readonly isLight: boolean } {
  const accentMatch = TRUECOLOR_FG_RE.exec(theme.getFgAnsi?.("accent") ?? theme.fg("accent", "x"));
  if (!accentMatch?.[1] || !accentMatch[2] || !accentMatch[3]) {
    return { truecolor: false, isLight: theme.appearance === "light" };
  }
  const accent = rgbColor(Number(accentMatch[1]), Number(accentMatch[2]), Number(accentMatch[3]));
  const textMatch = TRUECOLOR_FG_RE.exec(theme.getFgAnsi?.("text") ?? theme.fg("text", "x"));
  const textColor = textMatch?.[1] && textMatch[2] && textMatch[3]
    ? rgbColor(Number(textMatch[1]), Number(textMatch[2]), Number(textMatch[3]))
    : accent;
  const isLight = theme.appearance === "light" || (theme.appearance !== "dark" && colorToOklch(textColor).l < 0.55);
  return { truecolor: true, isLight };
}

function sampleCyclicPalette(palette: readonly Color[], indexFloat: number): Color {
  const len = palette.length;
  const wrapped = ((indexFloat % len) + len) % len;
  const lo = Math.floor(wrapped);
  const hi = (lo + 1) % len;
  return mixColors(palette[lo]!, palette[hi]!, wrapped - lo, "oklch");
}

function styleStaticEffortChar(ch: string, level: SubagentEffort, theme: FooterThemeAdapter): string {
  if (level === "off") return theme.fg("dim", ch);
  if (level === "minimal") return theme.fg("muted", ch);
  if (level === "low" || level === "medium") return theme.fg("accent", ch);
  return theme.bold(theme.fg("warning", ch));
}

interface EffortWaveCtx {
  readonly totalLength: number;
  readonly level: SubagentEffort;
  readonly effectsMode: EffectsDisplayMode;
  readonly untouched: boolean;
  readonly phase: number;
  readonly pulseRatio: number;
  readonly theme: FooterThemeAdapter;
  readonly truecolor: boolean;
  readonly isLight: boolean;
}

const SHIMMER_SPEED: Readonly<Record<"high" | "xhigh" | "max", number>> = { high: 0.85, xhigh: 1.15, max: 1.4 };
const SHIMMER_SHIFT: Readonly<Record<"high" | "xhigh" | "max", number>> = { high: 0.14, xhigh: 0.28, max: 0.45 };

function resolveShimmerFallbackColor(level: "high" | "xhigh" | "max", pos: number, phase: number): FooterThemeColor {
  if (level === "high") return "warning";
  return FALLBACK_RAINBOW[(pos + Math.floor(phase / 2)) % FALLBACK_RAINBOW.length]!;
}

function resolveShimmerPalette(level: "high" | "xhigh" | "max", isLight: boolean): readonly Color[] {
  if (level === "high") return isLight ? HIGH_LIGHT : HIGH_DARK;
  return isLight ? RAINBOW_LIGHT : RAINBOW_DARK;
}

function styleShimmerChar(ch: string, pos: number, ctx: EffortWaveCtx): string {
  const { totalLength, effectsMode, phase, pulseRatio, theme, truecolor, isLight } = ctx;
  const level = ctx.level as "high" | "xhigh" | "max";
  const span = Math.max(8, totalLength + 6);
  const dist = Math.abs(pos - (((phase * SHIMMER_SPEED[level]) % span) - 3));
  const glimmer = dist < 1.6 ? Math.max(0, 1 - dist / 1.6) * (effectsMode === "subtle" ? 0.45 : 0.82) : 0;
  const boost = Math.min(1, glimmer + pulseRatio * 0.65);
  if (!truecolor) {
    const colored = theme.fg(resolveShimmerFallbackColor(level, pos, phase), ch);
    return level === "max" || dist < 1.5 || pulseRatio > 0.35 ? theme.bold(colored) : colored;
  }
  const base = sampleCyclicPalette(resolveShimmerPalette(level, isLight), pos * 0.7 + phase * SHIMMER_SHIFT[level]);
  const fg = boost > 0.01 ? mixColors(base, isLight ? GLIMMER_LIGHT : GLIMMER_DARK, boost, "oklch") : base;
  return styleText(ch, { fg, bold: level === "max" || boost > 0.35 }, "truecolor");
}

function styleEffortGlyphChar(ch: string, pos: number, ctx: EffortWaveCtx): string {
  if (ch === " ") return ch;
  if (ctx.untouched) return ctx.theme.fg("muted", ch);
  if (ctx.effectsMode === "off") return styleStaticEffortChar(ch, ctx.level, ctx.theme);
  if (isEffortShimmerTier(ctx.level)) return styleShimmerChar(ch, pos, ctx);
  if (ctx.level === "off") return ctx.theme.fg(ctx.pulseRatio > 0.3 ? "muted" : "dim", ch);
  if (!ctx.truecolor) {
    const colored = ctx.theme.fg(ctx.level === "minimal" ? "muted" : "accent", ch);
    return ctx.pulseRatio > 0.35 ? ctx.theme.bold(colored) : colored;
  }
  const base = (ctx.isLight ? TIER_LIGHT : TIER_DARK)[ctx.level];
  const mixAmt = ctx.pulseRatio * (ctx.effectsMode === "subtle" ? 0.4 : 0.75);
  const fg = mixAmt > 0.01 ? mixColors(base, ctx.isLight ? GLIMMER_LIGHT : GLIMMER_DARK, mixAmt, "oklch") : base;
  return styleText(ch, { fg, bold: ctx.pulseRatio > 0.35 }, "truecolor");
}

function renderEffortArrow(
  glyph: "‹" | "›",
  enabled: boolean,
  hovered: boolean,
  pulsed: boolean,
  theme: FooterThemeAdapter,
): string {
  if (!enabled) return theme.fg("dim", glyph);
  if (pulsed) return theme.bold(theme.fg("accent", glyph));
  return theme.fg(hovered ? "accent" : "text", glyph);
}

function renderEffortStopsAndBadge(params: {
  readonly available: readonly SubagentEffort[];
  readonly selectedIdx: number;
  readonly badgePlain: string;
  readonly row: number;
  readonly safeWidth: number;
  readonly startX: number;
  readonly hoveredHit?: EffortSliderHit;
  readonly ctx: EffortWaveCtx;
}): { readonly text: string; readonly hits: readonly MouseHitBox<EffortSliderHit>[]; readonly endX: number } {
  const { available, selectedIdx, badgePlain, row, safeWidth, hoveredHit, ctx } = params;
  const hasOffStop = available[0] === "off";
  const parts: string[] = [];
  const hits: MouseHitBox<EffortSliderHit>[] = [];
  let cursorX = params.startX;
  let wavePos = 0;

  for (let i = 0; i < available.length; i += 1) {
    const stopLevel = available[i]!;
    const hit: EffortSliderHit = { kind: "level", level: stopLevel };
    const hovered = isSameEffortHit(hoveredHit, hit);
    const isOffZero = hasOffStop && i === 0;
    const isFilled = ctx.level !== "off" && i <= selectedIdx && !isOffZero;
    if (isFilled) {
      parts.push(styleEffortGlyphChar("▌", wavePos, ctx));
      wavePos += 1;
    } else if (isOffZero) {
      parts.push(ctx.theme.fg(hovered ? "text" : ctx.level === "off" ? "muted" : "dim", "·"));
    } else {
      parts.push(ctx.theme.fg(hovered ? "muted" : "dim", "░"));
    }
    if (cursorX < safeWidth) hits.push({ row, startX: cursorX, endX: cursorX + 1, value: hit });
    cursorX += 1;
  }

  parts.push(" ");
  wavePos += 1;
  cursorX += 1;
  for (const ch of badgePlain) {
    parts.push(styleEffortGlyphChar(ch, wavePos, ctx));
    wavePos += 1;
    cursorX += 1;
  }
  return { text: parts.join(""), hits, endX: cursorX };
}

function buildEffortWaveCtx(params: {
  readonly effort: ModelPickerEffortSnapshot;
  readonly level: SubagentEffort;
  readonly selectedIdx: number;
  readonly badgePlain: string;
  readonly theme: FooterThemeAdapter;
  readonly effectsMode: EffectsDisplayMode;
  readonly nowMs: number;
}): { readonly ctx: EffortWaveCtx; readonly pulseActive: boolean } {
  const { effort, level, selectedIdx, badgePlain, theme, effectsMode, nowMs } = params;
  const pulseActive = effectsMode !== "off" && isEffortPulseActive(effort.pulseStartedAtMs, nowMs);
  const pulseRatio = pulseActive ? 1 - (nowMs - effort.pulseStartedAtMs!) / EFFORT_PULSE_DURATION_MS : 0;
  const hasOff = effort.available[0] === "off";
  const filledCount = level === "off" ? 0 : hasOff ? selectedIdx : selectedIdx + 1;
  return {
    pulseActive,
    ctx: {
      totalLength: filledCount + 1 + badgePlain.length,
      level, effectsMode, untouched: effort.untouched,
      phase: Math.floor(nowMs / EFFORT_SHIMMER_FRAME_MS), pulseRatio, theme,
      ...detectEffortThemeMode(theme),
    },
  };
}

function appendEffortArrowHit(
  hits: MouseHitBox<EffortSliderHit>[], enabled: boolean, row: number, col: number, safeWidth: number, hit: EffortSliderHit,
): void {
  if (enabled && col < safeWidth) hits.push({ row, startX: col, endX: col + 1, value: hit });
}

export function renderEffortSliderLine(params: {
  readonly effort: ModelPickerEffortSnapshot;
  readonly width: number;
  readonly row: number;
  readonly theme: FooterThemeAdapter;
  readonly effectsMode?: EffectsDisplayMode;
  readonly nowMs?: number;
  readonly hoveredHit?: EffortSliderHit;
}): EffortSliderRenderResult {
  const { effort, width, row, theme, hoveredHit } = params;
  const safeWidth = Math.max(0, Math.floor(width));
  if (safeWidth === 0) return { line: "", hits: [] };

  const pad = safeWidth >= 44 ? "  " : " ";
  const labelStyled = `  ${theme.fg("muted", "Effort")}${pad}`;
  if (!effort.adjustable || !effort.selected) {
    return { line: clamp(`${labelStyled}${theme.fg("dim", `· ${sanitizeTerminalInlineText(effort.fixedLabel ?? "fixed")}`)}`, safeWidth), hits: [] };
  }

  const level = effort.selected;
  const selectedIdx = Math.max(0, effort.available.indexOf(level));
  const badgePlain = `${EFFORT_TIER_GLYPHS[level]} ${level}`;
  const effectsMode: EffectsDisplayMode = effort.untouched ? "off" : (params.effectsMode ?? "power");
  const { ctx, pulseActive } = buildEffortWaveCtx({
    effort, level, selectedIdx, badgePlain, theme, effectsMode, nowMs: params.nowMs ?? 0,
  });

  const hits: MouseHitBox<EffortSliderHit>[] = [];
  const startX = 8 + pad.length;
  const canPrev = selectedIdx > 0;
  const prevHit: EffortSliderHit = { kind: "prev" };
  const prevGlyph = renderEffortArrow("‹", canPrev, isSameEffortHit(hoveredHit, prevHit), pulseActive && effort.pulseDirection === -1, theme);
  appendEffortArrowHit(hits, canPrev, row, startX, safeWidth, prevHit);

  const mid = renderEffortStopsAndBadge({
    available: effort.available, selectedIdx, badgePlain, row, safeWidth, startX: startX + 2, hoveredHit, ctx,
  });
  hits.push(...mid.hits);

  const canNext = selectedIdx < effort.available.length - 1;
  const nextHit: EffortSliderHit = { kind: "next" };
  const nextGlyph = renderEffortArrow("›", canNext, isSameEffortHit(hoveredHit, nextHit), pulseActive && effort.pulseDirection === 1, theme);
  appendEffortArrowHit(hits, canNext, row, mid.endX + 1, safeWidth, nextHit);

  const left = `${labelStyled}${prevGlyph} ${mid.text} ${nextGlyph}`;
  const rightRaw = effort.untouched ? "keep current · ←→ to change" : EFFORT_TIER_DESCRIPTIONS[level];
  const right = safeWidth >= 56 && measureVisibleWidth(left) + rightRaw.length + 2 <= safeWidth ? theme.fg("dim", rightRaw) : "";
  return { line: clamp(right ? alignRow(left, right, safeWidth) : left, safeWidth), hits };
}

function buildModelPickerHints(snap: GroupedModelPickerState["snapshot"]): ActionHintItem[] {
  const hasEffort = snap.effort !== undefined;
  return [
    { key: "↑↓", label: "move", priority: "optional" },
    ...(snap.groups.length > 1
      ? [hasEffort
          ? { key: "Tab", label: "group", priority: "secondary" as const }
          : { key: "←→/Tab", compactKey: "Tab", label: "group", priority: "secondary" as const }]
      : []),
    ...(hasEffort ? [{ key: "←→", label: "effort", priority: "secondary" as const }] : []),
    ...(snap.canRefresh ? [{ key: "Ctrl+R", label: "refresh", priority: "secondary" as const }] : []),
    ...(snap.query.length > 0 ? [{ key: "Ctrl+U", label: "clear", priority: "optional" as const }] : []),
    { key: "Enter", label: "select", priority: "primary" },
    { key: "Esc", label: "cancel", priority: "primary" },
  ];
}

function renderPickerBodyLines(
  snap: GroupedModelPickerState["snapshot"], maxPickerRows: number, safeWidth: number,
  theme: FooterThemeAdapter, baseRow: number, options?: ModelPickerRenderOptions,
): { readonly lines: string[]; readonly rowMap: ReadonlyMap<number, number> } {
  const rowMap = new Map<number, number>();
  if (snap.rows.length === 0) return { lines: [clamp(`  ${theme.fg("muted", "No matching models.")}`, safeWidth)], rowMap };
  const win = computeBoundedListWindow(snap.rows.length, Math.max(0, snap.selectedRowIndex), maxPickerRows, options?.windowStart);
  options?.onWindowStart?.(win.start);
  const out: string[] = [];
  if (win.start > 0) out.push(clamp(`  ${theme.fg("dim", `… ${win.start} above`)}`, safeWidth));
  for (let i = win.start; i < win.end; i += 1) {
    const row = snap.rows[i]!;
    if (row.kind !== "group") rowMap.set(baseRow + out.length, i);
    out.push(renderPickerRow(row, i === snap.selectedRowIndex, snap.currentModelRef, snap.defaultModelRef, safeWidth, theme));
  }
  if (win.end < snap.rows.length) out.push(clamp(`  ${theme.fg("dim", `… ${snap.rows.length - win.end} below`)}`, safeWidth));
  return { lines: out, rowMap };
}

export function renderGroupedModelPicker(
  state: GroupedModelPickerState,
  width: number,
  theme: FooterThemeAdapter,
  options?: ModelPickerRenderOptions,
): string[] {
  const safeWidth = Math.max(0, Math.floor(width));
  if (safeWidth === 0) return [];
  const snap = state.snapshot;
  const maxPickerRows = resolveAdaptivePanelViewport({
    terminalRows: options?.terminalRows,
    chromeRows: (snap.groups.length > 0 ? 7 : 6) + (snap.effort ? 1 : 0),
    ratio: 0.65,
    minRows: 5,
    maxRows: 28,
    defaultRows: MAX_PICKER_ROWS,
  });
  state.setPageStep(Math.max(1, maxPickerRows - 2));
  const countTag =
    snap.query.trim().length > 0 ? ` (${snap.matchingModels}/${snap.totalModels})` : ` (${snap.totalModels})`;
  const safeQuery = sanitizeTerminalInlineText(snap.query);
  const searchLine = safeQuery
    ? `  ${theme.fg("muted", "Filter:")} ${theme.fg("text", safeQuery)}${theme.fg("accent", "▏")}`
    : `  ${theme.fg("dim", "Filter: type to search models or groups…")}`;
  const safeStatus = snap.statusMessage ? sanitizeTerminalInlineText(snap.statusMessage) : "";
  const headerLine = safeStatus
    ? clamp(alignRow(searchLine, `${theme.fg("dim", safeStatus)} `, safeWidth), safeWidth)
    : clamp(searchLine, safeWidth);

  const lines: string[] = [renderPanelDivider(`${sanitizeTerminalInlineText(snap.title)}${countTag}`, safeWidth, theme), headerLine];
  const tabs = renderGroupTabBar(snap.groups, snap.activeGroupIndex, options?.hoveredTab, safeWidth, theme, lines.length);
  if (tabs.line !== undefined) lines.push(tabs.line);
  lines.push("");

  const body = renderPickerBodyLines(snap, maxPickerRows, safeWidth, theme, lines.length, options);
  lines.push(...body.lines);
  lines.push("");

  let effortHits: readonly MouseHitBox<EffortSliderHit>[] | undefined;
  if (snap.effort) {
    const slider = renderEffortSliderLine({
      effort: snap.effort,
      width: safeWidth,
      row: lines.length,
      theme,
      effectsMode: options?.effectsMode,
      nowMs: options?.nowMs,
      hoveredHit: options?.hoveredEffort,
    });
    lines.push(slider.line);
    effortHits = slider.hits;
  }
  options?.onHitMap?.({ tabHits: tabs.tabHits, rowMap: body.rowMap, ...(effortHits ? { effortHits } : {}) });

  lines.push(renderFittedActionHints(buildModelPickerHints(snap), safeWidth, theme), renderPanelBottomRule(safeWidth, theme));
  return lines;
}
