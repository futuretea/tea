import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { AutoUpdateConfig } from "../config-schema.js";
import { updateJsonObjectFileLocked, validateRegularFileNoSymlink } from "../fs-atomic.js";
import { sanitizeTerminalInlineText } from "../guard/terminal-sanitize.js";
import { redactHighConfidenceSecrets } from "../guard/secret-redact.js";

export const TEA_NPM_PACKAGE = "@futuretea/tea";
export const TEA_NPM_LATEST_URL = "https://registry.npmjs.org/%40futuretea%2Ftea/latest";
export const AUTO_UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const AUTO_UPDATE_ERROR_RETRY_MS = 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 5_000;
const MAX_ERROR_CHARS = 240;
const MAX_EPOCH_MS = 8.64e15;
const STRICT_SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;
const PNPM_GLOBAL_DIR_RE = /(?:^|[\\/])pnpm[\\/]global[\\/]\d+[\\/]/i;
const IN_FLIGHT_SYMBOL = Symbol.for("@futuretea/tea.autoUpdateInFlight");

export type TeaInstallKind = "npm-global" | "pnpm-global" | "npx" | "project-local" | "local-checkout";

export interface AutoUpdateStateRecord {
  lastCheckedAt?: number;
  latestVersion?: string;
  lastErrorAt?: number;
  lastError?: string;
  lastChangelogVersion?: string;
}

export type UpdateCheckOutcome =
  | { readonly status: "disabled"; readonly reason: string; readonly currentVersion: string }
  | { readonly status: "skipped_throttle"; readonly currentVersion: string; readonly latestVersion?: string }
  | { readonly status: "up_to_date"; readonly currentVersion: string; readonly latestVersion: string }
  | {
      readonly status: "update_available";
      readonly currentVersion: string;
      readonly latestVersion: string;
      readonly installKind: TeaInstallKind;
      readonly manualCommand: string;
    }
  | { readonly status: "error"; readonly currentVersion: string; readonly error: string };

export interface PackageManagerInvocation {
  readonly command: string;
  readonly args: readonly string[];
  readonly manager: "npm" | "pnpm";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function mergeAutoUpdateConfig(target: AutoUpdateConfig, raw: unknown): void {
  if (typeof raw === "boolean") {
    target.enabled = raw;
    return;
  }
  if (!isRecord(raw)) return;
  if (typeof raw.enabled === "boolean") target.enabled = raw.enabled;
}

export function isAutoUpdateDisabledByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = (env.TEA_NO_AUTO_UPDATE ?? "").trim().toLowerCase();
  if (flag === "1" || flag === "true" || flag === "yes") return true;
  const ci = (env.CI ?? "").trim().toLowerCase();
  if (ci === "1" || ci === "true") return true;
  return Boolean(env.VITEST);
}

export function isNewerSemver(candidate: string, current: string): boolean {
  const nextMatch = STRICT_SEMVER_RE.exec(candidate.trim());
  const curMatch = STRICT_SEMVER_RE.exec(current.trim());
  if (!nextMatch || !curMatch) return false;
  for (let i = 1; i <= 3; i += 1) {
    const a = Number(nextMatch[i]);
    const b = Number(curMatch[i]);
    if (a !== b) return a > b;
  }
  return false;
}

export function readInstalledTeaVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkgPath = join(here, "..", "..", "..", "package.json");
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
    return typeof parsed.version === "string" && parsed.version.trim() ? parsed.version.trim() : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function isUnderPnpmHomeGlobal(realPath: string, env: NodeJS.ProcessEnv): boolean {
  const pnpmHome = env.PNPM_HOME?.trim();
  if (!pnpmHome) return false;
  let resolvedHome: string;
  try {
    resolvedHome = realpathSync(pnpmHome);
  } catch {
    resolvedHome = resolve(pnpmHome);
  }
  const prefix = `${resolvedHome}${sep}global${sep}`;
  if (process.platform === "win32") {
    return realPath.toLowerCase().startsWith(prefix.toLowerCase());
  }
  return realPath.startsWith(prefix);
}

