import { alignRow } from "../row-layout.js";
import {
  type FooterThemeAdapter,
  type FooterThemeColor,
  formatCompactTokens,
  measureVisibleWidth,
  truncateAnsiToWidth,
} from "../tui-primitives.js";
import { formatTurnDuration } from "../turn-telemetry.js";
import {
  renderCacheSparkline,
  renderDetailedCacheHeadline,
  renderDetailedContextBar,
  renderPhaseBeacon,
  renderRateSparkline,
  renderSpeedReadout,
  resolveSafeDeckFrame,
  styleDeckHoverText,
} from "./deck-effects.js";
import {
  type DetailedDeckFx,
  type DetailedRow1Helpers,
  type DetailedRow1Input,
  renderDetailedRow1,
} from "./detailed-row1.js";
import type { FooterHitBox, FooterRenderEffects } from "./effects.js";
import type { FooterLiveTelemetry, FooterStreamPhase, TokenRateSnapshot } from "./rate-tracker.js";
import {
  CONTEXT_WARNING_PERCENT,
  type ResolvedFooterUsageView,
  formatContextPercent,
  resolveFooterUsageView,
} from "./segments.js";
import type { FooterContextUsage, FooterUsageTotals } from "../footer-usage.js";

export const DETAILED_DECK_MIN_WIDTH = 72;
export const DETAILED_DECK_MIN_ROWS = 20;

export interface DetailedFooterHelpers extends DetailedRow1Helpers {
  readonly formatPriorityStatuses: (extensionStatuses: ReadonlyMap<string, string>, theme: FooterThemeAdapter) => string;
}

export interface DetailedFooterRenderInput extends DetailedRow1Input {
  readonly terminalRows?: number;
  readonly usageTotals: FooterUsageTotals;
  readonly contextUsage?: FooterContextUsage;
  readonly tokenRate: TokenRateSnapshot;
  readonly liveTelemetry?: FooterLiveTelemetry;
  readonly extensionStatuses: ReadonlyMap<string, string>;
  readonly effects?: FooterRenderEffects;
}

function readDeckFx(effects: FooterRenderEffects | undefined): DetailedDeckFx {
  return {
    mode: effects?.effectsMode ?? "off",
    preset: effects?.effectsPreset,
    hovered: effects?.hoveredTarget ?? null,
    frame: resolveSafeDeckFrame(effects?.frame),
  };
}

function formatUsdCost(cost: number): string {
  if (!Number.isFinite(cost) || cost <= 0) return "$0.000";
  if (cost < 0.0005) return "<$0.001";
  if (cost < 0.01) return `$${cost.toFixed(4)}`;
  return `$${cost.toFixed(3)}`;
}

function formatSavedUsd(saved: number): string {
  return saved >= 0.1 ? `$${saved.toFixed(2)}` : `$${saved.toFixed(3)}`;
}

function resolveContextColors(clamped: number, hovered: boolean): {
  readonly barColor: FooterThemeColor;
  readonly labelColor: FooterThemeColor;
} {
  if (clamped >= 90) return { barColor: "error", labelColor: "error" };
  if (clamped >= CONTEXT_WARNING_PERCENT) return { barColor: "warning", labelColor: "warning" };
  return { barColor: "success", labelColor: hovered ? "accent" : "muted" };
}

function padLine(content: string, padX: number): string {
  return padX > 0 ? ` ${content} ` : content;
}

function resolveLivePhase(input: DetailedFooterRenderInput): FooterStreamPhase {
  if (input.liveTelemetry) return input.liveTelemetry.phase;
  if (input.tokenRate.active) return input.tokenRate.tokensPerSec !== null ? "streaming" : "waiting";
  return "idle";
}

function computeSidecarPercent(usage: FooterUsageTotals, totalTokens: number): number {
  const side = usage.sidecarTokens ?? 0;
  return totalTokens > 0 && side > 0 ? Math.round((side / totalTokens) * 100) : 0;
}

