import {
  closeTeaMcpSessionDetailed,
  logoutTeaMcpOAuth,
  queryTeaMcpAuthProfiles,
  queryTeaMcpSessions,
} from "../core/config/mcp/bridge-cli.js";
import {
  type NativeMcpExposure,
  type NativeMcpHttpConfig,
  type NativeMcpServerEntry,
  loadNativeMcpConfig,
  normalizeExposureValue,
  resolveGlobalMcpConfigPath,
  resolveProjectMcpConfigPath,
  upsertMcpServerConfig,
} from "../core/config/mcp/config.js";
import {
  type TeaMcpRegistryRecord,
  buildRegistryOAuthUrl,
  isSameOrigin,
  listTeaMcpRegistries,
  normalizeComparableUrl,
  resolveOriginRoot,
  showTeaMcpRegistryServer,
  validateDiscoveredRemoteUrl,
} from "../core/config/mcp/registry-cli.js";
import { resolveBridgeSessionName } from "../core/config/mcp/session-key.js";
import { redactHighConfidenceSecrets } from "../core/guard/secret-redact.js";
import { sanitizeTerminalInlineText } from "../core/guard/terminal-sanitize.js";
import { verifyProjectTrust } from "../core/trust-ledger.js";

function safeCliText(raw: string): string {
  return sanitizeTerminalInlineText(redactHighConfidenceSecrets(raw).text);
}

interface RegistryAddDraft {
  fromRegistry?: string;
  registry?: string;
  local: boolean;
  exposure?: NativeMcpExposure;
  profile?: string;
  noProfile: boolean;
  description?: string;
  insecure: boolean;
  positionals: string[];
}

export function isRegistryAddArgs(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === "--") break;
    if (
      arg === "--from-registry" ||
      arg.startsWith("--from-registry=") ||
      arg === "--registry" ||
      arg.startsWith("--registry=")
    ) {
      return true;
    }
  }
  return false;
}

function splitRegistryRef(raw: string): { readonly registry: string; readonly server: string } | null {
  const cleaned = raw.trim().replace(/^registry:/, "");
  const slashIdx = cleaned.indexOf("/");
  if (slashIdx <= 0 || slashIdx >= cleaned.length - 1) return null;
  const registry = cleaned.slice(0, slashIdx).trim();
  const server = cleaned.slice(slashIdx + 1).trim();
  if (!registry || !server) return null;
  return { registry, server };
}

function parseRegistryAddFlag(draft: RegistryAddDraft, flag: string, value: string): boolean {
  if (flag === "--from-registry") { draft.fromRegistry = value; return true; }
  if (flag === "--registry") { draft.registry = value; return true; }
  if (flag === "--profile") { draft.profile = value.trim() || undefined; return true; }
  if (flag === "--description") { draft.description = value; return true; }
  if (flag === "--exposure") {
    const norm = normalizeExposureValue(value);
    if (!norm) {
      process.stderr.write(
        `[tea mcp] Invalid --exposure "${value}" (expected codemode, deferred, direct, or hidden).\n`,
      );
      return false;
    }
    draft.exposure = norm;
    return true;
  }
  process.stderr.write(`[tea mcp] Option "${flag}" cannot be combined with --from-registry/--registry.\n`);
  return false;
}

function parseRegistryAddArgs(args: readonly string[], helpText: string): RegistryAddDraft | number {
  const draft: RegistryAddDraft = { local: false, noProfile: false, insecure: false, positionals: [] };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "-h" || arg === "--help") {
      process.stdout.write(`${helpText}\n`);
      return 0;
    }
    if (arg === "--") {
      process.stderr.write("[tea mcp] Cannot combine --from-registry/--registry with a stdio command.\n");
      return 1;
    }
    if (arg === "-l" || arg === "--local") { draft.local = true; continue; }
    if (arg === "--insecure") { draft.insecure = true; continue; }
    if (arg === "--no-profile") { draft.noProfile = true; continue; }
    if (arg.startsWith("--") && arg.includes("=")) {
      const eq = arg.indexOf("=");
      if (!parseRegistryAddFlag(draft, arg.slice(0, eq), arg.slice(eq + 1))) return 1;
      continue;
    }
    if (arg.startsWith("-")) {
      const next = args[++i];
      if (next === undefined) {
        process.stderr.write(`[tea mcp] ${arg} requires a value.\n`);
        return 1;
      }
      if (!parseRegistryAddFlag(draft, arg, next)) return 1;
      continue;
    }
    draft.positionals.push(arg);
  }
  return draft;
}

