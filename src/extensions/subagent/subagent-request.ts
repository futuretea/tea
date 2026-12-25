import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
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
import { isVirtualModelLike } from "../../core/config/routing/config.js";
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
import { type ResolvedMounts } from "../../core/mounts.js";
import { type UnifiedSessionSkills, discoverUnifiedSessionSkills } from "../../core/native-skills.js";
import type { PlanModeGuardState } from "../../core/guard/plan-guard.js";
import { readSessionPlanState } from "../plan/plan-state.js";
import {
  type SubagentSessionOverrides,
  readSessionSubagentOverrides,
  resolveEffectiveSubagentEffort,
  resolveEffectiveSubagentModel,
} from "./subagent-overrides.js";
import { readSessionActiveWorkflowRunPaths } from "../workflow/active-run-state.js";
import { clampOptionalCeiling, normalizeTaskId } from "./subagent-ui.js";

const CommonTaskBudgetFields = {
  skills: Type.Optional(
    Type.Array(Type.String(), {
      description: "Optional skill names to grant on demand (respects skillTiers; disabled skills are rejected).",
    }),
  ),
  maxTurns: Type.Optional(
    Type.Number({
      minimum: 1,
      description: "Optional maximum turns (unlimited by default; positive integer caps turns for this run).",
    }),
  ),
  timeoutMs: Type.Optional(
    Type.Number({
      minimum: 50,
      description: `Hard timeout in milliseconds (default ${DEFAULT_SUBAGENT_TIMEOUT_MS} / 24h, hard cap ${HARD_MAX_SUBAGENT_TIMEOUT_MS}).`,
    }),
  ),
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
      description: "Optional prior subagent run ID from this session to continue its conversation with a fresh turn budget.",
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
  agent: Type.Optional(
    Type.String({
      description: "Optional mounted agent role name (readonly and readonly-shell are preserved; shell/write are capped at readonly-shell).",
    }),
  ),
  prompt: Type.String({ description: "Read-only research or review task prompt for this parallel worker." }),
  ...CommonTaskBudgetFields,
});

export const ParallelReadonlySubagentsParams = Type.Object({
  tasks: Type.Array(ParallelSubagentTaskItemParams, {
    minItems: 1,
    description: "Independent read-only subagent tasks to execute in parallel.",
  }),
  maxConcurrency: Type.Optional(
    Type.Number({
      minimum: 1,
      description: `Maximum concurrent workers (default ${DEFAULT_PARALLEL_SUBAGENT_CONCURRENCY}).`,
    }),
  ),
});

export type CapabilityClampMode = "configured" | "readonly-ceiling";

export interface SingleTaskInput {
  agent?: string;
  prompt: string;
  resume?: string;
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
}

export function precomputeSubagentContext(
  ctx: ExtensionContext,
  effective: TeaEffectiveConfig,
  teaHome: string,
  env: NodeJS.ProcessEnv = process.env,
): PrecomputedSubagentContext {
  const overrides = readSessionSubagentOverrides(ctx);
  const planPhase = effective.bundledExtensions.plan !== false ? readSessionPlanState(ctx).phase : "idle";
  const planMode =
    planPhase === "planning" || planPhase === "reviewing"
      ? { active: true, allowPlanFileWrite: false, teaHome }
      : undefined;
  const activeWorkflowRunPaths = readSessionActiveWorkflowRunPaths(ctx);
  let cachedUnified: UnifiedSessionSkills | undefined;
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
  teaHome: string;
  effective: TeaEffectiveConfig;
  configErrors?: readonly string[];
  mounted: ResolvedAgentCards;
  readonlyModeEnabled: boolean;
  signal?: AbortSignal;
  ctx: ExtensionContext;
  env?: NodeJS.ProcessEnv;
  precomputed?: PrecomputedSubagentContext;
}

