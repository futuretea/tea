import type { Theme } from "@earendil-works/pi-coding-agent";

export interface RideFrame {
  readonly distance: number;
  readonly position: number;
  readonly speed: number;
  readonly holding: boolean;
}

// Seven rows of 2×4 Braille cells. A brighter ink wins when dots share a cell.
const INK = [undefined, "borderMuted", "border", "accent", "syntaxKeyword", "syntaxFunction", "mdCode", "warning"] as const;
const HEIGHT = 28;
const BIKE_LEN = 47;
const AXLES = [9, 37];
const RADIUS = 7.15;
const DOTS = [1, 8, 2, 16, 4, 32, 64, 128];

type Cell = [glyph: string, ink: number, background?: "borderMuted" | "toolPendingBg"];

class Road {
  readonly dots: Uint8Array;
  readonly width: number;

  constructor(columns: number) {
    this.width = columns * 2;
    this.dots = new Uint8Array(this.width * HEIGHT);
  }

  point(x: number, y: number, ink: number): void {
    if (x >= 0 && x < this.width) this.dots[y * this.width + x] = ink;
  }

  line(x: number, y: number, endX: number, endY: number, ink: number): void {
    const steps = Math.max(1, Math.ceil(Math.hypot(endX - x, endY - y)));
    for (let i = 0; i <= steps; i++) {
      this.point(Math.round(x + (endX - x) * i / steps), Math.round(y + (endY - y) * i / steps), ink);
    }
  }

  cell(x: number, y: number): Cell {
    const start = y * 4 * this.width + 2 * x;
    let bits = 0, ink = 0;
    for (let i = 0; i < 8; i++) {
      const dot = this.dots[start + (i >> 1) * this.width + (i & 1)]!;
      if (dot) bits |= DOTS[i]!;
      ink = Math.max(ink, dot);
    }
    return [bits ? String.fromCharCode(0x2800 + bits) : " ", ink];
  }
}

function drawRoad(road: Road, rear: number, { distance, speed }: RideFrame): void {
  const shift = Math.floor(distance * 1.14);
  for (let x = 0; x < road.width; x++) {
    const dash = (x + shift) % 26;
    if (dash < 11) road.point(x, 27, dash < 3 ? 3 : 2);
    if ((x + Math.floor(distance * 0.47)) % 36 < 5) road.point(x, 25, 1);
    if ((x + Math.floor(distance * 0.32)) % 57 < Math.floor(speed * 10)) road.point(x, 3, 1);
    if (x <= rear + BIKE_LEN + 2) continue;
    if ((x + Math.floor(distance * 0.77)) % 43 < Math.floor(speed * 14)) road.point(x, 18, 2);
    if ((x + Math.floor(distance * 0.37) + 21) % 61 < Math.floor(speed * 9)) road.point(x, 8, 1);
  }
  road.line(rear + 2, 26, rear + BIKE_LEN - 2, 26, 1);
  for (const axle of AXLES) road.line(rear + axle - 1, 26, rear + axle + 1, 26, 2);
  if (!speed) return;
  // Separate parallax layers: far lights, wake, and near pavement.
  for (const [y, rate, period, span] of [[10, 0.65, 29, 7], [8, 0.35, 41, 10], [25, 0.93, 33, 13]] as const) {
    const first = rear - 4 - Math.floor(distance * rate) % period;
    for (let x = first; x > 0; x -= period) {
      road.line(Math.max(1, x - Math.round(span * speed)), y, x, y, x === first ? 2 : 1);
    }
  }
}

function wheel(road: Road, cx: number, heat: number, frame: RideFrame): void {
  const spin = frame.distance / RADIUS;
  for (let y = -8; y <= 8; y++) {
    for (let x = -9; x <= 9; x++) {
      const r = Math.hypot(x / (RADIUS * 1.12), y / RADIUS);
      if (r > 1.02) continue;
      const angle = 2 * (Math.atan2(y, x) - spin);
      let ink = r > 0.74 ? heat : 0;
      if (r > 0.78 && r < 0.98 && Math.cos(angle) > 0.75) ink = frame.speed ? 4 : 3;
      if (r < 0.25 || (r > 0.43 && r < 0.59 && Math.sin(angle + 0.3) > 0.24)) ink = 2;
      road.point(cx + x, 17 + y, ink);
    }
  }
}