function resolveRegistryTarget(draft: RegistryAddDraft): {
  readonly registry: string;
  readonly server: string;
  readonly aliasOverride?: string;
} | null {
  if (draft.fromRegistry && draft.registry) {
    process.stderr.write("[tea mcp] Specify either --from-registry <alias>/<server> or --registry <source> <server>, not both.\n");
    return null;
  }
  if (draft.fromRegistry) {
    const parsed = splitRegistryRef(draft.fromRegistry);
    if (!parsed) {
      process.stderr.write(
        `[tea mcp] Invalid --from-registry "${draft.fromRegistry}" (expected <registry-alias>/<server-name>).\n`,
      );
      return null;
    }
    if (draft.positionals.length > 1) {
      process.stderr.write("[tea mcp] Usage: tea mcp add --from-registry <alias>/<server> [local-name] [options]\n");
      return null;
    }
    return { registry: parsed.registry, server: parsed.server, aliasOverride: draft.positionals[0] };
  }
  if (!draft.registry || draft.positionals.length === 0 || draft.positionals.length > 2) {
    process.stderr.write("[tea mcp] Usage: tea mcp add --registry <alias|url> <server-name> [local-name] [options]\n");
    return null;
  }
  return {
    registry: draft.registry,
    server: draft.positionals[0]!,
    aliasOverride: draft.positionals[1],
  };
}

function describeMissingConnectUrl(info: {
  readonly packages?: ReadonlyArray<unknown>;
  readonly remotes?: ReadonlyArray<{ readonly type?: string }>;
}): string {
  if ((info.packages?.length ?? 0) > 0) {
    return "only advertises local stdio packages (install with `tea mcp add <name> -- <cmd>`)";
  }
  if ((info.remotes ?? []).some((r) => r.type?.toLowerCase() === "sse")) {
    return "only advertises legacy SSE transport (Tea requires streamable-http)";
  }
  return "does not expose a connectable streamable-http remote URL";
}

function resolveInheritedRegistryAuth(
  connectUrl: string,
  parsed: RegistryAddDraft,
  matchedRegistry: { readonly baseUrl: string; readonly profile?: string | null; readonly insecure: boolean } | undefined,
): { readonly profile?: string; readonly insecure: boolean } {
  // Mirror tea-mcp's strict same-origin inheritance rule for registry profile and insecure TLS.
  // Never propagate `matchedRegistry.credentialProvider` to discovered vMCPs (independent auth boundary).
  const sameOrigin = Boolean(matchedRegistry && isSameOrigin(connectUrl, matchedRegistry.baseUrl));
  const inheritedProfile = sameOrigin ? (matchedRegistry?.profile ?? undefined) : undefined;
  const profile = parsed.noProfile ? undefined : (parsed.profile ?? inheritedProfile);
  const insecure = parsed.insecure || (sameOrigin && Boolean(matchedRegistry?.insecure));
  return {
    ...(profile && profile !== "default" ? { profile } : {}),
    insecure,
  };
}

function buildRegistryHttpConfig(params: {
  readonly connectUrl: string;
  readonly description: string;
  readonly title: string;
  readonly parsed: RegistryAddDraft;
  readonly matchedRegistry: { readonly baseUrl: string; readonly profile?: string | null; readonly insecure: boolean } | undefined;
}): NativeMcpHttpConfig {
  const { connectUrl, description, title, parsed, matchedRegistry } = params;
  const auth = resolveInheritedRegistryAuth(connectUrl, parsed, matchedRegistry);
  const resolvedDesc = parsed.description ?? (description.trim() || title.trim() || undefined);
  const config: NativeMcpHttpConfig = {
    url: connectUrl,
    ...(parsed.exposure && parsed.exposure !== "codemode" ? { exposure: parsed.exposure } : {}),
    ...(resolvedDesc ? { description: resolvedDesc } : {}),
    ...(auth.profile ? { profile: auth.profile } : {}),
    ...(auth.insecure ? { insecure: true } : {}),
  };
  return config;
}

