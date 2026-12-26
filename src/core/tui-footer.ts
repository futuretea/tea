import { isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { hyperlink } from "@earendil-works/pi-tui";
import { type VirtualRouteFooterInfo, formatFooterPinBadge, formatVirtualRouteFooterModel } from "./config/routing/config.js";
import { sanitizeTerminalInlineText } from "./guard/terminal-sanitize.js";
import {
  type FooterContextUsage,
  type FooterUsageTotals,
  type TokenRateSnapshot,
  NO_MODEL_HINTS,
  TokenRateTracker,
  accumulateSessionUsageEntries,
  extractSessionUsageTotals,
} from "./tui/footer-usage.js";
import {
  type FooterThemeAdapter,
  type FooterThemeColor,
  formatCompactTokens,
  measureVisibleWidth,
  stripAnsi,
  truncateAnsiToWidth,
} from "./tui/tui-primitives.js";
import { alignRow } from "./tui/row-layout.js";
import { formatTurnDuration } from "./tui/turn-telemetry.js";

// Public compatibility facade re-exports for src/index.ts.
// Internal non-footer modules must import shared TUI primitives from src/core/tui/tui-primitives.ts.
export {
  type FooterContextUsage,
  type FooterThemeAdapter,
  type FooterThemeColor,
  type FooterUsageTotals,
  type TokenRateSnapshot,
  TokenRateTracker,
  accumulateSessionUsageEntries,
  extractSessionUsageTotals,
  formatCompactTokens,
  measureVisibleWidth,
  stripAnsi,
  truncateAnsiToWidth,
};

export type FooterLayoutMode = "compact" | "detailed";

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

const PRIORITY_STATUS_ORDER = new Map<string, number>([["tea-readonly", 0], ["tea-git-allow", 1], ["tea-gate-bypass", 2]]);
let cachedCwdKey: { cwd: string; homeDir: string; formatted: string } | null = null;
let cachedFileUrl: { cwd: string; href: string } | null = null;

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

const CONTEXT_WARNING_PERCENT = 70;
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
  const color: FooterThemeColor = clamped >= 90 ? "error" : clamped >= CONTEXT_WARNING_PERCENT ? "warning" : "success";
  const labelColor: FooterThemeColor = clamped >= 90 ? "error" : clamped >= CONTEXT_WARNING_PERCENT ? "warning" : "muted";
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

function formatModelRight(input: TeaFooterRenderInput, theme: FooterThemeAdapter, modelOnly = false): string {
  if (input.virtualRoute) return formatVirtualRouteFooterModel(input.virtualRoute, theme);
  const modelId = sanitizeFooterPlainText(input.modelId || "") || "no-model";
  if (modelOnly) return theme.fg("accent", modelId);
  const provider = sanitizeFooterPlainText(input.provider ?? "");
  const showProvider = (input.availableProviderCount ?? 0) > 1 && Boolean(provider);
  const providerPrefix = showProvider ? theme.fg("dim", `${provider}/`) : "";
  const modelPart = `${providerPrefix}${theme.fg("accent", modelId)}`;

  if (!input.modelSupportsReasoning) return modelPart;
  const level = sanitizeFooterPlainText(input.thinkingLevel || "") || "off";
  const levelColor: FooterThemeColor =
    ["high", "xhigh", "max"].includes(level)
      ? "warning"
      : level === "off"
        ? "dim"
        : "muted";
  return `${modelPart}${theme.fg("dim", " · ")}${theme.fg(levelColor, level)}`;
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
  if (clamped >= CONTEXT_WARNING_PERCENT) return theme.fg("warning", `${pct} ctx`);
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

function fitRouteLabel(route: VirtualRouteFooterInfo, budget: number, theme: FooterThemeAdapter): string {
  const pin = formatFooterPinBadge(route.pin, theme);
  const label = formatVirtualRouteFooterModel({ ...route, pin: "auto" }, theme);
  const available = budget - measureVisibleWidth(pin);
  if (available <= 0) return truncateAnsiToWidth(label, budget);
  return truncateAnsiToWidth(label, available) + pin;
}

function fitModelLabel(input: TeaFooterRenderInput, label: string, budget: number, theme: FooterThemeAdapter): string {
  if (measureVisibleWidth(label) <= budget) return label;
  // Only the unselected state can shorten to a command; real model IDs are opaque.
  const id = input.modelId;
  if (!input.provider && (id === NO_MODEL_HINTS.login || id === NO_MODEL_HINTS.select)) {
    const command = id.slice(id.indexOf("/"));
    return command.length <= budget ? theme.fg("accent", command) : "";
  }
  return truncateAnsiToWidth(label, budget);
}

function fitCompactModel(input: TeaFooterRenderInput, budget: number, divider: string, theme: FooterThemeAdapter): string {
  const model = formatModelRight(input, theme);
  const context = formatMinimalContextSegment(input.contextUsage, theme);
  const suffix = context ? divider + context : "";
  const modelBudget = budget - measureVisibleWidth(suffix);
  if (measureVisibleWidth(model) <= modelBudget) return model + suffix;

  // Keep a warning intact before spending columns on provider and effort labels.
  if (context && (input.contextUsage?.percent ?? 0) >= CONTEXT_WARNING_PERCENT) {
    if (budget < measureVisibleWidth(context)) return "";
    const shortModel = input.virtualRoute ? model : formatModelRight(input, theme, true);
    if (modelBudget < Math.min(8, measureVisibleWidth(shortModel))) return context;
    const fitted = input.virtualRoute
      ? fitRouteLabel({ ...input.virtualRoute, thinkingLevel: undefined }, modelBudget, theme)
      : fitModelLabel(input, shortModel, modelBudget, theme);
    return fitted + suffix;
  }
  return input.virtualRoute ? fitRouteLabel(input.virtualRoute, budget, theme) : fitModelLabel(input, model, budget, theme);
}

function renderCompactFooterRow(input: TeaFooterRenderInput, width: number, theme: FooterThemeAdapter): string {
  const padX = width >= 16 ? 1 : 0;
  const innerWidth = width - padX * 2;
  const divider = theme.fg("border", " │ ");
  const status = formatPriorityStatuses(input.extensionStatuses, theme);
  const leaf = sanitizeFooterPlainText(extractWorkspaceLeaf(input.cwd, input.homeDir));
  const reserve = status ? measureVisibleWidth(status) : Math.min(8, measureVisibleWidth(leaf));
  const right = fitCompactModel(input, innerWidth - reserve - 2, divider, theme);
  const leftBudget = right ? innerWidth - measureVisibleWidth(right) - 2 : innerWidth;
  const clippedLeaf = truncateAnsiToWidth(leaf, leftBudget);
  const workspace = maybeHyperlinkCwd(theme.bold(theme.fg("text", clippedLeaf)), input.cwd, input.enableHyperlinks);
  const branch = sanitizeFooterPlainText(input.gitBranch ?? "");
  const branchPart = branch ? divider + theme.fg("muted", branch) : "";
  const statusPart = status ? divider + status : "";
  const left = [workspace + branchPart + statusPart, workspace + statusPart, status]
    .find((part) => part && measureVisibleWidth(part) <= leftBudget)
    ?? truncateAnsiToWidth(status, leftBudget);

  // A transient rate should not make the workspace or branch jump in and out.
  const rate = formatLiveRateOnly(input.tokenRate, theme);
  const withRate = rate && right ? rate + divider + right : right;
  const fits = measureVisibleWidth(left) + 2 + measureVisibleWidth(withRate) <= innerWidth;
  const aligned = alignRow(left, fits ? withRate : right, innerWidth);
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
  const row1LeftBudget = width - measureVisibleWidth(row1Right) - 2;
  const row1Left = row1LeftBudget > 0 ? buildRow1Left(input, row1LeftBudget, theme) : "";
  const row1 = alignRow(row1Left, row1Right, width);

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
  const row2 = alignRow(row2Left, row2Right, width);

  const lines = [row1, row2];

  // Optional Row 3: extension statuses ([READONLY], [GIT-ALLOW once], [GATE-BYPASS ...], plan-mode, etc.)
  const statusText = formatPriorityStatuses(input.extensionStatuses, theme);
  if (statusText) {
    lines.push(truncateAnsiToWidth(statusText, width));
  }

  return lines;
}
