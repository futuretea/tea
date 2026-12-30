import { type Color, mixColors, parseColor, styleText } from "@earendil-works/pi-tui";
import type { EffectsDisplayMode, EffectsPreset, SubagentEffort } from "../../config-schema.js";
import { EFFORT_TIER_GLYPHS, TIER_DARK, TIER_LIGHT } from "../effort/palette.js";
import type { FooterThemeAdapter, FooterThemeColor } from "../tui-primitives.js";
import {
  type FooterEffectFrame,
  STATIC_FOOTER_EFFECT_FRAME,
  detectFooterColorMode,
  renderOklchSweep,
} from "./effects.js";
import type { FooterStreamPhase, TokenRateSnapshot } from "./rate-tracker.js";
import type { FooterCacheStepSample } from "./usage-accumulator.js";

const PARTIAL_BLOCKS = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉"] as const;
const SPARK_BLOCKS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"] as const;
const THINK_ORBS = ["◐", "◓", "◑", "◒"] as const;

interface DeckPresetPalette {
  readonly primary: Color;
  readonly secondary: Color;
  readonly cool: Color;
  readonly warm: Color;
  readonly hot: Color;
  readonly glint: Color;
  readonly warn: Color;
  readonly danger: Color;
  readonly compact: Color;
}

function makePresetPalette(spec: Record<keyof DeckPresetPalette, string>): DeckPresetPalette {
  return {
    primary: parseColor(spec.primary),
    secondary: parseColor(spec.secondary),
    cool: parseColor(spec.cool),
    warm: parseColor(spec.warm),
    hot: parseColor(spec.hot),
    glint: parseColor(spec.glint),
    warn: parseColor(spec.warn),
    danger: parseColor(spec.danger),
    compact: parseColor(spec.compact),
  };
}

const DARK_DECK_PALETTES: Readonly<Record<EffectsPreset, DeckPresetPalette>> = {
  jade: makePresetPalette({
    primary: "#63d6b6", secondary: "#86cbdc", cool: "#5b8fa3",
    warm: "#f4be6a", hot: "#f39d70", glint: "#e4fff7",
    warn: "#f4be6a", danger: "#ff7a78", compact: "#4fd1b5",
  }),
  fireworks: makePresetPalette({
    primary: "#f4be6a", secondary: "#8ebffc", cool: "#6ca6d9",
    warm: "#f39d70", hot: "#ff8885", glint: "#ffffff",
    warn: "#ffd166", danger: "#ff6b6b", compact: "#63d6b6",
  }),
  flames: makePresetPalette({
    primary: "#f39d70", secondary: "#ffd166", cool: "#b56958",
    warm: "#ff924c", hot: "#ff6b6b", glint: "#fff7dc",
    warn: "#ffd166", danger: "#ff5c6c", compact: "#63d6b6",
  }),
  magic: makePresetPalette({
    primary: "#c6a8f4", secondary: "#7ce8ff", cool: "#7d82b8",
    warm: "#e588e8", hot: "#ff85c0", glint: "#f2ecff",
    warn: "#f4be6a", danger: "#ff7a8a", compact: "#63d6b6",
  }),
};

const LIGHT_DECK_PALETTES: Readonly<Record<EffectsPreset, DeckPresetPalette>> = {
  jade: makePresetPalette({
    primary: "#007a64", secondary: "#0e7490", cool: "#4b6b7a",
    warm: "#b45309", hot: "#c2410c", glint: "#004d40",
    warn: "#b45309", danger: "#be123c", compact: "#0f766e",
  }),
  fireworks: makePresetPalette({
    primary: "#c2410c", secondary: "#1d4ed8", cool: "#3b5998",
    warm: "#b45309", hot: "#be123c", glint: "#111827",
    warn: "#b45309", danger: "#be123c", compact: "#0f766e",
  }),
  flames: makePresetPalette({
    primary: "#c2410c", secondary: "#b45309", cool: "#8c4a38",
    warm: "#d9480f", hot: "#b91c1c", glint: "#431407",
    warn: "#b45309", danger: "#b91c1c", compact: "#0f766e",
  }),
  magic: makePresetPalette({
    primary: "#6d28d9", secondary: "#0369a1", cool: "#5b5888",
    warm: "#a21caf", hot: "#be185d", glint: "#2e1065",
    warn: "#b45309", danger: "#be123c", compact: "#0f766e",
  }),
};

