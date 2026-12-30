import {
  closeTeaMcpSessionDetailed,
  ensureTeaMcpSession,
  queryTeaMcpAuthProfiles,
  queryTeaMcpSessions,
} from "../core/config/mcp/bridge-cli.js";
import {
  type NativeMcpServerEntry,
  loadNativeMcpConfig,
  patchMcpServerConfig,
  removeMcpServerConfig,
  resolveGlobalMcpConfigPath,
  resolveProjectMcpConfigPath,
} from "../core/config/mcp/config.js";
import {
  type ConfiguredMcpServerStatusRow,
  buildConfiguredServerCliStatus,
} from "../core/config/mcp/status.js";
import {
  buildEnsureInputFromEntry,
  resolveBridgeSessionName,
} from "../core/config/mcp/session-key.js";
import { redactHighConfidenceSecrets } from "../core/guard/secret-redact.js";
import { sanitizeTerminalInlineText } from "../core/guard/terminal-sanitize.js";
import { verifyProjectTrust } from "../core/trust-ledger.js";

function safeCli(raw: string): string {
  return sanitizeTerminalInlineText(redactHighConfidenceSecrets(raw).text);
}

function formatQueryFailure(label: string, message: string, hint?: string): string {
  const cleanMsg = safeCli(message);
  return hint ? `${label} failed: ${cleanMsg} (${safeCli(hint)})` : `${label} failed: ${cleanMsg}`;
}

function parseServerScopeArgs(args: readonly string[]): {
  readonly server?: string;
  readonly local: boolean;
} {
  let local = false;
  let server: string | undefined;
  for (const arg of args) {
    if (arg === "-l" || arg === "--local") local = true;
    else if (!arg.startsWith("-") && !server) server = arg;
  }
  return { server, local };
}

function formatPlainAuthSuffix(row: ConfiguredMcpServerStatusRow): string {
  if (row.authStatus === "not-applicable" || row.authStatus === "header") return "";
  if (row.authStatus === "unknown") return ", auth: unknown";
  if (row.authStatus === "needs-auth") return ", auth: sign-in required";
  if (row.authStatus === "provider-configured") {
    return `, auth: provider ${safeCli(row.authProvider ?? "exec")}`;
  }
  const grantLabel = row.authProvider
    ? `${row.authGrant ?? "exec"}:${row.authProvider}`
    : row.authOriginFallback
      ? `${row.authGrant ?? "bearer"} (shared)`
      : (row.authGrant ?? "authorized");
  const expSuffix = row.authStatus === "expired"
    ? " [expired]"
    : row.authExpiresAt
      ? ` [exp ${row.authExpiresAt}]`
      : "";
  return `, auth: ${safeCli(grantLabel)}${expSuffix}`;
}

function printPlainList(
  configured: readonly ConfiguredMcpServerStatusRow[],
  adhocSessions: ReadonlyArray<{ readonly name: string; readonly status: string; readonly target?: string }>,
  warnings: readonly string[],
  errors: readonly string[],
): void {
  if (configured.length === 0 && adhocSessions.length === 0 && errors.length === 0) {
    process.stdout.write("No MCP servers configured. Add one with: tea mcp add <name> --url <url>\n");
    for (const warn of warnings) {
      process.stderr.write(`warning: ${safeCli(warn)}\n`);
    }
    return;
  }
  for (const s of configured) {
    const authSuffix = formatPlainAuthSuffix(s);
    process.stdout.write(
      `${safeCli(s.name)} [${s.status}] (${s.exposure}, ${s.scope}${authSuffix}) ${safeCli(s.target)}\n`,
    );
  }
  for (const s of adhocSessions) {
    process.stdout.write(
      `${safeCli(s.name)} [${safeCli(s.status)}] (ad-hoc session) ${safeCli(s.target ?? "")}\n`,
    );
  }
  for (const warn of warnings) {
    process.stderr.write(`warning: ${safeCli(warn)}\n`);
  }
  for (const err of errors) {
    process.stderr.write(`error: ${safeCli(err)}\n`);
  }
}

