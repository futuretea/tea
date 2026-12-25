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
import { sanitizeTerminalInlineText } from "../../core/guard/terminal-sanitize.js";
import { redactHighConfidenceSecrets } from "../../core/guard/secret-redact.js";
import { isPlanExtensionEnabled, readSessionPlanState } from "../plan/plan-state.js";
import { ROUTE_STATE_CHANGED_EVENT, registerRouterCommands } from "./commands.js";

export { ROUTE_STATE_CHANGED_EVENT };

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

function validateAllRouteTargets(
  route: RouteDefinitionConfig,
  registry: ExtensionContext["modelRegistry"],
): { classifierModel?: PhysicalModel } {
  const checks: Array<{ model: string; label: string }> = [
    { model: route.economy.model, label: `Route "${route.id}" economy` },
    { model: route.primary.model, label: `Route "${route.id}" primary` },
    ...route.fallback.map((model, i) => ({ model, label: `Route "${route.id}" fallback[${i}]` })),
  ];
  for (const check of checks) {
    const res = resolvePhysicalRouteModel(check.model, registry, check.label);
    if (!res.ok) throw new Error(res.error);
  }
  if (!route.classifier) return {};
  const clsRes = resolvePhysicalRouteModel(route.classifier.model, registry, `Route "${route.id}" classifier`);
  if (!clsRes.ok) throw new Error(clsRes.error);
  return { classifierModel: clsRes.model as PhysicalModel };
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

function collectRouteContextInputs(
  route: RouteDefinitionConfig,
  request: ModelRouteRequest<TeaRouteBranchState>,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
) {
  const isUserReason = request.reason === "user";
  const hasRequestState = isTeaRouteBranchState(request.state);
  const needsBranchEntries = isUserReason || (request.reason !== "direct" && !hasRequestState);
  const branchEntries = needsBranchEntries ? readBranchEntries(ctx) : [];
  const requestMessages = request.messages as unknown as readonly RouteMessageLike[];
  return {
    isUserReason,
    branchEntries,
    requestMessages,
    planPhase: isUserReason ? readPlanPhaseSafe(ctx, env) : "idle",
    invokedSkills: isUserReason
      ? extractInvokedSkillsFromBranch(branchEntries, extractLatestUserFallbackText(requestMessages))
      : undefined,
    branchState: hasRequestState
      ? request.state
      : readLatestRouteBranchState(branchEntries, VIRTUAL_ROUTE_PROVIDER, route.id),
  };
}

async function executeRouteRequest(
  route: RouteDefinitionConfig,
  request: ModelRouteRequest<TeaRouteBranchState>,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
): Promise<ModelRoute<TeaRouteBranchState>> {
  throwIfRouteAborted(request.signal);
  const { classifierModel } = validateAllRouteTargets(route, ctx.modelRegistry);
  const { isUserReason, branchEntries, requestMessages, planPhase, invokedSkills, branchState } =
    collectRouteContextInputs(route, request, ctx, env);
  const { previous, failed } = extractRequestRefs(request);
  const callClassifier =
    isUserReason && route.classifier && classifierModel
      ? createClassifierCaller(classifierModel, route.classifier.timeoutMs, request.signal, ctx.modelRegistry)
      : undefined;

  const decision = await evaluateRouteDecision({
    route,
    reason: request.reason,
    branchEntries,
    messages: requestMessages,
    ...(previous ? { previous } : {}),
    ...(failed ? { failed } : {}),
    ...(branchState ? { branchState } : {}),
    planPhase,
    ...(invokedSkills ? { invokedSkills } : {}),
    ...(callClassifier ? { callClassifier } : {}),
    ...(request.signal ? { signal: request.signal } : {}),
  });
  throwIfRouteAborted(request.signal);

  const resolvedTarget = resolvePhysicalRouteModel(
    decision.modelRef,
    ctx.modelRegistry,
    `Route "${route.id}" ${decision.tier}`,
  );
  if (!resolvedTarget.ok) throw new Error(resolvedTarget.error);

  return {
    model: resolvedTarget.model as PhysicalModel,
    thinkingLevel: decision.thinkingLevel,
    ...(request.reason === "direct" ? {} : { state: decision.nextState }),
  };
}

function registerRouteVirtualModel(pi: ExtensionAPI, route: RouteDefinitionConfig, env: NodeJS.ProcessEnv): void {
  if (typeof pi.registerVirtualModel !== "function") return;
  pi.registerVirtualModel<TeaRouteBranchState>({
    provider: VIRTUAL_ROUTE_PROVIDER,
    id: route.id,
    name: route.name,
    thinkingLevels: ["off"],
    route: (request, ctx) => executeRouteRequest(route, request, ctx, env),
  });
}

function reconcileRegisteredRoutes(pi: ExtensionAPI, ctx: ExtensionContext, env: NodeJS.ProcessEnv): void {
  const latest = resolveGlobalRoutingConfig(resolveTeaHome(env), env);
  const nextIds = new Set(latest.routing.routes.map((r) => r.id));
  const currentModels = typeof ctx.modelRegistry?.getAll === "function" ? ctx.modelRegistry.getAll() : [];
  for (const model of currentModels) {
    if (!isTeaVirtualRouteModel(model)) continue;
    if (!nextIds.has(model.id) && typeof pi.unregisterVirtualModel === "function") {
      pi.unregisterVirtualModel(VIRTUAL_ROUTE_PROVIDER, model.id);
    }
  }
  for (const route of latest.routing.routes) {
    registerRouteVirtualModel(pi, route, env);
  }
}

export function registerRouterExtension(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  const initial = resolveGlobalRoutingConfig(resolveTeaHome(env), env);
  for (const route of initial.routing.routes) {
    registerRouteVirtualModel(pi, route, env);
  }

  pi.on("session_start", (_event, ctx) => {
    reconcileRegisteredRoutes(pi, ctx, env);
  });

  pi.on("cache_warming_decision", (_event, ctx) => {
    if (isTeaVirtualRouteModel(ctx.model)) return { action: "stop" };
  });

  registerRouterCommands(pi, env);
}