export function resolveDeckPalette(preset: EffectsPreset | undefined, isLight: boolean): DeckPresetPalette {
  const key = preset ?? "jade";
  return isLight ? LIGHT_DECK_PALETTES[key] : DARK_DECK_PALETTES[key];
}

function resolveCtxCellColor(ratio: number, clampedPct: number, pal: DeckPresetPalette): Color {
  if (clampedPct >= 90) return mixColors(pal.warn, pal.danger, Math.min(1, 0.35 + ratio * 0.65), "oklch");
  if (clampedPct >= 70) return mixColors(pal.primary, pal.warn, Math.min(1, 0.4 + ratio * 0.6), "oklch");
  if (ratio < 0.6) return mixColors(pal.primary, pal.secondary, ratio / 0.6, "oklch");
  return mixColors(pal.secondary, pal.warm, ((ratio - 0.6) / 0.4) * 0.45, "oklch");
}

function computeCtxCellBoost(params: {
  readonly index: number;
  readonly headIdx: number;
  readonly leadPulse: number;
  readonly thresholdBoost: number;
  readonly hoverBoost: number;
  readonly effectsMode: EffectsDisplayMode;
}): number {
  const headBoost =
    params.index === params.headIdx
      ? params.leadPulse
      : params.index === params.headIdx - 1
        ? params.leadPulse * 0.35
        : 0;
  if (params.effectsMode === "power") {
    return Math.min(0.88, headBoost + params.thresholdBoost + params.hoverBoost);
  }
  return Math.min(0.4, headBoost * 0.4 + params.thresholdBoost * 0.5 + params.hoverBoost);
}

function styleDetailedContextFallback(
  filledText: string,
  baseColor: FooterThemeColor,
  theme: FooterThemeAdapter,
  hovered: boolean,
  effectsMode: EffectsDisplayMode,
  frame: FooterEffectFrame,
): string {
  const color = hovered && baseColor === "success" ? "accent" : baseColor;
  const styled = theme.fg(color, filledText);
  const pulse = effectsMode !== "off" && frame.ctxAnimKind === "threshold" && 1 - frame.ctxProgress > 0.35;
  return hovered || pulse ? theme.bold(styled) : styled;
}

function styleDetailedContextFilledCells(params: {
  readonly filledText: string;
  readonly barWidth: number;
  readonly clampedPct: number;
  readonly baseColor: FooterThemeColor;
  readonly theme: FooterThemeAdapter;
  readonly hovered: boolean;
  readonly streamingActive: boolean;
  readonly effectsMode: EffectsDisplayMode;
  readonly effectsPreset?: EffectsPreset;
  readonly frame: FooterEffectFrame;
}): string {
  const { filledText, barWidth, clampedPct, baseColor, theme, hovered, streamingActive, effectsMode, effectsPreset, frame } = params;
  if (!filledText) return "";
  const { truecolor, isLight } = detectFooterColorMode(theme);
  if (!truecolor || effectsMode === "off") {
    return styleDetailedContextFallback(filledText, baseColor, theme, hovered, effectsMode, frame);
  }
  const pal = resolveDeckPalette(effectsPreset, isLight);
  if (effectsMode === "power" && frame.ctxAnimKind === "compact") {
    return renderOklchSweep(filledText, frame.ctxProgress, pal.compact, pal.glint, hovered);
  }

  const chars = Array.from(filledText);
  const headIdx = chars.length - 1;
  const thresholdBoost = frame.ctxAnimKind === "threshold" ? (1 - frame.ctxProgress) * 0.65 : 0;
  const leadPulse = streamingActive ? (frame.streamPhase === 0 ? 0.45 : 0.75) : frame.ctxAnimKind === "grow" ? 0.55 : 0;
  const hoverBoost = hovered ? 0.25 : 0;
  let out = "";
  for (let i = 0; i < chars.length; i += 1) {
    const base = resolveCtxCellColor(barWidth > 1 ? i / (barWidth - 1) : 1, clampedPct, pal);
    const boost = computeCtxCellBoost({ index: i, headIdx, leadPulse, thresholdBoost, hoverBoost, effectsMode });
    const fg = boost > 0.02 ? mixColors(base, pal.glint, boost, "oklch") : base;
    out += styleText(chars[i]!, { fg, bold: hovered || boost > 0.45 }, "truecolor");
  }
  return out;
}

