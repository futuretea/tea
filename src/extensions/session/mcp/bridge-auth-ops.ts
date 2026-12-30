import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  type TeaMcpEnsureResult,
  type TeaMcpOAuthLoginHandle,
  logoutTeaMcpOAuth,
  queryTeaMcpAuthProfiles,
  startTeaMcpOAuthLogin,
} from "../../../core/config/mcp/bridge-cli.js";
import {
  type NativeMcpHttpConfig,
  type NativeMcpServerEntry,
  resolveGlobalMcpConfigPath,
  resolveMcpConfigValue,
  upsertMcpServerConfig,
} from "../../../core/config/mcp/config.js";
import {
  type TeaMcpRegistryRecord,
  type TeaMcpRegistrySearchItem,
  deriveRegistryAliasFromUrl,
  isSameOrigin,
  normalizeComparableUrl,
  resolveOriginRoot,
  validateDiscoveredRemoteUrl,
} from "../../../core/config/mcp/registry-cli.js";
import { isAuthTimestampExpired } from "../../../core/config/mcp/status.js";
import { redactHighConfidenceSecrets } from "../../../core/guard/secret-redact.js";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import { type FooterThemeAdapter, truncateAnsiToWidth } from "../../../core/tui/tui-primitives.js";
import { type ManagedMcpServer, createMcpNamespaceName } from "./tool-adapter.js";

export function applyServerEnsureFailure(
  server: ManagedMcpServer,
  ensured: Extract<TeaMcpEnsureResult, { readonly ok: false }>,
): void {
  server.state = ensured.needsAuth ? "needs-auth" : "failed";
  const rawMsg = ensured.unsupportedCommand
    ? "tea-mcp binary does not support 'session ensure/attach'; upgrade @futuretea/tea-mcp or unset TEA_MCP_BIN."
    : ensured.message;
  server.error = redactHighConfidenceSecrets(rawMsg).text;
  server.hint = ensured.hint ? redactHighConfidenceSecrets(ensured.hint).text : undefined;
}

export function resetManagedServerAuthState(server: ManagedMcpServer): void {
  server.authGrant = undefined;
  server.authProvider = undefined;
  server.authServerUrl = undefined;
  server.authOriginFallback = undefined;
  server.authExpiresAt = undefined;
}

export function renderMcpListNotices(params: {
  readonly teaHome: string;
  readonly warnings: readonly string[];
  readonly errors: readonly string[];
  readonly probeErrors?: readonly string[];
  readonly width: number;
  readonly theme: FooterThemeAdapter;
}): string[] {
  const { teaHome, warnings, errors, probeErrors = [], width, theme } = params;
  const notices: string[] = [];
  if (existsSync(join(teaHome, "mcp-auth.json"))) {
    notices.push(
      truncateAnsiToWidth(
        `  ${theme.fg("warning", "Legacy mcp-auth.json found — press l to sign into OS Keychain.")}`,
        width,
        "…",
      ),
    );
  }
  for (const warn of warnings.slice(0, 2)) {
    notices.push(truncateAnsiToWidth(`  ${theme.fg("warning", `Warning: ${sanitizeTerminalInlineText(warn)}`)}`, width, "…"));
  }
  for (const err of errors.slice(0, 2)) {
    notices.push(truncateAnsiToWidth(`  ${theme.fg("error", `Config error: ${sanitizeTerminalInlineText(err)}`)}`, width, "…"));
  }
  for (const err of probeErrors.slice(0, 2)) {
    notices.push(truncateAnsiToWidth(`  ${theme.fg("error", `Status error: ${sanitizeTerminalInlineText(err)}`)}`, width, "…"));
  }
  return notices;
}

export interface McpSignOutResult {
  readonly ok: boolean;
  readonly removed?: boolean;
  readonly sharedOrigin?: { readonly origin: string; readonly profile: string };
  readonly message?: string;
}

