import type { Theme, ThemeStyle } from "@earendil-works/pi-coding-agent";
import { parseColor } from "@earendil-works/pi-tui";
import { BrailleGrid, renderRow } from "./braille-grid.js";

// 1: faint grid/tail, 2: fading phosphor, 3: arterial crimson, 4: vivid scarlet, 5: hot coral, 6: white-hot tip/glint, 7: amber hold.
const DARK_INK: readonly ThemeStyle["fg"][] = [
  undefined,
  ...["#4a141c", "#861626", "#c91b31", "#f73b49", "#ff9c8a", "#fff2ea", "#f5b841"].map(parseColor),
];
const LIGHT_INK: readonly ThemeStyle["fg"][] = [
  undefined,
  ...["#d4b2b7", "#b03c4b", "#a61326", "#d61a30", "#7a0a18", "#32060c", "#b45309"].map(parseColor),
];

const BASE_Y = 18;
const ERASE_GAP_RATIO = 0.11;

export interface PulseFrame {
  readonly phase: number;
  readonly speed: number;
  readonly holding: boolean;
  readonly forking: boolean;
}

function resolvePalette(theme: Theme): readonly ThemeStyle["fg"][] {
  return theme.appearance === "light" ? LIGHT_INK : DARK_INK;
}

/**
 * Evaluates a single P-QRS-T cardiac waveform vertical offset (positive = upward)
 * for normalized beat phase `u` in `[0, 1)`.
 */
function evaluateEcgOffset(u: number, amp: number, forking: boolean): number {
  const p = 2.2 * amp * Math.exp(-(((u - 0.18) / 0.036) ** 2));
  const q = -2.6 * amp * Math.exp(-(((u - 0.315) / 0.018) ** 2));
  const r = 15.8 * amp * Math.exp(-(((u - 0.365) / 0.022) ** 2));
  const s = -6.4 * amp * Math.exp(-(((u - 0.42) / 0.020) ** 2));
  const tWave = 3.8 * amp * Math.exp(-(((u - 0.635) / 0.055) ** 2));
  const echo = forking
    ? 9.8 * amp * Math.exp(-(((u - 0.505) / 0.020) ** 2)) - 2.8 * amp * Math.exp(-(((u - 0.545) / 0.018) ** 2))
    : 0;
  return p + q + r + s + tWave + echo;
}

function sampleEcgY(x: number, traceStart: number, beatPeriodPx: number, amp: number, forking: boolean): number {
  const u = (((x - traceStart) / beatPeriodPx) % 1 + 1) % 1;
  const offset = evaluateEcgOffset(u, amp, forking);
  return Math.max(1, Math.min(26, Math.round(BASE_Y - offset)));
}

function resolveHeartInk(
  u: number,
  v: number,
  isEdge: boolean,
  pulse: number,
  holding: boolean,
): number {
  if (holding) return 7;
  if (u < -0.32 && v > 0.2 && v < 0.92) return pulse > 0.35 ? 6 : 5;
  if (isEdge) return pulse > 0.45 ? 5 : 4;
  return pulse > 0.55 ? 4 : 3;
}

function isInsideHeart(u: number, v: number): boolean {
  const au = Math.abs(u);
  if (au > 1.05) return false;
  // Classic heart curve with symmetric upper V-cleft and sharp pointed lower apex
  const lift = 0.72 * Math.sqrt(au);
  const w = v - lift;
  return u * u + w * w <= 1.0;
}

function drawHeart(grid: BrailleGrid, cx: number, scale: number, pulse: number, holding: boolean): void {
  const rx = (7.4 + pulse * 0.75) * scale;
  const ry = (7.0 + pulse * 0.7) * scale;
  const cy = 15.8;
  const minX = Math.max(0, Math.floor(cx - rx - 1));
  const maxX = Math.min(grid.width - 1, Math.ceil(cx + rx + 1));
  const minY = Math.max(1, Math.floor(cy - ry * 1.45));
  const maxY = Math.min(26, Math.ceil(cy + ry * 1.15));

  for (let y = minY; y <= maxY; y += 1) {
    const v = (cy - y) / ry;
    for (let x = minX; x <= maxX; x += 1) {
      const u = (x - cx) / rx;
      if (!isInsideHeart(u, v)) continue;
      // Carve a crisp glossy crescent highlight inside the upper-left lobe
      const isHighlight = u >= -0.68 && u <= -0.38 && v >= 0.45 && v <= 0.78;
      if (isHighlight) continue;
      const isEdge =
        !isInsideHeart(u + 1.15 / rx, v) ||
        !isInsideHeart(u - 1.15 / rx, v) ||
        !isInsideHeart(u, v + 1.15 / ry);
      grid.point(x, y, resolveHeartInk(u, v, isEdge, pulse, holding));
    }
  }
}

