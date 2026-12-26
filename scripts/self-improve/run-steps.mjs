/**
 * Shared atomic run-step engine, immutable trusted runtime snapshots, Tier-1/Tier-2/review
 * verification, diffHash receipts, and append-only ledger persistence for @futuretea/tea.
 */

import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { computeFrozenEvalHash, computeWorktreeDiffHash, evaluateDiffPolicy } from "./diff-policy.mjs";
import {
  acquireBranchLock,
  assertAndRenewLock,
  assertProjectIgnored,
  assertWorktreeHead,
  commitPromotion,
  commitQuarantine,
  hashDirectoryTree,
  prepareEvolutionWorktree,
  releaseBranchLock,
  removeEvolutionWorktree,
  resetWorktreeToHead,
  resolveBaseCommit,
  runGit,
  runShellFreeCommand,
  snapshotTrustedRuntime,
} from "./git-workspace.mjs";
import { assertRegularFileNoSymlink, createIsolatedTeaSessionEnv, resolveAndValidateRoleModel, spawnManagedNodeProcess } from "./isolated-env.mjs";
import { loadLocalDenylist, redactAndTruncate } from "./redact.mjs";
import {
  appendPendingReview,
  appendRoundRecord,
  clearReceipt,
  promoteRoundFrames,
  readBaselineTuiFramesText,
  readRoundRecords,
  readRunState,
  receiptPathFor,
  recordProposal,
  roundOutputDirFor,
  runDirFor,
  writeRunState,
} from "./run-store.mjs";
import { runEvalSuite } from "./sandbox-eval.mjs";
import {
  buildReviewerPrompt,
  isTuiPath,
  parseReviewerVerdict,
  READONLY_REVIEWER_EXCLUDED_TOOLS,
  READONLY_REVIEWER_TOOLS,
  renderSummaryMarkdown,
  sanitizeReviewerVerdict,
} from "./worker-prompts.mjs";

export { readBaselineTuiFramesText, readRoundRecords, readRunState, recordProposal, runDirFor };

const DEFAULT_AUTH_HOME = join(homedir(), ".tea");
const VALID_SETTLE_OUTCOMES = new Set(["promote", "quarantine", "reject", "infra_failed"]);

function assertValidRound(round) {
  if (!Number.isInteger(round) || round < 1) {
    throw new Error(`Invalid round number "${round}"; expected integer >= 1`);
  }
}

export function collectTeaGuardWarns(worktreeDir) {
  const localBin = join(worktreeDir, "node_modules", ".bin", "tea-guard");
  const cmd = existsSync(localBin) ? localBin : "tea-guard";
  const probe = spawnSync(cmd, ["check", "--format", "json", "--all"], {
    cwd: worktreeDir,
    encoding: "utf8",
    shell: false,
    timeout: 60_000,
  });
  if (probe.error || probe.status !== 0) return [];
  try {
    const parsed = JSON.parse(probe.stdout);
    const diags = Array.isArray(parsed?.diagnostics) ? parsed.diagnostics : [];
    return diags.filter((d) => String(d.severity).toLowerCase() === "warn");
  } catch (err) {
    void err;
    return [];
  }
}

export function resolveTrustedDriverBin(state, explicitDriverBin) {
  if (explicitDriverBin) return resolve(explicitDriverBin);
  if (state.driverBin) return resolve(state.driverBin);
  const trustedDist = join(runDirFor(state.repoRoot, state.runId), "trusted-runtime", "dist");
  if (!state.trustedDriverBin || !existsSync(state.trustedDriverBin)) {
    throw new Error("Missing immutable trusted runtime snapshot; refusing to execute unreviewed worktree dist/");
  }
  if (hashDirectoryTree(trustedDist) !== state.trustedDistHash) {
    throw new Error("Trusted runtime dist/ hash mismatch; refusing to execute potentially tampered runtime");
  }
  return state.trustedDriverBin;
}

