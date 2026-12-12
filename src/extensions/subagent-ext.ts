import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  type ResolvedAgentCards,
  formatAgentCatalogSection,
  formatAgentProfileBadge,
  formatModelRef,
  resolveGrantedSkills,
  resolveMountedAgents,
  resolveSubagentModel,
} from "../core/agent-cards.js";
import {
  type TeaEffectiveConfig,
  resolveEffectiveConfig,
  resolveTeaHome,
  type SubagentCapability,
  type SubagentEffort,
  VALID_SUBAGENT_EFFORTS,
} from "../core/config-layers.js";
import {
  DEFAULT_PARALLEL_SUBAGENT_CONCURRENCY,
  HARD_MAX_PARALLEL_SUBAGENT_CONCURRENCY,
  HARD_MAX_PARALLEL_SUBAGENT_TASKS,
  type ParallelReadonlySubagentsResult,
  type ParallelSubagentTaskSpec,
  clampParallelReadonlyCapability,
  formatParallelSubagentOutput,
  formatParallelSubagentProgress,
  runParallelReadonlySubagents,
} from "../core/subagent-parallel.js";
import {
  DEFAULT_SUBAGENT_MAX_TURNS,
  DEFAULT_SUBAGENT_TIMEOUT_MS,
  HARD_MAX_SUBAGENT_TIMEOUT_MS,
  HARD_MAX_SUBAGENT_TURNS,
  type SubagentEffortPolicy,
  type SubagentRequest,
  type SubagentResult,
  runSubagent,
} from "../core/subagent-policy.js";
import type { ActiveSubagentWidgetEntry } from "../core/subagent-render.js";
import {
  createInitialSubagentProgress,
  createSingleActivityUpdater,
  renderParallelCallComponent,
  renderParallelResultComponent,
  renderSubagentCallComponent,
  renderSubagentResultComponent,
  syncActiveSubagentsWidget,
} from "./subagent-ui.js";

const READONLY_MODE_ENTRY_TYPE = "tea-readonly-mode";
const LEGACY_PLAN_MODE_ENTRY_TYPE = "tea-plan-mode";
const VALID_EFFORT_SET = new Set<string>(VALID_SUBAGENT_EFFORTS);

const SubagentParams = Type.Object({
  agent: Type.Optional(
    Type.String({
      description: "Optional mounted agent role name (from mounts.agents or mounts.packs). Defaults to an isolated read-only subagent.",
    }),
  ),
  prompt: Type.String({ description: "Scoped task prompt for the isolated subagent." }),
  skills: Type.Optional(
    Type.Array(Type.String(), {
      description: "Optional skill names to grant on demand to this subagent (respects skillTiers; disabled skills are rejected).",
    }),
  ),
  maxTurns: Type.Optional(
    Type.Number({
      description: `Maximum agent turns (default ${DEFAULT_SUBAGENT_MAX_TURNS}, hard cap ${HARD_MAX_SUBAGENT_TURNS}).`,
    }),
  ),
  timeoutMs: Type.Optional(
    Type.Number({
      description: `Hard timeout in milliseconds (default ${DEFAULT_SUBAGENT_TIMEOUT_MS}, hard cap ${HARD_MAX_SUBAGENT_TIMEOUT_MS}).`,
    }),
  ),
});

const ParallelSubagentTaskItemParams = Type.Object({
  id: Type.Optional(Type.String({ description: "Optional short label for this task in progress and summary output." })),
  agent: Type.Optional(
    Type.String({
      description: "Optional mounted agent role name (allows readonly and readonly-shell; shell/write cards are clamped to readonly).",
    }),
  ),
  prompt: Type.String({ description: "Read-only research or review task prompt for this parallel worker." }),
  skills: Type.Optional(
    Type.Array(Type.String(), {
      description: "Optional skill names to grant on demand (disabled skills are rejected).",
    }),
  ),
  maxTurns: Type.Optional(
    Type.Number({
      description: `Maximum turns for this task (default ${DEFAULT_SUBAGENT_MAX_TURNS}, hard cap ${HARD_MAX_SUBAGENT_TURNS}).`,
    }),
  ),
  timeoutMs: Type.Optional(
    Type.Number({
      description: `Hard timeout in milliseconds for this task (default ${DEFAULT_SUBAGENT_TIMEOUT_MS}, hard cap ${HARD_MAX_SUBAGENT_TIMEOUT_MS}).`,
    }),
  ),
});