export async function runMcpList(
  args: readonly string[],
  teaHome: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  const jsonMode = args.includes("--json");
  const projectTrusted = verifyProjectTrust(teaHome, cwd).status === "trusted";
  const loaded = loadNativeMcpConfig({ teaHome, cwd, projectTrusted });
  const [sessionsRes, profilesRes] = await Promise.all([
    queryTeaMcpSessions({ teaHome, env }),
    queryTeaMcpAuthProfiles({ teaHome, env }),
  ]);

  const errors = [...loaded.errors];
  if (!sessionsRes.ok) {
    errors.push(formatQueryFailure("tea-mcp session list", sessionsRes.message, sessionsRes.hint));
  }
  if (!profilesRes.ok) {
    errors.push(formatQueryFailure("tea-mcp auth list", profilesRes.message, profilesRes.hint));
  }

  const liveSessions = sessionsRes.ok ? sessionsRes.sessions : [];
  const profiles = profilesRes.ok ? profilesRes.profiles : [];
  const liveByName = new Map(liveSessions.map((s) => [s.name, s]));
  const matchedSessions = new Set<string>();

  const configured = loaded.servers.map((entry) => {
    const sessionName = resolveBridgeSessionName(entry, cwd);
    const liveSession = liveByName.get(sessionName);
    if (liveSession) matchedSessions.add(sessionName);
    return buildConfiguredServerCliStatus({
      entry,
      sessionName,
      sessionsAvailable: sessionsRes.ok,
      liveSession,
      profilesAvailable: profilesRes.ok,
      profiles,
    });
  });
  const adhocSessions = liveSessions.filter((s) => !matchedSessions.has(s.name));

  if (jsonMode) {
    process.stdout.write(
      `${JSON.stringify({ sources: loaded.sources, servers: configured, adhocSessions, warnings: loaded.warnings, errors }, null, 2)}\n`,
    );
    for (const err of errors) process.stderr.write(`error: ${safeCli(err)}\n`);
    return errors.length > 0 ? 1 : 0;
  }
  printPlainList(configured, adhocSessions, loaded.warnings, errors);
  return errors.length > 0 ? 1 : 0;
}

export async function runMcpRemove(
  args: readonly string[],
  teaHome: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  const { server, local } = parseServerScopeArgs(args);
  if (!server) {
    process.stderr.write("[tea mcp] Usage: tea mcp remove|uninstall <server> [-l|--local]\n");
    return 1;
  }
  const targetPath = local ? resolveProjectMcpConfigPath(cwd) : resolveGlobalMcpConfigPath(teaHome);
  const loaded = loadNativeMcpConfig({ teaHome, cwd, projectTrusted: local });
  const targetScope = local ? "project" : "global";
  const existing = loaded.servers.find((s) => s.name === server && s.scope === targetScope);
  const res = await removeMcpServerConfig(targetPath, server);
  if (!res.ok) {
    process.stderr.write(`[tea mcp] Failed to remove "${safeCli(server)}": ${safeCli(res.error)}\n`);
    return 1;
  }
  if (!res.removed) {
    process.stderr.write(`[tea mcp] Server "${safeCli(server)}" not found in ${safeCli(targetPath)}.\n`);
    return 1;
  }
  let bridgeClosed = false;
  if (existing) {
    const closeRes = await closeTeaMcpSessionDetailed({
      teaHome,
      sessionName: resolveBridgeSessionName(existing, cwd),
      env,
    });
    if (!closeRes.ok) {
      process.stderr.write(
        `[tea mcp] Removed "${safeCli(server)}" from ${safeCli(targetPath)}, but failed to close bridge: ${safeCli(closeRes.message)}\n`,
      );
      return 1;
    }
    bridgeClosed = closeRes.closed;
  }
  const httpCfg = existing && "url" in existing.config ? existing.config : undefined;
  const bridgeNote = bridgeClosed ? " and closed its bridge" : "";
  const profileFlag = httpCfg?.profile && httpCfg.profile !== "default" ? ` --profile ${safeCli(httpCfg.profile)}` : "";
  const credNote = httpCfg
    ? ` (Keychain credentials kept; run 'tea mcp logout ${safeCli(httpCfg.url)}${profileFlag}' to revoke credentials)`
    : "";
  process.stdout.write(
    `Removed MCP server "${safeCli(server)}" from ${safeCli(targetPath)}${bridgeNote}${credNote}.\n`,
  );
  return 0;
}

function findEntryForLifecycle(
  teaHome: string,
  cwd: string,
  server: string,
  local: boolean,
): { readonly ok: true; readonly entry: NativeMcpServerEntry } | { readonly ok: false; readonly error: string } {
  const projectTrusted = verifyProjectTrust(teaHome, cwd).status === "trusted";
  if (local && !projectTrusted) {
    return {
      ok: false,
      error: `Project ${cwd} is not trusted; run 'tea trust approve' before editing .pi/mcp.json.`,
    };
  }
  const loaded = loadNativeMcpConfig({ teaHome, cwd, projectTrusted });
  const entry = loaded.servers.find((s) => s.name === server);
  if (!entry) {
    return { ok: false, error: `MCP server "${server}" not found in mcp.json.` };
  }
  return { ok: true, entry };
}

