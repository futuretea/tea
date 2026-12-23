import type { DiscoveredAgentCard } from "../agent-cards.js";
import { sanitizeCardText } from "../tui/tool-codeblock-render.js";
import type { DiscoveredWorkflow } from "./catalog.js";
import { buildWorkflowParamFields } from "./launch-plan.js";
import { type WorkflowRunSnapshot, orderWorkflowNodeIds } from "./run-snapshot.js";
import { type CompiledTwlNodeSpec, type CompiledTwlRequestSpec, type CompiledTwlWorkflow, formatTwlTypeSpec } from "./twl-cli.js";

function sanitizeSingleLine(text: string): string {
  return sanitizeCardText(text).replace(/\n+/g, " ");
}

export function formatWorkflowRunExample(name: string, requestSpec?: CompiledTwlRequestSpec): string {
  const safeName = sanitizeSingleLine(name).trim();
  const fields = buildWorkflowParamFields(requestSpec);
  const requiredWithoutDefault = fields.filter((f) => f.required && !f.hasDefault);
  if (requiredWithoutDefault.length === 0) return `/wf run ${safeName}`;
  if (requiredWithoutDefault.length === 1 && requiredWithoutDefault[0]!.kind === "string") {
    const safeKey = sanitizeSingleLine(requiredWithoutDefault[0]!.key).trim();
    return `/wf run ${safeName} "<${safeKey}>"`;
  }
  const parts = requiredWithoutDefault.map((f) => {
    const safeKey = sanitizeSingleLine(f.key).trim();
    const placeholder = f.enumValues?.length ? sanitizeSingleLine(f.enumValues[0]!).trim() : `<${safeKey}>`;
    return `${safeKey}=${placeholder}`;
  });
  return `/wf run ${safeName} ${parts.join(" ")}`;
}

function formatRequestSummary(ir: CompiledTwlWorkflow): string {
  const req = ir.request;
  const required = new Set(req?.required ?? []);
  const types = req?.types ?? {};
  const defaults = req?.defaults ?? {};
  const keys = Array.from(new Set([...required, ...Object.keys(types), ...Object.keys(defaults)]));
  if (keys.length === 0) return "(none)";
  return keys
    .map((k) => {
      const safeKey = sanitizeSingleLine(k);
      const t = sanitizeSingleLine(formatTwlTypeSpec(types[k]));
      const reqTag = required.has(k)
        ? "required"
        : defaults[k] !== undefined
          ? `default=${sanitizeSingleLine(JSON.stringify(defaults[k]))}`
          : "optional";
      return `${safeKey} (${t}, ${reqTag})`;
    })
    .join(", ");
}

function resolveDelegatedRoleInfo(
  nodeId: string,
  spec: CompiledTwlNodeSpec,
  agentsByName: ReadonlyMap<string, DiscoveredAgentCard>,
): { roleInfo: string; warning?: string } {
  const skill = spec.skill ?? "";
  const matchedAgent = agentsByName.get(skill) ?? agentsByName.get("code-reviewer");
  const cap = matchedAgent ? sanitizeSingleLine(matchedAgent.capability) : "readonly (default)";
  const roleInfo = matchedAgent
    ? `delegated -> @${sanitizeSingleLine(matchedAgent.name)} [${cap}]`
    : "delegated [readonly default]";
  const warning =
    !spec.readonly && (!matchedAgent || matchedAgent.capability === "readonly")
      ? `delegated node "${sanitizeSingleLine(nodeId)}" is non-readonly but local agent capability is capped at readonly`
      : undefined;
  return { roleInfo, warning };
}

function formatNodeScopeInfo(spec: CompiledTwlNodeSpec): string {
  if (spec.readonly) return "readonly";
  if (spec.write_scope_from_request) return "write_scope: request.scope";
  if (spec.write_scope && spec.write_scope.length > 0) {
    return `write_scope: ${spec.write_scope.map(sanitizeSingleLine).join(", ")}`;
  }
  return "run_dir outputs";
}

function summarizeNodeLine(
  nodeId: string,
  spec: CompiledTwlNodeSpec,
  mountedSkillNames: ReadonlySet<string>,
  agentsByName: ReadonlyMap<string, DiscoveredAgentCard>,
): { line: string; warnings: string[] } {
  const warnings: string[] = [];
  const safeNodeId = sanitizeSingleLine(nodeId);
  const exec = sanitizeSingleLine(spec.execution ?? "coordinator");
  const skill = spec.skill ?? "";
  const safeSkill = sanitizeSingleLine(skill);
  if (skill && !mountedSkillNames.has(skill)) {
    warnings.push(`node "${safeNodeId}" references unmounted skill "${safeSkill}"`);
  }

  let roleInfo = exec;
  if (spec.execution === "delegated") {
    const delegated = resolveDelegatedRoleInfo(nodeId, spec, agentsByName);
    roleInfo = delegated.roleInfo;
    if (delegated.warning) warnings.push(delegated.warning);
  }

  const skillPart = safeSkill ? ` skill=${safeSkill}` : "";
  return { line: `  - ${safeNodeId}: ${roleInfo}${skillPart} (${formatNodeScopeInfo(spec)})`, warnings };
}

