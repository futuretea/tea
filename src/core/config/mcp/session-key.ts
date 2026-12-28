import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { BundledExtensionsConfig } from "../../config-schema.js";
import { resolveBundledToolBinary, withBundledToolsPath } from "../bundled-tools.js";
import { resolveTeaHome } from "../paths/tea-paths.js";
import { type NativeMcpServerEntry, expandHomeDir, resolveEffectiveStdioCwd, resolveMcpHeaders, resolveMcpStdioEnv } from "./config.js";

export interface TeaMcpEnsureInput {
  readonly name: string;
  readonly target:
    | { readonly kind: "http"; readonly url: string }
    | { readonly kind: "stdio"; readonly command: string; readonly args: readonly string[]; readonly cwd?: string };
  readonly headers?: Readonly<Record<string, string>>;
  readonly env?: Readonly<Record<string, string>>;
  readonly profile?: string;
  readonly credentialProvider?: string;
  readonly timeoutSecs?: number;
  readonly insecure?: boolean;
  readonly autoOauth?: boolean;
}

const SESSION_SLUG_MAX = 48;

function slugifyServerName(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SESSION_SLUG_MAX);
  return slug || "mcp";
}

/**
 * Resolves child environment for invoking `tea-mcp`:
 * - Explicit `TEA_MCP_HOME` is always honored.
 * - Default `TEA_HOME` (`~/.tea`) leaves `TEA_MCP_HOME` unset so `tea` shares
 *   standalone terminal `tea-mcp` sessions and OS Keychain credentials seamlessly.
 * - Non-default custom `TEA_HOME` profiles (e.g. tests or isolated profiles)
 *   scope `TEA_MCP_HOME` to `<TEA_HOME>/mcp-state` so they never touch user state.
 */
export function resolveTeaMcpChildEnv(
  teaHome: string,
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  // Only append tea-mcp to PATH without re-enabling opt-out bundled tools (teaGuard/teaMemory/teaWorkflow/teaLens).
  const withPath = withBundledToolsPath(env, {
    teaMcp: true,
    teaGuard: false,
    teaMemory: false,
    teaWorkflow: false,
    teaLens: false,
  });
  if (env.TEA_MCP_HOME?.trim()) return withPath;
  const effectiveHome = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  const defaultTeaHome = resolveTeaHome({}, effectiveHome);
  if (resolve(teaHome) === resolve(defaultTeaHome)) {
    return withPath;
  }
  return {
    ...withPath,
    TEA_MCP_HOME: join(teaHome, "mcp-state"),
  };
}

function canonicalDirKey(dirPath: string): string {
  const abs = resolve(dirPath);
  try {
    return realpathSync(abs);
  } catch (err) {
    void err;
    return abs;
  }
}

export function resolveBridgeSessionName(entry: NativeMcpServerEntry, cwd: string): string {
  const base = slugifyServerName(entry.name);
  const cfg = entry.config;
  if ("url" in cfg) {
    if (entry.scope === "project") {
      const hash = createHash("sha256").update(canonicalDirKey(cwd)).digest("hex").slice(0, 8);
      return `${base}-${hash}`;
    }
    return base;
  }
  const expandedCwd = cfg.cwd ? expandHomeDir(cfg.cwd) : undefined;
  const fixedAbsoluteCwd = expandedCwd !== undefined && isAbsolute(expandedCwd);
  if (entry.scope === "global" && fixedAbsoluteCwd) {
    return base;
  }
  const effectiveCwd = expandedCwd ? resolve(cwd, expandedCwd) : resolve(cwd);
  const hash = createHash("sha256").update(canonicalDirKey(effectiveCwd)).digest("hex").slice(0, 8);
  return `${base}-${hash}`;
}

export function isTeaMcpBinaryAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  return resolveBundledToolBinary("tea-mcp", env) !== undefined;
}

// Pi's --no-mcp is fixed for the lifetime of the process. Keep both sides on
// one decision across /reload, without applying it to grandchildren or SDK hosts.
export function prepareTeaMcpLaunch(bundled: BundledExtensionsConfig, childEnv: NodeJS.ProcessEnv, cwd: string): boolean {
  const active = shouldUseTeaMcp(bundled, childEnv, cwd);
  childEnv.TEA_INTERNAL_MCP_OWNER = `${process.pid}:${active ? "tea" : "pi"}`;
  return active;
}

export function launchedTeaMcp(env: NodeJS.ProcessEnv): boolean | undefined {
  const owner = env.TEA_INTERNAL_MCP_OWNER;
  if (owner === `${process.ppid}:tea`) return true;
  if (owner === `${process.ppid}:pi`) return false;
  return undefined;
}

export function shouldUseTeaMcp(bundled: BundledExtensionsConfig, env: NodeJS.ProcessEnv, cwd = process.cwd()): boolean {
  return bundled.teaMcp !== false && isTeaMcpBridgeCapable(env, cwd);
}

// Probe once per launch, not per host process: runCli callers can change PATH,
// the working directory, or the binary between sessions.
export function isTeaMcpBridgeCapable(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): boolean {
  const resolved = resolveBundledToolBinary("tea-mcp", env);
  if (!resolved) return false;
  const probe = spawnSync(resolved.command, [...resolved.prefixArgs, "session", "ensure", "--help"], {
    env,
    cwd,
    shell: false,
    encoding: "utf8",
    timeout: 3_000,
  });
  return probe.status === 0;
}

export function buildEnsureInputFromEntry(
  entry: NativeMcpServerEntry,
  cwd: string,
  env: NodeJS.ProcessEnv,
  providerToken?: string,
): { readonly sessionName: string; readonly input: TeaMcpEnsureInput } {
  const sessionName = resolveBridgeSessionName(entry, cwd);
  const cfg = entry.config;
  if ("url" in cfg) {
    const headers = resolveMcpHeaders(cfg.headers, env, entry.name);
    if (providerToken && !Object.keys(headers).some((k) => k.toLowerCase() === "authorization")) {
      headers.Authorization = `Bearer ${providerToken}`;
    }
    return {
      sessionName,
      input: {
        name: sessionName,
        target: { kind: "http", url: cfg.url },
        headers,
        profile: cfg.profile ?? "default",
        ...(cfg.credentialProvider ? { credentialProvider: cfg.credentialProvider } : {}),
        timeoutSecs: cfg.timeout ?? 60,
        insecure: cfg.insecure ?? false,
        autoOauth: !cfg.auth && !Object.keys(headers).some((k) => k.toLowerCase() === "authorization"),
      },
    };
  }
  const stdioEnv = resolveMcpStdioEnv(cfg.env, env, entry.name);
  return {
    sessionName,
    input: {
      name: sessionName,
      target: {
        kind: "stdio",
        command: cfg.command,
        args: cfg.args ?? [],
        cwd: resolveEffectiveStdioCwd(cfg, cwd),
      },
      env: stdioEnv,
      timeoutSecs: cfg.timeout ?? 60,
      autoOauth: false,
    },
  };
}
