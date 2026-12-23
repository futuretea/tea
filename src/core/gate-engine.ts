import { spawn } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { BundledExtensionsConfig, GateConfig, GateTrigger } from "./config-layers.js";
import { resolveBundledToolCommandOverride, withBundledToolsPath } from "./config/bundled-tools.js";
import { truncateHeadTail } from "./guard/output-truncation.js";
import { scrubSubprocessEnv } from "./guard/subprocess-env.js";
import { type TrustCheckResult, verifyProjectTrust } from "./trust-ledger.js";

export type GateStatus =
  | "passed"
  | "violation"
  | "env_error"
  | "aborted"
  | "missing_warn"
  | "skipped"
  | "untrusted_block"
  | "bypassed_once";

export interface GateRunContext {
  teaHome: string;
  cwd: string;
  trigger: GateTrigger;
  env?: NodeJS.ProcessEnv;
  bundledExtensions?: Partial<BundledExtensionsConfig>;
  signal?: AbortSignal;
  onGateStart?: (gate: GateConfig) => void;
}

export interface GateRunResult {
  gateId: string;
  status: GateStatus;
  blocked: boolean;
  exitCode: number | null;
  summary: string;
  output: string;
  durationMs: number;
  trustCheck?: TrustCheckResult;
}

export interface GateBypassAuditRecord {
  reason: string;
  trigger: GateTrigger;
  gateIds: string[];
  timestamp: string;
}

export interface GateSuiteResult {
  passed: boolean;
  blocked: boolean;
  bypassed: boolean;
  results: GateRunResult[];
  summary: string;
  auditRecord?: GateBypassAuditRecord;
  error?: string;
}

export type BypassTriggerScope = "any" | "pre_commit" | "before_settle";

export interface ActiveBypassToken {
  reason: string;
  triggerScope: BypassTriggerScope;
  issuedAt: string;
}

const MAX_OUTPUT_BYTES = 1024 * 1024;
const HALF_OUTPUT_BYTES = MAX_OUTPUT_BYTES / 2;
const MAX_SUMMARY_CHARS = 2400;

function truncateOutput(text: string): string {
  return truncateHeadTail(text, { maxChars: MAX_SUMMARY_CHARS, headRatio: 0.45 }).text;
}

export class GateBypassManager {
  private active: ActiveBypassToken | null = null;

  issueOnce(reason: string, triggerScope: BypassTriggerScope = "any"): ActiveBypassToken {
    const trimmed = reason.trim();
    if (!trimmed) {
      throw new Error("Gate bypass requires a non-empty reason.");
    }
    this.active = {
      reason: trimmed,
      triggerScope,
      issuedAt: new Date().toISOString(),
    };
    return { ...this.active };
  }

  getActive(): ActiveBypassToken | null {
    return this.active ? { ...this.active } : null;
  }

  clear(): void {
    this.active = null;
  }