const ParallelReadonlySubagentsParams = Type.Object({
  tasks: Type.Array(ParallelSubagentTaskItemParams, {
    minItems: 1,
    maxItems: HARD_MAX_PARALLEL_SUBAGENT_TASKS,
    description: `1 to ${HARD_MAX_PARALLEL_SUBAGENT_TASKS} independent read-only subagent tasks to execute in parallel.`,
  }),
  maxConcurrency: Type.Optional(
    Type.Number({
      description: `Maximum concurrent workers (default ${DEFAULT_PARALLEL_SUBAGENT_CONCURRENCY}, hard cap ${HARD_MAX_PARALLEL_SUBAGENT_CONCURRENCY}).`,
    }),
  ),
});

type CapabilityClampMode = "configured" | "parallel-readonly";

interface SingleTaskInput {
  agent?: string;
  prompt: string;
  skills?: string[];
  maxTurns?: number;
  timeoutMs?: number;
}

export function readSessionReadonlyMode(ctx: ExtensionContext): boolean {
  let enabled = false;
  try {
    for (const entry of ctx.sessionManager.getEntries()) {
      if (
        entry.type === "custom" &&
        (entry.customType === READONLY_MODE_ENTRY_TYPE || entry.customType === LEGACY_PLAN_MODE_ENTRY_TYPE)
      ) {
        const data = entry.data as { enabled?: unknown } | undefined;
        if (typeof data?.enabled === "boolean") enabled = data.enabled;
      }
    }
  } catch {
    return enabled;
  }
  return enabled;
}

function formatSubagentOutput(
  toolLabel: string,
  res: SubagentResult,
  skippedSkills: ReadonlyArray<{ name: string; reason: string }> = [],
): string {
  const parts = [
    `[${toolLabel}]`,
    res.agent ? `agent=${res.agent}` : undefined,
    `capability=${res.capability}`,
    res.model ? `model=${res.model}` : undefined,
    res.effort ? `effort=${res.effort}` : undefined,
    `status=${res.status}`,
    `turns=${res.turnsUsed}`,
    `durationMs=${res.durationMs}`,
    res.loadedSkills.length > 0 ? `skills=${res.loadedSkills.map((s) => s.name).join(",")}` : undefined,
  ].filter(Boolean);
  const warnings =
    skippedSkills.length > 0
      ? `\nSkipped skills: ${skippedSkills.map((s) => `${s.name} (${s.reason})`).join(", ")}`
      : "";
  const body = res.summary || res.error || "(no summary returned)";
  return `${parts.join(" ")}${warnings}\n\n${body}`;
}

function clampOptionalCeiling(requested: number | undefined, ceiling: number | undefined): number | undefined {
  if (requested !== undefined && ceiling !== undefined) return Math.min(requested, ceiling);
  return requested ?? ceiling;
}

function resolveRequestedEffort(
  profileEffort: SubagentEffort | undefined,
  parentThinkingLevel: unknown,
): { thinkingLevel?: SubagentEffort; effortPolicy: SubagentEffortPolicy } {
  if (profileEffort) {
    return { thinkingLevel: profileEffort, effortPolicy: "profile_override" };
  }
  if (typeof parentThinkingLevel === "string" && VALID_EFFORT_SET.has(parentThinkingLevel)) {
    return { thinkingLevel: parentThinkingLevel as SubagentEffort, effortPolicy: "inherit_parent" };
  }
  return { thinkingLevel: undefined, effortPolicy: "default" };
}