export function renderDetailedContextBar(params: {
  readonly percent: number;
  readonly barWidth: number;
  readonly baseColor: FooterThemeColor;
  readonly theme: FooterThemeAdapter;
  readonly hovered: boolean;
  readonly streamingActive: boolean;
  readonly effectsMode: EffectsDisplayMode;
  readonly effectsPreset?: EffectsPreset;
  readonly frame: FooterEffectFrame;
}): string {
  const displayPct = Math.max(0, Math.min(100, params.frame.ctxDisplayPercent ?? params.percent));
  const totalEighths = params.barWidth * 8;
  let filledEighths = Math.min(totalEighths, Math.max(0, Math.round((displayPct / 100) * totalEighths)));
  if (displayPct > 0 && filledEighths === 0) filledEighths = 1;
  const fullCells = Math.floor(filledEighths / 8);
  const partialIdx = filledEighths % 8;
  const emptyCells = Math.max(0, params.barWidth - fullCells - (partialIdx > 0 ? 1 : 0));
  const filledText = `${"█".repeat(fullCells)}${PARTIAL_BLOCKS[partialIdx] ?? ""}`;
  const styledFilled = styleDetailedContextFilledCells({
    filledText, barWidth: params.barWidth, clampedPct: Math.max(0, Math.min(100, params.percent)),
    baseColor: params.baseColor, theme: params.theme, hovered: params.hovered,
    streamingActive: params.streamingActive, effectsMode: params.effectsMode,
    effectsPreset: params.effectsPreset, frame: params.frame,
  });
  const emptyColor: FooterThemeColor = params.hovered ? "muted" : "dim";
  const styledEmpty = emptyCells > 0 ? params.theme.fg(emptyColor, "░".repeat(emptyCells)) : "";
  return `${styledFilled}${styledEmpty}`;
}

function renderShimmerWord(text: string, tick: number, base: Color, glint: Color, bold: boolean): string {
  const span = text.length + 4;
  const head = (tick % span) - 2;
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === " ") { out += ch; continue; }
    const dist = Math.abs(i - head);
    const boost = dist < 2.2 ? (1 - dist / 2.2) * 0.78 : 0;
    const fg = boost > 0.02 ? mixColors(base, glint, boost, "oklch") : base;
    out += styleText(ch, { fg, bold: bold || boost > 0.4 }, "truecolor");
  }
  return out;
}

interface PhaseVisualSpec {
  readonly glyph: string;
  readonly label: string;
  readonly fallbackTone: FooterThemeColor;
  readonly tcColor: Color;
}

