import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { formatModelRef, resolveMountedAgents } from "../../core/agent-cards.js";
import { resolveTeaHome } from "../../core/config-layers.js";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import { resolveExternalMounts } from "../../core/mounts.js";
import { type SubagentRequest, runSubagent } from "../../core/subagent-policy.js";
import { SessionModelRuntimeCache, recordSubagentUsage } from "../../core/subagent/usage-bridge.js";
import { verifyProjectTrust } from "../../core/trust-ledger.js";
import {
  isValidWorkflowName,
  preflightWorkflowSave,
  resolveWorkflowSavePath,
  saveWorkflowDefinition,
} from "../../core/workflow/catalog.js";
import { formatWorkflowPreviewCard } from "../../core/workflow/preview-render.js";
import { formatWorkflowStatusReport } from "../../core/workflow/run-render.js";
import { type WorkflowRunSnapshot, readWorkflowRunSnapshot } from "../../core/workflow/run-snapshot.js";
import {
  resolveVerifiedWorkflowRepoRoot,
  runTwlCommandAsync,
  validateAndRenderTwlDraftAsync,
  validateTwlTextAsync,
} from "../../core/workflow/twl-cli.js";
import { isEffectiveSessionReadonly, isSessionPlanReadonlyActive } from "../plan/plan-state.js";
import { loadSubagentRuntimeContext, prepareSubagentRequest } from "../subagent/subagent-request.js";
import { type ForegroundSubagentTracker, trackSingleSubagentActivity } from "../subagent/foreground-tracker.js";
import { type WorkflowObserverController, readSessionWorkflowRunPath } from "./active-run-state.js";

const WorkflowDraftParams = Type.Object({
  action: Type.Union([Type.Literal("validate"), Type.Literal("save")]),
  name: Type.String({ description: "Workflow name (lowercase [a-z0-9._-], no '..')." }),
  twlContent: Type.String({ description: "Self-contained TWL (.twl) workflow definition text." }),
  scope: Type.Optional(Type.Union([Type.Literal("project"), Type.Literal("user")])),
  overwrite: Type.Optional(Type.Boolean()),
  confirmed: Type.Optional(Type.Boolean()),
});

const WorkflowStepParams = Type.Object({
  action: Type.Union([
    Type.Literal("status"),
    Type.Literal("begin"),
    Type.Literal("dispatch_delegated"),
    Type.Literal("complete"),
    Type.Literal("finish"),
  ]),
  nodeId: Type.Optional(Type.String({ description: "Target workflow node ID." })),
  agent: Type.Optional(Type.String({ description: "Mounted subagent role for dispatch_delegated." })),
  prompt: Type.Optional(Type.String({ description: "Task prompt for dispatch_delegated." })),
  skills: Type.Optional(Type.Array(Type.String())),
  outcome: Type.Optional(Type.Union([Type.Literal("ok"), Type.Literal("needs_decision"), Type.Literal("failed")])),
  outputs: Type.Optional(Type.Record(Type.String(), Type.String())),
  facts: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  decisionPrompt: Type.Optional(Type.String()),
});

function textResult(text: string, details: Record<string, unknown> = {}, isError = false) {
  return {
    content: [{ type: "text" as const, text }],
    details,
    ...(isError ? { isError: true } : {}),
  };
}

function resolveActiveRunPath(ctx: ExtensionContext, observer: WorkflowObserverController): string | null {
  const tracked = observer.getTrackedPath();
  if (tracked) return tracked;
  return readSessionWorkflowRunPath(ctx).runPath;
}

