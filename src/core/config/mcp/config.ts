import { existsSync, lstatSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { updateJsonObjectFileLocked } from "../../fs-atomic.js";

export {
  expandHomeDir,
  resolveEffectiveStdioCwd,
  resolveMcpConfigValue,
  resolveMcpHeaders,
  resolveMcpStdioEnv,
  tokenizeCommandArgs,
} from "./value-expand.js";

export type NativeMcpExposure = "codemode" | "deferred" | "direct" | "hidden";

export interface NativeMcpOAuthConfig {
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly callbackPort?: number;
  readonly callbackUrl?: string;
  readonly scope?: string;
  readonly clientName?: string;
  readonly clientRegistration?: "auto" | "cimd" | "dcr";
  readonly authServerMetadataUrl?: string;
}

export interface NativeMcpBaseConfig {
  readonly enabled?: boolean;
  readonly exposure?: NativeMcpExposure;
  readonly toolExposure?: Readonly<Record<string, NativeMcpExposure>>;
  readonly timeout?: number;
  readonly description?: string;
  readonly profile?: string;
  readonly insecure?: boolean;
}

export interface NativeMcpHttpConfig extends NativeMcpBaseConfig {
  readonly url: string;
  readonly type?: "http" | "streamable-http";
  readonly headers?: Readonly<Record<string, string>>;
  readonly oauth?: NativeMcpOAuthConfig;
  readonly auth?: { readonly provider: string };
  readonly credentialProvider?: string;
}

export interface NativeMcpStdioConfig extends NativeMcpBaseConfig {
  readonly command: string;
  readonly type?: "stdio";
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
}

export type NativeMcpServerConfig = NativeMcpHttpConfig | NativeMcpStdioConfig;

export interface NativeMcpServerEntry {
  readonly name: string;
  readonly config: NativeMcpServerConfig;
  readonly source: string;
  readonly scope: "global" | "project" | "extension";
  readonly override?: string;
}

export interface LoadedNativeMcpConfig {
  readonly servers: NativeMcpServerEntry[];
  readonly autoEnableCodemode: boolean;
  readonly sources: string[];
  readonly warnings: string[];
  readonly errors: string[];
  readonly projectConfig?: string;
}

const VALID_EXPOSURES = new Set<string>(["codemode", "deferred", "direct", "hidden"]);
const OVERRIDE_KEYS = new Set(["enabled", "exposure", "toolExposure"]);
const SAFE_CREDENTIAL_PROVIDER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function resolveGlobalMcpConfigPath(teaHome: string): string { return join(teaHome, "mcp.json"); }
export function resolveProjectMcpConfigPath(cwd: string): string { return join(cwd, ".pi", "mcp.json"); }
export function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

export function normalizeExposureValue(raw: unknown): NativeMcpExposure | undefined {
  if (raw === "codemode-deferred") return "codemode";
  if (typeof raw === "string" && VALID_EXPOSURES.has(raw)) return raw as NativeMcpExposure;
  return undefined;
}

function escapeRegexChar(ch: string): string {
  return /[.+?^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

function toolPatternToRegex(pattern: string): RegExp {
  const src = pattern
    .split("*")
    .map((part) => [...part].map(escapeRegexChar).join(""))
    .join(".*");
  return new RegExp(`^${src}$`);
}

export function getEffectiveMcpToolExposure(
  config: NativeMcpServerConfig,
  toolName: string,
): NativeMcpExposure {
  const overrides = config.toolExposure;
  if (overrides) {
    if (overrides[toolName] !== undefined) return overrides[toolName];
    for (const [pattern, exp] of Object.entries(overrides)) {
      if (pattern.includes("*") && toolPatternToRegex(pattern).test(toolName)) return exp;
    }
  }
  return config.exposure ?? "codemode";
}

function parseToolExposureMap(
  raw: unknown,
  label: string,
  errors: string[],
): Record<string, NativeMcpExposure> | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) {
    errors.push(`${label}: toolExposure must be a JSON object.`);
    return undefined;
  }
  const out: Record<string, NativeMcpExposure> = {};
  for (const [k, v] of Object.entries(raw)) {
    const norm = normalizeExposureValue(v);
    if (!norm) {
      errors.push(`${label}: invalid toolExposure "${k}" value "${String(v)}".`);
      continue;
    }
    out[k] = norm;
  }
  return out;
}

function parseStringRecord(
  raw: unknown,
  label: string,
  field: string,
  errors: string[],
): Record<string, string> | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) {
    errors.push(`${label}: ${field} must be a JSON object of strings.`);
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== "string") {
      errors.push(`${label}: ${field}.${k} must be a string.`);
      continue;
    }
    out[k] = v;
  }
  return out;
}