function resolvePhaseVisual(
  phase: Exclude<FooterStreamPhase, "idle">,
  activeTools: number,
  tick: number,
  animated: boolean,
  pal: DeckPresetPalette,
): PhaseVisualSpec {
  const flip = animated && tick % 2 === 1;
  if (phase === "waiting") return { glyph: flip ? "◎" : "◌", label: "WAIT  ", fallbackTone: "accent", tcColor: pal.secondary };
  if (phase === "thinking") {
    return { glyph: animated ? THINK_ORBS[tick % THINK_ORBS.length]! : "◐", label: "THINK ", fallbackTone: "accent", tcColor: pal.secondary };
  }
  if (phase === "tool") {
    const label = activeTools > 1 ? `TOOL×${Math.min(9, activeTools)}` : "TOOL  ";
    return { glyph: flip ? "◈" : "◇", label, fallbackTone: "warning", tcColor: pal.warm };
  }
  return { glyph: flip ? "◉" : "●", label: "STREAM", fallbackTone: "accent", tcColor: pal.primary };
}

export function renderPhaseBeacon(params: {
  readonly phase: FooterStreamPhase;
  readonly hasUsage: boolean;
  readonly activeTools: number;
  readonly theme: FooterThemeAdapter;
  readonly effectsMode: EffectsDisplayMode;
  readonly effectsPreset?: EffectsPreset;
  readonly frame: FooterEffectFrame;
}): string {
  const { phase, hasUsage, activeTools, theme, effectsMode, effectsPreset, frame } = params;
  if (phase === "idle") {
    return `${theme.fg(hasUsage ? "dim" : "accent", "○")} ${theme.fg("dim", hasUsage ? "IDLE  " : "READY ")}`;
  }
  const tick = frame.liveTick ?? 0;
  const { truecolor, isLight } = detectFooterColorMode(theme);
  const pal = resolveDeckPalette(effectsPreset, isLight);
  const spec = resolvePhaseVisual(phase, activeTools, tick, effectsMode !== "off", pal);

  if (effectsMode === "power" && truecolor) {
    const glyphColor = tick % 2 === 1 ? mixColors(spec.tcColor, pal.glint, 0.45, "oklch") : spec.tcColor;
    const styledGlyph = styleText(spec.glyph, { fg: glyphColor, bold: true }, "truecolor");
    return `${styledGlyph} ${renderShimmerWord(spec.label, tick, spec.tcColor, pal.glint, phase === "streaming")}`;
  }
  const styledGlyph = theme.bold(theme.fg(spec.fallbackTone, spec.glyph));
  const styledLabel = phase === "streaming" ? theme.bold(theme.fg(spec.fallbackTone, spec.label)) : theme.fg(spec.fallbackTone, spec.label);
  return `${styledGlyph} ${styledLabel}`;
}

function styleRateBarCell(params: {
  readonly ch: string;
  readonly norm: number;
  readonly isNewest: boolean;
  readonly active: boolean;
  readonly usePowerTruecolor: boolean;
  readonly pal: DeckPresetPalette;
  readonly theme: FooterThemeAdapter;
}): string {
  const { ch, norm, isNewest, active, usePowerTruecolor, pal, theme } = params;
  if (!active) return theme.fg(isNewest ? "muted" : "dim", ch);
  if (usePowerTruecolor) {
    let fg = norm < 0.5
      ? mixColors(pal.cool, pal.primary, norm / 0.5, "oklch")
      : mixColors(pal.primary, pal.hot, (norm - 0.5) / 0.5, "oklch");
    if (isNewest) fg = mixColors(fg, pal.glint, 0.45, "oklch");
    return styleText(ch, { fg, bold: isNewest && norm > 0.4 }, "truecolor");
  }
  const tone: FooterThemeColor = norm >= 0.75 ? "warning" : norm >= 0.35 ? "accent" : "muted";
  return isNewest ? theme.bold(theme.fg(tone, ch)) : theme.fg(tone, ch);
}