function resolveEffectiveCapability(
  mode: CapabilityClampMode,
  cardCapability: SubagentCapability | undefined,
  defaultCapability: SubagentCapability,
): SubagentCapability {
  const base = cardCapability ?? defaultCapability;
  if (mode === "parallel-readonly") return clampParallelReadonlyCapability(base);
  return base;
}

function prepareSubagentRequest(args: {
  task: SingleTaskInput;
  mode: CapabilityClampMode;
  teaHome: string;
  effective: TeaEffectiveConfig;
  mounted: ResolvedAgentCards;
  readonlyModeEnabled: boolean;
  signal?: AbortSignal;
  ctx: ExtensionContext;
}):
  | { ok: true; request: SubagentRequest; skipped: Array<{ name: string; reason: string }> }
  | { ok: false; error: string } {
  if (!args.task.prompt || !args.task.prompt.trim()) {
    return { ok: false, error: "Subagent prompt must be a non-empty string." };
  }

  const requestedAgent = args.task.agent?.trim();
  const card = requestedAgent ? args.mounted.byName.get(requestedAgent) : undefined;
  if (requestedAgent && !card) {
    const available = args.mounted.agents.map((a) => `${a.name} [${formatAgentProfileBadge(a)}]`).join(", ") || "none";
    return { ok: false, error: `Unknown agent "${requestedAgent}". Mounted agents: ${available}.` };
  }

  let selectedModel: unknown = args.ctx.model;
  if (card?.model) {
    const resolvedModel = resolveSubagentModel(card.model, args.ctx.modelRegistry);
    if (!resolvedModel.ok) return { ok: false, error: resolvedModel.error };
    selectedModel = resolvedModel.model;
  }

  const capability = resolveEffectiveCapability(args.mode, card?.capability, args.effective.subagents.defaultCapability);
  const { granted, skipped } = resolveGrantedSkills(args.task.skills ?? [], args.effective.mounts, args.ctx.cwd, args.teaHome);
  const { thinkingLevel, effortPolicy } = resolveRequestedEffort(card?.effort, args.ctx.thinkingLevel);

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
      guardrails: args.effective.guardrails,
      readonlyModeEnabled: args.mode === "parallel-readonly" ? true : args.readonlyModeEnabled,
      maxTurns: clampOptionalCeiling(args.task.maxTurns, card?.maxTurns),
      timeoutMs: clampOptionalCeiling(args.task.timeoutMs, card?.timeoutMs),
      signal: args.signal,
      model: selectedModel,
      thinkingLevel,
      effortPolicy,
    },
  };
}

function loadSubagentRuntimeContext(cwd: string, env: NodeJS.ProcessEnv): {
  teaHome: string;
  effective: TeaEffectiveConfig;
  mounted: ResolvedAgentCards;
} {
  const teaHome = resolveTeaHome(env);
  const { effective } = resolveEffectiveConfig(teaHome, cwd, env);
  const mounted = resolveMountedAgents(
    effective.mounts.agents,
    effective.subagents,
    cwd,
    undefined,
    effective.mounts.packs,
  );
  return { teaHome, effective, mounted };
}

