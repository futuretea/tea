import type { FooterContextUsage, FooterUsageTotals, TokenRateSnapshot } from "../footer-usage.js";
import {
  type FooterThemeAdapter,
  type FooterThemeColor,
  formatCompactTokens,
  measureVisibleWidth,
} from "../tui-primitives.js";
import { formatTurnDuration } from "../turn-telemetry.js";
import {
  type FooterHoverTarget,
  type FooterRenderEffects,
  STATIC_FOOTER_EFFECT_FRAME,
  renderAnimatedCacheText,
  renderStyledFractionalBar,
} from "./effects.js";

export const CONTEXT_WARNING_PERCENT = 70;
const COMPACT_CTX_BAR_WIDTH = 4;
const CONTEXT_BAR_EMPTY = "░";

interface ResolvedFooterUsageView {
  readonly promptTokens: number;
  readonly totalTokens: number;
  readonly outputTokens: number;
  readonly hitRate: number | undefined;
  readonly isCold: boolean;
  readonly isMiss: boolean;
}

function resolveFooterUsageView(usage: FooterUsageTotals): ResolvedFooterUsageView {
  const promptTokens = Math.max(0, usage.input) + Math.max(0, usage.cacheRead) + Math.max(0, usage.cacheWrite);
  const outputTokens = Math.max(0, usage.output);
  const totalTokens = promptTokens + outputTokens;
  const hasMain = typeof usage.mainRequestCount === "number" && usage.mainRequestCount > 0;
  const mainRead = hasMain ? Math.max(0, usage.mainCacheRead ?? 0) : Math.max(0, usage.cacheRead);
  const mainWrite = hasMain ? Math.max(0, usage.mainCacheWrite ?? 0) : Math.max(0, usage.cacheWrite);
  const isCold = Boolean(usage.latestStepCold && totalTokens > 0 && mainRead === 0 && mainWrite > 0);
  const fallbackHit =
    (usage.cacheRead > 0 || usage.cacheWrite > 0) && promptTokens > 0
      ? (usage.cacheRead / promptTokens) * 100
      : undefined;
  const hitRate = isCold ? undefined : hasMain ? usage.mainCacheHitRate : fallbackHit;
  const isMiss = Boolean(usage.latestStepAvoidableMiss || usage.latestPrefixDrift);
  return { promptTokens, totalTokens, outputTokens, hitRate, isCold, isMiss };
}

export function formatContextPercent(clamped: number): string {
  if (clamped > 0 && clamped < 9.95) return `${clamped.toFixed(1)}%`;
  return `${Math.round(clamped).toString().padStart(3, " ")}%`;
}

function resolveEffects(effects: FooterRenderEffects | undefined): {
  readonly effectsMode: "off" | "subtle" | "power";
  readonly hoveredTarget: FooterHoverTarget | null;
  readonly frame: typeof STATIC_FOOTER_EFFECT_FRAME;
} {
  return {
    effectsMode: effects?.effectsMode ?? "off",
    hoveredTarget: effects?.hoveredTarget ?? null,
    frame: effects?.frame ?? STATIC_FOOTER_EFFECT_FRAME,
  };
}

function resolveContextColors(clamped: number, hovered: boolean): {
  readonly barColor: FooterThemeColor;
  readonly labelColor: FooterThemeColor;
} {
  if (clamped >= 90) return { barColor: "error", labelColor: "error" };
  if (clamped >= CONTEXT_WARNING_PERCENT) return { barColor: "warning", labelColor: "warning" };
  return { barColor: "success", labelColor: hovered ? "accent" : "muted" };
}

