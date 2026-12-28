import { spawn } from "node:child_process";
import { redactHighConfidenceSecrets } from "../../guard/secret-redact.js";
import { resolveBundledToolBinary } from "../bundled-tools.js";
import type { TeaMcpEnsureInput } from "./session-key.js";
import { resolveTeaMcpChildEnv } from "./session-key.js";

export type { TeaMcpEnsureInput };

export interface TeaMcpServerMetadata {
  readonly session?: string;
  readonly protocolVersion?: string;
  readonly serverInfo?: unknown;
  readonly capabilities?: Record<string, unknown>;
  readonly instructions?: string | null;
  readonly hasResources?: boolean;
}

export type TeaMcpEnsureResult =
  | {
      readonly ok: true;
      readonly status: "reused" | "connected";
      readonly name: string;
      readonly protocolVersion?: string;
      readonly profile?: string | null;
      readonly authGrant?: string | null;
      readonly authProvider?: string | null;
      readonly authServerUrl?: string | null;
      readonly authOriginFallback?: boolean;
      readonly metadata: TeaMcpServerMetadata;
    }
  | {
      readonly ok: false;
      readonly needsAuth: boolean;
      readonly unsupportedCommand?: boolean;
      readonly message: string;
      readonly hint?: string;
    };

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

export interface TeaMcpSessionSummary {
  readonly name: string;
  readonly status: string;
  readonly transport?: string;
  readonly target?: string;
  readonly protocolVersion?: string | null;
  readonly profile?: string | null;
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

export async function ensureTeaMcpSession(params: {
  readonly teaHome: string;
  readonly input: TeaMcpEnsureInput;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
}): Promise<TeaMcpEnsureResult> {
  const timeoutMs = ((params.input.timeoutSecs ?? 60) + 10) * 1000;
  const res = await execTeaMcp({
    teaHome: params.teaHome,
    args: ["session", "ensure", "--from-stdin", "--json"],
    stdinText: `${JSON.stringify(params.input)}\n`,
    env: params.env,
    signal: params.signal,
    timeoutMs,
  });
  if (res.code === 0) {
    try {
      const parsed = JSON.parse(res.stdout.trim()) as {
        status?: "reused" | "connected";
        name?: string;
        protocolVersion?: string;
        profile?: string | null;
        authGrant?: string | null;
        authProvider?: string | null;
        authServerUrl?: string | null;
        authOriginFallback?: boolean;
        metadata?: TeaMcpServerMetadata;
      };
      return {
        ok: true,
        status: parsed.status === "reused" ? "reused" : "connected",
        name: parsed.name ?? params.input.name,
        protocolVersion: parsed.protocolVersion,
        profile: parsed.profile,
        authGrant: parsed.authGrant,
        authProvider: parsed.authProvider,
        authServerUrl: parsed.authServerUrl,
        authOriginFallback: parsed.authOriginFallback === true,
        metadata: parsed.metadata ?? {},
      };
    } catch (err) {
      return {
        ok: false,
        needsAuth: false,
        message: `Malformed tea-mcp ensure JSON: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  const err = parseStructuredStderrError(res.stderr);
  const unsupportedCommand =
    (res.code === 1 || res.code === 2) &&
    /unrecognized subcommand\s+['`"]?ensure['`"]?/i.test(res.stderr);
  return {
    ok: false,
    needsAuth: res.code === 4 && err.category === "needs_auth",
    ...(unsupportedCommand ? { unsupportedCommand: true } : {}),
    message: err.message,
    ...(err.hint ? { hint: err.hint } : {}),
  };
}

export interface TeaMcpOAuthLoginParams {
  readonly teaHome: string;
  readonly serverUrl: string;
  readonly profile?: string;
  readonly scope?: string;
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly clientName?: string;
  readonly clientMetadataUrl?: string;
  readonly callbackPort?: number;
  readonly insecure?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  readonly onAuthorizationUrl?: (url: string) => void;
}

export interface TeaMcpOAuthLoginHandle {
  readonly submitRedirectUrl: (redirectUrl: string) => void;
  readonly done: Promise<{ readonly ok: true; readonly raw: unknown } | { readonly ok: false; readonly message: string; readonly cancelled?: boolean }>;
}

type OAuthLoginOutcome =
  | { readonly ok: true; readonly raw: unknown }
  | { readonly ok: false; readonly message: string; readonly cancelled?: boolean };

function buildOAuthLoginArgs(prefixArgs: readonly string[], params: TeaMcpOAuthLoginParams): string[] {
  const args = [
    ...prefixArgs,
    "auth",
    "login",
    params.serverUrl,
    "--profile",
    params.profile || "default",
    "--progress-jsonl",
    "--redirect-url-stdin",
    "--json",
  ];
  const pairs: Array<[string, string | undefined]> = [
    ["--scope", params.scope],
    ["--client-id", params.clientId],
    ["--client-name", params.clientName],
    ["--client-metadata-url", params.clientMetadataUrl],
    ["--callback-port", params.callbackPort ? String(params.callbackPort) : undefined],
  ];
  for (const [flag, val] of pairs) {
    if (val) args.push(flag, val);
  }
  if (params.insecure) args.push("--insecure");
  return args;
}

function consumeOAuthStderrLines(
  buffer: string,
  onAuthorizationUrl?: (url: string) => void,
): string {
  let rem = buffer;
  let nl = rem.indexOf("\n");
  while (nl !== -1) {
    const line = rem.slice(0, nl).trim();
    rem = rem.slice(nl + 1);
    try {
      const evt = JSON.parse(line) as { event?: unknown; url?: unknown };
      if (evt.event === "authorization_url" && typeof evt.url === "string") {
        onAuthorizationUrl?.(evt.url);
      }
    } catch (err) {
      void err;
    }
    nl = rem.indexOf("\n");
  }
  return rem;
}

function resolveOAuthCloseOutcome(code: number | null, stdout: string, rawStderr: string): OAuthLoginOutcome {
  if (code === 0) {
    try {
      return { ok: true, raw: JSON.parse(stdout.trim() || "{}") };
    } catch (err) {
      void err;
      return { ok: true, raw: {} };
    }
  }
  if (code === 130) return { ok: false, message: "Sign-in cancelled.", cancelled: true };
  const parsed = parseStructuredStderrError(rawStderr);
  return { ok: false, message: parsed.hint ? `${parsed.message} (${parsed.hint})` : parsed.message };
}

export function startTeaMcpOAuthLogin(params: TeaMcpOAuthLoginParams): TeaMcpOAuthLoginHandle {
  if (params.signal?.aborted) {
    return {
      submitRedirectUrl: () => {},
      done: Promise.resolve({ ok: false, message: "Sign-in cancelled.", cancelled: true }),
    };
  }
  const baseEnv = resolveTeaMcpChildEnv(params.teaHome, params.env);
  const resolved = resolveBundledToolBinary("tea-mcp", baseEnv);
  if (!resolved) {
    return {
      submitRedirectUrl: () => {},
      done: Promise.resolve({ ok: false, message: "Bundled tea-mcp binary is unavailable." }),
    };
  }
  const args = buildOAuthLoginArgs(resolved.prefixArgs, params);
  const childEnv: NodeJS.ProcessEnv = params.clientSecret
    ? { ...baseEnv, TEA_MCP_CLIENT_SECRET: params.clientSecret }
    : baseEnv;

  const child = spawn(resolved.command, args, { env: childEnv, shell: false, stdio: ["pipe", "pipe", "pipe"] });
  child.stdin.on("error", () => {});
  const submitRedirectUrl = (redirectUrl: string) => {
    if (!child.stdin.destroyed) {
      child.stdin.write(`${redirectUrl.trim()}\n`);
      child.stdin.end();
    }
  };

  const done = new Promise<OAuthLoginOutcome>((resolvePromise) => {
    let stdout = "";
    let stderrBuf = "";
    let rawStderr = "";
    let settled = false;
    const finish = (result: OAuthLoginOutcome) => {
      if (settled) return;
      settled = true;
      params.signal?.removeEventListener("abort", onAbort);
      resolvePromise(result);
    };
    const onAbort = () => {
      child.kill("SIGINT");
      finish({ ok: false, message: "Sign-in cancelled.", cancelled: true });
    };
    if (params.signal?.aborted) {
      onAbort();
      return;
    }
    params.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => {
      rawStderr += chunk;
      stderrBuf = consumeOAuthStderrLines(stderrBuf + chunk, params.onAuthorizationUrl);
    });
    child.on("error", (err) => finish({ ok: false, message: err.message }));
    child.on("close", (code) => finish(resolveOAuthCloseOutcome(code, stdout, rawStderr)));
  });

  return { submitRedirectUrl, done };
}

export async function loginTeaMcpBearer(params: {
  readonly teaHome: string;
  readonly serverUrl: string;
  readonly token: string;
  readonly profile?: string;
  readonly insecure?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
}): Promise<
  | { readonly ok: true; readonly profile: TeaMcpAuthProfileSummary }
  | { readonly ok: false; readonly unsupportedCommand?: boolean; readonly message: string; readonly hint?: string }
> {
  const args = [
    "auth",
    "login",
    params.serverUrl,
    "--profile",
    params.profile || "default",
    "--token-stdin",
    "--grant",
    "bearer",
    "--json",
  ];
  if (params.insecure) args.push("--insecure");
  const res = await execTeaMcp({
    teaHome: params.teaHome,
    args,
    stdinText: `${params.token}\n`,
    env: params.env,
    signal: params.signal,
    timeoutMs: 15_000,
  });
  if (res.code === 0) {
    try {
      const profile = JSON.parse(res.stdout.trim()) as TeaMcpAuthProfileSummary;
      return { ok: true, profile };
    } catch {
      return {
        ok: true,
        profile: {
          profile: params.profile || "default",
          serverUrl: params.serverUrl,
          grant: "bearer",
        },
      };
    }
  }
  const err = parseStructuredStderrError(res.stderr);
  const unsupportedCommand =
    (res.code === 1 || res.code === 2) &&
    /(?:invalid value\s+['`"]?bearer['`"]?|unexpected argument\s+['`"]?--token-stdin['`"]?)/i.test(res.stderr);
  return {
    ok: false,
    ...(unsupportedCommand ? { unsupportedCommand: true } : {}),
    message: unsupportedCommand
      ? "tea-mcp binary does not support '--grant bearer'; upgrade @futuretea/tea-mcp or update TEA_MCP_BIN."
      : err.message,
    ...(err.hint ? { hint: err.hint } : {}),
  };
}

export async function listTeaMcpAuthProfiles(params: {
  readonly teaHome: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
}): Promise<TeaMcpAuthProfileSummary[]> {
  const res = await execTeaMcp({
    teaHome: params.teaHome,
    args: ["auth", "list", "--json"],
    env: params.env,
    signal: params.signal,
    timeoutMs: 10_000,
  });
  if (res.code !== 0) return [];
  try {
    const parsed = JSON.parse(res.stdout.trim()) as unknown;
    return Array.isArray(parsed) ? (parsed as TeaMcpAuthProfileSummary[]) : [];
  } catch {
    return [];
  }
}

export async function logoutTeaMcpOAuth(params: {
  readonly teaHome: string;
  readonly serverUrl: string;
  readonly profile?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<{ readonly ok: boolean; readonly removed: boolean; readonly message?: string }> {
  const res = await execTeaMcp({
    teaHome: params.teaHome,
    args: ["auth", "logout", params.serverUrl, "--profile", params.profile || "default", "--json"],
    env: params.env,
    timeoutMs: 15_000,
  });
  if (res.code !== 0) {
    return { ok: false, removed: false, message: parseStructuredStderrError(res.stderr).message };
  }
  try {
    const parsed = JSON.parse(res.stdout.trim()) as { removed?: boolean };
    return { ok: true, removed: Boolean(parsed.removed) };
  } catch {
    return { ok: true, removed: false };
  }
}

export async function closeTeaMcpSession(params: {
  readonly teaHome: string;
  readonly sessionName: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<boolean> {
  const res = await execTeaMcp({
    teaHome: params.teaHome,
    args: ["session", "close", params.sessionName],
    env: params.env,
    timeoutMs: 10_000,
  });
  return res.code === 0;
}

export async function listTeaMcpSessions(params: {
  readonly teaHome: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<TeaMcpSessionSummary[]> {
  const res = await execTeaMcp({
    teaHome: params.teaHome,
    args: ["session", "list", "--json"],
    env: params.env,
    timeoutMs: 10_000,
  });
  if (res.code !== 0) return [];
  try {
    const parsed = JSON.parse(res.stdout.trim()) as unknown;
    return Array.isArray(parsed) ? (parsed as TeaMcpSessionSummary[]) : [];
  } catch {
    return [];
  }
}

export async function readTeaMcpSessionLogs(params: {
  readonly teaHome: string;
  readonly sessionName: string;
  readonly lines?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<string> {
  const res = await execTeaMcp({
    teaHome: params.teaHome,
    args: ["session", "logs", params.sessionName, "-n", String(params.lines ?? 40)],
    env: params.env,
    timeoutMs: 10_000,
  });
  if (res.code !== 0) return parseStructuredStderrError(res.stderr).message;
  return res.stdout.trim() || "(no bridge logs yet)";
}
