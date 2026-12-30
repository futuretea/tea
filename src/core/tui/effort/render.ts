import { mixColors } from "@earendil-works/pi-tui";
import type { EffectsDisplayMode, SubagentEffort } from "../../config-schema.js";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import type { MouseHitBox } from "../action-hint.js";
import type { ModelPickerEffortSnapshot } from "./picker-state.js";
import { alignRow } from "../row-layout.js";
import { type FooterThemeAdapter, type FooterThemeColor, measureVisibleWidth, truncateAnsiToWidth } from "../tui-primitives.js";
import {
  type EffortKinematics,
  evaluateEffortKinematics,
  isEffortShimmerTier,
} from "./engine.js";
import {
  AFTERBURNER_DARK,
  AFTERBURNER_LIGHT,
  FALLBACK_RAINBOW,
  GLIMMER_DARK,
  GLIMMER_LIGHT,
  HIGH_DARK,
  HIGH_LIGHT,
  RAINBOW_DARK,
  RAINBOW_LIGHT,
  TIER_DARK,
  TIER_LIGHT,
  detectEffortThemeMode,
  resolveRadiantGlowBg,
  sampleCyclicPalette,
  sampleRpmColor,
  styleEffortCellTruecolor,
  styleStaticEffortChar,
} from "./palette.js";

export const EFFORT_TIER_GLYPHS: Readonly<Record<SubagentEffort, string>> = {
  off: "·", minimal: "◌", low: "○", medium: "◐", high: "●", xhigh: "◉", max: "✦",
};

export const EFFORT_TIER_DESCRIPTIONS: Readonly<Record<SubagentEffort, string>> = {
  off: "reasoning off", minimal: "minimal thinking", low: "fast & concise", medium: "balanced",
  high: "deep reasoning", xhigh: "extended reasoning", max: "maximum reasoning",
};

export type EffortSliderHit =
  | { readonly kind: "prev" }
  | { readonly kind: "next" }
  | { readonly kind: "level"; readonly level: SubagentEffort };

export interface EffortSliderRenderResult {
  readonly line: string;
  readonly hits: readonly MouseHitBox<EffortSliderHit>[];
}

const ROAR_BLOCKS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"] as const;
const SHIMMER_SPEED: Readonly<Record<"high" | "xhigh" | "max", number>> = { high: 0.85, xhigh: 1.2, max: 1.65 };
const SHIMMER_SHIFT: Readonly<Record<"high" | "xhigh" | "max", number>> = { high: 0.14, xhigh: 0.3, max: 0.5 };
const TREMOR_CELLS = ["█", "▉", "█", "▓", "█", "▉"] as const;

interface EffortWaveCtx {
  readonly totalLength: number;
  readonly level: SubagentEffort;
  readonly effectsMode: EffectsDisplayMode;
  readonly untouched: boolean;
  readonly kin: EffortKinematics;
  readonly theme: FooterThemeAdapter;
  readonly truecolor: boolean;
  readonly isLight: boolean;
}

function clamp(line: string, width: number): string {
  return measureVisibleWidth(line) <= width ? line : truncateAnsiToWidth(line, width, "");
}

function isSameEffortHit(a: EffortSliderHit | undefined, b: EffortSliderHit): boolean {
  if (!a || a.kind !== b.kind) return false;
  return a.kind !== "level" || (b.kind === "level" && a.level === b.level);
}

function resolveShimmerFallbackColor(level: "high" | "xhigh" | "max", pos: number, frame: number, flash: number): FooterThemeColor {
  if (flash > 0.55) return "warning";
  if (level === "high") return "warning";
  return FALLBACK_RAINBOW[(pos + Math.floor(frame / 2)) % FALLBACK_RAINBOW.length]!;
}

function resolveShimmerPalette(level: "high" | "xhigh" | "max", isLight: boolean, useAfterburner: boolean) {
  if (level === "high") return isLight ? HIGH_LIGHT : HIGH_DARK;
  if (useAfterburner) return isLight ? AFTERBURNER_LIGHT : AFTERBURNER_DARK;
  return isLight ? RAINBOW_LIGHT : RAINBOW_DARK;
}