export async function runMcpToggleEnabled(
  enabled: boolean,
  args: readonly string[],
  teaHome: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  const verb = enabled ? "enable" : "disable";
  const { server, local } = parseServerScopeArgs(args);
  if (!server) {
    process.stderr.write(`[tea mcp] Usage: tea mcp ${verb} <server> [-l|--local]\n`);
    return 1;
  }
  const found = findEntryForLifecycle(teaHome, cwd, server, local);
  if (!found.ok) {
    process.stderr.write(`[tea mcp] ${safeCli(found.error)}\n`);
    return 1;
  }
  const entry = found.entry;
  const projectPath = resolveProjectMcpConfigPath(cwd);
  const localOverrideOfGlobal = local && entry.scope === "global";
  const targetFile = localOverrideOfGlobal ? projectPath : (entry.override ?? entry.source);
  const patchRes = await patchMcpServerConfig(
    targetFile,
    entry.name,
    { enabled },
    { override: localOverrideOfGlobal || entry.override !== undefined },
  );
  if (!patchRes.ok) {
    process.stderr.write(`[tea mcp] Failed to ${verb} "${safeCli(entry.name)}": ${safeCli(patchRes.error)}\n`);
    return 1;
  }

  if (!enabled) {
    if (localOverrideOfGlobal || entry.override !== undefined) {
      process.stdout.write(
        `Disabled MCP server "${safeCli(entry.name)}" in ${safeCli(targetFile)} (project override; shared global bridge left running).\n`,
      );
      return 0;
    }
    const closeRes = await closeTeaMcpSessionDetailed({
      teaHome,
      sessionName: resolveBridgeSessionName(entry, cwd),
      env,
    });
    if (!closeRes.ok) {
      process.stderr.write(
        `[tea mcp] Disabled "${safeCli(entry.name)}", but failed to close bridge: ${safeCli(closeRes.message)}\n`,
      );
      return 1;
    }
    const bridgeNote = closeRes.closed ? " and stopped its bridge" : "";
    process.stdout.write(`Disabled MCP server "${safeCli(entry.name)}"${bridgeNote}.\n`);
    return 0;
  }

  const updatedEntry: NativeMcpServerEntry = {
    ...entry,
    config: { ...entry.config, enabled: true },
  };
  return await connectEntryAndReport(updatedEntry, "Enabled", teaHome, cwd, env);
}

async function connectEntryAndReport(
  entry: NativeMcpServerEntry,
  prefixVerb: "Enabled" | "Reconnected",
  teaHome: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  let ensured;
  try {
    const { input } = buildEnsureInputFromEntry(entry, cwd, env);
    ensured = await ensureTeaMcpSession({ teaHome, input, env });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[tea mcp] ${prefixVerb} "${safeCli(entry.name)}", but connect failed: ${safeCli(msg)}\n`);
    return 1;
  }
  if (ensured.ok) {
    process.stdout.write(
      `${prefixVerb} MCP server "${safeCli(entry.name)}" (${ensured.status}, session ${safeCli(ensured.name)}).\n`,
    );
    return 0;
  }
  const hint = ensured.hint ? ` (${safeCli(ensured.hint)})` : "";
  if (ensured.needsAuth) {
    process.stderr.write(
      `[tea mcp] ${prefixVerb} "${safeCli(entry.name)}", sign-in required: run 'tea mcp login ${safeCli(entry.name)}'${hint}\n`,
    );
    return 4;
  }
  process.stderr.write(
    `[tea mcp] ${prefixVerb} "${safeCli(entry.name)}", but connect failed: ${safeCli(ensured.message)}${hint}\n`,
  );
  return 1;
}

export async function runMcpReconnect(
  args: readonly string[],
  teaHome: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  const { server, local } = parseServerScopeArgs(args);
  const projectTrusted = verifyProjectTrust(teaHome, cwd).status === "trusted";
  if (local && !projectTrusted) {
    process.stderr.write(
      `[tea mcp] Project ${safeCli(cwd)} is not trusted; run 'tea trust approve' before using -l/--local.\n`,
    );
    return 1;
  }
  const loaded = loadNativeMcpConfig({ teaHome, cwd, projectTrusted });
  const scopedServers = local
    ? loaded.servers.filter((s) => s.scope === "project" || s.override !== undefined)
    : loaded.servers;
  if (server) {
    const entry = scopedServers.find((s) => s.name === server);
    if (!entry) {
      process.stderr.write(
        `[tea mcp] MCP server "${safeCli(server)}" not found in ${local ? ".pi/mcp.json" : "mcp.json"}.\n`,
      );
      return 1;
    }
    if (entry.config.enabled === false) {
      process.stderr.write(
        `[tea mcp] MCP server "${safeCli(entry.name)}" is disabled; run 'tea mcp enable ${safeCli(entry.name)}' first.\n`,
      );
      return 1;
    }
    return await connectEntryAndReport(entry, "Reconnected", teaHome, cwd, env);
  }
  const enabled = scopedServers.filter((s) => s.config.enabled !== false);
  if (enabled.length === 0) {
    process.stdout.write("No enabled MCP servers to reconnect.\n");
    return 0;
  }
  let exitCode = 0;
  for (const entry of enabled) {
    const code = await connectEntryAndReport(entry, "Reconnected", teaHome, cwd, env);
    if (code !== 0 && exitCode === 0) exitCode = code;
  }
  return exitCode;
}
