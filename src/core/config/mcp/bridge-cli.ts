import {
  type TeaMcpAuthProfileSummary,
  type TeaMcpExecResult,
  execTeaMcp,
  parseStructuredStderrError,
} from "./exec-cli.js";
import type { TeaMcpEnsureInput } from "./session-key.js";

export type { TeaMcpAuthProfileSummary, TeaMcpEnsureInput, TeaMcpExecResult };
export { execTeaMcp, parseStructuredStderrError };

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
      readonly authExpiresAt?: string | null;
      readonly metadata: TeaMcpServerMetadata;
    }
  | {
      readonly ok: false;
      readonly needsAuth: boolean;
      readonly unsupportedCommand?: boolean;
      readonly message: string;
      readonly hint?: string;
    };

export interface TeaMcpSessionSummary {
  readonly name: string;
  readonly status: string;
  readonly transport?: string;
  readonly target?: string;
  readonly protocolVersion?: string | null;
  readonly profile?: string | null;
  readonly lastSeenAt?: string;
}

export type TeaMcpAuthProfileListResult =
  | { readonly ok: true; readonly profiles: TeaMcpAuthProfileSummary[] }
  | { readonly ok: false; readonly message: string; readonly hint?: string };

export type TeaMcpSessionListResult =
  | { readonly ok: true; readonly sessions: TeaMcpSessionSummary[] }
  | { readonly ok: false; readonly message: string; readonly hint?: string };

export type TeaMcpCloseSessionResult =
  | { readonly ok: true; readonly closed: boolean }
  | { readonly ok: false; readonly message: string; readonly hint?: string };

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
        authExpiresAt?: string | null;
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
        authExpiresAt: parsed.authExpiresAt ?? null,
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

export {
  type TeaMcpOAuthLoginHandle,
  type TeaMcpOAuthLoginParams,
  loginTeaMcpBearer,
  startTeaMcpOAuthLogin,
} from "./oauth-cli.js";

async function queryJsonArrayFromTeaMcp<T>(params: {
  readonly teaHome: string;
  readonly args: readonly string[];
  readonly label: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
}): Promise<{ readonly ok: true; readonly items: T[] } | { readonly ok: false; readonly message: string; readonly hint?: string }> {
  const res = await execTeaMcp({
    teaHome: params.teaHome,
    args: params.args,
    env: params.env,
    signal: params.signal,
    timeoutMs: 10_000,
  });
  if (res.code !== 0) {
    const err = parseStructuredStderrError(res.stderr);
    return { ok: false, message: err.message, ...(err.hint ? { hint: err.hint } : {}) };
  }
  try {
    const parsed = JSON.parse(res.stdout.trim()) as unknown;
    if (!Array.isArray(parsed)) {
      return { ok: false, message: `Malformed tea-mcp ${params.label} JSON: expected an array.` };
    }
    return { ok: true, items: parsed as T[] };
  } catch (err) {
    return {
      ok: false,
      message: `Malformed tea-mcp ${params.label} JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export async function queryTeaMcpAuthProfiles(params: {
  readonly teaHome: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
}): Promise<TeaMcpAuthProfileListResult> {
  const res = await queryJsonArrayFromTeaMcp<TeaMcpAuthProfileSummary>({
    ...params,
    args: ["auth", "list", "--json"],
    label: "auth list",
  });
  return res.ok ? { ok: true, profiles: res.items } : res;
}

export async function listTeaMcpAuthProfiles(params: {
  readonly teaHome: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
}): Promise<TeaMcpAuthProfileSummary[]> {
  const res = await queryTeaMcpAuthProfiles(params);
  return res.ok ? res.profiles : [];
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

export async function closeTeaMcpSessionDetailed(params: {
  readonly teaHome: string;
  readonly sessionName: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
}): Promise<TeaMcpCloseSessionResult> {
  const res = await execTeaMcp({
    teaHome: params.teaHome,
    args: ["session", "close", params.sessionName, "--json"],
    env: params.env,
    signal: params.signal,
    timeoutMs: 10_000,
  });
  if (res.code === 0) return { ok: true, closed: true };
  const err = parseStructuredStderrError(res.stderr);
  if (res.code === 5 || err.category === "not_found") {
    return { ok: true, closed: false };
  }
  return { ok: false, message: err.message, ...(err.hint ? { hint: err.hint } : {}) };
}

export async function closeTeaMcpSession(params: {
  readonly teaHome: string;
  readonly sessionName: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<boolean> {
  const res = await closeTeaMcpSessionDetailed(params);
  return res.ok && res.closed;
}

export async function queryTeaMcpSessions(params: {
  readonly teaHome: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
}): Promise<TeaMcpSessionListResult> {
  const res = await queryJsonArrayFromTeaMcp<TeaMcpSessionSummary>({
    ...params,
    args: ["session", "list", "--json"],
    label: "session list",
  });
  return res.ok ? { ok: true, sessions: res.items } : res;
}

export async function listTeaMcpSessions(params: {
  readonly teaHome: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<TeaMcpSessionSummary[]> {
  const res = await queryTeaMcpSessions(params);
  return res.ok ? res.sessions : [];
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
