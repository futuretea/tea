import { spawn } from "node:child_process";
import type { GateConfig, GateTrigger } from "./config-layers.js";
import { type TrustCheckResult, verifyProjectTrust } from "./trust-ledger.js";

export type GateStatus =
  | "passed"
  | "violation"
  | "env_error"
  | "missing_warn"
  | "untrusted_block"
  | "bypassed_once";

export interface GateRunContext {
  teaHome: string;
  cwd: string;
  trigger: GateTrigger;
  env?: NodeJS.ProcessEnv;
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
const MAX_SUMMARY_CHARS = 1200;

function truncateOutput(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_SUMMARY_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_SUMMARY_CHARS)}\n...[truncated]`;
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

function preflightSingleGate(gate: GateConfig, ctx: GateRunContext, start: number): GateRunResult | null {
  if (gate.requiresTrust) {
    const trustCheck = verifyProjectTrust(ctx.teaHome, ctx.cwd);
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

function spawnGateProcess(
  gate: GateConfig,
  bin: string,
  args: string[],
  ctx: GateRunContext,
  timeoutMs: number,
  start: number,
): Promise<GateRunResult> {
  return new Promise<GateRunResult>((resolveResult) => {
    const child = spawn(bin, args, {
      cwd: ctx.cwd,
      env: ctx.env ?? process.env,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const finish = (res: GateRunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveResult(res);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 500).unref();
      finish({
        gateId: gate.id,
        status: "env_error",
        blocked: true,
        exitCode: null,
        summary: `Gate '${gate.id}' timed out after ${timeoutMs}ms (environment/runtime error).`,
        output: truncateOutput(`${stdout}\n${stderr}`),
        durationMs: Date.now() - start,
      });
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT_BYTES) {
        stdout += chunk.toString("utf8").slice(0, MAX_OUTPUT_BYTES - stdout.length);
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_OUTPUT_BYTES) {
        stderr += chunk.toString("utf8").slice(0, MAX_OUTPUT_BYTES - stderr.length);
      }
    });

    child.on("error", (err) => finish(mapGateSpawnError(gate, bin, err, start)));
    child.on("close", (code) => {
      if (!timedOut) finish(mapGateCloseResult(gate, code, stdout, stderr, start));
    });
  });
}

export async function runSingleGate(gate: GateConfig, ctx: GateRunContext): Promise<GateRunResult> {
  const start = Date.now();
  const blocked = preflightSingleGate(gate, ctx, start);
  if (blocked) return blocked;

  const bin = gate.command[0]!;
  const args = gate.command.slice(1);
  const timeoutMs = gate.timeoutMs > 0 ? gate.timeoutMs : 60_000;
  return await spawnGateProcess(gate, bin, args, ctx, timeoutMs, start);
}

export async function runGatesForTrigger(
  gates: GateConfig[],
  ctx: GateRunContext,
  bypass?: { manager: GateBypassManager; writeAudit: (record: GateBypassAuditRecord) => void },
): Promise<GateSuiteResult> {
  const applicable = gates.filter((g) => g.enabled && g.triggers.includes(ctx.trigger));
  const results: GateRunResult[] = [];
  for (const gate of applicable) {
    results.push(await runSingleGate(gate, ctx));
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

  const hasUntrusted = blockedResults.some((r) => r.status === "untrusted_block");
  if (bypass && !hasUntrusted) {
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