export async function runIsolatedTeaAgent({ driverBin, cwd, args, prompt, authSourceHome, model, teaConfigPatch, timeoutMs = 180_000 }) {
  const iso = createIsolatedTeaSessionEnv({
    requiresModel: true,
    authSourceHome,
    model,
    teaConfigPatch,
    isolateHome: true,
  });
  const cliArgs = [
    "--mode",
    "json",
    "--no-session",
    "--no-themes",
    "--no-mcp",
    "--no-skills",
    "--no-approve",
    ...args,
    ...(iso.resolvedModel ? ["--model", iso.resolvedModel] : []),
    "--",
    prompt,
  ];
  return spawnManagedNodeProcess({
    scriptPath: driverBin,
    args: cliArgs,
    cwd,
    env: iso.env,
    timeoutMs,
    onCleanup: iso.cleanup,
  });
}

export function extractLastAssistantText(stdout) {
  let last = "";
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const ev = JSON.parse(trimmed);
      if (ev?.type === "message_end" && ev.message?.role === "assistant") {
        const content = ev.message.content;
        if (typeof content === "string") last = content;
        else if (Array.isArray(content)) {
          const texts = content.filter((p) => p?.type === "text" && typeof p.text === "string").map((p) => p.text);
          if (texts.length > 0) last = texts.join("\n");
        }
      }
    } catch (err) {
      void err;
    }
  }
  return last;
}

function runTier1Gates(worktreeDir, tier1Cmd) {
  if (tier1Cmd) {
    const res = runShellFreeCommand(tier1Cmd, worktreeDir, { ...process.env, CI: "1" }, 300_000);
    return { ok: res.status === 0, output: `${res.stdout ?? ""}\n${res.stderr ?? ""}` };
  }
  const vr = spawnSync(process.execPath, ["scripts/verify-release.mjs"], {
    cwd: worktreeDir,
    env: { ...process.env, CI: "1" },
    encoding: "utf8",
    shell: false,
    timeout: 420_000,
  });
  if (vr.status !== 0) return { ok: false, output: `${vr.stdout ?? ""}\n${vr.stderr ?? ""}` };
  const untracked = runGit(worktreeDir, ["ls-files", "-z", "--others", "--exclude-standard"])
    .split("\0")
    .filter((f) => f && !f.includes("/"));
  if (untracked.length > 0) {
    const lg = spawnSync(process.execPath, ["scripts/pre-commit-leak-guard.mjs", "--files", ...untracked], {
      cwd: worktreeDir,
      encoding: "utf8",
      shell: false,
      timeout: 30_000,
    });
    if (lg.status !== 0) return { ok: false, output: `${lg.stdout ?? ""}\n${lg.stderr ?? ""}` };
  }
  return { ok: true, output: vr.stdout ?? "" };
}

function selectTier2Scenarios(opts) {
  if (opts.skipTier2) return [];
  if (opts.scenarioIds && opts.scenarioIds.length > 0) return opts.scenarioIds;
  if (opts.offlineEval) return ["S-TUI-01"];
  return ["S-CLI-01", "S-GUARD-01", "S-MULTI-01", "S-READONLY-01", "S-TUI-01", "S-TUI-LIVE-01"];
}

function resolveActiveRoleModels(opts, { needWorkerAndReviewer, needLiveEval }) {
  const authSourceHome = opts.authSourceHome ?? DEFAULT_AUTH_HOME;
  const evalRes = resolveAndValidateRoleModel({
    role: "eval",
    roleModel: opts.evalModel,
    defaultModel: opts.model,
    authSourceHome,
    requiresModel: needLiveEval,
  });
  const workerRes = resolveAndValidateRoleModel({
    role: "worker",
    roleModel: opts.workerModel,
    defaultModel: opts.model,
    authSourceHome,
    requiresModel: needWorkerAndReviewer,
  });
  const reviewerRes = resolveAndValidateRoleModel({
    role: "reviewer",
    roleModel: opts.reviewerModel,
    defaultModel: opts.model,
    authSourceHome,
    requiresModel: needWorkerAndReviewer,
  });
  return { evalModel: evalRes.model, workerModel: workerRes.model, reviewerModel: reviewerRes.model };
}

