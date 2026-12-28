import { execTeaMcp, parseStructuredStderrError } from "./bridge-cli.js";

export interface TeaMcpRegistryRecord {
  readonly name: string;
  readonly baseUrl: string;
  readonly profile?: string | null;
  readonly credentialProvider?: string | null;
  readonly insecure: boolean;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export interface TeaMcpRegistrySearchItem {
  readonly registry: string;
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly version: string;
  readonly transport?: string | null;
  readonly connectUrl?: string | null;
  readonly connectRef?: string | null;
  readonly suggestedName: string;
  readonly configurationRequired?: boolean;
  readonly configurationMessage?: string | null;
}

export interface TeaMcpRegistrySearchError {
  readonly registry: string;
  readonly code: number;
  readonly category: string;
  readonly message: string;
  readonly hint?: string | null;
}

export interface TeaMcpRegistryShowResult extends TeaMcpRegistrySearchItem {
  readonly readme?: string | null;
  readonly remotes?: ReadonlyArray<{ readonly type?: string; readonly url?: string }>;
  readonly packages?: ReadonlyArray<{ readonly registryType?: string; readonly identifier?: string }>;
  readonly websiteUrl?: string | null;
  readonly repository?: unknown;
}

export type TeaMcpRegistryListResult =
  | { readonly ok: true; readonly registries: TeaMcpRegistryRecord[] }
  | { readonly ok: false; readonly unsupportedCommand?: boolean; readonly message: string; readonly hint?: string };

export type TeaMcpRegistryAddResult =
  | { readonly ok: true; readonly registry: TeaMcpRegistryRecord }
  | { readonly ok: false; readonly unsupportedCommand?: boolean; readonly message: string; readonly hint?: string };

export type TeaMcpRegistrySearchResult =
  | {
      readonly ok: true;
      readonly servers: TeaMcpRegistrySearchItem[];
      readonly count: number;
      readonly nextCursor?: string | null;
      readonly errors: TeaMcpRegistrySearchError[];
    }
  | {
      readonly ok: false;
      readonly needsAuth: boolean;
      readonly notFound?: boolean;
      readonly unsupportedCommand?: boolean;
      readonly message: string;
      readonly hint?: string;
    };

export type TeaMcpRegistryShowOutcome =
  | { readonly ok: true; readonly server: TeaMcpRegistryShowResult }
  | {
      readonly ok: false;
      readonly needsAuth: boolean;
      readonly notFound?: boolean;
      readonly unsupportedCommand?: boolean;
      readonly message: string;
      readonly hint?: string;
    };

const UNSUPPORTED_REGISTRY_MSG =
  "tea-mcp binary does not support 'registry' commands; upgrade @futuretea/tea-mcp or update TEA_MCP_BIN.";

function isUnsupportedRegistryError(code: number, stderr: string): boolean {
  return (code === 1 || code === 2) && /unrecognized subcommand\s+['`"]?registry['`"]?/i.test(stderr);
}

const METADATA_HOSTNAMES = new Set([
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "metadata.azure.com",
  "metadata.azure.internal",
  "instance-data",
  "instance-data.ec2.internal",
]);

function stripIpv6Brackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return null;
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function extractEmbeddedIpv4High16(host: string): number | null {
  const mappedMatch = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (mappedMatch) return parseInt(mappedMatch[1]!, 16);
  const compatMatch = /^::([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (compatMatch) return parseInt(compatMatch[1]!, 16);
  return null;
}

function isLoopbackHost(rawHost: string): boolean {
  const host = stripIpv6Brackets(rawHost.toLowerCase()).replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1") return true;
  const v4 = parseIpv4Octets(host);
  if (v4 && v4[0] === 127) return true;
  if (host.startsWith("::ffff:")) {
    const mapped = parseIpv4Octets(host.slice(7));
    if (mapped && mapped[0] === 127) return true;
  }
  const hi16 = extractEmbeddedIpv4High16(host);
  return hi16 !== null && (hi16 >> 8) === 127;
}

const BLOCKED_IPV6_PREFIXES = ["2001:0:", "2001::", "2002:", "64:ff9b:"] as const;

function isDisallowedIpv4Octets(v4: readonly [number, number, number, number]): boolean {
  return v4[0] === 0 || (v4[0] === 169 && v4[1] === 254);
}

function isDisallowedEmbeddedIpv6(host: string): boolean {
  if (host.startsWith("::ffff:")) {
    const mapped = parseIpv4Octets(host.slice(7));
    if (mapped) return isDisallowedIpv4Octets(mapped);
  }
  const hi16 = extractEmbeddedIpv4High16(host);
  return hi16 !== null && ((hi16 >> 8) === 0 || hi16 === 0xa9fe);
}

function isBlockedMetadataOrLinkLocalHost(rawHost: string): boolean {
  const host = stripIpv6Brackets(rawHost.toLowerCase()).replace(/\.$/, "");
  if (METADATA_HOSTNAMES.has(host) || host === "::" || host === "0:0:0:0:0:0:0:0" || host === "fd00:ec2::254") {
    return true;
  }
  if (/^fe[89ab][0-9a-f]:/.test(host) || BLOCKED_IPV6_PREFIXES.some((p) => host.startsWith(p))) {
    return true;
  }
  const v4 = parseIpv4Octets(host);
  return v4 ? isDisallowedIpv4Octets(v4) : isDisallowedEmbeddedIpv6(host);
}

export function validateDiscoveredRemoteUrl(
  connectUrl: string,
  registryBaseUrl?: string,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(connectUrl.trim());
  } catch {
    return { ok: false, reason: "malformed remote URL" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: `unsupported scheme "${parsed.protocol}"` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "embedded credentials in remote URL are forbidden" };
  }
  if (isBlockedMetadataOrLinkLocalHost(parsed.hostname)) {
    return { ok: false, reason: `remote host "${parsed.hostname}" is blocked (metadata/link-local/reserved)` };
  }
  if (registryBaseUrl !== undefined) {
    let regHost: string;
    try {
      regHost = new URL(registryBaseUrl.trim()).hostname;
    } catch {
      return { ok: false, reason: "invalid registry base URL for origin validation" };
    }
    if (!isLoopbackHost(regHost) && isLoopbackHost(parsed.hostname)) {
      return { ok: false, reason: `non-loopback registry cannot pivot to loopback host "${parsed.hostname}"` };
    }
  }
  return { ok: true };
}

export function isConnectableRegistryItem(
  item: Pick<TeaMcpRegistrySearchItem, "transport" | "connectUrl">,
  registryBaseUrl?: string,
): boolean {
  if (!item.connectUrl) return false;
  if (item.transport?.toLowerCase() !== "streamable-http") return false;
  return validateDiscoveredRemoteUrl(item.connectUrl, registryBaseUrl).ok;
}

export function resolveOriginRoot(rawUrl: string): string | undefined {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

export function isSameOrigin(urlA: string, urlB: string): boolean {
  const a = resolveOriginRoot(urlA);
  const b = resolveOriginRoot(urlB);
  return a !== undefined && a === b;
}

export function normalizeComparableUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim());
    const pathname = parsed.pathname.replace(/\/+$/, "") || "";
    return `${parsed.origin.toLowerCase()}${pathname}${parsed.search}`;
  } catch {
    return rawUrl.trim().replace(/\/+$/, "");
  }
}

export function buildRegistryOAuthUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  return trimmed.endsWith("/v0.1/servers") ? trimmed : `${trimmed}/v0.1/servers`;
}

export function deriveRegistryAliasFromUrl(rawUrl: string): string {
  try {
    const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawUrl.trim())
      ? rawUrl.trim()
      : `https://${rawUrl.trim()}`;
    const host = new URL(withScheme).hostname.toLowerCase();
    const cleaned = host
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^[^a-z0-9]+/, "")
      .replace(/[-._]+$/, "")
      .slice(0, 64);
    if (cleaned) return cleaned;
  } catch (err) {
    void err;
  }
  return "registry";
}