function drawBaselineTicks(grid: BrailleGrid, traceStart: number, traceEnd: number): void {
  for (let x = traceStart; x <= traceEnd; x += 12) {
    grid.point(x, BASE_Y, 1);
  }
}

function connectEcgStep(grid: BrailleGrid, x: number, prevY: number, y: number, ink: number): void {
  const diff = y - prevY;
  if (Math.abs(diff) <= 1) {
    grid.point(x, y, ink);
    return;
  }
  const step = diff > 0 ? 1 : -1;
  const mid = Math.round((prevY + y) / 2);
  for (let py = prevY + step; py !== y + step; py += step) {
    const px = step > 0 ? (py <= mid ? x - 1 : x) : (py >= mid ? x - 1 : x);
    grid.point(px, py, ink);
  }
}

function resolveActiveTraceInk(age: number, y: number): number {
  let ink = age < 0.04 ? 6 : age < 0.16 ? 5 : age < 0.36 ? 4 : age < 0.62 ? 3 : 2;
  if (y < BASE_Y - 7 && age < 0.5 && ink < 6) ink += 1;
  return ink;
}

function resolveIdleTraceInk(y: number, holding: boolean): number {
  if (holding) return 7;
  if (y < BASE_Y - 10) return 5;
  if (y < BASE_Y - 5) return 4;
  return y !== BASE_Y ? 3 : 2;
}

function drawForkChannelTicks(grid: BrailleGrid, traceStart: number, traceEnd: number, phase: number): void {
  const shift = Math.floor(phase * 18);
  for (let x = traceStart; x <= traceEnd; x += 1) {
    const slot = ((x + shift) % 14 + 14) % 14;
    if (slot < 3) grid.point(x, 26, slot === 0 ? 4 : 2);
  }
}

function drawEcgTrace(
  grid: BrailleGrid,
  traceStart: number,
  traceEnd: number,
  frame: PulseFrame,
): number {
  const traceW = Math.max(12, traceEnd - traceStart);
  const targetBeats = Math.max(1.5, Math.min(3.2, traceW / 48));
  const beatPeriodPx = Math.max(36, Math.min(56, Math.round(traceW / targetBeats)));
  const active = frame.speed > 0.02 && !frame.holding;
  const amp = frame.holding ? 0.72 : active ? 0.62 + frame.speed * 0.38 : 0.72;

  drawBaselineTicks(grid, traceStart, traceEnd);

  const scanOffset = active ? (((frame.phase * beatPeriodPx) % traceW) + traceW) % traceW : -1;
  let prevY: number | null = null;

  for (let x = traceStart; x <= traceEnd; x += 1) {
    const y = sampleEcgY(x, traceStart, beatPeriodPx, amp, frame.forking);
    if (active) {
      const age = (((scanOffset - (x - traceStart)) % traceW) + traceW) % traceW / traceW;
      if (age > 1 - ERASE_GAP_RATIO) {
        prevY = null;
        continue;
      }
      const ink = resolveActiveTraceInk(age, y);
      if (prevY === null) grid.point(x, y, ink);
      else connectEcgStep(grid, x, prevY, y, ink);
    } else {
      const ink = resolveIdleTraceInk(y, frame.holding);
      if (prevY === null) grid.point(x, y, ink);
      else connectEcgStep(grid, x, prevY, y, ink);
    }
    prevY = y;
  }

  if (!active) return 0;

  const scanX = Math.min(traceEnd, traceStart + Math.round(scanOffset));
  const scanY = sampleEcgY(scanX, traceStart, beatPeriodPx, amp, frame.forking);
  grid.point(scanX, scanY, 6);
  if (frame.forking) drawForkChannelTicks(grid, traceStart, traceEnd, frame.phase);

  return Math.max(0, Math.min(1, (BASE_Y - scanY) / 13));
}

/**
 * Renders the 7-row `/pulse` vital-sign ECG oscilloscope scene in 2×4 Braille cells:
 * a crisp pulsing heart emblem on the left synchronized with a 1px P-QRS-T phosphor sweep trace.
 */
export function renderPulseTrack(columns: number, theme: Theme, frame: PulseFrame): string[] {
  if (columns < 32) return [];
  const grid = new BrailleGrid(columns);
  const compact = columns < 44;
  const heartX = compact ? 7.5 : 9.5;
  const heartScale = compact ? 0.78 : 1;
  const traceStart = compact ? 18 : 22;
  const traceEnd = grid.width - 2;

  const heartPulse = drawEcgTrace(grid, traceStart, traceEnd, frame);
  drawHeart(grid, heartX, heartScale, heartPulse, frame.holding);

  const palette = resolvePalette(theme);
  return Array.from({ length: grid.rows }, (_, y) => renderRow(theme, columns, palette, (x) => grid.cell(x, y)));
}
