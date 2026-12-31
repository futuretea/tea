import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { mixColors } from "@earendil-works/pi-tui";
import type { EffectsPreset } from "../../../core/config-schema.js";
import { type EffectiveEffectsState, TUI_EFFECTS_CHANGED_EVENT } from "../../../core/config/display-config.js";
import type { FooterThemeAdapter } from "../../../core/tui/tui-primitives.js";
import { BrailleGrid } from "./braille-grid.js";
import { getPresetPalette } from "./power-mode-render.js";

// Reserve the same two columns for the last curl on every wide frame.
const BLOCK = ["▀█▀ █▀▀ ▄▀█", " █  ██▄ █▀█"] as const;
const BLOCK_WIDTH = BLOCK[0].length;
const CURL = "  ";
const COMPACT = ["tea"] as const;
export const WORDMARK_MIN_WIDTH = 52;
export const WORDMARK_END = 30;

export class WordmarkIntro {
  frameIndex = 0;
  private timer?: ReturnType<typeof setInterval>;
  private unsubscribe?: () => void;
  private repaint?: () => void;

  constructor(pi: ExtensionAPI) {
    this.unsubscribe = pi.events?.on?.(TUI_EFFECTS_CHANGED_EVENT, () => this.finish(true));
  }

  // Start on first paint so a slow session_start cannot swallow the transition.
  start(quiet: boolean, repaint: () => void): void {
    if (this.timer || this.frameIndex === WORDMARK_END) return;
    this.repaint = repaint;
    const start = performance.now();
    const duration = quiet ? 600 : 1200;
    this.timer = setInterval(() => {
      const progress = (performance.now() - start) / duration;
      this.frameIndex = Math.round(progress * WORDMARK_END);
      if (this.frameIndex >= WORDMARK_END) this.finish();
      repaint();
    }, quiet ? 60 : 40);
    this.timer.unref();
  }

  finish(redraw = false): void {
    this.frameIndex = WORDMARK_END;
    clearInterval(this.timer);
    this.timer = undefined;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (redraw) this.repaint?.();
    this.repaint = undefined;
  }
}

function drawMist(preset: EffectsPreset, progress: number): BrailleGrid {
  const grid = new BrailleGrid(BLOCK_WIDTH + CURL.length);
  for (let x = 0; x < grid.width; x++) {
    if (preset === "flames") {
      const tip = Math.round(3 + Math.sin(x * 1.8 - progress * 15) * 1.3 + Math.sin(x * 0.53 + progress * 9));
      grid.line(x, tip, x, 7, 2);
      grid.point(x, tip - 2, 1);
      continue;
    }
    if (preset === "fireworks" || preset === "magic") {
      const y = 7 - Math.floor((x * 3 + progress * 15) % 8);
      grid.point(x, y, 2);
      if (x % 3 === 0) grid.point(x, 7 - y, 1);
      continue;
    }
    // Two intertwined strands of tea steam.
    const phase = x * 0.52 - progress * 5;
    const crest = Math.round(3.5 + Math.sin(phase) * 2.8);
    grid.point(x, Math.round(3.5 + Math.sin(phase + 2.6) * 1.9), 1);
    grid.point(x, crest, 2);
    grid.point(x, crest + (crest > 3 ? -1 : 1), 2);
  }
  return grid;
}

type WordmarkTheme = FooterThemeAdapter & Partial<Pick<Theme, "style">>;

function sweepColumn(x: number, preset: EffectsPreset): number {
  if (x >= BLOCK_WIDTH && (preset === "fireworks" || preset === "magic")) return Infinity;
  const radial = Math.abs(2 * x - (BLOCK_WIDTH - 1));
  if (preset === "fireworks") return radial;
  if (preset === "magic") return BLOCK_WIDTH - 1 - radial;
  return x;
}

function paintMist(
  theme: WordmarkTheme, grid: BrailleGrid, x: number, y: number,
  preset: EffectsPreset, palette: ReturnType<typeof getPresetPalette>,
): string {
  const [dot, ink] = grid.cell(x, y);
  const fg = preset === "fireworks" ? palette.hues[x % palette.hues.length]! : ink === 2 ? palette.mid : palette.blaze;
  return theme.style?.(dot, { fg }) ?? theme.fg(ink === 2 ? "accent" : "warning", dot);
}

export function renderStartupWordmark(
  theme: WordmarkTheme, compact: boolean, frame: number, effects?: EffectiveEffectsState,
): string[] {
  const rows = compact ? COMPACT : BLOCK.map(row => row + CURL);
  const accent = (glyph: string) => theme.bold(theme.fg("accent", glyph));
  if (!effects?.enabled || frame >= WORDMARK_END) return rows.map(accent);
  if (frame === 0) return rows.map(row => theme.fg("dim", row));

  const { preset } = effects;
  const progress = frame / WORDMARK_END;
  const palette = getPresetPalette(preset, theme.appearance === "light");
  const mist = compact || effects.mode === "subtle" ? undefined : drawMist(preset, progress);
  const radius = mist ? 1.9 : 0;
  const length = compact ? COMPACT[0].length : BLOCK_WIDTH;
  const front = -radius + (length + 2 * radius + 2) * progress;

  function cell(glyph: string, x: number, y: number): string {
    const column = mist ? sweepColumn(x, preset) : x;
    const distance = front - column - y * 0.45;
    if (distance < -radius) return theme.fg("dim", glyph);
    if (mist && distance < radius) return paintMist(theme, mist, x, y, preset, palette);
    const wake = distance - radius;
    if (wake >= 2.5) return accent(glyph);
    const fg = mixColors(palette.hot, palette.mid, wake / 2.5, "oklch");
    return theme.style?.(glyph, { fg, bold: true }) ?? theme.bold(theme.fg("text", glyph));
  }

  return rows.map((row, y) => Array.from(row, (glyph, x) => cell(glyph, x, y)).join(""));
}