export function renderRateSparkline(params: {
  readonly samples: readonly number[];
  readonly peakRate: number;
  readonly currentRate: number | null;
  readonly active: boolean;
  readonly cols: number;
  readonly theme: FooterThemeAdapter;
  readonly effectsMode: EffectsDisplayMode;
  readonly effectsPreset?: EffectsPreset;
}): string {
  const { samples, peakRate, currentRate, active, cols, theme, effectsMode, effectsPreset } = params;
  if (cols <= 0) return "";
  if (samples.length === 0) return theme.fg("dim", "·".repeat(cols));

  const slice = samples.slice(-cols);
  const padCount = Math.max(0, cols - slice.length);
  const maxRef = Math.max(40, peakRate, currentRate ?? 0, ...slice);
  const { truecolor, isLight } = detectFooterColorMode(theme);
  const pal = resolveDeckPalette(effectsPreset, isLight);
  const usePowerTruecolor = effectsMode === "power" && truecolor;

  let out = padCount > 0 ? theme.fg("dim", "·".repeat(padCount)) : "";
  for (let i = 0; i < slice.length; i += 1) {
    const norm = Math.max(0, Math.min(1, slice[i]! / maxRef));
    const ch = SPARK_BLOCKS[Math.min(SPARK_BLOCKS.length - 1, Math.floor(norm * SPARK_BLOCKS.length))]!;
    out += styleRateBarCell({ ch, norm, isNewest: i === slice.length - 1, active, usePowerTruecolor, pal, theme });
  }
  return out;
}

export function renderSpeedReadout(params: {
  readonly rate: TokenRateSnapshot;
  readonly theme: FooterThemeAdapter;
  readonly effectsMode: EffectsDisplayMode;
  readonly effectsPreset?: EffectsPreset;
}): string {
  const { rate, theme, effectsMode, effectsPreset } = params;
  if (rate.tokensPerSec === null || !Number.isFinite(rate.tokensPerSec)) {
    return rate.active ? theme.fg("accent", "  ... tok/s") : theme.fg("dim", "   -- tok/s");
  }
  const numeric = rate.tokensPerSec >= 99.95 ? Math.round(rate.tokensPerSec).toString() : rate.tokensPerSec.toFixed(1);
  const value = `${rate.estimated ? "~" : ""}${numeric}`.padStart(5, " ");
  if (!rate.active) return `${theme.fg("muted", value)}${theme.fg("dim", " tok/s")}`;

  const { truecolor, isLight } = detectFooterColorMode(theme);
  if (effectsMode === "power" && truecolor) {
    const pal = resolveDeckPalette(effectsPreset, isLight);
    const heat = Math.max(0, Math.min(1, (rate.tokensPerSec - 15) / 95));
    const fg = heat < 0.5
      ? mixColors(pal.secondary, pal.primary, heat / 0.5, "oklch")
      : mixColors(pal.primary, pal.hot, (heat - 0.5) / 0.5, "oklch");
    return `${styleText(value, { fg, bold: true }, "truecolor")}${theme.fg("muted", " tok/s")}`;
  }
  return `${theme.bold(theme.fg("accent", value))}${theme.fg("muted", " tok/s")}`;
}

function styleCacheStepCell(params: {
  readonly step: FooterCacheStepSample;
  readonly hovered: boolean;
  readonly usePowerTruecolor: boolean;
  readonly pal: DeckPresetPalette;
  readonly theme: FooterThemeAdapter;
}): string {
  const { step, hovered, usePowerTruecolor, pal, theme } = params;
  if (step.cold) return theme.fg(hovered ? "muted" : "dim", "░");
  if (step.hitRate === undefined) return theme.fg("dim", "·");
  const clamped = Math.max(0, Math.min(100, step.hitRate));
  const ch = SPARK_BLOCKS[Math.min(SPARK_BLOCKS.length - 1, Math.floor((clamped / 100) * SPARK_BLOCKS.length))]!;
  const isWarn = Boolean(step.avoidableMiss) || clamped < 40;
  if (usePowerTruecolor) {
    let fg = isWarn ? pal.warn : clamped >= 75 ? pal.primary : pal.secondary;
    if (hovered) fg = mixColors(fg, pal.glint, 0.3, "oklch");
    return styleText(ch, { fg, bold: hovered }, "truecolor");
  }
  const tone: FooterThemeColor = isWarn ? "warning" : clamped >= 75 ? "success" : "accent";
  return hovered ? theme.bold(theme.fg(tone, ch)) : theme.fg(tone, ch);
}

