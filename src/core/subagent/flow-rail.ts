import { type Color, colorToOklch, mixColors, parseColor, rgbColor, styleText } from "@earendil-works/pi-tui";
import type { EffectsDisplayMode } from "../config-schema.js";
import type { FooterThemeAdapter, FooterThemeColor } from "../tui/tui-primitives.js";
import type { SubagentDashboardRunRow } from "./panel-state.js";

export const FLOW_RAIL_MIN_PANEL_WIDTH = 84;
export const FLOW_RAIL_COLS = 14;
export const FLOW_RAIL_IDLE_WARN_MS = 30_000;
export const FLOW_RAIL_SURGE_DURATION_MS = 2_400;

const TRUECOLOR_FG_RE = /\x1b\[38;2;(\d+);(\d+);(\d+)m/;

type RailTone = "flow" | "warn" | "done" | "error" | "muted";
type RailLevel = 0 | 1 | 2 | 3 | 4;

interface RailCell {
  readonly glyph: string;
  readonly tone: RailTone;
  readonly level: RailLevel;
}

interface ToneRamp {
  readonly s0: Color;
  readonly s1: Color;
  readonly s2: Color;
  readonly s3: Color;
  readonly s4: Color;
}

interface RailPalette {
  readonly truecolor: boolean;
  readonly flow: ToneRamp;
  readonly warn: ToneRamp;
  readonly done: ToneRamp;
  readonly error: ToneRamp;
  readonly muted: ToneRamp;
}

interface BranchVisualState {
  readonly tone: RailTone;
  readonly active: boolean;
  readonly waiting: boolean;
  readonly dashed: boolean;
  readonly isError: boolean;
  readonly surgePos: number | null;
  readonly speed: number;
  readonly seed: number;
}

export interface FlowRailRenderOptions {
  readonly rows: readonly SubagentDashboardRunRow[];
  readonly focusedIndex: number;
  readonly nowMs: number;
  readonly theme: FooterThemeAdapter;
  readonly effectsMode: EffectsDisplayMode;
  readonly cols?: number;
}

function parseRgbFromAnsi(ansi: string | undefined): Color | null {
  if (!ansi) return null;
  const match = TRUECOLOR_FG_RE.exec(ansi);
  if (!match?.[1] || !match[2] || !match[3]) return null;
  return rgbColor(Number(match[1]), Number(match[2]), Number(match[3]));
}

function readThemeColor(theme: FooterThemeAdapter, token: FooterThemeColor, fallback: Color): Color {
  const sample = theme.getFgAnsi?.(token) ?? theme.fg(token, "x");
  return parseRgbFromAnsi(sample) ?? fallback;
}

function buildToneRamp(base: Color, anchor: Color, peak: Color, isLight: boolean): ToneRamp {
  if (isLight) {
    return {
      s0: mixColors(base, anchor, 0.68, "oklch"),
      s1: mixColors(base, anchor, 0.45, "oklch"),
      s2: base,
      s3: mixColors(base, peak, 0.28, "oklch"),
      s4: mixColors(base, peak, 0.52, "oklch"),
    };
  }
  return {
    s0: mixColors(base, anchor, 0.68, "oklch"),
    s1: mixColors(base, anchor, 0.44, "oklch"),
    s2: base,
    s3: mixColors(base, peak, 0.36, "oklch"),
    s4: mixColors(base, peak, 0.64, "oklch"),
  };
}

function buildMutedRamp(base: Color, anchor: Color, peak: Color): ToneRamp {
  return {
    s0: mixColors(base, anchor, 0.25, "oklch"),
    s1: base,
    s2: mixColors(base, peak, 0.22, "oklch"),
    s3: mixColors(base, peak, 0.42, "oklch"),
    s4: mixColors(base, peak, 0.62, "oklch"),
  };
}

function buildRailPalette(theme: FooterThemeAdapter): RailPalette {
  const accentRaw = parseRgbFromAnsi(theme.getFgAnsi?.("accent") ?? theme.fg("accent", "x"));
  const truecolor = accentRaw !== null;
  const text = readThemeColor(theme, "text", parseColor("#e4e4e7"));
  const isLight =
    theme.appearance === "light" ||
    (theme.appearance !== "dark" && truecolor && colorToOklch(text).l < 0.55);

  const anchor = parseColor(isLight ? "#f5f5f5" : "#141414");
  const peak = parseColor(isLight ? "#141414" : "#ffffff");
  const accent = accentRaw ?? parseColor("#ef4444");
  const warning = readThemeColor(theme, "warning", parseColor("#f59e0b"));
  const success = readThemeColor(theme, "success", parseColor("#34d399"));
  const error = readThemeColor(theme, "error", parseColor("#f87171"));
  const muted = readThemeColor(theme, "border", parseColor("#71717a"));

  return {
    truecolor,
    flow: buildToneRamp(accent, anchor, peak, isLight),
    warn: buildToneRamp(warning, anchor, peak, isLight),
    done: buildToneRamp(success, anchor, peak, isLight),
    error: buildToneRamp(error, anchor, peak, isLight),
    muted: buildMutedRamp(muted, anchor, peak),
  };
}

/** Dual-peak cardiac lub-dub pulse in `[0, 1]`. */
export function evaluateHeartbeat(phase: number): number {
  const frac = phase - Math.floor(phase);
  const a = (frac - 0.17) / 0.075;
  const b = (frac - 0.42) / 0.095;
  return Math.min(1, Math.exp(-a * a) + 0.55 * Math.exp(-b * b));
}

function hashSeed(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 1000) / 1000;
}

