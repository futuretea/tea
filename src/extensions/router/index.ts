import { randomUUID } from "node:crypto";
import type {
  ExtensionAPI,
  ExtensionContext,
  ModelRoute,
  ModelRouteRequest,
} from "@earendil-works/pi-coding-agent";
import { resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import type { SubagentEffort } from "../../core/config-schema.js";
import {
  type RouteDefinitionConfig,
  VIRTUAL_ROUTE_PROVIDER,
  isTeaVirtualRouteModel,
  resolveGlobalRoutingConfig,
  resolvePhysicalRouteModel,
} from "../../core/config/routing/config.js";
import {
  type ClassifierCallInput,
  type ClassifierCallResult,
  type RouteBranchEntryLike,
  type RouteMessageLike,
  type TeaRouteBranchState,
  evaluateRouteDecision,
  extractInvokedSkillsFromBranch,
  isTeaRouteBranchState,
  readLatestRouteBranchState,
} from "../../core/config/routing/engine.js";
import { RouteModelHealthTracker } from "../../core/config/routing/health.js";
import { adjustContextUsageForShake } from "../../core/guard/shake/context-usage.js";
import { sanitizeTerminalInlineText } from "../../core/guard/terminal-sanitize.js";
import { redactHighConfidenceSecrets } from "../../core/guard/secret-redact.js";
import { isPlanExtensionEnabled, readSessionPlanState } from "../plan/plan-state.js";
import { readSessionActiveWorkflowRunPaths } from "../workflow/active-run-state.js";
import { ROUTE_STATE_CHANGED_EVENT, registerRouterCommands } from "./commands.js";

export { ROUTE_STATE_CHANGED_EVENT };

export const SUBAGENT_VIRTUAL_ROUTE_PROVIDER = "tea-subagent" as const;
export const SUBAGENT_NO_ECONOMY_ROUTE_PROVIDER = "tea-subagent-noeco" as const;

export interface ChildVirtualRouteAttachment {
  readonly virtualModelTarget: { readonly provider: string; readonly id: string; readonly displayRef: string };
  readonly extensionFactory: (pi: ExtensionAPI) => void;
}

export type ChildVirtualRouteFactory = (args: {
  readonly route: RouteDefinitionConfig;
  readonly noEconomy: boolean;
}) => ChildVirtualRouteAttachment;

type PhysicalModel = ModelRoute<TeaRouteBranchState>["model"];

interface StreamResultMessageLike {
  stopReason?: string;
  errorMessage?: string;
  content?: unknown;
}

function sanitizeClassifierError(raw: string): string {
  const safe = sanitizeTerminalInlineText(redactHighConfidenceSecrets(raw).text);
  return safe || "classifier call failed";
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (part): part is { type: "text"; text: string } =>
        typeof part === "object" &&
        part !== null &&
        (part as { type?: unknown }).type === "text" &&
        typeof (part as { text?: unknown }).text === "string",
    )
    .map((part) => part.text)
    .join("");
}

function extractLatestUserFallbackText(messages: readonly RouteMessageLike[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg?.role !== "user") continue;
    const text = extractMessageText(msg.content).trim();
    if (text) return text;
  }
  return undefined;
}

function readBranchEntries(ctx: ExtensionContext): readonly RouteBranchEntryLike[] {
  const sm = ctx.sessionManager as {
    getBranch?: () => ReadonlyArray<unknown>;
    getEntries?: () => ReadonlyArray<unknown>;
  } | undefined;
  const raw = typeof sm?.getBranch === "function" ? sm.getBranch() : sm?.getEntries?.() ?? [];
  return raw as readonly RouteBranchEntryLike[];
}

function readPlanPhaseSafe(ctx: ExtensionContext, env: NodeJS.ProcessEnv): string {
  try {
    if (!ctx.cwd || !isPlanExtensionEnabled(ctx.cwd, env)) return "idle";
    return readSessionPlanState(ctx).phase;
  } catch {
    return "idle";
  }
}

function canonicalRefOf(model: { readonly provider: string; readonly id: string }): string {
  return `${model.provider}/${model.id}`;
}

