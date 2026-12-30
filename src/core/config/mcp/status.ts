import type { TeaMcpAuthProfileSummary, TeaMcpSessionSummary } from "./bridge-cli.js";
import type { NativeMcpServerEntry } from "./config.js";
import { normalizeComparableUrl, resolveOriginRoot } from "./registry-cli.js";

export interface MatchedMcpAuthProfile {
  readonly profile: TeaMcpAuthProfileSummary;
  readonly fromOriginFallback: boolean;
}

export type McpCliAuthStatus =
  | "not-applicable"
  | "header"
  | "authorized"
  | "expired"
  | "provider-configured"
  | "needs-auth"
  | "unknown";

export type McpCliUnifiedStatus =
  | "disabled"
  | "connected"
  | "crashed"
  | "needs-auth"
  | "stopped"
  | "unknown";

export interface ConfiguredMcpServerStatusRow {
  readonly name: string;
  readonly scope: string;
  readonly enabled: boolean;
  readonly exposure: string;
  readonly target: string;
  readonly sessionName: string;
  readonly status: McpCliUnifiedStatus;
  readonly bridgeStatus: string;
  readonly protocolVersion: string | null;
  readonly authStatus: McpCliAuthStatus;
  readonly authGrant: string | null;
  readonly authProvider: string | null;
  readonly authExpiresAt: string | null;
  readonly authOriginFallback: boolean;
}

/**
 * Mirrors `tea-mcp`'s strict credential resolution order (`resolve_profile_target`):
 * 1. Exact `origin+path#profile` match (any grant: OAuth, bearer, or exec).
 * 2. Origin-root `origin#profile` fallback ONLY when its stored grant is `"bearer"`.
 */
export function resolveMatchingAuthProfile(
  serverUrl: string,
  profileName: string,
  profiles: readonly TeaMcpAuthProfileSummary[],
): MatchedMcpAuthProfile | undefined {
  const exactUrl = normalizeComparableUrl(serverUrl);
  const exact = profiles.find(
    (p) => p.profile === profileName && normalizeComparableUrl(p.serverUrl) === exactUrl,
  );
  if (exact) {
    return { profile: exact, fromOriginFallback: false };
  }
  const originRoot = resolveOriginRoot(serverUrl);
  if (!originRoot) return undefined;
  const originComparable = normalizeComparableUrl(originRoot);
  if (originComparable === exactUrl) return undefined;
  const fallback = profiles.find(
    (p) =>
      p.grant === "bearer" &&
      p.profile === profileName &&
      normalizeComparableUrl(p.serverUrl) === originComparable,
  );
  return fallback ? { profile: fallback, fromOriginFallback: true } : undefined;
}

export function computeAuthProfileSignature(match: MatchedMcpAuthProfile | undefined): string {
  if (!match) return "none";
  const p = match.profile;
  return [
    p.grant,
    p.provider ?? "",
    normalizeComparableUrl(p.serverUrl),
    p.expiresAt ?? "",
    p.storeBackend ?? "",
    match.fromOriginFallback ? "origin" : "exact",
  ].join("|");
}

export function isAuthTimestampExpired(expiresAt: string | null | undefined, nowMs = Date.now()): boolean {
  if (!expiresAt) return false;
  const parsed = Date.parse(expiresAt);
  return Number.isFinite(parsed) && parsed <= nowMs;
}

function hasStaticAuthorizationHeader(entry: NativeMcpServerEntry): boolean {
  if (!("url" in entry.config) || !entry.config.headers) return false;
  return Object.keys(entry.config.headers).some((k) => k.toLowerCase() === "authorization");
}

interface HttpAuthSnapshot {
  readonly authStatus: McpCliAuthStatus;
  readonly authGrant: string | null;
  readonly authProvider: string | null;
  readonly authExpiresAt: string | null;
  readonly authOriginFallback: boolean;
}

function makeAuthSnapshot(
  authStatus: McpCliAuthStatus,
  overrides: Partial<Omit<HttpAuthSnapshot, "authStatus">> = {},
): HttpAuthSnapshot {
  return {
    authStatus,
    authGrant: overrides.authGrant ?? null,
    authProvider: overrides.authProvider ?? null,
    authExpiresAt: overrides.authExpiresAt ?? null,
    authOriginFallback: overrides.authOriginFallback ?? false,
  };
}

