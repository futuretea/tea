import { type Color, colorToOklch, mixColors, rgbColor, styleText } from "@earendil-works/pi-tui";
import type { EffectsDisplayMode, EffectsPreset } from "../../config-schema.js";
import type { MouseHitBox } from "../action-hint.js";
import type { PrefixDriftKind } from "../prefix-fingerprint.js";
import type { FooterThemeAdapter, FooterThemeColor } from "../tui-primitives.js";

export type FooterHoverTarget = "ctx" | "usage" | "model" | "effort";
export type FooterHitBox = MouseHitBox<FooterHoverTarget>;
export type FooterCtxAnimKind = "grow" | "compact" | "threshold";
export type FooterCacheAnimKind = "hit" | "miss";

const CTX_GROW_DURATION_MS = 360;
const CTX_COMPACT_DURATION_MS = 500;
const CTX_THRESHOLD_DURATION_MS = 480;
const CACHE_HIT_DURATION_MS = 480;
const CACHE_MISS_DURATION_MS = 600;
const EFFORT_FLASH_DURATION_MS = 420;
const FOOTER_EFFECT_FRAME_MS = 72;
const LIVE_PHASE_POWER_MS = 140;
const LIVE_PHASE_SUBTLE_MS = 240;
const MIN_FRAME_DELAY_MS = 16;
const STREAM_BREATH_MS = 360;

const CTX_BAR_PARTIALS = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉"] as const;
const CTX_BAR_FULL = "█";
const CTX_BAR_EMPTY = "░";
const TRUECOLOR_FG_RE = /\x1b\[38;2;(\d+);(\d+);(\d+)m/;

const DARK_PALETTE = {
  hitBase: rgbColor(87, 211, 155),
  hitGlint: rgbColor(200, 255, 240),
  compactBase: rgbColor(79, 209, 181),
  compactGlint: rgbColor(216, 255, 247),
  missBase: rgbColor(242, 184, 75),
  missGlint: rgbColor(255, 240, 194),
} as const;

const LIGHT_PALETTE = {
  hitBase: rgbColor(22, 122, 78),
  hitGlint: rgbColor(12, 74, 50),
  compactBase: rgbColor(15, 118, 110),
  compactGlint: rgbColor(17, 94, 89),
  missBase: rgbColor(180, 83, 9),
  missGlint: rgbColor(120, 53, 15),
} as const;

type Palette = typeof DARK_PALETTE | typeof LIGHT_PALETTE;

interface CtxAnimation {
  readonly kind: FooterCtxAnimKind;
  readonly fromPercent: number;
  readonly toPercent: number;
  readonly startedAtMs: number;
  readonly durationMs: number;
}

interface CacheAnimation {
  readonly kind: FooterCacheAnimKind;
  readonly startedAtMs: number;
  readonly durationMs: number;
}

export interface FooterEffectObserveInput {
  readonly contextPercent: number | null;
  readonly mainRequestCount: number;
  readonly latestHitRate?: number;
  readonly latestCold?: boolean;
  readonly latestAvoidableMiss?: boolean;
  readonly latestPrefixDrift?: PrefixDriftKind;
  readonly effectsMode: EffectsDisplayMode;
  readonly nowMs?: number;
}

export interface FooterEffectFrame {
  readonly ctxDisplayPercent: number | null;
  readonly ctxAnimKind?: FooterCtxAnimKind;
  readonly ctxProgress: number;
  readonly cacheAnimKind?: FooterCacheAnimKind;
  readonly cacheProgress: number;
  readonly cacheSparkGlyph?: "✧" | "✦" | "◈" | "△";
  readonly effortAnimProgress?: number;
  readonly liveTick?: number;
  readonly streamPhase: 0 | 1;
  readonly active: boolean;
}

export interface FooterRenderEffects {
  readonly effectsMode: EffectsDisplayMode;
  readonly effectsPreset?: EffectsPreset;
  readonly hoveredTarget: FooterHoverTarget | null;
  readonly frame: FooterEffectFrame;
  readonly onHitBoxes?: (boxes: readonly FooterHitBox[]) => void;
}

export const STATIC_FOOTER_EFFECT_FRAME: FooterEffectFrame = {
  ctxDisplayPercent: null,
  ctxProgress: 1,
  cacheProgress: 1,
  streamPhase: 0,
  active: false,
};

function clampPercent(value: number | null): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.max(0, Math.min(100, value));
}