export function prepareSubagentRequest(
  args: PrepareSubagentRequestArgs,
): { ok: true; request: SubagentRequest; skipped: Array<{ name: string; reason: string }> } | { ok: false; error: string } {
  if (!args.task.prompt || !args.task.prompt.trim()) {
    return { ok: false, error: "Subagent prompt must be a non-empty string." };
  }

  const requestedAgent = args.task.agent?.trim();
  const card = requestedAgent ? args.mounted.byName.get(requestedAgent) : undefined;
  if (requestedAgent && !card) {
    const available = args.mounted.agents.map((a) => `${a.name} [${formatAgentProfileBadge(a)}]`).join(", ") || "none";
    return { ok: false, error: `Unknown agent "${requestedAgent}". Mounted agents: ${available}.` };
  }

  const env = args.env ?? process.env;
  const pre = args.precomputed ?? precomputeSubagentContext(args.ctx, args.effective, args.teaHome, env);
  const capability = resolveEffectiveCapability(args.mode, card?.capability, args.effective.subagents.defaultCapability);
  const resolvedModel = resolveEffectiveSubagentModel({
    card,
    configDefaultModel: args.effective.subagents.defaultModel,
    overrides: pre.overrides,
    ctx: args.ctx,
    capability,
    routingRoutes: args.effective.routing?.routes,
  });
  if (!resolvedModel.ok) return { ok: false, error: resolvedModel.error };

  const preloadedMounts = pre.getExternalMounts();
  const { granted, skipped, catalogSkills } = resolveTaskSkillsForSubagent({
    cardDefaultSkills: card?.defaultSkills,
    taskSkills: args.task.skills,
    effective: args.effective,
    cwd: args.ctx.cwd,
    teaHome: args.teaHome,
    env,
    unifiedSkills: { ...pre.getUnifiedSkills(), mounts: preloadedMounts },
  });
  const parentThinkingLevel =
    resolvedModel.thinkingLevel ?? (isVirtualModelLike(args.ctx.model) ? undefined : args.ctx.thinkingLevel);
  const { thinkingLevel, effortPolicy } = resolveEffectiveSubagentEffort({
    card,
    configDefaultEffort: args.effective.subagents.defaultEffort,
    overrides: pre.overrides,
    parentThinkingLevel,
  });

  const extraReadonlyTools = createActiveWebToolsForChildSession({
    config: args.effective.web,
    configErrors: args.configErrors,
    registry: args.ctx.modelRegistry as WebModelRegistryLike | undefined,
    activeModel: args.ctx.model as WebModelLike | undefined,
    env,
  });

  return {
    ok: true,
    skipped,
    request: {
      prompt: args.task.prompt,
      cwd: args.ctx.cwd,
      agentDir: args.teaHome,
      capability,
      agentName: card?.name,
      rolePrompt: card?.body,
      grantedSkills: granted,
      ...(catalogSkills.length > 0 ? { catalogSkills } : {}),
      ...(extraReadonlyTools.length > 0 ? { extraReadonlyTools } : {}),
      guardrails: args.effective.guardrails,
      readonlyModeEnabled: args.mode === "readonly-ceiling" || args.readonlyModeEnabled,
      planMode: pre.planMode,
      activeWorkflowRunPaths: pre.activeWorkflowRunPaths,
      maxTurns: clampOptionalCeiling(args.task.maxTurns, card?.maxTurns),
      timeoutMs: clampOptionalCeiling(args.task.timeoutMs, card?.timeoutMs),
      signal: args.signal,
      model: resolvedModel.model,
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
): { ok: true; specs: ParallelSubagentTaskSpec[] } | { ok: false; errorText: string } {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    return { ok: false, errorText: "[parallel_readonly_subagents] At least 1 task is required." };
  }
  const { teaHome, effective, configErrors, mounted } = loadSubagentRuntimeContext(ctx.cwd, env);
  const precomputed = precomputeSubagentContext(ctx, effective, teaHome, env);
  const usedIds = new Set<string>();
  const specs: ParallelSubagentTaskSpec[] = [];
  for (let i = 0; i < tasks.length; i += 1) {
    const raw = tasks[i];
    if (!raw) continue;
    const id = normalizeTaskId(raw.id, raw.agent, i, usedIds);
    const prepared = prepareSubagentRequest({
      task: raw,
      mode: "readonly-ceiling",
      teaHome,
      effective,
      configErrors,
      mounted,
      readonlyModeEnabled: true,
      signal,
      ctx,
      env,
      precomputed,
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
  );
  return { teaHome, effective, configErrors: errors, mounted };
}