function computeShimmerBoost(pos: number, level: "high" | "xhigh" | "max", ctx: EffortWaveCtx): { readonly dist: number; readonly boost: number } {
  const span = Math.max(8, ctx.totalLength + 6);
  const dist = Math.abs(pos - (((ctx.kin.frameIndex * SHIMMER_SPEED[level]) % span) - 3));
  const glimmerCap = ctx.effectsMode === "subtle" ? 0.45 : 0.88;
  const glimmer = dist < 1.8 ? Math.max(0, 1 - dist / 1.8) * glimmerCap : 0;
  return { dist, boost: Math.min(1, glimmer + ctx.kin.pulseRatio * 0.55 + ctx.kin.flash * 0.72) };
}

function styleShimmerChar(ch: string, pos: number, ctx: EffortWaveCtx): string {
  const { effectsMode, kin, theme, truecolor, isLight } = ctx;
  const level = ctx.level as "high" | "xhigh" | "max";
  const { dist, boost } = computeShimmerBoost(pos, level, ctx);
  const isBold = level === "max" || boost > 0.32;

  if (!truecolor) {
    const colored = theme.fg(resolveShimmerFallbackColor(level, pos, kin.frameIndex, kin.flash), ch);
    return isBold || dist < 1.5 ? theme.bold(colored) : colored;
  }

  const useAfterburner = level === "max" && (kin.activeBurst || kin.flash > 0.25);
  const base = sampleCyclicPalette(resolveShimmerPalette(level, isLight, useAfterburner), pos * 0.65 + kin.frameIndex * SHIMMER_SHIFT[level]);
  const fg = boost > 0.01 ? mixColors(base, isLight ? GLIMMER_LIGHT : GLIMMER_DARK, boost, "oklch") : base;
  const bg = effectsMode === "power" && (kin.flash > 0.32 || (level === "max" && boost > 0.55))
    ? resolveRadiantGlowBg(boost * 0.8, kin.flash, isLight)
    : undefined;
  return styleEffortCellTruecolor({ ch, fg, bold: isBold, bg });
}

function styleEffortGlyphChar(ch: string, pos: number, ctx: EffortWaveCtx): string {
  if (ch === " ") return ch;
  if (ctx.untouched) return ctx.theme.fg("muted", ch);
  if (ctx.effectsMode === "off") return styleStaticEffortChar(ch, ctx.level, ctx.theme);
  if (isEffortShimmerTier(ctx.level)) return styleShimmerChar(ch, pos, ctx);
  if (ctx.level === "off") return ctx.theme.fg(ctx.kin.pulseRatio > 0.3 ? "muted" : "dim", ch);
  if (!ctx.truecolor) {
    const colored = ctx.theme.fg(ctx.level === "minimal" ? "muted" : "accent", ch);
    return ctx.kin.pulseRatio > 0.35 ? ctx.theme.bold(colored) : colored;
  }
  const base = (ctx.isLight ? TIER_LIGHT : TIER_DARK)[ctx.level];
  const mixAmt = ctx.kin.pulseRatio * (ctx.effectsMode === "subtle" ? 0.4 : 0.75);
  const fg = mixAmt > 0.01 ? mixColors(base, ctx.isLight ? GLIMMER_LIGHT : GLIMMER_DARK, mixAmt, "oklch") : base;
  return styleEffortCellTruecolor({ ch, fg, bold: ctx.kin.pulseRatio > 0.35 });
}

function pickFilledStopGlyph(slotIdx: number, selectedIdx: number, ctx: EffortWaveCtx): string {
  if (ctx.untouched || ctx.effectsMode === "off") return "▌";
  const { kin, level } = ctx;
  if (level === "max") {
    if (ctx.effectsMode === "power" && kin.vibration > 0.45 && (slotIdx + kin.frameIndex) % 3 === 0) {
      return TREMOR_CELLS[(slotIdx * 2 + kin.frameIndex) % TREMOR_CELLS.length]!;
    }
    return "█";
  }
  if (level === "xhigh") return kin.activeBurst || slotIdx === selectedIdx ? "█" : "▉";
  if (level === "high" && kin.activeBurst) return slotIdx === selectedIdx ? "█" : "▉";
  return "▌";
}