function easeOutCubic(t: number): number {
  const clamped = t <= 0 ? 0 : t >= 1 ? 1 : t;
  const inv = 1 - clamped;
  return 1 - inv * inv * inv;
}

function parseRgbFromAnsi(ansi: string): Color | null {
  const match = TRUECOLOR_FG_RE.exec(ansi);
  if (!match?.[1] || !match[2] || !match[3]) return null;
  return rgbColor(Number(match[1]), Number(match[2]), Number(match[3]));
}

export interface FooterColorMode {
  readonly truecolor: boolean;
  readonly isLight: boolean;
  readonly pal: Palette;
}

const DARK_MENISCUS_GLINT = rgbColor(255, 255, 255);
const LIGHT_MENISCUS_GLINT = rgbColor(20, 20, 20);

export function detectFooterColorMode(theme: FooterThemeAdapter): FooterColorMode {
  const accent = parseRgbFromAnsi(theme.getFgAnsi?.("accent") ?? theme.fg("accent", "x"));
  if (!accent) {
    const isLight = theme.appearance === "light";
    return { truecolor: false, isLight, pal: isLight ? LIGHT_PALETTE : DARK_PALETTE };
  }
  const textColor = parseRgbFromAnsi(theme.getFgAnsi?.("text") ?? theme.fg("text", "x")) ?? accent;
  const isLight = theme.appearance === "light" || (theme.appearance !== "dark" && colorToOklch(textColor).l < 0.55);
  return { truecolor: true, isLight, pal: isLight ? LIGHT_PALETTE : DARK_PALETTE };
}

function buildCtxAnimation(prevPct: number, nextPct: number, nowMs: number): CtxAnimation {
  if (nextPct <= prevPct - 8) {
    return { kind: "compact", fromPercent: prevPct, toPercent: nextPct, startedAtMs: nowMs, durationMs: CTX_COMPACT_DURATION_MS };
  }
  const crossed = (prevPct < 70 && nextPct >= 70) || (prevPct < 90 && nextPct >= 90);
  if (crossed) {
    return { kind: "threshold", fromPercent: prevPct, toPercent: nextPct, startedAtMs: nowMs, durationMs: CTX_THRESHOLD_DURATION_MS };
  }
  return { kind: "grow", fromPercent: prevPct, toPercent: nextPct, startedAtMs: nowMs, durationMs: CTX_GROW_DURATION_MS };
}

function buildCacheAnimation(input: FooterEffectObserveInput, nowMs: number): CacheAnimation | null {
  if (input.latestAvoidableMiss || input.latestPrefixDrift) {
    return { kind: "miss", startedAtMs: nowMs, durationMs: CACHE_MISS_DURATION_MS };
  }
  if (!input.latestCold && input.latestHitRate !== undefined && input.latestHitRate >= 50) {
    return { kind: "hit", startedAtMs: nowMs, durationMs: CACHE_HIT_DURATION_MS };
  }
  return null;
}

function resolveHitSparkGlyph(elapsed: number): "✧" | "✦" | "◈" {
  if (elapsed < 120) return "✧";
  if (elapsed < 280) return "✦";
  return "◈";
}

