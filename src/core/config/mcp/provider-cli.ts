import { spawn } from "node:child_process";
import { redactHighConfidenceSecrets } from "../../guard/secret-redact.js";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { resolveBundledToolBinary } from "../bundled-tools.js";
import { execTeaMcp, parseStructuredStderrError } from "./bridge-cli.js";
import { resolveTeaMcpChildEnv } from "./session-key.js";

export interface TeaMcpCredentialProviderRecord {
  readonly name: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly config?: unknown;
  readonly timeoutSecs: number;
  readonly loginTimeoutSecs: number;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export type TeaMcpExecProgressEvent =
  | {
      readonly event: "device_code";
      readonly verificationUri: string;
      readonly userCode: string;
      readonly expiresIn?: number;
      readonly message?: string;
    }
  | {
      readonly event: "authorization_url";
      readonly url: string;
      readonly message?: string;
    }
  | {
      readonly event: "status";
      readonly message: string;
    };

export type TeaMcpProviderListResult =
  | { readonly ok: true; readonly providers: TeaMcpCredentialProviderRecord[] }
  | { readonly ok: false; readonly unsupportedCommand?: boolean; readonly message: string; readonly hint?: string };

export type TeaMcpProviderAddResult =
  | { readonly ok: true; readonly provider: TeaMcpCredentialProviderRecord }
  | { readonly ok: false; readonly unsupportedCommand?: boolean; readonly message: string; readonly hint?: string };

export interface TeaMcpExecLoginParams {
  readonly teaHome: string;
  readonly serverUrl: string;
  readonly provider: string;
  readonly profile?: string;
  readonly scope?: string;
  readonly insecure?: boolean;
  readonly noOpen?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  readonly onProgress?: (event: TeaMcpExecProgressEvent) => void;
}

export type TeaMcpExecLoginOutcome =
  | { readonly ok: true; readonly raw: unknown }
  | { readonly ok: false; readonly message: string; readonly cancelled?: boolean };

export interface TeaMcpExecLoginHandle {
  readonly done: Promise<TeaMcpExecLoginOutcome>;
}

const UNSUPPORTED_PROVIDER_MSG =
  "tea-mcp binary does not support external credential providers; upgrade @futuretea/tea-mcp or update TEA_MCP_BIN.";

function isUnsupportedProviderError(code: number, stderr: string): boolean {
  return (
    (code === 1 || code === 2) &&
    /(?:unrecognized subcommand\s+['`"]?provider['`"]?|invalid value\s+['`"]?exec['`"]?)/i.test(stderr)
  );
}

const DISALLOWED_METADATA_HOSTS = new Set([
  "metadata",
  "metadata.google.internal",
  "metadata.azure.internal",
  "instance-data",
]);

function isLoopbackHost(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1") return true;
  if (/^127(?:\.\d{1,3}){3}$/.test(host)) return true;
  // WHATWG URL normalizes `[::ffff:127.0.0.1]` to `[::ffff:7f00:1]`
  return /^::ffff:(?:7f[0-9a-f]{2}:[0-9a-f]{1,4}|127(?:\.\d{1,3}){3})$/.test(host);
}

function isDisallowedAuthHost(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (DISALLOWED_METADATA_HOSTS.has(host)) return true;
  if (/^169\.254(?:\.\d{1,3}){2}$/.test(host) || /^0(?:\.\d{1,3}){3}$/.test(host) || host === "::") {
    return true;
  }
  return /^::ffff:(?:a9fe:[0-9a-f]{1,4}|[0-9a-f]{1,2}:[0-9a-f]{1,4}|169\.254(?:\.\d{1,3}){2}|0(?:\.\d{1,3}){3})$/.test(host);
}

export function isLoopbackTargetUrl(rawUrl: string): boolean {
  try {
    return isLoopbackHost(new URL(rawUrl.trim()).hostname);
  } catch {
    return false;
  }
}

export function parseSafeAuthOpenUrl(rawUrl: string, allowLoopback: boolean): string | null {
  if (/[\x00-\x1f\x7f]/.test(rawUrl)) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.username || parsed.password) return null;
    if (isDisallowedAuthHost(parsed.hostname)) return null;
    const loopback = isLoopbackHost(parsed.hostname);
    if (loopback && !allowLoopback) return null;
    if (parsed.protocol === "https:") return parsed.href;
    if (parsed.protocol === "http:" && allowLoopback && loopback) return parsed.href;
    return null;
  } catch {
    return null;
  }
}

export function isSafeAuthOpenUrl(rawUrl: string, allowLoopback: boolean): boolean {
  return parseSafeAuthOpenUrl(rawUrl, allowLoopback) !== null;
}