function optString(raw: Record<string, unknown>, key: string): string | undefined {
  return typeof raw[key] === "string" ? raw[key] : undefined;
}
function optTrimmedString(raw: Record<string, unknown>, key: string): string | undefined {
  const v = raw[key];
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

function parseOAuthConfig(raw: unknown, label: string, errors: string[]): NativeMcpOAuthConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) {
    errors.push(`${label}: oauth must be an object.`);
    return undefined;
  }
  const reg = raw.clientRegistration;
  const validReg = reg === "auto" || reg === "cimd" || reg === "dcr" ? reg : undefined;
  if (reg !== undefined && !validReg) {
    errors.push(`${label}: invalid oauth.clientRegistration "${String(reg)}".`);
  }
  const callbackPort =
    typeof raw.callbackPort === "number" && Number.isInteger(raw.callbackPort) ? raw.callbackPort : undefined;
  const out: Record<string, unknown> = {};
  for (const key of ["clientId", "clientSecret", "callbackUrl", "scope", "clientName", "authServerMetadataUrl"] as const) {
    const val = optString(raw, key);
    if (val !== undefined) out[key] = val;
  }
  if (callbackPort !== undefined) out.callbackPort = callbackPort;
  if (validReg) out.clientRegistration = validReg;
  return out as NativeMcpOAuthConfig;
}

function parseBaseFields(raw: Record<string, unknown>, label: string, errors: string[]): NativeMcpBaseConfig {
  const out: Record<string, unknown> = {};
  if (raw.exposure !== undefined) {
    const exposure = normalizeExposureValue(raw.exposure);
    if (exposure) out.exposure = exposure;
    else errors.push(`${label}: invalid exposure "${String(raw.exposure)}" (expected codemode, deferred, direct, or hidden).`);
  }
  const toolExposure = parseToolExposureMap(raw.toolExposure, label, errors);
  if (toolExposure) out.toolExposure = toolExposure;
  if (typeof raw.enabled === "boolean") out.enabled = raw.enabled;
  else if (raw.enabled !== undefined) errors.push(`${label}: enabled must be a boolean.`);
  if (typeof raw.timeout === "number" && Number.isFinite(raw.timeout) && raw.timeout > 0) out.timeout = raw.timeout;
  else if (raw.timeout !== undefined) errors.push(`${label}: timeout must be a positive number.`);
  const description = optString(raw, "description");
  if (description !== undefined) out.description = description;
  const profile = optTrimmedString(raw, "profile");
  if (profile !== undefined) out.profile = profile;
  if (typeof raw.insecure === "boolean") out.insecure = raw.insecure;
  return out as NativeMcpBaseConfig;
}