function classifyBranch(row: SubagentDashboardRunRow, nowMs: number, animated: boolean): BranchVisualState {
  const seed = hashSeed(row.item.id);
  if (row.kind === "running") {
    const idleMs = row.item.lastActivityAt !== undefined ? Math.max(0, nowMs - row.item.lastActivityAt) : 0;
    const waiting = idleMs >= FLOW_RAIL_IDLE_WARN_MS;
    const paceBoost = Math.min(0.45, row.item.toolCalls * 0.035);
    return {
      tone: waiting ? "warn" : "flow",
      active: true,
      waiting,
      dashed: false,
      isError: false,
      surgePos: null,
      speed: waiting ? 0.38 : 0.58 + paceBoost,
      seed,
    };
  }
  const h = row.item;
  if (h.status === "completed") {
    const age = nowMs - h.completedAt;
    const surgePos =
      animated && age >= 0 && age < FLOW_RAIL_SURGE_DURATION_MS
        ? 1 - age / FLOW_RAIL_SURGE_DURATION_MS
        : null;
    return {
      tone: "done",
      active: false,
      waiting: false,
      dashed: false,
      isError: false,
      surgePos,
      speed: 0,
      seed,
    };
  }
  const isError = h.status === "error" || h.status === "timeout";
  return {
    tone: isError ? "error" : "muted",
    active: false,
    waiting: false,
    dashed: true,
    isError,
    surgePos: null,
    speed: 0,
    seed,
  };
}

function pickRampColor(ramp: ToneRamp, level: RailLevel): Color {
  if (level === 0) return ramp.s0;
  if (level === 1) return ramp.s1;
  if (level === 2) return ramp.s2;
  if (level === 3) return ramp.s3;
  return ramp.s4;
}

function fallbackToken(tone: RailTone, level: RailLevel): FooterThemeColor {
  if (tone === "warn") return "warning";
  if (tone === "done") return level >= 2 ? "success" : "borderMuted";
  if (tone === "error") return "error";
  if (tone === "muted") return "borderMuted";
  return level >= 2 ? "accent" : "border";
}

function styleRailRun(
  text: string,
  tone: RailTone,
  level: RailLevel,
  theme: FooterThemeAdapter,
  palette: RailPalette,
): string {
  if (!palette.truecolor) {
    const styled = theme.fg(fallbackToken(tone, level), text);
    return level >= 4 ? theme.bold(styled) : styled;
  }
  const fg = pickRampColor(palette[tone], level);
  return styleText(text, { fg, bold: level >= 4 }, "truecolor");
}

function renderCellsLine(cells: readonly RailCell[], theme: FooterThemeAdapter, palette: RailPalette): string {
  let line = "";
  let run = "";
  let curKey = "";
  let curTone: RailTone = "muted";
  let curLevel: RailLevel = 0;

  const flush = () => {
    if (!run) return;
    line += curKey === "blank" ? run : styleRailRun(run, curTone, curLevel, theme, palette);
    run = "";
  };

  for (const cell of cells) {
    const key = cell.glyph === " " ? "blank" : `${cell.tone}:${cell.level}`;
    if (key !== curKey) {
      flush();
      curKey = key;
      curTone = cell.tone;
      curLevel = cell.level;
    }
    run += cell.glyph;
  }
  flush();
  return line;
}

function elevateLevel(level: RailLevel, focused: boolean): RailLevel {
  if (!focused || level >= 4) return level;
  return (level + 1) as RailLevel;
}

