import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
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
  // Only append tea-mcp to PATH without re-enabling opt-out bundled tools (teaGuard/teaMemory/teaWorkflow).
  const withPath = withBundledToolsPath(env, {
    teaMcp: true,
    teaGuard: false,
    teaMemory: false,
    teaWorkflow: false,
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

const bridgeCapabilityCache = new Map<string, boolean>();

/**
 * Probes whether the resolved `tea-mcp` binary supports the unified bridge contract
 * (`session ensure` & `session attach --stdio`). Memoized per binary path + mtime so
 * older bundled `tea-mcp` releases cleanly keep Pi's built-in `/mcp` fallback active.
 */
export function isTeaMcpBridgeCapable(env: NodeJS.ProcessEnv = process.env): boolean {
  const resolved = resolveBundledToolBinary("tea-mcp", env);
  if (!resolved) return false;
  let mtime = 0;
  try {
    mtime = statSync(resolved.command).mtimeMs;
  } catch (err) {
    void err;
  }
  const key = `${resolved.command}\0${resolved.prefixArgs.join("\0")}\0${mtime}`;
  const cached = bridgeCapabilityCache.get(key);
  if (cached !== undefined) return cached;
  const probe = spawnSync(resolved.command, [...resolved.prefixArgs, "session", "ensure", "--help"], {
    env,
    shell: false,
    encoding: "utf8",
    timeout: 3_000,
  });
  const ok = probe.status === 0;
  bridgeCapabilityCache.set(key, ok);
  return ok;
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