function parseHttpServerConfig(
  base: NativeMcpBaseConfig,
  raw: Record<string, unknown>,
  scope: "global" | "project",
  label: string,
  errors: string[],
): NativeMcpHttpConfig | null {
  const headers = parseStringRecord(raw.headers, label, "headers", errors);
  const oauth = parseOAuthConfig(raw.oauth, label, errors);
  let auth: { provider: string } | undefined;
  if (raw.auth !== undefined && scope === "global") {
    const provider = isRecord(raw.auth) ? optTrimmedString(raw.auth, "provider") : undefined;
    if (provider) auth = { provider };
    else errors.push(`${label}: auth.provider must be a non-empty string.`);
  }
  let credentialProvider: string | undefined;
  if (raw.credentialProvider !== undefined) {
    const cp = typeof raw.credentialProvider === "string" ? raw.credentialProvider.trim() : "";
    if (!cp || !SAFE_CREDENTIAL_PROVIDER_RE.test(cp)) {
      errors.push(`${label}: credentialProvider must be a registered provider name string (inline executable commands are forbidden).`);
      return null;
    }
    credentialProvider = cp;
  }
  return {
    ...base,
    url: (raw.url as string).trim(),
    ...(headers ? { headers } : {}),
    ...(oauth ? { oauth } : {}),
    ...(auth ? { auth } : {}),
    ...(credentialProvider ? { credentialProvider } : {}),
  };
}

function parseStdioServerConfig(
  base: NativeMcpBaseConfig,
  raw: Record<string, unknown>,
  label: string,
  errors: string[],
): NativeMcpStdioConfig {
  let args: string[] | undefined;
  if (raw.args !== undefined) {
    if (Array.isArray(raw.args) && raw.args.every((a) => typeof a === "string")) args = raw.args;
    else errors.push(`${label}: args must be an array of strings.`);
  }
  const env = parseStringRecord(raw.env, label, "env", errors);
  const cwd = optTrimmedString(raw, "cwd");
  return {
    ...base,
    command: (raw.command as string).trim(),
    ...(args ? { args } : {}),
    ...(env ? { env } : {}),
    ...(cwd ? { cwd } : {}),
  };
}

function parseFullServerConfig(
  name: string,
  raw: Record<string, unknown>,
  scope: "global" | "project",
  errors: string[],
): NativeMcpServerConfig | null {
  const label = `server "${name}"`;
  const base = parseBaseFields(raw, label, errors);
  if (raw.auth !== undefined && scope === "project") {
    errors.push(`${label}: project mcp.json cannot set "auth" (security boundary).`);
  }
  const hasUrl = optTrimmedString(raw, "url") !== undefined;
  const hasCommand = optTrimmedString(raw, "command") !== undefined;
  if (hasUrl && hasCommand) {
    errors.push(`${label}: cannot specify both "url" and "command".`);
    return null;
  }
  if (hasUrl) return parseHttpServerConfig(base, raw, scope, label, errors);
  if (hasCommand) return parseStdioServerConfig(base, raw, label, errors);
  errors.push(`${label}: must specify either "url" or "command".`);
  return null;
}