function bike(road: Road, rear: number, frame: RideFrame): void {
  const heat = frame.holding ? 7 : frame.speed ? 3 : 2;
  function path(ink: number, ...xy: number[]): void {
    for (let i = 2; i < xy.length; i += 2) {
      road.line(rear + xy[i - 2]!, xy[i - 1]!, rear + xy[i]!, xy[i + 1]!, ink);
    }
  }
  // Fairing, frame and belly pan.
  path(heat, 0,13, 5,10, 12,10, 17,11, 23,11, 30,8, 37,8, 43,11, 46,15);
  path(4, 1,12, 6,9, 12,9, 18,12, 25,12, 32,9, 38,9, 44,12);
  path(2, 13,13, 19,15, 29,14, 33,10);
  path(heat, 10,18, 17,15, 22,15, 19,20, 28,20, 32,15, 37,14);
  path(heat, 12,21, 16,23, 26,23, 32,18);
  path(4, 14,22, 23,22, 26,21);
  // Tucked rider, helmet and visor.
  path(3, 12,10, 16,6, 22,3, 26,3, 29,7, 33,8);
  path(4, 14,9, 19,5, 24,4, 27,6);
  path(2, 15,11, 20,8, 27,6);
  path(3, 22,6, 25,9, 32,9);
  path(5, 25,3, 26,1, 30,1, 32,3, 30,6, 27,6, 25,4);
  path(4, 28,3, 32,3);
  path(4, 11,10, 14,8, 19,7);
  path(2, 14,16, 18,19, 23,16, 27,15);
  path(4, 20,13, 27,13);
  path(3, 4,8, 10,8, 14,9);
  for (const axle of AXLES) wheel(road, rear + axle, heat, frame);
  path(4, 11,17, 16,15, 20,15, 18,17);
  path(heat, 19,19, 25,19, 27,17, 32,16);
  path(4, 14,21, 19,21);
  if (frame.speed) path(6, 46,16, BIKE_LEN + Math.round(frame.speed * 4),16);
}

function wallCrest(i: number, d: number, frame: RideFrame): Cell {
  const pulse = i > 1 && (i - Math.floor(frame.distance * 0.38) + 1024) % 24 === 0;
  const ink = frame.holding ? 7 : pulse || d < 0.15 ? 4 : d < 0.52 ? 3 : d < 0.81 ? 2 : 1;
  return [d < 0.30 ? "▄" : d < 0.75 ? "▃" : "▁", ink];
}

function wallCore(d: number, frame: RideFrame): Cell {
  const glyph = d < 0.15 ? "█" : d < 0.38 ? "▓" : d < 0.61 ? "▒" : d < 0.86 ? "░" : "⠤";
  const ink = frame.holding ? 2 : d < 0.43 ? 3 : d < 0.73 ? 2 : 1;
  return [glyph, ink, d < 0.40 ? "borderMuted" : d < 0.86 ? "toolPendingBg" : undefined];
}

function lightWall(row: number, i: number, length: number, frame: RideFrame): Cell {
  const d = i / length;
  if (row === 3) return wallCrest(i, d, frame);
  if (row === 4) return wallCore(d, frame);
  return [d < 0.48 ? "▔" : "⠉", frame.holding ? 2 : d < 0.37 ? 3 : d < 0.64 ? 2 : 1];
}

function renderRow(theme: Theme, columns: number, cell: (x: number) => Cell): string {
  let line = "", run = "", ink = 0, bg: Cell[2];
  function flush(): void {
    const fg = INK[ink];
    line += fg ? theme.style(run, { fg, bg: bg && theme.colors[bg] }) : run;
    run = "";
  }
  for (let x = 0; x < columns; x++) {
    const [glyph, nextInk, nextBg] = cell(x);
    if (ink !== nextInk || bg !== nextBg) flush();
    ink = nextInk;
    bg = nextBg;
    run += glyph;
  }
  flush();
  return line;
}

export function renderRideTrack(columns: number, theme: Theme, frame: RideFrame): string[] {
  if (columns < 32) return [];
  const road = new Road(columns);
  const rear = Math.round(3 + (road.width - BIKE_LEN - 7) * (0.13 + 0.81 * frame.position));
  drawRoad(road, rear, frame);
  bike(road, rear, frame);
  const end = Math.ceil(rear / 2);
  const trail = frame.holding ? 4 : frame.speed ? Math.max(2, Math.round(columns * (0.022 + 0.54 * frame.speed))) : 0;
  const length = Math.min(end - 1, trail);
  return Array.from({ length: HEIGHT / 4 }, (_, y) => renderRow(theme, columns, (x) => {
    const i = end - 1 - x;
    return y >= 3 && y <= 5 && i >= 0 && i < length ? lightWall(y, i, length, frame) : road.cell(x, y);
  }));
}