export function openExternalAuthUrl(url: string, allowLoopback = false): boolean {
  const normalized = parseSafeAuthOpenUrl(url, allowLoopback);
  if (!normalized) return false;
  const [cmd, args]: [string, string[]] =
    process.platform === "darwin"
      ? ["open", [normalized]]
      : process.platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", normalized]]
        : ["xdg-open", [normalized]];
  try {
    const child = spawn(cmd, args, { detached: true, shell: false, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export async function listTeaMcpCredentialProviders(params: {
  readonly teaHome: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
}): Promise<TeaMcpProviderListResult> {
  const res = await execTeaMcp({
    teaHome: params.teaHome,
    args: ["auth", "provider", "list", "--json"],
    env: params.env,
    signal: params.signal,
    timeoutMs: 10_000,
  });
  if (res.code === 0) {
    try {
      const parsed = JSON.parse(res.stdout.trim()) as unknown;
      return {
        ok: true,
        providers: Array.isArray(parsed) ? (parsed as TeaMcpCredentialProviderRecord[]) : [],
      };
    } catch (err) {
      return {
        ok: false,
        message: `Malformed tea-mcp auth provider list JSON: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  const unsupportedCommand = isUnsupportedProviderError(res.code, res.stderr);
  const err = parseStructuredStderrError(res.stderr);
  return {
    ok: false,
    ...(unsupportedCommand ? { unsupportedCommand: true } : {}),
    message: unsupportedCommand ? UNSUPPORTED_PROVIDER_MSG : err.message,
    ...(err.hint ? { hint: err.hint } : {}),
  };
}

export async function addTeaMcpCredentialProvider(params: {
  readonly teaHome: string;
  readonly name: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly envPairs?: readonly string[];
  readonly configJson?: string;
  readonly getTimeoutSecs?: number;
  readonly loginTimeoutSecs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
}): Promise<TeaMcpProviderAddResult> {
  const args = ["auth", "provider", "add", "--json", "--command", params.command];
  for (const a of params.args ?? []) args.push("--arg", a);
  for (const e of params.envPairs ?? []) args.push("--env", e);
  if (params.configJson) args.push("--config-json", params.configJson);
  if (params.getTimeoutSecs !== undefined) args.push("--get-timeout", String(params.getTimeoutSecs));
  if (params.loginTimeoutSecs !== undefined) args.push("--login-timeout", String(params.loginTimeoutSecs));
  args.push("--", params.name);

  const res = await execTeaMcp({
    teaHome: params.teaHome,
    args,
    env: params.env,
    signal: params.signal,
    timeoutMs: 10_000,
  });
  if (res.code === 0) {
    try {
      const provider = JSON.parse(res.stdout.trim()) as TeaMcpCredentialProviderRecord;
      return { ok: true, provider };
    } catch (err) {
      return {
        ok: false,
        message: `Malformed tea-mcp auth provider add JSON: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  const unsupportedCommand = isUnsupportedProviderError(res.code, res.stderr);
  const err = parseStructuredStderrError(res.stderr);
  return {
    ok: false,
    ...(unsupportedCommand ? { unsupportedCommand: true } : {}),
    message: unsupportedCommand ? UNSUPPORTED_PROVIDER_MSG : err.message,
    ...(err.hint ? { hint: err.hint } : {}),
  };
}

export async function removeTeaMcpCredentialProvider(params: {
  readonly teaHome: string;
  readonly name: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
}): Promise<{ readonly ok: boolean; readonly message?: string }> {
  const res = await execTeaMcp({
    teaHome: params.teaHome,
    args: ["auth", "provider", "remove", "--json", "--", params.name],
    env: params.env,
    signal: params.signal,
    timeoutMs: 10_000,
  });
  if (res.code === 0) return { ok: true };
  return { ok: false, message: parseStructuredStderrError(res.stderr).message };
}

function parseJsonRecord(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const raw = JSON.parse(trimmed) as unknown;
    return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function parseDeviceCodeEvent(
  parsed: Record<string, unknown>,
  allowLoopbackHttp: boolean,
  cleanMsg: string | undefined,
): TeaMcpExecProgressEvent | null {
  const rawUri = typeof parsed.verificationUri === "string" ? parsed.verificationUri : "";
  const uri = parseSafeAuthOpenUrl(rawUri, allowLoopbackHttp);
  const code = typeof parsed.userCode === "string" ? sanitizeTerminalInlineText(parsed.userCode).trim() : "";
  if (!uri || !code) return null;
  const expiresIn = typeof parsed.expiresIn === "number" && Number.isFinite(parsed.expiresIn) ? parsed.expiresIn : undefined;
  return {
    event: "device_code",
    verificationUri: uri,
    userCode: code,
    ...(expiresIn !== undefined ? { expiresIn } : {}),
    ...(cleanMsg ? { message: cleanMsg } : {}),
  };
}

function parseAuthUrlEvent(
  parsed: Record<string, unknown>,
  allowLoopbackHttp: boolean,
  cleanMsg: string | undefined,
): TeaMcpExecProgressEvent | null {
  const rawUrl = typeof parsed.url === "string" ? parsed.url : "";
  const url = parseSafeAuthOpenUrl(rawUrl, allowLoopbackHttp);
  if (!url) return null;
  return { event: "authorization_url", url, ...(cleanMsg ? { message: cleanMsg } : {}) };
}

function parseExecProgressLine(line: string, allowLoopbackHttp: boolean): TeaMcpExecProgressEvent | null {
  const parsed = parseJsonRecord(line);
  if (!parsed) return null;
  const cleanMsg =
    typeof parsed.message === "string"
      ? sanitizeTerminalInlineText(redactHighConfidenceSecrets(parsed.message).text)
      : undefined;
  if (parsed.event === "device_code") return parseDeviceCodeEvent(parsed, allowLoopbackHttp, cleanMsg);
  if (parsed.event === "authorization_url") return parseAuthUrlEvent(parsed, allowLoopbackHttp, cleanMsg);
  if (parsed.event === "status" && cleanMsg) return { event: "status", message: cleanMsg };
  return null;
}

function consumeExecProgressLines(
  buffer: string,
  allowLoopbackHttp: boolean,
  onProgress?: (event: TeaMcpExecProgressEvent) => void,
): string {
  let rem = buffer;
  let nl = rem.indexOf("\n");
  while (nl !== -1) {
    const evt = parseExecProgressLine(rem.slice(0, nl), allowLoopbackHttp);
    if (evt) onProgress?.(evt);
    rem = rem.slice(nl + 1);
    nl = rem.indexOf("\n");
  }
  return rem;
}

function buildExecLoginArgs(prefixArgs: readonly string[], params: TeaMcpExecLoginParams): string[] {
  const args = [
    ...prefixArgs,
    "auth",
    "login",
    "--profile",
    params.profile || "default",
    "--grant",
    "exec",
    "--provider",
    params.provider,
    "--progress-jsonl",
    "--json",
  ];
  if (params.noOpen !== false) args.push("--no-open");
  if (params.scope) args.push("--scope", params.scope);
  if (params.insecure) args.push("--insecure");
  args.push("--", params.serverUrl);
  return args;
}

function resolveExecCloseOutcome(code: number | null, stdout: string, rawStderr: string): TeaMcpExecLoginOutcome {
  if (code === 0) {
    try {
      return { ok: true, raw: JSON.parse(stdout.trim() || "{}") };
    } catch {
      return { ok: true, raw: {} };
    }
  }
  if (code === 130) return { ok: false, message: "Sign-in cancelled.", cancelled: true };
  const parsed = parseStructuredStderrError(rawStderr);
  return { ok: false, message: parsed.hint ? `${parsed.message} (${parsed.hint})` : parsed.message };
}

export function startTeaMcpExecLogin(params: TeaMcpExecLoginParams): TeaMcpExecLoginHandle {
  if (params.signal?.aborted) {
    return { done: Promise.resolve({ ok: false, message: "Sign-in cancelled.", cancelled: true }) };
  }
  const baseEnv = resolveTeaMcpChildEnv(params.teaHome, params.env);
  const resolved = resolveBundledToolBinary("tea-mcp", baseEnv);
  if (!resolved) {
    return { done: Promise.resolve({ ok: false, message: "Bundled tea-mcp binary is unavailable." }) };
  }
  const allowLoopbackHttp = isLoopbackTargetUrl(params.serverUrl);

  const child = spawn(resolved.command, buildExecLoginArgs(resolved.prefixArgs, params), {
    env: baseEnv,
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const done = new Promise<TeaMcpExecLoginOutcome>((resolvePromise) => {
    let stdout = "";
    let stderrBuf = "";
    let rawStderr = "";
    let settled = false;
    const finish = (outcome: TeaMcpExecLoginOutcome) => {
      if (settled) return;
      settled = true;
      params.signal?.removeEventListener("abort", onAbort);
      resolvePromise(outcome);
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
      stderrBuf = consumeExecProgressLines(stderrBuf + chunk, allowLoopbackHttp, params.onProgress);
    });
    child.on("error", (err) => finish({ ok: false, message: err.message }));
    child.on("close", (code) => {
      if (stderrBuf.trim()) {
        const evt = parseExecProgressLine(stderrBuf, allowLoopbackHttp);
        if (evt) params.onProgress?.(evt);
      }
      finish(resolveExecCloseOutcome(code, stdout, rawStderr));
    });
  });

  return { done };
}
