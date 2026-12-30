import { mixColors } from "@earendil-works/pi-tui";
import type { EffectsDisplayMode } from "../../config-schema.js";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { renderPanelBottomRule, renderPanelDivider } from "../action-hint.js";
import type { ModelPickerEffortSnapshot } from "./picker-state.js";
import { type FooterThemeAdapter, type FooterThemeColor, measureVisibleWidth, truncateAnsiToWidth } from "../tui-primitives.js";
import { type EffortKinematics, evaluateEffortKinematics, isEffortShimmerTier } from "./engine.js";
import {
  GLIMMER_DARK,
  GLIMMER_LIGHT,
  detectEffortThemeMode,
  resolveRadiantGlowBg,
  sampleRpmColor,
  styleEffortCellTruecolor,
} from "./palette.js";

const TACH_PARTIALS = [" ", "▏", "▎", "▍", "▌", "▋", "▊", "▉", "█"] as const;
const ROAR_BARS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"] as const;
const SLIPSTREAM_SPARKS_HOT = ["✴", "✦", "»", "═", "✧", "─", "·"] as const;
const SLIPSTREAM_SPARKS_MID = ["»", "─", "✧", "·", "─", "·", " "] as const;
const SHIFT_LED_COLORS: readonly FooterThemeColor[] = ["success", "success", "warning", "warning", "error"];
const SHIFT_LED_RATIOS = [0.22, 0.42, 0.65, 0.82, 0.96] as const;

function clamp(line: string, width: number): string {
  return measureVisibleWidth(line) <= width ? line : truncateAnsiToWidth(line, width, "");
}

function isStageEnergized(kin: EffortKinematics, effectsMode: EffectsDisplayMode): boolean {
  if (effectsMode === "off") return false;
  return kin.activeBurst || isEffortShimmerTier(kin.level);
}

function styleShiftLed(
  idx: number,
  kin: EffortKinematics,
  effectsMode: EffectsDisplayMode,
  theme: FooterThemeAdapter,
  truecolor: boolean,
  isLight: boolean,
): string {
  const lit = idx < kin.shiftLights;
  if (!lit) return theme.fg("dim", "○");
  const isStrobe = kin.flash > 0.42 || (kin.level === "max" && kin.phase === "redline_flash");
  const glyph = isStrobe ? "✦" : idx === 4 && kin.rpm >= 0.94 ? "◉" : "●";
  if (!truecolor) {
    return theme.bold(theme.fg(isStrobe ? "warning" : SHIFT_LED_COLORS[idx]!, glyph));
  }
  let fg = sampleRpmColor(SHIFT_LED_RATIOS[idx]!, isLight);
  if (isStrobe) fg = mixColors(fg, isLight ? GLIMMER_LIGHT : GLIMMER_DARK, Math.min(0.88, 0.45 + kin.flash * 0.5), "oklch");
  const bg = effectsMode === "power" && isStrobe ? resolveRadiantGlowBg(0.85, kin.flash, isLight) : undefined;
  return styleEffortCellTruecolor({ ch: glyph, fg, bold: true, bg });
}

function renderShiftLightCluster(
  kin: EffortKinematics,
  effectsMode: EffectsDisplayMode,
  theme: FooterThemeAdapter,
  truecolor: boolean,
  isLight: boolean,
  spaced: boolean,
): { readonly rendered: string; readonly plainWidth: number } {
  const sep = spaced ? " " : "";
  const parts: string[] = [];
  for (let i = 0; i < 5; i += 1) {
    parts.push(styleShiftLed(i, kin, effectsMode, theme, truecolor, isLight));
  }
  return { rendered: parts.join(sep), plainWidth: spaced ? 9 : 5 };
}

function pickBorderWaveGlyph(baseChar: "─" | "╌", energy: number, flash: number): string {
  if (energy > 0.86 && flash > 0.42) return "✦";
  if (energy > 0.64) return "═";
  return energy > 0.34 ? "━" : baseChar;
}