async function sampleBaselineTier2(wt, tier2Scenarios, opts, models, runDir, repoRoot) {
  const baselineStatuses = {};
  if (tier2Scenarios.length === 0) return baselineStatuses;
  const ev = await runEvalSuite({
    teaBinPath: opts.driverBin ?? join(wt.worktreeDir, "dist/cli/main.js"),
    scenarioIds: tier2Scenarios,
    authSourceHome: opts.authSourceHome ?? DEFAULT_AUTH_HOME,
    model: models.evalModel,
    retries: opts.tier2Retries ?? 1,
    outputDir: runDir,
    repoRoot,
  });
  for (const item of ev.results) baselineStatuses[item.id] = item.status;
  return baselineStatuses;
}

function buildInitialRunState(opts, ctx) {
  return {
    runId: ctx.runId,
    mode: ctx.mode,
    repoRoot: ctx.repoRoot,
    baseSha: ctx.baseSha,
    evoHeadSha: ctx.wt.headSha,
    evolutionBranch: ctx.evolutionBranch,
    worktreeDir: ctx.wt.worktreeDir,
    evalManifestHash: ctx.evalHash,
    tier2Scenarios: ctx.tier2Scenarios,
    baselineStatuses: ctx.baselineStatuses,
    models: ctx.models,
    authSourceHome: opts.authSourceHome ?? DEFAULT_AUTH_HOME,
    driverBin: opts.driverBin ?? null,
    trustedDriverBin: ctx.trusted?.trustedDriverBin ?? null,
    trustedDistHash: ctx.trusted?.trustedDistHash ?? null,
    buildCmd: opts.buildCmd ?? null,
    tier1Cmd: opts.tier1Cmd ?? null,
    maxFiles: opts.maxFiles ?? 12,
    maxSrcChurnLines: opts.maxSrcChurnLines ?? 600,
    tier2Retries: opts.tier2Retries ?? 1,
    startedAt: Date.now(),
  };
}

export async function prepareRun(opts) {
  const repoRoot = resolve(opts.repoRoot ?? process.cwd());
  assertProjectIgnored(repoRoot);
  const mode = opts.mode ?? "lease";
  const baseSha = resolveBaseCommit(repoRoot, opts.baseRef ?? "HEAD");
  const runId = opts.runId ?? `run-${Date.now().toString(36)}`;
  const evolutionBranch = opts.branch ?? `self-improve/evo-${runId}`;
  const worktreeDir = join(repoRoot, ".project", "self-improve", "worktrees", runId);
  const tier2Scenarios = selectTier2Scenarios(opts);
  const models = resolveActiveRoleModels(opts, {
    needWorkerAndReviewer: mode === "process",
    needLiveEval: tier2Scenarios.some((id) => id !== "S-TUI-01"),
  });

  acquireBranchLock({ repoRoot, branch: evolutionBranch, mode, runId, worktreeDir, leaseTtlMs: (opts.leaseTtlMinutes ?? 30) * 60_000 });
  const runDir = runDirFor(repoRoot, runId);
  try {
    const wt = prepareEvolutionWorktree({ repoRoot, baseSha, branch: evolutionBranch, worktreeDir, skipInstall: Boolean(opts.skipInstall), buildCmd: opts.buildCmd });
    const evalHash = computeFrozenEvalHash(wt.worktreeDir);
    mkdirSync(runDir, { recursive: true });
    const tier1 = runTier1Gates(wt.worktreeDir, opts.tier1Cmd);
    if (!tier1.ok) {
      const safeOut = redactAndTruncate(tier1.output, 600, loadLocalDenylist(repoRoot)).text;
      throw new Error(`Baseline Tier-1 gates failed on ${wt.headSha}: ${safeOut}`);
    }
    const trusted = existsSync(join(wt.worktreeDir, "dist"))
      ? snapshotTrustedRuntime(wt.worktreeDir, join(runDir, "trusted-runtime"))
      : null;
    const baselineStatuses = await sampleBaselineTier2(wt, tier2Scenarios, opts, models, runDir, repoRoot);

    const state = buildInitialRunState(opts, { runId, mode, repoRoot, baseSha, evolutionBranch, wt, evalHash, tier2Scenarios, baselineStatuses, models, trusted });
    writeRunState(repoRoot, state);
    return {
      runId, worktreeDir: wt.worktreeDir, evolutionBranch, baseSha, evoHeadSha: wt.headSha, evalHash,
      baselineStatuses, baselineFrames: readBaselineTuiFramesText(runDir), teaGuardWarns: collectTeaGuardWarns(wt.worktreeDir),
    };
  } catch (err) {
    rmSync(join(runDir, "trusted-runtime"), { recursive: true, force: true });
    removeEvolutionWorktree(repoRoot, worktreeDir);
    releaseBranchLock(repoRoot, evolutionBranch, runId, { force: true });
    throw err;
  }
}

