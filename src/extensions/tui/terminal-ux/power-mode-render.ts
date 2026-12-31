import {
  type Color,
  CURSOR_MARKER,
  colorToOklch,
  mixColors,
  parseColor,
  rgbColor,
  styleText,
  visibleWidth,
} from "@earendil-works/pi-tui";
import type { EffectsPreset } from "../../../core/config-schema.js";
import { extractCursorMarkerBorderColumn } from "../../../core/tui/terminal-ux.js";
import type {
  PowerComboSnapshot,
  PowerImpactSnapshot,
  PowerModeEngine,
  PowerParticleSample,
} from "./power-mode-engine.js";

export interface PowerModeTheme {
  fg(color: string, text: string): string;
  bold(text: string): string;
  getFgAnsi?(color: string): string;
  readonly appearance?: string;
}

interface PresetPalette {
  readonly hot: Color;
  readonly mid: Color;
  readonly cool: Color;
  readonly blaze: Color;
  readonly hues: readonly Color[];
}

function makePalette(hot: string, mid: string, cool: string, blaze: string, hues: readonly string[]): PresetPalette {
  return {
    hot: parseColor(hot),
    mid: parseColor(mid),
    cool: parseColor(cool),
    blaze: parseColor(blaze),
    hues: hues.map((hex) => parseColor(hex)),
  };
}

const DARK_PRESET_PALETTES: Readonly<Record<EffectsPreset, PresetPalette>> = {
  jade: makePalette("#e4fff7", "#63d6b6", "#586a76", "#f4be6a", ["#63d6b6", "#86cbdc", "#a5cf83", "#8ebffc", "#63d6b6", "#f4be6a"]),
  fireworks: makePalette("#ffffff", "#f4be6a", "#586a76", "#ff8885", ["#ff8885", "#f4be6a", "#63d6b6", "#8ebffc", "#c6a8f4", "#f39d70"]),
  flames: makePalette("#fff7dc", "#f39d70", "#7a302d", "#ffd166", ["#ffd166", "#f4be6a", "#f39d70", "#ff8885", "#ffd166", "#f39d70"]),
  magic: makePalette("#f2ecff", "#c6a8f4", "#55598a", "#e588e8", ["#7ce8ff", "#8ebffc", "#c6a8f4", "#e588e8", "#86cbdc", "#c6a8f4"]),
};

const LIGHT_PRESET_PALETTES: Readonly<Record<EffectsPreset, PresetPalette>> = {
  jade: makePalette("#005246", "#007a64", "#8fa1ab", "#b45309", ["#007a64", "#0e7490", "#2f7d32", "#1d4ed8", "#006e5d", "#b45309"]),
  fireworks: makePalette("#b91c1c", "#c2410c", "#8fa1ab", "#be123c", ["#dc2626", "#d97706", "#007a64", "#1d4ed8", "#7c3aed", "#c2410c"]),
  flames: makePalette("#9a3412", "#d9480f", "#b0897c", "#c92a2a", ["#b45309", "#d97706", "#d9480f", "#c92a2a", "#ea580c", "#dc2626"]),
  magic: makePalette("#4c1d95", "#6d28d9", "#8f8ca8", "#a21caf", ["#0284c7", "#1d4ed8", "#6d28d9", "#a21caf", "#0e7490", "#7c3aed"]),
};

