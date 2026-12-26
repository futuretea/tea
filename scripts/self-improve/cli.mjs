#!/usr/bin/env node
/**
 * Unified CLI entrypoint for @futuretea/tea repo-local recursive self-improvement.
 * Supports both host-driven atomic steps (prepare/verify-round/review-round/settle-round/proposal/finish)
 * and autonomous background mode (run), plus standalone eval/check-diff/status/clean helpers.
 */

import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateDiffPolicy } from "./diff-policy.mjs";
import { cleanStaleLocksAndWorktrees } from "./git-workspace.mjs";
import { finishRun, prepareRun, readRoundRecords, recordProposal, reviewRound, runBatch, settleRound, verifyRound } from "./runner.mjs";
import { runEvalSuite } from "./sandbox-eval.mjs";

function parseFiniteNum(flag, raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new CliUsageError(`Flag ${flag} requires a finite number, got "${raw}"`);
  return n;
}

class CliUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "CliUsageError";
  }
}

const VALUE_FLAGS = {
  "--repo": (o, v) => { o.repoRoot = resolve(v); },
  "--worktree": (o, v) => { o.worktreeDir = resolve(v); },
  "--base": (o, v) => { o.baseSha = v; },
  "--base-ref": (o, v) => { o.baseRef = v; },
  "--branch": (o, v) => { o.branch = v; },
  "--run": (o, v) => { o.runId = v; },
  "--round": (o, v) => { o.round = parseFiniteNum("--round", v); },
  "--outcome": (o, v) => { o.outcome = v; },
  "--fingerprint": (o, v) => { o.fingerprint = v; },
  "--review-json": (o, v) => { o.reviewJsonPath = resolve(v); },
  "--summary": (o, v) => { o.summary = v; },
  "--reason": (o, v) => { o.reason = v; },
  "--title": (o, v) => { o.title = v; },
  "--detail": (o, v) => { o.detail = v; },
  "--model": (o, v) => { o.model = v; },
  "--eval-model": (o, v) => { o.evalModel = v; },
  "--worker-model": (o, v) => { o.workerModel = v; },
  "--reviewer-model": (o, v) => { o.reviewerModel = v; },
  "--auth-source-home": (o, v) => { o.authSourceHome = resolve(v); },
  "--driver-bin": (o, v) => { o.driverBin = resolve(v); },
  "--tea-bin": (o, v) => { o.teaBinPath = resolve(v); },
  "--build-cmd": (o, v) => { o.buildCmd = v; },
  "--tier1-cmd": (o, v) => { o.tier1Cmd = v; },
  "--scenarios": (o, v) => { o.scenarioIds = v.split(",").map((s) => s.trim()).filter(Boolean); },
  "--output-dir": (o, v) => { o.outputDir = resolve(v); },
  "--max-rounds": (o, v) => { o.maxRounds = parseFiniteNum("--max-rounds", v); },
  "--max-minutes": (o, v) => { o.maxMinutes = parseFiniteNum("--max-minutes", v); },
  "--max-stall": (o, v) => { o.maxStall = parseFiniteNum("--max-stall", v); },
  "--max-files": (o, v) => { o.maxFiles = parseFiniteNum("--max-files", v); },
  "--max-src-churn": (o, v) => { o.maxSrcChurnLines = parseFiniteNum("--max-src-churn", v); },
  "--lease-ttl-minutes": (o, v) => { o.leaseTtlMinutes = parseFiniteNum("--lease-ttl-minutes", v); },
  "--tier2-retries": (o, v) => { o.tier2Retries = parseFiniteNum("--tier2-retries", v); },
  "--retries": (o, v) => { o.retries = parseFiniteNum("--retries", v); },
  "--expected-eval-hash": (o, v) => { o.expectedEvalHash = v; },
  "--force-run": (o, v) => { o.forceRunId = v; },
};

const BOOL_FLAGS = {
  "--json": "json",
  "--offline-eval": "offlineEval",
  "--skip-tier2": "skipTier2",
  "--skip-install": "skipInstall",
};

function parseArgs(argv) {
  const cmd = argv[0];
  const opts = { repoRoot: process.cwd(), json: false };
  for (let i = 1; i < argv.length; i += 1) {
    const a = argv[i];
    if (a in BOOL_FLAGS) {
      opts[BOOL_FLAGS[a]] = true;
    } else if (a in VALUE_FLAGS) {
      if (i + 1 >= argv.length) throw new CliUsageError(`Missing value for flag ${a}`);
      VALUE_FLAGS[a](opts, argv[++i]);
    } else {
      throw new CliUsageError(`Unknown flag or argument: ${a}`);
    }
  }
  return { cmd, opts };
}

