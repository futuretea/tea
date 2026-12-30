import {
  type Color,
  colorToOklch,
  mixColors,
  parseColor,
  rgbColor,
  styleText,
} from "@earendil-works/pi-tui";
import type { EffectsDisplayMode, EffectsPreset } from "../../config-schema.js";
import type { ActionHintTheme } from "../action-hint.js";

export const VOICE_ANIMATION_FRAME_MS = 60;
export const VOICE_DONE_SETTLE_MS = 520;

const TRUECOLOR_FG_RE = /\x1b\[38;2;(\d+);(\d+);(\d+)m/;
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const SPECTRUM_BLOCKS = [" ", "▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"] as const;
const COMPACT_BLOCKS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"] as const;

export interface VoiceBarTheme extends ActionHintTheme {
  getFgAnsi?(color: string): string;
  readonly appearance?: string;
}

interface VoicePalette {
  readonly quiet: Color;
  readonly mid: Color;
  readonly warm: Color;
  readonly peak: Color;
  readonly shimmer: readonly Color[];
  readonly glimmer: Color;
  readonly recDim: Color;
  readonly recBright: Color;
}

function makePalette(cfg: {
  quiet: string;
  mid: string;
  warm: string;
  peak: string;
  shimmer: readonly string[];
  glimmer: string;
  recDim: string;
  recBright: string;
}): VoicePalette {
  return {
    quiet: parseColor(cfg.quiet),
    mid: parseColor(cfg.mid),
    warm: parseColor(cfg.warm),
    peak: parseColor(cfg.peak),
    shimmer: cfg.shimmer.map(parseColor),
    glimmer: parseColor(cfg.glimmer),
    recDim: parseColor(cfg.recDim),
    recBright: parseColor(cfg.recBright),
  };
}

const DARK_PALETTES: Readonly<Record<EffectsPreset, VoicePalette>> = {
  jade: makePalette({
    quiet: "#4f6470",
    mid: "#63d6b6",
    warm: "#f4be6a",
    peak: "#ff857a",
    shimmer: ["#63d6b6", "#7ce8ff", "#8ebffc", "#a5cf83", "#63d6b6"],
    glimmer: "#e9fff9",
    recDim: "#c94a52",
    recBright: "#ff7a80",
  }),
  fireworks: makePalette({
    quiet: "#546572",
    mid: "#4dabf7",
    warm: "#ffd43b",
    peak: "#ff6b6b",
    shimmer: ["#ff6b6b", "#ffa94d", "#ffd43b", "#69db7c", "#4dabf7", "#c6a8f4"],
    glimmer: "#ffffff",
    recDim: "#cc4455",
    recBright: "#ff7585",
  }),
  flames: makePalette({
    quiet: "#6b4740",
    mid: "#f39d70",
    warm: "#ffd166",
    peak: "#fff1c2",
    shimmer: ["#ff8885", "#f39d70", "#f4be6a", "#ffd166", "#f39d70"],
    glimmer: "#fff9e6",
    recDim: "#c44536",
    recBright: "#ff8266",
  }),
  magic: makePalette({
    quiet: "#575b82",
    mid: "#c6a8f4",
    warm: "#7ce8ff",
    peak: "#f783ac",
    shimmer: ["#7ce8ff", "#8ebffc", "#c6a8f4", "#e588e8", "#7ce8ff"],
    glimmer: "#f7f0ff",
    recDim: "#c74b7a",
    recBright: "#ff7eb3",
  }),
};

const LIGHT_PALETTES: Readonly<Record<EffectsPreset, VoicePalette>> = {
  jade: makePalette({
    quiet: "#8fa1ab",
    mid: "#007a64",
    warm: "#b45309",
    peak: "#dc2626",
    shimmer: ["#007a64", "#0e7490", "#1d4ed8", "#2f7d32", "#007a64"],
    glimmer: "#0f172a",
    recDim: "#b91c1c",
    recBright: "#ef4444",
  }),
  fireworks: makePalette({
    quiet: "#8fa1ab",
    mid: "#1d4ed8",
    warm: "#d97706",
    peak: "#dc2626",
    shimmer: ["#dc2626", "#d97706", "#15803d", "#1d4ed8", "#6d28d9", "#be185d"],
    glimmer: "#111827",
    recDim: "#b91c1c",
    recBright: "#e11d48",
  }),
  flames: makePalette({
    quiet: "#a38378",
    mid: "#c2410c",
    warm: "#b45309",
    peak: "#dc2626",
    shimmer: ["#b45309", "#d97706", "#c2410c", "#dc2626", "#ea580c"],
    glimmer: "#431407",
    recDim: "#b91c1c",
    recBright: "#ea580c",
  }),
  magic: makePalette({
    quiet: "#8b8aa6",
    mid: "#6d28d9",
    warm: "#0284c7",
    peak: "#be185d",
    shimmer: ["#0284c7", "#1d4ed8", "#6d28d9", "#a21caf", "#0e7490"],
    glimmer: "#1e1b4b",
    recDim: "#be123c",
    recBright: "#ec4899",
  }),
};

export interface VoiceThemeCaps {
  readonly truecolor: boolean;
  readonly isLight: boolean;
}

export function detectVoiceThemeCaps(theme: VoiceBarTheme): VoiceThemeCaps {
  const accentSample = theme.getFgAnsi?.("accent") ?? theme.fg("accent", "x");
  const accentMatch = TRUECOLOR_FG_RE.exec(accentSample);
  if (!accentMatch?.[1] || !accentMatch[2] || !accentMatch[3]) {
    return { truecolor: false, isLight: theme.appearance === "light" };
  }
  const textSample = theme.getFgAnsi?.("text") ?? theme.fg("text", "x");
  const textMatch = TRUECOLOR_FG_RE.exec(textSample);
  const sampleColor = textMatch?.[1] && textMatch[2] && textMatch[3]
    ? rgbColor(Number(textMatch[1]), Number(textMatch[2]), Number(textMatch[3]))
    : rgbColor(Number(accentMatch[1]), Number(accentMatch[2]), Number(accentMatch[3]));
  const isLight =
    theme.appearance === "light"
    || (theme.appearance !== "dark" && colorToOklch(sampleColor).l < 0.55);
  return { truecolor: true, isLight };
}

function getPalette(preset: EffectsPreset, isLight: boolean): VoicePalette {
  return isLight ? LIGHT_PALETTES[preset] : DARK_PALETTES[preset];
}

function sampleCyclicPalette(palette: readonly Color[], indexFloat: number): Color {
  const len = palette.length;
  const wrapped = ((indexFloat % len) + len) % len;
  const lo = Math.floor(wrapped);
  const hi = (lo + 1) % len;
  return mixColors(palette[lo]!, palette[hi]!, wrapped - lo, "oklch");
}

function sampleAmplitudeColor(energy: number, pal: VoicePalette): Color {
  const clamped = Math.max(0, Math.min(1, energy));
  if (clamped < 0.22) {
    return mixColors(pal.quiet, pal.mid, clamped / 0.22, "oklch");
  }
  if (clamped < 0.62) {
    return mixColors(pal.mid, pal.warm, (clamped - 0.22) / 0.4, "oklch");
  }
  return mixColors(pal.warm, pal.peak, (clamped - 0.62) / 0.38, "oklch");
}

export function renderSpinnerGlyph(
  nowMs: number,
  effectsMode: EffectsDisplayMode,
  theme: VoiceBarTheme,
  color: "accent" | "warning" | "muted" = "accent",
): string {
  if (effectsMode === "off") return theme.fg(color, "◌");
  const idx = Math.floor(Math.max(0, nowMs) / 80) % SPINNER_FRAMES.length;
  return theme.fg(color, SPINNER_FRAMES[idx]!);
}

export function renderRecordingBeacon(params: {
  readonly nowMs: number;
  readonly hasAudioData: boolean;
  readonly noSignalWarning: boolean;
  readonly effectsMode: EffectsDisplayMode;
  readonly preset: EffectsPreset;
  readonly theme: VoiceBarTheme;
  readonly caps: VoiceThemeCaps;
}): string {
  const { nowMs, hasAudioData, noSignalWarning, effectsMode, preset, theme, caps } = params;
  if (!hasAudioData) {
    return renderSpinnerGlyph(nowMs, effectsMode, theme, "accent");
  }
  if (noSignalWarning) {
    return theme.bold(theme.fg("warning", "◌"));
  }
  if (effectsMode === "off") {
    return theme.bold(theme.fg("error", "●"));
  }
  const wave = 0.5 + 0.5 * Math.sin(nowMs / 240);
  const glyph = effectsMode === "power" && wave > 0.72 ? "◉" : "●";
  if (!caps.truecolor) {
    return wave > 0.5 ? theme.bold(theme.fg("error", glyph)) : theme.fg("error", "●");
  }
  const pal = getPalette(preset, caps.isLight);
  const fg = mixColors(pal.recDim, pal.recBright, wave, "oklch");
  return styleText(glyph, { fg, bold: wave > 0.45 }, "truecolor");
}

function sampleSymmetricEnergy(
  levels: readonly number[],
  currentLevel: number,
  col: number,
  columns: number,
  frame: number,
  animated: boolean,
  flatline: boolean,
): number {
  if (flatline) return 0;
  const center = (columns - 1) / 2;
  const half = Math.max(1, center);
  const dist = Math.abs(col - center) / half;
  const historyIdx = levels.length > 0
    ? Math.max(0, levels.length - 1 - Math.round(dist * Math.min(levels.length - 1, Math.ceil(half))))
    : -1;
  const rawHistory = historyIdx >= 0 ? (levels[historyIdx] ?? 0) : currentLevel;
  const blended = dist < 0.2 ? Math.max(rawHistory, currentLevel * 0.92) : rawHistory;
  const envelope = 0.58 + 0.42 * Math.cos(dist * Math.PI * 0.62);
  let energy = Math.max(0, Math.min(1, blended * envelope));
  if (animated) {
    if (energy > 0.04) {
      const carrier = 0.86 + 0.14 * Math.sin(frame * 0.41 + col * 0.78);
      const shimmer = 0.92 + 0.08 * Math.sin(frame * 0.19 - col * 1.13);
      energy = Math.max(0, Math.min(1, energy * carrier * shimmer));
    } else {
      // Subtle calm ambient breath at floor height so the spectrum feels alive.
      const breath = 0.02 + 0.03 * (0.5 + 0.5 * Math.sin(frame * 0.16 - dist * 2.4));
      energy = breath;
    }
  }
  return energy;
}

function styleSpectrumCell(params: {
  readonly glyph: string;
  readonly energy: number;
  readonly isUpperRow: boolean;
  readonly effectsMode: EffectsDisplayMode;
  readonly preset: EffectsPreset;
  readonly theme: VoiceBarTheme;
  readonly caps: VoiceThemeCaps;
}): string {
  const { glyph, energy, isUpperRow, effectsMode, preset, theme, caps } = params;
  if (glyph === " ") return " ";
  if (effectsMode === "off" || !caps.truecolor) {
    if (energy < 0.08) return theme.fg("dim", glyph);
    if (isUpperRow || energy > 0.75) return theme.bold(theme.fg(energy > 0.82 ? "warning" : "accent", glyph));
    return theme.fg("accent", glyph);
  }
  const pal = getPalette(preset, caps.isLight);
  const boosted = isUpperRow ? Math.min(1, energy + 0.18) : energy;
  const fg = sampleAmplitudeColor(boosted, pal);
  return styleText(glyph, { fg, bold: isUpperRow && boosted > 0.7 }, "truecolor");
}

/**
 * Renders a 2-row, 16-vertical-step symmetric acoustic spectrum with OKLCH
 * amplitude coloring (cool muted floor -> vibrant mid -> warm peak tips).
 */
export function renderTwoRowSpectrum(params: {
  readonly levels: readonly number[];
  readonly currentLevel: number;
  readonly columns: number;
  readonly nowMs: number;
  readonly flatline: boolean;
  readonly effectsMode: EffectsDisplayMode;
  readonly preset: EffectsPreset;
  readonly theme: VoiceBarTheme;
  readonly caps: VoiceThemeCaps;
}): readonly [topRow: string, bottomRow: string] {
  const count = Math.max(0, Math.floor(params.columns));
  if (count === 0) return ["", ""];
  const steps = SPECTRUM_BLOCKS.length - 1; // 8 per row -> 16 total levels
  const frame = Math.floor(Math.max(0, params.nowMs) / VOICE_ANIMATION_FRAME_MS);
  const animated = params.effectsMode !== "off";
  let top = "";
  let bottom = "";

  for (let col = 0; col < count; col += 1) {
    const energy = sampleSymmetricEnergy(
      params.levels,
      params.currentLevel,
      col,
      count,
      frame,
      animated,
      params.flatline,
    );
    const totalHeight = params.flatline
      ? 1
      : Math.max(1, Math.min(steps * 2, Math.round(energy * steps * 2)));
    const bottomStep = Math.min(steps, totalHeight);
    const topStep = Math.max(0, totalHeight - steps);
    top += styleSpectrumCell({
      glyph: SPECTRUM_BLOCKS[topStep]!,
      energy,
      isUpperRow: true,
      effectsMode: params.effectsMode,
      preset: params.preset,
      theme: params.theme,
      caps: params.caps,
    });
    bottom += styleSpectrumCell({
      glyph: SPECTRUM_BLOCKS[bottomStep]!,
      energy,
      isUpperRow: false,
      effectsMode: params.effectsMode,
      preset: params.preset,
      theme: params.theme,
      caps: params.caps,
    });
  }
  return [top, bottom];
}

export function renderCompactSpectrum(params: {
  readonly levels: readonly number[];
  readonly currentLevel: number;
  readonly slots: number;
  readonly nowMs: number;
  readonly flatline: boolean;
  readonly effectsMode: EffectsDisplayMode;
  readonly preset: EffectsPreset;
  readonly theme: VoiceBarTheme;
  readonly caps: VoiceThemeCaps;
}): string {
  const count = Math.max(0, Math.floor(params.slots));
  if (count === 0) return "";
  const frame = Math.floor(Math.max(0, params.nowMs) / VOICE_ANIMATION_FRAME_MS);
  const animated = params.effectsMode !== "off";
  let out = "";
  for (let col = 0; col < count; col += 1) {
    const energy = sampleSymmetricEnergy(
      params.levels,
      params.currentLevel,
      col,
      count,
      frame,
      animated,
      params.flatline,
    );
    const idx = params.flatline ? 0 : Math.min(COMPACT_BLOCKS.length - 1, Math.floor(energy * COMPACT_BLOCKS.length));
    out += styleSpectrumCell({
      glyph: COMPACT_BLOCKS[idx]!,
      energy,
      isUpperRow: false,
      effectsMode: params.effectsMode,
      preset: params.preset,
      theme: params.theme,
      caps: params.caps,
    });
  }
  return out;
}

/**
 * Renders a travelling OKLCH light shimmer across status text during
 * Transcribing / Polishing phases (falling back cleanly in 16-color or `off`).
 */
export function renderShimmerLabel(params: {
  readonly text: string;
  readonly nowMs: number;
  readonly effectsMode: EffectsDisplayMode;
  readonly preset: EffectsPreset;
  readonly theme: VoiceBarTheme;
  readonly caps: VoiceThemeCaps;
}): string {
  const { text, nowMs, effectsMode, preset, theme, caps } = params;
  if (effectsMode === "off" || !text) {
    return theme.bold(theme.fg("accent", text));
  }
  const chars = [...text];
  const phase = Math.floor(Math.max(0, nowMs) / VOICE_ANIMATION_FRAME_MS);
  const span = Math.max(10, chars.length + 8);
  const head = ((phase * 0.9) % span) - 4;
  if (!caps.truecolor) {
    return chars
      .map((ch, idx) => {
        if (ch === " ") return ch;
        const dist = Math.abs(idx - head);
        if (dist < 1.8) return theme.bold(theme.fg("accent", ch));
        return theme.fg("accent", ch);
      })
      .join("");
  }
  const pal = getPalette(preset, caps.isLight);
  const boostCap = effectsMode === "subtle" ? 0.45 : 0.85;
  return chars
    .map((ch, idx) => {
      if (ch === " ") return ch;
      const dist = Math.abs(idx - head);
      const glimmer = dist < 2.2 ? Math.max(0, 1 - dist / 2.2) * boostCap : 0;
      const base = sampleCyclicPalette(pal.shimmer, idx * 0.35 + phase * 0.16);
      const fg = glimmer > 0.01 ? mixColors(base, pal.glimmer, glimmer, "oklch") : base;
      return styleText(ch, { fg, bold: glimmer > 0.28 }, "truecolor");
    })
    .join("");
}

export function renderDoneSparkGlyph(params: {
  readonly settledAtMs?: number;
  readonly nowMs: number;
  readonly effectsMode: EffectsDisplayMode;
  readonly theme: VoiceBarTheme;
}): string {
  const { settledAtMs, nowMs, effectsMode, theme } = params;
  if (effectsMode === "off" || settledAtMs === undefined) {
    return theme.fg("success", "✓");
  }
  const elapsed = nowMs - settledAtMs;
  if (elapsed < 0 || elapsed >= VOICE_DONE_SETTLE_MS) {
    return theme.fg("success", "✓");
  }
  if (elapsed < 140) return theme.bold(theme.fg("accent", "✧"));
  if (elapsed < 340) return theme.bold(theme.fg("success", "✦"));
  return theme.bold(theme.fg("success", "✓"));
}
