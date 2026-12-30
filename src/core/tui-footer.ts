import { isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { hyperlink } from "@earendil-works/pi-tui";
import type { FooterDisplayMode } from "./config-schema.js";
import { type VirtualRouteFooterInfo, formatFooterPinBadge, formatVirtualRouteFooterModel } from "./config/routing/config.js";
import { sanitizeTerminalInlineText } from "./guard/terminal-sanitize.js";
import type { FooterHitBox, FooterHoverTarget, FooterRenderEffects } from "./tui/footer/effects.js";
import {
  CONTEXT_WARNING_PERCENT,
  formatCompactContextSegments,
  formatCompactUsageSegment,
  formatContextBar,
  formatLiveRateOnly,
  formatStatsLeft,
  formatTokenRate,
} from "./tui/footer/segments.js";
import {
  type FooterContextUsage,
  type FooterUsageTotals,
  type TokenRateSnapshot,
  NO_MODEL_HINTS,
  TokenRateTracker,
  accumulateSessionUsageEntries,
  extractSessionUsageTotals,
} from "./tui/footer-usage.js";
import { alignRow } from "./tui/row-layout.js";
import {
  type FooterThemeAdapter,
  type FooterThemeColor,
  formatCompactTokens,
  measureVisibleWidth,
  stripAnsi,
  truncateAnsiToWidth,
} from "./tui/tui-primitives.js";

// Public compatibility facade re-exports for src/index.ts.
// Internal non-footer modules must import shared TUI primitives from src/core/tui/tui-primitives.ts.
export {
  type FooterContextUsage,
  type FooterHitBox,
  type FooterHoverTarget,
  type FooterRenderEffects,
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

export type FooterLayoutMode = FooterDisplayMode;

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
  effects?: FooterRenderEffects;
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
    out += cleanFooterFragment(text.slice(last, idx)) + match[0];
    last = idx + match[0].length;
  }
  return (out + cleanFooterFragment(text.slice(last))).replace(/ +/g, " ").trim();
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
  const levelColor: FooterThemeColor = ["high", "xhigh", "max"].includes(level) ? "warning" : level === "off" ? "dim" : "muted";
  return `${modelPart}${theme.fg("dim", " · ")}${theme.fg(levelColor, level)}`;
}

function stylePathSegments(rawPath: string, theme: FooterThemeAdapter): string {
  const slashIdx = Math.max(rawPath.lastIndexOf("/"), rawPath.lastIndexOf("\\"));
  if (slashIdx < 0 || slashIdx === rawPath.length - 1) return theme.fg("text", rawPath);
  return `${theme.fg("dim", rawPath.slice(0, slashIdx + 1))}${theme.fg("text", rawPath.slice(slashIdx + 1))}`;
}

function truncatePathPreservingLeaf(rawPath: string, maxWidth: number): string {
  if (measureVisibleWidth(rawPath) <= maxWidth) return rawPath;
  const slashIdx = Math.max(rawPath.lastIndexOf("/"), rawPath.lastIndexOf("\\"));
  if (slashIdx < 0 || slashIdx === rawPath.length - 1) return truncateAnsiToWidth(rawPath, maxWidth);
  const leaf = rawPath.slice(slashIdx + 1);
  const candidate = `${rawPath.startsWith(`~${sep}`) ? `~${sep}…${sep}` : `…${sep}`}${leaf}`;
  return measureVisibleWidth(candidate) <= maxWidth ? candidate : truncateAnsiToWidth(leaf, maxWidth);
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
    return `${maybeHyperlinkCwd(stylePathSegments(clippedCwd, theme), input.cwd, input.enableHyperlinks)}${branchPart}`;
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
  return available <= 0 ? truncateAnsiToWidth(label, budget) : truncateAnsiToWidth(label, available) + pin;
}

function fitModelLabel(input: TeaFooterRenderInput, label: string, budget: number, theme: FooterThemeAdapter): string {
  if (measureVisibleWidth(label) <= budget) return label;
  const id = input.modelId;
  if (!input.provider && (id === NO_MODEL_HINTS.login || id === NO_MODEL_HINTS.select)) {
    const command = id.slice(id.indexOf("/"));
    return command.length <= budget ? theme.fg("accent", command) : "";
  }
  return truncateAnsiToWidth(label, budget);
}

interface CompactBaseRight {
  readonly modelText: string;
  readonly ctxText: string;
  readonly text: string;
}

interface CompactRightCandidate {
  readonly text: string;
  readonly usageText: string;
  readonly ctxText: string;
}

