import { VIRTUAL_MODEL_STATE_ENTRY } from "@earendil-works/pi-coding-agent";
import type { SubagentEffort } from "../../config-schema.js";
import {
  type SessionUsageAnalytics,
  analyzeSessionUsage,
  formatSessionModelKey,
  parseSessionUsage,
} from "../../guard/session/usage-analytics.js";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { type RouteDefinitionConfig, type RoutePinMode, type RouteTierName, VIRTUAL_ROUTE_PROVIDER } from "./config.js";
import type { RouteBranchEntryLike, TeaRouteBranchState } from "./engine.js";
import type { RouteModelHealthSnapshot } from "./health.js";

export interface RouteModelUsageBreakdown {
  modelRef: string;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cost: number;
}

export interface RouteSessionStats {
  routeId: string;
  totalTurns: number;
  /** Unified session total cost across main, subagents, and auxiliary calls (matches /context and footer). */
  totalCost: number;
  mainCost: number;
  subagentCost: number;
  auxiliaryCost: number;
  sidecarCost: number;
  subagentRequests: number;
  auxiliaryRequests: number;
  /** Main-session turns attributable to this route and included in savings estimation. */
  attributableTurns: number;
  attributableCost: number;
  unattributedMainTurns: number;
  usage: SessionUsageAnalytics;
  byModel: RouteModelUsageBreakdown[];
  estimatedPrimaryOnlyCost: number | null;
  estimatedSavings: number | null;
  savingsStatus: "estimated" | "unknown";
  savingsUnavailableReason?: "missing_primary_pricing" | "no_attributable_turns";
  pin: RoutePinMode;
  currentTier?: RouteTierName;
  currentModelRef?: string;
  currentThinkingLevel?: SubagentEffort;
}