function validateAllRouteTargets(
  route: RouteDefinitionConfig,
  registry: ExtensionContext["modelRegistry"],
): { canonicalRoute: RouteDefinitionConfig; classifierModel?: PhysicalModel } {
  const primaryRes = resolvePhysicalRouteModel(route.primary.model, registry, `Route "${route.id}" primary`);
  if (!primaryRes.ok) throw new Error(primaryRes.error);

  let economy = route.economy;
  if (route.economy) {
    const ecoRes = resolvePhysicalRouteModel(route.economy.model, registry, `Route "${route.id}" economy`);
    if (!ecoRes.ok) throw new Error(ecoRes.error);
    economy = { ...route.economy, model: canonicalRefOf(ecoRes.model) };
  }

  const fallback = route.fallback.map((model, i) => {
    const fbRes = resolvePhysicalRouteModel(model, registry, `Route "${route.id}" fallback[${i}]`);
    if (!fbRes.ok) throw new Error(fbRes.error);
    return canonicalRefOf(fbRes.model);
  });

  const canonicalRoute: RouteDefinitionConfig = {
    ...route,
    ...(economy ? { economy } : {}),
    primary: { ...route.primary, model: canonicalRefOf(primaryRes.model) },
    fallback,
  };
  if (!route.classifier) return { canonicalRoute };
  const clsRes = resolvePhysicalRouteModel(route.classifier.model, registry, `Route "${route.id}" classifier`);
  if (!clsRes.ok) throw new Error(clsRes.error);
  return { canonicalRoute, classifierModel: clsRes.model as PhysicalModel };
}

function waitForStreamResult(
  stream: { result(): Promise<StreamResultMessageLike> },
  signal: AbortSignal,
): Promise<StreamResultMessageLike> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new Error("classifier aborted"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("classifier timed out"));
    signal.addEventListener("abort", onAbort, { once: true });
    stream.result().then(
      (msg) => {
        signal.removeEventListener("abort", onAbort);
        resolve(msg);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function throwIfRouteAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  const reason = signal.reason;
  throw reason instanceof Error ? reason : new Error(typeof reason === "string" && reason ? reason : "Route request aborted.");
}

function createClassifierCaller(
  classifierModel: PhysicalModel,
  timeoutMs: number,
  requestSignal: AbortSignal | undefined,
  registry: ExtensionContext["modelRegistry"],
): (input: ClassifierCallInput) => Promise<ClassifierCallResult> {
  return async (input: ClassifierCallInput): Promise<ClassifierCallResult> => {
    throwIfRouteAborted(requestSignal);
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = requestSignal ? AbortSignal.any([requestSignal, timeoutSignal]) : timeoutSignal;
    try {
      const stream = registry.streamSimple(
        classifierModel,
        {
          systemPrompt: input.systemPrompt,
          messages: [{ role: "user", content: input.userPrompt, timestamp: Date.now() }],
        },
        { maxRetries: 0, cacheRetention: "none", maxTokens: 64, signal },
      );
      const message = await waitForStreamResult(stream, signal);
      throwIfRouteAborted(requestSignal);
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        return { ok: false, error: sanitizeClassifierError(message.errorMessage || message.stopReason) };
      }
      return { ok: true, rawText: extractMessageText(message.content) };
    } catch (err) {
      throwIfRouteAborted(requestSignal);
      const raw = err instanceof Error ? err.message : String(err);
      return { ok: false, error: sanitizeClassifierError(raw) };
    }
  };
}

function extractRequestRefs(request: ModelRouteRequest<TeaRouteBranchState>) {
  const previous = request.previous
    ? {
        modelRef: `${request.previous.model.provider}/${request.previous.model.id}`,
        ...(request.previous.thinkingLevel ? { thinkingLevel: request.previous.thinkingLevel as SubagentEffort } : {}),
      }
    : undefined;
  const failed = request.failed
    ? {
        modelRef: `${request.failed.model.provider}/${request.failed.model.id}`,
        ...(request.failed.thinkingLevel ? { thinkingLevel: request.failed.thinkingLevel as SubagentEffort } : {}),
        ...(request.failed.message?.stopReason ? { stopReason: request.failed.message.stopReason } : {}),
        ...(request.failed.message?.errorMessage ? { errorMessage: request.failed.message.errorMessage } : {}),
      }
    : undefined;
  return { previous, failed };
}