function combineLedgerGroups(tokGroup: string, costPart: string, sidePart: string, dot: string, pipe: string): string[] {
  const costGroup = [costPart, sidePart].filter(Boolean).join(dot);
  return [
    tokGroup && costGroup ? `${tokGroup}${pipe}${costGroup}` : tokGroup || costGroup,
    tokGroup && costPart ? `${tokGroup}${pipe}${costPart}` : tokGroup || costPart,
    tokGroup,
    costPart,
  ].filter(Boolean);
}

function formatDeckUsageLedgerRight(
  usage: FooterUsageTotals,
  view: ResolvedFooterUsageView,
  maxWidth: number,
  theme: FooterThemeAdapter,
  fx: DetailedDeckFx,
): string {
  const hovered = fx.hovered === "usage";
  const lbl = (text: string) => (hovered ? theme.fg("accent", text) : theme.fg("dim", text));
  const val = (text: string, color: FooterThemeColor = "text", bold = false) =>
    styleDeckHoverText({ text, baseColor: color, hovered, theme, effectsMode: fx.mode, effectsPreset: fx.preset, bold });

  if (view.totalTokens <= 0 && usage.cost <= 0) {
    const empty = `${val("0", "dim")}${lbl(" tok · ")}${val("$0.000", "dim")}`;
    return measureVisibleWidth(empty) <= maxWidth ? empty : "";
  }

  const dot = theme.fg("dim", " · ");
  const pipe = theme.fg("border", " │ ");
  const inPart = view.promptTokens > 0 ? `${lbl("in ")}${val(formatCompactTokens(view.promptTokens))}` : "";
  const outPart = view.outputTokens > 0 ? `${lbl("out ")}${val(formatCompactTokens(view.outputTokens))}` : "";
  const tokGroup = [inPart, outPart].filter(Boolean).join(dot);
  const costPart = usage.cost > 0 ? val(formatUsdCost(usage.cost), "accent", true) : "";
  const sidePct = computeSidecarPercent(usage, view.totalTokens);
  const sidePart = sidePct >= 1 ? `${lbl("side ")}${val(`${sidePct}%`, "muted")}` : "";

  for (const candidate of combineLedgerGroups(tokGroup, costPart, sidePart, dot, pipe)) {
    if (measureVisibleWidth(candidate) <= maxWidth) return candidate;
  }
  return "";
}

function buildRow2Extras(
  input: DetailedFooterRenderInput,
  theme: FooterThemeAdapter,
): Array<{ readonly sep: string; readonly part: string }> {
  const extras: Array<{ readonly sep: string; readonly part: string }> = [];
  const ttft = input.tokenRate.ttftMs;
  if (ttft !== null && Number.isFinite(ttft) && ttft >= 0) {
    extras.push({
      sep: theme.fg("dim", " · "),
      part: `${theme.fg("dim", "TTFT ")}${theme.fg("text", formatTurnDuration(ttft))}`,
    });
  }
  const mainReqs = input.usageTotals.mainRequestCount ?? 0;
  const sideReqs = input.usageTotals.sidecarRequestCount ?? 0;
  if (mainReqs > 0) {
    const reqBase = `${theme.fg("text", String(mainReqs))}${theme.fg("dim", mainReqs === 1 ? " req" : " reqs")}`;
    extras.push({ sep: theme.fg("border", " │ "), part: sideReqs > 0 ? `${reqBase}${theme.fg("dim", ` +${sideReqs}`)}` : reqBase });
  }
  return extras;
}