export async function listTeaMcpRegistries(params: {
  readonly teaHome: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
}): Promise<TeaMcpRegistryListResult> {
  const res = await execTeaMcp({
    teaHome: params.teaHome,
    args: ["registry", "list", "--json"],
    env: params.env,
    signal: params.signal,
    timeoutMs: 10_000,
  });
  if (res.code === 0) {
    try {
      const parsed = JSON.parse(res.stdout.trim()) as unknown;
      return { ok: true, registries: Array.isArray(parsed) ? (parsed as TeaMcpRegistryRecord[]) : [] };
    } catch (err) {
      return {
        ok: false,
        message: `Malformed tea-mcp registry list JSON: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  const unsupportedCommand = isUnsupportedRegistryError(res.code, res.stderr);
  const err = parseStructuredStderrError(res.stderr);
  return {
    ok: false,
    ...(unsupportedCommand ? { unsupportedCommand: true } : {}),
    message: unsupportedCommand ? UNSUPPORTED_REGISTRY_MSG : err.message,
    ...(err.hint ? { hint: err.hint } : {}),
  };
}

export async function addTeaMcpRegistry(params: {
  readonly teaHome: string;
  readonly name: string;
  readonly url: string;
  readonly profile?: string;
  readonly provider?: string;
  readonly insecure?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
}): Promise<TeaMcpRegistryAddResult> {
  const args = ["registry", "add", "--json"];
  if (params.profile) args.push("--profile", params.profile);
  if (params.provider) args.push("--provider", params.provider);
  if (params.insecure) args.push("--insecure");
  args.push("--", params.name, params.url);
  const res = await execTeaMcp({
    teaHome: params.teaHome,
    args,
    env: params.env,
    signal: params.signal,
    timeoutMs: 10_000,
  });
  if (res.code === 0) {
    try {
      const registry = JSON.parse(res.stdout.trim()) as TeaMcpRegistryRecord;
      return { ok: true, registry };
    } catch (err) {
      return {
        ok: false,
        message: `Malformed tea-mcp registry add JSON: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  const unsupportedCommand = isUnsupportedRegistryError(res.code, res.stderr);
  const err = parseStructuredStderrError(res.stderr);
  return {
    ok: false,
    ...(unsupportedCommand ? { unsupportedCommand: true } : {}),
    message: unsupportedCommand ? UNSUPPORTED_REGISTRY_MSG : err.message,
    ...(err.hint ? { hint: err.hint } : {}),
  };
}

export async function removeTeaMcpRegistry(params: {
  readonly teaHome: string;
  readonly name: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
}): Promise<{ readonly ok: boolean; readonly message?: string }> {
  const res = await execTeaMcp({
    teaHome: params.teaHome,
    args: ["registry", "remove", "--json", "--", params.name],
    env: params.env,
    signal: params.signal,
    timeoutMs: 10_000,
  });
  if (res.code === 0) return { ok: true };
  return { ok: false, message: parseStructuredStderrError(res.stderr).message };
}

function buildRegistrySearchArgs(params: {
  readonly query?: string;
  readonly registry?: string;
  readonly limit?: number;
  readonly cursor?: string;
  readonly profile?: string;
  readonly noProfile?: boolean;
  readonly insecure?: boolean;
}): string[] {
  const args = ["registry", "search", "--json"];
  const pairs: Array<[string, string | undefined]> = [
    ["--registry", params.registry],
    ["--limit", params.limit !== undefined ? String(params.limit) : undefined],
    ["--cursor", params.cursor],
    ["--profile", params.profile],
  ];
  for (const [flag, val] of pairs) {
    if (val) args.push(flag, val);
  }
  if (params.noProfile) args.push("--no-profile");
  if (params.insecure) args.push("--insecure");
  if (params.query?.trim()) args.push("--", params.query.trim());
  return args;
}

function parseRegistrySearchOutput(stdout: string): TeaMcpRegistrySearchResult {
  try {
    const parsed = JSON.parse(stdout.trim()) as {
      servers?: TeaMcpRegistrySearchItem[];
      count?: number;
      nextCursor?: string | null;
      errors?: TeaMcpRegistrySearchError[];
    };
    const servers = Array.isArray(parsed.servers) ? parsed.servers : [];
    return {
      ok: true,
      servers,
      count: typeof parsed.count === "number" ? parsed.count : servers.length,
      nextCursor: parsed.nextCursor ?? null,
      errors: Array.isArray(parsed.errors) ? parsed.errors : [],
    };
  } catch (err) {
    return {
      ok: false,
      needsAuth: false,
      message: `Malformed tea-mcp registry search JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export async function searchTeaMcpRegistry(params: {
  readonly teaHome: string;
  readonly query?: string;
  readonly registry?: string;
  readonly limit?: number;
  readonly cursor?: string;
  readonly profile?: string;
  readonly noProfile?: boolean;
  readonly insecure?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
}): Promise<TeaMcpRegistrySearchResult> {
  const res = await execTeaMcp({
    teaHome: params.teaHome,
    args: buildRegistrySearchArgs(params),
    env: params.env,
    signal: params.signal,
    timeoutMs: 20_000,
  });
  if (res.code === 0) return parseRegistrySearchOutput(res.stdout);
  const unsupportedCommand = isUnsupportedRegistryError(res.code, res.stderr);
  const err = parseStructuredStderrError(res.stderr);
  return {
    ok: false,
    needsAuth: res.code === 4 && err.category === "needs_auth",
    ...(res.code === 5 ? { notFound: true } : {}),
    ...(unsupportedCommand ? { unsupportedCommand: true } : {}),
    message: unsupportedCommand ? UNSUPPORTED_REGISTRY_MSG : err.message,
    ...(err.hint ? { hint: err.hint } : {}),
  };
}

export async function showTeaMcpRegistryServer(params: {
  readonly teaHome: string;
  readonly server: string;
  readonly registry?: string;
  readonly profile?: string;
  readonly noProfile?: boolean;
  readonly insecure?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
}): Promise<TeaMcpRegistryShowOutcome> {
  const args = ["registry", "show", "--json"];
  if (params.registry) args.push("--registry", params.registry);
  if (params.profile) args.push("--profile", params.profile);
  if (params.noProfile) args.push("--no-profile");
  if (params.insecure) args.push("--insecure");
  args.push("--", params.server);

  const res = await execTeaMcp({
    teaHome: params.teaHome,
    args,
    env: params.env,
    signal: params.signal,
    timeoutMs: 20_000,
  });
  if (res.code === 0) {
    try {
      const server = JSON.parse(res.stdout.trim()) as TeaMcpRegistryShowResult;
      return { ok: true, server };
    } catch (err) {
      return {
        ok: false,
        needsAuth: false,
        message: `Malformed tea-mcp registry show JSON: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  const unsupportedCommand = isUnsupportedRegistryError(res.code, res.stderr);
  const err = parseStructuredStderrError(res.stderr);
  return {
    ok: false,
    needsAuth: res.code === 4 && err.category === "needs_auth",
    ...(res.code === 5 ? { notFound: true } : {}),
    ...(unsupportedCommand ? { unsupportedCommand: true } : {}),
    message: unsupportedCommand ? UNSUPPORTED_REGISTRY_MSG : err.message,
    ...(err.hint ? { hint: err.hint } : {}),
  };
}