function readEstimatedContextTokensSafe(
  ctx: ExtensionContext,
  branchEntries: readonly unknown[],
): number | undefined {
  try {
    const raw = ctx.getContextUsage?.() as { tokens?: unknown; contextWindow?: unknown; percent?: unknown } | undefined;
    if (!raw || typeof raw.tokens !== "number" || !Number.isFinite(raw.tokens) || raw.tokens < 0) return undefined;
    const contextWindow = typeof raw.contextWindow === "number" && Number.isFinite(raw.contextWindow) ? raw.contextWindow : 0;
    const percent = typeof raw.percent === "number" && Number.isFinite(raw.percent) ? raw.percent : null;
    const adjusted = adjustContextUsageForShake({ tokens: raw.tokens, contextWindow, percent }, branchEntries);
    return typeof adjusted?.tokens === "number" && Number.isFinite(adjusted.tokens) && adjusted.tokens >= 0
      ? adjusted.tokens
      : undefined;
  } catch {
    return undefined;
  }
}

function readWorkflowActiveSafe(ctx: ExtensionContext): boolean {
  try {
    return readSessionActiveWorkflowRunPaths(ctx).length > 0;
  } catch {
    return false;
  }
}

function collectRouteContextInputs(
  route: RouteDefinitionConfig,
  request: ModelRouteRequest<TeaRouteBranchState>,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  providerName: string,
  virtualModelId: string,
  childSession: boolean,
) {
  const isUserReason = request.reason === "user";
  const hasRequestState = isTeaRouteBranchState(request.state);
  const needsBranchEntries = isUserReason || (request.reason !== "direct" && !hasRequestState);
  const branchEntries = needsBranchEntries ? readBranchEntries(ctx) : [];
  const requestMessages: readonly RouteMessageLike[] = request.messages;
  return {
    isUserReason,
    branchEntries,
    requestMessages,
    planPhase: isUserReason && !childSession ? readPlanPhaseSafe(ctx, env) : "idle",
    workflowActive: isUserReason && !childSession ? readWorkflowActiveSafe(ctx) : false,
    estimatedContextTokens: isUserReason && !childSession ? readEstimatedContextTokensSafe(ctx, branchEntries) : undefined,
    invokedSkills: isUserReason
      ? extractInvokedSkillsFromBranch(branchEntries, extractLatestUserFallbackText(requestMessages))
      : undefined,
    branchState: hasRequestState
      ? request.state
      : readLatestRouteBranchState(branchEntries, providerName, virtualModelId),
  };
}

function maybeCreateClassifierCaller(params: {
  route: RouteDefinitionConfig;
  isUserReason: boolean;
  noEconomy: boolean;
  classifierModel: PhysicalModel | undefined;
  signal: AbortSignal | undefined;
  registry: ExtensionContext["modelRegistry"];
}) {
  const { route, isUserReason, noEconomy, classifierModel, signal, registry } = params;
  if (!isUserReason || noEconomy || !route.economy || !route.classifier || !classifierModel) return undefined;
  return createClassifierCaller(classifierModel, route.classifier.timeoutMs, signal, registry);
}

async function executeRouteRequest(
  route: RouteDefinitionConfig,
  request: ModelRouteRequest<TeaRouteBranchState>,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  options?: {
    readonly providerName?: string;
    readonly virtualModelId?: string;
    readonly noEconomy?: boolean;
    readonly childSession?: boolean;
    readonly healthTracker?: RouteModelHealthTracker;
  },
): Promise<ModelRoute<TeaRouteBranchState>> {
  throwIfRouteAborted(request.signal);
  const providerName = options?.providerName ?? VIRTUAL_ROUTE_PROVIDER;
  const virtualModelId = options?.virtualModelId ?? route.id;
  const noEconomy = Boolean(options?.noEconomy);
  const { canonicalRoute, classifierModel } = validateAllRouteTargets(route, ctx.modelRegistry);
  const inputs = collectRouteContextInputs(
    canonicalRoute,
    request,
    ctx,
    env,
    providerName,
    virtualModelId,
    Boolean(options?.childSession),
  );
  const { previous, failed } = extractRequestRefs(request);
  const callClassifier = maybeCreateClassifierCaller({
    route: canonicalRoute, isUserReason: inputs.isUserReason, noEconomy, classifierModel, signal: request.signal, registry: ctx.modelRegistry,
  });

  const decision = await evaluateRouteDecision({
    route: canonicalRoute, reason: request.reason, branchEntries: inputs.branchEntries, messages: inputs.requestMessages,
    ...(previous ? { previous } : {}), ...(failed ? { failed } : {}),
    ...(inputs.branchState ? { branchState: inputs.branchState } : {}),
    planPhase: inputs.planPhase, workflowActive: inputs.workflowActive,
    ...(inputs.estimatedContextTokens !== undefined ? { estimatedContextTokens: inputs.estimatedContextTokens } : {}),
    noEconomy, ...(inputs.invokedSkills ? { invokedSkills: inputs.invokedSkills } : {}),
    ...(options?.healthTracker ? { healthTracker: options.healthTracker } : {}),
    ...(callClassifier ? { callClassifier } : {}), ...(request.signal ? { signal: request.signal } : {}),
  });
  throwIfRouteAborted(request.signal);

  const resolvedTarget = resolvePhysicalRouteModel(decision.modelRef, ctx.modelRegistry, `Route "${route.id}" ${decision.tier}`);
  if (!resolvedTarget.ok) throw new Error(resolvedTarget.error);
  return {
    model: resolvedTarget.model as PhysicalModel,
    thinkingLevel: decision.thinkingLevel,
    ...(request.reason === "direct" ? {} : { state: decision.nextState }),
  };
}