function buildHubCells(
  anyRunning: boolean,
  allWaiting: boolean,
  beat: number,
  animated: boolean,
  focusedPath: boolean,
  includeBridge: boolean,
): RailCell[] {
  if (!anyRunning) {
    const level: RailLevel = focusedPath ? 3 : 1;
    const hub: RailCell = { glyph: focusedPath ? "◈" : "◇", tone: "muted", level };
    if (!includeBridge) return [hub];
    return [hub, { glyph: focusedPath ? "━" : "─", tone: "muted", level }];
  }
  const tone: RailTone = allWaiting ? "warn" : "flow";
  const hubBase: RailLevel = animated && beat > 0.45 ? 4 : 3;
  const hub: RailCell = { glyph: "◈", tone, level: elevateLevel(hubBase, focusedPath) };
  if (!includeBridge) return [hub];
  const bridgeBase: RailLevel = animated && beat > 0.35 ? 3 : 2;
  return [hub, { glyph: "━", tone, level: elevateLevel(bridgeBase, focusedPath) }];
}

function resolveJunctionGlyph(idx: number, totalRows: number, heavy: boolean): string {
  if (idx === 0) return heavy ? "┳" : "┬";
  if (idx === totalRows - 1) return heavy ? "┗" : "╰";
  return heavy ? "┣" : "├";
}

function buildJunctionCell(params: {
  readonly idx: number;
  readonly totalRows: number;
  readonly branch: BranchVisualState;
  readonly focused: boolean;
  readonly trunkActive: boolean;
  readonly trunkFocused: boolean;
  readonly allWaiting: boolean;
}): RailCell {
  const { idx, totalRows, branch, focused, trunkActive, trunkFocused, allWaiting } = params;
  const branchHot = branch.active || branch.surgePos !== null;
  const heavy = branchHot || focused || trunkActive || trunkFocused;
  const glyph = resolveJunctionGlyph(idx, totalRows, heavy);
  if (branchHot || focused) {
    const tone: RailTone = branch.active || branch.surgePos !== null ? branch.tone : "flow";
    const level: RailLevel = focused ? 3 : 2;
    return { glyph, tone, level };
  }
  if (trunkActive || trunkFocused) {
    return { glyph, tone: allWaiting ? "warn" : "flow", level: trunkFocused ? 2 : 1 };
  }
  return { glyph, tone: branch.isError ? "error" : "muted", level: 1 };
}

function buildWaitingChannelCells(
  len: number,
  seed: number,
  focused: boolean,
  animated: boolean,
  timeSec: number,
): RailCell[] {
  const mid = Math.floor(len / 2);
  const pulse = animated ? 0.5 + 0.5 * Math.sin(timeSec * 3.0 + seed * 6.28) : 0.65;
  const out: RailCell[] = [];
  for (let i = 0; i < len; i += 1) {
    const isNode = i === mid;
    const near = Math.abs(i - mid) === 1;
    const base: RailLevel = isNode ? (pulse > 0.45 ? 4 : 3) : near && pulse > 0.35 ? 3 : 1;
    out.push({ glyph: isNode ? "◈" : "═", tone: "warn", level: elevateLevel(base, focused) });
  }
  return out;
}

function buildActiveChannelCells(
  len: number,
  branch: BranchVisualState,
  focused: boolean,
  animated: boolean,
  timeSec: number,
): RailCell[] {
  if (branch.waiting) return buildWaitingChannelCells(len, branch.seed, focused, animated, timeSec);
  if (!animated) {
    const level: RailLevel = focused ? 3 : 2;
    return Array.from({ length: len }, () => ({ glyph: "━", tone: "flow", level }));
  }

  const wavePos = (timeSec * branch.speed + branch.seed) % 1;
  const beadIdx = Math.min(len - 1, Math.floor(wavePos * len));
  const out: RailCell[] = [];
  for (let i = 0; i < len; i += 1) {
    if (i === beadIdx) {
      out.push({ glyph: "●", tone: "flow", level: 4 });
      continue;
    }
    const behind = ((wavePos - (i + 0.5) / len) % 1 + 1) % 1;
    const base: RailLevel = behind < 0.24 ? 3 : behind < 0.5 ? 2 : 1;
    out.push({ glyph: "━", tone: "flow", level: elevateLevel(base, focused) });
  }
  return out;
}

function buildSurgeChannelCells(len: number, surgePos: number, focused: boolean): RailCell[] {
  const surgeIdx = Math.max(0, Math.min(len - 1, Math.floor(surgePos * len)));
  const out: RailCell[] = [];
  for (let i = 0; i < len; i += 1) {
    if (i === surgeIdx) {
      out.push({ glyph: "●", tone: "done", level: 4 });
      continue;
    }
    const trail = (i + 0.5) / len - surgePos;
    if (trail >= 0 && trail < 0.28) out.push({ glyph: "━", tone: "done", level: 3 });
    else if (trail >= 0 && trail < 0.52) out.push({ glyph: "─", tone: "done", level: 2 });
    else out.push({ glyph: "─", tone: "done", level: focused ? 2 : 1 });
  }
  return out;
}