function resolveAnimatedFillLimit(availableLen: number, selectedIdx: number, ctx: EffortWaveCtx): number {
  if (ctx.untouched || ctx.effectsMode === "off" || !ctx.kin.activeBurst || ctx.kin.phase === "cooldown") {
    return selectedIdx;
  }
  if (ctx.level !== "max" && ctx.level !== "xhigh") return selectedIdx;
  if (ctx.kin.burstProgress >= 0.5) return selectedIdx;
  const maxStop = Math.max(1, availableLen - 1);
  return Math.max(1, Math.min(selectedIdx, Math.ceil(ctx.kin.rpm * maxStop)));
}

function renderEffortArrow(
  glyph: "‹" | "›",
  enabled: boolean,
  hovered: boolean,
  pulsed: boolean,
  kin: EffortKinematics,
  theme: FooterThemeAdapter,
): string {
  if (!enabled) return theme.fg("dim", glyph);
  if (pulsed || (glyph === "›" && kin.flash > 0.5)) return theme.bold(theme.fg(kin.flash > 0.45 ? "warning" : "accent", glyph));
  return theme.fg(hovered ? "accent" : "text", glyph);
}

function selectThrustWakeGlyphs(ctx: EffortWaveCtx): string {
  const { kin, level } = ctx;
  if (ctx.untouched || ctx.effectsMode === "off" || kin.thrust < 0.48) return "";
  if (level === "max") {
    const lead = kin.flash > 0.48 ? "✴" : "»";
    return kin.activeBurst && kin.burstProgress < 0.88 ? `»»${lead}` : `»${kin.frameIndex % 2 === 0 ? "»" : "▸"}`;
  }
  if (level === "xhigh") return kin.activeBurst ? "»»" : "»";
  return level === "high" && kin.activeBurst ? "»" : "";
}

function styleThrustWakeChar(ch: string, idx: number, ctx: EffortWaveCtx): string {
  const { kin, effectsMode, theme, truecolor, isLight } = ctx;
  const heat = Math.max(0.25, Math.min(1, kin.rpm - idx * 0.14 + kin.flash * 0.35));
  if (!truecolor) {
    const color: FooterThemeColor = heat > 0.82 ? "warning" : heat > 0.55 ? "error" : "accent";
    return heat > 0.7 ? theme.bold(theme.fg(color, ch)) : theme.fg(color, ch);
  }
  let fg = sampleRpmColor(heat, isLight);
  if (kin.flash > 0.35) fg = mixColors(fg, isLight ? GLIMMER_LIGHT : GLIMMER_DARK, kin.flash * 0.65, "oklch");
  const bg = effectsMode === "power" && idx === 0 && kin.flash > 0.4
    ? resolveRadiantGlowBg(heat, kin.flash, isLight)
    : undefined;
  return styleEffortCellTruecolor({ ch, fg, bold: idx === 0 || kin.flash > 0.35, bg });
}

function renderThrustWake(ctx: EffortWaveCtx): string {
  const glyphs = selectThrustWakeGlyphs(ctx);
  if (!glyphs) return "";
  return ` ${Array.from(glyphs).map((ch, idx) => styleThrustWakeChar(ch, idx, ctx)).join("")}`;
}