function buildDeckRow2Left(
  input: DetailedFooterRenderInput,
  view: ResolvedFooterUsageView,
  maxWidth: number,
  innerWidth: number,
  theme: FooterThemeAdapter,
  fx: DetailedDeckFx,
): string {
  const live = input.liveTelemetry;
  const hasUsage = view.totalTokens > 0 || input.usageTotals.cost > 0 || (input.usageTotals.mainRequestCount ?? 0) > 0;
  const beacon = renderPhaseBeacon({
    phase: resolveLivePhase(input), hasUsage, activeTools: live?.activeTools ?? 0,
    theme, effectsMode: fx.mode, effectsPreset: fx.preset, frame: fx.frame,
  });
  const sparkCols = innerWidth >= 108 ? 8 : innerWidth >= 88 ? 6 : 4;
  const spark = renderRateSparkline({
    samples: live?.rateSamples ?? [], peakRate: live?.peakRate ?? 0,
    currentRate: input.tokenRate.tokensPerSec, active: input.tokenRate.active,
    cols: sparkCols, theme, effectsMode: fx.mode, effectsPreset: fx.preset,
  });
  const speed = renderSpeedReadout({
    rate: input.tokenRate, theme, effectsMode: fx.mode, effectsPreset: fx.preset,
  });

  const core = `${beacon}  ${spark}  ${speed}`;
  let out = measureVisibleWidth(core) <= maxWidth ? core : `${beacon} ${speed}`;
  if (measureVisibleWidth(out) > maxWidth) return truncateAnsiToWidth(out, maxWidth);

  for (const extra of buildRow2Extras(input, theme)) {
    const next = `${out}${extra.sep}${extra.part}`;
    if (measureVisibleWidth(next) <= maxWidth) out = next;
  }
  return out;
}

function renderDeckRow2(
  input: DetailedFooterRenderInput,
  view: ResolvedFooterUsageView,
  innerWidth: number,
  padX: number,
  theme: FooterThemeAdapter,
  fx: DetailedDeckFx,
  hitBoxes: FooterHitBox[],
): string {
  const rightBudget = Math.max(12, Math.floor(innerWidth * 0.48));
  const right = formatDeckUsageLedgerRight(input.usageTotals, view, rightBudget, theme, fx);
  const rightW = measureVisibleWidth(right);
  const leftBudget = rightW > 0 ? Math.max(0, innerWidth - rightW - 2) : innerWidth;
  const left = buildDeckRow2Left(input, view, leftBudget, innerWidth, theme, fx);
  const leftW = measureVisibleWidth(left);

  if (rightW > 0 && (leftW === 0 || leftW + 2 + rightW <= innerWidth || rightW + 2 < innerWidth)) {
    hitBoxes.push({ row: 1, startX: padX + innerWidth - rightW, endX: padX + innerWidth, value: "usage" });
  }
  return padLine(alignRow(left, right, innerWidth), padX);
}

function formatWarnContextSuffix(
  clamped: number,
  ratioStr: string,
  ratioStyled: string,
  hasTokens: boolean,
  innerWidth: number,
  dot: string,
  theme: FooterThemeAdapter,
): string {
  const compactCue = theme.bold(theme.fg(clamped >= 90 ? "error" : "warning", "/compact"));
  if (innerWidth >= 96 && hasTokens) return `${dot}${ratioStyled}${dot}${compactCue}`;
  if (innerWidth >= 78 && hasTokens) return ` ${theme.fg("muted", `(${ratioStr})`)}${dot}${compactCue}`;
  return `${dot}${compactCue}`;
}

