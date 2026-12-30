import type { FooterUsageTotals, FooterContextUsage, TokenRateSnapshot } from "../footer-usage.js";
import {
  type FooterThemeAdapter,
  type FooterThemeColor,
  formatCompactTokens,
} from "../tui-primitives.js";
import {
  type FooterHoverTarget,
  type FooterRenderEffects,
  STATIC_FOOTER_EFFECT_FRAME,
  renderAnimatedCacheText,
  renderStyledFractionalBar,
} from "./effects.js";

export const CONTEXT_WARNING_PERCENT = 70;
const COMPACT_CTX_BAR_WIDTH = 4;

export interface ResolvedFooterUsageView {
  readonly promptTokens: number;
  readonly totalTokens: number;
  readonly outputTokens: number;
  readonly hitRate: number | undefined;
  readonly isCold: boolean;
  readonly isMiss: boolean;
}

export function resolveFooterUsageView(usage: FooterUsageTotals): ResolvedFooterUsageView {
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