function renderInlineRoarMiniBars(kin: EffortKinematics, ctx: EffortWaveCtx, barCount: number): string {
  const { theme, truecolor, isLight, effectsMode } = ctx;
  let out = "";
  for (let i = 0; i < barCount; i += 1) {
    const centerDist = Math.abs(i - (barCount - 1) / 2) / Math.max(1, (barCount - 1) / 2);
    const wave = 0.5 + 0.5 * Math.sin(kin.frameIndex * 0.85 + i * 1.35);
    const harmonic = 0.5 + 0.5 * Math.cos(kin.frameIndex * 0.42 - i * 2.1);
    const amp = Math.max(0, Math.min(1, kin.roar * (0.45 + 0.55 * (wave * 0.65 + harmonic * 0.35)) * (1 - centerDist * 0.28)));
    const ch = ROAR_BLOCKS[Math.min(ROAR_BLOCKS.length - 1, Math.floor(amp * ROAR_BLOCKS.length))]!;
    if (!truecolor) {
      const tone: FooterThemeColor = amp > 0.75 ? "error" : amp > 0.45 ? "warning" : "accent";
      out += amp > 0.7 ? theme.bold(theme.fg(tone, ch)) : theme.fg(tone, ch);
    } else {
      let fg = sampleRpmColor(Math.min(1, amp * 0.95 + kin.flash * 0.25), isLight);
      if (kin.flash > 0.45) fg = mixColors(fg, isLight ? GLIMMER_LIGHT : GLIMMER_DARK, kin.flash * 0.5, "oklch");
      const bg = effectsMode === "power" && amp > 0.82 && kin.flash > 0.3
        ? resolveRadiantGlowBg(amp, kin.flash, isLight)
        : undefined;
      out += styleEffortCellTruecolor({ ch, fg, bold: amp > 0.72, bg });
    }
  }
  return out;
}

function styleHotTelemetryText(text: string, hot: boolean, ctx: EffortWaveCtx): string {
  const { kin, theme, effectsMode, truecolor, isLight } = ctx;
  if (!truecolor) {
    return hot ? theme.bold(theme.fg(kin.flash > 0.35 ? "warning" : "error", text)) : theme.fg("warning", text);
  }
  let fg = sampleRpmColor(Math.min(1, kin.rpm + (hot ? 0.1 : -0.15)), isLight);
  if (hot && kin.flash > 0.35) fg = mixColors(fg, isLight ? GLIMMER_LIGHT : GLIMMER_DARK, kin.flash * 0.55, "oklch");
  const bg = effectsMode === "power" && hot && kin.flash > 0.42
    ? resolveRadiantGlowBg(kin.rpm, kin.flash, isLight)
    : undefined;
  return styleEffortCellTruecolor({ ch: text, fg, bold: hot, bg });
}

function renderInlineBurstRightTelemetry(desc: string, availableWidth: number, ctx: EffortWaveCtx): string {
  const { kin, theme, level } = ctx;
  const rpmText = `${kin.rpmDisplayK.toFixed(1)}k RPM`;
  const bars5 = renderInlineRoarMiniBars(kin, ctx, 5);
  if (kin.activeBurst && 6 + rpmText.length + 3 + kin.statusTag.length <= availableWidth) {
    return `${bars5} ${styleHotTelemetryText(rpmText, false, ctx)} ${theme.fg("dim", "·")} ${styleHotTelemetryText(kin.statusTag, true, ctx)}`;
  }
  if (!kin.activeBurst && level === "max" && 6 + rpmText.length + 3 + desc.length <= availableWidth) {
    return `${bars5} ${styleHotTelemetryText(rpmText, false, ctx)} ${theme.fg("dim", `· ${desc}`)}`;
  }
  const suffixPlain = kin.activeBurst ? kin.statusTag : desc;
  if (6 + suffixPlain.length <= availableWidth) {
    const suffix = kin.activeBurst ? styleHotTelemetryText(kin.statusTag, true, ctx) : theme.fg("dim", desc);
    return `${bars5} ${suffix}`;
  }
  return bars5;
}

function renderSliderRightTelemetry(params: {
  readonly effort: ModelPickerEffortSnapshot;
  readonly ctx: EffortWaveCtx;
  readonly availableWidth: number;
  readonly hasTelemetryStage?: boolean;
}): string {
  const { effort, ctx, availableWidth, hasTelemetryStage } = params;
  const { kin, theme, level, effectsMode } = ctx;
  if (availableWidth < 8) return "";
  if (effort.untouched) {
    const raw = "keep current · ←→ to change";
    return raw.length <= availableWidth ? theme.fg("dim", raw) : "";
  }
  const desc = EFFORT_TIER_DESCRIPTIONS[level];
  if (effectsMode === "off" || !isEffortShimmerTier(level)) {
    return desc.length <= availableWidth ? theme.fg("dim", desc) : "";
  }
  if (hasTelemetryStage) {
    if (desc.length > availableWidth) return "";
    return kin.flash > 0.35 || level === "max" ? styleHotTelemetryText(desc, kin.flash > 0.35, ctx) : theme.fg("dim", desc);
  }
  if (kin.activeBurst || level === "max") return renderInlineBurstRightTelemetry(desc, availableWidth, ctx);
  return desc.length <= availableWidth ? theme.fg("dim", desc) : "";
}