function styleWaveBorderCell(params: {
  readonly baseChar: "─" | "╌";
  readonly energy: number;
  readonly kin: EffortKinematics;
  readonly effectsMode: EffectsDisplayMode;
  readonly theme: FooterThemeAdapter;
  readonly truecolor: boolean;
  readonly isLight: boolean;
}): string {
  const { baseChar, energy, kin, effectsMode, theme, truecolor, isLight } = params;
  if (energy < 0.08) return theme.fg("borderMuted", baseChar);
  const glyph = pickBorderWaveGlyph(baseChar, energy, kin.flash);
  if (!truecolor) {
    const color: FooterThemeColor = energy > 0.68 ? "warning" : energy > 0.36 ? "error" : "accent";
    return energy > 0.52 ? theme.bold(theme.fg(color, glyph)) : theme.fg(color, glyph);
  }
  let fg = sampleRpmColor(Math.min(1, kin.rpm * 0.72 + energy * 0.42), isLight);
  const mixAmt = Math.min(0.88, energy * 0.55 + kin.flash * 0.48);
  if (mixAmt > 0.25) fg = mixColors(fg, isLight ? GLIMMER_LIGHT : GLIMMER_DARK, mixAmt, "oklch");
  const bg = effectsMode === "power" && (energy > 0.68 || kin.flash > 0.42)
    ? resolveRadiantGlowBg(energy, kin.flash, isLight)
    : undefined;
  return styleEffortCellTruecolor({ ch: glyph, fg, bold: energy > 0.55, bg });
}

function computeBeamEnergy(posRatio: number, kin: EffortKinematics, symmetricCenter: number): number {
  const centerDist = Math.abs(posRatio - symmetricCenter);
  if (kin.activeBurst && kin.phase !== "cooldown") {
    const waveRadius = kin.beamProgress * 0.85;
    const waveBand = Math.max(0, 1 - Math.abs(centerDist - waveRadius) / 0.16);
    const coreFlash = kin.flash * Math.max(0, 1 - centerDist * 1.15);
    return Math.min(1, Math.max(waveBand * (0.55 + kin.flash * 0.45), coreFlash));
  }
  if (!isEffortShimmerTier(kin.level)) return 0;
  const sweepHead = kin.beamProgress * 1.2 - 0.1;
  const dist = Math.abs(posRatio - sweepHead);
  const tail = dist < 0.22 ? (1 - dist / 0.22) * (kin.level === "max" ? 0.68 : kin.level === "xhigh" ? 0.46 : 0.3) : 0;
  const ember = kin.level === "max" ? 0.14 + 0.08 * Math.sin(kin.frameIndex * 0.4 + posRatio * 10) : 0;
  return Math.min(1, Math.max(tail, ember));
}

function renderDividerTitlePrefix(
  safeTitle: string,
  kin: EffortKinematics,
  effectsMode: EffectsDisplayMode,
  theme: FooterThemeAdapter,
  truecolor: boolean,
  isLight: boolean,
): string {
  const isFlashing = kin.flash > 0.42;
  const leadStyled = isFlashing ? theme.bold(theme.fg("warning", "✦")) : theme.fg("dim", "╌");
  if (!isFlashing) {
    return ` ${leadStyled} ${theme.bold(theme.fg(kin.level === "max" ? "warning" : "accent", safeTitle))} `;
  }
  const titleStyled = !truecolor
    ? theme.bold(theme.fg("warning", safeTitle))
    : styleEffortCellTruecolor({
      ch: safeTitle,
      fg: mixColors(sampleRpmColor(kin.rpm, isLight), isLight ? GLIMMER_LIGHT : GLIMMER_DARK, kin.flash * 0.55, "oklch"),
      bold: true,
      bg: effectsMode === "power" ? resolveRadiantGlowBg(kin.rpm, kin.flash, isLight) : undefined,
    });
  return ` ${leadStyled} ${titleStyled} `;
}