function evaluateCtxAnim(anim: CtxAnimation | null, nowMs: number): {
  readonly keep: CtxAnimation | null;
  readonly displayPercent: number | null;
  readonly kind?: FooterCtxAnimKind;
  readonly progress: number;
  readonly active: boolean;
} {
  if (!anim) return { keep: null, displayPercent: null, progress: 1, active: false };
  const elapsed = nowMs - anim.startedAtMs;
  if (elapsed < 0) return { keep: anim, displayPercent: null, progress: 1, active: false };
  if (elapsed >= anim.durationMs) return { keep: null, displayPercent: null, progress: 1, active: false };
  const progress = elapsed / anim.durationMs;
  const displayPercent = anim.fromPercent + (anim.toPercent - anim.fromPercent) * easeOutCubic(progress);
  return { keep: anim, displayPercent, kind: anim.kind, progress, active: true };
}

function evaluateCacheAnim(anim: CacheAnimation | null, nowMs: number): {
  readonly keep: CacheAnimation | null;
  readonly kind?: FooterCacheAnimKind;
  readonly progress: number;
  readonly glyph?: "✧" | "✦" | "◈" | "△";
  readonly active: boolean;
} {
  if (!anim) return { keep: null, progress: 1, active: false };
  const elapsed = nowMs - anim.startedAtMs;
  if (elapsed < 0) return { keep: anim, progress: 1, active: false };
  if (elapsed >= anim.durationMs) return { keep: null, progress: 1, active: false };
  const glyph = anim.kind === "hit" ? resolveHitSparkGlyph(elapsed) : "△";
  return { keep: anim, kind: anim.kind, progress: elapsed / anim.durationMs, glyph, active: true };
}

function evaluateEffortAnim(startedAtMs: number | null, nowMs: number): {
  readonly keep: number | null;
  readonly progress: number | undefined;
  readonly active: boolean;
} {
  if (startedAtMs === null) return { keep: null, progress: undefined, active: false };
  const elapsed = nowMs - startedAtMs;
  if (elapsed < 0) return { keep: startedAtMs, progress: undefined, active: false };
  if (elapsed >= EFFORT_FLASH_DURATION_MS) return { keep: null, progress: undefined, active: false };
  return { keep: startedAtMs, progress: elapsed / EFFORT_FLASH_DURATION_MS, active: true };
}

export class FooterEffectsTracker {
  private readonly now: () => number;
  private seeded = false;
  private lastCtxPercent: number | null = null;
  private lastMainRequests = 0;
  private lastPrefixDrift: PrefixDriftKind | undefined = undefined;
  private ctxAnim: CtxAnimation | null = null;
  private cacheAnim: CacheAnimation | null = null;
  private effortAnimStartedAtMs: number | null = null;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  reset(): void {
    this.seeded = false;
    this.lastCtxPercent = null;
    this.lastMainRequests = 0;
    this.lastPrefixDrift = undefined;
    this.ctxAnim = null;
    this.cacheAnim = null;
    this.effortAnimStartedAtMs = null;
  }

  clearAnimations(): void {
    this.ctxAnim = null;
    this.cacheAnim = null;
    this.effortAnimStartedAtMs = null;
  }

  observeEffortChange(effectsMode: EffectsDisplayMode, nowMs?: number): boolean {
    if (effectsMode === "off") return false;
    this.effortAnimStartedAtMs = nowMs ?? this.now();
    return true;
  }

  observe(input: FooterEffectObserveInput): boolean {
    const t = input.nowMs ?? this.now();
    const nextPct = clampPercent(input.contextPercent);
    const nextReqs = Math.max(0, Math.floor(input.mainRequestCount));

    if (!this.seeded || input.effectsMode === "off") {
      this.seeded = true;
      this.lastCtxPercent = nextPct;
      this.lastMainRequests = nextReqs;
      this.lastPrefixDrift = input.latestPrefixDrift;
      this.clearAnimations();
      return false;
    }

    let triggered = false;
    if (this.lastCtxPercent !== null && nextPct !== null && Math.abs(nextPct - this.lastCtxPercent) >= 0.5) {
      this.ctxAnim = buildCtxAnimation(this.lastCtxPercent, nextPct, t);
      triggered = true;
    }
    if (nextPct !== null) this.lastCtxPercent = nextPct;

    const newDrift = input.latestPrefixDrift !== undefined && input.latestPrefixDrift !== this.lastPrefixDrift;
    if (nextReqs > this.lastMainRequests || newDrift) {
      const nextCache = newDrift
        ? { kind: "miss" as const, startedAtMs: t, durationMs: CACHE_MISS_DURATION_MS }
        : buildCacheAnimation(input, t);
      if (nextCache) {
        this.cacheAnim = nextCache;
        triggered = true;
      }
    }
    this.lastMainRequests = nextReqs;
    this.lastPrefixDrift = input.latestPrefixDrift;
    return triggered;
  }

