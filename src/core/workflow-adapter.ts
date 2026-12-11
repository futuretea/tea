import { spawn } from "node:child_process";
import type { AdapterConfig, AdapterHook } from "./config-schema.js";
import { type TrustCheckResult, computeAdapterTrustTarget, verifyTrust } from "./trust-ledger.js";

export interface AdapterRequest {
  protocolVersion: "1";
  hook: AdapterHook;
  cwd: string;
  sessionId: string;
  mode: string;
  changedFiles?: string[];
}

export interface AdapterResponse {
  ok: boolean;
  statusText?: string;
  promptSection?: { name: string; content: string };
  diagnostics?: Array<{ level: "info" | "warn" | "error"; message: string }>;
  blockSettle?: boolean;
}

export interface AdapterExecResult {
  status: "ok" | "untrusted" | "hash_drift" | "ledger_corrupt" | "error" | "timeout";
  response?: AdapterResponse;
  trustCheck?: TrustCheckResult;
  error?: string;
  durationMs: number;
}

export const SYSTEM_PROMPT_SECTION_NAME = /^[a-z][a-z0-9_-]*$/;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const VALID_DIAG_LEVELS = new Set(["info", "warn", "error"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateAdapterResponse(raw: unknown): { response?: AdapterResponse; error?: string } {
  if (!isRecord(raw) || typeof raw.ok !== "boolean") {
    return { error: "Adapter output must be a JSON object with boolean field 'ok'" };
  }
  const response: AdapterResponse = { ok: raw.ok };
  if (raw.statusText !== undefined) {
    if (typeof raw.statusText !== "string") return { error: "Adapter 'statusText' must be a string" };
    response.statusText = raw.statusText;
  }
  if (raw.blockSettle !== undefined) {
    if (typeof raw.blockSettle !== "boolean") return { error: "Adapter 'blockSettle' must be a boolean" };
    response.blockSettle = raw.blockSettle;
  }
  if (raw.promptSection !== undefined) {
    if (
      !isRecord(raw.promptSection) ||
      typeof raw.promptSection.name !== "string" ||
      typeof raw.promptSection.content !== "string"
    ) {
      return { error: "Adapter 'promptSection' must have string 'name' and 'content'" };
    }
    if (!SYSTEM_PROMPT_SECTION_NAME.test(raw.promptSection.name) || raw.promptSection.name === "preamble") {
      return {
        error: `Invalid adapter promptSection name '${raw.promptSection.name}' (must match ${SYSTEM_PROMPT_SECTION_NAME} and not be 'preamble')`,
      };
    }
    response.promptSection = { name: raw.promptSection.name, content: raw.promptSection.content };
  }
  if (raw.diagnostics !== undefined) {
    if (!Array.isArray(raw.diagnostics)) return { error: "Adapter 'diagnostics' must be an array" };
    const diagnostics: Array<{ level: "info" | "warn" | "error"; message: string }> = [];
    for (const item of raw.diagnostics) {
      if (
        !isRecord(item) ||
        typeof item.level !== "string" ||
        !VALID_DIAG_LEVELS.has(item.level) ||
        typeof item.message !== "string"
      ) {
        return { error: "Adapter 'diagnostics' entries must have level (info|warn|error) and string message" };
      }
      diagnostics.push({ level: item.level as "info" | "warn" | "error", message: item.message });
    }
    response.diagnostics = diagnostics;
  }
  return { response };
}

export async function runWorkflowAdapter(
  teaHome: string,
  adapter: AdapterConfig,
  request: AdapterRequest,
): Promise<AdapterExecResult> {
  const start = Date.now();
  const computed = computeAdapterTrustTarget(adapter, request.cwd);
  if ("error" in computed) {
    return { status: "error", error: computed.error, durationMs: Date.now() - start };
  }

  const trustCheck = verifyTrust(teaHome, computed);
  if (trustCheck.status !== "trusted") {
    const status = trustCheck.status === "target_missing" ? "error" : trustCheck.status;
    return {
      status,
      trustCheck,
      error: trustCheck.reason ?? `Adapter trust check failed: ${trustCheck.status}`,
      durationMs: Date.now() - start,
    };
  }

  const bin = adapter.command[0];
  if (!bin) {
    return { status: "error", trustCheck, error: `Adapter '${adapter.id}' has an empty command`, durationMs: Date.now() - start };
  }
  const args = adapter.command.slice(1);
  const timeoutMs = adapter.timeoutMs > 0 ? adapter.timeoutMs : 10_000;

  return await new Promise<AdapterExecResult>((resolveResult) => {
    const child = spawn(bin, args, {
      cwd: request.cwd,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const finish = (res: AdapterExecResult) => {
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
        status: "timeout",
        trustCheck,
        error: `Adapter '${adapter.id}' timed out after ${timeoutMs}ms`,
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
    child.on("error", (err) => {
      finish({
        status: "error",
        trustCheck,
        error: `Failed to spawn adapter '${adapter.id}': ${err.message}`,
        durationMs: Date.now() - start,
      });
    });
    child.on("close", (code) => {
      if (timedOut) return;
      if (code !== 0) {
        finish({
          status: "error",
          trustCheck,
          error: `Adapter '${adapter.id}' exited with code ${code}: ${stderr.trim()}`,
          durationMs: Date.now() - start,
        });
        return;
      }
      try {
        const parsed: unknown = JSON.parse(stdout.trim());
        const validated = validateAdapterResponse(parsed);
        if (validated.error || !validated.response) {
          finish({ status: "error", trustCheck, error: validated.error ?? "Invalid adapter response", durationMs: Date.now() - start });
          return;
        }
        finish({ status: "ok", response: validated.response, trustCheck, durationMs: Date.now() - start });
      } catch (err) {
        finish({
          status: "error",
          trustCheck,
          error: `Adapter '${adapter.id}' returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
          durationMs: Date.now() - start,
        });
      }
    });

    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(request));
  });
}