export function renderEffortPanelDivider(params: {
  readonly title: string;
  readonly width: number;
  readonly theme: FooterThemeAdapter;
  readonly effort?: ModelPickerEffortSnapshot;
  readonly effectsMode?: EffectsDisplayMode;
  readonly nowMs?: number;
}): string {
  const { width, theme, effort } = params;
  const safeWidth = Math.max(0, Math.floor(width));
  if (safeWidth === 0) return "";
  const safeTitle = sanitizeTerminalInlineText(params.title);
  const effectsMode: EffectsDisplayMode = effort?.untouched ? "off" : (params.effectsMode ?? "power");
  const kin = evaluateEffortKinematics(effort, effectsMode, params.nowMs ?? 0);
  if (!isStageEnergized(kin, effectsMode)) return renderPanelDivider(safeTitle, safeWidth, theme);

  const { truecolor, isLight } = detectEffortThemeMode(theme);
  const left = renderDividerTitlePrefix(safeTitle, kin, effectsMode, theme, truecolor, isLight);
  const leftW = measureVisibleWidth(left);
  const showLeds = safeWidth >= 60 && safeWidth - leftW >= 18 && isEffortShimmerTier(kin.level);
  const leds = showLeds ? renderShiftLightCluster(kin, effectsMode, theme, truecolor, isLight, true) : null;
  const fillCount = Math.max(0, safeWidth - leftW - (leds ? leds.plainWidth + 3 : 0));

  let fill = "";
  const center = 0.25 + (safeWidth >= 48 ? kin.shakeOffsetX * 0.03 : 0);
  for (let i = 0; i < fillCount; i += 1) {
    const energy = computeBeamEnergy(fillCount > 1 ? i / (fillCount - 1) : 0, kin, center);
    fill += styleWaveBorderCell({ baseChar: "─", energy, kin, effectsMode, theme, truecolor, isLight });
  }
  return clamp(`${left}${fill}${leds ? `  ${leds.rendered} ` : ""}`, safeWidth);
}

export function renderEffortPanelBottomRule(params: {
  readonly width: number;
  readonly theme: FooterThemeAdapter;
  readonly effort?: ModelPickerEffortSnapshot;
  readonly effectsMode?: EffectsDisplayMode;
  readonly nowMs?: number;
}): string {
  const { width, theme, effort } = params;
  const safeWidth = Math.max(0, Math.floor(width));
  if (safeWidth === 0) return "";
  const effectsMode: EffectsDisplayMode = effort?.untouched ? "off" : (params.effectsMode ?? "power");
  const kin = evaluateEffortKinematics(effort, effectsMode, params.nowMs ?? 0);
  if (!isStageEnergized(kin, effectsMode)) {
    return renderPanelBottomRule(safeWidth, theme);
  }

  const { truecolor, isLight } = detectEffortThemeMode(theme);
  const count = Math.max(0, safeWidth - 2);
  const center = 0.36 + (safeWidth >= 48 ? kin.shakeOffsetX * 0.03 : 0);
  let body = "";
  for (let i = 0; i < count; i += 1) {
    const ratio = count > 1 ? i / (count - 1) : 0;
    const energy = computeBeamEnergy(ratio, kin, center);
    body += styleWaveBorderCell({ baseChar: "╌", energy, kin, effectsMode, theme, truecolor, isLight });
  }
  return clamp(` ${body}`, safeWidth);
}

function renderGearBadge(
  kin: EffortKinematics,
  effectsMode: EffectsDisplayMode,
  theme: FooterThemeAdapter,
  truecolor: boolean,
  isLight: boolean,
): string {
  const text = `[${kin.gear}]`;
  if (kin.level === "off") return theme.fg("dim", text);
  if (!truecolor) {
    const tone: FooterThemeColor = kin.level === "max" ? "error" : isEffortShimmerTier(kin.level) ? "warning" : "accent";
    return isEffortShimmerTier(kin.level) ? theme.bold(theme.fg(tone, text)) : theme.fg(tone, text);
  }
  let fg = sampleRpmColor(Math.min(1, kin.rpm), isLight);
  if (kin.flash > 0.32) fg = mixColors(fg, isLight ? GLIMMER_LIGHT : GLIMMER_DARK, kin.flash * 0.6, "oklch");
  const bg = effectsMode === "power" && (kin.flash > 0.35 || kin.level === "max")
    ? resolveRadiantGlowBg(kin.glow * 0.85, kin.flash, isLight)
    : undefined;
  return styleEffortCellTruecolor({ ch: text, fg, bold: isEffortShimmerTier(kin.level) || kin.activeBurst, bg });
}

