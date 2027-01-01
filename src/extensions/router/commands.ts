import { type ExtensionAPI, type ExtensionContext, VIRTUAL_MODEL_STATE_ENTRY } from "@earendil-works/pi-coding-agent";
import { resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import {
  type RouteDefinitionConfig,
  type RoutePinMode,
  VIRTUAL_ROUTE_PROVIDER,
  isTeaVirtualRouteModel,
  resolveGlobalRoutingConfig,
  resolvePhysicalRouteModel,
} from "../../core/config/routing/config.js";
import {
  type RouteBranchEntryLike,
  type TeaRouteBranchState,
  createPinnedRouteBranchState,
  readLatestRouteBranchState,
} from "../../core/config/routing/engine.js";
import type { RouteModelHealthTracker } from "../../core/config/routing/health.js";
import {
  computeRouteSessionStats,
  formatRouteExplainText,
  formatRouteStatusText,
} from "../../core/config/routing/stats.js";
import { sanitizeTerminalInlineText, sanitizeTerminalMultilineText } from "../../core/guard/terminal-sanitize.js";
import { redactHighConfidenceSecrets } from "../../core/guard/secret-redact.js";

export const ROUTE_STATE_CHANGED_EVENT = "tea:route-state-changed";

const ROUTE_USAGE = "Usage: /route [status | pin <primary|economy|auto> | explain | help]";

const ROUTE_COMPLETIONS = [
  { value: "status", label: "status", description: "Show current route status, turns, cost, and estimated savings" },
  { value: "pin primary", label: "pin primary", description: "Pin this branch to the primary tier" },
  { value: "pin economy", label: "pin economy", description: "Pin this branch to the economy tier" },
  { value: "pin auto", label: "pin auto", description: "Clear pin and resume automatic tier routing" },
  { value: "explain", label: "explain", description: "Explain recent routing decisions on this branch" },
  { value: "help", label: "help", description: "Show /route usage" },
] as const;

interface ModelCostLike {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

function safeNotify(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error" = "info"): void {
  try {
    const clean = sanitizeTerminalMultilineText(redactHighConfidenceSecrets(message).text);
    (ctx.ui as { notify?: (msg: string, lvl?: "info" | "warning" | "error") => void } | undefined)?.notify?.(clean, level);
  } catch (err) {
    void err;
  }
}

export function getRouteArgumentCompletions(prefix: string) {
  const normalized = prefix.trimStart().toLowerCase().replace(/\s+/g, " ");
  const matched = ROUTE_COMPLETIONS.filter((item) => item.value.startsWith(normalized));
  return matched.length > 0 ? matched.map((item) => ({ ...item })) : null;
}

function readBranchEntries(ctx: ExtensionContext): readonly RouteBranchEntryLike[] {
  const sm = ctx.sessionManager as {
    getBranch?: () => ReadonlyArray<unknown>;
    getEntries?: () => ReadonlyArray<unknown>;
  } | undefined;
  const raw = typeof sm?.getBranch === "function" ? sm.getBranch() : sm?.getEntries?.() ?? [];
  return raw as readonly RouteBranchEntryLike[];
}

function readSessionEntries(ctx: ExtensionContext): readonly RouteBranchEntryLike[] {
  const sm = ctx.sessionManager as {
    getEntries?: () => ReadonlyArray<unknown>;
    getBranch?: () => ReadonlyArray<unknown>;
  } | undefined;
  const raw = typeof sm?.getEntries === "function" ? sm.getEntries() : sm?.getBranch?.() ?? [];
  return raw as readonly RouteBranchEntryLike[];
}

function formatInactiveRouteMessage(routes: readonly RouteDefinitionConfig[]): string {
  if (routes.length === 0) {
    return "No Tea virtual route is currently active, and no routing.routes are configured in tea.config.json or tea.local.json.";
  }
  const listed = routes
    .map((r) => `${VIRTUAL_ROUTE_PROVIDER}/${sanitizeTerminalInlineText(r.id)}`)
    .join(", ");
  return `No Tea virtual route is currently active. Configured routes: ${listed}. Select one with /model.`;
}

function resolveActiveRoute(
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
): { route: RouteDefinitionConfig; routes: readonly RouteDefinitionConfig[] } | { route: null; routes: readonly RouteDefinitionConfig[] } {
  const { routing } = resolveGlobalRoutingConfig(resolveTeaHome(env), env);
  if (!isTeaVirtualRouteModel(ctx.model)) {
    return { route: null, routes: routing.routes };
  }
  const activeId = (ctx.model as { id: string }).id;
  const route = routing.routes.find((r) => r.id === activeId) ?? null;
  return { route, routes: routing.routes };
}

function canonicalizeRouteRefBestEffort(modelRef: string, registry: ExtensionContext["modelRegistry"]): string {
  const res = resolvePhysicalRouteModel(modelRef, registry);
  return res.ok ? `${res.model.provider}/${res.model.id}` : modelRef;
}

function canonicalizeRouteForRegistry(
  route: RouteDefinitionConfig,
  registry: ExtensionContext["modelRegistry"],
): RouteDefinitionConfig {
  return {
    ...route,
    ...(route.economy ? { economy: { ...route.economy, model: canonicalizeRouteRefBestEffort(route.economy.model, registry) } } : {}),
    primary: { ...route.primary, model: canonicalizeRouteRefBestEffort(route.primary.model, registry) },
    fallback: route.fallback.map((fb) => canonicalizeRouteRefBestEffort(fb, registry)),
  };
}

function handleRoutePin(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  route: RouteDefinitionConfig,
  branchState: TeaRouteBranchState | undefined,
  tokens: readonly string[],
): void {
  const mode = tokens[1]?.toLowerCase();
  if (tokens.length !== 2 || (mode !== "primary" && mode !== "economy" && mode !== "auto")) {
    safeNotify(ctx, "Usage: /route pin <primary|economy|auto>", "warning");
    return;
  }
  const canonicalRoute = canonicalizeRouteForRegistry(route, ctx.modelRegistry);
  const pinMode: RoutePinMode = mode;
  const nextState = createPinnedRouteBranchState(branchState, pinMode, canonicalRoute);
  const effectivePin: RoutePinMode = nextState.pin ?? "auto";
  pi.appendEntry(VIRTUAL_MODEL_STATE_ENTRY, {
    provider: VIRTUAL_ROUTE_PROVIDER,
    modelId: route.id,
    state: nextState,
  });
  (pi.events as { emit?: (event: string, data?: unknown) => void } | undefined)?.emit?.(ROUTE_STATE_CHANGED_EVENT, {
    routeId: route.id,
    pin: effectivePin,
  });
  const label = `${VIRTUAL_ROUTE_PROVIDER}/${sanitizeTerminalInlineText(route.id)}`;
  const msg =
    effectivePin === "auto"
      ? `Route ${label}: pin cleared (auto routing resumed).`
      : `Route ${label}: pinned to ${effectivePin} (${nextState.modelRef} · ${nextState.thinkingLevel}).`;
  safeNotify(ctx, msg, "info");
}

function handleRouteStatus(
  ctx: ExtensionContext,
  route: RouteDefinitionConfig,
  branchState: TeaRouteBranchState | undefined,
  healthTracker?: RouteModelHealthTracker,
): void {
  const canonicalRoute = canonicalizeRouteForRegistry(route, ctx.modelRegistry);
  const entries = readSessionEntries(ctx);
  const getModelCost = (modelRef: string): ModelCostLike | undefined => {
    const res = resolvePhysicalRouteModel(modelRef, ctx.modelRegistry);
    if (!res.ok) return undefined;
    return (res.model as { cost?: ModelCostLike }).cost;
  };
  const stats = computeRouteSessionStats({ entries, route: canonicalRoute, branchState, getModelCost });
  const coolingModels = healthTracker ? healthTracker.listCooling() : undefined;
  safeNotify(ctx, formatRouteStatusText(stats, canonicalRoute, coolingModels), "info");
}

function handleRouteCommand(
  pi: ExtensionAPI,
  args: string,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  healthTracker?: RouteModelHealthTracker,
): void {
  const tokens = args.trim().split(/\s+/).filter(Boolean);
  const sub = (tokens[0] ?? "status").toLowerCase();

  if (sub === "help" || sub === "-h" || sub === "--help") {
    safeNotify(ctx, ROUTE_USAGE, "info");
    return;
  }

  const { route, routes } = resolveActiveRoute(ctx, env);
  if (!route) {
    safeNotify(ctx, formatInactiveRouteMessage(routes), sub === "pin" ? "warning" : "info");
    return;
  }

  const branchState = readLatestRouteBranchState(readBranchEntries(ctx), VIRTUAL_ROUTE_PROVIDER, route.id);

  if (sub === "status") {
    if (tokens.length > 1) {
      safeNotify(ctx, ROUTE_USAGE, "warning");
      return;
    }
    handleRouteStatus(ctx, route, branchState, healthTracker);
    return;
  }

  if (sub === "explain") {
    if (tokens.length > 1) {
      safeNotify(ctx, ROUTE_USAGE, "warning");
      return;
    }
    safeNotify(ctx, formatRouteExplainText(route, branchState), "info");
    return;
  }

  if (sub === "pin") {
    handleRoutePin(pi, ctx, route, branchState, tokens);
    return;
  }

  safeNotify(ctx, `Unknown /route subcommand "${sanitizeTerminalInlineText(tokens[0] ?? "")}". ${ROUTE_USAGE}`, "warning");
}

export function registerRouterCommands(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv = process.env,
  healthTracker?: RouteModelHealthTracker,
): void {
  pi.registerCommand("route", {
    description: "Inspect or control smart model routing: /route [status | pin <primary|economy|auto> | explain | help]",
    getArgumentCompletions: getRouteArgumentCompletions,
    async handler(args, ctx) {
      handleRouteCommand(pi, args, ctx, env, healthTracker);
    },
  });
}