  evaluate(effectsMode: EffectsDisplayMode, streamingActive: boolean, nowMs?: number): FooterEffectFrame {
    if (effectsMode === "off") {
      this.clearAnimations();
      return STATIC_FOOTER_EFFECT_FRAME;
    }
    const t = nowMs ?? this.now();
    const ctxState = evaluateCtxAnim(this.ctxAnim, t);
    this.ctxAnim = ctxState.keep;
    const cacheState = evaluateCacheAnim(this.cacheAnim, t);
    this.cacheAnim = cacheState.keep;
    const effortState = evaluateEffortAnim(this.effortAnimStartedAtMs, t);
    this.effortAnimStartedAtMs = effortState.keep;
    const streamPhase: 0 | 1 = streamingActive ? (Math.floor(t / STREAM_BREATH_MS) % 2 === 0 ? 0 : 1) : 0;
    const tickPeriod = effectsMode === "power" ? LIVE_PHASE_POWER_MS : LIVE_PHASE_SUBTLE_MS;
    const liveTick = streamingActive ? Math.floor(t / tickPeriod) : undefined;

    return {
      ctxDisplayPercent: ctxState.displayPercent,
      ...(ctxState.kind ? { ctxAnimKind: ctxState.kind } : {}),
      ctxProgress: ctxState.progress,
      ...(cacheState.kind ? { cacheAnimKind: cacheState.kind } : {}),
      cacheProgress: cacheState.progress,
      ...(cacheState.glyph ? { cacheSparkGlyph: cacheState.glyph } : {}),
      ...(effortState.progress !== undefined ? { effortAnimProgress: effortState.progress } : {}),
      ...(liveTick !== undefined ? { liveTick } : {}),
      streamPhase,
      active: ctxState.active || cacheState.active || effortState.active,
    };
  }

  getNextDelayMs(effectsMode: EffectsDisplayMode, nowMs?: number, livePhaseActive = false): number | null {
    if (effectsMode === "off") return null;
    const t = nowMs ?? this.now();
    let remaining = Infinity;
    for (const anim of [this.ctxAnim, this.cacheAnim]) {
      if (!anim) continue;
      const left = anim.startedAtMs + anim.durationMs - t;
      if (left > 0) remaining = Math.min(remaining, left);
    }
    if (this.effortAnimStartedAtMs !== null) {
      const left = this.effortAnimStartedAtMs + EFFORT_FLASH_DURATION_MS - t;
      if (left > 0) remaining = Math.min(remaining, left);
    }
    if (Number.isFinite(remaining)) {
      return Math.min(FOOTER_EFFECT_FRAME_MS, Math.max(MIN_FRAME_DELAY_MS, remaining));
    }
    this.clearAnimations();
    if (livePhaseActive) {
      return effectsMode === "power" ? LIVE_PHASE_POWER_MS : LIVE_PHASE_SUBTLE_MS;
    }
    return null;
  }