export function formatWorkflowPreviewCard(args: {
  name: string;
  ir: CompiledTwlWorkflow;
  sourceLabel: string;
  savePath?: string;
  mountedSkillNames: ReadonlySet<string>;
  mountedAgents: readonly DiscoveredAgentCard[];
}): string {
  const agentsByName = new Map(args.mountedAgents.map((a) => [a.name, a]));
  const orderedIds = orderWorkflowNodeIds(args.ir.entry, args.ir.nodes, (n) => (n as CompiledTwlNodeSpec | undefined)?.edges);
  const nodeEntries: Array<[string, CompiledTwlNodeSpec]> = orderedIds
    .map((id) => [id, args.ir.nodes[id]] as [string, CompiledTwlNodeSpec | undefined])
    .filter((pair): pair is [string, CompiledTwlNodeSpec] => pair[1] !== undefined);
  const flowChain = orderedIds.map(sanitizeSingleLine).join(" -> ");
  const hasDistinct = nodeEntries.some(([, n]) => (n.distinct_from?.length ?? 0) > 0);
  const budgetText = args.ir.budget !== undefined ? `max ${args.ir.budget} reworks` : "unbounded";

  const roleLines: string[] = [];
  const warnings: string[] = [];
  for (const [nodeId, spec] of nodeEntries) {
    const summary = summarizeNodeLine(nodeId, spec, args.mountedSkillNames, agentsByName);
    roleLines.push(summary.line);
    warnings.push(...summary.warnings);
  }

  const safeRunsDir = sanitizeSingleLine(args.ir.runs_dir);
  const guards: string[] = ["run.json locked", "Layer 2-3 capability ceilings"];
  if (hasDistinct) guards.unshift("producer != reviewer (distinct_from)");
  if (args.ir.runs_dir !== ".tea-workflow/runs") guards.push(`custom runs_dir=${safeRunsDir}`);

  const lines = [
    `Workflow Preview: ${sanitizeSingleLine(args.name)} [${sanitizeSingleLine(args.sourceLabel)}]`,
    `- Flow:    ${flowChain} (${budgetText})`,
    `- Inputs:  ${formatRequestSummary(args.ir)}`,
    `- Run:     ${formatWorkflowRunExample(args.name, args.ir.request)}`,
    `- RunsDir: ${safeRunsDir}`,
    `- Guards:  ${guards.join(" · ")}`,
    "- Nodes:",
    ...roleLines,
  ];
  if (args.savePath) lines.push(`- Save to: ${sanitizeSingleLine(args.savePath)}`);
  if (warnings.length > 0) {
    lines.push("- Alignment notices:");
    for (const w of warnings) lines.push(`  ! ${w}`);
  }
  return lines.join("\n");
}

function formatParamValueInline(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(sanitizeSingleLine(value));
  return sanitizeSingleLine(JSON.stringify(value) ?? "undefined");
}

export function formatWorkflowLaunchConfirmCard(args: {
  name: string;
  ir: CompiledTwlWorkflow;
  sourceLabel: string;
  savePath?: string;
  mountedSkillNames: ReadonlySet<string>;
  mountedAgents: readonly DiscoveredAgentCard[];
  scope: readonly string[];
  params: Readonly<Record<string, unknown>>;
}): string {
  const baseCard = formatWorkflowPreviewCard(args);
  const safeScope = args.scope.length > 0 ? args.scope.map(sanitizeSingleLine).join(", ") : ".";
  const entries = Object.entries(args.params);
  const paramSummary =
    entries.length > 0
      ? entries.map(([k, v]) => `${sanitizeSingleLine(k)}=${formatParamValueInline(v)}`).join(", ")
      : "(none)";
  return [
    baseCard,
    "",
    `- Scope:   ${safeScope}`,
    `- Params:  ${paramSummary}`,
  ].join("\n");
}

export function formatWorkflowCatalogList(entries: readonly DiscoveredWorkflow[]): string {
  const lines = ["Available TWL Workflows ([project] > [user] > [pack] > [builtin]):"];
  if (entries.length === 0) {
    lines.push("  (none found)");
  } else {
    for (const e of entries) {
      lines.push(`  - ${sanitizeSingleLine(e.name)} [${e.source}] — ${sanitizeSingleLine(e.description)}`);
    }
  }
  lines.push("");
  lines.push("Quick actions: /wf run <name> | /wf show <name> | /wf new <goal> | /wf save [name]");
  return lines.join("\n");
}