export function detectTeaInstallKind(moduleDir?: string, env: NodeJS.ProcessEnv = process.env): TeaInstallKind {
  try {
    const base = moduleDir ?? dirname(fileURLToPath(import.meta.url));
    const real = realpathSync(base);
    if (real.includes(`${sep}_npx${sep}`)) return "npx";
    if (real.includes(`${sep}.pnpm${sep}`)) {
      if (PNPM_GLOBAL_DIR_RE.test(real) || isUnderPnpmHomeGlobal(real, env)) {
        return "pnpm-global";
      }
      return "project-local";
    }
    const marker = `${sep}node_modules${sep}@futuretea${sep}tea`;
    const idx = real.lastIndexOf(marker);
    if (idx < 0) return "local-checkout";
    const parentOfNodeModules = real.slice(0, idx) || sep;
    if (existsSync(join(parentOfNodeModules, "package.json"))) return "project-local";
    if (existsSync(join(parentOfNodeModules, ".git"))) return "project-local";
    return "npm-global";
  } catch {
    return "local-checkout";
  }
}

export function formatManualUpdateHint(version: string, installKind: TeaInstallKind): string {
  const target = STRICT_SEMVER_RE.test(version) ? version : "latest";
  switch (installKind) {
    case "npm-global":
      return `npm install -g ${TEA_NPM_PACKAGE}@${target}`;
    case "pnpm-global":
      return `pnpm add -g ${TEA_NPM_PACKAGE}@${target}`;
    case "npx":
      return `npx ${TEA_NPM_PACKAGE}@${target}`;
    case "project-local":
      return `npm install ${TEA_NPM_PACKAGE}@${target}`;
    case "local-checkout":
      return "git pull && pnpm build";
  }
}

