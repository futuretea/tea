import { dirname, isAbsolute, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import { verifyProjectTrust } from "../../core/trust-ledger.js";
import { sanitizeCardText } from "../../core/guard/terminal-sanitize.js";
import { tokenizeWorkflowRunArgs } from "../../core/workflow/launch-plan.js";
import { buildWorkflowRunKickoffPrompt } from "../../core/workflow/preview-render.js";
import {
  type WorkflowRunSnapshot,
  discoverActiveWorkflowRuns,
  readWorkflowRunSnapshot,
} from "../../core/workflow/run-snapshot.js";
import {
  resolveVerifiedWorkflowRepoRoot,
  runTwlCommandAsync,
  writeRunEvidenceNoteNoSymlink,
} from "../../core/workflow/twl-cli.js";
import { type WorkflowObserverController, readSessionWorkflowRunPath } from "./active-run-state.js";
import { checkWorkflowMutationGuard, launchWorkflowFromCommand } from "./workflow-launch.js";

function sanitizeSingleLine(text: string): string {
  return sanitizeCardText(text).replace(/\n+/g, " ");
}

function notifySafe(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error"): void {
  ctx.ui.notify(sanitizeCardText(message), level);
}

function resolveTrackedOrPinnedRunPath(ctx: ExtensionContext, observer: WorkflowObserverController): string | null {
  return observer.getTrackedPath() ?? readSessionWorkflowRunPath(ctx).runPath;
}

function isWorkflowMutationBlockedByReadonly(
  actionLabel: string,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
): boolean {
  const guard = checkWorkflowMutationGuard(actionLabel, ctx, env);
  if (guard.blocked) {
    notifySafe(ctx, guard.reason, "warning");
    return true;
  }
  return false;
}

async function maybeAutoBeginSoleCoordinator(
  runPath: string,
  snap: WorkflowRunSnapshot,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<WorkflowRunSnapshot> {
  if (snap.activeAttempts.length > 0 || snap.readyNodes.length !== 1) return snap;
  const sole = snap.readyNodes[0];
  if (!sole || sole.executionMode !== "coordinator") return snap;
  const res = await runTwlCommandAsync(
    ["begin", `--run=${runPath}`, `--node=${sole.nodeId}`, `--revision=${snap.revision}`, "--json"],
    { cwd, env },
  );
  if (!res.ok) return snap;
  return readWorkflowRunSnapshot(runPath) ?? snap;
}

export async function handleWorkflowRunSubcommand(
  pi: ExtensionAPI,
  rawRest: string,
  ctx: ExtensionContext,
  observer: WorkflowObserverController,
  env: NodeJS.ProcessEnv,
  options?: { preferLaunchSheet?: boolean },
): Promise<void> {
  await launchWorkflowFromCommand({
    pi,
    rawRest,
    ctx,
    observer,
    env,
    preferLaunchSheet: options?.preferLaunchSheet,
  });
}

export async function handleWorkflowAnswerSubcommand(
  pi: ExtensionAPI,
  answerText: string,
  ctx: ExtensionContext,
  observer: WorkflowObserverController,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  if (isWorkflowMutationBlockedByReadonly("answer a workflow decision", ctx, env)) return true;
  const runPath = resolveTrackedOrPinnedRunPath(ctx, observer);
  const snap = runPath ? readWorkflowRunSnapshot(runPath) : null;
  if (!runPath || !snap) {
    notifySafe(ctx, "No active workflow run tracked. Use /wf status or /wf attach <run.json>.", "warning");
    return true;
  }
  const pending = snap.pendingDecisions[0];
  if (!pending) {
    notifySafe(ctx, "Current workflow run has no pending decision.", "info");
    return true;
  }
  let text = answerText.trim();
  if (!text && ctx.hasUI) {
    const safeId = sanitizeSingleLine(pending.id);
    const safeNodeId = sanitizeSingleLine(pending.nodeId);
    const safePrompt = sanitizeSingleLine(pending.promptPreview);
    const title = safePrompt ? `Decision (${safeId} on ${safeNodeId}): ${safePrompt}` : `Decision (${safeId} on ${safeNodeId})`;
    const prompted = await ctx.ui.input(title, "Enter your decision", {
      signal: ctx.signal,
    });
    if (prompted === undefined) return false;
    text = prompted.trim();
  }
  if (!text) {
    notifySafe(ctx, "Usage: /wf answer <decision text>", "warning");
    return true;
  }

  const repoRoot = resolveVerifiedWorkflowRepoRoot(snap.repoRoot, runPath, ctx.cwd);
  const res = await runTwlCommandAsync(
    [
      "answer",
      `--run=${runPath}`,
      `--decision=${pending.id}`,
      `--payload=${JSON.stringify(text)}`,
      `--revision=${snap.revision}`,
      "--json",
    ],
    { cwd: repoRoot, env },
  );
  if (!res.ok) {
    notifySafe(ctx, `Failed to answer decision: ${res.error}`, "error");
    return true;
  }

  let updated = readWorkflowRunSnapshot(runPath);
  if (updated) {
    updated = await maybeAutoBeginSoleCoordinator(runPath, updated, repoRoot, env);
  }
  const refreshed = observer.refreshRun(ctx, { notifyOnTerminal: true, force: true }) ?? updated;
  if (!refreshed) return true;

  const runDirRel = `${refreshed.runsDir}/${refreshed.workflowId}/${refreshed.runId}`;
  pi.sendUserMessage(
    buildWorkflowRunKickoffPrompt({
      workflowId: refreshed.workflowId,
      runPath: refreshed.runPath,
      snapshot: refreshed,
      runDirRel,
      envelopeSummary: `Decision ${pending.id} answered: ${text}`,
    }),
    { deliverAs: "followUp" },
  );
  return true;
}

async function resolveAmendArgs(
  rawRest: string,
  ctx: ExtensionContext,
): Promise<{ status: "ok"; addPath: string; reason: string } | { status: "cancelled" } | { status: "missing" }> {
  const tokens = tokenizeWorkflowRunArgs(rawRest).map((t) => t.value);
  let addPath = tokens[0]?.trim() ?? "";
  let reason = tokens.slice(1).join(" ").trim();
  if (!addPath && ctx.hasUI) {
    const promptedPath = await ctx.ui.input("Expand write scope (repo-relative path)", "e.g. src/auth or tests", {
      signal: ctx.signal,
    });
    if (promptedPath === undefined) return { status: "cancelled" };
    addPath = promptedPath.trim();
  }
  if (addPath && !reason && ctx.hasUI) {
    const promptedReason = await ctx.ui.input(`Reason for adding "${addPath}"`, "e.g. Need to update related unit tests", {
      signal: ctx.signal,
    });
    if (promptedReason === undefined) return { status: "cancelled" };
    reason = promptedReason.trim();
  }
  return addPath && reason ? { status: "ok", addPath, reason } : { status: "missing" };
}

export async function handleWorkflowAmendSubcommand(
  rawRest: string,
  ctx: ExtensionContext,
  observer: WorkflowObserverController,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  if (isWorkflowMutationBlockedByReadonly("amend workflow scope", ctx, env)) return true;
  const runPath = resolveTrackedOrPinnedRunPath(ctx, observer);
  const snap = runPath ? readWorkflowRunSnapshot(runPath) : null;
  if (!runPath || !snap) {
    notifySafe(ctx, "No active workflow run tracked.", "warning");
    return true;
  }
  const amendArgs = await resolveAmendArgs(rawRest, ctx);
  if (amendArgs.status === "cancelled") return false;
  if (amendArgs.status === "missing") {
    notifySafe(ctx, 'Usage: /wf amend <repo-rel-path> "<reason>"', "warning");
    return true;
  }
  const { addPath, reason } = amendArgs;
  if (ctx.hasUI) {
    const ok = await ctx.ui.confirm(
      "Expand workflow write scope?",
      `Add "${sanitizeSingleLine(addPath)}" to run "${sanitizeSingleLine(snap.runId)}"?\nReason: ${sanitizeSingleLine(reason)}`,
      { blockedKind: "permission", signal: ctx.signal },
    );
    if (!ok) return false;
  }
  const { effective } = resolveEffectiveConfigCached(resolveTeaHome(env), ctx.cwd, env);
  const repoRoot = resolveVerifiedWorkflowRepoRoot(snap.repoRoot, runPath, ctx.cwd);
  const note = writeRunEvidenceNoteNoSymlink({
    repoRoot,
    runDir: dirname(snap.runPath),
    prefix: "amend",
    content: `# Scope Amendment\n\n- Added scope: \`${addPath}\`\n- Reason: ${reason}`,
    guardrails: effective.guardrails,
  });
  if (!note.ok) {
    notifySafe(ctx, note.error, "error");
    return true;
  }

  const res = await runTwlCommandAsync(
    [
      "amend",
      `--run=${runPath}`,
      `--add-scope=${addPath}`,
      `--source-ref=${note.relPath}`,
      `--revision=${snap.revision}`,
      "--json",
    ],
    { cwd: repoRoot, env },
  );
  if (!res.ok) {
    note.cleanup();
    notifySafe(ctx, `Failed to amend workflow scope: ${res.error}`, "error");
    return true;
  }
  observer.refreshRun(ctx, { notifyOnTerminal: false, force: true });
  notifySafe(ctx, `Expanded workflow "${sanitizeSingleLine(snap.workflowId)}" scope with "${sanitizeSingleLine(addPath)}".`, "info");
  return true;
}

export async function handleWorkflowStopSubcommand(
  reasonArg: string,
  ctx: ExtensionContext,
  observer: WorkflowObserverController,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  if (isWorkflowMutationBlockedByReadonly("stop a workflow run", ctx, env)) return true;
  const runPath = resolveTrackedOrPinnedRunPath(ctx, observer);
  const snap = runPath ? readWorkflowRunSnapshot(runPath) : null;
  if (!runPath || !snap) {
    notifySafe(ctx, "No active workflow run tracked.", "warning");
    return true;
  }
  const reason = reasonArg.trim() || "Stopped by user via /wf stop.";
  if (ctx.hasUI) {
    const ok = await ctx.ui.confirm(
      "Stop workflow run?",
      `Stop "${sanitizeSingleLine(snap.workflowId)}" (${sanitizeSingleLine(snap.runId)})?\nReason: ${sanitizeSingleLine(reason)}`,
      { blockedKind: "permission", signal: ctx.signal },
    );
    if (!ok) return false;
  }

  const { effective } = resolveEffectiveConfigCached(resolveTeaHome(env), ctx.cwd, env);
  const repoRoot = resolveVerifiedWorkflowRepoRoot(snap.repoRoot, runPath, ctx.cwd);
  const note = writeRunEvidenceNoteNoSymlink({
    repoRoot,
    runDir: dirname(snap.runPath),
    prefix: "stop-reason",
    content: `# Workflow Stopped\n\nReason: ${reason}`,
    guardrails: effective.guardrails,
  });
  if (!note.ok) {
    notifySafe(ctx, note.error, "error");
    return true;
  }

  const res = await runTwlCommandAsync(
    ["stop", `--run=${runPath}`, `--reason-ref=${note.relPath}`, `--revision=${snap.revision}`, "--json"],
    { cwd: repoRoot, env },
  );
  if (!res.ok) {
    note.cleanup();
    notifySafe(ctx, `Failed to stop workflow: ${res.error}`, "error");
    return true;
  }
  observer.refreshRun(ctx, { notifyOnTerminal: true, force: true });
  return true;
}

const RESUME_RECOVER_OPTION = "Recover interrupted attempt(s) & resume";
const RESUME_WITHOUT_RECOVER_OPTION = "Resume without recovering";
const RESUME_CANCEL_OPTION = "Cancel";

async function recoverActiveAttempts(
  runPath: string,
  snap: WorkflowRunSnapshot,
  repoRoot: string,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
): Promise<{ ok: true; snap: WorkflowRunSnapshot } | { ok: false; cancelled?: boolean }> {
  if (snap.activeAttempts.length === 0) return { ok: true, snap };
  if (ctx.hasUI) {
    const attemptList = snap.activeAttempts.map((a) => sanitizeSingleLine(a.attemptId)).join(", ");
    const choice = await ctx.ui.select(
      `Active attempt(s) found (${attemptList}). How would you like to resume?`,
      [RESUME_RECOVER_OPTION, RESUME_WITHOUT_RECOVER_OPTION, RESUME_CANCEL_OPTION],
      { signal: ctx.signal },
    );
    if (!choice || choice === RESUME_CANCEL_OPTION || ctx.signal?.aborted) {
      return { ok: false, cancelled: true };
    }
    if (choice === RESUME_WITHOUT_RECOVER_OPTION) return { ok: true, snap };
  }

  let current = snap;
  for (const att of snap.activeAttempts) {
    const recRes = await runTwlCommandAsync(
      [
        "recover",
        `--run=${runPath}`,
        `--attempt=${att.attemptId}`,
        "--reason=interrupted",
        `--revision=${current.revision}`,
        "--json",
      ],
      { cwd: repoRoot, env },
    );
    if (!recRes.ok) {
      notifySafe(ctx, `Failed to recover attempt "${sanitizeSingleLine(att.attemptId)}": ${recRes.error}`, "error");
      return { ok: false };
    }
    current = readWorkflowRunSnapshot(runPath) ?? current;
  }
  return { ok: true, snap: current };
}

export async function handleWorkflowResumeSubcommand(
  pi: ExtensionAPI,
  rawTarget: string,
  ctx: ExtensionContext,
  observer: WorkflowObserverController,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  if (isWorkflowMutationBlockedByReadonly("resume a workflow run", ctx, env)) return true;
  const teaHome = resolveTeaHome(env);
  if (!ctx.hasUI && verifyProjectTrust(teaHome, ctx.cwd).status !== "trusted") {
    notifySafe(ctx, "Workflow resume blocked in non-TUI mode until project is trusted (run 'tea trust approve').", "error");
    return true;
  }
  const cleaned = rawTarget.trim().replace(/^["']|["']$/g, "");
  const runPath = cleaned
    ? (isAbsolute(cleaned) ? resolve(cleaned) : resolve(ctx.cwd, cleaned))
    : (resolveTrackedOrPinnedRunPath(ctx, observer) ?? discoverActiveWorkflowRuns(ctx.cwd, { maxRuns: 50 })[0]?.runPath ?? "");
  const initialSnap = runPath ? readWorkflowRunSnapshot(runPath) : null;
  if (!runPath || !initialSnap) {
    notifySafe(ctx, "No resumable active TWL workflow run found.", "info");
    return true;
  }
  if (initialSnap.status !== "active") {
    notifySafe(
      ctx,
      `Workflow "${sanitizeSingleLine(initialSnap.workflowId)}" (${sanitizeSingleLine(initialSnap.runId)}) is "${initialSnap.status}" and cannot be resumed.`,
      "warning",
    );
    return true;
  }

  const repoRoot = resolveVerifiedWorkflowRepoRoot(initialSnap.repoRoot, runPath, ctx.cwd);
  const recovered = await recoverActiveAttempts(runPath, initialSnap, repoRoot, ctx, env);
  if (!recovered.ok) return !recovered.cancelled;
  if (ctx.signal?.aborted) return false;
  const snap = await maybeAutoBeginSoleCoordinator(runPath, recovered.snap, repoRoot, env);
  const pinned = observer.pinRun(ctx, runPath, false) ?? snap;
  const runDirRel = `${pinned.runsDir}/${pinned.workflowId}/${pinned.runId}`;
  pi.sendUserMessage(
    buildWorkflowRunKickoffPrompt({ workflowId: pinned.workflowId, runPath: pinned.runPath, snapshot: pinned, runDirRel }),
    { deliverAs: "followUp" },
  );
  return true;
}