function joinParts(parts: readonly string[], divider: string): string {
  return parts.filter(Boolean).join(divider);
}

function fitWarningCompactRight(
  input: TeaFooterRenderInput,
  model: string,
  ctx: { readonly full: string; readonly tight: string },
  budget: number,
  divider: string,
  theme: FooterThemeAdapter,
): CompactBaseRight {
  const shortModel = input.virtualRoute ? model : formatModelRight(input, theme, true);
  const minShortW = Math.min(8, measureVisibleWidth(shortModel));
  for (const ctxVariant of [ctx.full, ctx.tight]) {
    if (!ctxVariant || budget < measureVisibleWidth(ctxVariant)) continue;
    const suffix = divider + ctxVariant;
    const modelBudget = budget - measureVisibleWidth(suffix);
    if (modelBudget >= minShortW) {
      const fitted = input.virtualRoute
        ? fitRouteLabel({ ...input.virtualRoute, thinkingLevel: undefined }, modelBudget, theme)
        : fitModelLabel(input, shortModel, modelBudget, theme);
      if (fitted) return { modelText: fitted, ctxText: ctxVariant, text: fitted + suffix };
    }
  }
  if (ctx.tight && measureVisibleWidth(ctx.tight) <= budget) {
    return { modelText: "", ctxText: ctx.tight, text: ctx.tight };
  }
  return { modelText: "", ctxText: "", text: "" };
}

function fitCompactBaseRight(
  input: TeaFooterRenderInput,
  budget: number,
  divider: string,
  theme: FooterThemeAdapter,
): CompactBaseRight {
  const model = formatModelRight(input, theme);
  const ctx = formatCompactContextSegments(input.contextUsage, theme, input.effects);
  const variants = ctx.full ? [ctx.full, ctx.tight] : [""];

  for (const ctxVariant of variants) {
    const suffix = ctxVariant ? divider + ctxVariant : "";
    if (measureVisibleWidth(model) <= budget - measureVisibleWidth(suffix)) {
      return { modelText: model, ctxText: ctxVariant, text: model + suffix };
    }
  }
  if (ctx.tight && (input.contextUsage?.percent ?? 0) >= CONTEXT_WARNING_PERCENT) {
    return fitWarningCompactRight(input, model, ctx, budget, divider, theme);
  }
  const fittedModel = input.virtualRoute ? fitRouteLabel(input.virtualRoute, budget, theme) : fitModelLabel(input, model, budget, theme);
  return { modelText: fittedModel, ctxText: "", text: fittedModel };
}

function buildCompactRightCandidates(
  baseRight: CompactBaseRight,
  rate: string,
  usage: { readonly full: string; readonly short: string },
  divider: string,
): CompactRightCandidate[] {
  const usageVariants = usage.full
    ? (usage.short && usage.short !== usage.full ? [usage.full, usage.short] : [usage.full])
    : [];
  const candidates: CompactRightCandidate[] = [];
  if (rate) {
    for (const u of usageVariants) {
      candidates.push({ text: joinParts([rate, baseRight.modelText, u, baseRight.ctxText], divider), usageText: u, ctxText: baseRight.ctxText });
    }
    candidates.push({ text: joinParts([rate, baseRight.modelText, baseRight.ctxText], divider), usageText: "", ctxText: baseRight.ctxText });
  }
  for (const u of usageVariants) {
    candidates.push({ text: joinParts([baseRight.modelText, u, baseRight.ctxText], divider), usageText: u, ctxText: baseRight.ctxText });
  }
  return candidates;
}

function computeCompactHitBoxes(
  chosen: CompactRightCandidate,
  leftW: number,
  padX: number,
  innerWidth: number,
): FooterHitBox[] {
  const chosenW = measureVisibleWidth(chosen.text);
  const rightRendered = chosenW > 0 && (leftW === 0 || leftW + 2 + chosenW <= innerWidth || chosenW + 2 < innerWidth);
  if (!rightRendered) return [];

  const boxes: FooterHitBox[] = [];
  let cursor = padX + innerWidth;
  const ctxW = measureVisibleWidth(chosen.ctxText);
  if (ctxW > 0) {
    boxes.push({ row: 0, startX: cursor - ctxW, endX: cursor, value: "ctx" });
    cursor -= ctxW + 3;
  }
  const usageW = measureVisibleWidth(chosen.usageText);
  if (usageW > 0) {
    boxes.push({ row: 0, startX: cursor - usageW, endX: cursor, value: "usage" });
  }
  return boxes;
}

