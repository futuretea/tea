import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  type ResolvedAgentCards,
  formatAgentProfileBadge,
  resolveGrantedSkills,
  resolveMountedAgents,
  resolveSubagentCatalogSkills,
} from "../../core/agent-cards.js";
import { resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import type { SubagentCapability, TeaEffectiveConfig } from "../../core/config-schema.js";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import { TeaLensClient } from "../../core/config/lens/client.js";
import { isVirtualModelLike } from "../../core/config/routing/config.js";
import type { RouteModelHealthTracker } from "../../core/config/routing/health.js";
import type { WebModelLike, WebModelRegistryLike } from "../../core/config/web/auth.js";
import { createActiveWebToolsForChildSession } from "../../core/config/web/tools.js";
import {
  DEFAULT_PARALLEL_SUBAGENT_CONCURRENCY,
  type ParallelSubagentTaskSpec,
  clampParallelReadonlyCapability,
} from "../../core/subagent-parallel.js";
import {
  DEFAULT_SUBAGENT_TIMEOUT_MS,
  HARD_MAX_SUBAGENT_TIMEOUT_MS,
  type SubagentRequest,
} from "../../core/subagent-policy.js";
import type { SubagentRunHistoryStore } from "../../core/subagent/run-history.js";
import { type SubagentGlobalRule, resolveSubagentGlobalRules } from "../../core/subagent/subagent-context.js";
import { type ResolvedMounts } from "../../core/mounts.js";
import { type UnifiedSessionSkills, discoverUnifiedSessionSkills } from "../../core/native-skills.js";
import type { PlanModeGuardState } from "../../core/guard/plan-guard.js";
import { readSessionPlanState } from "../plan/plan-state.js";
import { createChildVirtualRouteFactory, getRouterHealthTracker } from "../router/index.js";
import { resolveSessionTeam } from "../router/team/session-state.js";
import type { TeaLensRuntimeHandle } from "../session/lens/index.js";
import { buildSubagentLensAttachment } from "../session/lens/tool.js";
import {
  type SubagentSessionOverrides,
  readSessionSubagentOverrides,
  resolveEffectiveSubagentEffort,
  resolveEffectiveSubagentModel,
} from "./subagent-overrides.js";
import { readSessionActiveWorkflowRunPaths } from "../workflow/active-run-state.js";
import { clampCapabilityCeiling, clampOptionalCeiling, normalizeTaskId, resolveResumeTarget } from "./subagent-ui.js";

const CommonTaskBudgetFields = {
  skills: Type.Optional(Type.Array(Type.String(), { description: "Optional skill names to grant on demand (respects skillTiers; disabled skills are rejected)." })),
  maxTurns: Type.Optional(Type.Number({ minimum: 1, description: "Optional maximum turns (unlimited by default; positive integer caps turns for this run)." })),
  timeoutMs: Type.Optional(Type.Number({ minimum: 50, description: `Hard timeout in milliseconds (default ${DEFAULT_SUBAGENT_TIMEOUT_MS} / 24h, hard cap ${HARD_MAX_SUBAGENT_TIMEOUT_MS}).` })),
};

export const SubagentParams = Type.Object({
  agent: Type.Optional(
    Type.String({
      description: "Optional mounted agent role name (from mounts.agents or mounts.packs). Defaults to an isolated read-only subagent.",
    }),
  ),
  prompt: Type.String({ description: "Scoped task prompt for the isolated subagent." }),
  resume: Type.Optional(
    Type.String({
      description: "Optional prior subagent run ID (from this session or persisted cross-process checkpoint) to continue its conversation with a fresh turn budget.",
    }),
  ),
  allowWriteRecovery: Type.Optional(
    Type.Boolean({
      description: "Explicit opt-in required to recover a persisted mutating (shell/write) subagent run across process restarts after inspecting workspace state.",
    }),
  ),
  background: Type.Optional(
    Type.Boolean({
      description:
        "Run asynchronously in the background without blocking the main turn (readonly / readonly-shell only; results arrive automatically via follow-up message).",
    }),
  ),
  ...CommonTaskBudgetFields,
});

export const ParallelSubagentTaskItemParams = Type.Object({
  id: Type.Optional(Type.String({ description: "Optional short label for this task in progress and summary output." })),
  agent: Type.Optional(Type.String({ description: "Optional mounted agent role name (readonly and readonly-shell are preserved; shell/write are capped at readonly-shell)." })),
  prompt: Type.String({ description: "Read-only research or review task prompt for this parallel worker." }),
  ...CommonTaskBudgetFields,
});

export const ParallelReadonlySubagentsParams = Type.Object({
  tasks: Type.Array(ParallelSubagentTaskItemParams, { minItems: 1, description: "Independent read-only subagent tasks to execute in parallel." }),
  maxConcurrency: Type.Optional(Type.Number({ minimum: 1, description: `Maximum concurrent workers (default ${DEFAULT_PARALLEL_SUBAGENT_CONCURRENCY}).` })),
});

export type CapabilityClampMode = "configured" | "readonly-ceiling";

export interface SingleTaskInput {
  agent?: string;
  prompt: string;
  resume?: string;
  allowWriteRecovery?: boolean;
  background?: boolean;
  skills?: string[];
  maxTurns?: number;
  timeoutMs?: number;
}

function resolveEffectiveCapability(
  mode: CapabilityClampMode,
  cardCapability: SubagentCapability | undefined,
  defaultCapability: SubagentCapability,
): SubagentCapability {
  const base = cardCapability ?? defaultCapability;
  if (mode === "readonly-ceiling") return clampParallelReadonlyCapability(base);
  return base;
}

export interface PrecomputedSubagentContext {
  overrides: SubagentSessionOverrides;
  planMode: PlanModeGuardState | undefined;
  activeWorkflowRunPaths: readonly string[];
  getExternalMounts: () => ResolvedMounts;
  getUnifiedSkills: () => UnifiedSessionSkills;
  getGlobalRules?: (externalMounts?: ResolvedMounts) => ReadonlyArray<SubagentGlobalRule>;
  getLensClient: () => TeaLensClient;
  isLensPaused: () => boolean;
}

export function precomputeSubagentContext(
  ctx: ExtensionContext,
  effective: TeaEffectiveConfig,
  teaHome: string,
  env: NodeJS.ProcessEnv = process.env,
  lensHandle?: TeaLensRuntimeHandle,
): PrecomputedSubagentContext {
  const overrides = readSessionSubagentOverrides(ctx);
  const planPhase = effective.bundledExtensions.plan !== false ? readSessionPlanState(ctx).phase : "idle";
  const planMode =
    planPhase === "planning" || planPhase === "reviewing"
      ? { active: true, allowPlanFileWrite: false, teaHome }
      : undefined;
  const activeWorkflowRunPaths = readSessionActiveWorkflowRunPaths(ctx);
  let cachedUnified: UnifiedSessionSkills | undefined;
  let cachedGlobalRules: ReadonlyArray<SubagentGlobalRule> | undefined;
  let cachedLensClient: TeaLensClient | undefined;
  const getUnifiedSkills = (): UnifiedSessionSkills => {
    if (!cachedUnified) {
      cachedUnified = discoverUnifiedSessionSkills({
        mountsConfig: effective.mounts,
        cwd: ctx.cwd,
        teaHome,
        env,
      });
    }
    return cachedUnified;
  };
  return {
    overrides,
    planMode,
    activeWorkflowRunPaths,
    getExternalMounts: () => getUnifiedSkills().mounts,
    getUnifiedSkills,
    getGlobalRules: (mounts) =>
      (cachedGlobalRules ??= resolveSubagentGlobalRules((mounts ?? getUnifiedSkills().mounts).rules, teaHome, ctx.cwd)),
    getLensClient: () => lensHandle?.getClient() ?? (cachedLensClient ??= new TeaLensClient(teaHome, env)),
    isLensPaused: () => lensHandle?.isPaused() ?? false,
  };
}

function resolveTaskSkillsForSubagent(args: {
  cardDefaultSkills?: readonly string[];
  taskSkills?: readonly string[];
  effective: TeaEffectiveConfig;
  cwd: string;
  teaHome: string;
  env: NodeJS.ProcessEnv;
  unifiedSkills: UnifiedSessionSkills;
}) {
  const requestedSkills = [...(args.cardDefaultSkills ?? []), ...(args.taskSkills ?? [])];
  const { granted, skipped } = resolveGrantedSkills(
    requestedSkills,
    args.effective.mounts,
    args.cwd,
    args.teaHome,
    undefined,
    args.unifiedSkills.mounts,
    args.env,
    args.unifiedSkills,
  );
  const grantedNames = new Set(granted.map((g) => g.name));
  const catalogSkills = resolveSubagentCatalogSkills(args.effective.mounts, args.cwd, args.teaHome, {
    env: args.env,
    preloadedMounts: args.unifiedSkills.mounts,
    preloadedUnified: args.unifiedSkills,
    excludeNames: grantedNames.size > 0 ? grantedNames : undefined,
  });
  return { granted, skipped, catalogSkills };
}

export interface PrepareSubagentRequestArgs {
  task: SingleTaskInput;
  mode: CapabilityClampMode;
  capabilityCeiling?: SubagentCapability;
  workflowReadonly?: boolean;
  teaHome: string;
  effective: TeaEffectiveConfig;
  configErrors?: readonly string[];
  mounted: ResolvedAgentCards;
  readonlyModeEnabled: boolean; signal?: AbortSignal; ctx: ExtensionContext; pi?: ExtensionAPI;
  env?: NodeJS.ProcessEnv; precomputed?: PrecomputedSubagentContext; lensHandle?: TeaLensRuntimeHandle;
  healthTracker?: RouteModelHealthTracker; overrideGlobalRules?: ReadonlyArray<SubagentGlobalRule>;
  initialDisclosedContextPaths?: readonly string[];
}

function resolveSubagentCustomTools(
  args: PrepareSubagentRequestArgs,
  capability: SubagentCapability,
  env: NodeJS.ProcessEnv,
  pre: PrecomputedSubagentContext,
): Pick<SubagentRequest, "extraReadonlyTools" | "extraTools" | "onPostEditToolResult"> {
  const webTools = createActiveWebToolsForChildSession({
    config: args.effective.web,
    configErrors: args.configErrors,
    registry: args.ctx.modelRegistry as WebModelRegistryLike | undefined,
    activeModel: args.ctx.model as WebModelLike | undefined,
    env,
  });
  const lens = buildSubagentLensAttachment({
    teaHome: args.teaHome,
    cwd: args.ctx.cwd,
    capability,
    effective: args.effective,
    readonlyModeEnabled: args.mode === "readonly-ceiling" || args.readonlyModeEnabled,
    planMode: pre.planMode,
    parentCtx: args.ctx,
    env,
    getClient: pre.getLensClient,
    isPaused: pre.isLensPaused,
  });
  const extraReadonlyTools = lens.readonlyLensTool ? [...webTools, lens.readonlyLensTool] : webTools;
  return {
    ...(extraReadonlyTools.length > 0 ? { extraReadonlyTools } : {}),
    ...(lens.extraTools?.length ? { extraTools: lens.extraTools } : {}),
    ...(lens.onPostEditToolResult ? { onPostEditToolResult: lens.onPostEditToolResult } : {}),
  };
}

function resolveGlobalAndDisclosedFields(
  args: PrepareSubagentRequestArgs,
  pre: PrecomputedSubagentContext,
  externalMounts: ResolvedMounts | undefined,
): Pick<SubagentRequest, "globalRules" | "initialDisclosedContextPaths"> {
  const globalRules =
    args.overrideGlobalRules ??
    (pre.getGlobalRules
      ? pre.getGlobalRules(externalMounts)
      : resolveSubagentGlobalRules(externalMounts?.rules ?? [], args.teaHome, args.ctx.cwd));
  return {
    ...(globalRules.length > 0 ? { globalRules } : {}),
    ...(args.initialDisclosedContextPaths?.length ? { initialDisclosedContextPaths: args.initialDisclosedContextPaths } : {}),
  };
}

function resolveSubagentCardForRequest(
  args: PrepareSubagentRequestArgs,
): { ok: true; card: PrepareSubagentRequestArgs["mounted"]["agents"][number] | undefined } | { ok: false; error: string } {
  const requestedAgent = args.task.agent?.trim();
  const card = requestedAgent ? args.mounted.byName.get(requestedAgent) : undefined;
  if (requestedAgent && !card) {
    const available = args.mounted.agents.map((a) => `${a.name} [${formatAgentProfileBadge(a)}]`).join(", ") || "none";
    return { ok: false, error: `Unknown agent "${requestedAgent}". Mounted agents: ${available}.` };
  }
  return { ok: true, card };
}

export function prepareSubagentRequest(
  args: PrepareSubagentRequestArgs,
): { ok: true; request: SubagentRequest; skipped: Array<{ name: string; reason: string }> } | { ok: false; error: string } {
  if (!args.task.prompt?.trim()) return { ok: false, error: "Subagent prompt must be a non-empty string." };
  const cardRes = resolveSubagentCardForRequest(args);
  if (!cardRes.ok) return cardRes;
  const card = cardRes.card;

  const env = args.env ?? process.env;
  const pre = args.precomputed ?? precomputeSubagentContext(args.ctx, args.effective, args.teaHome, env, args.lensHandle);
  const capability = clampCapabilityCeiling(
    resolveEffectiveCapability(args.mode, card?.capability, args.effective.subagents.defaultCapability),
    args.capabilityCeiling,
  );
  const externalMounts = pre.getExternalMounts();
  const { granted, skipped, catalogSkills } = resolveTaskSkillsForSubagent({
    cardDefaultSkills: card?.defaultSkills, taskSkills: args.task.skills, effective: args.effective,
    cwd: args.ctx.cwd, teaHome: args.teaHome, env, unifiedSkills: { ...pre.getUnifiedSkills(), mounts: externalMounts },
  });
  const skillRoles = granted
    .map((g) => g.teamRole)
    .filter((role): role is NonNullable<typeof role> => role !== undefined);
  const sharedHealth = args.healthTracker ?? getRouterHealthTracker(args.pi);
  const activeTeamSlots = resolveSessionTeam(args.ctx, args.effective.team, env).slots;
  const resolvedModel = resolveEffectiveSubagentModel({
    card, team: activeTeamSlots, skillRoles, workflowReadonly: args.workflowReadonly, overrides: pre.overrides,
    ctx: args.ctx, capability, routingRoutes: args.effective.routing?.routes, healthTracker: sharedHealth,
  });
  if (!resolvedModel.ok) return { ok: false, error: resolvedModel.error };

  const routeAttachment = resolvedModel.routeBinding
    ? createChildVirtualRouteFactory(env, sharedHealth)(resolvedModel.routeBinding)
    : undefined;
  const parentThinkingLevel = resolvedModel.thinkingLevel ?? (isVirtualModelLike(args.ctx.model) ? undefined : args.ctx.thinkingLevel);
  const { thinkingLevel, effortPolicy } = resolveEffectiveSubagentEffort({
    card, team: activeTeamSlots, inferredTeamRole: resolvedModel.inferredTeamRole, overrides: pre.overrides, parentThinkingLevel,
  });
  const customToolFields = resolveSubagentCustomTools(args, capability, env, pre);
  const routeFields = routeAttachment
    ? { virtualModelTarget: routeAttachment.virtualModelTarget, extraExtensionFactories: [routeAttachment.extensionFactory] }
    : {};

  return {
    ok: true,
    skipped,
    request: {
      prompt: args.task.prompt, cwd: args.ctx.cwd, agentDir: args.teaHome, capability,
      agentName: card?.name, rolePrompt: card?.body,
      ...resolveGlobalAndDisclosedFields(args, pre, externalMounts),
      grantedSkills: granted,
      ...(catalogSkills.length > 0 ? { catalogSkills } : {}),
      ...customToolFields,
      guardrails: args.effective.guardrails,
      readonlyModeEnabled: args.mode === "readonly-ceiling" || args.readonlyModeEnabled,
      planMode: pre.planMode,
      activeWorkflowRunPaths: pre.activeWorkflowRunPaths,
      maxTurns: clampOptionalCeiling(args.task.maxTurns, card?.maxTurns),
      timeoutMs: clampOptionalCeiling(args.task.timeoutMs, card?.timeoutMs),
      signal: args.signal,
      model: resolvedModel.model,
      ...routeFields,
      thinkingLevel,
      effortPolicy,
    },
  };
}

export function buildParallelTaskSpecs(
  tasks: ReadonlyArray<SingleTaskInput & { id?: string }>,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  lensHandle?: TeaLensRuntimeHandle,
  pi?: ExtensionAPI,
): { ok: true; specs: ParallelSubagentTaskSpec[] } | { ok: false; errorText: string } {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    return { ok: false, errorText: "[parallel_readonly_subagents] At least 1 task is required." };
  }
  const { teaHome, effective, configErrors, mounted } = loadSubagentRuntimeContext(ctx.cwd, env);
  const precomputed = precomputeSubagentContext(ctx, effective, teaHome, env, lensHandle);
  const usedIds = new Set<string>();
  const specs: ParallelSubagentTaskSpec[] = [];
  for (let i = 0; i < tasks.length; i += 1) {
    const raw = tasks[i];
    if (!raw) continue;
    const id = normalizeTaskId(raw.id, raw.agent, i, usedIds);
    const prepared = prepareSubagentRequest({
      task: raw, mode: "readonly-ceiling", teaHome, effective, configErrors, mounted,
      readonlyModeEnabled: true, signal, ctx, pi, env, precomputed,
    });
    if (!prepared.ok) {
      return { ok: false, errorText: `[parallel_readonly_subagents] Task "${id}" preflight failed: ${prepared.error}` };
    }
    specs.push({ id, request: prepared.request, skippedSkills: prepared.skipped });
  }
  return { ok: true, specs };
}

