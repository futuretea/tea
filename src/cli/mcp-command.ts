import { spawn } from "node:child_process";
import { resolveBundledToolBinary } from "../core/config/bundled-tools.js";
import {
  type NativeMcpServerEntry,
  loadNativeMcpConfig,
  resolveGlobalMcpConfigPath,
  resolveMcpConfigValue,
  resolveProjectMcpConfigPath,
  upsertMcpServerConfig,
} from "../core/config/mcp/config.js";
import {
  ensureTeaMcpSession,
  logoutTeaMcpOAuth,
} from "../core/config/mcp/bridge-cli.js";
import type { TeaMcpRegistryRecord } from "../core/config/mcp/registry-cli.js";
import {
  buildEnsureInputFromEntry,
  resolveTeaMcpChildEnv,
} from "../core/config/mcp/session-key.js";
import { resolveTeaHome } from "../core/config/paths/tea-paths.js";
import { redactHighConfidenceSecrets } from "../core/guard/secret-redact.js";
import { sanitizeTerminalInlineText } from "../core/guard/terminal-sanitize.js";
import { verifyProjectTrust } from "../core/trust-ledger.js";
import { runBundledToolCommand } from "./bundled-tool.js";
import { parseAddArgs } from "./mcp-add-args.js";
import {
  runMcpList,
  runMcpReconnect,
  runMcpRemove,
  runMcpToggleEnabled,
} from "./mcp-lifecycle.js";
import {
  closeLoggedOutBridges,
  findConfiguredRegistry,
  findSharedOriginBearerWarning,
  isRegistryAddArgs,
  resolveLoginServerUrl,
  resolveLogoutTargetMeta,
  runAddFromRegistry,
  runRegistryLogout,
} from "./mcp-registry-add.js";

const LOGIN_VALUE_FLAGS = new Set([
  "-s",
  "--session",
  "--profile",
  "--grant",
  "--provider",
  "--scope",
  "--client-id",
  "--client-name",
  "--client-key",
  "--client-key-alg",
  "--client-metadata-url",
  "--token-endpoint",
  "--callback-port",
  "--callback-host",
  "--timeout",
  "--max-chars",
  "--fields",
  "--color",
  "--credential-store",
]);

const TEA_MCP_HELP = [
  "Usage: tea mcp <command> [options]",
  "",
  "Unified MCP management (shared <TEA_HOME>/mcp.json + OS Keychain + persistent tea-mcp bridges):",
  "  tea mcp add <server> [options] --url <url>          Add or update an HTTP MCP server in mcp.json",
  "  tea mcp add <server> [options] -- <cmd> [args...]   Add or update a stdio MCP server in mcp.json",
  "  tea mcp add --from-registry <alias>/<server> [name] Install an HTTP server from a configured MCP Registry",
  "  tea mcp remove|uninstall <server> [-l|--local]      Uninstall a server from mcp.json & stop bridge (keeps credentials)",
  "  tea mcp enable|disable <server> [-l|--local]        Enable or disable a server in mcp.json (project override with -l)",
  "  tea mcp reconnect [server] [-l|--local]             Ensure/reconnect one or all enabled MCP server bridges",
  "  tea mcp list [--json]                               Show unified config, auth & bridge status for MCP servers",
  "  tea mcp login <server|registry|url> [auth-options]  Sign in (OAuth 2.1, --grant bearer, or --grant exec --provider)",
  "  tea mcp logout <server|registry|url> [--origin]     Revoke Keychain credentials & close bridge (keeps mcp.json entry)",
  "",
  "Direct tea-mcp bridge, registry & CLI commands (same Keychain & live sessions):",
  "  tea mcp registry <add|list|remove|search|show>",
  "  tea mcp session <connect|list|show|ping|logs|restart|close>",
  "  tea mcp grep <query> [--json]",
  "  tea mcp tool <list|get|call>",
  "  tea mcp resource <list|templates|read|subscribe|unsubscribe>",
  "  tea mcp prompt <list|get|complete>",
  "  tea mcp auth <login|list|status|logout|provider>",
  "  tea mcp clean [--dry-run] [--registries] [--providers]",
  "",
  "Options for add:",
  "  -l, --local                   Write to <cwd>/.pi/mcp.json instead of <TEA_HOME>/mcp.json",
  "  --url <url>                   Streamable HTTP server URL",
  "  --from-registry <alias/name>  Install server from a configured registry (or --registry <src> <name>)",
  "  --header <KEY=VALUE>          HTTP header (repeatable)",
  "  --bearer-token-env-var <VAR>  Set Authorization: Bearer ${VAR}",
  "  --env <KEY=VALUE>             Environment variable for stdio server (repeatable)",
  "  --cwd <dir>                   Working directory for stdio server",
  "  --exposure <mode>             codemode (default), deferred, direct, or hidden",
  "  --profile <name>              Auth profile name in Keychain (default: default)",
  "  --provider <name>             Registered external credential provider name",
  "  --description <text>          Short server summary shown to the model",
  "  --insecure                    Allow self-signed TLS certs for this server",
].join("\n");