async function executeConfiguredSubagent(args: {
  task: SingleTaskInput;
  mode: CapabilityClampMode;
  toolLabel: string;
  runKey: string;
  activeRuns: Map<string, ActiveSubagentWidgetEntry>;
  signal?: AbortSignal;
  onUpdate?: (partial: { content: Array<{ type: "text"; text: string }>; details: unknown }) => void;
  ctx: ExtensionContext;
  env: NodeJS.ProcessEnv;
}): Promise<{ text: string; result?: SubagentResult; isError?: boolean }> {
  const { teaHome, effective, mounted } = loadSubagentRuntimeContext(args.ctx.cwd, args.env);
  const prepared = prepareSubagentRequest({
    task: args.task,
    mode: args.mode,
    teaHome,
    effective,
    mounted,
    readonlyModeEnabled: readSessionReadonlyMode(args.ctx),
    signal: args.signal,
    ctx: args.ctx,
  });
  if (!prepared.ok) {
    return { text: `[${args.toolLabel}] ${prepared.error}`, isError: true };
  }

  const role = prepared.request.agentName ?? "subagent";
  const capability = prepared.request.capability ?? "readonly";
  const model = formatModelRef(prepared.request.model);
  const startedAt = Date.now();
  const initialProgress = createInitialSubagentProgress({
    role,
    capability,
    model,
    effort: prepared.request.thinkingLevel,
    maxTurns: prepared.request.maxTurns,
    startedAt,
  });
  args.onUpdate?.({
    content: [{ type: "text", text: `[${args.toolLabel}] Running @${role} [${capability}]...` }],
    details: initialProgress,
  });

  args.activeRuns.set(args.runKey, { id: args.runKey, role, detail: "starting", startedAt });
  syncActiveSubagentsWidget(args.ctx, args.activeRuns);

  const onActivity = createSingleActivityUpdater({
    toolLabel: args.toolLabel,
    role,
    capability,
    model,
    effort: prepared.request.thinkingLevel,
    maxTurns: initialProgress.maxTurns,
    startedAt,
    onUpdate: args.onUpdate,
    onDetailChange: (detail) => {
      args.activeRuns.set(args.runKey, { id: args.runKey, role, detail, startedAt });
      syncActiveSubagentsWidget(args.ctx, args.activeRuns);
    },
  });

  try {
    const result = await runSubagent({ ...prepared.request, onActivity });
    return { text: formatSubagentOutput(args.toolLabel, result, prepared.skipped), result };
  } finally {
    args.activeRuns.delete(args.runKey);
    syncActiveSubagentsWidget(args.ctx, args.activeRuns);
  }
}

function normalizeTaskId(rawId: string | undefined, agent: string | undefined, index: number, used: Set<string>): string {
  const base = rawId?.trim() || (agent?.trim() ? `${agent.trim()}-${index + 1}` : `task-${index + 1}`);
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let suffix = 2;
  while (used.has(`${base}#${suffix}`)) suffix += 1;
  const unique = `${base}#${suffix}`;
  used.add(unique);
  return unique;
}