async function handleWorkflowDraftValidate(
  params: { name: string; twlContent: string; scope?: "project" | "user" },
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
) {
  if (!isValidWorkflowName(params.name)) {
    return textResult(`[workflow_draft] Invalid workflow name "${params.name}". Use lowercase [a-z0-9._-] without "..".`, { ok: false }, true);
  }
  const teaHome = resolveTeaHome(env);
  const { effective } = resolveEffectiveConfigCached(teaHome, ctx.cwd, env);
  const draft = await validateAndRenderTwlDraftAsync(params.twlContent, ctx.cwd, env, signal);
  if (!draft.ok) {
    return textResult(`[workflow_draft] Validation failed:\n${draft.error}`, { ok: false }, true);
  }

  const mounts = resolveExternalMounts(effective.mounts, ctx.cwd);
  const mountedSkillNames = new Set([
    ...mounts.skills.always.map((s) => s.name),
    ...mounts.skills.manual.map((s) => s.name),
  ]);
  const mountedAgents = resolveMountedAgents(
    effective.mounts.agents,
    effective.subagents,
    ctx.cwd,
    undefined,
    effective.mounts.packs,
  ).agents;
  const scope = params.scope ?? "project";
  const savePath = resolveWorkflowSavePath({ name: params.name, scope, cwd: ctx.cwd, teaHome });
  const card = formatWorkflowPreviewCard({
    name: params.name,
    ir: draft.ir,
    sourceLabel: `draft -> ${scope}`,
    savePath,
    mountedSkillNames,
    mountedAgents,
  });
  const body = draft.mermaid ? `${card}\n\n\`\`\`mermaid\n${draft.mermaid}\n\`\`\`` : card;
  return textResult(body, { ok: true, workflowId: draft.ir.id, savePath });
}

async function handleWorkflowDraftSave(
  params: { name: string; twlContent: string; scope?: "project" | "user"; overwrite?: boolean; confirmed?: boolean },
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
) {
  const teaHome = resolveTeaHome(env);
  const { effective } = resolveEffectiveConfigCached(teaHome, ctx.cwd, env);
  const scope = params.scope ?? "project";
  if (isSessionPlanReadonlyActive(ctx, env)) {
    return textResult("[workflow_draft] [guard-plan-readonly] Blocked workflow_draft(save) while Plan mode is active.", { ok: false }, true);
  }
  const readonlyModeEnabled = isEffectiveSessionReadonly(ctx, env);

  // Validate name, byte cap, guardrails, symlink chain, overwrite & TWL syntax BEFORE prompting user.
  const preflight = preflightWorkflowSave({
    name: params.name,
    twlContent: params.twlContent,
    scope,
    cwd: ctx.cwd,
    teaHome,
    overwrite: params.overwrite,
    guardrails: effective.guardrails,
    readonlyModeEnabled,
  });
  if (!preflight.ok) return textResult(`[workflow_draft] ${preflight.error}`, { ok: false }, true);

  const validated = await validateTwlTextAsync(params.twlContent, ctx.cwd, env, signal);
  if (!validated.ok) return textResult(`[workflow_draft] Workflow failed TWL validation:\n${validated.error}`, { ok: false }, true);

  if (ctx.hasUI) {
    const ok = await ctx.ui.confirm(
      "Save workflow definition?",
      `Write validated TWL workflow "${params.name}" to:\n${preflight.targetPath}${params.overwrite ? "\n(overwrites existing file)" : ""}`,
      { blockedKind: "permission", signal: signal ?? ctx.signal },
    );
    if (!ok) return textResult("[workflow_draft] Save cancelled by user.", { ok: false, cancelled: true }, true);
  } else {
    if (params.confirmed !== true) {
      return textResult("[workflow_draft] Headless save requires explicit confirmed=true after user approval.", { ok: false }, true);
    }
    if (scope === "project" && verifyProjectTrust(teaHome, ctx.cwd).status !== "trusted") {
      return textResult("[workflow_draft] Project workflow save blocked in non-TUI mode until project is trusted (tea trust approve).", { ok: false }, true);
    }
  }

  const saved = saveWorkflowDefinition({
    name: params.name,
    twlContent: params.twlContent,
    scope,
    cwd: ctx.cwd,
    teaHome,
    overwrite: params.overwrite,
    guardrails: effective.guardrails,
    readonlyModeEnabled,
    env,
    skipValidation: true,
  });
  if (!saved.ok) {
    return textResult(`[workflow_draft] ${saved.error}`, { ok: false }, true);
  }
  return textResult(
    `Saved workflow "${params.name}" to ${saved.filePath}.\nRun it anytime with: /wf run ${params.name}`,
    { ok: true, filePath: saved.filePath, scope },
  );
}