function checkTier2NonRegression(baselineStatuses, evalRes, targetFingerprint) {
  const regressions = [];
  for (const item of evalRes.results) {
    const prev = baselineStatuses[item.id];
    const isPass = item.status === "pass" || item.status === "flaky_pass";
    if ((prev === "pass" || prev === "flaky_pass") && !isPass) {
      regressions.push(`Scenario ${item.id} regressed from ${prev} to ${item.status}`);
    }
    if (targetFingerprint === `eval:${item.id}` && !isPass) {
      regressions.push(`Targeted failing scenario ${item.id} did not become green (${item.status})`);
    }
  }
  return regressions;
}

export async function verifyRound({ repoRoot, runId, round, fingerprint }) {
  assertValidRound(round);
  const root = resolve(repoRoot ?? process.cwd());
  const state = readRunState(root, runId);
  assertAndRenewLock(root, state.evolutionBranch, runId);
  clearReceipt(root, runId, round);
  assertWorktreeHead(state.worktreeDir, state.evoHeadSha, state.evolutionBranch);

  const diffPolicy = evaluateDiffPolicy({
    worktreeDir: state.worktreeDir,
    baseSha: state.evoHeadSha,
    maxFiles: state.maxFiles,
    maxSrcChurnLines: state.maxSrcChurnLines,
    expectedEvalHash: state.evalManifestHash,
  });
  if (diffPolicy.decision === "hard_reject") return { ok: false, stage: "diff_policy", diffPolicy, diffHash: null };

  const tier1 = runTier1Gates(state.worktreeDir, state.tier1Cmd);
  if (!tier1.ok) {
    const safeOut = redactAndTruncate(tier1.output, 6000, loadLocalDenylist(root)).text;
    return { ok: false, stage: "tier1", diffPolicy, tier1Output: safeOut, diffHash: null };
  }

  const diffHash = computeWorktreeDiffHash(state.worktreeDir, state.evoHeadSha);
  const tier2Statuses = {};
  if (state.tier2Scenarios.length > 0) {
    const ev = await runEvalSuite({
      teaBinPath: state.driverBin ?? join(state.worktreeDir, "dist/cli/main.js"),
      scenarioIds: state.tier2Scenarios,
      authSourceHome: state.authSourceHome,
      model: state.models.evalModel,
      retries: state.tier2Retries,
      outputDir: roundOutputDirFor(root, runId, round),
      repoRoot: root,
    });
    for (const item of ev.results) tier2Statuses[item.id] = item.status;
    const regressions = checkTier2NonRegression(state.baselineStatuses, ev, fingerprint);
    if (regressions.length > 0) return { ok: false, stage: "tier2", diffPolicy, regressions, tier2Statuses, diffHash };
  }

  const rPath = receiptPathFor(root, runId, round);
  mkdirSync(join(runDirFor(root, runId), "receipts"), { recursive: true });
  const receipt = {
    runId, round, fingerprint, evoHeadSha: state.evoHeadSha, evalHash: diffPolicy.evalHash, diffHash,
    diffPolicyDecision: diffPolicy.decision, tier1Ok: true, tier2Ok: true, tier2Statuses, createdAt: Date.now(),
  };
  writeFileSync(rPath, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
  return { ok: true, stage: "verified", diffPolicy, diffHash, receiptPath: rPath, tier2Statuses };
}

function buildReviewDiffBundle(worktreeDir, evoHeadSha, denylist) {
  const trackedPaths = runGit(worktreeDir, ["diff", "--name-only", "-z", evoHeadSha]).split("\0").filter(Boolean);
  const untrackedPaths = runGit(worktreeDir, ["ls-files", "-z", "--others", "--exclude-standard"]).split("\0").filter(Boolean);
  const changedPaths = Array.from(new Set([...trackedPaths, ...untrackedPaths]));
  const parts = [runGit(worktreeDir, ["diff", evoHeadSha])];
  for (const rel of untrackedPaths.sort()) {
    const full = join(worktreeDir, rel);
    if (!existsSync(full) || lstatSync(full).isSymbolicLink()) continue;
    const content = redactAndTruncate(readFileSync(full, "utf8"), 3000, denylist).text;
    parts.push(`\n=== UNTRACKED FILE: ${rel} ===\n${content}`);
  }
  return { changedPaths, diffText: parts.filter(Boolean).join("\n") };
}

export async function reviewRound({ repoRoot, runId, round, reviewerModel, driverBin }) {
  assertValidRound(round);
  const root = resolve(repoRoot ?? process.cwd());
  const state = readRunState(root, runId);
  assertAndRenewLock(root, state.evolutionBranch, runId);
  assertWorktreeHead(state.worktreeDir, state.evoHeadSha, state.evolutionBranch);

  const policy = evaluateDiffPolicy({
    worktreeDir: state.worktreeDir, baseSha: state.evoHeadSha, maxFiles: state.maxFiles,
    maxSrcChurnLines: state.maxSrcChurnLines, expectedEvalHash: state.evalManifestHash,
  });
  if (policy.decision === "hard_reject") throw new Error("Refusing review-round on hard_reject diff");
  const effectiveModel = resolveAndValidateRoleModel({
    role: "reviewer", roleModel: reviewerModel ?? state.models.reviewerModel, authSourceHome: state.authSourceHome, requiresModel: true,
  }).model;

  const denylist = loadLocalDenylist(root);
  const diffHash = computeWorktreeDiffHash(state.worktreeDir, state.evoHeadSha);
  const { changedPaths, diffText } = buildReviewDiffBundle(state.worktreeDir, state.evoHeadSha, denylist);
  const prompt = buildReviewerPrompt({
    repoRoot: state.worktreeDir, diffText, changedPaths, diffHash, denylist,
    tierSummary: `diffPolicy=${policy.decision}, files=${policy.stats.filesChanged}, srcChurn=${policy.stats.srcChurnLines}`,
    includeTuiReview: changedPaths.some((p) => isTuiPath(p)),
  });
  const run = await runIsolatedTeaAgent({
    driverBin: resolveTrustedDriverBin(state, driverBin),
    cwd: state.worktreeDir,
    args: ["--tools", READONLY_REVIEWER_TOOLS, "--exclude-tools", READONLY_REVIEWER_EXCLUDED_TOOLS],
    prompt,
    authSourceHome: state.authSourceHome,
    model: effectiveModel,
  });
  if (run.exitCode !== 0 || run.timedOut) throw new Error(`Independent reviewer failed (exit=${run.exitCode}, timedOut=${run.timedOut})`);
  const verdict = sanitizeReviewerVerdict(parseReviewerVerdict(extractLastAssistantText(run.stdout), diffHash), denylist);
  const revDir = join(runDirFor(root, runId), "reviews");
  mkdirSync(revDir, { recursive: true });
  const reviewPath = join(revDir, `r${round}.json`);
  writeFileSync(reviewPath, `${JSON.stringify(verdict, null, 2)}\n`, "utf8");
  return { ok: verdict.verdict === "pass", reviewPath, verdict };
}

function validateReceiptFields(receipt, state, round, currentDiffHash) {
  if (receipt.runId !== state.runId || receipt.round !== round) throw new Error("Verification receipt runId/round mismatch");
  if (receipt.tier1Ok !== true || receipt.tier2Ok !== true) throw new Error("Verification receipt missing passing Tier-1/Tier-2 flags");
  if (receipt.evalHash !== state.evalManifestHash) throw new Error("Verification receipt evalHash mismatch");
  if (receipt.diffHash !== currentDiffHash || receipt.evoHeadSha !== state.evoHeadSha) {
    throw new Error("Worktree diffHash drifted after verify-round");
  }
}

function validateSettlingPreconditions(root, state, round, reviewJsonPath) {
  assertWorktreeHead(state.worktreeDir, state.evoHeadSha, state.evolutionBranch);
  const rPath = receiptPathFor(root, state.runId, round);
  if (!existsSync(rPath)) throw new Error(`Missing verification receipt ${rPath}`);
  const receipt = JSON.parse(readFileSync(rPath, "utf8"));
  const currentDiffHash = computeWorktreeDiffHash(state.worktreeDir, state.evoHeadSha);
  validateReceiptFields(receipt, state, round, currentDiffHash);
  const policy = evaluateDiffPolicy({
    worktreeDir: state.worktreeDir, baseSha: state.evoHeadSha, maxFiles: state.maxFiles,
    maxSrcChurnLines: state.maxSrcChurnLines, expectedEvalHash: state.evalManifestHash,
  });
  if (policy.decision === "hard_reject") throw new Error("Cannot settle hard_reject diff");
  if (!reviewJsonPath || !existsSync(reviewJsonPath)) throw new Error("Missing independent review JSON file (--review-json)");
  assertRegularFileNoSymlink(reviewJsonPath);
  const review = parseReviewerVerdict(readFileSync(reviewJsonPath, "utf8"), currentDiffHash);
  if (review.verdict !== "pass") throw new Error("Independent review did not pass");
  return { receipt, policy, review };
}

function settleAsQuarantine(root, state, round, cleanFingerprint, cleanSummary, policy) {
  const qBranch = `self-improve/quarantine/${state.runId}-r${round}`;
  const qSha = commitQuarantine({
    worktreeDir: state.worktreeDir, baseBranch: state.evolutionBranch, expectedSha: state.evoHeadSha,
    quarantineBranch: qBranch, message: `self-improve(quarantine r${round}): ${cleanSummary || cleanFingerprint}`, buildCmd: state.buildCmd,
  });
  clearReceipt(root, state.runId, round);
  appendPendingReview(root, {
    runId: state.runId, round, fingerprint: cleanFingerprint, quarantineBranch: qBranch, summary: cleanSummary || cleanFingerprint,
    reasons: policy.reasons.map((r) => `${r.code}${r.path ? `(${r.path})` : ""}`).join(", ") || "redlineDrift",
  });
  const rec = { round, fingerprint: cleanFingerprint, outcome: "quarantined", quarantineBranch: qBranch, commitSha: qSha, summary: cleanSummary, at: Date.now() };
  appendRoundRecord(root, state.runId, rec);
  return rec;
}

function settleAsPromotion(root, state, round, cleanFingerprint, cleanSummary, receipt) {
  const newSha = commitPromotion({
    worktreeDir: state.worktreeDir, expectedSha: state.evoHeadSha, expectedBranch: state.evolutionBranch,
    message: `self-improve(r${round}): ${cleanSummary || cleanFingerprint}`,
  });
  state.evoHeadSha = newSha;
  for (const [id, status] of Object.entries(receipt.tier2Statuses ?? {})) {
    if (status === "pass") state.baselineStatuses[id] = "pass";
  }
  if (existsSync(join(state.worktreeDir, "dist"))) {
    const trusted = snapshotTrustedRuntime(state.worktreeDir, join(runDirFor(root, state.runId), "trusted-runtime"));
    state.trustedDriverBin = trusted.trustedDriverBin;
    state.trustedDistHash = trusted.trustedDistHash;
  }
  promoteRoundFrames(root, state.runId, round);
  writeRunState(root, state);
  clearReceipt(root, state.runId, round);
  const rec = { round, fingerprint: cleanFingerprint, outcome: "promoted", commitSha: newSha, summary: cleanSummary, at: Date.now() };
  appendRoundRecord(root, state.runId, rec);
  return rec;
}

export function settleRound({ repoRoot, runId, round, outcome, fingerprint, reviewJsonPath, summary = "" }) {
  assertValidRound(round);
  if (!VALID_SETTLE_OUTCOMES.has(outcome)) {
    throw new Error(`Invalid settle outcome "${outcome}"; expected one of: promote, quarantine, reject, infra_failed`);
  }
  const root = resolve(repoRoot ?? process.cwd());
  const state = readRunState(root, runId);
  assertAndRenewLock(root, state.evolutionBranch, runId);
  const denylist = loadLocalDenylist(root);
  const cleanSummary = redactAndTruncate(String(summary ?? ""), 400, denylist).text;
  const cleanFingerprint = redactAndTruncate(String(fingerprint ?? ""), 160, denylist).text;
  const resetOpts = { worktreeDir: state.worktreeDir, expectedSha: state.evoHeadSha, expectedBranch: state.evolutionBranch, rebuildDist: true, buildCmd: state.buildCmd };

  if (outcome === "reject" || outcome === "infra_failed") {
    resetWorktreeToHead(resetOpts);
    clearReceipt(root, runId, round);
    const rec = { round, fingerprint: cleanFingerprint, outcome: outcome === "reject" ? "rejected" : "infra_failed", summary: cleanSummary, at: Date.now() };
    appendRoundRecord(root, runId, rec);
    return rec;
  }
  try {
    const { receipt, policy, review } = validateSettlingPreconditions(root, state, round, reviewJsonPath);
    if (outcome === "quarantine" || policy.decision === "quarantine" || review.redlineDrift) {
      return settleAsQuarantine(root, state, round, cleanFingerprint, cleanSummary, policy);
    }
    return settleAsPromotion(root, state, round, cleanFingerprint, cleanSummary, receipt);
  } catch (err) {
    resetWorktreeToHead(resetOpts);
    clearReceipt(root, runId, round);
    throw err;
  }
}

export function finishRun({ repoRoot, runId, reason = "completed" }) {
  const root = resolve(repoRoot ?? process.cwd());
  const state = readRunState(root, runId);
  assertAndRenewLock(root, state.evolutionBranch, runId);
  const rounds = readRoundRecords(root, runId);
  const summaryPath = join(runDirFor(root, runId), "summary.md");
  const denylist = loadLocalDenylist(root);
  writeFileSync(summaryPath, renderSummaryMarkdown({ runState: state, rounds, status: reason, denylist }), "utf8");
  rmSync(join(runDirFor(root, runId), "trusted-runtime"), { recursive: true, force: true });
  removeEvolutionWorktree(root, state.worktreeDir);
  releaseBranchLock(root, state.evolutionBranch, runId);
  return {
    runId, status: reason, evolutionBranch: state.evolutionBranch, baseSha: state.baseSha, evoHeadSha: state.evoHeadSha,
    summaryPath, promotedCount: rounds.filter((r) => r.outcome === "promoted").length,
    quarantinedCount: rounds.filter((r) => r.outcome === "quarantined").length, rounds,
  };
}
