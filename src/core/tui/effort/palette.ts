import { type Color, colorToOklch, mixColors, parseColor, rgbColor, styleText } from "@earendil-works/pi-tui";
import type { SubagentEffort } from "../../config-schema.js";
import type { FooterThemeAdapter, FooterThemeColor } from "../tui-primitives.js";

const TRUECOLOR_FG_RE = /\x1b\[38;2;(\d+);(\d+);(\d+)m/;

export interface EffortThemeMode {
  readonly truecolor: boolean;
  readonly isLight: boolean;
}

export const RAINBOW_DARK: readonly Color[] = ["#ff6b6b", "#ffa94d", "#ffd43b", "#69db7c", "#4dabf7", "#9775fa", "#f783ac"].map(parseColor);
export const RAINBOW_LIGHT: readonly Color[] = ["#dc2626", "#d97706", "#a16207", "#15803d", "#1d4ed8", "#6d28d9", "#be185d"].map(parseColor);
export const HIGH_DARK: readonly Color[] = ["#f4be6a", "#f5a25d", "#ffd466", "#f4be6a", "#f39d70"].map(parseColor);
export const HIGH_LIGHT: readonly Color[] = ["#b45309", "#c2410c", "#a16207", "#b45309", "#d97706"].map(parseColor);
export const AFTERBURNER_DARK: readonly Color[] = ["#ff2e63", "#ff6b3d", "#ffb703", "#fff1b8", "#ff758f", "#f72585"].map(parseColor);
export const AFTERBURNER_LIGHT: readonly Color[] = ["#be123c", "#c2410c", "#b45309", "#9f1239", "#d97706", "#be185d"].map(parseColor);

export const GLIMMER_DARK: Color = parseColor("#fff9eb");
export const GLIMMER_LIGHT: Color = parseColor("#111827");

export const GLOW_BG_DARK_EMBER: Color = parseColor("#3a0f1c");
export const GLOW_BG_DARK_SOLAR: Color = parseColor("#5e240c");
export const GLOW_BG_DARK_FLASH: Color = parseColor("#7c3a12");
export const GLOW_BG_LIGHT_EMBER: Color = parseColor("#ffe4e6");
export const GLOW_BG_LIGHT_SOLAR: Color = parseColor("#fef3c7");
export const GLOW_BG_LIGHT_FLASH: Color = parseColor("#fde68a");

export const RPM_RAMP_DARK: readonly Color[] = [
  parseColor("#6ec6d8"), // cyan
  parseColor("#63d6b6"), // emerald
  parseColor("#f4be6a"), // gold
  parseColor("#ff7b47"), // tangerine
  parseColor("#ff2e63"), // redline crimson
  parseColor("#fff4cc"), // white-hot core
];

export const RPM_RAMP_LIGHT: readonly Color[] = [
  parseColor("#0e7490"),
  parseColor("#007a64"),
  parseColor("#b45309"),
  parseColor("#c2410c"),
  parseColor("#be123c"),
  parseColor("#7f1d1d"),
];

export const EFFORT_TIER_GLYPHS: Readonly<Record<SubagentEffort, string>> = {
  off: "·", minimal: "◌", low: "○", medium: "◐", high: "●", xhigh: "◉", max: "✦",
};

export const TIER_DARK: Readonly<Record<SubagentEffort, Color>> = {
  off: parseColor("#6b7280"),
  minimal: parseColor("#8fa1ab"),
  low: parseColor("#6ec6d8"),
  medium: parseColor("#63d6b6"),
  high: parseColor("#f4be6a"),
  xhigh: parseColor("#f58a5b"),
  max: parseColor("#ff3b6b"),
};

export const TIER_LIGHT: Readonly<Record<SubagentEffort, Color>> = {
  off: parseColor("#6b7280"),
  minimal: parseColor("#5b6f7f"),
  low: parseColor("#0e7490"),
  medium: parseColor("#007a64"),
  high: parseColor("#b45309"),
  xhigh: parseColor("#c2410c"),
  max: parseColor("#be123c"),
};

export const FALLBACK_RAINBOW: readonly FooterThemeColor[] = ["error", "warning", "success", "accent"];

export function detectEffortThemeMode(theme: FooterThemeAdapter): EffortThemeMode {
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

export function sampleCyclicPalette(palette: readonly Color[], indexFloat: number): Color {
  const len = palette.length;
  const wrapped = ((indexFloat % len) + len) % len;
  const lo = Math.floor(wrapped);
  const hi = (lo + 1) % len;
  return mixColors(palette[lo]!, palette[hi]!, wrapped - lo, "oklch");
}

export function sampleRpmColor(ratio: number, isLight: boolean): Color {
  const ramp = isLight ? RPM_RAMP_LIGHT : RPM_RAMP_DARK;
  const clamped = Math.max(0, Math.min(1, ratio));
  const scaled = clamped * (ramp.length - 1);
  const lo = Math.min(ramp.length - 1, Math.floor(scaled));
  const hi = Math.min(ramp.length - 1, lo + 1);
  return mixColors(ramp[lo]!, ramp[hi]!, scaled - lo, "oklch");
}

export function resolveRadiantGlowBg(intensity: number, flash: number, isLight: boolean): Color | undefined {
  const strength = Math.max(intensity * 0.7, flash);
  if (strength < 0.25) return undefined;
  const low = isLight ? GLOW_BG_LIGHT_EMBER : GLOW_BG_DARK_EMBER;
  const mid = isLight ? GLOW_BG_LIGHT_SOLAR : GLOW_BG_DARK_SOLAR;
  const peak = isLight ? GLOW_BG_LIGHT_FLASH : GLOW_BG_DARK_FLASH;
  if (flash > 0.5) return mixColors(mid, peak, Math.min(1, (flash - 0.5) * 2), "oklch");
  return mixColors(low, mid, Math.min(1, (strength - 0.25) / 0.75), "oklch");
}

export function styleEffortCellTruecolor(params: {
  readonly ch: string;
  readonly fg: Color;
  readonly bold?: boolean;
  readonly bg?: Color;
}): string {
  return styleText(
    params.ch,
    { fg: params.fg, ...(params.bg ? { bg: params.bg } : {}), ...(params.bold ? { bold: true } : {}) },
    "truecolor",
  );
}

export function styleStaticEffortChar(ch: string, level: SubagentEffort, theme: FooterThemeAdapter): string {
  if (level === "off") return theme.fg("dim", ch);
  if (level === "minimal") return theme.fg("muted", ch);
  if (level === "low" || level === "medium") return theme.fg("accent", ch);
  return theme.bold(theme.fg("warning", ch));
}