const routerHealthByPi = new WeakMap<ExtensionAPI, RouteModelHealthTracker>();
const routerRetryConsumedByPi = new WeakMap<ExtensionAPI, () => void>();

export function getRouterHealthTracker(pi: ExtensionAPI | undefined): RouteModelHealthTracker | undefined {
  return pi ? routerHealthByPi.get(pi) : undefined;
}

function extractAssistantOutcome(event: unknown): {
  readonly kind: "success" | "error";
  readonly modelRef: string;
  readonly errorMessage?: string;
} | null {
  const msg = (event as {
    message?: { role?: unknown; stopReason?: unknown; provider?: unknown; model?: unknown; errorMessage?: unknown };
  } | undefined)?.message;
  if (msg?.role !== "assistant" || typeof msg.provider !== "string" || typeof msg.model !== "string" || !msg.provider || !msg.model) {
    return null;
  }
  const modelRef = `${msg.provider}/${msg.model}`;
  if (msg.stopReason === "error") {
    return {
      kind: "error",
      modelRef,
      ...(typeof msg.errorMessage === "string" && msg.errorMessage.trim() ? { errorMessage: msg.errorMessage } : {}),
    };
  }
  if (msg.stopReason !== "aborted") return { kind: "success", modelRef };
  return null;
}

function registerRouteVirtualModel(
  pi: ExtensionAPI,
  route: RouteDefinitionConfig,
  env: NodeJS.ProcessEnv,
  options?: {
    readonly providerName?: string;
    readonly virtualModelId?: string;
    readonly noEconomy?: boolean;
    readonly childSession?: boolean;
    readonly healthTracker?: RouteModelHealthTracker;
    readonly onRetryConsumed?: () => void;
  },
): void {
  if (typeof pi.registerVirtualModel !== "function") return;
  const provider = options?.providerName ?? VIRTUAL_ROUTE_PROVIDER;
  const id = options?.virtualModelId ?? route.id;
  pi.registerVirtualModel<TeaRouteBranchState>({
    provider,
    id,
    name: route.name,
    thinkingLevels: ["off"],
    route: (request, ctx) => {
      if (request.reason === "retry") options?.onRetryConsumed?.();
      return executeRouteRequest(route, request, ctx, env, options);
    },
  });
}