export function formatContextBar(
  contextUsage: FooterContextUsage | undefined,
  theme: FooterThemeAdapter,
  barWidth: number,
  compact = false,
  effects?: FooterRenderEffects,
): string {
  const ctxWindow = contextUsage?.contextWindow ?? 0;
  const percent = contextUsage?.percent;
  const tokens = contextUsage?.tokens;
  const windowLabel = ctxWindow > 0 ? formatCompactTokens(ctxWindow) : "?";
  const fx = resolveEffects(effects);
  const hovered = fx.hoveredTarget === "ctx";

  if (percent === null || percent === undefined || !Number.isFinite(percent)) {
    const emptyBar = theme.fg(hovered ? "muted" : "dim", CONTEXT_BAR_EMPTY.repeat(barWidth));
    const unknownText = compact ? "  ?" : `  ?/${windowLabel}`;
    return `${emptyBar} ${theme.fg(hovered ? "accent" : "dim", unknownText)}`;
  }

  const clamped = Math.max(0, Math.min(100, percent));
  const { barColor, labelColor } = resolveContextColors(clamped, hovered);
  const bar = renderStyledFractionalBar({
    percent: clamped,
    barWidth,
    baseColor: barColor,
    theme,
    hovered,
    effectsMode: fx.effectsMode,
    frame: fx.frame,
  });
  const pctStr = formatContextPercent(clamped);
  const detail = compact
    ? pctStr
    : typeof tokens === "number" && ctxWindow > 0
      ? `${pctStr} (${formatCompactTokens(tokens)}/${windowLabel})`
      : `${pctStr}/${windowLabel}`;
  const styledDetail = theme.fg(labelColor, detail);
  return `${bar} ${hovered ? theme.bold(styledDetail) : styledDetail}`;
}

export function formatCompactContextSegments(
  contextUsage: FooterContextUsage | undefined,
  theme: FooterThemeAdapter,
  effects?: FooterRenderEffects,
): { readonly full: string; readonly tight: string } {
  const percent = contextUsage?.percent;
  if (percent === null || percent === undefined || !Number.isFinite(percent)) return { full: "", tight: "" };
  const clamped = Math.max(0, Math.min(100, percent));
  const fx = resolveEffects(effects);
  const hovered = fx.hoveredTarget === "ctx";
  const { barColor, labelColor } = resolveContextColors(clamped, hovered);
  const pct = formatContextPercent(clamped).trim();
  const styledPct = clamped >= 90 || hovered ? theme.bold(theme.fg(labelColor, pct)) : theme.fg(labelColor, pct);
  const bar = renderStyledFractionalBar({
    percent: clamped,
    barWidth: COMPACT_CTX_BAR_WIDTH,
    baseColor: barColor,
    theme,
    hovered,
    effectsMode: fx.effectsMode,
    frame: fx.frame,
  });
  return { full: `${bar} ${styledPct}`, tight: styledPct };
}

export function formatTokenRate(rate: TokenRateSnapshot, theme: FooterThemeAdapter): string {
  if (rate.tokensPerSec === null || !Number.isFinite(rate.tokensPerSec)) {
    return rate.active ? theme.fg("accent", "  ... tok/s") : theme.fg("dim", "   -- tok/s");
  }
  const numeric = rate.tokensPerSec >= 99.95 ? Math.round(rate.tokensPerSec).toString() : rate.tokensPerSec.toFixed(1);
  const value = `${rate.estimated ? "~" : ""}${numeric}`.padStart(5, " ");
  const label = `${value} tok/s`;
  return rate.active ? theme.bold(theme.fg("accent", label)) : theme.fg("muted", label);
}

export function formatLiveRateOnly(rate: TokenRateSnapshot, theme: FooterThemeAdapter): string {
  if (!rate.active || rate.tokensPerSec === null || !Number.isFinite(rate.tokensPerSec)) return "";
  const numeric = rate.tokensPerSec >= 99.95 ? Math.round(rate.tokensPerSec).toString() : rate.tokensPerSec.toFixed(1);
  return theme.fg("accent", `${rate.estimated ? "~" : ""}${numeric} tok/s`);
}

function selectCacheIcon(
  view: ResolvedFooterUsageView,
  streaming: boolean,
  effectsMode: "off" | "subtle" | "power",
  frame: typeof STATIC_FOOTER_EFFECT_FRAME,
): string {
  if (frame.cacheSparkGlyph) return frame.cacheSparkGlyph;
  if (view.isMiss) return "△";
  if (view.isCold) return "◌";
  if (streaming && effectsMode !== "off") return frame.streamPhase === 0 ? "◌" : "◎";
  return "◈";
}