  formatCacheKey(effectsMode: EffectsDisplayMode, streamingActive: boolean, nowMs?: number): string {
    if (effectsMode === "off") return "off";
    const f = this.evaluate(effectsMode, streamingActive, nowMs);
    const ctxStep = f.ctxAnimKind ? `${f.ctxAnimKind}:${Math.floor(f.ctxProgress * 6)}` : "";
    const cacheStep = f.cacheAnimKind ? `${f.cacheAnimKind}:${Math.floor(f.cacheProgress * 6)}` : "";
    const effortStep = f.effortAnimProgress !== undefined ? `ef:${Math.floor(f.effortAnimProgress * 5)}` : "";
    const liveStep = streamingActive ? `${f.streamPhase}:${(f.liveTick ?? 0) % 24}` : "";
    return `${effectsMode}|${ctxStep}|${cacheStep}|${effortStep}|${liveStep}`;
  }
}

export function renderOklchSweep(text: string, progress: number, base: Color, glint: Color, hovered: boolean): string {
  const sweepPos = progress * (text.length + 2);
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const dist = Math.abs(i - sweepPos);
    const boost = dist < 2 ? (1 - dist / 2) * 0.85 : 0;
    const fg = boost > 0.01 ? mixColors(base, glint, boost, "oklch") : base;
    out += styleText(text[i]!, { fg, bold: boost > 0.45 || hovered }, "truecolor");
  }
  return out;
}

function renderLiquidMeniscus(
  segment: string,
  base: Color,
  isLight: boolean,
  hovered: boolean,
  frame: FooterEffectFrame,
): string {
  const glint = isLight ? LIGHT_MENISCUS_GLINT : DARK_MENISCUS_GLINT;
  const growBoost = frame.ctxAnimKind === "grow" ? (1 - frame.ctxProgress) * 0.28 : 0;
  const waveBoost = frame.streamPhase === 1 ? 0.16 : 0;
  const edgeMix = Math.min(0.72, 0.3 + growBoost + waveBoost + (hovered ? 0.12 : 0));
  const chars = Array.from(segment);
  if (chars.length === 1) {
    const fg = mixColors(base, glint, edgeMix, "oklch");
    return styleText(chars[0]!, { fg, bold: hovered || growBoost > 0.12 || waveBoost > 0 }, "truecolor");
  }
  const body = chars.slice(0, -1).join("");
  const edge = chars[chars.length - 1]!;
  const bodyColor = hovered ? mixColors(base, glint, 0.14, "oklch") : base;
  const edgeColor = mixColors(base, glint, edgeMix, "oklch");
  return (
    styleText(body, { fg: bodyColor, bold: hovered }, "truecolor") +
    styleText(edge, { fg: edgeColor, bold: hovered || growBoost > 0.12 || waveBoost > 0 }, "truecolor")
  );
}

function tryStyleLiquidMeniscus(
  segment: string,
  color: FooterThemeColor,
  theme: FooterThemeAdapter,
  isLight: boolean,
  hovered: boolean,
  frame: FooterEffectFrame,
): string | null {
  const baseRgb = parseRgbFromAnsi(theme.getFgAnsi?.(color) ?? theme.fg(color, "x"));
  return baseRgb ? renderLiquidMeniscus(segment, baseRgb, isLight, hovered, frame) : null;
}

function styleFilledBarSegment(params: {
  readonly segment: string;
  readonly baseColor: FooterThemeColor;
  readonly theme: FooterThemeAdapter;
  readonly hovered: boolean;
  readonly effectsMode: EffectsDisplayMode;
  readonly frame: FooterEffectFrame;
}): string {
  const { segment, baseColor, theme, hovered, effectsMode, frame } = params;
  if (!segment) return "";
  const { truecolor, isLight, pal } = detectFooterColorMode(theme);
  if (effectsMode === "power" && truecolor && frame.ctxAnimKind === "compact") {
    return renderOklchSweep(segment, frame.ctxProgress, pal.compactBase, pal.compactGlint, hovered);
  }
  if (effectsMode !== "off" && frame.ctxAnimKind === "threshold") {
    const styled = theme.fg(baseColor, segment);
    return 1 - frame.ctxProgress > 0.35 || hovered ? theme.bold(styled) : styled;
  }
  const color = hovered && baseColor === "success" ? "accent" : baseColor;
  if (effectsMode !== "off" && truecolor) {
    const meniscus = tryStyleLiquidMeniscus(segment, color, theme, isLight, hovered, frame);
    if (meniscus !== null) return meniscus;
  }
  const styled = theme.fg(color, segment);
  return hovered ? theme.bold(styled) : styled;
}