export function renderCacheSparkline(params: {
  readonly steps: readonly FooterCacheStepSample[];
  readonly maxCols: number;
  readonly theme: FooterThemeAdapter;
  readonly hovered: boolean;
  readonly effectsMode: EffectsDisplayMode;
  readonly effectsPreset?: EffectsPreset;
}): string {
  const { steps, maxCols, theme, hovered, effectsMode, effectsPreset } = params;
  if (maxCols <= 0 || steps.length === 0) return "";
  const { truecolor, isLight } = detectFooterColorMode(theme);
  const pal = resolveDeckPalette(effectsPreset, isLight);
  const usePowerTruecolor = effectsMode === "power" && truecolor;
  let out = "";
  for (const step of steps.slice(-maxCols)) {
    out += styleCacheStepCell({ step, hovered, usePowerTruecolor, pal, theme });
  }
  return out;
}

function isKnownSubagentEffort(level: string): level is SubagentEffort {
  return level in EFFORT_TIER_GLYPHS;
}

function resolveEffortFallbackTone(level: string, hovered: boolean): FooterThemeColor {
  if (hovered) return "accent";
  if (level === "high" || level === "xhigh" || level === "max") return "warning";
  return level === "off" ? "dim" : "muted";
}

const HIGH_EFFORT_TIERS = new Set<string>(["high", "xhigh", "max"]);

function renderEffortPillTruecolor(params: {
  readonly label: string;
  readonly known: SubagentEffort;
  readonly hovered: boolean;
  readonly flashBoost: number;
  readonly isLight: boolean;
  readonly effectsPreset?: EffectsPreset;
}): string {
  const { label, known, hovered, flashBoost, isLight, effectsPreset } = params;
  const pal = resolveDeckPalette(effectsPreset, isLight);
  const tierBase = isLight ? TIER_LIGHT[known] : TIER_DARK[known];
  const boost = Math.min(0.88, flashBoost + (hovered ? 0.35 : 0));
  const fg = boost > 0.02 ? mixColors(tierBase, pal.glint, boost, "oklch") : tierBase;
  return styleText(label, { fg, bold: hovered || flashBoost > 0.2 || HIGH_EFFORT_TIERS.has(known) }, "truecolor");
}

export function renderStyledEffortPill(params: {
  readonly level: string;
  readonly theme: FooterThemeAdapter;
  readonly hovered: boolean;
  readonly effectsMode: EffectsDisplayMode;
  readonly effectsPreset?: EffectsPreset;
  readonly frame: FooterEffectFrame;
}): string {
  const { level, theme, hovered, effectsMode, effectsPreset, frame } = params;
  const known = isKnownSubagentEffort(level) ? level : undefined;
  const label = `${known ? EFFORT_TIER_GLYPHS[known] : "·"} ${level}`;
  const { truecolor, isLight } = detectFooterColorMode(theme);
  const flashBoost = frame.effortAnimProgress !== undefined ? (1 - frame.effortAnimProgress) * 0.8 : 0;

  if (truecolor && effectsMode !== "off" && known) {
    return renderEffortPillTruecolor({ label, known, hovered, flashBoost, isLight, effectsPreset });
  }
  const styled = theme.fg(resolveEffortFallbackTone(level, hovered), label);
  return hovered || flashBoost > 0.2 || level === "max" ? theme.bold(styled) : styled;
}

