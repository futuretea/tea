import type { Theme, ThemeStyle } from "@earendil-works/pi-coding-agent";

// Seven rows of 2×4 Braille cells. Higher inks take priority within a cell.
const HEIGHT = 28;
const DOTS = [1, 8, 2, 16, 4, 32, 64, 128];

export type Cell = [glyph: string, ink: number, background?: "borderMuted" | "toolPendingBg"];

export class BrailleGrid {
  readonly rows = HEIGHT / 4;
  private readonly dots: Uint8Array;
  readonly width: number;

  constructor(columns: number) {
    this.width = columns * 2;
    this.dots = new Uint8Array(this.width * HEIGHT);
  }

  point(x: number, y: number, ink: number): void {
    if (x >= 0 && x < this.width && y >= 0 && y < HEIGHT) this.dots[y * this.width + x] = ink;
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

export function renderRow(
  theme: Theme, columns: number, palette: readonly ThemeStyle["fg"][], cell: (x: number) => Cell,
): string {
  let line = "", run = "", ink = 0, bg: Cell[2];
  function flush(): void {
    const fg = palette[ink];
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
