import {
  type NativeMcpExposure,
  type NativeMcpHttpConfig,
  type NativeMcpServerConfig,
  type NativeMcpStdioConfig,
  normalizeExposureValue,
} from "../core/config/mcp/config.js";

const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface ParsedAddOptions {
  readonly server: string;
  readonly local: boolean;
  readonly config: NativeMcpServerConfig;
}

interface AddArgDraft {
  server?: string;
  local: boolean;
  url?: string;
  cwd?: string;
  exposure?: NativeMcpExposure;
  profile?: string;
  description?: string;
  insecure: boolean;
  clientId?: string;
  clientSecret?: string;
  callbackPort?: number;
  clientName?: string;
  clientRegistration?: "auto" | "cimd" | "dcr";
  headers: Record<string, string>;
  envMap: Record<string, string>;
  stdioCmd: string[];
}

function parseKeyValue(raw: string, flagName: string): [string, string] | null {
  const idx = raw.indexOf("=");
  if (idx <= 0) {
    process.stderr.write(`[tea mcp] ${flagName} expects KEY=VALUE, got "${raw}".\n`);
    return null;
  }
  return [raw.slice(0, idx), raw.slice(idx + 1)];
}

function applyAddOAuthOption(draft: AddArgDraft, arg: string, next: string): boolean {
  if (arg === "--oauth-client-id") { draft.clientId = next; return true; }
  if (arg === "--oauth-client-secret") { draft.clientSecret = next; return true; }
  if (arg === "--oauth-client-name") { draft.clientName = next; return true; }
  if (arg === "--oauth-callback-port") {
    const p = Number(next);
    if (!Number.isInteger(p) || p <= 0 || p > 65535) {
      process.stderr.write(`[tea mcp] Invalid --oauth-callback-port "${next}".\n`);
      return false;
    }
    draft.callbackPort = p;
    return true;
  }
  if (arg === "--oauth-client-registration") {
    if (next !== "auto" && next !== "cimd" && next !== "dcr") {
      process.stderr.write(`[tea mcp] Invalid --oauth-client-registration "${next}".\n`);
      return false;
    }
    draft.clientRegistration = next;
    return true;
  }
  return false;
}

function applyAddValueOption(draft: AddArgDraft, arg: string, next: string): boolean {
  if (arg === "--url") { draft.url = next; return true; }
  if (arg === "--cwd") { draft.cwd = next; return true; }
  if (arg === "--profile") { draft.profile = next; return true; }
  if (arg === "--description") { draft.description = next; return true; }
  if (arg === "--bearer-token-env-var") {
    if (!ENV_VAR_NAME_RE.test(next)) {
      process.stderr.write(`[tea mcp] Invalid --bearer-token-env-var "${next}" (expected env var name like MY_TOKEN).\n`);
      return false;
    }
    draft.headers.Authorization = `Bearer \${${next}}`;
    return true;
  }
  if (arg === "--header" || arg === "--env") {
    const kv = parseKeyValue(next, arg);
    if (!kv) return false;
    (arg === "--header" ? draft.headers : draft.envMap)[kv[0]] = kv[1];
    return true;
  }
  if (arg === "--exposure") {
    const norm = normalizeExposureValue(next);
    if (!norm) {
      process.stderr.write(`[tea mcp] Invalid --exposure "${next}" (expected codemode, deferred, direct, or hidden).\n`);
      return false;
    }
    draft.exposure = norm;
    return true;
  }
  if (arg.startsWith("--oauth-")) return applyAddOAuthOption(draft, arg, next);
  process.stderr.write(`[tea mcp] Unknown option "${arg}".\n`);
  return false;
}

function buildAddOAuthConfig(draft: AddArgDraft): NativeMcpHttpConfig["oauth"] {
  const oauth: Record<string, unknown> = {};
  if (draft.clientId) oauth.clientId = draft.clientId;
  if (draft.clientSecret) oauth.clientSecret = draft.clientSecret;
  if (draft.callbackPort) oauth.callbackPort = draft.callbackPort;
  if (draft.clientName) oauth.clientName = draft.clientName;
  if (draft.clientRegistration) oauth.clientRegistration = draft.clientRegistration;
  return Object.keys(oauth).length > 0 ? (oauth as NativeMcpHttpConfig["oauth"]) : undefined;
}

function buildAddServerConfig(draft: AddArgDraft): ParsedAddOptions | number {
  if (!draft.server) {
    process.stderr.write("[tea mcp] Usage: tea mcp add <server> (--url <url> | -- <command> [args...])\n");
    return 1;
  }
  const base: Record<string, unknown> = {};
  if (draft.exposure && draft.exposure !== "codemode") base.exposure = draft.exposure;
  if (draft.profile) base.profile = draft.profile;
  if (draft.description) base.description = draft.description;
  if (draft.insecure) base.insecure = true;

  if (draft.url) {
    if (draft.stdioCmd.length > 0) {
      process.stderr.write("[tea mcp] Cannot combine --url with a stdio command.\n");
      return 1;
    }
    const oauth = buildAddOAuthConfig(draft);
    const config: NativeMcpHttpConfig = {
      ...base,
      url: draft.url,
      ...(Object.keys(draft.headers).length > 0 ? { headers: draft.headers } : {}),
      ...(oauth ? { oauth } : {}),
    };
    return { server: draft.server, local: draft.local, config };
  }
  if (draft.stdioCmd.length === 0) {
    process.stderr.write("[tea mcp] Specify either --url <url> or -- <command> [args...].\n");
    return 1;
  }
  const config: NativeMcpStdioConfig = {
    ...base,
    command: draft.stdioCmd[0]!,
    ...(draft.stdioCmd.length > 1 ? { args: draft.stdioCmd.slice(1) } : {}),
    ...(Object.keys(draft.envMap).length > 0 ? { env: draft.envMap } : {}),
    ...(draft.cwd ? { cwd: draft.cwd } : {}),
  };
  return { server: draft.server, local: draft.local, config };
}

export function parseAddArgs(args: readonly string[], helpText: string): ParsedAddOptions | number {
  const draft: AddArgDraft = { local: false, insecure: false, headers: {}, envMap: {}, stdioCmd: [] };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") { draft.stdioCmd = args.slice(i + 1); break; }
    if (arg === "-h" || arg === "--help") { process.stdout.write(`${helpText}\n`); return 0; }
    if (arg === "-l" || arg === "--local") { draft.local = true; continue; }
    if (arg === "--insecure") { draft.insecure = true; continue; }
    if (!arg.startsWith("-")) {
      if (!draft.server) { draft.server = arg; continue; }
      draft.stdioCmd = args.slice(i);
      break;
    }
    const next = args[++i];
    if (next === undefined) {
      process.stderr.write(`[tea mcp] ${arg} requires a value.\n`);
      return 1;
    }
    if (!applyAddValueOption(draft, arg, next)) return 1;
  }
  return buildAddServerConfig(draft);
}
