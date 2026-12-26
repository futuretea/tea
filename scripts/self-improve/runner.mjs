/**
 * Autonomous multi-round evolution batch orchestrator for @futuretea/tea.
 * Delegates all mechanical verification, locking, receipts, trusted runtime snapshots,
 * and Git state changes to run-steps.mjs so both modes share one fail-closed core.
 */

import { resolve } from "node:path";
import { assertWorktreeHead } from "./git-workspace.mjs";
import { registerActiveTeardown } from "./isolated-env.mjs";
import { loadLocalDenylist } from "./redact.mjs";
import {
  collectTeaGuardWarns,
  extractLastAssistantText,
  finishRun,
  prepareRun,
  readBaselineTuiFramesText,
  readRoundRecords,
  readRunState,
  recordProposal,
  resolveTrustedDriverBin,
  reviewRound,
  runDirFor,
  runIsolatedTeaAgent,
  settleRound,
  verifyRound,
} from "./run-steps.mjs";
import {
  buildDiscoveryPrompt,
  buildWorkerPrompt,
  parseDiscoveryOutput,
  READONLY_REVIEWER_EXCLUDED_TOOLS,
  READONLY_REVIEWER_TOOLS,
} from "./worker-prompts.mjs";

export { finishRun, prepareRun, readRoundRecords, recordProposal, reviewRound, settleRound, verifyRound };

function foldRoundMetrics(rounds) {
  const failCounts = new Map();
  const settledFingerprints = new Set();
  let consecutiveStall = 0;
  for (const r of rounds) {
    if (r.outcome === "promoted") {
      consecutiveStall = 0;
      if (r.fingerprint) settledFingerprints.add(r.fingerprint);
    } else if (r.outcome === "quarantined") {
      consecutiveStall += 1;
      if (r.fingerprint) settledFingerprints.add(r.fingerprint);
    } else {
      consecutiveStall += 1;
      if (r.fingerprint) failCounts.set(r.fingerprint, (failCounts.get(r.fingerprint) ?? 0) + 1);
    }
  }
  const skipFingerprints = new Set(settledFingerprints);
  for (const [fp, count] of failCounts.entries()) {
    if (count >= 2) skipFingerprints.add(fp);
  }
  return { consecutiveStall, skipFingerprints, failCounts };
}

function prioritizeFreshFirst(candidates, failCounts) {
  return [...candidates].sort((a, b) => (failCounts.get(a.fingerprint) ?? 0) - (failCounts.get(b.fingerprint) ?? 0));
}

async function discoverCandidates(root, state, skipFingerprints, failCounts) {
  const queue = [];
  for (const [id, st] of Object.entries(state.baselineStatuses ?? {})) {
    const fp = `eval:${id}`;
    if (st === "confirmed_fail" && !skipFingerprints.has(fp)) {
      queue.push({ fingerprint: fp, kind: "fix", title: `Fix failing eval ${id}`, detail: `Baseline eval ${id} failed`, targetPaths: [] });
    }
  }
  for (const w of collectTeaGuardWarns(state.worktreeDir)) {
    const fp = `guard:${w.rule_id}:${w.file}`;
    if (!skipFingerprints.has(fp)) {
      queue.push({ fingerprint: fp, kind: "debt", title: `Resolve ${w.rule_id} in ${w.file}`, detail: w.message, targetPaths: [w.file] });
    }
  }
  if (queue.length > 0) return prioritizeFreshFirst(queue, failCounts);

  const denylist = loadLocalDenylist(root);
  const prompt = buildDiscoveryPrompt({
    repoRoot: state.worktreeDir,
    evalSummary: JSON.stringify(state.baselineStatuses),
    teaGuardWarns: [],
    tuiFramesText: readBaselineTuiFramesText(runDirFor(root, state.runId)),
    cooledFingerprints: skipFingerprints,
    denylist,
  });
  const disc = await runIsolatedTeaAgent({
    driverBin: resolveTrustedDriverBin(state),
    cwd: state.worktreeDir,
    args: ["--tools", READONLY_REVIEWER_TOOLS, "--exclude-tools", READONLY_REVIEWER_EXCLUDED_TOOLS],
    prompt,
    authSourceHome: state.authSourceHome,
    model: state.models.reviewerModel,
  });
  if (disc.exitCode !== 0 || disc.timedOut) return [];
  try {
    const parsed = parseDiscoveryOutput(extractLastAssistantText(disc.stdout));
    const actionable = [];
    for (const c of parsed.candidates) {
      if (c.kind === "proposal") recordProposal({ repoRoot: root, fingerprint: c.fingerprint, title: c.title, detail: c.detail });
      else if (!skipFingerprints.has(c.fingerprint)) actionable.push(c);
    }
    return prioritizeFreshFirst(actionable, failCounts);
  } catch (err) {
    void err;
    return [];
  }
}

