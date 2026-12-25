/**
 * Strictly opt-in (`guardrails.rtkBridge: true`, default false) transparent `rtk`
 * CLI output compression bridge. Reuses a user-installed `rtk` binary on PATH,
 * runs strictly AFTER all `evaluateToolCallGuardrail` checks inspect the original
 * command, and falls back silently to the original command on any error/timeout.
 */

import { execFile } from "node:child_process";
import { scrubSubprocessEnv } from "../subprocess-env.js";

const MAX_REWRITE_CACHE = 128;
const RTK_REWRITE_TIMEOUT_MS = 1_500;
const RTK_MAX_BUFFER_BYTES = 64 * 1024;

const SHELL_COMPOUND_RE = /[|&;<>`$\n\r()]/;

const SIMPLE_RTK_PREFIXES: readonly RegExp[] = [
  /^git\s+(?:status|diff|log|show|branch)\b/,
  /^(?:pnpm|npm|yarn|bun)\s+(?:test|exec\s+vitest|run\s+test|run\s+lint)\b/,
  /^(?:vitest|jest|pytest|tsc|eslint|oxlint)\b/,
  /^cargo\s+(?:test|clippy|check|build)\b/,
  /^go\s+(?:test|vet|build)\b/,
];

export interface RtkRewriteExecResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly enoent?: boolean;
}

export type RtkRewriteRunner = (
  command: string,
  env: NodeJS.ProcessEnv,
) => Promise<RtkRewriteExecResult>;

function defaultRtkRewriteRunner(command: string, env: NodeJS.ProcessEnv): Promise<RtkRewriteExecResult> {
  return new Promise((resolve) => {
    execFile(
      "rtk",
      ["rewrite", "--", command],
      {
        shell: false,
        timeout: RTK_REWRITE_TIMEOUT_MS,
        maxBuffer: RTK_MAX_BUFFER_BYTES,
        env: scrubSubprocessEnv(env),
      },
      (err, stdout) => {
        if (err) {
          const code = (err as NodeJS.ErrnoException).code;
          resolve({ ok: false, stdout: "", enoent: code === "ENOENT" });
          return;
        }
        resolve({ ok: true, stdout: typeof stdout === "string" ? stdout.trim() : "" });
      },
    );
  });
}

export function isSimpleRtkEligibleCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed || trimmed.startsWith("rtk ") || trimmed === "rtk") return false;
  if (SHELL_COMPOUND_RE.test(trimmed)) return false;
  return SIMPLE_RTK_PREFIXES.some((re) => re.test(trimmed));
}

export class RtkCommandBridge {
  private readonly cache = new Map<string, string | null>();
  private readonly inflight = new Map<string, Promise<string | null>>();
  private binaryUnavailable = false;
  private readonly runner: RtkRewriteRunner;

  constructor(runner: RtkRewriteRunner = defaultRtkRewriteRunner) {
    this.runner = runner;
  }

  private setCache(key: string, value: string | null): void {
    if (this.cache.has(key)) this.cache.delete(key);
    this.cache.set(key, value);
    while (this.cache.size > MAX_REWRITE_CACHE) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
      else break;
    }
  }

  async maybeRewrite(command: string, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
    if (this.binaryUnavailable) return undefined;
    const trimmed = command.trim();
    if (!trimmed || trimmed.startsWith("rtk ") || trimmed === "rtk") return undefined;

    if (this.cache.has(trimmed)) {
      const cached = this.cache.get(trimmed);
      return cached ?? undefined;
    }

    const pending = this.inflight.get(trimmed);
    if (pending) {
      const resolved = await pending;
      return resolved ?? undefined;
    }

    const promise = this.resolveRewrite(trimmed, env);
    this.inflight.set(trimmed, promise);
    try {
      const result = await promise;
      return result ?? undefined;
    } finally {
      this.inflight.delete(trimmed);
    }
  }

  private async resolveRewrite(trimmed: string, env: NodeJS.ProcessEnv): Promise<string | null> {
    const res = await this.runner(trimmed, env);
    if (res.enoent) {
      this.binaryUnavailable = true;
      return null;
    }
    if (res.ok && res.stdout && res.stdout !== trimmed) {
      this.setCache(trimmed, res.stdout);
      return res.stdout;
    }
    this.setCache(trimmed, null);
    return null;
  }

  reset(): void {
    this.cache.clear();
    this.inflight.clear();
    this.binaryUnavailable = false;
  }
}