async function runAdd(
  args: readonly string[],
  teaHome: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  if (isRegistryAddArgs(args)) {
    return await runAddFromRegistry(args, teaHome, cwd, env, TEA_MCP_HELP);
  }
  const parsed = parseAddArgs(args, TEA_MCP_HELP);
  if (typeof parsed === "number") return parsed;
  const targetPath = parsed.local ? resolveProjectMcpConfigPath(cwd) : resolveGlobalMcpConfigPath(teaHome);
  const res = await upsertMcpServerConfig(targetPath, parsed.server, parsed.config);
  if (!res.ok) {
    process.stderr.write(`[tea mcp] Failed to update ${targetPath}: ${res.error}\n`);
    return 1;
  }
  process.stdout.write(
    `${res.replaced ? "Updated" : "Added"} MCP server "${parsed.server}" in ${targetPath} (exposure: ${parsed.config.exposure ?? "codemode"}).\n`,
  );
  return 0;
}

function findConfiguredEntry(
  teaHome: string,
  cwd: string,
  target: string,
  local: boolean,
): { readonly ok: true; readonly entry?: NativeMcpServerEntry } | { readonly ok: false; readonly error: string } {
  const projectTrusted = verifyProjectTrust(teaHome, cwd).status === "trusted";
  if (local && !projectTrusted) {
    return {
      ok: false,
      error: `Project ${cwd} is not trusted; run 'tea trust approve' before using -l/--local entries from .pi/mcp.json.`,
    };
  }
  const loaded = loadNativeMcpConfig({ teaHome, cwd, projectTrusted });
  const entry = local
    ? loaded.servers.find((s) => s.name === target && (s.scope === "project" || s.override !== undefined))
    : loaded.servers.find((s) => s.name === target);
  return { ok: true, entry };
}

async function runInheritedTeaMcp(
  teaHome: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  extraEnv?: Readonly<Record<string, string>>,
): Promise<number> {
  const childEnv = resolveTeaMcpChildEnv(teaHome, env);
  const resolved = resolveBundledToolBinary("tea-mcp", childEnv);
  if (!resolved) {
    process.stderr.write("[tea mcp] Bundled tea-mcp binary is unavailable.\n");
    return 1;
  }
  return await new Promise<number>((resolveCode) => {
    const child = spawn(resolved.command, [...resolved.prefixArgs, ...args], {
      cwd,
      env: extraEnv ? { ...childEnv, ...extraEnv } : childEnv,
      stdio: "inherit",
      shell: false,
    });
    child.on("error", () => resolveCode(1));
    child.on("close", (code) => resolveCode(code ?? 1));
  });
}

function hasCliFlag(args: readonly string[], flag: string): boolean {
  return args.some((a) => a === flag || a.startsWith(`${flag}=`));
}