async function executeAutonomousRound(root, state, round, candidate, roundTimeoutMs) {
  const driverBin = resolveTrustedDriverBin(state);
  const denylist = loadLocalDenylist(root);
  let priorFeedback = "";
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const wRun = await runIsolatedTeaAgent({
      driverBin,
      cwd: state.worktreeDir,
      args: [],
      prompt: buildWorkerPrompt({ candidate, worktreeDir: state.worktreeDir, priorFailureFeedback: priorFeedback, denylist }),
      authSourceHome: state.authSourceHome,
      model: state.models.workerModel,
      teaConfigPatch: { guardrails: { readonly: false, gitWriteAuth: true, secretDrop: true } },
      timeoutMs: roundTimeoutMs,
    });
    if (wRun.timedOut || wRun.exitCode !== 0) {
      return settleRound({ repoRoot: root, runId: state.runId, round, outcome: "infra_failed", fingerprint: candidate.fingerprint, summary: `Worker failed (exit=${wRun.exitCode})` });
    }
    try {
      assertWorktreeHead(state.worktreeDir, state.evoHeadSha, state.evolutionBranch);
    } catch (err) {
      return settleRound({ repoRoot: root, runId: state.runId, round, outcome: "infra_failed", fingerprint: candidate.fingerprint, summary: err.message });
    }
    const ver = await verifyRound({ repoRoot: root, runId: state.runId, round, fingerprint: candidate.fingerprint });
    if (!ver.ok) {
      if (ver.stage === "tier1" && attempt === 1) {
        priorFeedback = ver.tier1Output ?? "Tier-1 failed";
        continue;
      }
      return settleRound({ repoRoot: root, runId: state.runId, round, outcome: "reject", fingerprint: candidate.fingerprint, summary: `Failed at ${ver.stage}` });
    }
    let rev;
    try {
      rev = await reviewRound({ repoRoot: root, runId: state.runId, round });
    } catch (err) {
      return settleRound({ repoRoot: root, runId: state.runId, round, outcome: "reject", fingerprint: candidate.fingerprint, summary: `Review failed: ${err.message}` });
    }
    if (!rev.ok) {
      if (attempt === 1) {
        priorFeedback = JSON.stringify(rev.verdict.findings);
        continue;
      }
      return settleRound({ repoRoot: root, runId: state.runId, round, outcome: "reject", fingerprint: candidate.fingerprint, summary: "Independent review rejected" });
    }
    return settleRound({
      repoRoot: root, runId: state.runId, round, outcome: "promote", fingerprint: candidate.fingerprint,
      reviewJsonPath: rev.reviewPath, summary: candidate.title,
    });
  }
  return settleRound({ repoRoot: root, runId: state.runId, round, outcome: "reject", fingerprint: candidate.fingerprint, summary: "Retries exhausted" });
}

async function runBatchLoop({ root, runId, maxRounds, deadline, maxStall, roundTimeoutMs }) {
  for (let round = 1; round <= maxRounds; round += 1) {
    if (Date.now() >= deadline) return "stopped_budget";
    const state = readRunState(root, runId);
    const { consecutiveStall, skipFingerprints, failCounts } = foldRoundMetrics(readRoundRecords(root, runId));
    if (consecutiveStall >= maxStall) return "stopped_stall";
    const next = (await discoverCandidates(root, state, skipFingerprints, failCounts))[0];
    if (!next) return "completed";
    await executeAutonomousRound(root, state, round, next, roundTimeoutMs);
    if (foldRoundMetrics(readRoundRecords(root, runId)).consecutiveStall >= maxStall) return "stopped_stall";
  }
  return "completed";
}

export async function runBatch(opts) {
  const root = resolve(opts.repoRoot ?? process.cwd());
  const prep = await prepareRun({ ...opts, repoRoot: root, mode: "process" });
  const deadline = Date.now() + (opts.maxMinutes ?? 120) * 60_000;
  let stopReason = "completed";
  let finishedResult = null;
  let runError = null;

  const finalizeOnce = (reason) => {
    if (!finishedResult) finishedResult = finishRun({ repoRoot: root, runId: prep.runId, reason });
    return finishedResult;
  };
  const unregisterBatchTeardown = registerActiveTeardown(() => {
    finalizeOnce("aborted");
  });

  try {
    stopReason = await runBatchLoop({
      root,
      runId: prep.runId,
      maxRounds: opts.maxRounds ?? 6,
      deadline,
      maxStall: opts.maxStall ?? 2,
      roundTimeoutMs: opts.roundTimeoutMs ?? 300_000,
    });
  } catch (err) {
    stopReason = "aborted";
    runError = err;
  } finally {
    unregisterBatchTeardown();
    try { finalizeOnce(stopReason); } catch (err) { if (!runError) runError = err; }
  }
  if (runError) throw runError;
  return finishedResult;
}
