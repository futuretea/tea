import type { ExtensionAPI, ExtensionContext, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { SessionModelRuntimeCache } from "../../core/guard/session/usage-bridge.js";
import type { SubagentRequest } from "../../core/subagent-policy.js";
import { validateDelegatedReviewSettlement } from "../../core/workflow/review-grading.js";
import { formatWorkflowStatusReport } from "../../core/workflow/run-render.js";
import { type WorkflowRunSnapshot, readWorkflowRunSnapshot } from "../../core/workflow/run-snapshot.js";
import {
  resolveVerifiedWorkflowRepoRoot,
  runTwlCommandAsync,
} from "../../core/workflow/twl-cli.js";
import type { TeaLensRuntimeHandle } from "../session/lens/index.js";
import type { ForegroundSubagentTracker } from "../subagent/foreground-tracker.js";
import { type WorkflowObserverController, readSessionWorkflowRunPath } from "./active-run-state.js";
import {
  ensureActiveAttemptForNode,
  handleDispatchDelegated,
  workflowTextResult,
} from "./workflow-delegated.js";
import {
  WorkflowDraftParams,
  handleWorkflowDraftSave,
  handleWorkflowDraftValidate,
} from "./workflow-draft-tool.js";
import {
  checkWorkflowMutationGuard,
  handleWorkflowStartToolAction,
} from "./workflow-launch.js";

const WorkflowStepParams = Type.Object({
  action: Type.Union([
    Type.Literal("start"),
    Type.Literal("status"),
    Type.Literal("begin"),
    Type.Literal("dispatch_delegated"),
    Type.Literal("complete"),
    Type.Literal("finish"),
  ]),
  workflow: Type.Optional(Type.String({ description: "Workflow name from catalog for action='start'." })),
  params: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "Request parameters for action='start'." })),
  scope: Type.Optional(Type.Array(Type.String(), { description: "Optional repo-relative write scope paths for action='start'." })),
  confirmed: Type.Optional(Type.Boolean({ description: "Required in headless mode for action='start' after explicit user approval." })),
  nodeId: Type.Optional(Type.String({ description: "Target workflow node ID." })),
  agent: Type.Optional(Type.String({ description: "Mounted subagent role for dispatch_delegated. Read-only nodes cap shell/write at readonly-shell (guarded Bash)." })),
  prompt: Type.Optional(Type.String({ description: "Task prompt for dispatch_delegated." })),
  skills: Type.Optional(Type.Array(Type.String())),
  outcome: Type.Optional(Type.Union([Type.Literal("ok"), Type.Literal("needs_decision"), Type.Literal("failed")])),
  outputs: Type.Optional(Type.Record(Type.String(), Type.String())),
  facts: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  decisionPrompt: Type.Optional(Type.String()),
});

function resolveActiveRunPath(ctx: ExtensionContext, observer: WorkflowObserverController): string | null {
  const tracked = observer.getTrackedPath();
  if (tracked) return tracked;
  return readSessionWorkflowRunPath(ctx).runPath;
}

function buildCompletePayload(
  outcome: "ok" | "needs_decision" | "failed",
  params: { outputs?: Record<string, string>; facts?: Record<string, unknown>; decisionPrompt?: string },
): Record<string, unknown> {
  const payload: Record<string, unknown> = { outcome };
  if (params.outputs && Object.keys(params.outputs).length > 0) payload.outputs = params.outputs;
  if (params.facts && Object.keys(params.facts).length > 0) payload.facts = params.facts;
  if (params.decisionPrompt) payload.decision_prompt = params.decisionPrompt;
  return payload;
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
  delegatedStatuses?: Map<string, string>,
) {
  const attempt = params.nodeId
    ? snap.activeAttempts.find((a) => a.nodeId === params.nodeId)
    : snap.activeAttempts[0];
  if (!attempt) {
    return workflowTextResult("[workflow_step] No active attempt to complete. Call workflow_step(action=\"begin\") first.", { mutated: false }, true);
  }
  if (attempt.executionMode === "delegated" && attempt.status !== "bound") {
    return workflowTextResult(
      `[workflow_step] Delegated attempt "${attempt.attemptId}" is not bound. Run workflow_step(action="dispatch_delegated") first.`,
      { mutated: false },
      true,
    );
  }
  const outcome = params.outcome ?? "ok";
  const attemptKey = `${runPath}::${attempt.attemptId}`;
  const settlementCheck = validateDelegatedReviewSettlement({
    attemptId: attempt.attemptId,
    lastDelegatedStatus: attempt.executionMode === "delegated" ? delegatedStatuses?.get(attemptKey) : undefined,
    outcome,
    facts: params.facts,
  });
  if (!settlementCheck.ok) {
    return workflowTextResult(`[workflow_step] Settlement rejected: ${settlementCheck.reason}`, { mutated: false }, true);
  }
  const payload = buildCompletePayload(outcome, params);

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
    return workflowTextResult(`[workflow_step] complete failed: ${res.error}`, { mutated: false }, true);
  }
  delegatedStatuses?.delete(attemptKey);
  const summary = refreshed ? formatWorkflowStatusReport(refreshed) : JSON.stringify(res.data ?? {});
  return workflowTextResult(`Completed ${attempt.attemptId} (${outcome}).\n\n${summary}`, {
    mutated: false,
    revision: refreshed?.revision,
    status: refreshed?.status,
    finishReached: refreshed?.finishReached,
  });
}