function pickTachFilledGlyph(params: {
  readonly index: number;
  readonly fullCells: number;
  readonly partialIdx: number;
  readonly pulseCol: number;
  readonly isHead: boolean;
  readonly isRedZone: boolean;
  readonly kin: EffortKinematics;
  readonly effectsMode: EffectsDisplayMode;
}): string {
  const { index, fullCells, partialIdx, pulseCol, isHead, isRedZone, kin, effectsMode } = params;
  if (isHead && kin.flash > 0.45 && kin.level === "max") return "✦";
  if (index === fullCells) return TACH_PARTIALS[partialIdx]!;
  if (kin.activeBurst && kin.thrust > 0.7 && Math.abs(index - pulseCol) <= 1 && index < fullCells - 1) return "▓";
  if (effectsMode === "power" && isRedZone && kin.vibration > 0.4 && (index + kin.frameIndex) % 3 === 0) return "▉";
  return "█";
}

function computeTachBoost(distToPulse: number, isHead: boolean, kin: EffortKinematics): number {
  const waveScale = kin.activeBurst ? 0.55 : 0.25;
  const wave = distToPulse <= 2 ? (1 - distToPulse / 3) * waveScale : 0;
  return Math.min(1, wave + (isHead ? 0.45 : 0) + kin.flash * 0.65);
}

function resolveTachGlowBg(
  ratio: number,
  isHead: boolean,
  isRedZone: boolean,
  kin: EffortKinematics,
  effectsMode: EffectsDisplayMode,
  isLight: boolean,
) {
  if (effectsMode !== "power") return undefined;
  if (kin.glow <= 0.5 && kin.flash <= 0.3) return undefined;
  if (!isHead && !isRedZone && kin.flash <= 0.38) return undefined;
  return resolveRadiantGlowBg(ratio * kin.glow, kin.flash, isLight);
}

function styleTachFilledCell(params: {
  readonly ch: string;
  readonly ratio: number;
  readonly distToPulse: number;
  readonly isHead: boolean;
  readonly isRedZone: boolean;
  readonly kin: EffortKinematics;
  readonly effectsMode: EffectsDisplayMode;
  readonly theme: FooterThemeAdapter;
  readonly truecolor: boolean;
  readonly isLight: boolean;
}): string {
  const { ch, ratio, distToPulse, isHead, isRedZone, kin, effectsMode, theme, truecolor, isLight } = params;
  const hot = isHead || isRedZone;
  if (!truecolor) {
    const tone: FooterThemeColor = isRedZone ? "error" : ratio > 0.55 ? "warning" : "accent";
    return hot || kin.flash > 0.35 ? theme.bold(theme.fg(tone, ch)) : theme.fg(tone, ch);
  }
  const boost = computeTachBoost(distToPulse, isHead, kin);
  let fg = sampleRpmColor(Math.min(1, ratio * 0.92 + (isHead ? 0.12 : 0)), isLight);
  if (boost > 0.05) fg = mixColors(fg, isLight ? GLIMMER_LIGHT : GLIMMER_DARK, boost * 0.75, "oklch");
  const bg = resolveTachGlowBg(ratio, isHead, isRedZone, kin, effectsMode, isLight);
  return styleEffortCellTruecolor({ ch, fg, bold: hot || boost > 0.45, bg });
}

function renderTachometerBar(params: {
  readonly cols: number;
  readonly kin: EffortKinematics;
  readonly effectsMode: EffectsDisplayMode;
  readonly theme: FooterThemeAdapter;
  readonly truecolor: boolean;
  readonly isLight: boolean;
}): string {
  const { cols, kin, effectsMode, theme, truecolor, isLight } = params;
  if (cols <= 0) return "";
  const filledExact = Math.max(0, Math.min(cols, kin.rpm * cols));
  const fullCells = Math.floor(filledExact);
  const partialIdx = Math.min(8, Math.round((filledExact - fullCells) * 8));
  const redlineStart = Math.floor(cols * 0.82);
  const pulseCol = kin.activeBurst ? Math.floor(kin.beamProgress * Math.max(1, fullCells)) : (kin.frameIndex * 2) % Math.max(1, cols);
  let out = "";

  for (let i = 0; i < cols; i += 1) {
    const isRedZone = i >= redlineStart;
    const isFilled = i < fullCells || (i === fullCells && partialIdx > 0);
    if (!isFilled) {
      out += theme.fg(isRedZone && kin.level !== "off" ? "error" : "dim", i === redlineStart ? "┆" : "░");
      continue;
    }
    const isHead = i === fullCells || (partialIdx === 0 && i === fullCells - 1);
    const ch = pickTachFilledGlyph({ index: i, fullCells, partialIdx, pulseCol, isHead, isRedZone, kin, effectsMode });
    out += styleTachFilledCell({
      ch, ratio: cols > 1 ? i / (cols - 1) : 1, distToPulse: Math.abs(i - pulseCol),
      isHead, isRedZone, kin, effectsMode, theme, truecolor, isLight,
    });
  }
  return out;
}