export function resolveRegistryLatestUrl(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.npm_config_registry?.trim();
  if (!configured) return TEA_NPM_LATEST_URL;
  try {
    const parsed = new URL(configured);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
      return TEA_NPM_LATEST_URL;
    }
    const basePath = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${basePath}/%40futuretea%2Ftea/latest`;
  } catch {
    return TEA_NPM_LATEST_URL;
  }
}

function isExistingFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function resolveNpmGlobalInvocation(
  version: string,
  platform: NodeJS.Platform,
  execPath: string,
  env: NodeJS.ProcessEnv,
): PackageManagerInvocation | null {
  const installArgs = ["install", "-g", `${TEA_NPM_PACKAGE}@${version}`];
  if (platform !== "win32") {
    const siblingNpm = join(dirname(execPath), "npm");
    return { command: isExistingFile(siblingNpm) ? siblingNpm : "npm", args: installArgs, manager: "npm" };
  }
  const candidates: string[] = [];
  const envExecPath = env.npm_execpath?.trim();
  if (envExecPath && /(?:^|[\\/])npm-cli\.js$/i.test(envExecPath)) {
    candidates.push(envExecPath);
  }
  candidates.push(join(dirname(execPath), "node_modules", "npm", "bin", "npm-cli.js"));
  const resolved = candidates.find((candidate) => isExistingFile(candidate));
  return resolved ? { command: execPath, args: [resolved, ...installArgs], manager: "npm" } : null;
}

function resolvePnpmGlobalInvocation(
  version: string,
  platform: NodeJS.Platform,
  execPath: string,
  env: NodeJS.ProcessEnv,
): PackageManagerInvocation | null {
  const installArgs = ["add", "-g", `${TEA_NPM_PACKAGE}@${version}`];
  if (platform !== "win32") {
    return { command: "pnpm", args: installArgs, manager: "pnpm" };
  }
  const envExecPath = env.npm_execpath?.trim();
  if (envExecPath && /(?:^|[\\/])pnpm\.cjs$/i.test(envExecPath) && isExistingFile(envExecPath)) {
    return { command: execPath, args: [envExecPath, ...installArgs], manager: "pnpm" };
  }
  const pnpmHome = env.PNPM_HOME?.trim();
  const pnpmExe = pnpmHome ? join(pnpmHome, "pnpm.exe") : undefined;
  return pnpmExe && isExistingFile(pnpmExe) ? { command: pnpmExe, args: installArgs, manager: "pnpm" } : null;
}

/**
 * Resolves a shell-free package manager invocation for explicit `tea update`.
 * - For `npm-global` on POSIX, prefers the `npm` sibling of `process.execPath` so nvm/asdf/volta
 *   installations update the exact active Node prefix rather than an unrelated `npm` on `PATH`.
 * - For `npm-global` on Windows, invokes `npm-cli.js` directly via `node.exe` to avoid `EINVAL`
 *   when spawning `.cmd` with `shell: false` on Node.js >= 22 (CVE-2024-27980).
 * - For `pnpm-global`, invokes `pnpm add -g` directly on POSIX, or `pnpm.cjs`/`pnpm.exe` on Windows.
 */
export function resolveTeaUpdateInvocation(
  version: string,
  options: {
    installKind?: TeaInstallKind;
    platform?: NodeJS.Platform;
    execPath?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
): PackageManagerInvocation | null {
  if (!STRICT_SEMVER_RE.test(version)) return null;
  const env = options.env ?? process.env;
  const installKind = options.installKind ?? detectTeaInstallKind(undefined, env);
  const platform = options.platform ?? process.platform;
  const execPath = options.execPath ?? process.execPath;

  if (installKind === "npm-global") return resolveNpmGlobalInvocation(version, platform, execPath, env);
  if (installKind === "pnpm-global") return resolvePnpmGlobalInvocation(version, platform, execPath, env);
  return null;
}

function isValidEpochMs(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_EPOCH_MS;
}

function normalizeUpdateError(raw: string): string {
  const redacted = redactHighConfidenceSecrets(raw).text;
  const clean = sanitizeTerminalInlineText(redacted);
  if (!clean) return "unknown error";
  return clean.length > MAX_ERROR_CHARS ? `${clean.slice(0, MAX_ERROR_CHARS)}...` : clean;
}

function parseAutoUpdateStateRecord(parsed: Record<string, unknown>): AutoUpdateStateRecord {
  return {
    ...(isValidEpochMs(parsed.lastCheckedAt) ? { lastCheckedAt: parsed.lastCheckedAt } : {}),
    ...(typeof parsed.latestVersion === "string" ? { latestVersion: parsed.latestVersion } : {}),
    ...(isValidEpochMs(parsed.lastErrorAt) ? { lastErrorAt: parsed.lastErrorAt } : {}),
    ...(typeof parsed.lastError === "string" ? { lastError: parsed.lastError } : {}),
    ...(typeof parsed.lastChangelogVersion === "string" ? { lastChangelogVersion: parsed.lastChangelogVersion } : {}),
  };
}

export function readAutoUpdateState(teaHome: string): AutoUpdateStateRecord {
  const statePath = join(teaHome, "update-state.json");
  if (!validateRegularFileNoSymlink(statePath).ok) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(statePath, "utf8"));
    if (!isRecord(parsed)) return {};
    return parseAutoUpdateStateRecord(parsed);
  } catch {
    return {};
  }
}

async function withLockedAutoUpdateState<T>(
  teaHome: string,
  mutator: (current: AutoUpdateStateRecord) => { next?: AutoUpdateStateRecord; result: T },
  onLockFailed: () => T,
): Promise<T> {
  const statePath = join(teaHome, "update-state.json");
  const res = await updateJsonObjectFileLocked({
    filePath: statePath,
    allowCorruptFallback: true,
    mutate: (raw) => {
      const { next, result } = mutator(parseAutoUpdateStateRecord(raw));
      return { ...(next ? { next: { ...next } } : {}), result };
    },
  });
  return res.ok ? res.result : onLockFailed();
}

function getInFlightMap(): Map<string, Promise<UpdateCheckOutcome>> {
  const host = globalThis as Record<symbol, unknown>;
  let map = host[IN_FLIGHT_SYMBOL] as Map<string, Promise<UpdateCheckOutcome>> | undefined;
  if (!map) {
    map = new Map<string, Promise<UpdateCheckOutcome>>();
    host[IN_FLIGHT_SYMBOL] = map;
  }
  return map;
}

export async function persistAutoUpdateConfig(
  teaHome: string,
  enabled: boolean,
): Promise<{ ok: true; configPath: string } | { ok: false; configPath: string; error: string }> {
  const configPath = join(teaHome, "tea.local.json");
  const res = await updateJsonObjectFileLocked({
    filePath: configPath,
    mutate: (current) => ({ next: { ...current, autoUpdate: { enabled } }, result: undefined }),
  });
  if (!res.ok) return { ok: false, configPath, error: res.error };
  return { ok: true, configPath };
}

async function defaultFetchLatestVersion(env: NodeJS.ProcessEnv, timeoutMs: number): Promise<string> {
  const url = resolveRegistryLatestUrl(env);
  const res = await fetch(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`npm registry returned HTTP ${res.status}`);
  const payload = (await res.json()) as { version?: unknown };
  const version = typeof payload.version === "string" ? payload.version.trim() : "";
  if (!STRICT_SEMVER_RE.test(version)) {
    throw new Error(`Unexpected npm version "${normalizeUpdateError(version).slice(0, 64)}"`);
  }
  return version;
}

function checkPreconditions(params: {
  enabled: boolean;
  env: NodeJS.ProcessEnv;
  force: boolean;
  now: number;
  currentVersion: string;
  prev: AutoUpdateStateRecord;
}): UpdateCheckOutcome | null {
  const { enabled, env, force, now, currentVersion, prev } = params;
  if (force) return null;
  if (!enabled) return { status: "disabled", reason: "disabled in config", currentVersion };
  if (isAutoUpdateDisabledByEnv(env)) return { status: "disabled", reason: "disabled by environment", currentVersion };
  if (
    prev.lastCheckedAt !== undefined &&
    now >= prev.lastCheckedAt &&
    now - prev.lastCheckedAt < AUTO_UPDATE_INTERVAL_MS
  ) {
    return {
      status: "skipped_throttle",
      currentVersion,
      ...(prev.latestVersion ? { latestVersion: prev.latestVersion } : {}),
    };
  }
  if (
    prev.lastErrorAt !== undefined &&
    now >= prev.lastErrorAt &&
    now - prev.lastErrorAt < AUTO_UPDATE_ERROR_RETRY_MS
  ) {
    return {
      status: "skipped_throttle",
      currentVersion,
      ...(prev.latestVersion ? { latestVersion: prev.latestVersion } : {}),
    };
  }
  return null;
}

async function runCheckForTeaUpdate(options: {
  teaHome: string;
  enabled: boolean;
  env: NodeJS.ProcessEnv;
  force: boolean;
  now: number;
  currentVersion: string;
  installKind: TeaInstallKind;
  fetchLatestVersion: () => Promise<string>;
}): Promise<UpdateCheckOutcome> {
  const { teaHome, enabled, env, force, now, currentVersion, installKind } = options;
  const prev = readAutoUpdateState(teaHome);
  const skipped = checkPreconditions({ enabled, env, force, now, currentVersion, prev });
  if (skipped) return skipped;

  let latestVersion: string;
  try {
    latestVersion = await options.fetchLatestVersion();
  } catch (err) {
    const error = normalizeUpdateError(err instanceof Error ? err.message : String(err));
    await withLockedAutoUpdateState(
      teaHome,
      (cur) => ({
        next: { ...cur, lastErrorAt: now, lastError: error },
        result: undefined,
      }),
      () => undefined,
    );
    return { status: "error", currentVersion, error };
  }

  await withLockedAutoUpdateState(
    teaHome,
    (cur) => ({
      next: {
        lastCheckedAt: now,
        latestVersion,
        ...(cur.lastChangelogVersion ? { lastChangelogVersion: cur.lastChangelogVersion } : {}),
      },
      result: undefined,
    }),
    () => undefined,
  );

  if (!isNewerSemver(latestVersion, currentVersion)) {
    return { status: "up_to_date", currentVersion, latestVersion };
  }

  return {
    status: "update_available",
    currentVersion,
    latestVersion,
    installKind,
    manualCommand: formatManualUpdateHint(latestVersion, installKind),
  };
}

export async function checkForTeaUpdate(options: {
  teaHome: string;
  enabled: boolean;
  env?: NodeJS.ProcessEnv;
  force?: boolean;
  timeoutMs?: number;
  now?: () => number;
  currentVersion?: string;
  installKind?: TeaInstallKind;
  fetchLatestVersion?: () => Promise<string>;
}): Promise<UpdateCheckOutcome> {
  const env = options.env ?? process.env;
  const force = Boolean(options.force);
  const key = `${options.teaHome}:${force ? "force" : "auto"}`;
  const inFlight = getInFlightMap();
  const existing = inFlight.get(key);
  if (existing) return await existing;

  const installKind = options.installKind ?? detectTeaInstallKind(undefined, env);
  const timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS;
  const task = runCheckForTeaUpdate({
    teaHome: options.teaHome,
    enabled: options.enabled,
    env,
    force,
    now: (options.now ?? Date.now)(),
    currentVersion: options.currentVersion ?? readInstalledTeaVersion(),
    installKind,
    fetchLatestVersion: options.fetchLatestVersion ?? (() => defaultFetchLatestVersion(env, timeoutMs)),
  }).finally(() => {
    if (inFlight.get(key) === task) inFlight.delete(key);
  });
  inFlight.set(key, task);
  return await task;
}