async function executeWorkflowStepTool(
  pi: ExtensionAPI,
  params: {
    action: "start" | "status" | "begin" | "dispatch_delegated" | "complete" | "finish";
    workflow?: string;
    params?: Record<string, unknown>;
    scope?: string[];
    confirmed?: boolean;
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
  delegatedStatuses?: Map<string, string>,
  lensHandle?: TeaLensRuntimeHandle,
) {
  if (!observer.isEnabled(ctx.cwd)) {
    return workflowTextResult("[workflow_step] Bundled tea-workflow is disabled.", { mutated: false }, true);
  }
  if (params.action === "start") {
    return await handleWorkflowStartToolAction({ params, ctx, observer, env, signal });
  }
  const runPath = resolveActiveRunPath(ctx, observer);
  if (!runPath) {
    return workflowTextResult("[workflow_step] No active workflow run in this session. Start one with /wf run <name>, workflow_step(action='start'), or /wf attach <run.json>.", { mutated: false }, true);
  }
  const snap = readWorkflowRunSnapshot(runPath);
  if (!snap) {
    return workflowTextResult(`[workflow_step] Unable to read valid twl.run.v1 snapshot at: ${runPath}`, { mutated: false }, true);
  }
  if (params.action === "status") {
    return workflowTextResult(formatWorkflowStatusReport(snap), { mutated: false, status: snap.status, revision: snap.revision });
  }
  const guard = checkWorkflowMutationGuard(`workflow_step(action="${params.action}")`, ctx, env);
  if (guard.blocked) {
    return workflowTextResult(guard.reason, { mutated: false }, true);
  }
  const repoRoot = resolveVerifiedWorkflowRepoRoot(snap.repoRoot, runPath, ctx.cwd);
  if (params.action === "begin") {
    const begun = await ensureActiveAttemptForNode(runPath, snap, params.nodeId, repoRoot, env, signal);
    if (!begun.ok) return workflowTextResult(`[workflow_step] ${begun.error}`, { mutated: false }, true);
    observer.refreshRun(ctx, { notifyOnTerminal: false, force: true });
    return workflowTextResult(`Begun ${begun.attemptId} on node "${begun.nodeId}" (revision ${begun.snap.revision}).`, {
      mutated: false,
      attemptId: begun.attemptId,
      nodeId: begun.nodeId,
      revision: begun.snap.revision,
    });
  }
  if (params.action === "dispatch_delegated") {
    return await handleDispatchDelegated(pi, params, runPath, snap, repoRoot, ctx, env, runtimeCache, observer, signal, overrides, foregroundTracker, delegatedStatuses, lensHandle);
  }
  if (params.action === "complete") {
    return await handleCompleteAction(params, runPath, snap, repoRoot, ctx, env, observer, signal, delegatedStatuses);
  }
  const finishRes = await runTwlCommandAsync(
    ["finish", `--run=${runPath}`, `--revision=${snap.revision}`, "--json"],
    { cwd: repoRoot, env, signal },
  );
  const after = observer.refreshRun(ctx, { notifyOnTerminal: true, force: true });
  if (!finishRes.ok) return workflowTextResult(`[workflow_step] finish failed: ${finishRes.error}`, { mutated: false }, true);
  return workflowTextResult(`Workflow "${snap.workflowId}" (${snap.runId}) completed cleanly.`, {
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
  lensHandle?: TeaLensRuntimeHandle,
): { clearRuntimeCache: () => void } {
  const runtimeCache = new SessionModelRuntimeCache();
  const delegatedStatuses = new Map<string, string>();

  pi.registerTool({
    name: "workflow_draft",
    label: "Workflow Draft",
    description:
      "Validate or save a single-file declarative TWL (.twl) workflow definition. Always call action='validate' first, present the preview card to the user, and call action='save' only after user confirmation.",
    parameters: WorkflowDraftParams,
    exposure: "model-only",
    executionMode: "sequential",
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (!observer.isEnabled(ctx.cwd)) {
        return workflowTextResult("[workflow_draft] Bundled tea-workflow is disabled.", { ok: false }, true);
      }
      if (params.action === "validate") return await handleWorkflowDraftValidate(params, ctx, env, signal);
      return await handleWorkflowDraftSave(params, ctx, env, signal);
    },
  });

  pi.registerTool({
    name: "workflow_step",
    label: "Workflow Step",
    description:
      "Start or drive a TWL workflow run safely (start with user confirmation, status, begin, dispatch_delegated with unforgeable subagent bind, complete, finish) without hand-tracking --revision or editing run.json.",
    parameters: WorkflowStepParams,
    exposure: "model-only",
    executionMode: "sequential",
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      return await executeWorkflowStepTool(pi, params, ctx, env, runtimeCache, observer, signal, overrides, foregroundTracker, delegatedStatuses, lensHandle);
    },
  });

  return {
    clearRuntimeCache: () => {
      runtimeCache.clear();
      delegatedStatuses.clear();
    },
  };
}