export function startManagedServerOAuth(params: {
  readonly server: ManagedMcpServer | undefined;
  readonly serverName: string;
  readonly teaHome: string;
  readonly env: NodeJS.ProcessEnv;
  readonly sessionSignal: AbortSignal;
  readonly onAuthorizationUrl?: (url: string) => void;
  readonly signal?: AbortSignal;
}): TeaMcpOAuthLoginHandle | { readonly error: string } {
  const { server, serverName, teaHome, env, sessionSignal } = params;
  if (!server || !("url" in server.entry.config)) {
    return { error: `MCP server "${serverName}" does not use OAuth.` };
  }
  const cfg = server.entry.config;
  let clientSecret: string | undefined;
  if (cfg.oauth?.clientSecret) {
    try {
      clientSecret = resolveMcpConfigValue(
        cfg.oauth.clientSecret,
        env,
        `MCP server "${serverName}" oauth.clientSecret`,
      );
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }
  const combinedSignal = params.signal ? AbortSignal.any([sessionSignal, params.signal]) : sessionSignal;
  return startTeaMcpOAuthLogin({
    teaHome,
    serverUrl: cfg.url,
    profile: cfg.profile ?? "default",
    scope: cfg.oauth?.scope,
    clientId: cfg.oauth?.clientId,
    clientSecret,
    clientName: cfg.oauth?.clientName,
    callbackPort: cfg.oauth?.callbackPort,
    insecure: cfg.insecure,
    env,
    signal: combinedSignal,
    onAuthorizationUrl: params.onAuthorizationUrl,
  });
}

export async function signOutManagedServer(params: {
  readonly server: ManagedMcpServer | undefined;
  readonly serverName: string;
  readonly teaHome: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<McpSignOutResult> {
  const { server, serverName, teaHome, env } = params;
  if (!server || !("url" in server.entry.config)) {
    return { ok: false, message: `MCP server "${serverName}" does not use HTTP auth.` };
  }
  const cfg = server.entry.config;
  const profile = cfg.profile ?? "default";
  if (server.authOriginFallback && server.authServerUrl) {
    return { ok: false, sharedOrigin: { origin: server.authServerUrl, profile } };
  }
  const res = await logoutTeaMcpOAuth({ teaHome, serverUrl: cfg.url, profile, env });
  if (!res.ok) {
    return { ok: false, message: res.message };
  }
  if (!res.removed) {
    const originRoot = resolveOriginRoot(cfg.url);
    if (originRoot && normalizeComparableUrl(originRoot) !== normalizeComparableUrl(cfg.url)) {
      const profilesRes = await queryTeaMcpAuthProfiles({ teaHome, env });
      if (!profilesRes.ok) {
        return { ok: false, message: `Failed to inspect auth profiles: ${profilesRes.message}` };
      }
      const originComparable = normalizeComparableUrl(originRoot);
      const shared = profilesRes.profiles.find(
        (p) => p.grant === "bearer" && p.profile === profile && normalizeComparableUrl(p.serverUrl) === originComparable,
      );
      if (shared) {
        return { ok: false, sharedOrigin: { origin: originRoot, profile } };
      }
    }
  }
  return { ok: true, removed: res.removed };
}

export function matchesSharedOriginProfile(
  server: ManagedMcpServer,
  originUrl: string,
  profile: string,
): boolean {
  if (!("url" in server.entry.config)) return false;
  const serverProfile = server.entry.config.profile ?? "default";
  if (serverProfile !== profile) return false;
  if (server.authServerUrl && isSameOrigin(server.authServerUrl, originUrl)) return true;
  return isSameOrigin(server.entry.config.url, originUrl);
}

export async function persistCatalogServerEntry(params: {
  readonly name: string;
  readonly config: NativeMcpHttpConfig;
  readonly scope: "global" | "project";
  readonly teaHome: string;
  readonly projectConfig: string | undefined;
  readonly existingServers: readonly ManagedMcpServer[];
}): Promise<{ readonly ok: true; readonly entry: NativeMcpServerEntry } | { readonly ok: false; readonly error: string }> {
  const { name, config, scope, teaHome, projectConfig, existingServers } = params;
  if (scope === "project" && !projectConfig) {
    return { ok: false, error: "Project is not trusted; run 'tea trust approve' to install into .pi/mcp.json." };
  }
  const ns = createMcpNamespaceName(name);
  const collision = existingServers.find((s) => s.entry.name !== name && createMcpNamespaceName(s.entry.name) === ns);
  if (collision) {
    return { ok: false, error: `Server name "${name}" collides with existing namespace "${collision.entry.name}".` };
  }
  const targetPath = scope === "project" ? projectConfig! : resolveGlobalMcpConfigPath(teaHome);
  const saved = await upsertMcpServerConfig(targetPath, name, config);
  if (!saved.ok) return { ok: false, error: saved.error };
  return { ok: true, entry: { name, config, source: targetPath, scope } };
}

export function parseAddRegistryInput(raw: string): { readonly name: string; readonly url: string } | null {
  const parts = raw.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return null;
  if (parts.length === 1) {
    const url = parts[0]!;
    return { name: deriveRegistryAliasFromUrl(url), url };
  }
  return { name: parts[0]!, url: parts[1]! };
}

export function inspectCatalogItemRemote(
  item: TeaMcpRegistrySearchItem,
  registryBaseUrl: string,
): { readonly connectable: true; readonly url: string } | { readonly connectable: false; readonly blocked: boolean; readonly reason: string } {
  const isStreamable = item.transport?.toLowerCase() === "streamable-http";
  if (!item.connectUrl || !isStreamable) {
    return { connectable: false, blocked: false, reason: "does not expose a connectable streamable-http URL" };
  }
  const check = validateDiscoveredRemoteUrl(item.connectUrl, registryBaseUrl);
  if (!check.ok) {
    return { connectable: false, blocked: true, reason: `blocked remote URL (${check.reason})` };
  }
  return { connectable: true, url: item.connectUrl };
}

export function buildCatalogInstallConfig(
  item: TeaMcpRegistrySearchItem,
  active: TeaMcpRegistryRecord,
  connectUrl: string,
): NativeMcpHttpConfig {
  // Never propagate active.credentialProvider to discovered vMCPs (independent authorization boundary).
  const sameOrigin = isSameOrigin(connectUrl, active.baseUrl);
  const description = item.description.trim() || item.title.trim() || undefined;
  const inheritProfile = sameOrigin && active.profile && active.profile !== "default" ? active.profile : undefined;
  return {
    url: connectUrl,
    ...(description ? { description } : {}),
    ...(inheritProfile ? { profile: inheritProfile } : {}),
    ...(sameOrigin && active.insecure ? { insecure: true } : {}),
  };
}

export function formatServerTarget(server: ManagedMcpServer): string {
  const cfg = server.entry.config;
  return "url" in cfg ? cfg.url : [cfg.command, ...(cfg.args ?? [])].join(" ");
}

export function formatStateTone(state: ManagedMcpServer["state"]): "success" | "warning" | "error" | "muted" {
  if (state === "connected") return "success";
  if (state === "needs-auth" || state === "connecting" || state === "starting") return "warning";
  if (state === "failed" || state === "disconnected") return "error";
  return "muted";
}

export function formatToolAnnotationTag(ann: ManagedMcpServer["tools"][number]["annotations"]): string {
  if (!ann) return "";
  const tags: string[] = [];
  if (ann.readOnlyHint === true) tags.push("ro");
  else if (ann.readOnlyHint === false) tags.push("write");
  if (ann.destructiveHint === true) tags.push("destructive");
  return tags.length > 0 ? ` [${tags.join(",")}]` : "";
}

export function formatServerAuthSummary(server: ManagedMcpServer): string | undefined {
  if (!server.authGrant) return undefined;
  const grant = sanitizeTerminalInlineText(server.authGrant);
  const expSuffix = server.authExpiresAt
    ? isAuthTimestampExpired(server.authExpiresAt)
      ? " [expired]"
      : ` [exp ${sanitizeTerminalInlineText(server.authExpiresAt)}]`
    : "";
  if (server.authProvider) {
    return `${grant} (${sanitizeTerminalInlineText(server.authProvider)})${expSuffix}`;
  }
  if (server.authOriginFallback && server.authServerUrl) {
    return `${grant} (shared ${sanitizeTerminalInlineText(server.authServerUrl)})${expSuffix}`;
  }
  return `${grant}${expSuffix}`;
}

export function formatShortServerError(raw: string | undefined, maxChars = 72): string {
  // Always redact full multi-line error text BEFORE splitting/slicing so multi-line secrets (e.g. PEM keys) never leak.
  const redacted = redactHighConfidenceSecrets(raw ?? "").text;
  const first = sanitizeTerminalInlineText(redacted.split(/\r?\n/, 1)[0] ?? "").trim();
  if (!first) return "connection failed";
  return first.length > maxChars ? `${first.slice(0, maxChars - 1)}…` : first;
}

export function formatListServerMeta(server: ManagedMcpServer): string {
  const exp = server.entry.config.exposure ?? "codemode";
  if (server.state === "connected") return `(${exp}, ${server.tools.length} tools)`;
  if (server.state === "needs-auth") return `(${exp}, sign-in required — press l)`;
  if (server.state === "failed") return `(${exp}, ${formatShortServerError(server.error, 48)})`;
  if (server.state === "disconnected") return `(${exp}, disconnected — press r)`;
  if (server.state === "disabled") return `(${exp}, disabled — press d)`;
  return `(${exp}, connecting…)`;
}

export function formatCatalogItemBadge(
  item: TeaMcpRegistrySearchItem,
  registryBaseUrl: string,
  installedByUrl: ReadonlyMap<string, ManagedMcpServer>,
  theme: FooterThemeAdapter,
): string {
  const remote = inspectCatalogItemRemote(item, registryBaseUrl);
  if (!remote.connectable) {
    return remote.blocked ? theme.fg("error", "[blocked]") : theme.fg("dim", "[unsupported]");
  }
  const installed = installedByUrl.get(normalizeComparableUrl(remote.url));
  if (!installed) return theme.fg("accent", "[available]");
  const stateBadge = theme.fg(formatStateTone(installed.state), `[${installed.state}]`);
  return `${theme.fg("success", "[installed]")} ${stateBadge}`;
}

export function formatMcpPlainStatusFromSnapshot(params: {
  readonly servers: readonly ManagedMcpServer[];
  readonly warnings: readonly string[];
  readonly errors: readonly string[];
  readonly probeErrors?: readonly string[];
  readonly teaHome: string;
}): string {
  const { servers, warnings, errors, probeErrors = [], teaHome } = params;
  const lines: string[] = [];
  if (servers.length === 0) {
    lines.push("No MCP servers configured. Add one with: tea mcp add <name> --url <url> (or /mcp catalog)");
  } else {
    lines.push(`MCP servers (${servers.length}, backed by tea-mcp):`);
    for (const s of servers) {
      const exp = s.entry.config.exposure ?? "codemode";
      const toolsInfo = s.state === "connected" ? `, ${s.tools.length} tools` : "";
      const authSummary = formatServerAuthSummary(s);
      const authInfo = authSummary ? `, auth: ${authSummary}` : "";
      const errInfo = s.error ? ` — ${sanitizeTerminalInlineText(redactHighConfidenceSecrets(s.error).text)}` : "";
      lines.push(
        `- ${sanitizeTerminalInlineText(s.entry.name)} [${s.state}] (${exp}${toolsInfo}${authInfo}) ${sanitizeTerminalInlineText(formatServerTarget(s))}${errInfo}`,
      );
    }
  }
  if (existsSync(join(teaHome, "mcp-auth.json"))) {
    lines.push("Note: Legacy plaintext mcp-auth.json detected; Tea stores MCP credentials in OS Keychain via tea-mcp (/mcp or 'tea mcp login <server>').");
  }
  for (const warn of warnings) lines.push(`warning: ${sanitizeTerminalInlineText(warn)}`);
  for (const err of errors) lines.push(`error: ${sanitizeTerminalInlineText(err)}`);
  for (const err of probeErrors) lines.push(`status error: ${sanitizeTerminalInlineText(err)}`);
  return lines.join("\n");
}