function buildSettledChannelCells(len: number, branch: BranchVisualState, focused: boolean): RailCell[] {
  if (branch.dashed) {
    const level: RailLevel = focused ? 2 : 1;
    return Array.from({ length: len }, (_, i) => ({
      glyph: i % 2 === 1 && i < len - 1 ? "·" : " ",
      tone: branch.tone,
      level,
    }));
  }
  if (branch.surgePos !== null) {
    return buildSurgeChannelCells(len, branch.surgePos, focused);
  }
  const level: RailLevel = focused ? 2 : 1;
  return Array.from({ length: len }, () => ({ glyph: "─", tone: branch.tone, level }));
}

function buildConnectorCell(
  branch: BranchVisualState,
  focused: boolean,
  animated: boolean,
  timeSec: number,
): RailCell {
  if (branch.active) {
    const tipHot = animated && !branch.waiting && ((timeSec * branch.speed + branch.seed) % 1) > 0.78;
    const level: RailLevel = tipHot || focused ? 4 : 3;
    return { glyph: "▸", tone: branch.tone, level };
  }
  if (branch.isError) {
    return { glyph: "×", tone: "error", level: focused ? 3 : 2 };
  }
  if (branch.surgePos !== null) {
    return { glyph: "·", tone: "done", level: branch.surgePos > 0.72 ? 4 : 3 };
  }
  return { glyph: "·", tone: branch.tone, level: focused ? 2 : 1 };
}

export function hasActiveFlowRailAnimation(
  rows: readonly SubagentDashboardRunRow[],
  nowMs: number,
  effectsMode: EffectsDisplayMode,
): boolean {
  if (effectsMode === "off") return false;
  for (const row of rows) {
    if (row.kind === "running") return true;
    if (row.item.status === "completed") {
      const age = nowMs - row.item.completedAt;
      if (age >= 0 && age < FLOW_RAIL_SURGE_DURATION_MS) return true;
    }
  }
  return false;
}

/**
 * Renders a crisp box-drawing light-flow tree rail aligned 1:1 with visible Runs rows.
 * Renders a static tree when `effectsMode === "off"` (zero timers); flowing OKLCH
 * wave crests, moving pulse beads, amber idle warnings, and completion return surges
 * animate smoothly when enabled.
 */
export function renderSubagentFlowRail(options: FlowRailRenderOptions): string[] {
  const { rows, focusedIndex, nowMs, theme, effectsMode } = options;
  const cols = Math.floor(options.cols ?? FLOW_RAIL_COLS);
  if (rows.length === 0 || cols < 6) return [];

  const animated = effectsMode !== "off";
  const timeSec = animated ? (nowMs % 3_600_000) / 1000 : 0;
  const branches = rows.map((row) => classifyBranch(row, nowMs, animated));
  const runningBranches = branches.filter((b) => b.active);
  const anyRunning = runningBranches.length > 0;
  const allWaiting = anyRunning && runningBranches.every((b) => b.waiting);
  const beat = animated && anyRunning ? evaluateHeartbeat((timeSec * 68) / 60) : 0;

  let lastActiveIdx = -1;
  for (let i = 0; i < branches.length; i += 1) {
    if (branches[i]!.active || branches[i]!.surgePos !== null) lastActiveIdx = i;
  }

  const palette = buildRailPalette(theme);
  const singleRow = rows.length === 1;
  const channelLen = singleRow ? cols - 3 : cols - 5;
  const blankCell: RailCell = { glyph: " ", tone: "muted", level: 0 };

  return branches.map((branch, idx) => {
    const focused = idx === focusedIndex;
    const cells: RailCell[] = [];
    if (singleRow) {
      cells.push(...buildHubCells(anyRunning, allWaiting, beat, animated, focused, false));
    } else if (idx === 0) {
      cells.push(...buildHubCells(anyRunning, allWaiting, beat, animated, focusedIndex >= 0, true));
      cells.push(buildJunctionCell({
        idx, totalRows: rows.length, branch, focused,
        trunkActive: lastActiveIdx >= 0, trunkFocused: focusedIndex >= 0, allWaiting,
      }));
    } else {
      cells.push(blankCell, blankCell);
      cells.push(buildJunctionCell({
        idx, totalRows: rows.length, branch, focused,
        trunkActive: idx <= lastActiveIdx, trunkFocused: idx <= focusedIndex, allWaiting,
      }));
    }

    const channel = branch.active
      ? buildActiveChannelCells(channelLen, branch, focused, animated, timeSec)
      : buildSettledChannelCells(channelLen, branch, focused);
    cells.push(...channel, buildConnectorCell(branch, focused, animated, timeSec), blankCell);
    return renderCellsLine(cells, theme, palette);
  });
}