function styleRoarBarCell(amp: number, ctx: {
  readonly kin: EffortKinematics;
  readonly effectsMode: EffectsDisplayMode;
  readonly theme: FooterThemeAdapter;
  readonly truecolor: boolean;
  readonly isLight: boolean;
}): string {
  const { kin, effectsMode, theme, truecolor, isLight } = ctx;
  if (kin.level === "off") return theme.fg("dim", "▁");
  const ch = ROAR_BARS[Math.min(ROAR_BARS.length - 1, Math.floor(amp * ROAR_BARS.length))]!;
  if (!truecolor) {
    const tone: FooterThemeColor = amp > 0.72 ? "error" : amp > 0.44 ? "warning" : "accent";
    return amp > 0.68 ? theme.bold(theme.fg(tone, ch)) : theme.fg(tone, ch);
  }
  let fg = sampleRpmColor(Math.min(1, amp * 0.94 + kin.flash * 0.25), isLight);
  if (kin.flash > 0.4) fg = mixColors(fg, isLight ? GLIMMER_LIGHT : GLIMMER_DARK, kin.flash * 0.5, "oklch");
  const bg = effectsMode === "power" && amp > 0.8 && (kin.flash > 0.28 || kin.level === "max")
    ? resolveRadiantGlowBg(amp * kin.glow, kin.flash, isLight)
    : undefined;
  return styleEffortCellTruecolor({ ch, fg, bold: amp > 0.7, bg });
}

function renderRoarWaveform(roarCols: number, params: {
  readonly kin: EffortKinematics;
  readonly effectsMode: EffectsDisplayMode;
  readonly theme: FooterThemeAdapter;
  readonly truecolor: boolean;
  readonly isLight: boolean;
}): string {
  const { kin } = params;
  const center = (roarCols - 1) / 2;
  const half = Math.max(1, center);
  const floor = kin.roar > 0.8 ? 0.28 : 0.14;
  let out = "";
  for (let i = 0; i < roarCols; i += 1) {
    const dist = Math.abs(i - center) / half;
    const w1 = 0.5 + 0.5 * Math.sin(kin.frameIndex * 1.05 + i * 1.25);
    const w2 = 0.5 + 0.5 * Math.cos(kin.frameIndex * 0.55 - i * 2.05);
    const amp = Math.max(0, Math.min(1, kin.roar * (floor + (1 - floor) * Math.pow(w1 * 0.65 + w2 * 0.35, 0.72)) * (1 - dist * 0.24)));
    out += styleRoarBarCell(amp, params);
  }
  return out;
}

function styleSlipstreamCell(ch: string, idx: number, heat: number, params: {
  readonly kin: EffortKinematics;
  readonly theme: FooterThemeAdapter;
  readonly truecolor: boolean;
  readonly isLight: boolean;
}): string {
  const { kin, theme, truecolor, isLight } = params;
  if (!truecolor) {
    const tone: FooterThemeColor = heat > 0.78 ? "warning" : heat > 0.5 ? "error" : "dim";
    return heat > 0.75 ? theme.bold(theme.fg(tone, ch)) : theme.fg(tone, ch);
  }
  let fg = sampleRpmColor(heat, isLight);
  if (kin.flash > 0.4 && idx < 4) fg = mixColors(fg, isLight ? GLIMMER_LIGHT : GLIMMER_DARK, kin.flash * 0.6, "oklch");
  return styleEffortCellTruecolor({ ch, fg, bold: heat > 0.75 });
}

