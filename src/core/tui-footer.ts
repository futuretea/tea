import { isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { hyperlink, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { type VirtualRouteFooterInfo, formatVirtualRouteFooterModel } from "./config/routing/config.js";
import { sanitizeTerminalInlineText } from "./guard/terminal-sanitize.js";
import { formatCompactTokens, formatTurnDuration, truncateAnsiToWidth } from "./tui/turn-telemetry.js";

export { formatCompactTokens, truncateAnsiToWidth };

export type FooterLayoutMode = "compact" | "detailed";

export type FooterThemeColor =
  | "accent"
  | "border"
  | "borderAccent"
  | "borderMuted"
  | "success"
  | "error"
  | "warning"
  | "muted"
  | "dim"
  | "text";

export interface FooterThemeAdapter {
  fg(color: FooterThemeColor, text: string): string;
  bold(text: string): string;
}

export interface FooterUsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  latestCacheHitRate?: number;
}

export interface FooterContextUsage {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

export interface TokenRateSnapshot {
  active: boolean;
  tokensPerSec: number | null;
  estimated: boolean;
  ttftMs: number | null;
}

export interface TeaFooterRenderInput {
  width: number;
  cwd: string;
  homeDir?: string;
  gitBranch: string | null;
  sessionName?: string;
  provider?: string;
  modelId?: string;
  modelSupportsReasoning?: boolean;
  thinkingLevel?: string;
  virtualRoute?: VirtualRouteFooterInfo;
  availableProviderCount?: number;
  usageTotals: FooterUsageTotals;
  contextUsage?: FooterContextUsage;
  tokenRate: TokenRateSnapshot;
  extensionStatuses: ReadonlyMap<string, string>;
  layout?: FooterLayoutMode;
  enableHyperlinks?: boolean;
}

const MIN_ELAPSED_MS = 100;
const CHARS_PER_TOKEN_ESTIMATE = 4;
const PRIORITY_STATUS_ORDER = new Map<string, number>([["tea-readonly", 0], ["tea-git-allow", 1], ["tea-gate-bypass", 2]]);
let cachedCwdKey: { cwd: string; homeDir: string; formatted: string } | null = null;
let cachedFileUrl: { cwd: string; href: string } | null = null;

export function stripAnsi(text: string): string {
  return stripTerminalSequences(text);
}

export function measureVisibleWidth(text: string): number {
  return visibleWidth(text);
}

export function formatFooterCwd(cwd: string, homeDir?: string): string {
  if (!homeDir) return cwd;
  if (cachedCwdKey && cachedCwdKey.cwd === cwd && cachedCwdKey.homeDir === homeDir) return cachedCwdKey.formatted;
  const resolvedCwd = resolve(cwd);
  const resolvedHome = resolve(homeDir);
  const rel = relative(resolvedHome, resolvedCwd);
  const insideHome = rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  const formatted = !insideHome ? cwd : rel === "" ? "~" : `~${sep}${rel}`;
  cachedCwdKey = { cwd, homeDir, formatted };
  return formatted;
}

const SGR_TOKEN_RE = /\x1b\[[0-9;]*m/g;

function cleanFooterFragment(text: string): string {
  return sanitizeTerminalInlineText(text, { collapseWhitespace: false, trim: false });
}

function sanitizeFooterPlainText(text: string): string {
  return cleanFooterFragment(text).replace(/ +/g, " ").trim();
}

function sanitizeStatusText(text: string, allowSgr = false): string {
  if (!allowSgr) return sanitizeFooterPlainText(text);
  let out = "";
  let last = 0;
  for (const match of text.matchAll(SGR_TOKEN_RE)) {
    const idx = match.index ?? 0;
    out += cleanFooterFragment(text.slice(last, idx));
    out += match[0];
    last = idx + match[0].length;
  }
  out += cleanFooterFragment(text.slice(last));
  return out.replace(/ +/g, " ").trim();
}

export class TokenRateTracker {
  private readonly now: () => number;
  private isStreaming = false;
  private requestStartMs: number | null = null;
  private firstTokenMs: number | null = null;
  private streamingChars = 0;
  private streamingUsageOutput = 0;
  private lastRate: number | null = null;
  private lastEstimated = false;
  private lastTtftMs: number | null = null;

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  onStreamStart(): void {
    this.isStreaming = true;
    this.requestStartMs = this.now();
    this.firstTokenMs = null;
    this.streamingChars = 0;
    this.streamingUsageOutput = 0;
  }

  onStreamDelta(deltaText: string, partialOutputTokens?: number): void {
    const t = this.now();
    if (!this.isStreaming) {
      this.isStreaming = true;
      this.requestStartMs = t;
    }
    const hasOutput = deltaText.length > 0 || (typeof partialOutputTokens === "number" && partialOutputTokens > 0);
    if (hasOutput && this.firstTokenMs === null) {
      this.firstTokenMs = t;
      this.lastTtftMs = this.requestStartMs !== null ? Math.max(0, t - this.requestStartMs) : null;
    }
    if (deltaText.length > 0) {
      this.streamingChars += deltaText.length;
    }
    if (typeof partialOutputTokens === "number" && Number.isFinite(partialOutputTokens) && partialOutputTokens > this.streamingUsageOutput) {
      this.streamingUsageOutput = partialOutputTokens;
    }
  }

  onStreamEnd(finalOutputTokens?: number): void {
    if (!this.isStreaming && this.requestStartMs === null) return;
    const t = this.now();
    const startMs = this.firstTokenMs ?? this.requestStartMs ?? t;
    const elapsedSec = Math.max(MIN_ELAPSED_MS, t - startMs) / 1000;

    if (typeof finalOutputTokens === "number" && Number.isFinite(finalOutputTokens) && finalOutputTokens > 0) {
      this.lastRate = finalOutputTokens / elapsedSec;
      this.lastEstimated = false;
    } else if (this.streamingUsageOutput > 0) {
      this.lastRate = this.streamingUsageOutput / elapsedSec;
      this.lastEstimated = false;
    } else if (this.streamingChars > 0) {
      this.lastRate = this.streamingChars / CHARS_PER_TOKEN_ESTIMATE / elapsedSec;
      this.lastEstimated = true;
    }

    this.isStreaming = false;
    this.requestStartMs = null;
    this.firstTokenMs = null;
    this.streamingChars = 0;
    this.streamingUsageOutput = 0;
  }

  reset(): void {
    this.isStreaming = false;
    this.requestStartMs = null;
    this.firstTokenMs = null;
    this.streamingChars = 0;
    this.streamingUsageOutput = 0;
    this.lastRate = null;
    this.lastEstimated = false;
    this.lastTtftMs = null;
  }

  getSnapshot(): TokenRateSnapshot {
    if (!this.isStreaming) {
      return {
        active: false,
        tokensPerSec: this.lastRate,
        estimated: this.lastEstimated,
        ttftMs: this.lastTtftMs,
      };
    }
    if (this.firstTokenMs === null) {
      return {
        active: true,
        tokensPerSec: null,
        estimated: false,
        ttftMs: this.lastTtftMs,
      };
    }
    const elapsedSec = Math.max(MIN_ELAPSED_MS, this.now() - this.firstTokenMs) / 1000;
    if (this.streamingUsageOutput > 0) {
      return {
        active: true,
        tokensPerSec: this.streamingUsageOutput / elapsedSec,
        estimated: false,
        ttftMs: this.lastTtftMs,
      };
    }
    if (this.streamingChars > 0) {
      return {
        active: true,
        tokensPerSec: this.streamingChars / CHARS_PER_TOKEN_ESTIMATE / elapsedSec,
        estimated: true,
        ttftMs: this.lastTtftMs,
      };
    }
    return {
      active: true,
      tokensPerSec: null,
      estimated: false,
      ttftMs: this.lastTtftMs,
    };
  }
}

function addUsageRecord(totals: FooterUsageTotals, usage: unknown): void {
  if (!usage || typeof usage !== "object") return;
  const u = usage as {
    input?: unknown;
    output?: unknown;
    cacheRead?: unknown;
    cacheWrite?: unknown;
    cost?: { total?: unknown } | unknown;
  };
  if (typeof u.input === "number") totals.input += u.input;
  if (typeof u.output === "number") totals.output += u.output;
  if (typeof u.cacheRead === "number") totals.cacheRead += u.cacheRead;
  if (typeof u.cacheWrite === "number") totals.cacheWrite += u.cacheWrite;
  const costObj = u.cost as { total?: unknown } | undefined;
  if (typeof costObj?.total === "number") totals.cost += costObj.total;
}

function computeCacheHitRate(usage: unknown): number | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const u = usage as { input?: unknown; cacheRead?: unknown; cacheWrite?: unknown };
  const input = typeof u.input === "number" ? u.input : 0;
  const cacheRead = typeof u.cacheRead === "number" ? u.cacheRead : 0;
  const cacheWrite = typeof u.cacheWrite === "number" ? u.cacheWrite : 0;
  const denom = input + cacheRead + cacheWrite;
  return denom > 0 ? (cacheRead / denom) * 100 : undefined;
}

export function accumulateSessionUsageEntries(
  totals: FooterUsageTotals,
  entries: ReadonlyArray<unknown>,
  startIndex = 0,
): FooterUsageTotals {
  for (let i = Math.max(0, startIndex); i < entries.length; i += 1) {
    const raw = entries[i];
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as { type?: unknown; usage?: unknown; message?: { role?: unknown; usage?: unknown } };
    if (entry.type === "usage" || entry.type === "branch_summary" || entry.type === "compaction") {
      addUsageRecord(totals, entry.usage);
    } else if (entry.type === "message" && entry.message?.role === "assistant") {
      addUsageRecord(totals, entry.message.usage);
      const hitRate = computeCacheHitRate(entry.message.usage);
      if (hitRate !== undefined) totals.latestCacheHitRate = hitRate;
    } else if (entry.type === "message" && entry.message?.role === "toolResult") {
      addUsageRecord(totals, entry.message.usage);
    }
  }
  return totals;
}

export function extractSessionUsageTotals(entries: ReadonlyArray<unknown>): FooterUsageTotals {
  return accumulateSessionUsageEntries({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, entries, 0);
}

const CONTEXT_BAR_PARTIALS = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉"] as const;
const CONTEXT_BAR_FULL = "█";
const CONTEXT_BAR_EMPTY = "░";

function formatContextPercent(clamped: number): string {
  if (clamped > 0 && clamped < 9.95) {
    return `${clamped.toFixed(1)}%`;
  }
  return `${Math.round(clamped).toString().padStart(3, " ")}%`;
}

function buildFractionalBar(clamped: number, barWidth: number, color: FooterThemeColor, theme: FooterThemeAdapter): string {
  const totalEighths = barWidth * 8;
  let filledEighths = Math.min(totalEighths, Math.max(0, Math.round((clamped / 100) * totalEighths)));
  if (clamped > 0 && filledEighths === 0) filledEighths = 1;
  const fullCells = Math.floor(filledEighths / 8);
  const partialIdx = filledEighths % 8;
  const emptyCells = Math.max(0, barWidth - fullCells - (partialIdx > 0 ? 1 : 0));
  const filledSegment = `${CONTEXT_BAR_FULL.repeat(fullCells)}${CONTEXT_BAR_PARTIALS[partialIdx] ?? ""}`;
  return `${filledSegment ? theme.fg(color, filledSegment) : ""}${emptyCells > 0 ? theme.fg("dim", CONTEXT_BAR_EMPTY.repeat(emptyCells)) : ""}`;
}

function formatContextBar(contextUsage: FooterContextUsage | undefined, theme: FooterThemeAdapter, barWidth: number, compact = false): string {
  const ctxWindow = contextUsage?.contextWindow ?? 0;
  const percent = contextUsage?.percent;
  const tokens = contextUsage?.tokens;
  const windowLabel = ctxWindow > 0 ? formatCompactTokens(ctxWindow) : "?";

  if (percent === null || percent === undefined || !Number.isFinite(percent)) {
    const emptyBar = theme.fg("dim", CONTEXT_BAR_EMPTY.repeat(barWidth));
    return `${theme.fg("dim", "ctx")} ${emptyBar} ${theme.fg("dim", compact ? "  ?" : `  ?/${windowLabel}`)}`;
  }

  const clamped = Math.max(0, Math.min(100, percent));
  const color: FooterThemeColor = clamped >= 90 ? "error" : clamped >= 70 ? "warning" : "success";
  const labelColor: FooterThemeColor = clamped >= 90 ? "error" : clamped >= 70 ? "warning" : "muted";
  const bar = buildFractionalBar(clamped, barWidth, color, theme);
  const pctStr = formatContextPercent(clamped);
  if (compact) return `${theme.fg("dim", "ctx")} ${bar} ${theme.fg(labelColor, pctStr)}`;
  const detail =
    typeof tokens === "number" && ctxWindow > 0
      ? `${pctStr} (${formatCompactTokens(tokens)}/${windowLabel})`
      : `${pctStr}/${windowLabel}`;

  return `${theme.fg("dim", "ctx")} ${bar} ${theme.fg(labelColor, detail)}`;
}

function formatTokenRate(rate: TokenRateSnapshot, theme: FooterThemeAdapter): string {
  if (rate.tokensPerSec === null || !Number.isFinite(rate.tokensPerSec)) {
    return rate.active ? theme.fg("accent", "  ... tok/s") : theme.fg("dim", "   -- tok/s");
  }
  const numeric = rate.tokensPerSec >= 99.95 ? Math.round(rate.tokensPerSec).toString() : rate.tokensPerSec.toFixed(1);
  const value = `${rate.estimated ? "~" : ""}${numeric}`.padStart(5, " ");
  const label = `${value} tok/s`;
  if (rate.active) {
    return theme.bold(theme.fg("accent", label));
  }
  return theme.fg("muted", label);
}

function collectStatsParts(usage: FooterUsageTotals, ttftMs: number | null): string[] {
  const parts: string[] = [];
  if (usage.input > 0) parts.push(`↑${formatCompactTokens(usage.input)}`);
  if (usage.output > 0) parts.push(`↓${formatCompactTokens(usage.output)}`);
  if (usage.cacheRead > 0) parts.push(`R${formatCompactTokens(usage.cacheRead)}`);
  if (usage.cacheWrite > 0) parts.push(`W${formatCompactTokens(usage.cacheWrite)}`);
  if ((usage.cacheRead > 0 || usage.cacheWrite > 0) && usage.latestCacheHitRate !== undefined) {
    parts.push(`CH${Math.round(usage.latestCacheHitRate)}%`);
  }
  if (usage.cost > 0) parts.push(`$${usage.cost.toFixed(3)}`);
  if (ttftMs !== null && Number.isFinite(ttftMs) && ttftMs >= 0) {
    parts.push(`TTFT ${formatTurnDuration(ttftMs)}`);
  }
  return parts;
}

function formatStatsLeft(
  usage: FooterUsageTotals,
  ttftMs: number | null,
  theme: FooterThemeAdapter,
  maxWidth: number,
): string {
  const parts = collectStatsParts(usage, ttftMs);

  const kept: string[] = [];
  let used = 0;
  for (const part of parts) {
    const nextWidth = used === 0 ? part.length : used + 1 + part.length;
    if (nextWidth > maxWidth) break;
    kept.push(part);
    used = nextWidth;
  }
  return kept.length > 0 ? theme.fg("dim", kept.join(" ")) : "";
}

function formatModelRight(input: TeaFooterRenderInput, theme: FooterThemeAdapter): string {
  if (input.virtualRoute) return formatVirtualRouteFooterModel(input.virtualRoute, theme);
  const modelId = sanitizeFooterPlainText(input.modelId || "") || "no-model";
  const provider = input.provider ? sanitizeFooterPlainText(input.provider) : "";
  const showProvider = (input.availableProviderCount ?? 0) > 1 && Boolean(provider);
  const providerPrefix = showProvider ? theme.fg("dim", `${provider}/`) : "";
  const modelPart = `${providerPrefix}${theme.fg("accent", modelId)}`;

  if (!input.modelSupportsReasoning) return modelPart;
  const level = sanitizeFooterPlainText(input.thinkingLevel || "") || "off";
  const levelColor: FooterThemeColor =
    level === "high" || level === "xhigh" || level === "max"
      ? "warning"
      : level === "off"
        ? "dim"
        : "muted";
  return `${modelPart}${theme.fg("dim", " · ")}${theme.fg(levelColor, level)}`;
}

function alignLeftRight(left: string, right: string, width: number, minGap = 2): string {
  if (width <= 0) return "";
  const leftW = measureVisibleWidth(left);
  const rightW = measureVisibleWidth(right);

  if (leftW === 0) {
    return rightW <= width ? `${" ".repeat(width - rightW)}${right}` : truncateAnsiToWidth(right, width);
  }
  if (rightW === 0) return truncateAnsiToWidth(left, width);
  if (leftW + minGap + rightW <= width) {
    return `${left}${" ".repeat(width - leftW - rightW)}${right}`;
  }
  if (rightW + minGap < width) {
    const clippedLeft = truncateAnsiToWidth(left, width - rightW - minGap);
    const pad = Math.max(minGap, width - measureVisibleWidth(clippedLeft) - rightW);
    return `${clippedLeft}${" ".repeat(pad)}${right}`;
  }
  return truncateAnsiToWidth(right, width);
}

function stylePathSegments(rawPath: string, theme: FooterThemeAdapter): string {
  const slashIdx = Math.max(rawPath.lastIndexOf("/"), rawPath.lastIndexOf("\\"));
  if (slashIdx < 0 || slashIdx === rawPath.length - 1) {
    return theme.fg("text", rawPath);
  }
  const prefix = rawPath.slice(0, slashIdx + 1);
  const leaf = rawPath.slice(slashIdx + 1);
  return `${theme.fg("dim", prefix)}${theme.fg("text", leaf)}`;
}

function truncatePathPreservingLeaf(rawPath: string, maxWidth: number): string {
  if (measureVisibleWidth(rawPath) <= maxWidth) return rawPath;
  const slashIdx = Math.max(rawPath.lastIndexOf("/"), rawPath.lastIndexOf("\\"));
  if (slashIdx < 0 || slashIdx === rawPath.length - 1) {
    return truncateAnsiToWidth(rawPath, maxWidth);
  }
  const leaf = rawPath.slice(slashIdx + 1);
  const homePrefix = rawPath.startsWith(`~${sep}`) ? `~${sep}…${sep}` : `…${sep}`;
  const candidate = `${homePrefix}${leaf}`;
  if (measureVisibleWidth(candidate) <= maxWidth) {
    return candidate;
  }
  return truncateAnsiToWidth(leaf, maxWidth);
}

function maybeHyperlinkCwd(styledCwd: string, cwd: string, enableHyperlinks?: boolean): string {
  if (!enableHyperlinks || !cwd) return styledCwd;
  try {
    const href = cachedFileUrl && cachedFileUrl.cwd === cwd ? cachedFileUrl.href : pathToFileURL(resolve(cwd)).href;
    cachedFileUrl = { cwd, href };
    return hyperlink(styledCwd, href);
  } catch {
    return styledCwd;
  }
}

function buildRow1Left(input: TeaFooterRenderInput, maxLeftWidth: number, theme: FooterThemeAdapter): string {
  const branch = input.gitBranch ? sanitizeFooterPlainText(input.gitBranch) : "";
  const sessionName = input.sessionName ? sanitizeFooterPlainText(input.sessionName) : "";
  const branchPart = branch ? ` ${theme.fg("accent", `(${branch})`)}` : "";
  const sessionPart = sessionName ? ` ${theme.fg("dim", sessionName)}` : "";
  const cwdRaw = sanitizeFooterPlainText(formatFooterCwd(input.cwd, input.homeDir));
  const fullStyledCwd = maybeHyperlinkCwd(stylePathSegments(cwdRaw, theme), input.cwd, input.enableHyperlinks);

  const full = `${fullStyledCwd}${branchPart}${sessionPart}`;
  if (measureVisibleWidth(full) <= maxLeftWidth) return full;

  const cwdBudget = maxLeftWidth - measureVisibleWidth(branchPart);
  if (cwdBudget >= 6) {
    const clippedCwd = truncatePathPreservingLeaf(cwdRaw, cwdBudget);
    const styledClipped = maybeHyperlinkCwd(stylePathSegments(clippedCwd, theme), input.cwd, input.enableHyperlinks);
    return `${styledClipped}${branchPart}`;
  }
  return truncateAnsiToWidth(`${fullStyledCwd}${branchPart}`, maxLeftWidth);
}

function formatPriorityStatuses(extensionStatuses: ReadonlyMap<string, string>, theme: FooterThemeAdapter): string {
  if (extensionStatuses.size === 0) return "";
  return Array.from(extensionStatuses.entries())
    .sort(([a], [b]) => (PRIORITY_STATUS_ORDER.get(a) ?? 3) - (PRIORITY_STATUS_ORDER.get(b) ?? 3) || a.localeCompare(b))
    .map(([key, text]) => {
      const isPriority = PRIORITY_STATUS_ORDER.has(key);
      const clean = sanitizeStatusText(text, !isPriority);
      return isPriority ? theme.bold(theme.fg("warning", clean)) : clean;
    })
    .filter(Boolean)
    .join("  ");
}

function formatMinimalContextSegment(contextUsage: FooterContextUsage | undefined, theme: FooterThemeAdapter): string {
  const percent = contextUsage?.percent;
  if (percent === null || percent === undefined || !Number.isFinite(percent)) return "";
  const clamped = Math.max(0, Math.min(100, percent));
  const pct = formatContextPercent(clamped).trim();
  if (clamped >= 90) return theme.bold(theme.fg("error", `${pct} ctx`));
  if (clamped >= 70) return theme.fg("warning", `${pct} ctx`);
  return `${theme.fg("muted", pct)} ${theme.fg("dim", "ctx")}`;
}

function formatLiveRateOnly(rate: TokenRateSnapshot, theme: FooterThemeAdapter): string {
  if (!rate.active || rate.tokensPerSec === null || !Number.isFinite(rate.tokensPerSec)) return "";
  const numeric = rate.tokensPerSec >= 99.95 ? Math.round(rate.tokensPerSec).toString() : rate.tokensPerSec.toFixed(1);
  return theme.fg("accent", `${rate.estimated ? "~" : ""}${numeric} tok/s`);
}

function extractWorkspaceLeaf(cwd: string, homeDir?: string): string {
  const formatted = formatFooterCwd(cwd, homeDir);
  if (formatted === "~" || formatted === "/" || formatted === "\\") return formatted;
  const trimmed = formatted.replace(/[\\/]+$/, "");
  const slashIdx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return slashIdx >= 0 && slashIdx < trimmed.length - 1 ? trimmed.slice(slashIdx + 1) : trimmed;
}

function buildCompactRight(input: TeaFooterRenderInput, innerWidth: number, divider: string, theme: FooterThemeAdapter): string {
  const modelPart = formatModelRight(input, theme);
  const ratePart = formatLiveRateOnly(input.tokenRate, theme);
  const ctxPart = formatMinimalContextSegment(input.contextUsage, theme);
  const candidates = [
    ratePart && ctxPart ? `${modelPart}${divider}${ratePart}${divider}${ctxPart}` : "",
    ctxPart ? `${modelPart}${divider}${ctxPart}` : "",
    ratePart ? `${modelPart}${divider}${ratePart}` : "",
    modelPart,
  ].filter(Boolean);
  return candidates.find((c) => measureVisibleWidth(c) + 10 <= innerWidth) ?? modelPart;
}

function renderCompactFooterRow(input: TeaFooterRenderInput, width: number, theme: FooterThemeAdapter): string {
  const padX = width >= 16 ? 1 : 0;
  const innerWidth = Math.max(1, width - padX * 2);
  const divider = theme.fg("dim", " │ ");
  const statusText = formatPriorityStatuses(input.extensionStatuses, theme);
  let right = buildCompactRight(input, innerWidth, divider, theme);
  const statusW = statusText ? measureVisibleWidth(statusText) : 0;
  if (statusText && statusW + 2 + measureVisibleWidth(right) > innerWidth) {
    const rightBudget = innerWidth - Math.min(statusW, innerWidth) - 2;
    right = rightBudget >= 8 ? truncateAnsiToWidth(right, rightBudget) : "";
  }
  const leftBudget = right ? Math.max(1, innerWidth - measureVisibleWidth(right) - 2) : innerWidth;
  const leafRaw = sanitizeFooterPlainText(extractWorkspaceLeaf(input.cwd, input.homeDir));
  const styledLeaf = maybeHyperlinkCwd(theme.fg("text", leafRaw), input.cwd, input.enableHyperlinks);
  const branch = input.gitBranch ? sanitizeFooterPlainText(input.gitBranch) : "";
  const branchPart = branch ? `${divider}${theme.fg("muted", branch)}` : "";
  const candidates = statusText
    ? [`${styledLeaf}${branchPart}${divider}${statusText}`, `${styledLeaf}${divider}${statusText}`, statusText]
    : [`${styledLeaf}${branchPart}`, styledLeaf];
  const fallback = truncateAnsiToWidth(statusText || styledLeaf, leftBudget);
  const left = candidates.find((c) => measureVisibleWidth(c) <= leftBudget) ?? fallback;
  const aligned = alignLeftRight(left, right, innerWidth);
  return padX > 0 ? ` ${aligned} ` : aligned;
}

export function renderTeaFooterLines(input: TeaFooterRenderInput, theme: FooterThemeAdapter): string[] {
  const width = Math.max(1, Math.floor(input.width));
  if (input.layout !== "detailed") {
    return [renderCompactFooterRow(input, width, theme)];
  }
  const sepPipe = theme.fg("dim", "  ");

  // Row 1: workspace (dimmed prefix, crisp leaf) + git branch (left) | model + thinking level (right)
  // Note: Pi's editor already renders its own bottom border directly above the footer, so no extra divider line is added here.
  const row1Right = formatModelRight(input, theme);
  const row1LeftBudget = Math.max(1, width - measureVisibleWidth(row1Right) - 2);
  const row1Left = buildRow1Left(input, row1LeftBudget, theme);
  const row1 = alignLeftRight(row1Left, row1Right, width);

  // Row 2: cumulative tokens (left) | tabular live tok/s + context window bar (right)
  const barWidth = width >= 96 ? 8 : width >= 68 ? 6 : 4;
  const speedPart = formatTokenRate(input.tokenRate, theme);
  let ctxPart = formatContextBar(input.contextUsage, theme, barWidth);
  const speedWidth = measureVisibleWidth(speedPart) + 2;
  if (speedWidth + measureVisibleWidth(ctxPart) > width) {
    ctxPart = formatContextBar(input.contextUsage, theme, barWidth, true);
  }
  const row2Right = speedWidth + measureVisibleWidth(ctxPart) <= width ? `${speedPart}${sepPipe}${ctxPart}` : ctxPart;
  const row2LeftBudget = Math.max(0, width - measureVisibleWidth(row2Right) - 2);
  const row2Left = formatStatsLeft(input.usageTotals, input.tokenRate.ttftMs, theme, row2LeftBudget);
  const row2 = alignLeftRight(row2Left, row2Right, width);

  const lines = [row1, row2];

  // Optional Row 3: extension statuses ([READONLY], [GIT-ALLOW once], [GATE-BYPASS ...], plan-mode, etc.)
  const statusText = formatPriorityStatuses(input.extensionStatuses, theme);
  if (statusText) {
    lines.push(truncateAnsiToWidth(statusText, width));
  }

  return lines;
}