interface ModelCostRates {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

type ActiveRouteSelection = "unknown" | "this_route" | "other_model";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidRate(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function buildRouteTargetModelSet(route: RouteDefinitionConfig): Set<string> {
  const targets = new Set<string>([route.primary.model.trim().toLowerCase()]);
  if (route.economy?.model) targets.add(route.economy.model.trim().toLowerCase());
  for (const fb of route.fallback) targets.add(fb.trim().toLowerCase());
  return targets;
}

function matchesRouteTargetSet(targets: ReadonlySet<string>, modelRef: string): boolean {
  const lower = modelRef.trim().toLowerCase();
  if (!lower) return false;
  if (targets.has(lower)) return true;
  const slashIdx = lower.indexOf("/");
  if (slashIdx > 0 && slashIdx < lower.length - 1) {
    return targets.has(lower.slice(slashIdx + 1));
  }
  return false;
}

function classifyProviderModelSelection(
  raw: Record<string, unknown>,
  routeId: string,
): ActiveRouteSelection | undefined {
  const provider = typeof raw.provider === "string" ? raw.provider.trim() : "";
  const modelId = typeof raw.modelId === "string" ? raw.modelId.trim() : "";
  if (!provider && !modelId) return undefined;
  return provider === VIRTUAL_ROUTE_PROVIDER && modelId === routeId ? "this_route" : "other_model";
}

function classifySelectionTransition(
  entry: Record<string, unknown>,
  routeId: string,
): ActiveRouteSelection | undefined {
  if (entry.type === "model_change") return classifyProviderModelSelection(entry, routeId);
  if (entry.type === "custom" && entry.customType === VIRTUAL_MODEL_STATE_ENTRY && isRecord(entry.data)) {
    return classifyProviderModelSelection(entry.data, routeId);
  }
  return undefined;
}

function computePrimarySavings(
  totals: { turns: number; input: number; output: number; cacheRead: number; cacheWrite: number; cost: number },
  primaryCost: ModelCostRates | undefined,
): {
  estimatedPrimaryOnlyCost: number | null;
  estimatedSavings: number | null;
  savingsStatus: "estimated" | "unknown";
  savingsUnavailableReason?: "missing_primary_pricing" | "no_attributable_turns";
} {
  if (totals.turns <= 0) {
    return {
      estimatedPrimaryOnlyCost: null,
      estimatedSavings: null,
      savingsStatus: "unknown",
      savingsUnavailableReason: "no_attributable_turns",
    };
  }
  if (!primaryCost || !isValidRate(primaryCost.input) || !isValidRate(primaryCost.output)) {
    return {
      estimatedPrimaryOnlyCost: null,
      estimatedSavings: null,
      savingsStatus: "unknown",
      savingsUnavailableReason: "missing_primary_pricing",
    };
  }
  const cacheReadRate = primaryCost.cacheRead === undefined ? 0 : primaryCost.cacheRead;
  const cacheWriteRate = primaryCost.cacheWrite === undefined ? 0 : primaryCost.cacheWrite;
  if (!isValidRate(cacheReadRate) || !isValidRate(cacheWriteRate)) {
    return {
      estimatedPrimaryOnlyCost: null,
      estimatedSavings: null,
      savingsStatus: "unknown",
      savingsUnavailableReason: "missing_primary_pricing",
    };
  }
  const estimatedPrimaryOnlyCost =
    (totals.input * primaryCost.input +
      totals.output * primaryCost.output +
      totals.cacheRead * cacheReadRate +
      totals.cacheWrite * cacheWriteRate) /
    1_000_000;
  return {
    estimatedPrimaryOnlyCost,
    estimatedSavings: estimatedPrimaryOnlyCost - totals.cost,
    savingsStatus: "estimated",
  };
}

function recordByModel(
  byModelMap: Map<string, RouteModelUsageBreakdown>,
  modelRef: string,
  parsed: { input: number; output: number; cacheRead: number; cacheWrite: number; costTotal: number },
): void {
  const existing = byModelMap.get(modelRef);
  if (existing) {
    existing.turns += 1;
    existing.inputTokens += parsed.input;
    existing.outputTokens += parsed.output;
    existing.cacheReadTokens += parsed.cacheRead;
    existing.cacheWriteTokens += parsed.cacheWrite;
    existing.cost += parsed.costTotal;
    return;
  }
  byModelMap.set(modelRef, {
    modelRef,
    turns: 1,
    inputTokens: parsed.input,
    outputTokens: parsed.output,
    cacheReadTokens: parsed.cacheRead,
    cacheWriteTokens: parsed.cacheWrite,
    cost: parsed.costTotal,
  });
}

function resolveActiveRouteSelection(
  rawEntry: Record<string, unknown>,
  routeId: string,
  selectionById: Map<string, ActiveRouteSelection>,
  sequentialSelection: ActiveRouteSelection,
): ActiveRouteSelection {
  const hasExplicitRootParent = "parentId" in rawEntry && rawEntry.parentId === null;
  const parentId = typeof rawEntry.parentId === "string" ? rawEntry.parentId : undefined;
  const inherited: ActiveRouteSelection = hasExplicitRootParent
    ? "unknown"
    : (parentId ? selectionById.get(parentId) : undefined) ?? sequentialSelection;
  const activeSelection: ActiveRouteSelection = classifySelectionTransition(rawEntry, routeId) ?? inherited;
  if (typeof rawEntry.id === "string" && rawEntry.id) selectionById.set(rawEntry.id, activeSelection);
  return activeSelection;
}

function collectRoutedMainBreakdown(
  entries: readonly RouteBranchEntryLike[],
  route: RouteDefinitionConfig,
) {
  const routeTargets = buildRouteTargetModelSet(route);
  const byModelMap = new Map<string, RouteModelUsageBreakdown>();
  const selectionById = new Map<string, ActiveRouteSelection>();
  let sequentialSelection: ActiveRouteSelection = "unknown";
  let mainTurns = 0;
  let unattributedMainTurns = 0;
  const attributable = { turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };

  for (const rawEntry of entries) {
    if (!isRecord(rawEntry)) continue;
    sequentialSelection = resolveActiveRouteSelection(rawEntry, route.id, selectionById, sequentialSelection);
    if (rawEntry.type !== "message" || !isRecord(rawEntry.message) || rawEntry.message.role !== "assistant") continue;

    const msg = rawEntry.message;
    const parsed = parseSessionUsage(msg.usage);
    const configuredRef = formatSessionModelKey(msg.provider, msg.model);
    const responseRef = formatSessionModelKey(msg.provider, msg.model, msg.responseModel);
    mainTurns += 1;
    recordByModel(byModelMap, configuredRef, parsed ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costTotal: 0 });

    const matchesRouteTarget =
      matchesRouteTargetSet(routeTargets, configuredRef) || matchesRouteTargetSet(routeTargets, responseRef);
    if (parsed?.hasReportedCost && sequentialSelection !== "other_model" && matchesRouteTarget) {
      attributable.turns += 1;
      attributable.input += parsed.input;
      attributable.output += parsed.output;
      attributable.cacheRead += parsed.cacheRead;
      attributable.cacheWrite += parsed.cacheWrite;
      attributable.cost += parsed.costTotal;
    } else {
      unattributedMainTurns += 1;
    }
  }

  return { mainTurns, unattributedMainTurns, attributable, byModel: [...byModelMap.values()] };
}

export function computeRouteSessionStats(args: {
  entries: readonly RouteBranchEntryLike[];
  route: RouteDefinitionConfig;
  branchState?: TeaRouteBranchState;
  getModelCost?: (modelRef: string) => ModelCostRates | undefined;
}): RouteSessionStats {
  const usage = analyzeSessionUsage(args.entries);
  const { mainTurns, unattributedMainTurns, attributable, byModel } = collectRoutedMainBreakdown(
    args.entries,
    args.route,
  );
  const savings = computePrimarySavings(attributable, args.getModelCost?.(args.route.primary.model));

  return {
    routeId: args.route.id,
    totalTurns: mainTurns,
    totalCost: usage.totals.cost,
    mainCost: usage.mainTotals.cost,
    subagentCost: usage.subagentTotals.cost,
    auxiliaryCost: usage.auxiliaryTotals.cost,
    sidecarCost: usage.sidecarTotals.cost,
    subagentRequests: usage.subagentRequests,
    auxiliaryRequests: usage.auxiliaryRequests,
    attributableTurns: attributable.turns,
    attributableCost: attributable.cost,
    unattributedMainTurns,
    usage,
    byModel,
    ...savings,
    pin: args.branchState?.pin ?? "auto",
    ...(args.branchState?.tier !== undefined ? { currentTier: args.branchState.tier } : {}),
    ...(args.branchState?.modelRef !== undefined ? { currentModelRef: args.branchState.modelRef } : {}),
    ...(args.branchState?.thinkingLevel !== undefined ? { currentThinkingLevel: args.branchState.thinkingLevel } : {}),
  };
}

function formatUsd(amount: number): string {
  return `$${amount.toFixed(4)}`;
}

function formatCoolingModelsLine(
  route: RouteDefinitionConfig,
  coolingModels?: readonly RouteModelHealthSnapshot[],
): string | undefined {
  if (!coolingModels?.length) return undefined;
  const routeTargets = buildRouteTargetModelSet(route);
  const relevant = coolingModels.filter((c) => c.status === "cooling" && matchesRouteTargetSet(routeTargets, c.modelRef));
  if (relevant.length === 0) return undefined;
  const summary = relevant
    .map((c) => `${sanitizeTerminalInlineText(c.modelRef)} (${c.kind ?? "failure"}, ${Math.max(1, Math.ceil(c.remainingCooldownMs / 1_000))}s left)`)
    .join(", ");
  return `Cooling: ${summary}`;
}

function formatSavingsStatusLine(stats: RouteSessionStats): string {
  if (stats.savingsStatus === "estimated" && stats.estimatedPrimaryOnlyCost !== null && stats.estimatedSavings !== null) {
    return `Estimated primary-only: ${formatUsd(stats.estimatedPrimaryOnlyCost)} | savings: ${formatUsd(stats.estimatedSavings)} (${stats.attributableTurns} attributable turn(s))`;
  }
  return stats.savingsUnavailableReason === "no_attributable_turns"
    ? "Estimated savings: unknown (no attributable route turns)"
    : "Estimated savings: unknown (primary model pricing unavailable)";
}

export function formatRouteStatusText(
  stats: RouteSessionStats,
  route: RouteDefinitionConfig,
  coolingModels?: readonly RouteModelHealthSnapshot[],
): string {
  const safeId = sanitizeTerminalInlineText(stats.routeId || route.id) || "route";
  const safeName = sanitizeTerminalInlineText(route.name) || safeId;
  const safeTier = stats.currentTier ? sanitizeTerminalInlineText(stats.currentTier) : "auto";
  const safeModel = stats.currentModelRef ? sanitizeTerminalInlineText(stats.currentModelRef) : "none";
  const safeEffort = stats.currentThinkingLevel ? ` · ${sanitizeTerminalInlineText(stats.currentThinkingLevel)}` : "";

  const lines = [
    `Route: tea/${safeId} (${safeName}) | pin: ${stats.pin}`,
    `Active: ${safeTier} -> ${safeModel}${safeEffort}`,
    `Session: ${stats.totalTurns} turn(s) | total cost: ${formatUsd(stats.totalCost)} (main: ${formatUsd(stats.mainCost)}, subagents: ${formatUsd(stats.subagentCost)}, auxiliary: ${formatUsd(stats.auxiliaryCost)})`,
  ];
  const coolingLine = formatCoolingModelsLine(route, coolingModels);
  if (coolingLine) lines.push(coolingLine);
  lines.push(formatSavingsStatusLine(stats));

  for (const item of stats.byModel) {
    const ref = sanitizeTerminalInlineText(item.modelRef) || "unknown";
    lines.push(
      `  - ${ref}: ${item.turns} turn(s), in=${item.inputTokens}, out=${item.outputTokens}, cost=${formatUsd(item.cost)}`,
    );
  }
  return lines.join("\n");
}

export function formatRouteExplainText(
  route: RouteDefinitionConfig,
  branchState: TeaRouteBranchState | undefined,
): string {
  const safeId = sanitizeTerminalInlineText(route.id) || "route";
  const safeName = sanitizeTerminalInlineText(route.name) || safeId;
  if (!branchState) {
    return `Route: tea/${safeId} (${safeName})\nNo route decisions recorded on this branch yet.`;
  }
  const safeModel = sanitizeTerminalInlineText(branchState.modelRef) || "unknown";
  const safeReason = sanitizeTerminalInlineText(branchState.lastReason) || "n/a";
  const lines = [
    `Route: tea/${safeId} (${safeName}) | pin: ${branchState.pin}`,
    `Last: ${branchState.tier} -> ${safeModel} · ${branchState.thinkingLevel} (${branchState.lastSource}): ${safeReason}`,
  ];
  const recent = branchState.history.slice(-5);
  if (recent.length > 0) {
    lines.push("Recent decisions:");
    for (const rec of recent) {
      const recModel = sanitizeTerminalInlineText(rec.modelRef) || "unknown";
      const recDetail = sanitizeTerminalInlineText(rec.detail) || "n/a";
      lines.push(`  - [${rec.reason}/${rec.source}] ${rec.tier} -> ${recModel} · ${rec.thinkingLevel}: ${recDetail}`);
    }
  }
  return lines.join("\n");
}