export function renderStyledFractionalBar(params: {
  readonly percent: number;
  readonly barWidth: number;
  readonly baseColor: FooterThemeColor;
  readonly theme: FooterThemeAdapter;
  readonly hovered: boolean;
  readonly effectsMode: EffectsDisplayMode;
  readonly frame: FooterEffectFrame;
}): string {
  const displayPct = Math.max(0, Math.min(100, params.frame.ctxDisplayPercent ?? params.percent));
  const totalEighths = params.barWidth * 8;
  let filledEighths = Math.min(totalEighths, Math.max(0, Math.round((displayPct / 100) * totalEighths)));
  if (displayPct > 0 && filledEighths === 0) filledEighths = 1;
  const fullCells = Math.floor(filledEighths / 8);
  const partialIdx = filledEighths % 8;
  const emptyCells = Math.max(0, params.barWidth - fullCells - (partialIdx > 0 ? 1 : 0));
  const filledSegment = `${CTX_BAR_FULL.repeat(fullCells)}${CTX_BAR_PARTIALS[partialIdx] ?? ""}`;

  const styledFilled = styleFilledBarSegment({ ...params, segment: filledSegment });
  const emptyColor: FooterThemeColor = params.hovered ? "muted" : "dim";
  const styledEmpty = emptyCells > 0 ? params.theme.fg(emptyColor, CTX_BAR_EMPTY.repeat(emptyCells)) : "";
  return `${styledFilled}${styledEmpty}`;
}

function renderMissCacheText(
  full: string,
  progress: number,
  hovered: boolean,
  effectsMode: EffectsDisplayMode,
  theme: FooterThemeAdapter,
  truecolor: boolean,
  pal: Palette,
): string {
  const pulse = 1 - progress;
  if (truecolor && effectsMode === "power") {
    const fg = mixColors(pal.missBase, pal.missGlint, pulse * 0.75, "oklch");
    return styleText(full, { fg, bold: pulse > 0.35 || hovered }, "truecolor");
  }
  const styled = theme.fg("warning", full);
  return pulse > 0.35 || hovered ? theme.bold(styled) : styled;
}

export function renderAnimatedCacheText(params: {
  readonly icon: string;
  readonly label: string;
  readonly color: FooterThemeColor;
  readonly theme: FooterThemeAdapter;
  readonly hovered: boolean;
  readonly effectsMode: EffectsDisplayMode;
  readonly frame: FooterEffectFrame;
}): string {
  const { icon, label, color, theme, hovered, effectsMode, frame } = params;
  const full = icon ? `${icon} ${label}` : label;
  const { truecolor, pal } = detectFooterColorMode(theme);

  if (effectsMode === "power" && truecolor && frame.cacheAnimKind === "hit") {
    return renderOklchSweep(full, frame.cacheProgress, pal.hitBase, pal.hitGlint, hovered);
  }
  if (effectsMode !== "off" && frame.cacheAnimKind === "miss") {
    return renderMissCacheText(full, frame.cacheProgress, hovered, effectsMode, theme, truecolor, pal);
  }
  if (effectsMode === "subtle" && frame.cacheAnimKind === "hit") {
    const styled = theme.fg("success", full);
    return 1 - frame.cacheProgress > 0.35 || hovered ? theme.bold(styled) : styled;
  }
  if (hovered) {
    const hoverColor: FooterThemeColor = color === "warning" || color === "error" ? color : "accent";
    return theme.bold(theme.fg(hoverColor, full));
  }
  return theme.fg(color, full);
}