async function ensureActiveAttemptForNode(
  runPath: string,
  snap: WorkflowRunSnapshot,
  requestedNodeId: string | undefined,
  repoRoot: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<{ ok: true; snap: WorkflowRunSnapshot; attemptId: string; nodeId: string } | { ok: false; error: string }> {
  const existing = requestedNodeId
    ? snap.activeAttempts.find((a) => a.nodeId === requestedNodeId)
    : snap.activeAttempts[0];
  if (existing) return { ok: true, snap, attemptId: existing.attemptId, nodeId: existing.nodeId };

  const readyNode = requestedNodeId
    ? snap.readyNodes.find((n) => n.nodeId === requestedNodeId)
    : (snap.readyNodes.length === 1 ? snap.readyNodes[0] : undefined);
  if (!readyNode) {
    const readyList = snap.readyNodes.map((n) => n.nodeId).join(", ") || "none";
    return {
      ok: false,
      error: requestedNodeId
        ? `Node "${requestedNodeId}" is neither active nor ready (ready: ${readyList}).`
        : `No active attempt and ambiguous/missing ready node (ready: ${readyList}). Pass nodeId.`,
    };
  }
  const beginRes = await runTwlCommandAsync(
    ["begin", `--run=${runPath}`, `--node=${readyNode.nodeId}`, `--revision=${snap.revision}`, "--json"],
    { cwd: repoRoot, env, signal },
  );
  if (!beginRes.ok) return { ok: false, error: beginRes.error ?? "tea-workflow begin failed." };
  const refreshed = readWorkflowRunSnapshot(runPath);
  const begun = refreshed?.activeAttempts.find((a) => a.nodeId === readyNode.nodeId);
  if (!refreshed || !begun) return { ok: false, error: "Failed to read newly begun attempt from run.json." };
  return { ok: true, snap: refreshed, attemptId: begun.attemptId, nodeId: begun.nodeId };
}

function chooseDelegatedAgent(
  requestedAgent: string | undefined,
  nodeSkill: string | undefined,
  byName: ReadonlyMap<string, unknown>,
): string | undefined {
  const explicit = requestedAgent?.trim();
  if (explicit) return explicit;
  if (nodeSkill && byName.has(nodeSkill)) return nodeSkill;
  return byName.has("code-reviewer") ? "code-reviewer" : undefined;
}

function buildDelegatedExecutionIdentity(
  agentName: string | undefined,
  modelRef: string,
): { body: string; payload: Record<string, unknown> } {
  const providerPart = modelRef.includes("/") ? modelRef.split("/")[0] : undefined;
  const body = `tea-subagent:${agentName ?? "default"}:${modelRef}`;
  return {
    body,
    payload: {
      body,
      mode: "delegated",
      ...(providerPart ? { provider: providerPart } : {}),
      model: modelRef,
      invocation_ref: `subagent:${randomUUID().slice(0, 8)}`,
      source: "tea-subagent",
    },
  };
}

function buildDelegatedPrompt(basePrompt: string, readonly: boolean, writeScope: readonly string[]): string {
  if (readonly) return `${basePrompt}\n\nConstraint: This workflow node is read-only. Do NOT modify files.`;
  if (writeScope.length > 0) return `${basePrompt}\n\nWorkflow declared commit-time write_scope: ${writeScope.join(", ")}`;
  return basePrompt;
}

type BoundDelegatedAttempt =
  | { ok: false; error: string }
  | {
      ok: true;
      teaHome: string;
      attempt: WorkflowRunSnapshot["activeAttempts"][number];
      request: Omit<SubagentRequest, "modelRuntime">;
      executionBody: string;
    };

type DelegatedTargetSpec = {
  nodeId: string;
  skill?: string;
  readonly: boolean;
};

function resolveDelegatedTargetBeforeBegin(
  snap: WorkflowRunSnapshot,
  requestedNodeId: string | undefined,
): { ok: true; target: DelegatedTargetSpec } | { ok: false; error: string } {
  const existing = requestedNodeId
    ? snap.activeAttempts.find((a) => a.nodeId === requestedNodeId)
    : snap.activeAttempts[0];
  if (existing) {
    if (existing.executionMode !== "delegated") {
      return { ok: false, error: `Node "${existing.nodeId}" is not a delegated node.` };
    }
    if (existing.status === "bound") {
      return { ok: false, error: `Attempt "${existing.attemptId}" is already bound to "${existing.executor ?? "unknown"}".` };
    }
    return { ok: true, target: { nodeId: existing.nodeId, skill: existing.skill, readonly: existing.readonly } };
  }
  const ready = requestedNodeId
    ? snap.readyNodes.find((n) => n.nodeId === requestedNodeId)
    : (snap.readyNodes.length === 1 ? snap.readyNodes[0] : undefined);
  if (!ready) {
    const readyList = snap.readyNodes.map((n) => n.nodeId).join(", ") || "none";
    return { ok: false, error: `No active or ready delegated node found (ready: ${readyList}). Pass nodeId.` };
  }
  if (ready.executionMode !== "delegated") {
    return { ok: false, error: `Node "${ready.nodeId}" is not a delegated node.` };
  }
  return { ok: true, target: { nodeId: ready.nodeId, skill: ready.skill, readonly: ready.readonly } };
}

async function prepareAndBindDelegatedAttempt(
  params: { nodeId?: string; agent?: string; prompt: string; skills?: string[] },
  runPath: string,
  snap: WorkflowRunSnapshot,
  repoRoot: string,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  observer: WorkflowObserverController,
  signal?: AbortSignal,
): Promise<BoundDelegatedAttempt> {
  // Validate delegated mode and prepare subagent request BEFORE mutating run.json via begin.
  const targetRes = resolveDelegatedTargetBeforeBegin(snap, params.nodeId);
  if (!targetRes.ok) return targetRes;

  const { teaHome, effective, mounted } = loadSubagentRuntimeContext(ctx.cwd, env);
  const chosenAgent = chooseDelegatedAgent(params.agent, targetRes.target.skill, mounted.byName);
  const grantedSkills = [...new Set([...(targetRes.target.skill ? [targetRes.target.skill] : []), ...(params.skills ?? [])])];
  const prepared = prepareSubagentRequest({
    task: { agent: chosenAgent, prompt: params.prompt, skills: grantedSkills },
    mode: targetRes.target.readonly ? "parallel-readonly" : "configured",
    teaHome,
    effective,
    mounted,
    readonlyModeEnabled: targetRes.target.readonly ? true : isEffectiveSessionReadonly(ctx, env),
    signal,
    ctx,
  });
  if (!prepared.ok) return { ok: false, error: prepared.error };

  const ensured = await ensureActiveAttemptForNode(runPath, snap, targetRes.target.nodeId, repoRoot, env, signal);
  if (!ensured.ok) return { ok: false, error: ensured.error };
  const attempt = ensured.snap.activeAttempts.find((a) => a.attemptId === ensured.attemptId);
  if (!attempt || attempt.executionMode !== "delegated" || attempt.status === "bound") {
    observer.refreshRun(ctx, { notifyOnTerminal: false, force: true });
    return { ok: false, error: `Attempt "${ensured.attemptId}" cannot be bound for delegated execution.` };
  }

  const modelRef = formatModelRef(prepared.request.model) ?? formatModelRef(ctx.model) ?? "session";
  const identity = buildDelegatedExecutionIdentity(prepared.request.agentName, modelRef);
  // Bind BEFORE executing subagent so distinct_from/revision errors fail fast without wasting turns.
  const bindRes = await runTwlCommandAsync(
    [
      "bind",
      `--run=${runPath}`,
      `--attempt=${attempt.attemptId}`,
      `--execution=${JSON.stringify(identity.payload)}`,
      `--revision=${ensured.snap.revision}`,
      "--json",
    ],
    { cwd: repoRoot, env, signal },
  );
  if (!bindRes.ok) {
    observer.refreshRun(ctx, { notifyOnTerminal: false, force: true });
    return { ok: false, error: `Pre-execution bind failed: ${bindRes.error}` };
  }
  return { ok: true, teaHome, attempt, request: prepared.request, executionBody: identity.body };
}

async function handleDispatchDelegated(
  pi: ExtensionAPI,
  params: { nodeId?: string; agent?: string; prompt?: string; skills?: string[] },
  runPath: string,
  snap: WorkflowRunSnapshot,
  repoRoot: string,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  runtimeCache: SessionModelRuntimeCache,
  observer: WorkflowObserverController,
  signal?: AbortSignal,
  overrides?: { streamFn?: SubagentRequest["streamFn"]; modelRuntime?: ModelRuntime },
  foregroundTracker?: ForegroundSubagentTracker,
) {
  if (!params.prompt?.trim()) {
    return textResult("[workflow_step] dispatch_delegated requires a non-empty prompt.", { mutated: false }, true);
  }
  const scope = foregroundTracker?.createScopedSignal(signal);
  const effectiveSignal = scope?.signal ?? signal;
  let bound;
  try {
    bound = await prepareAndBindDelegatedAttempt({ ...params, prompt: params.prompt }, runPath, snap, repoRoot, ctx, env, observer, effectiveSignal);
  } catch (err) {
    scope?.dispose();
    throw err;
  }
  if (!bound.ok) { scope?.dispose(); return textResult(`[workflow_step] ${bound.error}`, { mutated: false }, true); }
  if (scope?.isCurrent() ?? true) observer.refreshRun(ctx, { notifyOnTerminal: false, force: true });

  const { attempt, request, executionBody, teaHome } = bound;
  const modelRuntime = overrides?.modelRuntime ?? (await runtimeCache.get(teaHome).catch(() => undefined));
  const tracked = foregroundTracker ? trackSingleSubagentActivity(foregroundTracker, request, `wf:${attempt.nodeId}`) : undefined;
  let subResult;
  try {
    subResult = await runSubagent({
      ...request,
      signal: effectiveSignal,
      prompt: buildDelegatedPrompt(params.prompt, attempt.readonly, attempt.writeScope),
      activeWorkflowRunPaths: Array.from(new Set([...(request.activeWorkflowRunPaths ?? []), runPath])),
      modelRuntime,
      ...(tracked ? { onActivity: tracked.onActivity } : {}),
      ...(overrides?.streamFn ? { streamFn: overrides.streamFn } : {}),
    });
  } finally {
    scope?.dispose();
    tracked?.handle.finish();
  }
  if (scope?.isCurrent() ?? true) {
    recordSubagentUsage(pi, subResult, "subagent");
    observer.refreshRun(ctx, { notifyOnTerminal: false, force: true });
  }

  const outputText = [
    `Delegated attempt ${attempt.attemptId} (${attempt.nodeId}) bound to ${executionBody} -> ${subResult.status}`,
    subResult.error ? `Error: ${subResult.error}` : "",
    subResult.summary,
  ].filter(Boolean).join("\n\n");
  return textResult(
    outputText,
    {
      attemptId: attempt.attemptId,
      nodeId: attempt.nodeId,
      boundExecutionBody: executionBody,
      status: subResult.status,
      capability: subResult.capability,
      mutated: Boolean(subResult.mutated),
    },
    subResult.status !== "completed",
  );
}

async function handleCompleteAction(
  params: {
    nodeId?: string;
    outcome?: "ok" | "needs_decision" | "failed";
    outputs?: Record<string, string>;
    facts?: Record<string, unknown>;
    decisionPrompt?: string;
  },
  runPath: string,
  snap: WorkflowRunSnapshot,
  repoRoot: string,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  observer: WorkflowObserverController,
  signal?: AbortSignal,
) {
  const attempt = params.nodeId
    ? snap.activeAttempts.find((a) => a.nodeId === params.nodeId)
    : snap.activeAttempts[0];
  if (!attempt) {
    return textResult("[workflow_step] No active attempt to complete. Call workflow_step(action=\"begin\") first.", { mutated: false }, true);
  }
  if (attempt.executionMode === "delegated" && attempt.status !== "bound") {
    return textResult(
      `[workflow_step] Delegated attempt "${attempt.attemptId}" is not bound. Run workflow_step(action="dispatch_delegated") first.`,
      { mutated: false },
      true,
    );
  }
  const outcome = params.outcome ?? "ok";
  const payload: Record<string, unknown> = { outcome };
  if (params.outputs && Object.keys(params.outputs).length > 0) payload.outputs = params.outputs;
  if (params.facts && Object.keys(params.facts).length > 0) payload.facts = params.facts;
  if (params.decisionPrompt) payload.decision_prompt = params.decisionPrompt;

  const res = await runTwlCommandAsync(
    [
      "complete",
      `--run=${runPath}`,
      `--attempt=${attempt.attemptId}`,
      `--revision=${snap.revision}`,
      `--result=${JSON.stringify(payload)}`,
      "--begin-next",
      "--json",
    ],
    { cwd: repoRoot, env, signal },
  );
  const refreshed = observer.refreshRun(ctx, { notifyOnTerminal: true, force: true });
  if (!res.ok) {
    return textResult(`[workflow_step] complete failed: ${res.error}`, { mutated: false }, true);
  }
  const summary = refreshed ? formatWorkflowStatusReport(refreshed) : JSON.stringify(res.data ?? {});
  return textResult(`Completed ${attempt.attemptId} (${outcome}).\n\n${summary}`, {
    mutated: false,
    revision: refreshed?.revision,
    status: refreshed?.status,
    finishReached: refreshed?.finishReached,
  });
}

async function executeWorkflowStepTool(
  pi: ExtensionAPI,
  params: {
    action: "status" | "begin" | "dispatch_delegated" | "complete" | "finish";
    nodeId?: string;
    agent?: string;
    prompt?: string;
    skills?: string[];
    outcome?: "ok" | "needs_decision" | "failed";
    outputs?: Record<string, string>;
    facts?: Record<string, unknown>;
    decisionPrompt?: string;
  },
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  runtimeCache: SessionModelRuntimeCache,
  observer: WorkflowObserverController,
  signal?: AbortSignal,
  overrides?: { streamFn?: SubagentRequest["streamFn"]; modelRuntime?: ModelRuntime },
  foregroundTracker?: ForegroundSubagentTracker,
) {
  if (!observer.isEnabled(ctx.cwd)) {
    return textResult("[workflow_step] Bundled tea-workflow is disabled.", { mutated: false }, true);
  }
  const runPath = resolveActiveRunPath(ctx, observer);
  if (!runPath) {
    return textResult("[workflow_step] No active workflow run in this session. Start one with /wf run <name> or /wf attach <run.json>.", { mutated: false }, true);
  }
  const snap = readWorkflowRunSnapshot(runPath);
  if (!snap) {
    return textResult(`[workflow_step] Unable to read valid twl.run.v1 snapshot at: ${runPath}`, { mutated: false }, true);
  }
  if (params.action === "status") {
    return textResult(formatWorkflowStatusReport(snap), { mutated: false, status: snap.status, revision: snap.revision });
  }
  const { effective } = resolveEffectiveConfigCached(resolveTeaHome(env), ctx.cwd, env);
  if (isEffectiveSessionReadonly(ctx, env) || effective.guardrails.readonly) {
    return textResult(
      `[guard-readonly] Blocked workflow_step(action="${params.action}") while read-only or plan mode is enabled. Run /readonly off or exit /plan first.`,
      { mutated: false },
      true,
    );
  }
  const repoRoot = resolveVerifiedWorkflowRepoRoot(snap.repoRoot, runPath, ctx.cwd);
  if (params.action === "begin") {
    const begun = await ensureActiveAttemptForNode(runPath, snap, params.nodeId, repoRoot, env, signal);
    if (!begun.ok) return textResult(`[workflow_step] ${begun.error}`, { mutated: false }, true);
    observer.refreshRun(ctx, { notifyOnTerminal: false, force: true });
    return textResult(`Begun ${begun.attemptId} on node "${begun.nodeId}" (revision ${begun.snap.revision}).`, {
      mutated: false,
      attemptId: begun.attemptId,
      nodeId: begun.nodeId,
      revision: begun.snap.revision,
    });
  }
  if (params.action === "dispatch_delegated") {
    return await handleDispatchDelegated(pi, params, runPath, snap, repoRoot, ctx, env, runtimeCache, observer, signal, overrides, foregroundTracker);
  }
  if (params.action === "complete") {
    return await handleCompleteAction(params, runPath, snap, repoRoot, ctx, env, observer, signal);
  }
  const finishRes = await runTwlCommandAsync(
    ["finish", `--run=${runPath}`, `--revision=${snap.revision}`, "--json"],
    { cwd: repoRoot, env, signal },
  );
  const after = observer.refreshRun(ctx, { notifyOnTerminal: true, force: true });
  if (!finishRes.ok) return textResult(`[workflow_step] finish failed: ${finishRes.error}`, { mutated: false }, true);
  return textResult(`Workflow "${snap.workflowId}" (${snap.runId}) completed cleanly.`, {
    mutated: false,
    status: after?.status ?? "completed",
  });
}

export function registerWorkflowTools(
  pi: ExtensionAPI,
  observer: WorkflowObserverController,
  env: NodeJS.ProcessEnv = process.env,
  overrides?: { streamFn?: SubagentRequest["streamFn"]; modelRuntime?: ModelRuntime },
  foregroundTracker?: ForegroundSubagentTracker,
): { clearRuntimeCache: () => void } {
  const runtimeCache = new SessionModelRuntimeCache();

  pi.registerTool({
    name: "workflow_draft",
    label: "Workflow Draft",
    description:
      "Validate or save a single-file declarative TWL (.twl) workflow definition. Always call action='validate' first, present the preview card to the user, and call action='save' only after user confirmation.",
    parameters: WorkflowDraftParams,
    executionMode: "sequential",
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (!observer.isEnabled(ctx.cwd)) {
        return textResult("[workflow_draft] Bundled tea-workflow is disabled.", { ok: false }, true);
      }
      if (params.action === "validate") return await handleWorkflowDraftValidate(params, ctx, env, signal);
      return await handleWorkflowDraftSave(params, ctx, env, signal);
    },
  });

  pi.registerTool({
    name: "workflow_step",
    label: "Workflow Step",
    description:
      "Drive the active TWL workflow run safely (status, begin, dispatch_delegated with unforgeable subagent bind, complete, finish) without hand-tracking --revision or editing run.json.",
    parameters: WorkflowStepParams,
    executionMode: "sequential",
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      return await executeWorkflowStepTool(pi, params, ctx, env, runtimeCache, observer, signal, overrides, foregroundTracker);
    },
  });

  return { clearRuntimeCache: () => runtimeCache.clear() };
}