function formatDeckContextSuffix(params: {
  readonly clamped: number;
  readonly tokens: number | null | undefined;
  readonly ctxWindow: number;
  readonly innerWidth: number;
  readonly hovered: boolean;
  readonly theme: FooterThemeAdapter;
}): string {
  const { clamped, tokens, ctxWindow, innerWidth, hovered, theme } = params;
  const windowLabel = ctxWindow > 0 ? formatCompactTokens(ctxWindow) : "?";
  const hasTokens = typeof tokens === "number" && ctxWindow > 0;
  const ratioStr = hasTokens ? `${formatCompactTokens(tokens)}/${windowLabel}` : `/${windowLabel}`;
  const dot = theme.fg("dim", " · ");
  const ratioStyled = theme.fg(hovered ? "text" : "muted", ratioStr);

  if (clamped >= CONTEXT_WARNING_PERCENT) {
    return formatWarnContextSuffix(clamped, ratioStr, ratioStyled, hasTokens, innerWidth, dot, theme);
  }
  if (innerWidth >= 112 && hasTokens) {
    return `${dot}${ratioStyled}${theme.fg("dim", ` (${formatCompactTokens(Math.max(0, ctxWindow - tokens))} free)`)}`;
  }
  if (innerWidth >= 82 && hasTokens) return `${dot}${ratioStyled}`;
  return hasTokens ? ` ${theme.fg("muted", `(${ratioStr})`)}` : theme.fg("dim", ratioStr);
}

function buildDeckContextRight(
  contextUsage: FooterContextUsage | undefined,
  innerWidth: number,
  streamingActive: boolean,
  theme: FooterThemeAdapter,
  fx: DetailedDeckFx,
): string {
  const barWidth = innerWidth >= 130 ? 16 : innerWidth >= 102 ? 12 : innerWidth >= 84 ? 10 : 8;
  const ctxWindow = contextUsage?.contextWindow ?? 0;
  const percent = contextUsage?.percent;
  const hovered = fx.hovered === "ctx";

  if (percent === null || percent === undefined || !Number.isFinite(percent)) {
    const emptyBar = theme.fg(hovered ? "muted" : "dim", "░".repeat(barWidth));
    const unknownLabel = ctxWindow > 0 ? `  ?/${formatCompactTokens(ctxWindow)}` : "  ctx --";
    const unknownText = theme.fg(hovered ? "accent" : "dim", unknownLabel);
    return `${emptyBar} ${hovered ? theme.bold(unknownText) : unknownText}`;
  }

  const clamped = Math.max(0, Math.min(100, percent));
  const { barColor, labelColor } = resolveContextColors(clamped, hovered);
  const bar = renderDetailedContextBar({
    percent: clamped, barWidth, baseColor: barColor, theme, hovered,
    streamingActive, effectsMode: fx.mode, effectsPreset: fx.preset, frame: fx.frame,
  });
  const styledPct = styleDeckHoverText({
    text: formatContextPercent(clamped), baseColor: clamped >= CONTEXT_WARNING_PERCENT ? labelColor : "text",
    hovered, theme, effectsMode: fx.mode, effectsPreset: fx.preset, bold: clamped >= CONTEXT_WARNING_PERCENT,
  });
  const suffix = formatDeckContextSuffix({
    clamped, tokens: contextUsage?.tokens, ctxWindow, innerWidth, hovered, theme,
  });
  return `${bar} ${styledPct}${suffix}`;
}

function selectDetailedCacheIcon(
  view: ResolvedFooterUsageView,
  streamingActive: boolean,
  fx: DetailedDeckFx,
): string {
  if (fx.frame.cacheSparkGlyph) return fx.frame.cacheSparkGlyph;
  if (view.isMiss) return "△";
  if (streamingActive && fx.mode !== "off") return fx.frame.streamPhase === 0 ? "◌" : "◎";
  return "◈";
}

function buildDeckCacheHead(
  view: ResolvedFooterUsageView,
  streamingActive: boolean,
  innerWidth: number,
  theme: FooterThemeAdapter,
  fx: DetailedDeckFx,
): string {
  const hovered = fx.hovered === "usage";
  const longLabel = innerWidth >= 76;
  if (view.hitRate !== undefined) {
    const color: FooterThemeColor = view.isMiss ? "warning" : view.hitRate >= 70 ? "success" : "muted";
    return renderDetailedCacheHeadline({
      icon: selectDetailedCacheIcon(view, streamingActive, fx),
      label: longLabel ? `Cache ${Math.round(view.hitRate)}%` : `${Math.round(view.hitRate)}%`,
      color, theme, hovered, effectsMode: fx.mode, effectsPreset: fx.preset, frame: fx.frame,
    });
  }
  const text = view.isCold
    ? (longLabel ? "◌ Cache cold" : "◌ cold")
    : view.totalTokens === 0
      ? (longLabel ? "◌ Cache -- · ready" : "◌ Cache --")
      : (longLabel ? "◌ Cache inactive" : "◌ no cache");
  return styleDeckHoverText({ text, baseColor: "dim", hovered, theme, effectsMode: fx.mode, effectsPreset: fx.preset });
}