function readRawMcpFile(
  filePath: string,
  errors: string[],
): { readonly parsed: Record<string, unknown> } | null {
  try {
    const parentStat = lstatSync(dirname(filePath));
    if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
      errors.push(`${filePath}: refusing symlinked or non-directory parent ${dirname(filePath)}.`);
      return null;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") return null;
    errors.push(`${filePath}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
  let st;
  try {
    st = lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") return null;
    errors.push(`${filePath}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    errors.push(`${filePath}: refusing symlink or non-regular file for mcp.json.`);
    return null;
  }
  try {
    const raw = readFileSync(filePath, "utf8");
    if (!raw.trim()) return { parsed: {} };
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      errors.push(`${filePath}: root JSON value must be an object.`);
      return null;
    }
    return { parsed };
  } catch (err) {
    errors.push(`${filePath}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

function isProjectOverrideOnly(raw: Record<string, unknown>): boolean {
  return raw.command === undefined && raw.url === undefined && raw.type === undefined;
}

function parseProjectOverrideFields(raw: Record<string, unknown>, label: string, errors: string[]): Partial<NativeMcpBaseConfig> {
  const out: Record<string, unknown> = {};
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled === "boolean") out.enabled = raw.enabled;
    else errors.push(`${label}: enabled must be a boolean.`);
  }
  if (raw.exposure !== undefined) {
    const exposure = normalizeExposureValue(raw.exposure);
    if (exposure) out.exposure = exposure;
    else errors.push(`${label}: invalid exposure "${String(raw.exposure)}" (expected codemode, deferred, direct, or hidden).`);
  }
  const toolExposure = parseToolExposureMap(raw.toolExposure, label, errors);
  if (toolExposure) out.toolExposure = toolExposure;
  return out as Partial<NativeMcpBaseConfig>;
}

function applyProjectServerEntry(params: {
  readonly name: string;
  readonly raw: Record<string, unknown>;
  readonly projectPath: string;
  readonly byName: Map<string, NativeMcpServerEntry>;
  readonly warnings: string[];
  readonly errors: string[];
}): void {
  const { name, raw, projectPath, byName, warnings, errors } = params;
  if (isProjectOverrideOnly(raw)) {
    const disallowed = Object.keys(raw).filter((key) => !OVERRIDE_KEYS.has(key));
    if (disallowed.length > 0) {
      for (const key of disallowed) {
        errors.push(`server "${name}": project override cannot set "${key}" without defining command/url.`);
      }
      // Reject disallowed override entries instead of merging sensitive global fields (e.g. insecure/profile).
      return;
    }
    const existing = byName.get(name);
    if (!existing) {
      warnings.push(`server "${name}" in ${projectPath} overrides a missing global server.`);
      return;
    }
    const patch = parseProjectOverrideFields(raw, `server "${name}"`, errors);
    byName.set(name, {
      ...existing,
      override: projectPath,
      config: { ...existing.config, ...patch },
    });
    return;
  }
  const parsed = parseFullServerConfig(name, raw, "project", errors);
  if (parsed) {
    byName.set(name, { name, config: parsed, source: projectPath, scope: "project" });
  }
}

function normalizeMcpNamespaceKey(serverName: string): string {
  const clean = serverName.replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
  return `mcp__${clean || "mcp"}`;
}

function deduplicateServerNamespaces(
  entries: readonly NativeMcpServerEntry[],
  errors: string[],
): NativeMcpServerEntry[] {
  const seen = new Map<string, string>();
  const out: NativeMcpServerEntry[] = [];
  for (const entry of entries) {
    const ns = normalizeMcpNamespaceKey(entry.name);
    const existingName = seen.get(ns);
    if (existingName && existingName !== entry.name) {
      errors.push(`server "${entry.name}": namespace "${ns}" collides with "${existingName}".`);
      continue;
    }
    seen.set(ns, entry.name);
    out.push(entry);
  }
  return out;
}

function loadMcpServersRecord(
  filePath: string,
  parsed: Record<string, unknown>,
  errors: string[],
  onEntry: (name: string, raw: Record<string, unknown>) => void,
): void {
  if (parsed.mcpServers === undefined) return;
  if (!isRecord(parsed.mcpServers)) {
    errors.push(`${filePath}: "mcpServers" must be an object.`);
    return;
  }
  for (const [name, raw] of Object.entries(parsed.mcpServers)) {
    if (!isRecord(raw)) {
      errors.push(`${filePath}: server "${name}" must be an object.`);
      continue;
    }
    onEntry(name, raw);
  }
}

export function loadNativeMcpConfig(options: {
  readonly teaHome: string;
  readonly cwd: string;
  readonly projectTrusted: boolean;
}): LoadedNativeMcpConfig {
  const sources: string[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];
  const byName = new Map<string, NativeMcpServerEntry>();
  let autoEnableCodemode = true;

  const globalPath = resolveGlobalMcpConfigPath(options.teaHome);
  const globalFile = readRawMcpFile(globalPath, errors);
  if (globalFile) {
    sources.push(globalPath);
    if (typeof globalFile.parsed.autoEnableCodemode === "boolean") {
      autoEnableCodemode = globalFile.parsed.autoEnableCodemode;
    }
    loadMcpServersRecord(globalPath, globalFile.parsed, errors, (name, raw) => {
      const cfg = parseFullServerConfig(name, raw, "global", errors);
      if (cfg) byName.set(name, { name, config: cfg, source: globalPath, scope: "global" });
    });
  }

  const projectPath = resolveProjectMcpConfigPath(options.cwd);
  if (!options.projectTrusted && existsSync(projectPath)) {
    warnings.push(
      `Ignored project MCP config ${projectPath} because this project is not trusted (run 'tea trust approve' to enable).`,
    );
  }
  if (options.projectTrusted) {
    const projFile = readRawMcpFile(projectPath, errors);
    if (projFile) {
      sources.push(projectPath);
      if (typeof projFile.parsed.autoEnableCodemode === "boolean") {
        autoEnableCodemode = projFile.parsed.autoEnableCodemode;
      }
      loadMcpServersRecord(projectPath, projFile.parsed, errors, (name, raw) => {
        applyProjectServerEntry({ name, raw, projectPath, byName, warnings, errors });
      });
    }
  }

  return {
    servers: deduplicateServerNamespaces([...byName.values()], errors),
    autoEnableCodemode,
    sources,
    warnings,
    errors,
    ...(options.projectTrusted ? { projectConfig: projectPath } : {}),
  };
}

export async function upsertMcpServerConfig(
  filePath: string,
  name: string,
  config: NativeMcpServerConfig,
): Promise<{ readonly ok: true; readonly replaced: boolean } | { readonly ok: false; readonly error: string }> {
  const res = await updateJsonObjectFileLocked<boolean>({
    filePath,
    mutate: (root) => {
      const servers = isRecord(root.mcpServers) ? { ...root.mcpServers } : {};
      const replaced = Object.hasOwn(servers, name);
      servers[name] = config;
      return { next: { ...root, mcpServers: servers }, result: replaced };
    },
  });
  return res.ok ? { ok: true, replaced: res.result } : { ok: false, error: res.error };
}

export async function patchMcpServerConfig(
  filePath: string,
  name: string,
  patch: { readonly enabled?: boolean; readonly exposure?: NativeMcpExposure },
  options: { readonly override?: boolean } = {},
): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> {
  const res = await updateJsonObjectFileLocked<string | null>({
    filePath,
    mutate: (root) => {
      const servers = isRecord(root.mcpServers) ? { ...root.mcpServers } : {};
      if (!options.override && !Object.hasOwn(servers, name)) {
        return { result: `MCP server "${name}" not found in ${filePath}.` };
      }
      const existing = isRecord(servers[name]) ? { ...servers[name] } : {};
      if (patch.enabled !== undefined) {
        if (!options.override && patch.enabled === true) delete existing.enabled;
        else existing.enabled = patch.enabled;
      }
      if (patch.exposure !== undefined) {
        if (!options.override && patch.exposure === "codemode") delete existing.exposure;
        else existing.exposure = patch.exposure;
      }
      servers[name] = existing;
      return { next: { ...root, mcpServers: servers }, result: null };
    },
  });
  if (!res.ok) return { ok: false, error: res.error };
  return res.result ? { ok: false, error: res.result } : { ok: true };
}

export async function removeMcpServerConfig(
  filePath: string,
  name: string,
): Promise<{ readonly ok: true; readonly removed: boolean } | { readonly ok: false; readonly error: string }> {
  if (!existsSync(filePath)) return { ok: true, removed: false };
  const res = await updateJsonObjectFileLocked<boolean>({
    filePath,
    mutate: (root) => {
      if (!isRecord(root.mcpServers) || !Object.hasOwn(root.mcpServers, name)) {
        return { result: false };
      }
      const servers = { ...root.mcpServers };
      delete servers[name];
      return { next: { ...root, mcpServers: servers }, result: true };
    },
  });
  return res.ok ? { ok: true, removed: res.result } : { ok: false, error: res.error };
}
