import type { Theme } from "@earendil-works/pi-coding-agent";
import { parseColor } from "@earendil-works/pi-tui";
import { BrailleGrid, renderRow } from "./braille-grid.js";

// Horizon, ripples, surface, splash, belly, back, sun/moon, moonlight.
const DAY = [undefined, ...["#a3b5bd", "#79a6ae", "#468d93", "#247d77", "#006e5d", "#11555a", "#e4ac76", "#79a6ae"].map(parseColor)];
const NIGHT = [undefined, ...["#49636f", "#497e89", "#56988f", "#65b2ae", "#459f98", "#83d2c2", "#dadbc8", "#99bdbe"].map(parseColor)];
const SEA = 21;

// The silhouette is sampled backwards into terminal dots so rotation leaves no holes.
const DOLPHIN = [
  "................###.....................",
  ".................####...................",
  ".................#####..................",
  ".................##############.........",
  "................#################.......",
  "..............#####################.....",
  "............#######################.....",
  "####......##########################....",
  ".#####...######.......##################",
  "..#####.####..........#####..###########",
  "...#######...........#####..............",
  ".....####............###................",
  "....####............##..................",
  "...####.................................",
  "..####..................................",
  ".####...................................",
];

export interface DiveFrame {
  readonly tide: number;
  readonly swim?: number;
  readonly jump?: number;
  readonly height: number;
}

function sky(grid: BrailleGrid, night: boolean, tide: number): void {
  if (grid.width < (night ? 76 : 96)) return;
  const light = grid.width < 96 ? grid.width - 9 : Math.round(grid.width * 0.395) * 2;
  for (let y = -5; y < 5; y++) {
    for (let x = -5; x < 5; x++) {
      const radius = (x + 0.5) ** 2 + (y + 0.5) ** 2;
      const shadow = (x - 1.35) ** 2 + (y + 1.9) ** 2;
      if (night ? radius < 23 && shadow > 18 : radius < 15) grid.point(light + x, y + (night ? 8 : 10), 7);
    }
  }
  const glint = Math.round(Math.sin(2 * tide));
  grid.line(light - 9, 15, light - 3, 15, 1);
  grid.line(light + 2, 15, light + 8, 15, 1);
  grid.line(light - 2 + glint, 17, light + 2 + glint, 17, 8);
  grid.line(light - 4 - glint, 19, light + 1 - glint, 19, 2);
  grid.line(light - 2 + glint, 23, light + 4 + glint, 23, 8);
}

function water(grid: BrailleGrid, night: boolean, tide: number): void {
  for (let x = 0; x < grid.width; x++) {
    const u = Math.min(x, (grid.width - x) * 1.3) / grid.width;
    if (u < 0.19) {
      const hills = 3.2 + 1.3 * Math.sin(u * 58) + Math.sin(u * 117);
      grid.point(x, Math.round(16 - (1 - u / 0.19) * hills), 1);
    }
    if (u < 0.33 && (x + 7) % 37 > 5) grid.point(x, 16, 1);
    const crest = 0.68 * Math.sin(x * 0.101 + tide) + 0.36 * Math.cos(x * 0.16 - 2 * tide);
    if ((x + 8) % 72 > 8) grid.point(x, SEA + Math.round(crest), night ? 2 : 3);
    if ((x + 9) % 54 > 31) grid.point(x, 24 + Math.round(Math.sin(x * 0.1 + tide + 0.8)), night ? 1 : 2);
    if ((x + 4) % 46 < 12) grid.point(x, 26 + Math.round(0.6 * Math.sin(x * 0.12 + 2 * tide)), 1);
  }
}

function splash(grid: BrailleGrid, x: number, age: number): void {
  if (age < 0 || age > 2.3) return;
  for (let i = 0; i < 2; i++) {
    const v = (age - 0.32 * i) / 1.95;
    if (v < 0 || v > 1) continue;
    const half = 3 + 19 * Math.sqrt(v);
    for (let k = 0; k < half * (1 - v) * 0.86; k++) {
      const y = Math.round(22 + i * 2 + Math.sin(k / half * Math.PI) * 1.3);
      const ink = v < 0.35 ? 4 : v < 0.66 ? 2 : 1;
      grid.point(Math.round(x + half - k), y, ink);
      grid.point(Math.round(x - half + k), y, ink);
    }
  }
  for (let i = 0; i < 11; i++) {
    const v = (age - i % 3 * 0.09) / (0.58 + i % 4 * 0.09);
    if (v < 0 || v > 1) continue;
    const dx = (i % 2 ? 1 : -1) * v * (6 + i % 6 * 2.3);
    grid.point(Math.round(x + dx), Math.round(SEA - (3 + i % 5 * 1.45) * 4 * v * (1 - v)), i % 3 ? 2 : 3);
  }
}

function leap(grid: BrailleGrid, center: number, reach: number, jump: number, height: number): void {
  const q = jump * 2 - 1;
  const angle = Math.atan(1.55 * q);
  const c = Math.cos(angle), s = Math.sin(angle);
  const x = center + reach * q, y = SEA - height + (25 + height) * q * q;
  for (let j = 0; j <= SEA; j++) {
    for (let i = Math.floor(x) - 24; i <= x + 24; i++) {
      const u = (i - x) * c + (j - y) * s;
      const v = (j - y) * c - (i - x) * s;
      if (DOLPHIN[Math.round(v) + 7]?.[Math.round(u) + 22] === "#") grid.point(i, j, v < -0.7 ? 6 : 5);
    }
  }
}

function dolphin(grid: BrailleGrid, frame: DiveFrame): void {
  const center = Math.round(grid.width * 0.43);
  const reach = Math.min(38, grid.width * 0.31);
  if (frame.jump !== undefined) {
    splash(grid, center - reach * 0.55, frame.jump * 2.8 - 0.48);
    splash(grid, center + reach * 0.55, frame.jump * 2.8 - 1.96);
    if (frame.jump < 1) leap(grid, center, reach, frame.jump, frame.height);
  } else if (frame.swim !== undefined) {
    const x = Math.round(center + (frame.swim - 1) * reach * 0.55);
    const depth = Math.round(4 * Math.sin(frame.swim * Math.PI));
    grid.line(x - 7, SEA, x + 6, SEA, 4);
    for (let y = 1; y <= depth; y++) grid.line(x - 3, SEA - y, x + 2 - y, SEA - y, 5);
  }
}

export function renderDive(columns: number, theme: Theme, frame: DiveFrame): string[] {
  const grid = new BrailleGrid(columns);
  const night = theme.appearance !== "light";
  water(grid, night, frame.tide);
  sky(grid, night, frame.tide);
  dolphin(grid, frame);
  const palette = night ? NIGHT : DAY;
  return Array.from({ length: grid.rows }, (_, y) => renderRow(theme, columns, palette, x => grid.cell(x, y)));
}