function buildDeckCacheDetails(usage: FooterUsageTotals, theme: FooterThemeAdapter): string[] {
  const details: string[] = [];
  if (usage.latestPrefixDrift) details.push(theme.bold(theme.fg("warning", `drift:${usage.latestPrefixDrift}`)));
  if (usage.latestStepAvoidableMiss && (usage.latestMissTokens ?? 0) > 0) {
    details.push(theme.fg("warning", `miss ${formatCompactTokens(usage.latestMissTokens!)}`));
  }
  if ((usage.cacheSavedUsd ?? 0) >= 0.001) {
    details.push(`${theme.fg("dim", "saved ")}${theme.fg("success", formatSavedUsd(usage.cacheSavedUsd!))}`);
  }
  const cacheW = usage.mainCacheWrite ?? usage.cacheWrite;
  if (cacheW > 0) details.push(`${theme.fg("dim", "W ")}${theme.fg("muted", formatCompactTokens(cacheW))}`);
  return details;
}

function buildDeckCacheLeft(
  usage: FooterUsageTotals,
  view: ResolvedFooterUsageView,
  streamingActive: boolean,
  maxWidth: number,
  innerWidth: number,
  theme: FooterThemeAdapter,
  fx: DetailedDeckFx,
): string {
  if (maxWidth <= 0) return "";
  let out = buildDeckCacheHead(view, streamingActive, innerWidth, theme, fx);
  if (measureVisibleWidth(out) > maxWidth) return truncateAnsiToWidth(out, maxWidth);

  const steps = usage.recentCacheSteps ?? [];
  const sparkCols = innerWidth >= 118 ? 10 : innerWidth >= 94 ? 8 : 6;
  if (steps.length > 0 && (view.hitRate !== undefined || view.isCold)) {
    const spark = renderCacheSparkline({
      steps, maxCols: sparkCols, theme, hovered: fx.hovered === "usage",
      effectsMode: fx.mode, effectsPreset: fx.preset,
    });
    if (spark && measureVisibleWidth(`${out} ${spark}`) <= maxWidth) out = `${out} ${spark}`;
  }

  const dot = theme.fg("dim", " · ");
  for (const detail of buildDeckCacheDetails(usage, theme)) {
    const next = `${out}${dot}${detail}`;
    if (measureVisibleWidth(next) <= maxWidth) out = next;
  }
  return out;
}

function renderDeckRow3(
  input: DetailedFooterRenderInput,
  view: ResolvedFooterUsageView,
  innerWidth: number,
  padX: number,
  theme: FooterThemeAdapter,
  fx: DetailedDeckFx,
  hitBoxes: FooterHitBox[],
): string {
  const right = buildDeckContextRight(input.contextUsage, innerWidth, input.tokenRate.active, theme, fx);
  const rightW = measureVisibleWidth(right);
  const leftBudget = Math.max(0, innerWidth - rightW - 2);
  const left = buildDeckCacheLeft(input.usageTotals, view, input.tokenRate.active, leftBudget, innerWidth, theme, fx);
  const leftW = measureVisibleWidth(left);

  if (leftW > 0) hitBoxes.push({ row: 2, startX: padX, endX: padX + leftW, value: "usage" });
  if (rightW > 0 && rightW <= innerWidth) {
    hitBoxes.push({ row: 2, startX: Math.max(padX, padX + innerWidth - rightW), endX: padX + innerWidth, value: "ctx" });
  }
  return padLine(alignRow(left, right, innerWidth), padX);
}