function renderCompactFooterRow(input: TeaFooterRenderInput, width: number, theme: FooterThemeAdapter): string {
  const padX = width >= 16 ? 1 : 0;
  const innerWidth = width - padX * 2;
  const divider = theme.fg("border", " │ ");
  const status = formatPriorityStatuses(input.extensionStatuses, theme);
  const leaf = sanitizeFooterPlainText(extractWorkspaceLeaf(input.cwd, input.homeDir));
  const reserve = status ? measureVisibleWidth(status) : Math.min(8, measureVisibleWidth(leaf));
  const baseRight = fitCompactBaseRight(input, innerWidth - reserve - 2, divider, theme);
  const leftBudget = baseRight.text ? innerWidth - measureVisibleWidth(baseRight.text) - 2 : innerWidth;
  const workspace = maybeHyperlinkCwd(theme.bold(theme.fg("text", truncateAnsiToWidth(leaf, leftBudget))), input.cwd, input.enableHyperlinks);
  const branch = sanitizeFooterPlainText(input.gitBranch ?? "");
  const branchPart = branch ? divider + theme.fg("muted", branch) : "";
  const statusPart = status ? divider + status : "";
  const left = [workspace + branchPart + statusPart, workspace + statusPart, status]
    .find((part) => part && measureVisibleWidth(part) <= leftBudget)
    ?? truncateAnsiToWidth(status, leftBudget);

  const leftW = measureVisibleWidth(left);
  const candidates = buildCompactRightCandidates(
    baseRight,
    formatLiveRateOnly(input.tokenRate, theme),
    formatCompactUsageSegment(input.usageTotals, input.tokenRate.active, theme, input.effects),
    divider,
  );
  const chosen =
    candidates.find((c) => c.text && leftW + 2 + measureVisibleWidth(c.text) <= innerWidth)
    ?? { text: baseRight.text, usageText: "", ctxText: baseRight.ctxText };

  input.effects?.onHitBoxes?.(computeCompactHitBoxes(chosen, leftW, padX, innerWidth));
  const aligned = alignRow(left, chosen.text, innerWidth);
  return padX > 0 ? ` ${aligned} ` : aligned;
}

export function renderTeaFooterLines(input: TeaFooterRenderInput, theme: FooterThemeAdapter): string[] {
  const width = Math.max(1, Math.floor(input.width));
  if (input.layout !== "detailed") return [renderCompactFooterRow(input, width, theme)];

  const sepPipe = theme.fg("dim", "  ");
  const row1Right = formatModelRight(input, theme);
  const row1LeftBudget = width - measureVisibleWidth(row1Right) - 2;
  const row1 = alignRow(row1LeftBudget > 0 ? buildRow1Left(input, row1LeftBudget, theme) : "", row1Right, width);

  const barWidth = width >= 96 ? 8 : width >= 68 ? 6 : 4;
  const speedPart = formatTokenRate(input.tokenRate, theme);
  let ctxPart = formatContextBar(input.contextUsage, theme, barWidth, false, input.effects);
  const speedWidth = measureVisibleWidth(speedPart) + 2;
  if (speedWidth + measureVisibleWidth(ctxPart) > width) {
    ctxPart = formatContextBar(input.contextUsage, theme, barWidth, true, input.effects);
  }
  const row2Right = speedWidth + measureVisibleWidth(ctxPart) <= width ? `${speedPart}${sepPipe}${ctxPart}` : ctxPart;
  const row2LeftBudget = Math.max(0, width - measureVisibleWidth(row2Right) - 2);
  const row2Left = formatStatsLeft(input.usageTotals, input.tokenRate.ttftMs, theme, row2LeftBudget, input.effects);
  const row2 = alignRow(row2Left, row2Right, width);

  const hitBoxes: FooterHitBox[] = [];
  const leftW = measureVisibleWidth(row2Left);
  if (leftW > 0) hitBoxes.push({ row: 1, startX: 0, endX: leftW, value: "usage" });
  const ctxW = measureVisibleWidth(ctxPart);
  if (ctxW > 0 && measureVisibleWidth(row2Right) <= width) {
    hitBoxes.push({ row: 1, startX: Math.max(0, width - ctxW), endX: width, value: "ctx" });
  }
  input.effects?.onHitBoxes?.(hitBoxes);

  const lines = [row1, row2];
  const statusText = formatPriorityStatuses(input.extensionStatuses, theme);
  if (statusText) lines.push(truncateAnsiToWidth(statusText, width));
  return lines;
}