function appendLoginDefaultsFromTarget(
  loginArgs: string[],
  entry: NativeMcpServerEntry | undefined,
  registry: TeaMcpRegistryRecord | undefined,
  passthrough: readonly string[],
): string | undefined {
  if (entry && "url" in entry.config) {
    const { profile, oauth, insecure, credentialProvider } = entry.config;
    for (const [flag, val] of [
      ["--profile", profile],
      ["--scope", oauth?.scope],
      ["--client-id", oauth?.clientId],
      ["--client-name", oauth?.clientName],
      ["--callback-port", oauth?.callbackPort ? String(oauth.callbackPort) : undefined],
    ] as const) {
      if (val && !hasCliFlag(passthrough, flag)) loginArgs.push(flag, val);
    }
    if (insecure && !hasCliFlag(passthrough, "--insecure")) loginArgs.push("--insecure");
    return credentialProvider;
  }
  if (!registry) return undefined;
  if (registry.profile && !hasCliFlag(passthrough, "--profile")) loginArgs.push("--profile", registry.profile);
  if (registry.insecure && !hasCliFlag(passthrough, "--insecure")) loginArgs.push("--insecure");
  return registry.credentialProvider ?? undefined;
}

function buildLoginCliArgs(
  serverUrl: string,
  entry: NativeMcpServerEntry | undefined,
  registry: TeaMcpRegistryRecord | undefined,
  passthrough: readonly string[],
): string[] {
  const loginArgs = ["auth", "login", serverUrl];
  const explicitGrant = hasCliFlag(passthrough, "--grant") || hasCliFlag(passthrough, "--token-stdin");
  const explicitProvider = hasCliFlag(passthrough, "--provider");
  const boundProvider = appendLoginDefaultsFromTarget(loginArgs, entry, registry, passthrough);
  if (!explicitGrant && explicitProvider) loginArgs.push("--grant", "exec");
  else if (!explicitGrant && !explicitProvider && boundProvider) loginArgs.push("--grant", "exec", "--provider", boundProvider);
  return [...loginArgs, ...passthrough];
}

function parseLoginTarget(args: readonly string[]): {
  readonly target?: string;
  readonly local: boolean;
  readonly origin: boolean;
  readonly passthrough: string[];
} {
  let target: string | undefined;
  let local = false;
  let origin = false;
  const passthrough: string[] = [];
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!afterDoubleDash && arg === "--") { afterDoubleDash = true; continue; }
    if (!afterDoubleDash && (arg === "-l" || arg === "--local")) { local = true; continue; }
    if (!afterDoubleDash && arg === "--origin") { origin = true; continue; }
    if (!afterDoubleDash && LOGIN_VALUE_FLAGS.has(arg)) {
      passthrough.push(arg);
      if (i + 1 < args.length) passthrough.push(args[++i]!);
      continue;
    }
    if ((afterDoubleDash || !arg.startsWith("-")) && !target) { target = arg; continue; }
    passthrough.push(arg);
  }
  return { target, local, origin, passthrough };
}