async function persistRegistryAddResult(params: {
  readonly alias: string;
  readonly config: NativeMcpHttpConfig;
  readonly local: boolean;
  readonly registryLabel: string;
  readonly configurationRequired?: boolean;
  readonly configurationMessage?: string | null;
  readonly teaHome: string;
  readonly cwd: string;
}): Promise<number> {
  const targetPath = params.local ? resolveProjectMcpConfigPath(params.cwd) : resolveGlobalMcpConfigPath(params.teaHome);
  const saved = await upsertMcpServerConfig(targetPath, params.alias, params.config);
  if (!saved.ok) { process.stderr.write(`[tea mcp] Failed to update ${targetPath}: ${saved.error}\n`); return 1; }
  const verb = saved.replaced ? "Updated" : "Added";
  process.stdout.write(
    `${verb} MCP server "${safeCliText(params.alias)}" from registry "${safeCliText(params.registryLabel)}" in ${safeCliText(targetPath)} (${safeCliText(params.config.url)}, exposure: ${params.config.exposure ?? "codemode"}).\n`,
  );
  if (params.configurationRequired && params.configurationMessage) {
    process.stdout.write(`Note: ${safeCliText(params.configurationMessage)}\n`);
  }
  return 0;
}

function validateShownConnectableUrl(
  info: {
    readonly name: string;
    readonly transport?: string | null;
    readonly connectUrl?: string | null;
    readonly packages?: ReadonlyArray<unknown>;
    readonly remotes?: ReadonlyArray<{ readonly type?: string }>;
    readonly configurationMessage?: string | null;
  },
  registryBaseUrl: string | undefined,
): { readonly ok: true; readonly connectUrl: string } | { readonly ok: false; readonly exitCode: number } {
  const isStreamable = info.transport?.toLowerCase() === "streamable-http";
  if (!info.connectUrl || !isStreamable) {
    process.stderr.write(`[tea mcp] Registry server "${safeCliText(info.name)}" ${describeMissingConnectUrl(info)}.\n`);
    if (info.configurationMessage) process.stderr.write(`note: ${safeCliText(info.configurationMessage)}\n`);
    return { ok: false, exitCode: 1 };
  }
  const urlCheck = validateDiscoveredRemoteUrl(info.connectUrl, registryBaseUrl);
  if (!urlCheck.ok) {
    process.stderr.write(`[tea mcp] Blocked remote URL for "${safeCliText(info.name)}": ${safeCliText(urlCheck.reason)}.\n`);
    return { ok: false, exitCode: 4 };
  }
  return { ok: true, connectUrl: info.connectUrl };
}

export async function runAddFromRegistry(
  args: readonly string[],
  teaHome: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  helpText: string,
): Promise<number> {
  const parsed = parseRegistryAddArgs(args, helpText);
  if (typeof parsed === "number") return parsed;
  const target = resolveRegistryTarget(parsed);
  if (!target) return 1;

  const regList = await listTeaMcpRegistries({ teaHome, env });
  const matchedRegistry = regList.ok ? regList.registries.find((r) => r.name === target.registry) : undefined;
  const registryBaseUrl = matchedRegistry?.baseUrl ?? (target.registry.includes("://") ? target.registry : undefined);
  const shown = await showTeaMcpRegistryServer({
    teaHome, server: target.server, registry: target.registry,
    profile: parsed.profile, noProfile: parsed.noProfile, insecure: parsed.insecure, env,
  });
  if (!shown.ok) {
    process.stderr.write(`[tea mcp] ${safeCliText(shown.message)}\n`);
    if (shown.hint) process.stderr.write(`hint: ${safeCliText(shown.hint)}\n`);
    return shown.needsAuth ? 4 : 1;
  }
  const info = shown.server;
  const validated = validateShownConnectableUrl(info, registryBaseUrl);
  if (!validated.ok) return validated.exitCode;

  const config = buildRegistryHttpConfig({
    connectUrl: validated.connectUrl, description: info.description, title: info.title, parsed, matchedRegistry,
  });
  return await persistRegistryAddResult({
    alias: target.aliasOverride?.trim() || info.suggestedName || "mcp",
    config, local: parsed.local, registryLabel: info.registry,
    configurationRequired: info.configurationRequired, configurationMessage: info.configurationMessage, teaHome, cwd,
  });
}