  tryConsume(
    trigger: GateTrigger,
    gateIds: string[],
    writeAudit: (record: GateBypassAuditRecord) => void,
  ): { bypassed: boolean; auditRecord?: GateBypassAuditRecord; error?: string } {
    if (!this.active) return { bypassed: false };
    const scopeMatches =
      this.active.triggerScope === "any"
        ? trigger === "pre_commit" || trigger === "before_settle"
        : this.active.triggerScope === trigger;
    if (!scopeMatches) return { bypassed: false };

    const record: GateBypassAuditRecord = {
      reason: this.active.reason,
      trigger,
      gateIds: [...gateIds],
      timestamp: new Date().toISOString(),
    };

    try {
      writeAudit(record);
    } catch (err) {
      this.active = null;
      return {
        bypassed: false,
        error: `Gate bypass refused because audit persistence failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    this.active = null;
    return { bypassed: true, auditRecord: record };
  }
}

function canonicalizeDirSafe(dirPath: string): string | undefined {
  const abs = resolve(dirPath);
  try {
    if (!statSync(abs).isDirectory()) return undefined;
    return realpathSync(abs);
  } catch {
    return undefined;
  }
}

function normalizeForPathCompare(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

function buildCeilingDirSet(extraCeilings?: readonly string[]): Set<string> {
  const ceilings = new Set<string>();
  const base = process.platform === "win32" ? [homedir(), tmpdir()] : [homedir(), tmpdir(), "/tmp"];
  const candidates = extraCeilings ? [...base, ...extraCeilings] : base;
  for (const candidate of candidates) {
    const canon = canonicalizeDirSafe(candidate);
    if (canon) ceilings.add(normalizeForPathCompare(canon));
  }
  return ceilings;
}

const TEA_GUARD_CONFIG_FILES = ["tea-guard.yaml", ".tea-guard.yaml"] as const;

function isRegularFileSafe(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function hasTeaGuardConfig(dirPath: string): boolean {
  return TEA_GUARD_CONFIG_FILES.some((name) => isRegularFileSafe(join(dirPath, name)));
}

function parseTeaGuardRootOpt(
  args: readonly string[],
  idx: number,
): { value: string; nextIdx: number } | "invalid" | null {
  const arg = args[idx] ?? "";
  if (arg === "--root") {
    const val = args[idx + 1];
    return !val || val.startsWith("-") ? "invalid" : { value: val, nextIdx: idx + 1 };
  }
  if (arg.startsWith("--root=")) {
    const val = arg.slice("--root=".length);
    return !val || val.startsWith("-") ? "invalid" : { value: val, nextIdx: idx };
  }
  return null;
}

function resolveTeaGuardCheckConfigDir(gate: GateConfig, execCwd: string): string | null {
  const binName = basename(gate.command[0] ?? "").toLowerCase();
  if (binName !== "tea-guard" && binName !== "tea-guard.exe") return null;

  const args = gate.command.slice(1);
  let subcommand: string | undefined;
  let rootArg: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--") break;
    if (arg === "--config" || arg.startsWith("--config=")) return null;
    const rootOpt = parseTeaGuardRootOpt(args, i);
    if (rootOpt === "invalid") return null;
    if (rootOpt) {
      rootArg = rootOpt.value;
      i = rootOpt.nextIdx;
      continue;
    }
    if (!subcommand && !arg.startsWith("-")) subcommand = arg;
  }
  if (subcommand !== "check") return null;
  return rootArg ? resolve(execCwd, rootArg) : execCwd;
}

export function resolveGateProjectRoot(
  cwd: string,
  options?: { ceilingDirs?: readonly string[] },
): string {
  const startDir = canonicalizeDirSafe(cwd);
  if (!startDir) return resolve(cwd);
  const ceilings = buildCeilingDirSet(options?.ceilingDirs);

  let dir = startDir;
  let guardConfigDir: string | undefined;
  let teaConfigDir: string | undefined;
  while (true) {
    if (dir !== startDir && ceilings.has(normalizeForPathCompare(dir))) break;
    if (existsSync(join(dir, ".git"))) {
      return hasTeaGuardConfig(dir) ? dir : (guardConfigDir ?? dir);
    }
    guardConfigDir ??= hasTeaGuardConfig(dir) ? dir : undefined;
    teaConfigDir ??= existsSync(join(dir, ".tea", "config.json")) ? dir : undefined;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return guardConfigDir ?? teaConfigDir ?? startDir;
}

export function resolveGateExecutionCwd(gate: GateConfig, cwd: string): string {
  const startDir = canonicalizeDirSafe(cwd);
  if (!startDir) return resolve(cwd);
  if (gate.sourceLayer === "project" && existsSync(join(startDir, ".tea", "config.json"))) {
    return startDir;
  }
  return resolveGateProjectRoot(startDir);
}

export function verifyGateTrust(teaHome: string, cwd: string, execCwd: string): TrustCheckResult {
  const cwdCheck = verifyProjectTrust(teaHome, cwd);
  const startDir = canonicalizeDirSafe(cwd) ?? resolve(cwd);
  const sameDir = normalizeForPathCompare(execCwd) === normalizeForPathCompare(startDir);
  return cwdCheck.status !== "trusted" || sameDir ? cwdCheck : verifyProjectTrust(teaHome, execCwd);
}

function preflightSingleGate(
  gate: GateConfig,
  ctx: GateRunContext,
  execCwd: string,
  start: number,
): GateRunResult | null {
  if (gate.requiresTrust) {
    const trustCheck = verifyGateTrust(ctx.teaHome, ctx.cwd, execCwd);
    if (trustCheck.status !== "trusted") {
      return {
        gateId: gate.id,
        status: "untrusted_block",
        blocked: true,
        exitCode: null,
        summary: `Untrusted project gate '${gate.id}' blocked (${trustCheck.status}): ${trustCheck.reason ?? trustCheck.displaySummary}`,
        output: trustCheck.displaySummary,
        durationMs: Date.now() - start,
        trustCheck,
      };
    }
  }
  if (!gate.command[0]) {
    return {
      gateId: gate.id,
      status: "env_error",
      blocked: true,
      exitCode: null,
      summary: `Gate '${gate.id}' has an empty command (config error).`,
      output: "",
      durationMs: Date.now() - start,
    };
  }
  return null;
}

function mapGateSpawnError(gate: GateConfig, bin: string, err: Error, start: number): GateRunResult {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === "ENOENT" && gate.onMissing === "warn") {
    return {
      gateId: gate.id,
      status: "missing_warn",
      blocked: false,
      exitCode: null,
      summary: `Optional gate '${gate.id}' binary '${bin}' not found (onMissing=warn). Install '${bin}' to enable full enforcement.`,
      output: err.message,
      durationMs: Date.now() - start,
    };
  }
  return {
    gateId: gate.id,
    status: "env_error",
    blocked: true,
    exitCode: null,
    summary: `Gate '${gate.id}' failed to launch '${bin}' (environment/config error): ${err.message}`,
    output: err.message,
    durationMs: Date.now() - start,
  };
}

function mapGateCloseResult(
  gate: GateConfig,
  code: number | null,
  stdout: string,
  stderr: string,
  start: number,
): GateRunResult {
  const combined = truncateOutput([stdout.trim(), stderr.trim()].filter(Boolean).join("\n"));
  if (code === 0) {
    return {
      gateId: gate.id,
      status: "passed",
      blocked: false,
      exitCode: 0,
      summary: combined || `Gate '${gate.id}' passed.`,
      output: combined,
      durationMs: Date.now() - start,
    };
  }
  if (code === 1) {
    return {
      gateId: gate.id,
      status: "violation",
      blocked: true,
      exitCode: 1,
      summary: `Gate '${gate.id}' reported violations (exit 1)${combined ? `:\n${combined}` : "."}`,
      output: combined,
      durationMs: Date.now() - start,
    };
  }
  return {
    gateId: gate.id,
    status: "env_error",
    blocked: true,
    exitCode: code,
    summary: `Gate '${gate.id}' failed with environment/config error (exit ${code ?? "signal"})${combined ? `:\n${combined}` : "."}`,
    output: combined,
    durationMs: Date.now() - start,
  };
}

function buildGateTerminalResult(
  gateId: string,
  status: "env_error" | "aborted",
  summary: string,
  output: string,
  start: number,
): GateRunResult {
  return {
    gateId,
    status,
    blocked: true,
    exitCode: null,
    summary,
    output: output ? truncateOutput(output) : "",
    durationMs: Date.now() - start,
  };
}

interface BoundedStreamBuffer {
  head: string;
  tail: string;
  overflowed: boolean;
}

function appendBoundedStream(buf: BoundedStreamBuffer, chunk: Buffer): void {
  const str = chunk.toString("utf8");
  if (!buf.overflowed) {
    if (buf.head.length + str.length <= MAX_OUTPUT_BYTES) {
      buf.head += str;
      return;
    }
    const combined = buf.head + str;
    buf.head = combined.slice(0, HALF_OUTPUT_BYTES);
    buf.tail = combined.slice(-HALF_OUTPUT_BYTES);
    buf.overflowed = true;
    return;
  }
  const mergedTail = buf.tail + str;
  buf.tail = mergedTail.length > HALF_OUTPUT_BYTES ? mergedTail.slice(-HALF_OUTPUT_BYTES) : mergedTail;
}

function readBoundedStream(buf: BoundedStreamBuffer): string {
  return buf.overflowed ? `${buf.head}\n...[stream truncated]...\n${buf.tail}` : buf.head;
}

function spawnGateProcess(
  gate: GateConfig,
  bin: string,
  args: string[],
  ctx: GateRunContext,
  timeoutMs: number,
  start: number,
): Promise<GateRunResult> {
  if (ctx.signal?.aborted) {
    return Promise.resolve(buildGateTerminalResult(gate.id, "aborted", `Gate '${gate.id}' cancelled before execution.`, "", start));
  }

  return new Promise<GateRunResult>((resolveResult) => {
    const child = spawn(bin, args, {
      cwd: ctx.cwd,
      env: scrubSubprocessEnv(withBundledToolsPath(ctx.env ?? process.env, ctx.bundledExtensions)),
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdoutBuf: BoundedStreamBuffer = { head: "", tail: "", overflowed: false };
    const stderrBuf: BoundedStreamBuffer = { head: "", tail: "", overflowed: false };
    let terminated = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    const killChild = () => {
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 2000);
      killTimer.unref?.();
    };
    const finish = (res: GateRunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", onAbort);
      resolveResult(res);
    };
    const combinedOut = () => `${readBoundedStream(stdoutBuf)}\n${readBoundedStream(stderrBuf)}`;
    const onAbort = () => {
      terminated = true;
      killChild();
      finish(buildGateTerminalResult(gate.id, "aborted", `Gate '${gate.id}' cancelled by user abort.`, combinedOut(), start));
    };
    ctx.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      terminated = true;
      killChild();
      finish(
        buildGateTerminalResult(
          gate.id,
          "env_error",
          `Gate '${gate.id}' timed out after ${timeoutMs}ms (environment/runtime error).`,
          combinedOut(),
          start,
        ),
      );
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => appendBoundedStream(stdoutBuf, chunk));
    child.stderr.on("data", (chunk: Buffer) => appendBoundedStream(stderrBuf, chunk));
    child.on("error", (err) => {
      if (killTimer) clearTimeout(killTimer);
      finish(mapGateSpawnError(gate, bin, err, start));
    });
    child.on("close", (code) => {
      if (killTimer) clearTimeout(killTimer);
      if (!terminated) finish(mapGateCloseResult(gate, code, readBoundedStream(stdoutBuf), readBoundedStream(stderrBuf), start));
    });
  });
}

export async function runSingleGate(gate: GateConfig, ctx: GateRunContext): Promise<GateRunResult> {
  const start = Date.now();
  const execCwd = resolveGateExecutionCwd(gate, ctx.cwd);
  const blocked = preflightSingleGate(gate, ctx, execCwd, start);
  if (blocked) return blocked;
  if (ctx.signal?.aborted) {
    return buildGateTerminalResult(gate.id, "aborted", `Gate '${gate.id}' cancelled before execution.`, "", start);
  }
  const teaGuardConfigDir = resolveTeaGuardCheckConfigDir(gate, execCwd);
  if (teaGuardConfigDir && !hasTeaGuardConfig(teaGuardConfigDir)) {
    return {
      gateId: gate.id,
      status: "skipped",
      blocked: false,
      exitCode: null,
      summary: `Skipped gate '${gate.id}' (no tea-guard.yaml or .tea-guard.yaml found in ${teaGuardConfigDir}).`,
      output: "",
      durationMs: Date.now() - start,
    };
  }

  ctx.onGateStart?.(gate);
  const bin = resolveBundledToolCommandOverride(gate.command[0]!, ctx.env ?? process.env);
  const args = gate.command.slice(1);
  const timeoutMs = gate.timeoutMs > 0 ? gate.timeoutMs : 60_000;
  return await spawnGateProcess(gate, bin, args, { ...ctx, cwd: execCwd }, timeoutMs, start);
}

export async function runGatesForTrigger(
  gates: GateConfig[],
  ctx: GateRunContext,
  bypass?: { manager: GateBypassManager; writeAudit: (record: GateBypassAuditRecord) => void },
): Promise<GateSuiteResult> {
  const applicable = gates.filter((g) => g.enabled && g.triggers.includes(ctx.trigger));
  const results: GateRunResult[] = [];
  for (const gate of applicable) {
    const res = await runSingleGate(gate, ctx);
    results.push(res);
    if (res.status === "aborted" || ctx.signal?.aborted) break;
  }

  const blockedResults = results.filter((r) => r.blocked);
  const summaryLines = results.map((r) => `[${r.status}] ${r.gateId}: ${r.summary}`);

  if (blockedResults.length === 0) {
    return {
      passed: true,
      blocked: false,
      bypassed: false,
      results,
      summary: summaryLines.join("\n") || "No gates configured for this trigger.",
    };
  }

  const hasNonBypassable =
    Boolean(ctx.signal?.aborted) ||
    blockedResults.some((r) => r.status === "untrusted_block" || r.status === "aborted");
  if (bypass && !hasNonBypassable) {
    const consumed = bypass.manager.tryConsume(
      ctx.trigger,
      blockedResults.map((r) => r.gateId),
      bypass.writeAudit,
    );
    if (consumed.bypassed && consumed.auditRecord) {
      return {
        passed: true,
        blocked: false,
        bypassed: true,
        results: results.map((r) => (r.blocked ? { ...r, status: "bypassed_once", blocked: false } : r)),
        summary: `Bypassed gate(s) once (${consumed.auditRecord.reason}): ${blockedResults.map((r) => r.gateId).join(", ")}`,
        auditRecord: consumed.auditRecord,
      };
    }
    if (consumed.error) {
      return {
        passed: false,
        blocked: true,
        bypassed: false,
        results,
        summary: `${summaryLines.join("\n")}\n${consumed.error}`,
        error: consumed.error,
      };
    }
  }

  return {
    passed: false,
    blocked: true,
    bypassed: false,
    results,
    summary: summaryLines.join("\n"),
  };
}