async function executeParallelReadonlySubagents(args: {
  tasks: ReadonlyArray<SingleTaskInput & { id?: string }>;
  maxConcurrency?: number;
  runKey: string;
  activeRuns: Map<string, ActiveSubagentWidgetEntry>;
  signal?: AbortSignal;
  onUpdate?: (partial: { content: Array<{ type: "text"; text: string }>; details: unknown }) => void;
  ctx: ExtensionContext;
  env: NodeJS.ProcessEnv;
}): Promise<{ text: string; result?: ParallelReadonlySubagentsResult; isError?: boolean }> {
  if (!Array.isArray(args.tasks) || args.tasks.length === 0) {
    return { text: "[parallel_readonly_subagents] At least 1 task is required.", isError: true };
  }
  if (args.tasks.length > HARD_MAX_PARALLEL_SUBAGENT_TASKS) {
    return {
      text: `[parallel_readonly_subagents] At most ${HARD_MAX_PARALLEL_SUBAGENT_TASKS} tasks are allowed (received ${args.tasks.length}).`,
      isError: true,
    };
  }

  const { teaHome, effective, mounted } = loadSubagentRuntimeContext(args.ctx.cwd, args.env);
  const usedIds = new Set<string>();
  const specs: ParallelSubagentTaskSpec[] = [];

  for (let i = 0; i < args.tasks.length; i += 1) {
    const raw = args.tasks[i];
    if (!raw) continue;
    const id = normalizeTaskId(raw.id, raw.agent, i, usedIds);
    const prepared = prepareSubagentRequest({
      task: raw,
      mode: "parallel-readonly",
      teaHome,
      effective,
      mounted,
      readonlyModeEnabled: true,
      signal: args.signal,
      ctx: args.ctx,
    });
    if (!prepared.ok) {
      return { text: `[parallel_readonly_subagents] Task "${id}" preflight failed: ${prepared.error}`, isError: true };
    }
    specs.push({ id, request: prepared.request, skippedSkills: prepared.skipped });
  }

  const startedAt = Date.now();
  args.activeRuns.set(args.runKey, { id: args.runKey, role: `parallel(${specs.length})`, detail: `0/${specs.length} done`, startedAt });
  syncActiveSubagentsWidget(args.ctx, args.activeRuns);

  try {
    const result = await runParallelReadonlySubagents({
      tasks: specs,
      maxConcurrency: args.maxConcurrency,
      signal: args.signal,
      onProgress: (progress) => {
        args.activeRuns.set(args.runKey, {
          id: args.runKey,
          role: `parallel(${progress.total})`,
          detail: `${progress.completed}/${progress.total} done, ${progress.running} running`,
          startedAt,
        });
        syncActiveSubagentsWidget(args.ctx, args.activeRuns);
        args.onUpdate?.({
          content: [{ type: "text", text: formatParallelSubagentProgress(progress) }],
          details: progress,
        });
      },
    });

    return {
      text: formatParallelSubagentOutput(result),
      result,
      ...(result.completed === 0 ? { isError: true } : {}),
    };
  } finally {
    args.activeRuns.delete(args.runKey);
    syncActiveSubagentsWidget(args.ctx, args.activeRuns);
  }
}

async function handleSubagentSlashCommand(
  args: string,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  activeRuns: Map<string, ActiveSubagentWidgetEntry>,
): Promise<void> {
  const trimmed = args.trim();
  if (!trimmed) {
    ctx.ui.notify("Usage: /subagent [@<agent>] <prompt> | /subagent list", "warning");
    return;
  }
  if (trimmed === "list") {
    const { mounted } = loadSubagentRuntimeContext(ctx.cwd, env);
    if (mounted.agents.length === 0) {
      ctx.ui.notify("No mounted agent cards configured (set mounts.agents or mounts.packs in tea.config.json).", "info");
      return;
    }
    const summary = mounted.agents
      .map((a) => `- ${a.name} [${formatAgentProfileBadge(a)}]${a.description ? `: ${a.description}` : ""}`)
      .join("\n");
    ctx.ui.notify(`Mounted subagents (${mounted.agents.length}):\n${summary}`, "info");
    return;
  }

  let agentName: string | undefined;
  let prompt = trimmed;
  if (trimmed.startsWith("@")) {
    const atMatch = /^@(\S+)(?:\s+([\s\S]+))?$/.exec(trimmed);
    agentName = atMatch?.[1];
    prompt = atMatch?.[2]?.trim() ?? "";
    if (!agentName || !prompt) {
      ctx.ui.notify("Usage: /subagent @<agent> <prompt>", "warning");
      return;
    }
  }

  ctx.ui.notify(
    agentName ? `Starting isolated subagent @${agentName}...` : "Starting isolated subagent...",
    "info",
  );
  const outcome = await executeConfiguredSubagent({
    task: { agent: agentName, prompt },
    mode: "configured",
    toolLabel: "subagent",
    runKey: `cmd-${Date.now()}`,
    activeRuns,
    ctx,
    env,
  });
  const level = outcome.isError || outcome.result?.status !== "completed" ? "warning" : "info";
  ctx.ui.notify(outcome.text, level);
}