function renderExhaustSlipstream(slipCols: number, params: {
  readonly kin: EffortKinematics;
  readonly theme: FooterThemeAdapter;
  readonly truecolor: boolean;
  readonly isLight: boolean;
}): string {
  const { kin } = params;
  if (slipCols <= 0) return "";
  const speed = kin.level === "max" ? 3 : kin.level === "xhigh" ? 2 : 1;
  const density = Math.min(0.82, kin.thrust * 0.65 + kin.flash * 0.28);
  const sparks = kin.rpm > 0.75 ? SLIPSTREAM_SPARKS_HOT : SLIPSTREAM_SPARKS_MID;
  let out = "";
  for (let i = 0; i < slipCols; i += 1) {
    const falloff = 1 - (slipCols > 1 ? i / (slipCols - 1) : 0) * 0.55;
    const hash = Math.abs((i * 17 - kin.frameIndex * speed * 7 + (i % 3) * 13) % 23) / 23;
    if (kin.level === "off" || hash > density * falloff) {
      out += " ";
      continue;
    }
    const ch = i < 2 && kin.thrust > 0.72 ? "»" : sparks[(i + kin.frameIndex) % sparks.length]!;
    out += styleSlipstreamCell(ch, i, Math.max(0.15, Math.min(1, kin.rpm * falloff + kin.flash * 0.35)), params);
  }
  return out;
}

function renderRoarSpectrumAndSlipstream(params: {
  readonly cols: number;
  readonly kin: EffortKinematics;
  readonly effectsMode: EffectsDisplayMode;
  readonly theme: FooterThemeAdapter;
  readonly truecolor: boolean;
  readonly isLight: boolean;
}): string {
  if (params.cols <= 0) return "";
  const roarCols = Math.max(6, Math.min(18, Math.floor(params.cols * 0.48)));
  const gapCols = params.cols >= roarCols + 4 ? 2 : 0;
  const slipCols = Math.max(0, params.cols - roarCols - gapCols);
  return `${renderRoarWaveform(roarCols, params)}${" ".repeat(gapCols)}${renderExhaustSlipstream(slipCols, params)}`;
}

interface TelemetryRowCtx {
  readonly kin: EffortKinematics;
  readonly effectsMode: EffectsDisplayMode;
  readonly theme: FooterThemeAdapter;
  readonly truecolor: boolean;
  readonly isLight: boolean;
  readonly indent: string;
  readonly innerBudget: number;
  readonly safeWidth: number;
}

function renderTelemetryTachRow(ctx: TelemetryRowCtx): string {
  const { kin, effectsMode, theme, truecolor, isLight, indent, innerBudget, safeWidth } = ctx;
  const gearStyled = renderGearBadge(kin, effectsMode, theme, truecolor, isLight);
  const leds = safeWidth >= 66 ? renderShiftLightCluster(kin, effectsMode, theme, truecolor, isLight, false) : null;
  const rpmPlain = safeWidth >= 60 ? `${kin.rpmDisplayK.toFixed(1).padStart(4, " ")}k RPM` : `${kin.rpmDisplayK.toFixed(1).padStart(4, " ")}k`;
  const rpmHot = kin.rpm >= 0.9 || kin.flash > 0.35;
  const rpmStyled = kin.level === "off"
    ? theme.fg("dim", rpmPlain)
    : !truecolor
      ? (rpmHot ? theme.bold(theme.fg("error", rpmPlain)) : theme.fg("muted", rpmPlain))
      : styleEffortCellTruecolor({
        ch: rpmPlain,
        fg: mixColors(sampleRpmColor(Math.min(1, kin.rpm), isLight), isLight ? GLIMMER_LIGHT : GLIMMER_DARK, rpmHot ? Math.min(0.7, 0.2 + kin.flash * 0.6) : 0, "oklch"),
        bold: rpmHot,
        bg: effectsMode === "power" && kin.flash > 0.42 ? resolveRadiantGlowBg(kin.rpm, kin.flash, isLight) : undefined,
      });
  const prefixW = 4 + (leds ? 1 + leds.plainWidth : 0) + 1;
  const tachCols = Math.max(8, innerBudget - prefixW - rpmPlain.length - 2);
  const tach = renderTachometerBar({ cols: tachCols, kin, effectsMode, theme, truecolor, isLight });
  return clamp(`${indent}${gearStyled}${leds ? ` ${leds.rendered}` : ""} ${tach}  ${rpmStyled}`, safeWidth);
}