export function buildWorkflowDraftPrompt(args: {
  mode: "create" | "save";
  requestText: string;
  suggestedName?: string;
  mountedSkills: readonly string[];
  mountedAgents: readonly DiscoveredAgentCard[];
  sessionSummary?: string;
}): string {
  const skillsList = args.mountedSkills.length > 0 ? args.mountedSkills.join(", ") : "(none)";
  const agentsList =
    args.mountedAgents.length > 0
      ? args.mountedAgents.map((a) => `@${a.name}[${a.capability}]`).join(", ")
      : "(none; delegated runs default to readonly)";

  const modeHeader =
    args.mode === "save"
      ? [
          `[Workflow Crystallization (/wf save)]`,
          `Extract a reusable workflow from our current session${args.suggestedName ? ` (suggested name: "${args.suggestedName}")` : ""}.`,
          args.sessionSummary ? `\nObserved session summary:\n${args.sessionSummary}` : "",
          `\nTriage rule: If this session was a simple linear task without independent review, bounded rework loops, parallel fanout, or formal pause/resume needs, explicitly recommend saving it as a lightweight Markdown Skill instead of a TWL workflow before proceeding.`,
        ].join("\n")
      : [
          `[Workflow Generation (/wf new)]`,
          `Design a reusable declarative TWL (.twl) workflow for: ${args.requestText}`,
        ].join("\n");

  return [
    modeHeader,
    "",
    `Available mounted skills: ${skillsList}`,
    `Available mounted subagents: ${agentsList}`,
    "",
    "Authoring rules:",
    "1. Produce a single-file, self-contained .twl definition (zero external imports) using only real skills/roles above.",
    "2. Keep `request.required` minimal (0-1 parameters by default; prefer `goal: string` for the main task). Give optional parameters sensible `defaults` and let the first node auto-discover repo details (test commands, branch, target files) instead of requiring manual CLI flags.",
    "3. Use `runs_dir = \".tea-workflow/runs\"` and prefer `read_scope_from = upstream.outputs.files` on readonly review nodes (avoid repo-wide `read_scope = [\".\"]`).",
    "4. Call `workflow_draft` with `action: \"validate\"` to compile-check the .twl; if validation fails, fix diagnostics (up to 3 attempts).",
    "5. Present the preview card clearly to the user and ask where to save (project `.tea/workflows/` or user `~/.tea/workflows/`), then call `workflow_draft` with `action: \"save\"` only after confirmation. After saving, show the simplest `/wf run` command and offer to start immediately via `workflow_step(action=\"start\", ...)` if the user wants to run now.",
  ].join("\n");
}

export function buildWorkflowRunKickoffPrompt(args: {
  workflowId: string;
  runPath: string;
  snapshot: WorkflowRunSnapshot;
  runDirRel: string;
  envelopeSummary?: string;
}): string {
  const active = args.snapshot.activeAttempts[0];
  const ready = args.snapshot.readyNodes[0];
  const stepText = active
    ? `Active attempt: ${active.attemptId} on node "${active.nodeId}" (mode=${active.executionMode}${active.skill ? `, skill=${active.skill}` : ""}${active.readonly ? ", readonly" : ""})`
    : ready
      ? `Next ready node: "${ready.nodeId}" (mode=${ready.executionMode}${ready.skill ? `, skill=${ready.skill}` : ""})`
      : "Check status with workflow_step(action=\"status\").";

  return [
    `[Workflow Run Active: ${args.workflowId} (${args.snapshot.runId})]`,
    `Run directory: ${args.runDirRel} | Revision: ${args.snapshot.revision}`,
    stepText,
    args.envelopeSummary ? `Node details: ${args.envelopeSummary}` : "",
    "",
    "Execution protocol:",
    "- Never edit run.json directly; drive transitions via the `workflow_step` tool.",
    "- For a ready node without an active attempt, call `workflow_step(action=\"begin\", nodeId=...)` first.",
    "- For a `delegated` node, call `workflow_step(action=\"dispatch_delegated\", ...)` so Tea binds an unforgeable isolated subagent identity before execution.",
    "- After completing a node's work/outputs, call `workflow_step(action=\"complete\", outcome=\"ok\"|\"needs_decision\"|\"failed\", outputs=..., facts=...)`.",
    "- Once `finish_reached` is true and no ready/active nodes remain, call `workflow_step(action=\"finish\")`.",
  ]
    .filter(Boolean)
    .join("\n");
}
