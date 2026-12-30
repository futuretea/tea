import { spawn } from "node:child_process";
import { redactHighConfidenceSecrets } from "../../guard/secret-redact.js";
import { resolveBundledToolBinary } from "../bundled-tools.js";
import { resolveTeaMcpChildEnv } from "./session-key.js";

export interface TeaMcpAuthProfileSummary {
  readonly profile: string;
  readonly serverUrl: string;
  readonly issuer?: string | null;
  readonly grant: string;
  readonly provider?: string | null;
  readonly account?: string | null;
  readonly scopes?: readonly string[];
  readonly expiresAt?: string | null;
  readonly storeBackend?: string;
}

export interface TeaMcpExecResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export function parseStructuredStderrError(stderr: string): {
  readonly category?: string;
  readonly message: string;
  readonly hint?: string;
} {
  const trimmed = stderr.trim();
  if (!trimmed) return { message: "tea-mcp exited with an error." };
  const safeStderr = redactHighConfidenceSecrets(trimmed).text;
  for (const line of safeStderr.split(/\r?\n/).reverse()) {
    try {
      const parsed = JSON.parse(line) as {
        error?: { category?: unknown; message?: unknown; hint?: unknown };
      };
      if (parsed?.error && typeof parsed.error.message === "string") {
        return {
          ...(typeof parsed.error.category === "string" ? { category: parsed.error.category } : {}),
          message: redactHighConfidenceSecrets(parsed.error.message).text,
          ...(typeof parsed.error.hint === "string"
            ? { hint: redactHighConfidenceSecrets(parsed.error.hint).text }
            : {}),
        };
      }
    } catch (err) {
      void err;
    }
  }
  return { message: safeStderr };
}

export async function execTeaMcp(params: {
  readonly teaHome: string;
  readonly args: readonly string[];
  readonly stdinText?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly extraEnv?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}): Promise<TeaMcpExecResult> {
  if (params.signal?.aborted) {
    return { code: 130, stdout: "", stderr: "Aborted." };
  }
  const baseEnv = resolveTeaMcpChildEnv(params.teaHome, params.env);
  const resolved = resolveBundledToolBinary("tea-mcp", baseEnv);
  if (!resolved) {
    return { code: 127, stdout: "", stderr: "Bundled tea-mcp binary is unavailable." };
  }
  const childEnv = params.extraEnv ? { ...baseEnv, ...params.extraEnv } : baseEnv;
  return await new Promise<TeaMcpExecResult>((resolvePromise) => {
    const child = spawn(resolved.command, [...resolved.prefixArgs, ...params.args], {
      env: childEnv,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    // Prevent unhandled async EPIPE errors if child exits before consuming stdin.
    child.stdin.on("error", () => {});
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      params.signal?.removeEventListener("abort", onAbort);
      resolvePromise({ code, stdout, stderr });
    };
    const onAbort = () => {
      child.kill("SIGINT");
      finish(130);
    };
    if (params.signal?.aborted) {
      child.kill("SIGINT");
      finish(130);
      return;
    }
    params.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = params.timeoutMs
      ? setTimeout(() => {
          child.kill("SIGKILL");
          finish(3);
        }, params.timeoutMs)
      : undefined;
    timer?.unref?.();

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", (err) => {
      stderr += err.message;
      finish(1);
    });
    child.on("close", (code) => finish(code ?? 1));
    if (params.stdinText !== undefined) {
      child.stdin.write(params.stdinText);
    }
    child.stdin.end();
  });
}