export function loadSubagentRuntimeContext(cwd: string, env: NodeJS.ProcessEnv): {
  teaHome: string;
  effective: TeaEffectiveConfig;
  configErrors: string[];
  mounted: ResolvedAgentCards;
} {
  const teaHome = resolveTeaHome(env);
  const { effective, errors } = resolveEffectiveConfigCached(teaHome, cwd, env);
  const mounted = resolveMountedAgents(
    effective.mounts.agents,
    effective.subagents,
    cwd,
    undefined,
    effective.mounts.packs,
    { includeBuiltinTeamRoles: true },
  );
  return { teaHome, effective, configErrors: errors, mounted };
}

export interface QueuedAssistantToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments?: Record<string, unknown>;
}

const PURE_READONLY_INTERVENING_TOOLS = new Set([
  "read",
  "grep",
  "find",
  "ls",
  "web_search",
  "web_fetch",
  "read_referenced_session",
]);

export function isReadonlySubagentCapability(
  capability: SubagentCapability | undefined,
): capability is "readonly" | "readonly-shell" {
  return capability === "readonly" || capability === "readonly-shell";
}

function normalizeResumeId(raw: unknown): string {
  return typeof raw === "string" ? raw.trim().replace(/^#/, "").toLowerCase() : "";
}

function readOptionalStringArg(record: Record<string, unknown> | undefined, key: string): string | null {
  const raw = record?.[key];
  if (raw === undefined) return "";
  return typeof raw === "string" ? raw.trim() : null;
}

const NON_EXECUTABLE_STOP_REASONS = new Set<unknown>(["error", "aborted", "length"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseQueuedToolCall(block: unknown): QueuedAssistantToolCall | null {
  if (!isPlainRecord(block) || block.type !== "toolCall") return null;
  if (typeof block.id !== "string" || typeof block.name !== "string") return null;
  const args = isPlainRecord(block.arguments) ? block.arguments : undefined;
  return { id: block.id, name: block.name, ...(args ? { arguments: args } : {}) };
}

export function extractAssistantToolCalls(message: unknown): QueuedAssistantToolCall[] {
  if (!isPlainRecord(message) || message.role !== "assistant" || !Array.isArray(message.content)) return [];
  if (NON_EXECUTABLE_STOP_REASONS.has(message.stopReason)) return [];

  const calls: QueuedAssistantToolCall[] = [];
  for (const block of message.content) {
    const parsed = parseQueuedToolCall(block);
    if (parsed) calls.push(parsed);
  }
  return calls.length >= 2 ? calls : [];
}

export function registerQueuedTurnBatchTracker(pi: ExtensionAPI): {
  clear: () => void;
  getToolCalls: () => readonly QueuedAssistantToolCall[];
} {
  let queuedToolCalls: QueuedAssistantToolCall[] = [];
  const clear = (): void => { queuedToolCalls = []; };
  pi.on("turn_start", clear);
  pi.on("message_end", (event) => {
    const msg = (event as { message?: { role?: unknown } } | undefined)?.message;
    if (msg?.role === "assistant") queuedToolCalls = extractAssistantToolCalls(msg);
  });
  pi.on("turn_end", clear);
  pi.on("agent_end", clear);
  return { clear, getToolCalls: () => queuedToolCalls };
}

function resolveQueuedSubagentCapability(args: {
  callArgs: Record<string, unknown> | undefined;
  currentResumeId: string;
  cwd: string;
  historyStore: SubagentRunHistoryStore;
  runtime: ReturnType<typeof loadSubagentRuntimeContext>;
}): SubagentCapability | undefined {
  const prompt = typeof args.callArgs?.prompt === "string" ? args.callArgs.prompt.trim() : "";
  if (!prompt) return undefined;

  const requestedAgent = readOptionalStringArg(args.callArgs, "agent");
  const rawResume = readOptionalStringArg(args.callArgs, "resume");
  if (requestedAgent === null || rawResume === null) return undefined;
  let effectiveAgent = requestedAgent || undefined;
  let resumeCeiling: SubagentCapability | undefined;

  if (rawResume) {
    const normalizedNextResume = normalizeResumeId(rawResume);
    if (args.currentResumeId && normalizedNextResume === args.currentResumeId) return undefined;
    const resolved = resolveResumeTarget(rawResume, effectiveAgent, args.cwd, args.historyStore);
    if (!resolved.ok) return undefined;
    effectiveAgent = effectiveAgent || resolved.entry.agent;
    resumeCeiling = resolved.entry.capability;
  }

  const card = effectiveAgent ? args.runtime.mounted.byName.get(effectiveAgent) : undefined;
  if (effectiveAgent && !card) return undefined;
  const base = resolveEffectiveCapability("configured", card?.capability, args.runtime.effective.subagents.defaultCapability);
  return clampCapabilityCeiling(base, resumeCeiling);
}

export function hasQueuedReadonlySubagentAfter(args: {
  toolCallId: string;
  currentResume?: string;
  queuedToolCalls: readonly QueuedAssistantToolCall[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  historyStore: SubagentRunHistoryStore;
  loadRuntime?: (cwd: string) => ReturnType<typeof loadSubagentRuntimeContext>;
}): boolean {
  const idx = args.queuedToolCalls.findIndex((tc) => tc.id === args.toolCallId);
  if (idx < 0 || idx >= args.queuedToolCalls.length - 1) return false;

  const currentResumeId = normalizeResumeId(args.currentResume);
  let runtime: ReturnType<typeof loadSubagentRuntimeContext> | undefined;
  const getRuntime = () => (runtime ??= (args.loadRuntime ?? ((cwd) => loadSubagentRuntimeContext(cwd, args.env)))(args.cwd));

  let foundReadonlySubagent = false;
  for (let i = idx + 1; i < args.queuedToolCalls.length; i += 1) {
    const next = args.queuedToolCalls[i];
    if (!next) continue;
    if (next.name === "parallel_readonly_subagents") {
      if (Array.isArray(next.arguments?.tasks) && next.arguments.tasks.length > 0) {
        foundReadonlySubagent = true;
        continue;
      }
      return false;
    }
    if (next.name === "subagent") {
      const cap = resolveQueuedSubagentCapability({
        callArgs: next.arguments,
        currentResumeId,
        cwd: args.cwd,
        historyStore: args.historyStore,
        runtime: getRuntime(),
      });
      if (isReadonlySubagentCapability(cap)) {
        foundReadonlySubagent = true;
        continue;
      }
      return false;
    }
    if (PURE_READONLY_INTERVENING_TOOLS.has(next.name)) continue;
    return false;
  }
  return foundReadonlySubagent;
}
