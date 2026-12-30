import { spawn } from "node:child_process";
import { resolveBundledToolBinary } from "../bundled-tools.js";
import { type TeaMcpAuthProfileSummary, execTeaMcp, parseStructuredStderrError } from "./exec-cli.js";
import { resolveTeaMcpChildEnv } from "./session-key.js";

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
  readonly done: Promise<
    | { readonly ok: true; readonly raw: unknown }
    | { readonly ok: false; readonly message: string; readonly cancelled?: boolean }
  >;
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