export function isBearerGrantPassthrough(passthrough: readonly string[]): boolean {
  for (let i = 0; i < passthrough.length; i += 1) {
    const arg = passthrough[i]!;
    if (arg === "--token-stdin" || arg === "--grant=bearer") return true;
    if (arg === "--grant" && passthrough[i + 1] === "bearer") return true;
  }
  return false;
}

export async function findConfiguredRegistry(
  teaHome: string,
  target: string,
  env: NodeJS.ProcessEnv,
): Promise<TeaMcpRegistryRecord | undefined> {
  if (target.includes("://")) return undefined;
  const listed = await listTeaMcpRegistries({ teaHome, env });
  return listed.ok ? listed.registries.find((r) => r.name === target) : undefined;
}

export function resolveLoginServerUrl(params: {
  readonly target: string;
  readonly origin: boolean;
  readonly entry: NativeMcpServerEntry | undefined;
  readonly registry: TeaMcpRegistryRecord | undefined;
  readonly passthrough: readonly string[];
}): string {
  const { target, origin, entry, registry, passthrough } = params;
  if (entry && "url" in entry.config) {
    return origin ? (resolveOriginRoot(entry.config.url) ?? entry.config.url) : entry.config.url;
  }
  if (registry) {
    const useOrigin = origin || isBearerGrantPassthrough(passthrough);
    return useOrigin
      ? (resolveOriginRoot(registry.baseUrl) ?? registry.baseUrl)
      : buildRegistryOAuthUrl(registry.baseUrl);
  }
  return origin ? (resolveOriginRoot(target) ?? target) : target;
}

async function collectLiveOriginSessionNames(params: {
  readonly originUrl: string;
  readonly effectiveProfile: string;
  readonly teaHome: string;
  readonly env: NodeJS.ProcessEnv;
  readonly sessionsToClose: Set<string>;
}): Promise<void> {
  const sessionsRes = await queryTeaMcpSessions({ teaHome: params.teaHome, env: params.env });
  if (!sessionsRes.ok) {
    process.stderr.write(
      `[tea mcp] Warning: failed to list live sessions during logout: ${safeCliText(sessionsRes.message)}\n`,
    );
    return;
  }
  for (const sess of sessionsRes.sessions) {
    const sessProfile = sess.profile ?? "default";
    if (sess.target && sessProfile === params.effectiveProfile && isSameOrigin(sess.target, params.originUrl)) {
      params.sessionsToClose.add(sess.name);
    }
  }
}