const TRUECOLOR_FG_RE = /\x1b\[38;2;(\d+);(\d+);(\d+)m/;
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const FALLBACK_DARK_TEXT_COLOR = parseColor("#e0e9eb");
const FALLBACK_LIGHT_TEXT_COLOR = parseColor("#292f31");

function extractTruecolorFromAnsi(ansi: string | undefined): Color | null {
  if (!ansi) return null;
  const m = TRUECOLOR_FG_RE.exec(ansi);
  if (!m?.[1] || !m[2] || !m[3]) return null;
  return rgbColor(Number(m[1]), Number(m[2]), Number(m[3]));
}

function resolveThemeAppearance(theme: PowerModeTheme): {
  readonly truecolor: boolean;
  readonly isLight: boolean;
  readonly textColor: Color;
} {
  const sampleAccent = theme.getFgAnsi?.("accent") ?? theme.fg("accent", "x");
  const accentRgb = extractTruecolorFromAnsi(sampleAccent);
  if (!accentRgb) {
    return { truecolor: false, isLight: theme.appearance === "light", textColor: FALLBACK_DARK_TEXT_COLOR };
  }
  const sampleText = theme.getFgAnsi?.("text") ?? theme.fg("text", "x");
  const parsedText = extractTruecolorFromAnsi(sampleText);
  const inferredLight =
    theme.appearance === "light"
    || (theme.appearance !== "dark" && (parsedText ? colorToOklch(parsedText).l < 0.55 : colorToOklch(accentRgb).l < 0.55));
  const textColor = parsedText ?? (inferredLight ? FALLBACK_LIGHT_TEXT_COLOR : FALLBACK_DARK_TEXT_COLOR);
  return { truecolor: true, isLight: inferredLight, textColor };
}

export function getPresetPalette(preset: EffectsPreset, isLight: boolean): PresetPalette {
  return isLight ? LIGHT_PRESET_PALETTES[preset] : DARK_PRESET_PALETTES[preset];
}

function resolveJadeComboColor(combo: number, preset: PresetPalette, hueSlot: number): Color {
  if (combo >= 40) return preset.hues[5]!; // amber blaze
  if (combo >= 15) return preset.hues[3]!; // electric blue
  return preset.hues[hueSlot % 3]!;
}

function styleParticleGlyph(params: {
  readonly glyph: string;
  readonly age: number;
  readonly hueSlot: number;
  readonly combo: number;
  readonly preset: EffectsPreset;
  readonly theme: PowerModeTheme;
  readonly truecolor: boolean;
  readonly isLight: boolean;
}): string {
  const { glyph, age, hueSlot, combo, preset, theme, truecolor, isLight } = params;
  if (!truecolor) {
    if (age < 0.3) return theme.bold(theme.fg(combo >= 25 ? "warning" : "accent", glyph));
    if (age < 0.65) return theme.fg("accent", glyph);
    return theme.fg("dim", glyph);
  }
  const pal = getPresetPalette(preset, isLight);
  const baseHue =
    preset === "jade"
      ? resolveJadeComboColor(combo, pal, hueSlot)
      : pal.hues[hueSlot % pal.hues.length]!;
  const color =
    age < 0.35
      ? mixColors(pal.hot, baseHue, age / 0.35, "oklch")
      : mixColors(baseHue, pal.cool, (age - 0.35) / 0.65, "oklch");
  return styleText(glyph, { fg: color, bold: age < 0.25 }, "truecolor");
}

function styleInkGlowGrapheme(params: {
  readonly grapheme: string;
  readonly age: number;
  readonly combo: number;
  readonly preset: EffectsPreset;
  readonly theme: PowerModeTheme;
  readonly truecolor: boolean;
  readonly isLight: boolean;
  readonly textColor: Color;
}): string {
  const { grapheme, age, combo, preset, theme, truecolor, isLight, textColor } = params;
  if (!grapheme.trim()) return grapheme;
  if (!truecolor) {
    if (age < 0.35) return theme.bold(theme.fg(combo >= 25 ? "warning" : "accent", grapheme));
    if (age < 0.7) return theme.fg("accent", grapheme);
    return grapheme;
  }
  const pal = getPresetPalette(preset, isLight);
  const accent = preset === "jade" ? resolveJadeComboColor(combo, pal, 0) : pal.mid;
  const color =
    age < 0.3
      ? mixColors(pal.hot, accent, age / 0.3, "oklch")
      : mixColors(accent, textColor, (age - 0.3) / 0.7, "oklch");
  return styleText(grapheme, { fg: color, bold: age < 0.25 }, "truecolor");
}

function styleComboBadgeText(
  text: string,
  comboCount: number,
  preset: EffectsPreset,
  theme: PowerModeTheme,
  truecolor: boolean,
  isLight: boolean,
): string {
  if (!truecolor) {
    return theme.bold(theme.fg(comboCount >= 25 ? "warning" : "accent", text));
  }
  const pal = getPresetPalette(preset, isLight);
  const color = comboCount >= 40 ? pal.blaze : comboCount >= 15 ? pal.hues[3]! : pal.mid;
  return styleText(text, { fg: color, bold: true }, "truecolor");
}

function buildComboMeterString(
  combo: PowerComboSnapshot,
  maxWidth: number,
  preset: EffectsPreset,
  theme: PowerModeTheme,
  truecolor: boolean,
  isLight: boolean,
): { readonly plainWidth: number; readonly rendered: string } | null {
  if (maxWidth < 6) return null;
  const countText = `${combo.combo}×`;
  const barLen = maxWidth >= 24 ? 7 : maxWidth >= 14 ? 5 : 0;
  const filled = Math.round(combo.ratio * barLen);
  const barFill = "█".repeat(filled);
  const barEmpty = "░".repeat(Math.max(0, barLen - filled));
  const badgeText = `${combo.combo >= 25 ? "✦ " : ""}${combo.milestone ? `${combo.milestone} ` : ""}${countText}`;
  const fullPlain = barLen > 0 ? `${badgeText} ${barFill}${barEmpty}` : badgeText;
  if (visibleWidth(fullPlain) > maxWidth) {
    if (visibleWidth(countText) > maxWidth) return null;
    return {
      plainWidth: visibleWidth(countText),
      rendered: styleComboBadgeText(countText, combo.combo, preset, theme, truecolor, isLight),
    };
  }
  const badgeStyled = styleComboBadgeText(badgeText, combo.combo, preset, theme, truecolor, isLight);
  if (barLen === 0) return { plainWidth: visibleWidth(fullPlain), rendered: badgeStyled };
  const barTone = combo.combo >= 25 ? "warning" : "accent";
  return {
    plainWidth: visibleWidth(fullPlain),
    rendered: `${badgeStyled} ${theme.fg(barTone, barFill)}${theme.fg("borderMuted", barEmpty)}`,
  };
}

function collectSkyParticleCells(
  particles: readonly PowerParticleSample[],
  maxColExclusive: number,
): Map<number, PowerParticleSample> {
  const cellMap = new Map<number, PowerParticleSample>();
  for (const p of particles) {
    if (p.surface !== "sky" || p.x < 1 || p.x >= maxColExclusive) continue;
    const existing = cellMap.get(p.x);
    if (!existing || p.age < existing.age) cellMap.set(p.x, p);
  }
  return cellMap;
}

export function renderPowerSkyRow(params: {
  readonly width: number;
  readonly particles: readonly PowerParticleSample[];
  readonly combo: PowerComboSnapshot | null;
  readonly preset: EffectsPreset;
  readonly theme: PowerModeTheme;
  readonly truecolor: boolean;
  readonly isLight?: boolean;
}): string {
  const { width, particles, combo, preset, theme, truecolor } = params;
  const isLight = Boolean(params.isLight);
  const safeWidth = Math.max(1, Math.floor(width));
  const meter = combo ? buildComboMeterString(combo, Math.max(0, safeWidth - 4), preset, theme, truecolor, isLight) : null;
  const meterStart = meter ? Math.max(1, safeWidth - 1 - meter.plainWidth) : safeWidth - 1;
  const cellMap = collectSkyParticleCells(particles, meterStart - 1);
  if (cellMap.size === 0 && !meter) return "";

  const sortedCols = [...cellMap.keys()].sort((a, b) => a - b);
  let out = "";
  let cursorX = 0;
  const activeCombo = combo?.combo ?? 0;
  for (const col of sortedCols) {
    if (col > cursorX) out += " ".repeat(col - cursorX);
    const sample = cellMap.get(col)!;
    out += styleParticleGlyph({
      glyph: sample.glyph, age: sample.age, hueSlot: sample.hueSlot, combo: activeCombo, preset, theme, truecolor, isLight,
    });
    cursorX = col + 1;
  }
  if (meter) {
    if (meterStart > cursorX) out += " ".repeat(meterStart - cursorX);
    out += meter.rendered;
  }
  return out;
}

function resolveSweepTier(index: number, total: number, progress: number): 0 | 1 | 2 | 3 {
  const head = 1 + Math.round(progress * Math.max(1, total - 3));
  const delta = head - index;
  if (delta >= 0 && delta <= 2) return 3;
  if (delta >= 3 && delta <= 6) return 2;
  return delta >= 7 && delta <= 10 ? 1 : 0;
}

function resolveImpactTier(index: number, total: number, impact: PowerImpactSnapshot): 0 | 1 | 2 | 3 {
  const center = Math.max(1, Math.min(total - 2, impact.cursorCol));
  const dist = Math.abs(index - center);
  const waveRadius = Math.round(impact.progress * 10);
  if (impact.progress < 0.45 && dist <= 1) return 3;
  if (Math.abs(dist - waveRadius) <= 1 && impact.progress < 0.85) return 2;
  return dist <= 4 && impact.progress < 0.65 ? 1 : 0;
}

function resolveGlintTier(index: number, total: number, progress: number): 0 | 1 | 2 | 3 {
  const center = 1 + progress * Math.max(1, total - 3);
  const dist = Math.abs(index - center);
  if (dist <= 1.2) return 3;
  if (dist <= 3.5) return 2;
  return dist <= 6.2 ? 1 : 0;
}

function resolveBorderCellColor(params: {
  readonly index: number;
  readonly total: number;
  readonly impact: PowerImpactSnapshot | null;
  readonly sweepProgress: number | null;
  readonly workingGlintProgress: number | null;
  readonly sparkCols: ReadonlySet<number>;
}): 0 | 1 | 2 | 3 {
  if (params.sparkCols.has(params.index)) return 3;
  const sweep = params.sweepProgress !== null ? resolveSweepTier(params.index, params.total, params.sweepProgress) : 0;
  if (sweep > 0) return sweep;
  if (params.impact !== null) return resolveImpactTier(params.index, params.total, params.impact);
  return params.workingGlintProgress !== null ? resolveGlintTier(params.index, params.total, params.workingGlintProgress) : 0;
}

function collectBorderSparkCols(
  particles: readonly PowerParticleSample[],
  surface: "top" | "bottom",
  inset: number,
  totalChars: number,
): Set<number> {
  const cols = new Set<number>();
  for (const p of particles) {
    if (p.surface !== surface) continue;
    const idx = p.x - inset;
    if (idx >= 1 && idx <= totalChars - 2) cols.add(idx);
  }
  return cols;
}

function stylePowerBorderRun(
  text: string,
  tier: 0 | 1 | 2 | 3,
  baseColor: "borderMuted" | "warning" | "accent",
  combo: number,
  preset: EffectsPreset,
  theme: PowerModeTheme,
  truecolor: boolean,
  isLight: boolean,
): string {
  if (tier === 0) return theme.fg(baseColor, text);
  if (baseColor !== "borderMuted") {
    return tier === 3 ? theme.bold(theme.fg(baseColor, text)) : theme.fg(baseColor, text);
  }
  if (!truecolor) {
    if (tier === 3) return theme.bold(theme.fg(combo >= 25 ? "warning" : "accent", text));
    if (tier === 2) return theme.fg("accent", text);
    return theme.fg("border", text);
  }
  const pal = getPresetPalette(preset, isLight);
  const active = preset === "jade" ? resolveJadeComboColor(combo, pal, 0) : pal.mid;
  if (tier === 3) return styleText(text, { fg: mixColors(pal.hot, active, 0.45, "oklch"), bold: true }, "truecolor");
  if (tier === 2) return styleText(text, { fg: active }, "truecolor");
  return styleText(text, { fg: mixColors(active, pal.cool, 0.55, "oklch") }, "truecolor");
}

function hasActivePowerBorderOverlay(
  impact: PowerImpactSnapshot | null,
  sweepProgress: number | null,
  workingGlintProgress: number | null,
  sparkCount: number,
): boolean {
  return impact !== null || sweepProgress !== null || workingGlintProgress !== null || sparkCount > 0;
}

export function renderPowerBorderHairline(params: {
  readonly plainBorder: string;
  readonly inset: number;
  readonly baseColor: "borderMuted" | "warning" | "accent";
  readonly impact: PowerImpactSnapshot | null;
  readonly sweepProgress: number | null;
  readonly workingGlintProgress?: number | null;
  readonly particles: readonly PowerParticleSample[];
  readonly surface: "top" | "bottom";
  readonly combo: number;
  readonly preset: EffectsPreset;
  readonly theme: PowerModeTheme;
  readonly truecolor: boolean;
  readonly isLight?: boolean;
}): string {
  const { plainBorder, inset, baseColor, impact, sweepProgress, particles, surface, combo, preset, theme, truecolor } = params;
  const workingGlintProgress = surface === "top" && baseColor === "borderMuted" ? (params.workingGlintProgress ?? null) : null;
  const isLight = Boolean(params.isLight);
  const chars = Array.from(plainBorder);
  const sparkCols = collectBorderSparkCols(particles, surface, inset, chars.length);
  if (chars.length < 6 || !hasActivePowerBorderOverlay(impact, sweepProgress, workingGlintProgress, sparkCols.size)) {
    const plain = theme.fg(baseColor, plainBorder);
    return inset > 0 ? ` ${plain} ` : plain;
  }

  const tierAt = (i: number): 0 | 1 | 2 | 3 =>
    i < chars.length && chars[i] === "─"
      ? resolveBorderCellColor({ index: i, total: chars.length, impact, sweepProgress, workingGlintProgress, sparkCols })
      : 0;
  let out = "";
  let runStart = 0;
  let runTier = tierAt(0);
  for (let i = 1; i <= chars.length; i += 1) {
    const nextTier = tierAt(i);
    if (i === chars.length || nextTier !== runTier) {
      out += stylePowerBorderRun(chars.slice(runStart, i).join(""), runTier, baseColor, combo, preset, theme, truecolor, isLight);
      runStart = i;
      runTier = nextTier;
    }
  }
  return inset > 0 ? ` ${out} ` : out;
}

export function applyPowerInkGlowToLine(params: {
  readonly line: string;
  readonly inkAges: readonly number[];
  readonly combo: number;
  readonly preset: EffectsPreset;
  readonly theme: PowerModeTheme;
  readonly truecolor: boolean;
  readonly isLight?: boolean;
  readonly textColor: Color;
}): string {
  const { line, inkAges, combo, preset, theme, truecolor, textColor } = params;
  const isLight = Boolean(params.isLight);
  if (inkAges.length === 0) return line;
  const markerIdx = line.indexOf(CURSOR_MARKER);
  if (markerIdx <= 0) return line;
  const before = line.slice(0, markerIdx);
  if (before.includes("\x1b")) return line;
  const after = line.slice(markerIdx);

  const segments = [...GRAPHEME_SEGMENTER.segment(before)].map((s) => s.segment);
  if (segments.length === 0) return line;
  const tintCount = Math.min(inkAges.length, segments.length);
  const startIdx = segments.length - tintCount;
  let tinted = segments.slice(0, startIdx).join("");
  for (let i = 0; i < tintCount; i += 1) {
    const age = inkAges[inkAges.length - tintCount + i]!;
    tinted += styleInkGlowGrapheme({
      grapheme: segments[startIdx + i]!,
      age,
      combo,
      preset,
      theme,
      truecolor,
      isLight,
      textColor,
    });
  }
  return `${tinted}${after}`;
}

export interface DecoratePowerEditorLinesParams {
  readonly lines: string[];
  readonly bottomIdx: number;
  readonly width: number;
  readonly gutterWidth: number;
  readonly topBorderPlain: string;
  readonly topBorderInset: number;
  readonly bottomBorderPlain: string;
  readonly bottomBorderInset: number;
  readonly baseBorderColor: "borderMuted" | "warning" | "accent";
  readonly hasGhostOverlay: boolean;
  readonly workingGlintProgress?: number | null;
  readonly engine: PowerModeEngine;
  readonly preset: EffectsPreset;
  readonly nowMs: number;
  readonly theme: PowerModeTheme | undefined;
}

export interface DecoratedPowerEditorResult {
  readonly lines: string[];
  readonly skyRow: string;
}

/**
 * Decorates raw `TeaPromptEditor` lines (before prompt gutter prepending) in Form B Power Mode:
 * - Animated top hairline with impact ripple, sparks & submit sweep
 * - 1-row inner particle sky + right-aligned combo decay meter
 * - OKLCH ink glow on just-typed graphemes before `CURSOR_MARKER`
 * - Synced bottom hairline pulse & sweep
 */
function applyInkGlowToCursorRow(
  lines: string[],
  bottomIdx: number,
  inkAges: readonly number[],
  combo: number,
  preset: EffectsPreset,
  theme: PowerModeTheme,
  truecolor: boolean,
  isLight: boolean,
  textColor: Color,
): void {
  if (inkAges.length === 0) return;
  for (let i = 1; i < bottomIdx; i += 1) {
    const row = lines[i];
    if (row && row.includes(CURSOR_MARKER)) {
      lines[i] = applyPowerInkGlowToLine({ line: row, inkAges, combo, preset, theme, truecolor, isLight, textColor });
      return;
    }
  }
}

export function decoratePowerEditorLines(params: DecoratePowerEditorLinesParams): DecoratedPowerEditorResult {
  const { lines, bottomIdx, width, gutterWidth, engine, preset, nowMs, theme } = params;
  if (!theme || lines.length < 2) return { lines, skyRow: "" };

  const { truecolor, isLight, textColor } = resolveThemeAppearance(theme);
  const particles = engine.sampleParticles(nowMs);
  const comboSnap = engine.getComboSnapshot(nowMs);
  const combo = comboSnap?.combo ?? 0;
  const sweepProgress = engine.getSweepProgress(nowMs);
  const rawImpact = engine.getImpactSnapshot(nowMs);
  const liveBorderCol = rawImpact ? extractCursorMarkerBorderColumn(lines, bottomIdx, gutterWidth, params.topBorderInset) : undefined;
  const impact = rawImpact
    ? { ...rawImpact, cursorCol: liveBorderCol ?? Math.max(1, rawImpact.cursorCol - params.topBorderInset) }
    : null;

  const out = [...lines];
  if (params.topBorderPlain) {
    out[0] = renderPowerBorderHairline({
      plainBorder: params.topBorderPlain, inset: params.topBorderInset, baseColor: params.baseBorderColor,
      impact, sweepProgress, workingGlintProgress: params.workingGlintProgress ?? null, particles, surface: "top", combo, preset, theme, truecolor, isLight,
    });
  }
  if (params.bottomBorderPlain && bottomIdx > 0 && bottomIdx < out.length) {
    out[bottomIdx] = renderPowerBorderHairline({
      plainBorder: params.bottomBorderPlain, inset: params.bottomBorderInset, baseColor: "borderMuted",
      impact, sweepProgress, particles, surface: "bottom", combo, preset, theme, truecolor, isLight,
    });
  }
  if (!params.hasGhostOverlay) {
    applyInkGlowToCursorRow(out, bottomIdx, engine.getInkSparkAges(nowMs), combo, preset, theme, truecolor, isLight, textColor);
  }
  const skyRow = renderPowerSkyRow({ width, particles, combo: comboSnap, preset, theme, truecolor, isLight });
  return { lines: out, skyRow };
}