function formatUnknownFoldedContext(ctxWindow: number, maxWidth: number, hovered: boolean, theme: FooterThemeAdapter): string {
  const bar = maxWidth >= 14 ? `${theme.fg(hovered ? "muted" : "dim", "░░░░")} ` : "";
  const label = ctxWindow > 0 ? `?/${formatCompactTokens(ctxWindow)}` : "ctx --";
  const txt = `${bar}${theme.fg(hovered ? "accent" : "dim", label)}`;
  return measureVisibleWidth(txt) <= maxWidth ? txt : theme.fg("dim", "?");
}

function buildFoldedContextRight(
  contextUsage: FooterContextUsage | undefined,
  maxWidth: number,
  streamingActive: boolean,
  theme: FooterThemeAdapter,
  fx: DetailedDeckFx,
): string {
  const ctxWindow = contextUsage?.contextWindow ?? 0;
  const percent = contextUsage?.percent;
  const hovered = fx.hovered === "ctx";
  if (percent === null || percent === undefined || !Number.isFinite(percent)) {
    return formatUnknownFoldedContext(ctxWindow, maxWidth, hovered, theme);
  }

  const clamped = Math.max(0, Math.min(100, percent));
  const { barColor, labelColor } = resolveContextColors(clamped, hovered);
  const styledPct = styleDeckHoverText({
    text: formatContextPercent(clamped).trim(), baseColor: clamped >= CONTEXT_WARNING_PERCENT ? labelColor : "text",
    hovered, theme, effectsMode: fx.mode, effectsPreset: fx.preset, bold: clamped >= 90,
  });
  const barW = maxWidth >= 22 ? 6 : maxWidth >= 14 ? 4 : 0;
  if (barW <= 0) return styledPct;

  const bar = renderDetailedContextBar({
    percent: clamped, barWidth: barW, baseColor: barColor, theme, hovered,
    streamingActive, effectsMode: fx.mode, effectsPreset: fx.preset, frame: fx.frame,
  });
  const full = `${bar} ${styledPct}`;
  return measureVisibleWidth(full) <= maxWidth ? full : styledPct;
}

function collectFoldedUsageParts(
  usage: FooterUsageTotals,
  view: ResolvedFooterUsageView,
  theme: FooterThemeAdapter,
  fx: DetailedDeckFx,
): string[] {
  const hovered = fx.hovered === "usage";
  const lbl = (text: string) => (hovered ? theme.fg("accent", text) : theme.fg("dim", text));
  const val = (text: string, color: FooterThemeColor = "text") =>
    styleDeckHoverText({ text, baseColor: color, hovered, theme, effectsMode: fx.mode, effectsPreset: fx.preset });
  const parts: string[] = [];

  if (view.promptTokens > 0) parts.push(`${lbl("in ")}${val(formatCompactTokens(view.promptTokens))}`);
  if (view.hitRate !== undefined) {
    const color: FooterThemeColor = view.isMiss ? "warning" : view.hitRate >= 70 ? "success" : "muted";
    parts.push(renderDetailedCacheHeadline({
      icon: fx.frame.cacheSparkGlyph ?? (view.isMiss ? "△" : "◈"),
      label: `${Math.round(view.hitRate)}%`,
      color, theme, hovered, effectsMode: fx.mode, effectsPreset: fx.preset, frame: fx.frame,
    }));
  } else if (view.isCold) {
    parts.push(theme.fg(hovered ? "accent" : "dim", "◌ cold"));
  }
  if (view.outputTokens > 0) parts.push(`${lbl("out ")}${val(formatCompactTokens(view.outputTokens))}`);
  if (usage.cost > 0) parts.push(val(formatUsdCost(usage.cost), "accent"));
  return parts;
}