function snapshotFromMatchedProfile(
  matched: MatchedMcpAuthProfile,
  fallbackProvider: string | null = null,
): HttpAuthSnapshot {
  const expired = isAuthTimestampExpired(matched.profile.expiresAt);
  return makeAuthSnapshot(expired ? "expired" : "authorized", {
    authGrant: matched.profile.grant,
    authProvider: matched.profile.provider ?? fallbackProvider,
    authExpiresAt: matched.profile.expiresAt ?? null,
    authOriginFallback: matched.fromOriginFallback,
  });
}

function resolveHttpAuthSnapshot(params: {
  readonly entry: NativeMcpServerEntry;
  readonly bridgeLive: boolean;
  readonly profilesAvailable: boolean;
  readonly profiles: readonly TeaMcpAuthProfileSummary[];
}): HttpAuthSnapshot {
  const { entry, bridgeLive, profilesAvailable, profiles } = params;
  if (!("url" in entry.config)) return makeAuthSnapshot("not-applicable");
  if (hasStaticAuthorizationHeader(entry) || entry.config.auth?.provider) {
    const provider = entry.config.auth?.provider ?? null;
    return makeAuthSnapshot("header", {
      authGrant: provider ? `provider:${provider}` : "header",
      authProvider: provider,
    });
  }
  const configuredProvider = entry.config.credentialProvider ?? null;
  if (!profilesAvailable) return makeAuthSnapshot("unknown", { authProvider: configuredProvider });

  const matched = resolveMatchingAuthProfile(entry.config.url, entry.config.profile ?? "default", profiles);
  if (configuredProvider) {
    if (matched && matched.profile.grant === "exec" && matched.profile.provider === configuredProvider) {
      return snapshotFromMatchedProfile(matched, configuredProvider);
    }
    return makeAuthSnapshot("provider-configured", { authGrant: "exec", authProvider: configuredProvider });
  }
  if (matched) return snapshotFromMatchedProfile(matched);
  // A live HTTP bridge connected without stored auth is a public/no-auth endpoint, not sign-in required.
  return makeAuthSnapshot(bridgeLive ? "not-applicable" : "needs-auth");
}

function resolveUnifiedCliStatus(params: {
  readonly enabled: boolean;
  readonly sessionsAvailable: boolean;
  readonly bridgeStatus: string;
  readonly authStatus: McpCliAuthStatus;
}): McpCliUnifiedStatus {
  const { enabled, sessionsAvailable, bridgeStatus, authStatus } = params;
  if (!enabled) return "disabled";
  if (!sessionsAvailable) return "unknown";
  if (bridgeStatus === "live") return "connected";
  if (bridgeStatus === "crashed") return "crashed";
  if (authStatus === "unknown") return "unknown";
  if (authStatus === "needs-auth") return "needs-auth";
  return "stopped";
}

export function buildConfiguredServerCliStatus(params: {
  readonly entry: NativeMcpServerEntry;
  readonly sessionName: string;
  readonly sessionsAvailable: boolean;
  readonly liveSession: TeaMcpSessionSummary | undefined;
  readonly profilesAvailable: boolean;
  readonly profiles: readonly TeaMcpAuthProfileSummary[];
}): ConfiguredMcpServerStatusRow {
  const { entry, sessionName, sessionsAvailable, liveSession, profilesAvailable, profiles } = params;
  const enabled = entry.config.enabled !== false;
  const bridgeStatus = !sessionsAvailable ? "unknown" : (liveSession?.status ?? "stopped");
  const auth = resolveHttpAuthSnapshot({
    entry,
    bridgeLive: bridgeStatus === "live",
    profilesAvailable,
    profiles,
  });
  const status = resolveUnifiedCliStatus({
    enabled,
    sessionsAvailable,
    bridgeStatus,
    authStatus: auth.authStatus,
  });
  return {
    name: entry.name,
    scope: entry.override ? "global+project" : entry.scope,
    enabled,
    exposure: entry.config.exposure ?? "codemode",
    target: "url" in entry.config
      ? entry.config.url
      : [entry.config.command, ...(entry.config.args ?? [])].join(" "),
    sessionName,
    status,
    bridgeStatus,
    protocolVersion: liveSession?.protocolVersion ?? null,
    ...auth,
  };
}
