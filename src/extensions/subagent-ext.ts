import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  formatAgentCatalogSection,
  formatAgentProfileBadge,
  resolveGrantedSkills,
  resolveMountedAgents,
  resolveSubagentModel,
} from "../core/agent-cards.js";
import {
  resolveEffectiveConfig,
  resolveTeaHome,
  type SubagentCapability,
  type SubagentEffort,
  VALID_SUBAGENT_EFFORTS,
} from "../core/config-layers.js";
import {
  DEFAULT_SUBAGENT_MAX_TURNS,
  DEFAULT_SUBAGENT_TIMEOUT_MS,
  HARD_MAX_SUBAGENT_TIMEOUT_MS,
  HARD_MAX_SUBAGENT_TURNS,
  type SubagentEffortPolicy,
  type SubagentResult,
  runSubagent,
} from "../core/subagent-policy.js";

const PLAN_MODE_ENTRY_TYPE = "tea-plan-mode";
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

const ReadonlySubagentParams = Type.Object({
  agent: Type.Optional(
    Type.String({
      description: "Optional mounted agent role name (always clamped to read-only tools).",
    }),
  ),
  prompt: Type.String({ description: "Read-only research or review task prompt for the isolated subagent." }),
  skills: Type.Optional(
    Type.Array(Type.String(), {
      description: "Optional skill names to grant on demand (disabled skills are rejected).",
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

function readSessionPlanMode(ctx: ExtensionContext): boolean {
  let enabled = false;
  try {
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type === "custom" && entry.customType === PLAN_MODE_ENTRY_TYPE) {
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

interface ExecuteSubagentArgs {
  agent?: string;
  prompt: string;
  skills?: string[];
  maxTurns?: number;
  timeoutMs?: number;
  forceReadonly: boolean;
  toolLabel: string;
  signal?: AbortSignal;
  ctx: ExtensionContext;
  env: NodeJS.ProcessEnv;
}

async function executeConfiguredSubagent(args: ExecuteSubagentArgs): Promise<{
  text: string;
  result?: SubagentResult;
  isError?: boolean;
}> {
  const teaHome = resolveTeaHome(args.env);
  const { effective } = resolveEffectiveConfig(teaHome, args.ctx.cwd, args.env);
  const mounted = resolveMountedAgents(
    effective.mounts.agents,
    effective.subagents,
    args.ctx.cwd,
    undefined,
    effective.mounts.packs,
  );

  const requestedAgent = args.agent?.trim();
  const card = requestedAgent ? mounted.byName.get(requestedAgent) : undefined;
  if (requestedAgent && !card) {
    const available = mounted.agents.map((a) => `${a.name} [${formatAgentProfileBadge(a)}]`).join(", ") || "none";
    return {
      text: `[${args.toolLabel}] Unknown agent "${requestedAgent}". Mounted agents: ${available}.`,
      isError: true,
    };
  }

  let selectedModel: unknown = args.ctx.model;
  if (card?.model) {
    const resolvedModel = resolveSubagentModel(card.model, args.ctx.modelRegistry);
    if (!resolvedModel.ok) {
      return {
        text: `[${args.toolLabel}] ${resolvedModel.error}`,
        isError: true,
      };
    }
    selectedModel = resolvedModel.model;
  }

  const capability: SubagentCapability = args.forceReadonly
    ? "readonly"
    : card
      ? card.capability
      : effective.subagents.defaultCapability;

  const { granted, skipped } = resolveGrantedSkills(args.skills ?? [], effective.mounts, args.ctx.cwd, teaHome);
  const { thinkingLevel, effortPolicy } = resolveRequestedEffort(card?.effort, args.ctx.thinkingLevel);

  const result = await runSubagent({
    prompt: args.prompt,
    cwd: args.ctx.cwd,
    agentDir: teaHome,
    capability,
    agentName: card?.name,
    rolePrompt: card?.body,
    grantedSkills: granted,
    guardrails: effective.guardrails,
    planModeEnabled: readSessionPlanMode(args.ctx),
    maxTurns: clampOptionalCeiling(args.maxTurns, card?.maxTurns),
    timeoutMs: clampOptionalCeiling(args.timeoutMs, card?.timeoutMs),
    signal: args.signal,
    model: selectedModel,
    thinkingLevel,
    effortPolicy,
  });

  return {
    text: formatSubagentOutput(args.toolLabel, result, skipped),
    result,
  };
}

async function handleSubagentSlashCommand(args: string, ctx: ExtensionContext, env: NodeJS.ProcessEnv): Promise<void> {
  const trimmed = args.trim();
  if (!trimmed) {
    ctx.ui.notify("Usage: /subagent [@<agent>] <prompt> | /subagent list", "warning");
    return;
  }
  if (trimmed === "list") {
    const teaHome = resolveTeaHome(env);
    const { effective } = resolveEffectiveConfig(teaHome, ctx.cwd, env);
    const mounted = resolveMountedAgents(
      effective.mounts.agents,
      effective.subagents,
      ctx.cwd,
      undefined,
      effective.mounts.packs,
    );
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
    agent: agentName,
    prompt,
    forceReadonly: false,
    toolLabel: "subagent",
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

export function registerSubagentExtension(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  pi.on("before_agent_start", (event, ctx) => {
    injectMountedAgentCatalog(event.systemPromptOptions, ctx.cwd, env);
    return undefined;
  });

  pi.registerTool({
    name: "subagent",
    label: "Subagent",
    description:
      "Runs an isolated, non-nested Pi subagent with an optional mounted agent role (from mounts.agents or mounts.packs), configured capability policy (fail-closed readonly by default; guardrails enforced for readonly-shell/shell/write), and optional on-demand skill grants.",
    promptSnippet: "Run an isolated subagent (optionally selecting a mounted agent role and granting specific skills on demand).",
    parameters: SubagentParams,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const outcome = await executeConfiguredSubagent({
        agent: params.agent,
        prompt: params.prompt,
        skills: params.skills,
        maxTurns: params.maxTurns,
        timeoutMs: params.timeoutMs,
        forceReadonly: false,
        toolLabel: "subagent",
        signal,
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

  pi.registerTool({
    name: "readonly_subagent",
    label: "Read-Only Subagent",
    description:
      "Runs an isolated, non-nested read-only Pi subagent (read/grep/find/ls only) with strict turn and timeout budgets.",
    promptSnippet: "Run an isolated read-only subagent for parallel code research or independent verification.",
    parameters: ReadonlySubagentParams,
    annotations: { readOnlyHint: true },
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const outcome = await executeConfiguredSubagent({
        agent: params.agent,
        prompt: params.prompt,
        skills: params.skills,
        maxTurns: params.maxTurns,
        timeoutMs: params.timeoutMs,
        forceReadonly: true,
        toolLabel: "readonly_subagent",
        signal,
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

  pi.registerCommand("subagent", {
    description: "Run an isolated subagent: /subagent [@<agent>] <prompt> | /subagent list",
    async handler(args, ctx) {
      await handleSubagentSlashCommand(args, ctx, env);
    },
  });
}