function renderSingleEffortStop(params: {
  readonly index: number;
  readonly selectedIdx: number;
  readonly animatedEnd: number;
  readonly hasOffStop: boolean;
  readonly hovered: boolean;
  readonly wavePos: number;
  readonly ctx: EffortWaveCtx;
}): { readonly styled: string; readonly advancedWave: boolean } {
  const { index, selectedIdx, animatedEnd, hasOffStop, hovered, wavePos, ctx } = params;
  const isOffZero = hasOffStop && index === 0;
  if (ctx.level !== "off" && index <= animatedEnd && !isOffZero) {
    return { styled: styleEffortGlyphChar(pickFilledStopGlyph(index, selectedIdx, ctx), wavePos, ctx), advancedWave: true };
  }
  if (ctx.level !== "off" && index === animatedEnd + 1 && index <= selectedIdx && !isOffZero) {
    return { styled: styleEffortGlyphChar("▒", wavePos, ctx), advancedWave: true };
  }
  if (isOffZero) {
    const color: FooterThemeColor = hovered ? "text" : ctx.level === "off" ? "muted" : "dim";
    return { styled: ctx.theme.fg(color, "·"), advancedWave: false };
  }
  return { styled: ctx.theme.fg(hovered ? "muted" : "dim", "░"), advancedWave: false };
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
  const animatedEnd = resolveAnimatedFillLimit(available.length, selectedIdx, ctx);
  const parts: string[] = [];
  const hits: MouseHitBox<EffortSliderHit>[] = [];
  let cursorX = params.startX;
  let wavePos = 0;

  for (let i = 0; i < available.length; i += 1) {
    const hit: EffortSliderHit = { kind: "level", level: available[i]! };
    const cell = renderSingleEffortStop({
      index: i, selectedIdx, animatedEnd, hasOffStop,
      hovered: isSameEffortHit(hoveredHit, hit), wavePos, ctx,
    });
    parts.push(cell.styled);
    if (cell.advancedWave) wavePos += 1;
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

function appendEffortArrowHit(
  hits: MouseHitBox<EffortSliderHit>[], enabled: boolean, row: number, col: number, safeWidth: number, hit: EffortSliderHit,
): void {
  if (enabled && col >= 0 && col < safeWidth) hits.push({ row, startX: col, endX: col + 1, value: hit });
}

function styleEffortLabel(kin: EffortKinematics, effectsMode: EffectsDisplayMode, theme: FooterThemeAdapter): string {
  if (effectsMode !== "off" && kin.flash > 0.45) return theme.bold(theme.fg("warning", "Effort"));
  if (effectsMode !== "off" && kin.level === "max") return theme.fg("text", "Effort");
  return theme.fg("muted", "Effort");
}

function buildSliderWaveCtx(params: {
  readonly effort: ModelPickerEffortSnapshot;
  readonly level: SubagentEffort;
  readonly selectedIdx: number;
  readonly badgePlain: string;
  readonly effectsMode: EffectsDisplayMode;
  readonly nowMs: number;
  readonly theme: FooterThemeAdapter;
}): EffortWaveCtx {
  const { effort, level, selectedIdx, badgePlain, effectsMode, nowMs, theme } = params;
  const kin = evaluateEffortKinematics(effort, effectsMode, nowMs);
  const filledCount = level === "off" ? 0 : effort.available[0] === "off" ? selectedIdx : selectedIdx + 1;
  return {
    totalLength: filledCount + 1 + badgePlain.length,
    level, effectsMode, untouched: effort.untouched, kin, theme,
    ...detectEffortThemeMode(theme),
  };
}

function resolveSliderFrameLayout(
  safeWidth: number,
  left: string,
  shakeX: -1 | 0 | 1,
  ctx: EffortWaveCtx,
): { readonly targetRowWidth: number; readonly rightBudget: number } {
  const rigid = safeWidth >= 48 && ctx.effectsMode === "power" && ctx.kin.activeBurst && ctx.level === "max";
  const targetRowWidth = rigid ? Math.max(1, safeWidth - 1 + shakeX) : safeWidth;
  if (safeWidth < 56) return { targetRowWidth, rightBudget: 0 };
  const baseWidth = rigid ? safeWidth - 1 : safeWidth;
  return { targetRowWidth, rightBudget: baseWidth - (measureVisibleWidth(left) - shakeX) - 2 };
}

export function renderEffortSliderLine(params: {
  readonly effort: ModelPickerEffortSnapshot;
  readonly width: number;
  readonly row: number;
  readonly theme: FooterThemeAdapter;
  readonly effectsMode?: EffectsDisplayMode;
  readonly nowMs?: number;
  readonly hoveredHit?: EffortSliderHit;
  readonly hasTelemetryStage?: boolean;
}): EffortSliderRenderResult {
  const { effort, width, row, theme, hoveredHit } = params;
  const safeWidth = Math.max(0, Math.floor(width));
  if (safeWidth === 0) return { line: "", hits: [] };

  const pad = safeWidth >= 44 ? "  " : " ";
  if (!effort.adjustable || !effort.selected) {
    const fixed = sanitizeTerminalInlineText(effort.fixedLabel ?? "fixed");
    return { line: clamp(`  ${theme.fg("muted", "Effort")}${pad}${theme.fg("dim", `· ${fixed}`)}`, safeWidth), hits: [] };
  }

  const level = effort.selected;
  const selectedIdx = Math.max(0, effort.available.indexOf(level));
  const badgePlain = `${EFFORT_TIER_GLYPHS[level]} ${level}`;
  const effectsMode: EffectsDisplayMode = effort.untouched ? "off" : (params.effectsMode ?? "power");
  const ctx = buildSliderWaveCtx({ effort, level, selectedIdx, badgePlain, effectsMode, nowMs: params.nowMs ?? 0, theme });
  const shakeX = safeWidth >= 48 ? ctx.kin.shakeOffsetX : 0;
  const leftIndentCount = Math.max(1, 2 + shakeX);
  const startX = leftIndentCount + 6 + pad.length;
  const hits: MouseHitBox<EffortSliderHit>[] = [];

  const prevHit: EffortSliderHit = { kind: "prev" };
  const prevGlyph = renderEffortArrow("‹", selectedIdx > 0, isSameEffortHit(hoveredHit, prevHit), ctx.kin.activeBurst && effort.pulseDirection === -1, ctx.kin, theme);
  appendEffortArrowHit(hits, selectedIdx > 0, row, startX, safeWidth, prevHit);

  const mid = renderEffortStopsAndBadge({
    available: effort.available, selectedIdx, badgePlain, row, safeWidth, startX: startX + 2, hoveredHit, ctx,
  });
  hits.push(...mid.hits);

  const canNext = selectedIdx < effort.available.length - 1;
  const nextHit: EffortSliderHit = { kind: "next" };
  const nextGlyph = renderEffortArrow("›", canNext, isSameEffortHit(hoveredHit, nextHit), ctx.kin.activeBurst && effort.pulseDirection === 1, ctx.kin, theme);
  appendEffortArrowHit(hits, canNext, row, mid.endX + 1, safeWidth, nextHit);

  const left = `${" ".repeat(leftIndentCount)}${styleEffortLabel(ctx.kin, effectsMode, theme)}${pad}${prevGlyph} ${mid.text} ${nextGlyph}${renderThrustWake(ctx)}`;
  const { targetRowWidth, rightBudget } = resolveSliderFrameLayout(safeWidth, left, shakeX, ctx);
  const right = renderSliderRightTelemetry({
    effort, ctx, availableWidth: rightBudget, hasTelemetryStage: params.hasTelemetryStage,
  });
  return { line: clamp(right ? alignRow(left, right, targetRowWidth) : left, safeWidth), hits };
}
