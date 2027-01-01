import type { ExtensionAPI, ExtensionContext, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { type DiscoveredAgentCard, formatModelRef, resolveGrantedSkills } from "../../core/agent-cards.js";
import type { TeamSubagentRole } from "../../core/config-schema.js";
import { inferTeamSubagentRole } from "../../core/config/routing/team-roles.js";
import { redactHighConfidenceSecrets } from "../../core/guard/secret-redact.js";
import { type SessionModelRuntimeCache, recordSubagentUsage } from "../../core/guard/session/usage-bridge.js";
import { type SubagentRequest, type SubagentResult, formatSubagentPartialBody, runSubagent } from "../../core/subagent-policy.js";
import { type WorkflowRunSnapshot, readWorkflowRunSnapshot } from "../../core/workflow/run-snapshot.js";
import { runTwlCommandAsync } from "../../core/workflow/twl-cli.js";
import { isEffectiveSessionReadonly } from "../plan/plan-state.js";
import type { TeaLensRuntimeHandle } from "../session/lens/index.js";
import { type ForegroundSubagentTracker, trackSingleSubagentActivity } from "../subagent/foreground-tracker.js";
import { recordUnwrappedRouteSubagentHealth } from "../subagent/subagent-overrides.js";
import { loadSubagentRuntimeContext, precomputeSubagentContext, prepareSubagentRequest } from "../subagent/subagent-request.js";
import type { WorkflowObserverController } from "./active-run-state.js";

export function workflowTextResult(text: string, details: Record<string, unknown> = {}, isError = false) {
  return {
    content: [{ type: "text" as const, text }],
    details,
    ...(isError ? { isError: true } : {}),
  };
}

export async function ensureActiveAttemptForNode(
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

export function chooseDelegatedAgent(args: {
  readonly requestedAgent: string | undefined;
  readonly nodeSkill: string | undefined;
  readonly skillRoles: readonly TeamSubagentRole[];
  readonly readonly: boolean;
  readonly agents: readonly DiscoveredAgentCard[];
  readonly byName: ReadonlyMap<string, DiscoveredAgentCard>;
}): string | undefined {
  const explicit = args.requestedAgent?.trim();
  if (explicit) return explicit;
  if (args.nodeSkill && args.byName.has(args.nodeSkill)) return args.nodeSkill;

  const inferredRole = inferTeamSubagentRole({
    skillRoles: args.skillRoles,
    workflowReadonly: args.readonly,
  });
  if (inferredRole) {
    const matchedByRole = args.agents.find(
      (card) => inferTeamSubagentRole({ cardRole: card.teamRole, cardName: card.name }) === inferredRole,
    );
    if (matchedByRole) return matchedByRole.name;
  }

  if (args.readonly && args.byName.has("code-reviewer")) return "code-reviewer";
  if (!args.readonly && args.byName.has("worker")) return "worker";
  return undefined;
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
      source: "tea-subagent",
    },
  };
}