export function formatCompactUsageSegment(
  usage: FooterUsageTotals,
  streaming: boolean,
  theme: FooterThemeAdapter,
  effects?: FooterRenderEffects,
): { readonly full: string; readonly short: string } {
  const view = resolveFooterUsageView(usage);
  if (view.totalTokens <= 0) return { full: "", short: "" };
  const fx = resolveEffects(effects);
  const hovered = fx.hoveredTarget === "usage";
  const tokStr = formatCompactTokens(view.totalTokens);
  const tokPart = hovered ? theme.bold(theme.fg("accent", tokStr)) : theme.fg("muted", tokStr);

  if (view.hitRate !== undefined) {
    const icon = selectCacheIcon(view, streaming, fx.effectsMode, fx.frame);
    const color: FooterThemeColor = view.isMiss ? "warning" : view.hitRate >= 70 ? "success" : "muted";
    const head = renderAnimatedCacheText({
      icon,
      label: `${Math.round(view.hitRate)}%`,
      color,
      theme,
      hovered,
      effectsMode: fx.effectsMode,
      frame: fx.frame,
    });
    return { full: `${head}${theme.fg("dim", " · ")}${tokPart}`, short: head };
  }

  if (view.isCold) {
    const head = hovered ? theme.bold(theme.fg("accent", "◌ cold")) : theme.fg("dim", "◌ cold");
    return { full: `${head}${theme.fg("dim", " · ")}${tokPart}`, short: head };
  }

  const full = hovered ? theme.bold(theme.fg("accent", `${tokStr} tok`)) : theme.fg("muted", `${tokStr} tok`);
  return { full, short: tokPart };
}

function formatDetailedInputPart(
  view: ResolvedFooterUsageView,
  theme: FooterThemeAdapter,
  hovered: boolean,
  effectsMode: "off" | "subtle" | "power",
  frame: typeof STATIC_FOOTER_EFFECT_FRAME,
  stylePlain: (text: string) => string,
): string {
  const inText = stylePlain(`in ${formatCompactTokens(view.promptTokens)}`);
  if (view.hitRate !== undefined) {
    const cacheColor: FooterThemeColor = view.isMiss ? "warning" : view.hitRate >= 70 ? "success" : "muted";
    const styledCache = renderAnimatedCacheText({
      icon: frame.cacheSparkGlyph ?? (view.isMiss ? "△" : ""),
      label: `${Math.round(view.hitRate)}% cached`,
      color: cacheColor,
      theme,
      hovered,
      effectsMode,
      frame,
    });
    return `${inText} ${theme.fg("dim", "(")}${styledCache}${theme.fg("dim", ")")}`;
  }
  return view.isCold ? `${inText} ${theme.fg("dim", "(cold)")}` : inText;
}

export function formatStatsLeft(
  usage: FooterUsageTotals,
  ttftMs: number | null,
  theme: FooterThemeAdapter,
  maxWidth: number,
  effects?: FooterRenderEffects,
): string {
  const view = resolveFooterUsageView(usage);
  const fx = resolveEffects(effects);
  const hovered = fx.hoveredTarget === "usage";
  const stylePlain = (text: string) => (hovered ? theme.bold(theme.fg("accent", text)) : theme.fg("dim", text));
  const parts: string[] = [];

  if (view.promptTokens > 0) {
    parts.push(formatDetailedInputPart(view, theme, hovered, fx.effectsMode, fx.frame, stylePlain));
  }
  if (view.outputTokens > 0) parts.push(stylePlain(`out ${formatCompactTokens(view.outputTokens)}`));
  if (usage.cost > 0) parts.push(stylePlain(`$${usage.cost.toFixed(3)}`));
  if (ttftMs !== null && Number.isFinite(ttftMs) && ttftMs >= 0) {
    parts.push(stylePlain(`TTFT ${formatTurnDuration(ttftMs)}`));
  }

  const sep = theme.fg("dim", " · ");
  const kept: string[] = [];
  let used = 0;
  for (const part of parts) {
    const partW = measureVisibleWidth(part);
    const nextWidth = used === 0 ? partW : used + 3 + partW;
    if (nextWidth > maxWidth) break;
    kept.push(part);
    used = nextWidth;
  }
  return kept.join(sep);
}