function styleRoarStatusTag(tagText: string, ctx: TelemetryRowCtx): string {
  const { kin, effectsMode, theme, truecolor, isLight } = ctx;
  if (kin.level === "off") return theme.fg("dim", tagText);
  const tagHot = kin.activeBurst || kin.level === "max";
  if (!truecolor) {
    return tagHot ? theme.bold(theme.fg(kin.level === "max" ? "error" : "warning", tagText)) : theme.fg("muted", tagText);
  }
  const fg = mixColors(sampleRpmColor(Math.min(1, kin.rpm + (tagHot ? 0.08 : -0.1)), isLight), isLight ? GLIMMER_LIGHT : GLIMMER_DARK, kin.flash * 0.55, "oklch");
  const bg = effectsMode === "power" && kin.flash > 0.42 ? resolveRadiantGlowBg(kin.rpm, kin.flash, isLight) : undefined;
  return styleEffortCellTruecolor({ ch: tagText, fg, bold: tagHot, bg });
}

function styleMaxPowerPill(pill: string, ctx: TelemetryRowCtx): string {
  const { kin, effectsMode, theme, truecolor, isLight } = ctx;
  if (!pill) return "";
  if (!truecolor) return theme.bold(theme.fg("warning", pill));
  const fg = mixColors(sampleRpmColor(1, isLight), isLight ? GLIMMER_LIGHT : GLIMMER_DARK, Math.min(0.85, 0.25 + kin.flash * 0.6), "oklch");
  const bg = effectsMode === "power" && kin.flash > 0.35 ? resolveRadiantGlowBg(0.95, kin.flash, isLight) : undefined;
  return styleEffortCellTruecolor({ ch: pill, fg, bold: true, bg });
}

function renderTelemetryRoarRow(ctx: TelemetryRowCtx): string {
  const { kin, effectsMode, theme, truecolor, isLight, indent, innerBudget, safeWidth } = ctx;
  const tagText = kin.statusTag.slice(0, 7).padEnd(7, " ");
  const gText = safeWidth >= 62 ? ` ${kin.gForce.toFixed(1)}G` : "";
  const gStyled = gText ? theme.fg(kin.gForce >= 1.5 ? "warning" : kin.level === "off" ? "dim" : "muted", gText) : "";
  const pillPlain = safeWidth >= 78 && kin.level === "max" ? (kin.flash > 0.35 ? "FULL POWER" : "MAX THRUST") : "";
  const pillStyled = styleMaxPowerPill(pillPlain, ctx);
  const spectrumCols = Math.max(8, innerBudget - (tagText.length + gText.length + 2) - (pillPlain ? pillPlain.length + 2 : 0));
  const spectrum = renderRoarSpectrumAndSlipstream({ cols: spectrumCols, kin, effectsMode, theme, truecolor, isLight });
  return clamp(`${indent}${styleRoarStatusTag(tagText, ctx)}${gStyled}  ${spectrum}${pillStyled ? `  ${pillStyled}` : ""}`, safeWidth);
}

/**
 * Renders the 2-row compact Racing Telemetry Stage for the standalone `/effort` panel:
 * - Row 1: Gear badge + F1 shift-light LEDs + sub-cell precision tachometer + live RPM
 * - Row 2: Phase/G-force badge + symmetric exhaust roar waveform + afterburner slipstream sparks
 */
export function renderEffortTelemetryStage(params: {
  readonly effort: ModelPickerEffortSnapshot;
  readonly width: number;
  readonly theme: FooterThemeAdapter;
  readonly effectsMode?: EffectsDisplayMode;
  readonly nowMs?: number;
  readonly terminalRows?: number;
}): readonly string[] {
  const { effort, width, theme, terminalRows } = params;
  const safeWidth = Math.max(0, Math.floor(width));
  const effectsMode: EffectsDisplayMode = effort.untouched ? "off" : (params.effectsMode ?? "power");
  if (!effort.adjustable || !effort.selected || effectsMode === "off") return [];
  if (safeWidth < 48 || (terminalRows !== undefined && terminalRows < 12)) return [];

  const kin = evaluateEffortKinematics(effort, effectsMode, params.nowMs ?? 0);
  const { truecolor, isLight } = detectEffortThemeMode(theme);
  const indent = " ".repeat(Math.max(1, 2 + kin.shakeOffsetX));
  // Fixed inner budget keeps the entire instrument cluster rigid during ±1 col micro-shake.
  const ctx: TelemetryRowCtx = {
    kin, effectsMode, theme, truecolor, isLight, indent,
    innerBudget: Math.max(1, safeWidth - 4),
    safeWidth,
  };
  return [renderTelemetryTachRow(ctx), renderTelemetryRoarRow(ctx)];
}