function buildDelegatedPrompt(basePrompt: string, readonly: boolean, writeScope: readonly string[]): string {
  if (readonly) {
    return (
      `${basePrompt}\n\n` +
      `Constraint: This workflow node is read-only. Do NOT modify files.\n` +
      `Evidence requirement: Report concrete findings with file:line references, what commands/checks you ran and observed, and anything you did not verify and why.`
    );
  }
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

function prepareDelegatedSubagentRequest(
  pi: ExtensionAPI,
  params: { agent?: string; prompt: string; skills?: string[] },
  target: DelegatedTargetSpec,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  lensHandle?: TeaLensRuntimeHandle,
) {
  const { teaHome, effective, configErrors, mounted } = loadSubagentRuntimeContext(ctx.cwd, env);
  const precomputed = precomputeSubagentContext(ctx, effective, teaHome, env, lensHandle);
  const grantedSkills = [...new Set([...(target.skill ? [target.skill] : []), ...(params.skills ?? [])])];
  const unifiedSkills = precomputed.getUnifiedSkills();
  const { granted } = resolveGrantedSkills(
    grantedSkills, effective.mounts, ctx.cwd, teaHome, undefined, unifiedSkills.mounts, env, unifiedSkills,
  );
  const skillRoles = granted.map((g) => g.teamRole).filter((role): role is TeamSubagentRole => role !== undefined);
  const chosenAgent = chooseDelegatedAgent({
    requestedAgent: params.agent, nodeSkill: target.skill, skillRoles,
    readonly: target.readonly, agents: mounted.agents, byName: mounted.byName,
  });
  const prepared = prepareSubagentRequest({
    task: { agent: chosenAgent, prompt: params.prompt, skills: grantedSkills },
    mode: target.readonly ? "readonly-ceiling" : "configured",
    workflowReadonly: target.readonly,
    teaHome, effective, configErrors, mounted,
    readonlyModeEnabled: target.readonly ? true : isEffectiveSessionReadonly(ctx, env),
    signal, ctx, pi, env, precomputed, lensHandle,
  });
  return { teaHome, prepared };
}

async function prepareAndBindDelegatedAttempt(
  pi: ExtensionAPI,
  params: { nodeId?: string; agent?: string; prompt: string; skills?: string[] },
  runPath: string,
  snap: WorkflowRunSnapshot,
  repoRoot: string,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  observer: WorkflowObserverController,
  signal?: AbortSignal,
  lensHandle?: TeaLensRuntimeHandle,
): Promise<BoundDelegatedAttempt> {
  // Validate delegated mode and prepare subagent request BEFORE mutating run.json via begin.
  const targetRes = resolveDelegatedTargetBeforeBegin(snap, params.nodeId);
  if (!targetRes.ok) return targetRes;

  const { teaHome, prepared } = prepareDelegatedSubagentRequest(pi, params, targetRes.target, ctx, env, signal, lensHandle);
  if (!prepared.ok) return { ok: false, error: prepared.error };

  const ensured = await ensureActiveAttemptForNode(runPath, snap, targetRes.target.nodeId, repoRoot, env, signal);
  if (!ensured.ok) return { ok: false, error: ensured.error };
  const attempt = ensured.snap.activeAttempts.find((a) => a.attemptId === ensured.attemptId);
  if (!attempt || attempt.executionMode !== "delegated" || attempt.status === "bound") {
    observer.refreshRun(ctx, { notifyOnTerminal: false, force: true });
    return { ok: false, error: `Attempt "${ensured.attemptId}" cannot be bound for delegated execution.` };
  }

  const modelRef =
    prepared.request.virtualModelTarget?.displayRef ??
    formatModelRef(prepared.request.model) ??
    formatModelRef(ctx.model) ??
    "session";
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

function buildDelegatedTrackingCallbacks(
  tracked: ReturnType<typeof trackSingleSubagentActivity> | undefined,
  scope: { isCurrent(): boolean } | undefined,
): Pick<SubagentRequest, "onActivity" | "onLiveController"> {
  if (!tracked) return {};
  return {
    onActivity: tracked.onActivity,
    onLiveController: (ctrl) => {
      if (scope?.isCurrent() ?? true) tracked.handle.attachSteer(ctrl);
    },
  };
}

function formatDelegatedStepResult(
  attempt: WorkflowRunSnapshot["activeAttempts"][number],
  executionBody: string,
  subResult: SubagentResult,
) {
  const redactedSummary = subResult.summary ? redactHighConfidenceSecrets(subResult.summary).text : "";
  const redactedError = subResult.error ? redactHighConfidenceSecrets(subResult.error).text : undefined;
  const formattedBody = formatSubagentPartialBody(subResult.status, redactedSummary, redactedError, {
    turnsUsed: subResult.turnsUsed,
    toolCalls: subResult.toolCalls,
    steps: subResult.steps,
    lastStopReason: subResult.lastStopReason,
    mutated: subResult.mutated,
  });
  const outputText = [
    `Delegated attempt ${attempt.attemptId} (${attempt.nodeId}) bound to ${executionBody} -> ${subResult.status}`,
    formattedBody,
  ].filter(Boolean).join("\n\n");
  return workflowTextResult(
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

export async function handleDispatchDelegated(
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
  delegatedStatuses?: Map<string, string>,
  lensHandle?: TeaLensRuntimeHandle,
) {
  if (!params.prompt?.trim()) {
    return workflowTextResult("[workflow_step] dispatch_delegated requires a non-empty prompt.", { mutated: false }, true);
  }
  const scope = foregroundTracker?.createScopedSignal(signal);
  const effectiveSignal = scope?.signal ?? signal;
  let bound: BoundDelegatedAttempt;
  try {
    bound = await prepareAndBindDelegatedAttempt(pi, { ...params, prompt: params.prompt }, runPath, snap, repoRoot, ctx, env, observer, effectiveSignal, lensHandle);
  } catch (err) {
    scope?.dispose();
    throw err;
  }
  if (!bound.ok) {
    scope?.dispose();
    return workflowTextResult(`[workflow_step] ${bound.error}`, { mutated: false }, true);
  }
  if (scope?.isCurrent() ?? true) observer.refreshRun(ctx, { notifyOnTerminal: false, force: true });

  const { attempt, request, executionBody, teaHome } = bound;
  const modelRuntime = overrides?.modelRuntime ?? (await runtimeCache.get(teaHome).catch(() => undefined));
  const tracked = foregroundTracker ? trackSingleSubagentActivity(foregroundTracker, request, `wf:${attempt.nodeId}`) : undefined;
  let subResult: SubagentResult;
  try {
    subResult = await runSubagent({
      ...request,
      signal: effectiveSignal,
      prompt: buildDelegatedPrompt(params.prompt, attempt.readonly, attempt.writeScope),
      activeWorkflowRunPaths: Array.from(new Set([...(request.activeWorkflowRunPaths ?? []), runPath])),
      modelRuntime,
      ...buildDelegatedTrackingCallbacks(tracked, scope),
      ...(overrides?.streamFn ? { streamFn: overrides.streamFn } : {}),
    });
  } finally {
    scope?.dispose();
    tracked?.handle.finish();
  }
  if (scope?.isCurrent() ?? true) {
    recordUnwrappedRouteSubagentHealth(pi, ctx, request, subResult);
    delegatedStatuses?.set(`${runPath}::${attempt.attemptId}`, subResult.status);
    recordSubagentUsage(pi, subResult, "subagent");
    observer.refreshRun(ctx, { notifyOnTerminal: false, force: true });
  }
  return formatDelegatedStepResult(attempt, executionBody, subResult);
}