function buildFoldedRow2Left(
  usage: FooterUsageTotals,
  view: ResolvedFooterUsageView,
  maxWidth: number,
  theme: FooterThemeAdapter,
  fx: DetailedDeckFx,
): string {
  if (maxWidth <= 0) return "";
  const kept: string[] = [];
  let used = 0;
  for (const part of collectFoldedUsageParts(usage, view, theme, fx)) {
    const w = measureVisibleWidth(part);
    const nextW = used === 0 ? w : used + 3 + w;
    if (nextW > maxWidth) break;
    kept.push(part);
    used = nextW;
  }
  return kept.join(theme.fg("dim", " · "));
}

function renderFoldedRow2(
  input: DetailedFooterRenderInput,
  view: ResolvedFooterUsageView,
  innerWidth: number,
  padX: number,
  theme: FooterThemeAdapter,
  fx: DetailedDeckFx,
  hitBoxes: FooterHitBox[],
): string {
  const ctxPart = buildFoldedContextRight(input.contextUsage, innerWidth, input.tokenRate.active, theme, fx);
  const speedPart = renderSpeedReadout({
    rate: input.tokenRate, theme, effectsMode: fx.mode, effectsPreset: fx.preset,
  });
  const ctxW = measureVisibleWidth(ctxPart);
  const withSpeed = `${speedPart}${theme.fg("border", " │ ")}${ctxPart}`;
  const right = innerWidth >= 42 && measureVisibleWidth(withSpeed) + 10 <= innerWidth ? withSpeed : ctxPart;
  const rightW = measureVisibleWidth(right);
  const leftBudget = Math.max(0, innerWidth - rightW - 2);
  const left = buildFoldedRow2Left(input.usageTotals, view, leftBudget, theme, fx);
  const leftW = measureVisibleWidth(left);

  if (leftW > 0) hitBoxes.push({ row: 1, startX: padX, endX: padX + leftW, value: "usage" });
  if (ctxW > 0 && rightW <= innerWidth) {
    hitBoxes.push({ row: 1, startX: Math.max(padX, padX + innerWidth - ctxW), endX: padX + innerWidth, value: "ctx" });
  }
  return padLine(alignRow(left, right, innerWidth), padX);
}

export function renderDetailedFooterLines(
  input: DetailedFooterRenderInput,
  theme: FooterThemeAdapter,
  helpers: DetailedFooterHelpers,
): string[] {
  const width = Math.max(1, Math.floor(input.width));
  const padX = width >= 16 ? 1 : 0;
  const innerWidth = Math.max(1, width - padX * 2);
  const fx = readDeckFx(input.effects);
  const view = resolveFooterUsageView(input.usageTotals);
  const statusText = helpers.formatPriorityStatuses(input.extensionStatuses, theme);
  const hitBoxes: FooterHitBox[] = [];

  const row1 = renderDetailedRow1({ input, innerWidth, padX, statusText, theme, fx, helpers, hitBoxes });
  const shortViewport = input.terminalRows !== undefined && input.terminalRows < DETAILED_DECK_MIN_ROWS;
  const useThreeRows = width >= DETAILED_DECK_MIN_WIDTH && !shortViewport;

  const lines: string[] = [row1.line];
  if (useThreeRows) {
    lines.push(renderDeckRow2(input, view, innerWidth, padX, theme, fx, hitBoxes));
    lines.push(renderDeckRow3(input, view, innerWidth, padX, theme, fx, hitBoxes));
  } else {
    lines.push(renderFoldedRow2(input, view, innerWidth, padX, theme, fx, hitBoxes));
  }

  if (statusText && !row1.statusInlined) {
    lines.push(padLine(truncateAnsiToWidth(statusText, innerWidth), padX));
  }

  input.effects?.onHitBoxes?.(hitBoxes);
  return lines;
}