function injectMountedAgentCatalog(
  systemPromptOptions: { sections?: Record<string, string> } | undefined,
  cwd: string,
  env: NodeJS.ProcessEnv,
): void {
  const teaHome = resolveTeaHome(env);
  const { effective } = resolveEffectiveConfig(teaHome, cwd, env);
  const hasAgents = (effective.mounts.agents?.length ?? 0) > 0 || (effective.mounts.packs?.length ?? 0) > 0;
  if (!hasAgents) return;
  const mounted = resolveMountedAgents(
    effective.mounts.agents,
    effective.subagents,
    cwd,
    undefined,
    effective.mounts.packs,
  );
  const catalog = formatAgentCatalogSection(mounted.agents);
  if (!catalog || !systemPromptOptions) return;
  if (!systemPromptOptions.sections) systemPromptOptions.sections = {};
  systemPromptOptions.sections.tea_agents = catalog;
}

function registerParallelReadonlySubagentsTool(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv,
  activeRuns: Map<string, ActiveSubagentWidgetEntry>,
): void {
  pi.registerTool({
    name: "parallel_readonly_subagents",
    label: "Parallel Read-Only Subagents",
    description:
      "Runs 1 to 6 isolated, non-nested read-only Pi subagents concurrently with bounded worker concurrency (default 3, hard cap 4), live progress updates, and deterministic ordered results. Mounted readonly and readonly-shell roles are preserved under read-only guardrails; shell/write roles are clamped to readonly.",
    promptSnippet: "Run multiple isolated read-only subagents concurrently (e.g., parallel code/security/structure review or research).",
    parameters: ParallelReadonlySubagentsParams,
    annotations: { readOnlyHint: true },
    executionMode: "parallel",
    renderCall: renderParallelCallComponent,
    renderResult: renderParallelResultComponent,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const outcome = await executeParallelReadonlySubagents({
        tasks: params.tasks,
        maxConcurrency: params.maxConcurrency,
        runKey: `parallel:${toolCallId}`,
        activeRuns,
        signal,
        onUpdate,
        ctx,
        env,
      });
      return {
        content: [{ type: "text", text: outcome.text }],
        details: outcome.result,
        ...(outcome.isError ? { isError: true } : {}),
      };
    },
  });
}

export function registerSubagentExtension(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  const activeRuns = new Map<string, ActiveSubagentWidgetEntry>();

  pi.on("before_agent_start", (event, ctx) => {
    injectMountedAgentCatalog(event.systemPromptOptions, ctx.cwd, env);
    return undefined;
  });

  pi.on("session_shutdown", (_event, ctx) => {
    activeRuns.clear();
    syncActiveSubagentsWidget(ctx, activeRuns);
  });

  pi.registerTool({
    name: "subagent",
    label: "Subagent",
    description:
      "Runs an isolated, non-nested Pi subagent with an optional mounted agent role (from mounts.agents or mounts.packs), configured capability policy (fail-closed readonly by default; guardrails enforced for readonly-shell/shell/write), and optional on-demand skill grants.",
    promptSnippet: "Run an isolated subagent (optionally selecting a mounted agent role and granting specific skills on demand).",
    parameters: SubagentParams,
    executionMode: "sequential",
    renderCall: renderSubagentCallComponent,
    renderResult: renderSubagentResultComponent,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const outcome = await executeConfiguredSubagent({
        task: params,
        mode: "configured",
        toolLabel: "subagent",
        runKey: `sub:${toolCallId}`,
        activeRuns,
        signal,
        onUpdate,
        ctx,
        env,
      });
      return {
        content: [{ type: "text", text: outcome.text }],
        details: outcome.result,
        ...(outcome.isError ? { isError: true } : {}),
      };
    },
  });

  registerParallelReadonlySubagentsTool(pi, env, activeRuns);

  pi.registerCommand("subagent", {
    description: "Run an isolated subagent: /subagent [@<agent>] <prompt> | /subagent list",
    async handler(args, ctx) {
      await handleSubagentSlashCommand(args, ctx, env, activeRuns);
    },
  });
}