export function styleDeckHoverText(params: {
  readonly text: string;
  readonly baseColor: FooterThemeColor;
  readonly hovered: boolean;
  readonly theme: FooterThemeAdapter;
  readonly effectsMode: EffectsDisplayMode;
  readonly effectsPreset?: EffectsPreset;
  readonly bold?: boolean;
}): string {
  const { text, baseColor, hovered, theme, effectsMode, effectsPreset, bold } = params;
  if (!hovered) {
    const styled = theme.fg(baseColor, text);
    return bold ? theme.bold(styled) : styled;
  }
  const { truecolor, isLight } = detectFooterColorMode(theme);
  if (truecolor && effectsMode !== "off") {
    const pal = resolveDeckPalette(effectsPreset, isLight);
    const base = baseColor === "error" ? pal.danger : baseColor === "warning" ? pal.warn : pal.primary;
    return styleText(text, { fg: mixColors(base, pal.glint, 0.32, "oklch"), bold: true }, "truecolor");
  }
  const hoverTone: FooterThemeColor = baseColor === "error" || baseColor === "warning" ? baseColor : "accent";
  return theme.bold(theme.fg(hoverTone, text));
}

function renderAnimatedDeckCacheHeadline(params: {
  readonly full: string;
  readonly hovered: boolean;
  readonly effectsMode: EffectsDisplayMode;
  readonly truecolor: boolean;
  readonly pal: DeckPresetPalette;
  readonly theme: FooterThemeAdapter;
  readonly frame: FooterEffectFrame;
}): string | null {
  const { full, hovered, effectsMode, truecolor, pal, theme, frame } = params;
  if (effectsMode === "off") return null;
  if (effectsMode === "power" && truecolor && frame.cacheAnimKind === "hit") {
    return renderOklchSweep(full, frame.cacheProgress, pal.primary, pal.glint, hovered);
  }
  if (frame.cacheAnimKind === "miss") {
    const pulse = 1 - frame.cacheProgress;
    if (truecolor && effectsMode === "power") {
      return styleText(full, { fg: mixColors(pal.warn, pal.glint, pulse * 0.72, "oklch"), bold: pulse > 0.35 || hovered }, "truecolor");
    }
    const styled = theme.fg("warning", full);
    return pulse > 0.35 || hovered ? theme.bold(styled) : styled;
  }
  if (effectsMode === "subtle" && frame.cacheAnimKind === "hit") {
    const styled = theme.fg("success", full);
    return 1 - frame.cacheProgress > 0.35 || hovered ? theme.bold(styled) : styled;
  }
  return null;
}

export function renderDetailedCacheHeadline(params: {
  readonly icon: string;
  readonly label: string;
  readonly color: FooterThemeColor;
  readonly theme: FooterThemeAdapter;
  readonly hovered: boolean;
  readonly effectsMode: EffectsDisplayMode;
  readonly effectsPreset?: EffectsPreset;
  readonly frame: FooterEffectFrame;
}): string {
  const { icon, label, color, theme, hovered, effectsMode, effectsPreset, frame } = params;
  const full = icon ? `${icon} ${label}` : label;
  const { truecolor, isLight } = detectFooterColorMode(theme);
  const pal = resolveDeckPalette(effectsPreset, isLight);
  const animated = renderAnimatedDeckCacheHeadline({ full, hovered, effectsMode, truecolor, pal, theme, frame });
  if (animated !== null) return animated;

  if (hovered) {
    if (truecolor && effectsMode !== "off") {
      const base = color === "warning" ? pal.warn : pal.primary;
      return styleText(full, { fg: mixColors(base, pal.glint, 0.32, "oklch"), bold: true }, "truecolor");
    }
    const hoverTone: FooterThemeColor = color === "warning" || color === "error" ? color : "accent";
    return theme.bold(theme.fg(hoverTone, full));
  }
  if (truecolor && effectsMode === "power" && color === "success") {
    return styleText(full, { fg: pal.primary }, "truecolor");
  }
  return theme.fg(color, full);
}

export function resolveSafeDeckFrame(frame: FooterEffectFrame | undefined): FooterEffectFrame {
  return frame ?? STATIC_FOOTER_EFFECT_FRAME;
}
