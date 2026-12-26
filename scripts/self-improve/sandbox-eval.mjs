#!/usr/bin/env node
/**
 * Isolated Tier-2 evaluation harness for @futuretea/tea.
 * Runs frozen headless JSONL scenarios and interactive fullscreen PTY TUI scenarios
 * in scrubbed temporary TEA_HOME sandboxes with zero host session pollution.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FROZEN_SCENARIOS } from "./evals/scenarios.mjs";
import {
  createIsolatedTeaSessionEnv,
  isSignalAborted,
  registerActiveTeardown,
  resolveAndValidateRoleModel,
  spawnManagedNodeProcess,
} from "./isolated-env.mjs";
import { checkPythonPtyAvailable, runPtySession } from "./pty-tui.mjs";
import { loadLocalDenylist, redactAndTruncate } from "./redact.mjs";

export { createIsolatedTeaSessionEnv, loadLocalDenylist, redactAndTruncate, resolveAndValidateRoleModel };

function validateAssistantMessage(msg, pendingCalls, problems) {
  if (msg.stopReason === "error" || msg.stopReason === "aborted" || msg.stopReason === "length") {
    problems.push({
      code: `stop_reason_${msg.stopReason}`,
      detail: `Assistant ended with stopReason=${msg.stopReason}${msg.errorMessage ? ` (${msg.errorMessage})` : ""}`,
    });
  }
  if (Array.isArray(msg.content)) {
    for (const part of msg.content) {
      if (part?.type === "toolCall" && part.id) pendingCalls.add(part.id);
    }
  }
}

function validateJsonEventStream(events, stderr, exitCode) {
  const problems = [];
  if (exitCode !== 0) problems.push({ code: "nonzero_exit", detail: `tea exited with code ${exitCode}` });
  if (/Extension error \(/.test(stderr)) {
    problems.push({ code: "extension_error", detail: "Extension error observed in stderr" });
  }
  const pendingCalls = new Set();
  let assistantCount = 0;
  for (const ev of events) {
    if (ev?.type === "message_end" && ev.message) {
      const msg = ev.message;
      if (msg.role === "assistant") {
        assistantCount += 1;
        validateAssistantMessage(msg, pendingCalls, problems);
      } else if (msg.role === "toolResult") {
        if (!msg.toolCallId) {
          problems.push({ code: "missing_tool_call_id", detail: "toolResult message missing toolCallId" });
        } else if (!pendingCalls.has(msg.toolCallId)) {
          problems.push({ code: "orphan_tool_result", detail: `toolResult without matching toolCall: ${msg.toolCallId}` });
        } else {
          pendingCalls.delete(msg.toolCallId);
        }
      }
    }
  }
  if (pendingCalls.size > 0) {
    problems.push({ code: "unpaired_tool_call", detail: `Unpaired toolCall id(s): ${[...pendingCalls].join(", ")}` });
  }
  if (assistantCount === 0) {
    problems.push({ code: "no_assistant_message", detail: "No assistant message_end event recorded" });
  }
  return problems;
}

function parseJsonLines(raw) {
  const events = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch (err) {
      void err;
    }
  }
  return events;
}

function formatFramesForDisk(frames, denylist) {
  const raw = frames
    .map(
      (f) =>
        `=== FRAME ${f.label} (${f.cols}x${f.rows}, buf=${f.bufferType}, maxW=${f.maxRenderedWidth}, wrapped=${f.wrappedRows.join(",") || "none"}) ===\n${f.lines.join("\n")}`,
    )
    .join("\n\n");
  return redactAndTruncate(raw, 40_000, denylist).text;
}

async function runTuiScenarioAttempt(scenario, opts, workspaceDir, iso, denylist, started) {
  const ptyCheck = checkPythonPtyAvailable();
  if (!ptyCheck.ok) throw new Error(ptyCheck.reason);
  const cliArgs = [
    ...(scenario.cliArgs ?? []),
    ...(scenario.requiresModel && opts.model ? ["--model", opts.model] : []),
  ];
  const ptyRes = await runPtySession({
    cmd: process.execPath,
    args: [opts.teaBinPath, ...cliArgs],
    cwd: workspaceDir,
    env: iso.env,
    cols: scenario.cols ?? 100,
    rows: scenario.rows ?? 30,
    timeoutMs: scenario.timeoutMs ?? opts.timeoutMs,
    steps: scenario.steps,
  });
  const oracleProblems = [...ptyRes.oracleProblems];
  if (ptyRes.timedOut) oracleProblems.push({ code: "pty_timeout", detail: "TUI scenario timed out" });
  if (ptyRes.exitCode !== 0) {
    oracleProblems.push({ code: "nonzero_exit", detail: `TUI exited with code ${ptyRes.exitCode}` });
  }
  oracleProblems.push(...(scenario.verify({ workspaceDir, frames: ptyRes.frames, exitCode: ptyRes.exitCode }) ?? []));
  let framesPath;
  if (opts.outputDir) {
    const framesDir = join(opts.outputDir, "frames");
    mkdirSync(framesDir, { recursive: true });
    framesPath = join(framesDir, `${scenario.id}.txt`);
    writeFileSync(framesPath, formatFramesForDisk(ptyRes.frames, denylist), "utf8");
  }
  return { passed: oracleProblems.length === 0, durationMs: Date.now() - started, oracleProblems, framesPath };
}

function runOptionalDoctor(scenario, opts, workspaceDir, env) {
  if (!scenario.runDoctorFirst) return undefined;
  const doc = spawnSync(process.execPath, [opts.teaBinPath, "doctor", "--json"], {
    cwd: workspaceDir,
    env,
    encoding: "utf8",
    shell: false,
    timeout: 15_000,
  });
  let json = null;
  if (doc.stdout) {
    try {
      json = JSON.parse(doc.stdout);
    } catch (err) {
      void err;
    }
  }
  return {
    status: doc.status,
    error: doc.error?.message ?? null,
    json,
    stderr: doc.stderr ?? "",
  };
}

async function runHeadlessScenarioAttempt(scenario, opts, workspaceDir, sessionDir, iso, denylist, started) {
  const doctor = runOptionalDoctor(scenario, opts, workspaceDir, iso.env);
  const cliArgs = [
    "--mode",
    "json",
    "--session-dir",
    sessionDir,
    "--no-themes",
    "--no-mcp",
    ...(scenario.cliArgs ?? []),
    ...(opts.model ? ["--model", opts.model] : []),
    "--",
    ...(scenario.prompts ?? []),
  ];
  const run = await spawnManagedNodeProcess({
    scriptPath: opts.teaBinPath,
    args: cliArgs,
    cwd: workspaceDir,
    env: iso.env,
    timeoutMs: scenario.timeoutMs ?? opts.timeoutMs,
  });
  const events = parseJsonLines(run.stdout);
  const oracleProblems = validateJsonEventStream(events, run.stderr, run.exitCode);
  if (run.timedOut) oracleProblems.push({ code: "headless_timeout", detail: "Headless scenario timed out" });
  const sessionFiles = existsSync(sessionDir) ? readdirSync(sessionDir).filter((f) => f.endsWith(".jsonl")) : [];
  oracleProblems.push(
    ...(scenario.verify({ workspaceDir, events, stderr: run.stderr, exitCode: run.exitCode, sessionFiles, doctor }) ?? []),
  );
  let trajectoryPath;
  if (opts.outputDir) {
    const trajDir = join(opts.outputDir, "trajectories");
    mkdirSync(trajDir, { recursive: true });
    trajectoryPath = join(trajDir, `${scenario.id}.txt`);
    const combined = `STDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`;
    writeFileSync(trajectoryPath, redactAndTruncate(combined, 32_000, denylist).text, "utf8");
  }
  return { passed: oracleProblems.length === 0, durationMs: Date.now() - started, oracleProblems, trajectoryPath };
}

async function runSingleScenarioAttempt(scenario, opts, denylist) {
  const started = Date.now();
  const iso = createIsolatedTeaSessionEnv({
    requiresModel: scenario.requiresModel,
    authSourceHome: opts.authSourceHome,
    model: scenario.requiresModel ? opts.model : undefined,
    baseEnv: opts.env,
    teaConfigPatch: scenario.teaConfigPatch,
  });
  const unregisterIso = registerActiveTeardown(() => iso.cleanup());
  try {
    const workspaceDir = join(iso.sandboxRoot, "workspace");
    const sessionDir = join(iso.sandboxRoot, "sessions");
    mkdirSync(workspaceDir, { recursive: true });
    mkdirSync(sessionDir, { recursive: true });
    scenario.setup?.(workspaceDir, iso.teaHome);
    if (scenario.mode === "tui") {
      return await runTuiScenarioAttempt(scenario, opts, workspaceDir, iso, denylist, started);
    }
    return await runHeadlessScenarioAttempt(scenario, opts, workspaceDir, sessionDir, iso, denylist, started);
  } finally {
    unregisterIso();
    iso.cleanup();
  }
}

export async function runEvalSuite(options) {
  const {
    teaBinPath,
    scenarioIds,
    authSourceHome = join(homedir(), ".tea"),
    model,
    timeoutMs = 90_000,
    retries = 1,
    outputDir,
    env = process.env,
    repoRoot = process.cwd(),
  } = options;
  const selected =
    scenarioIds && scenarioIds.length > 0
      ? FROZEN_SCENARIOS.filter((s) => scenarioIds.includes(s.id))
      : [...FROZEN_SCENARIOS];

  const needsModel = selected.some((s) => s.requiresModel);
  const resolved = resolveAndValidateRoleModel({
    role: "eval",
    roleModel: model,
    authSourceHome,
    env,
    requiresModel: needsModel,
  });
  const denylist = loadLocalDenylist(repoRoot);
  const runOpts = { teaBinPath: resolve(teaBinPath), authSourceHome, model: resolved.model, timeoutMs, outputDir, env };
  const results = [];

  const normalizedRetries = Number.isFinite(retries) ? Math.max(0, Math.floor(retries)) : 1;
  for (const scenario of selected) {
    if (isSignalAborted()) break;
    const maxAttempts = scenario.requiresModel ? 1 + normalizedRetries : 1;
    let attempts = 0;
    let lastAttempt = null;
    for (let a = 1; a <= maxAttempts; a += 1) {
      if (isSignalAborted()) break;
      attempts = a;
      lastAttempt = await runSingleScenarioAttempt(scenario, runOpts, denylist);
      if (lastAttempt.passed) break;
    }
    if (!lastAttempt) break;
    const status = lastAttempt.passed ? (attempts > 1 ? "flaky_pass" : "pass") : "confirmed_fail";
    const failureSummary = lastAttempt.passed
      ? undefined
      : redactAndTruncate(
          lastAttempt.oracleProblems.map((p) => `${p.code}: ${p.detail}`).join("; "),
          1200,
          denylist,
        ).text;
    results.push({
      id: scenario.id,
      mode: scenario.mode,
      requiresModel: scenario.requiresModel,
      status,
      attempts,
      durationMs: lastAttempt.durationMs,
      oracleProblems: lastAttempt.oracleProblems,
      failureSummary,
      framesPath: lastAttempt.framesPath,
      trajectoryPath: lastAttempt.trajectoryPath,
    });
  }

  const confirmedFailed = results.filter((r) => r.status === "confirmed_fail").length;
  return {
    ok: confirmedFailed === 0,
    passed: results.filter((r) => r.status === "pass").length,
    confirmedFailed,
    flakyPassed: results.filter((r) => r.status === "flaky_pass").length,
    results,
  };
}

const EVAL_VALUE_FLAGS = {
  "--tea-bin": (o, v) => { o.teaBinPath = resolve(v); },
  "--scenarios": (o, v) => { o.scenarioIds = v.split(",").map((s) => s.trim()).filter(Boolean); },
  "--auth-source-home": (o, v) => { o.authSourceHome = resolve(v); },
  "--model": (o, v) => { o.model = v; },
  "--eval-model": (o, v) => { o.model = v; },
  "--retries": (o, v) => { o.retries = Number(v); },
  "--timeout-ms": (o, v) => { o.timeoutMs = Number(v); },
  "--output-dir": (o, v) => { o.outputDir = resolve(v); },
};

function parseCliArgs(argv) {
  const opts = {
    teaBinPath: resolve(process.cwd(), "dist/cli/main.js"),
    scenarioIds: [],
    authSourceHome: join(homedir(), ".tea"),
    model: undefined,
    retries: 1,
    timeoutMs: 90_000,
    outputDir: undefined,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--json") opts.json = true;
    else if (a in EVAL_VALUE_FLAGS && argv[i + 1]) EVAL_VALUE_FLAGS[a](opts, argv[++i]);
  }
  return opts;
}

function isDirectCliRun() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch (err) {
    void err;
    return resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
  }
}

if (isDirectCliRun()) {
  const opts = parseCliArgs(process.argv.slice(2));
  runEvalSuite(opts)
    .then((res) => {
      process.stdout.write(`${JSON.stringify(res, null, opts.json ? 0 : 2)}\n`);
    })
    .catch((err) => {
      process.stderr.write(`[sandbox-eval] ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    });
}