export async function closeOriginMatchingBridges(params: {
  readonly originUrl: string;
  readonly effectiveProfile: string;
  readonly teaHome: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<number> {
  const { originUrl, effectiveProfile, teaHome, cwd, env } = params;
  const projectTrusted = verifyProjectTrust(teaHome, cwd).status === "trusted";
  const loaded = loadNativeMcpConfig({ teaHome, cwd, projectTrusted });
  const sessionsToClose = new Set<string>();
  for (const entry of loaded.servers) {
    if (!("url" in entry.config)) continue;
    const entryProfile = entry.config.profile ?? "default";
    if (entryProfile === effectiveProfile && isSameOrigin(entry.config.url, originUrl)) {
      sessionsToClose.add(resolveBridgeSessionName(entry, cwd));
    }
  }
  await collectLiveOriginSessionNames({ originUrl, effectiveProfile, teaHome, env, sessionsToClose });
  let closed = 0;
  for (const sessionName of sessionsToClose) {
    const closeRes = await closeTeaMcpSessionDetailed({ teaHome, sessionName, env });
    if (closeRes.ok && closeRes.closed) closed += 1;
    else if (!closeRes.ok) {
      process.stderr.write(
        `[tea mcp] Warning: failed to close bridge "${safeCliText(sessionName)}": ${safeCliText(closeRes.message)}\n`,
      );
    }
  }
  return closed;
}

function hasConfiguredServersOnOrigin(params: {
  readonly originUrl: string;
  readonly effectiveProfile: string;
  readonly teaHome: string;
  readonly cwd: string;
}): boolean {
  const projectTrusted = verifyProjectTrust(params.teaHome, params.cwd).status === "trusted";
  const loaded = loadNativeMcpConfig({ teaHome: params.teaHome, cwd: params.cwd, projectTrusted });
  return loaded.servers.some(
    (entry) =>
      "url" in entry.config &&
      (entry.config.profile ?? "default") === params.effectiveProfile &&
      isSameOrigin(entry.config.url, params.originUrl),
  );
}

async function executeRegistryOriginLogout(params: {
  readonly originUrl: string;
  readonly effectiveProfile: string;
  readonly teaHome: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<number> {
  const { originUrl, effectiveProfile, teaHome, cwd, env } = params;
  const res = await logoutTeaMcpOAuth({ teaHome, serverUrl: originUrl, profile: effectiveProfile, env });
  if (!res.ok) {
    process.stderr.write(`[tea mcp] Logout failed: ${safeCliText(res.message ?? "unknown error")}\n`);
    return 1;
  }
  const closed = await closeOriginMatchingBridges({ originUrl, effectiveProfile, teaHome, cwd, env });
  const closedNote = closed > 0 ? ` and closed ${closed} shared bridge${closed === 1 ? "" : "s"}` : "";
  const safeOrigin = safeCliText(originUrl);
  const safeProfile = safeCliText(effectiveProfile);
  process.stdout.write(
    res.removed
      ? `Logged out shared origin "${safeOrigin}" (profile "${safeProfile}")${closedNote}.\n`
      : `No stored Keychain profile "${safeProfile}" for origin "${safeOrigin}".\n`,
  );
  return 0;
}

async function logoutSingleRegistryUrl(params: {
  readonly registryName: string;
  readonly serverUrl: string;
  readonly effectiveProfile: string;
  readonly teaHome: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<number> {
  const res = await logoutTeaMcpOAuth({ teaHome: params.teaHome, serverUrl: params.serverUrl, profile: params.effectiveProfile, env: params.env });
  if (!res.ok) {
    process.stderr.write(`[tea mcp] Logout failed: ${safeCliText(res.message ?? "unknown error")}\n`);
    return 1;
  }
  process.stdout.write(`Logged out registry "${safeCliText(params.registryName)}" (profile "${safeCliText(params.effectiveProfile)}").\n`);
  return 0;
}

export async function runRegistryLogout(
  registry: TeaMcpRegistryRecord,
  effectiveProfile: string,
  originOnly: boolean,
  teaHome: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  const oauthUrl = buildRegistryOAuthUrl(registry.baseUrl);
  const originUrl = resolveOriginRoot(registry.baseUrl) ?? registry.baseUrl;
  if (originOnly) return await executeRegistryOriginLogout({ originUrl, effectiveProfile, teaHome, cwd, env });
  const profilesRes = await queryTeaMcpAuthProfiles({ teaHome, env });
  if (!profilesRes.ok) {
    process.stderr.write(`[tea mcp] Failed to inspect auth profiles: ${safeCliText(profilesRes.message)}\n`);
    return 1;
  }
  const oauthComparable = normalizeComparableUrl(oauthUrl);
  const originComparable = normalizeComparableUrl(originUrl);
  const profiles = profilesRes.profiles;
  if (profiles.some((p) => p.profile === effectiveProfile && normalizeComparableUrl(p.serverUrl) === oauthComparable)) {
    return await logoutSingleRegistryUrl({ registryName: registry.name, serverUrl: oauthUrl, effectiveProfile, teaHome, env });
  }
  if (!profiles.some((p) => p.grant === "bearer" && p.profile === effectiveProfile && normalizeComparableUrl(p.serverUrl) === originComparable)) {
    process.stdout.write(`No stored Keychain profile "${safeCliText(effectiveProfile)}" for registry "${safeCliText(registry.name)}".\n`);
    return 0;
  }
  if (hasConfiguredServersOnOrigin({ originUrl, effectiveProfile, teaHome, cwd })) {
    const profileArg = effectiveProfile === "default" ? "" : ` --profile ${safeCliText(effectiveProfile)}`;
    process.stdout.write(
      `Registry "${safeCliText(registry.name)}" uses a shared origin bearer token for ${safeCliText(originUrl)} (also used by configured MCP servers).\n` +
        `To sign out the entire origin and close shared bridges, run: tea mcp logout ${safeCliText(registry.name)} --origin${profileArg}\n`,
    );
    return 0;
  }
  const code = await logoutSingleRegistryUrl({ registryName: registry.name, serverUrl: originUrl, effectiveProfile, teaHome, env });
  if (code === 0) await closeOriginMatchingBridges({ originUrl, effectiveProfile, teaHome, cwd, env });
  return code;
}

export function resolveLogoutTargetMeta(
  target: string,
  entry: NativeMcpServerEntry | undefined,
  origin: boolean,
  profile: string | undefined,
): { readonly rawUrl: string; readonly originRoot: string | undefined; readonly isOriginLogout: boolean; readonly serverUrl: string; readonly effectiveProfile: string } {
  const httpCfg = entry && "url" in entry.config ? entry.config : undefined;
  const rawUrl = httpCfg ? httpCfg.url : target;
  const originRoot = resolveOriginRoot(rawUrl);
  const isOriginLogout = origin || (originRoot !== undefined && normalizeComparableUrl(rawUrl) === originRoot.toLowerCase());
  return { rawUrl, originRoot, isOriginLogout, serverUrl: isOriginLogout && originRoot ? originRoot : rawUrl, effectiveProfile: profile ?? httpCfg?.profile ?? "default" };
}

export async function closeLoggedOutBridges(params: {
  readonly isOriginLogout: boolean;
  readonly originRoot: string | undefined;
  readonly entry: NativeMcpServerEntry | undefined;
  readonly effectiveProfile: string;
  readonly teaHome: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<number> {
  if (params.isOriginLogout && params.originRoot) {
    return await closeOriginMatchingBridges({ originUrl: params.originRoot, effectiveProfile: params.effectiveProfile, teaHome: params.teaHome, cwd: params.cwd, env: params.env });
  }
  if (!params.entry) return 0;
  const closeRes = await closeTeaMcpSessionDetailed({ teaHome: params.teaHome, sessionName: resolveBridgeSessionName(params.entry, params.cwd), env: params.env });
  if (!closeRes.ok) {
    process.stderr.write(`[tea mcp] Warning: failed to close bridge: ${safeCliText(closeRes.message)}\n`);
    return 0;
  }
  return closeRes.closed ? 1 : 0;
}

export async function findSharedOriginBearerWarning(params: {
  readonly target: string;
  readonly rawUrl: string;
  readonly effectiveProfile: string;
  readonly teaHome: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<{ readonly notice?: string; readonly error?: string }> {
  const originRoot = resolveOriginRoot(params.rawUrl);
  if (!originRoot || normalizeComparableUrl(originRoot) === normalizeComparableUrl(params.rawUrl)) return {};
  const profilesRes = await queryTeaMcpAuthProfiles({ teaHome: params.teaHome, env: params.env });
  if (!profilesRes.ok) {
    return { error: `Failed to inspect auth profiles for shared origin check: ${profilesRes.message}` };
  }
  const originComparable = normalizeComparableUrl(originRoot);
  const sharedBearer = profilesRes.profiles.find(
    (p) => p.grant === "bearer" && p.profile === params.effectiveProfile && normalizeComparableUrl(p.serverUrl) === originComparable,
  );
  if (!sharedBearer) return {};
  const profileArg = params.effectiveProfile === "default" ? "" : ` --profile ${safeCliText(params.effectiveProfile)}`;
  return {
    notice:
      `No per-server credential for "${safeCliText(params.target)}" (profile "${safeCliText(params.effectiveProfile)}"); it uses a shared origin bearer token for ${safeCliText(originRoot)}.\n` +
      `To sign out all servers on that origin, run: tea mcp logout ${safeCliText(originRoot)}${profileArg}\n`,
  };
}