export function createChildVirtualRouteFactory(
  env: NodeJS.ProcessEnv = process.env,
  sharedHealthTracker?: RouteModelHealthTracker,
): ChildVirtualRouteFactory {
  return ({ route, noEconomy }) => {
    const providerName = noEconomy ? SUBAGENT_NO_ECONOMY_ROUTE_PROVIDER : SUBAGENT_VIRTUAL_ROUTE_PROVIDER;
    const virtualModelId = `${route.id}--${randomUUID().slice(0, 8)}`;
    const childHealth = sharedHealthTracker ?? new RouteModelHealthTracker();
    return {
      virtualModelTarget: {
        provider: providerName,
        id: virtualModelId,
        displayRef: `${VIRTUAL_ROUTE_PROVIDER}/${route.id}`,
      },
      extensionFactory: (childPi: ExtensionAPI) => {
        let lastUnretriedError: { modelRef: string; stopReason?: string; errorMessage?: string } | null = null;
        registerRouteVirtualModel(childPi, route, env, {
          providerName,
          virtualModelId,
          noEconomy,
          childSession: true,
          healthTracker: childHealth,
          onRetryConsumed: () => { lastUnretriedError = null; },
        });
        childPi.on("message_end", (event) => {
          const outcome = extractAssistantOutcome(event);
          if (!outcome) return;
          if (outcome.kind === "success") {
            lastUnretriedError = null;
            childHealth.recordSuccess(outcome.modelRef);
          } else {
            lastUnretriedError = { modelRef: outcome.modelRef, stopReason: "error", errorMessage: outcome.errorMessage };
          }
        });
        childPi.on("agent_settled", () => {
          if (!lastUnretriedError) return;
          const pending = lastUnretriedError;
          lastUnretriedError = null;
          childHealth.recordFailure(pending.modelRef, pending);
        });
        childPi.on("session_shutdown", () => {
          lastUnretriedError = null;
          if (!sharedHealthTracker) childHealth.clear();
        });
      },
    };
  };
}

export function reconcileRegisteredRoutes(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  healthTracker?: RouteModelHealthTracker,
): void {
  const effectiveTracker = healthTracker ?? routerHealthByPi.get(pi);
  const onRetryConsumed = routerRetryConsumedByPi.get(pi);
  const latest = resolveGlobalRoutingConfig(resolveTeaHome(env), env);
  const nextIds = new Set(latest.routing.routes.map((r) => r.id));
  const currentModels = typeof ctx.modelRegistry?.getAll === "function" ? ctx.modelRegistry.getAll() : [];
  for (const model of currentModels) {
    if (!isTeaVirtualRouteModel(model)) continue;
    if (!nextIds.has(model.id) && typeof pi.unregisterVirtualModel === "function") {
      pi.unregisterVirtualModel(VIRTUAL_ROUTE_PROVIDER, model.id);
    }
  }
  const routeOpts =
    effectiveTracker || onRetryConsumed
      ? { ...(effectiveTracker ? { healthTracker: effectiveTracker } : {}), ...(onRetryConsumed ? { onRetryConsumed } : {}) }
      : undefined;
  for (const route of latest.routing.routes) {
    registerRouteVirtualModel(pi, route, env, routeOpts);
  }
}

export function registerRouterExtension(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  const healthTracker = new RouteModelHealthTracker();
  let lastUnretriedError: { modelRef: string; stopReason?: string; errorMessage?: string } | null = null;
  const onRetryConsumed = () => { lastUnretriedError = null; };
  routerHealthByPi.set(pi, healthTracker);
  routerRetryConsumedByPi.set(pi, onRetryConsumed);

  const initial = resolveGlobalRoutingConfig(resolveTeaHome(env), env);
  for (const route of initial.routing.routes) {
    registerRouteVirtualModel(pi, route, env, { healthTracker, onRetryConsumed });
  }

  pi.on("session_start", (_event, ctx) => {
    lastUnretriedError = null;
    reconcileRegisteredRoutes(pi, ctx, env, healthTracker);
  });

  pi.on("session_tree", () => {
    lastUnretriedError = null;
  });

  pi.on("message_end", (event) => {
    const outcome = extractAssistantOutcome(event);
    if (!outcome) return;
    if (outcome.kind === "success") {
      lastUnretriedError = null;
      healthTracker.recordSuccess(outcome.modelRef);
    } else {
      lastUnretriedError = { modelRef: outcome.modelRef, stopReason: "error", errorMessage: outcome.errorMessage };
    }
  });

  pi.on("agent_settled", (_event, ctx) => {
    if (!lastUnretriedError) return;
    const pending = lastUnretriedError;
    lastUnretriedError = null;
    if (isTeaVirtualRouteModel(ctx.model)) {
      healthTracker.recordFailure(pending.modelRef, pending);
    }
  });

  pi.on("session_shutdown", () => {
    lastUnretriedError = null;
    healthTracker.clear();
  });

  pi.on("cache_warming_decision", (_event, ctx) => {
    if (isTeaVirtualRouteModel(ctx.model)) return { action: "stop" };
  });

  registerRouterCommands(pi, env, healthTracker);
}