function resolveLoginExtraEnv(
  entry: NativeMcpServerEntry | undefined,
  env: NodeJS.ProcessEnv,
): { readonly ok: true; readonly extraEnv?: Readonly<Record<string, string>> } | { readonly ok: false; readonly error: string } {
  if (!entry || !("url" in entry.config) || !entry.config.oauth?.clientSecret) {
    return { ok: true };
  }
  try {
    const secret = resolveMcpConfigValue(
      entry.config.oauth.clientSecret,
      env,
      `MCP server "${entry.name}" oauth.clientSecret`,
    );
    return { ok: true, extraEnv: { TEA_MCP_CLIENT_SECRET: secret } };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function ensureBridgeAfterLogin(params: {
  readonly entry: NativeMcpServerEntry;
  readonly passthrough: readonly string[];
  readonly teaHome: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<number> {
  const { entry, passthrough, teaHome, cwd, env } = params;
  const safeName = sanitizeTerminalInlineText(entry.name);
  let ensured;
  try {
    const { input } = buildEnsureInputFromEntry(entry, cwd, env);
    ensured = await ensureTeaMcpSession({ teaHome, env, input: { ...input, autoOauth: true } });
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    const safeErr = sanitizeTerminalInlineText(redactHighConfidenceSecrets(raw).text);
    process.stderr.write(`[tea mcp] Signed in "${safeName}", but connecting bridge failed: ${safeErr}\n`);
    return 1;
  }
  if (!ensured.ok) {
    const safeMsg = sanitizeTerminalInlineText(redactHighConfidenceSecrets(ensured.message).text);
    const safeHint = ensured.hint
      ? ` (${sanitizeTerminalInlineText(redactHighConfidenceSecrets(ensured.hint).text)})`
      : "";
    process.stderr.write(
      `[tea mcp] Signed in "${safeName}", but connecting bridge failed: ${safeMsg}${safeHint}\n`,
    );
    return ensured.needsAuth ? 4 : 1;
  }
  if (!hasCliFlag(passthrough, "--json")) {
    process.stdout.write(`Connected bridge "${safeName}" (${ensured.status}).\n`);
  }
  return 0;
}

async function runLogin(
  args: readonly string[],
  teaHome: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  const { target, local, origin, passthrough } = parseLoginTarget(args);
  if (!target) {
    process.stderr.write("[tea mcp] Usage: tea mcp login <server|registry|url> [-l] [--origin] [auth-options]\n");
    return 1;
  }
  const found = findConfiguredEntry(teaHome, cwd, target, local);
  if (!found.ok) {
    process.stderr.write(`[tea mcp] ${found.error}\n`);
    return 1;
  }
  const entry = found.entry;
  if (entry && !("url" in entry.config)) {
    process.stderr.write(`[tea mcp] Server "${entry.name}" is a stdio server and does not use HTTP auth.\n`);
    return 1;
  }
  const registry = !entry && !local ? await findConfiguredRegistry(teaHome, target, env) : undefined;
  const secretEnv = resolveLoginExtraEnv(entry, env);
  if (!secretEnv.ok) {
    process.stderr.write(`[tea mcp] ${secretEnv.error}\n`);
    return 1;
  }
  const serverUrl = resolveLoginServerUrl({ target, origin, entry, registry, passthrough });
  const code = await runInheritedTeaMcp(
    teaHome,
    buildLoginCliArgs(serverUrl, entry, registry, passthrough),
    cwd,
    env,
    secretEnv.extraEnv,
  );
  if (code !== 0) return code;
  if (entry && "url" in entry.config && entry.config.enabled !== false) {
    return await ensureBridgeAfterLogin({ entry, passthrough, teaHome, cwd, env });
  }
  return 0;
}

function parseLogoutArgs(args: readonly string[]): {
  readonly target?: string;
  readonly local: boolean;
  readonly origin: boolean;
  readonly profile?: string;
  readonly error?: string;
} {
  let target: string | undefined;
  let local = false;
  let origin = false;
  let profile: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "-l" || arg === "--local") { local = true; continue; }
    if (arg === "--origin") { origin = true; continue; }
    if (arg === "--profile") {
      const next = args[++i];
      if (!next || next.startsWith("-")) return { local, origin, error: "--profile requires a non-empty value." };
      profile = next;
      continue;
    }
    if (arg.startsWith("--profile=")) {
      const val = arg.slice("--profile=".length).trim();
      if (!val) return { local, origin, error: "--profile requires a non-empty value." };
      profile = val;
      continue;
    }
    if (!arg.startsWith("-") && !target) target = arg;
  }
  return { target, local, origin, profile };
}

async function runLogout(
  args: readonly string[],
  teaHome: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  const { target, local, origin, profile, error } = parseLogoutArgs(args);
  if (error) {
    process.stderr.write(`[tea mcp] ${error}\n`);
    return 1;
  }
  if (!target) {
    process.stderr.write("[tea mcp] Usage: tea mcp logout <server|registry|url> [-l] [--origin] [--profile <name>]\n");
    return 1;
  }
  const found = findConfiguredEntry(teaHome, cwd, target, local);
  if (!found.ok) {
    process.stderr.write(`[tea mcp] ${sanitizeTerminalInlineText(found.error)}\n`);
    return 1;
  }
  const entry = found.entry;
  if (entry && !("url" in entry.config)) {
    process.stderr.write(`[tea mcp] Server "${sanitizeTerminalInlineText(entry.name)}" is a stdio server and does not use HTTP auth.\n`);
    return 1;
  }
  if (!entry && !local) {
    const registry = await findConfiguredRegistry(teaHome, target, env);
    if (registry) {
      return await runRegistryLogout(registry, profile ?? registry.profile ?? "default", origin, teaHome, cwd, env);
    }
  }
  return await executeServerLogout({ target, entry, origin, profile, teaHome, cwd, env });
}

async function executeServerLogout(params: {
  readonly target: string;
  readonly entry: NativeMcpServerEntry | undefined;
  readonly origin: boolean;
  readonly profile: string | undefined;
  readonly teaHome: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<number> {
  const { target, entry, origin, profile, teaHome, cwd, env } = params;
  const meta = resolveLogoutTargetMeta(target, entry, origin, profile);
  const res = await logoutTeaMcpOAuth({ teaHome, serverUrl: meta.serverUrl, profile: meta.effectiveProfile, env });
  if (!res.ok) {
    const safeErr = sanitizeTerminalInlineText(redactHighConfidenceSecrets(res.message ?? "unknown error").text);
    process.stderr.write(`[tea mcp] Logout failed: ${safeErr}\n`);
    return 1;
  }
  if (!res.removed && !meta.isOriginLogout) {
    const sharedCheck = await findSharedOriginBearerWarning({
      target,
      rawUrl: meta.rawUrl,
      effectiveProfile: meta.effectiveProfile,
      teaHome,
      env,
    });
    if (sharedCheck.error) {
      const safeErr = sanitizeTerminalInlineText(redactHighConfidenceSecrets(sharedCheck.error).text);
      process.stderr.write(`[tea mcp] ${safeErr}\n`);
      return 1;
    }
    if (sharedCheck.notice) {
      process.stdout.write(sharedCheck.notice);
      return 0;
    }
  }
  const closedCount = await closeLoggedOutBridges({
    isOriginLogout: meta.isOriginLogout,
    originRoot: meta.originRoot,
    entry,
    effectiveProfile: meta.effectiveProfile,
    teaHome,
    cwd,
    env,
  });
  const safeTarget = sanitizeTerminalInlineText(target);
  const safeProfile = sanitizeTerminalInlineText(meta.effectiveProfile);
  const bridgeNote = closedCount > 1 ? ` and closed ${closedCount} shared bridges` : " and closed shared bridge";
  process.stdout.write(
    res.removed
      ? `Logged out "${safeTarget}" (profile "${safeProfile}")${bridgeNote}.\n`
      : `No stored Keychain profile "${safeProfile}" for "${safeTarget}".\n`,
  );
  return 0;
}

type TeaMcpSubHandler = (
  rest: readonly string[],
  teaHome: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
) => Promise<number>;

const TEA_MCP_SUBCOMMAND_HANDLERS: Readonly<Record<string, TeaMcpSubHandler>> = {
  add: runAdd,
  remove: runMcpRemove,
  rm: runMcpRemove,
  uninstall: runMcpRemove,
  enable: (rest, teaHome, cwd, env) => runMcpToggleEnabled(true, rest, teaHome, cwd, env),
  disable: (rest, teaHome, cwd, env) => runMcpToggleEnabled(false, rest, teaHome, cwd, env),
  reconnect: runMcpReconnect,
  list: runMcpList,
  ls: runMcpList,
  login: runLogin,
  logout: runLogout,
};

export async function runTeaMcpCommand(
  args: readonly string[],
  cwd: string = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const teaHome = resolveTeaHome(env);
  const sub = args[0];
  if (!sub || sub === "-h" || sub === "--help" || sub === "help") {
    if (sub === "help" && args.length > 1) {
      return await runBundledToolCommand("tea-mcp", args, cwd, resolveTeaMcpChildEnv(teaHome, env));
    }
    process.stdout.write(`${TEA_MCP_HELP}\n`);
    return 0;
  }
  const handler = Object.hasOwn(TEA_MCP_SUBCOMMAND_HANDLERS, sub)
    ? TEA_MCP_SUBCOMMAND_HANDLERS[sub]
    : undefined;
  if (handler) return await handler(args.slice(1), teaHome, cwd, env);

  // Forward session, grep, tool, resource, prompt, auth, clean, --version, etc. directly to tea-mcp
  const childEnv = resolveTeaMcpChildEnv(teaHome, env);
  return await runBundledToolCommand("tea-mcp", args, cwd, childEnv);
}
