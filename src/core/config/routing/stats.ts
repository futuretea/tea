import type { SubagentEffort } from "../../config-schema.js";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import type { RouteDefinitionConfig, RoutePinMode, RouteTierName } from "./config.js";
import type { RouteBranchEntryLike, TeaRouteBranchState } from "./engine.js";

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
  totalCost: number;
  byModel: RouteModelUsageBreakdown[];
  estimatedPrimaryOnlyCost: number | null;
  estimatedSavings: number | null;
  savingsStatus: "estimated" | "unknown";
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonNegFinite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function isValidRate(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function resolveAssistantModelRef(msg: Record<string, unknown>): string {
  const provider = typeof msg.provider === "string" ? msg.provider.trim() : "";
  const model = typeof msg.model === "string" ? msg.model.trim() : "";
  if (provider && model) return `${provider}/${model}`;
  return model || provider || "unknown";
}

function extractUsageNumbers(msg: Record<string, unknown>): {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
} {
  const usage = isRecord(msg.usage) ? msg.usage : undefined;
  const costObj = usage && isRecord(usage.cost) ? usage.cost : undefined;
  return {
    input: nonNegFinite(usage?.input),
    output: nonNegFinite(usage?.output),
    cacheRead: nonNegFinite(usage?.cacheRead),
    cacheWrite: nonNegFinite(usage?.cacheWrite),
    cost: nonNegFinite(costObj?.total),
  };
}

function computePrimarySavings(
  totals: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number },
  primaryCost: ModelCostRates | undefined,
): { estimatedPrimaryOnlyCost: number | null; estimatedSavings: number | null; savingsStatus: "estimated" | "unknown" } {
  if (!primaryCost || !isValidRate(primaryCost.input) || !isValidRate(primaryCost.output)) {
    return { estimatedPrimaryOnlyCost: null, estimatedSavings: null, savingsStatus: "unknown" };
  }
  const cacheReadRate = primaryCost.cacheRead === undefined ? 0 : primaryCost.cacheRead;
  const cacheWriteRate = primaryCost.cacheWrite === undefined ? 0 : primaryCost.cacheWrite;
  if (!isValidRate(cacheReadRate) || !isValidRate(cacheWriteRate)) {
    return { estimatedPrimaryOnlyCost: null, estimatedSavings: null, savingsStatus: "unknown" };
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

export function computeRouteSessionStats(args: {
  entries: readonly RouteBranchEntryLike[];
  route: RouteDefinitionConfig;
  branchState?: TeaRouteBranchState;
  getModelCost?: (modelRef: string) => ModelCostRates | undefined;
}): RouteSessionStats {
  const byModelMap = new Map<string, RouteModelUsageBreakdown>();
  const totals = { turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };

  for (const entry of args.entries) {
    if (entry.type !== "message" || !isRecord(entry.message) || entry.message.role !== "assistant") continue;
    const modelRef = resolveAssistantModelRef(entry.message);
    const usage = extractUsageNumbers(entry.message);
    totals.turns += 1;
    totals.input += usage.input;
    totals.output += usage.output;
    totals.cacheRead += usage.cacheRead;
    totals.cacheWrite += usage.cacheWrite;
    totals.cost += usage.cost;

    const existing = byModelMap.get(modelRef);
    if (existing) {
      existing.turns += 1;
      existing.inputTokens += usage.input;
      existing.outputTokens += usage.output;
      existing.cacheReadTokens += usage.cacheRead;
      existing.cacheWriteTokens += usage.cacheWrite;
      existing.cost += usage.cost;
    } else {
      byModelMap.set(modelRef, {
        modelRef,
        turns: 1,
        inputTokens: usage.input,
        outputTokens: usage.output,
        cacheReadTokens: usage.cacheRead,
        cacheWriteTokens: usage.cacheWrite,
        cost: usage.cost,
      });
    }
  }

  const savings = computePrimarySavings(totals, args.getModelCost?.(args.route.primary.model));
  return {
    routeId: args.route.id,
    totalTurns: totals.turns,
    totalCost: totals.cost,
    byModel: [...byModelMap.values()],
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

export function formatRouteStatusText(stats: RouteSessionStats, route: RouteDefinitionConfig): string {
  const safeId = sanitizeTerminalInlineText(stats.routeId || route.id) || "route";
  const safeName = sanitizeTerminalInlineText(route.name) || safeId;
  const safeTier = stats.currentTier ? sanitizeTerminalInlineText(stats.currentTier) : "auto";
  const safeModel = stats.currentModelRef ? sanitizeTerminalInlineText(stats.currentModelRef) : "none";
  const safeEffort = stats.currentThinkingLevel ? ` · ${sanitizeTerminalInlineText(stats.currentThinkingLevel)}` : "";

  const lines = [
    `Route: tea/${safeId} (${safeName}) | pin: ${stats.pin}`,
    `Active: ${safeTier} -> ${safeModel}${safeEffort}`,
    `Session: ${stats.totalTurns} turn(s) | actual cost: ${formatUsd(stats.totalCost)}`,
  ];

  if (stats.savingsStatus === "estimated" && stats.estimatedPrimaryOnlyCost !== null && stats.estimatedSavings !== null) {
    lines.push(
      `Estimated primary-only: ${formatUsd(stats.estimatedPrimaryOnlyCost)} | savings: ${formatUsd(stats.estimatedSavings)}`,
    );
  } else {
    lines.push("Estimated savings: unknown (primary model pricing unavailable)");
  }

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