function readStatusSummary(repoRoot) {
  const runsDir = join(repoRoot, ".project", "self-improve", "runs");
  const runs = [];
  if (existsSync(runsDir)) {
    for (const id of readdirSync(runsDir).sort().slice(-10)) {
      const p = join(runsDir, id, "run.json");
      if (!existsSync(p)) continue;
      const state = JSON.parse(readFileSync(p, "utf8"));
      const rounds = readRoundRecords(repoRoot, id);
      runs.push({
        runId: id,
        mode: state.mode,
        evolutionBranch: state.evolutionBranch,
        baseSha: state.baseSha,
        evoHeadSha: state.evoHeadSha,
        rounds: rounds.length,
        promoted: rounds.filter((r) => r.outcome === "promoted").length,
        quarantined: rounds.filter((r) => r.outcome === "quarantined").length,
      });
    }
  }
  return {
    runs,
    pendingReviewPath: existsSync(join(repoRoot, ".project/self-improve/pending-review.md"))
      ? ".project/self-improve/pending-review.md"
      : null,
    proposalsPath: existsSync(join(repoRoot, ".project/self-improve/proposals.md"))
      ? ".project/self-improve/proposals.md"
      : null,
  };
}

const COMMANDS = {
  run: (opts) => runBatch(opts),
  prepare: (opts) => prepareRun({ ...opts, mode: "lease" }),
  "verify-round": (opts) => verifyRound(opts),
  "review-round": (opts) => reviewRound(opts),
  "settle-round": (opts) => settleRound(opts),
  proposal: (opts) => recordProposal(opts),
  finish: (opts) => finishRun(opts),
  eval: (opts) =>
    runEvalSuite({
      teaBinPath: opts.teaBinPath ?? resolve(opts.repoRoot, "dist/cli/main.js"),
      scenarioIds: opts.scenarioIds,
      authSourceHome: opts.authSourceHome ?? join(homedir(), ".tea"),
      model: opts.evalModel ?? opts.model,
      retries: opts.retries ?? opts.tier2Retries ?? 1,
      outputDir: opts.outputDir,
      repoRoot: opts.repoRoot,
    }),
  "check-diff": (opts) =>
    evaluateDiffPolicy({
      worktreeDir: opts.worktreeDir ?? opts.repoRoot,
      baseSha: opts.baseSha ?? opts.baseRef ?? "HEAD",
      maxFiles: opts.maxFiles,
      maxSrcChurnLines: opts.maxSrcChurnLines,
      expectedEvalHash: opts.expectedEvalHash,
    }),
  status: (opts) => readStatusSummary(opts.repoRoot),
  clean: (opts) => ({ cleaned: cleanStaleLocksAndWorktrees(opts.repoRoot, { forceRunId: opts.forceRunId }) }),
};

const HELP_TEXT = [
  "Usage: node scripts/self-improve/cli.mjs <command> [options]",
  "",
  "Commands:",
  "  run            Run autonomous multi-round evolution batch",
  "  prepare        Acquire lease lock, build isolated worktree, and sample baseline",
  "  verify-round   Run diff-policy, Tier-1 gates, and Tier-2 non-regression; write diffHash receipt",
  "  review-round   Run isolated read-only tea reviewer and emit diffHash-bound review JSON",
  "  settle-round   Fail-closed promote, quarantine, or reject a round",
  "  proposal       Record a redacted feature proposal to .project/self-improve/proposals.md",
  "  finish         Render summary.md, clean worktree, and release lock",
  "  eval           Run frozen Tier-2 scenarios (headless JSONL + interactive PTY TUI)",
  "  check-diff     Run deterministic anti-Goodhart and redline diff policy check",
  "  status         Show recent runs, evolution branches, and pending review ledgers",
  "  clean          Clean stale/expired locks and orphan worktrees (--force-run <id> to force)",
].join("\n");

function isDirectCliRun() {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch (err) { void err; return resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url)); }
}

if (isDirectCliRun()) {
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`[self-improve] ${err instanceof Error ? err.message : String(err)}\n${HELP_TEXT}\n`);
    process.exit(2);
  }
  const { cmd, opts } = parsed;
  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    process.stdout.write(`${HELP_TEXT}\n`);
    process.exit(0);
  }
  const handler = COMMANDS[cmd];
  if (!handler) {
    process.stderr.write(`[self-improve] Unknown command: ${cmd}\n${HELP_TEXT}\n`);
    process.exit(2);
  }
  Promise.resolve(handler(opts))
    .then((result) => {
      process.stdout.write(`${JSON.stringify(result, null, opts.json ? 0 : 2)}\n`);
    })
    .catch((err) => {
      process.stderr.write(`[self-improve] ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    });
}
