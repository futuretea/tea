import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { AutoUpdateConfig } from "../config-schema.js";
import { acquireFileLockWithBackoff, atomicWriteJsonFile, createIfMissingAtomicWx } from "../fs-atomic.js";
import { scrubSubprocessEnv } from "../guard/subprocess-env.js";

export const TEA_NPM_PACKAGE = "@futuretea/tea";
export const TEA_NPM_LATEST_URL = "https://registry.npmjs.org/%40futuretea%2Ftea/latest";
export const AUTO_UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 3_000;
const INSTALL_TIMEOUT_MS = 90_000;
const INSTALL_KILL_GRACE_MS = 2_000;
const INSTALL_LOCK_LEASE_MS = INSTALL_TIMEOUT_MS + 15_000;
const STRICT_SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;
const IN_FLIGHT_SYMBOL = Symbol.for("@futuretea/tea.autoUpdateInFlight");

export interface AutoUpdateStateRecord {
  lastCheckedAt?: number;
  latestVersion?: string;
  lastInstalledVersion?: string;
  lastError?: string;
  installInProgressAt?: number;
}

export type AutoUpdateOutcome =
  | { readonly status: "disabled"; readonly reason: string; readonly currentVersion: string }
  | { readonly status: "skipped_throttle"; readonly currentVersion: string; readonly latestVersion?: string }
  | { readonly status: "up_to_date"; readonly currentVersion: string; readonly latestVersion: string }
  | { readonly status: "available"; readonly currentVersion: string; readonly latestVersion: string; readonly reason: string }
  | { readonly status: "updated"; readonly currentVersion: string; readonly latestVersion: string }
  | { readonly status: "error"; readonly currentVersion: string; readonly error: string };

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

export function isGlobalNodeModulesInstall(moduleDir?: string): boolean {
  try {
    const base = moduleDir ?? dirname(fileURLToPath(import.meta.url));
    const real = realpathSync(base);
    if (real.includes(`${sep}_npx${sep}`) || real.includes(`${sep}.pnpm${sep}`)) return false;
    const marker = `${sep}node_modules${sep}@futuretea${sep}tea`;
    const idx = real.lastIndexOf(marker);
    if (idx < 0) return false;
    const parentOfNodeModules = real.slice(0, idx) || sep;
    if (existsSync(join(parentOfNodeModules, "package.json"))) return false;
    if (existsSync(join(parentOfNodeModules, ".git"))) return false;
    return true;
  } catch {
    return false;
  }
}

function validateRegularPath(filePath: string): { ok: true } | { ok: false; error: string } {
  try {
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { ok: false, error: `Refusing to access symlink or non-regular file "${filePath}".` };
    }
    if (!statSync(realpathSync(filePath)).isFile()) {
      return { ok: false, error: `Refusing to access non-regular file "${filePath}".` };
    }
    return { ok: true };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { ok: true };
    return { ok: false, error: `Failed to inspect "${filePath}": ${String(err)}` };
  }
}

function validateParentDir(dirPath: string): { ok: true } | { ok: false; error: string } {
  try {
    const stat = lstatSync(dirPath);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return { ok: false, error: `Refusing to write through symlink or non-directory "${dirPath}".` };
    }
    return { ok: true };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      try {
        mkdirSync(dirPath, { recursive: true, mode: 0o700 });
        return { ok: true };
      } catch (mkdirErr) {
        return { ok: false, error: `Failed to create "${dirPath}": ${String(mkdirErr)}` };
      }
    }
    return { ok: false, error: `Failed to inspect "${dirPath}": ${String(err)}` };
  }
}

export function readAutoUpdateState(teaHome: string): AutoUpdateStateRecord {
  const statePath = join(teaHome, "update-state.json");
  if (!validateRegularPath(statePath).ok) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(statePath, "utf8"));
    if (!isRecord(parsed)) return {};
    return {
      ...(typeof parsed.lastCheckedAt === "number" ? { lastCheckedAt: parsed.lastCheckedAt } : {}),
      ...(typeof parsed.latestVersion === "string" ? { latestVersion: parsed.latestVersion } : {}),
      ...(typeof parsed.lastInstalledVersion === "string" ? { lastInstalledVersion: parsed.lastInstalledVersion } : {}),
      ...(typeof parsed.lastError === "string" ? { lastError: parsed.lastError } : {}),
      ...(typeof parsed.installInProgressAt === "number" ? { installInProgressAt: parsed.installInProgressAt } : {}),
    };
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
  if (!validateParentDir(dirname(statePath)).ok || !validateRegularPath(statePath).ok) {
    return onLockFailed();
  }
  let release: (() => void) | undefined;
  try {
    createIfMissingAtomicWx(statePath, "{}\n");
    release = await acquireFileLockWithBackoff(statePath);
    if (!validateRegularPath(statePath).ok) return onLockFailed();
    const current = readAutoUpdateState(teaHome);
    const { next, result } = mutator(current);
    if (next) atomicWriteJsonFile(statePath, next);
    return result;
  } catch {
    return onLockFailed();
  } finally {
    release?.();
  }
}

function getInFlightMap(): Map<string, Promise<AutoUpdateOutcome>> {
  const host = globalThis as Record<symbol, unknown>;
  let map = host[IN_FLIGHT_SYMBOL] as Map<string, Promise<AutoUpdateOutcome>> | undefined;
  if (!map) {
    map = new Map<string, Promise<AutoUpdateOutcome>>();
    host[IN_FLIGHT_SYMBOL] = map;
  }
  return map;
}

export async function persistAutoUpdateConfig(
  teaHome: string,
  enabled: boolean,
): Promise<{ ok: true; configPath: string } | { ok: false; configPath: string; error: string }> {
  const configPath = join(teaHome, "tea.local.json");
  const dirCheck = validateParentDir(dirname(configPath));
  if (!dirCheck.ok) return { ok: false, configPath, error: dirCheck.error };
  const preCheck = validateRegularPath(configPath);
  if (!preCheck.ok) return { ok: false, configPath, error: preCheck.error };

  let release: (() => void) | undefined;
  try {
    createIfMissingAtomicWx(configPath, "{}\n");
    release = await acquireFileLockWithBackoff(configPath);
  } catch (err) {
    return { ok: false, configPath, error: `Failed to lock ${configPath}: ${err instanceof Error ? err.message : String(err)}` };
  }
  try {
    const postCheck = validateRegularPath(configPath);
    if (!postCheck.ok) return { ok: false, configPath, error: postCheck.error };
    const text = readFileSync(configPath, "utf8").trim();
    const parsed: unknown = text.length === 0 ? {} : JSON.parse(text);
    if (!isRecord(parsed)) {
      return { ok: false, configPath, error: `Refusing to overwrite non-object JSON at ${configPath}.` };
    }
    const next: Record<string, unknown> = { ...parsed, autoUpdate: { enabled } };
    atomicWriteJsonFile(configPath, next);
    return { ok: true, configPath };
  } catch (err) {
    return { ok: false, configPath, error: `Refusing to overwrite invalid JSON at ${configPath}: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    release?.();
  }
}

async function defaultFetchLatestVersion(): Promise<string> {
  const res = await fetch(TEA_NPM_LATEST_URL, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`npm registry returned HTTP ${res.status}`);
  const payload = (await res.json()) as { version?: unknown };
  const version = typeof payload.version === "string" ? payload.version.trim() : "";
  if (!STRICT_SEMVER_RE.test(version)) throw new Error(`Unexpected npm version "${version}"`);
  return version;
}

export interface NpmInstallInvocation {
  readonly command: string;
  readonly args: readonly string[];
}

interface NpmInstallResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly unavailableReason?: string;
}

function isExistingRegularFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolves a shell-free npm install invocation. On Windows, spawning `npm.cmd` with `shell: false`
 * fails with `EINVAL` on Node.js >= 22 (CVE-2024-27980), so we invoke `npm-cli.js` directly via `node`.
 */
export function resolveNpmInstallInvocation(
  version: string,
  options: {
    platform?: NodeJS.Platform;
    execPath?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
): NpmInstallInvocation | null {
  if (!STRICT_SEMVER_RE.test(version)) return null;
  const installArgs = ["install", "-g", `${TEA_NPM_PACKAGE}@${version}`];
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    return { command: "npm", args: installArgs };
  }
  const execPath = options.execPath ?? process.execPath;
  const env = options.env ?? process.env;
  const candidates: string[] = [];
  const envExecPath = env.npm_execpath?.trim();
  if (envExecPath && /(?:^|[\\/])npm-cli\.js$/i.test(envExecPath)) {
    candidates.push(envExecPath);
  }
  candidates.push(join(dirname(execPath), "node_modules", "npm", "bin", "npm-cli.js"));
  for (const candidate of candidates) {
    if (isExistingRegularFile(candidate)) {
      return { command: execPath, args: [candidate, ...installArgs] };
    }
  }
  return null;
}

function defaultRunNpmInstall(version: string, env: NodeJS.ProcessEnv): Promise<NpmInstallResult> {
  if (!STRICT_SEMVER_RE.test(version)) {
    return Promise.resolve({ ok: false, error: `Invalid version "${version}"` });
  }
  const invocation = resolveNpmInstallInvocation(version, { env });
  if (!invocation) {
    return Promise.resolve({
      ok: false,
      unavailableReason: "npm CLI entrypoint not found on Windows; run 'npm install -g @futuretea/tea@latest' manually",
    });
  }
  return new Promise((resolve) => {
    const child = spawn(invocation.command, [...invocation.args], {
      shell: false,
      env: scrubSubprocessEnv(env),
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: NpmInstallResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      killTimer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { return; }
      }, INSTALL_KILL_GRACE_MS);
      killTimer.unref?.();
      finish({ ok: false, error: `npm install timed out after ${INSTALL_TIMEOUT_MS}ms` });
    }, INSTALL_TIMEOUT_MS);
    timer.unref?.();
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 1024) stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      if (killTimer) clearTimeout(killTimer);
      finish({ ok: false, error: err.message });
    });
    child.on("close", (code) => {
      if (killTimer) clearTimeout(killTimer);
      if (code === 0) finish({ ok: true });
      else finish({ ok: false, error: stderr.trim() || `npm exited with code ${code ?? "null"}` });
    });
  });
}

async function finalizeInstallOutcome(params: {
  teaHome: string;
  now: number;
  currentVersion: string;
  latestVersion: string;
  installRes: NpmInstallResult;
}): Promise<AutoUpdateOutcome> {
  const { teaHome, now, currentVersion, latestVersion, installRes } = params;
  if (!installRes.ok) {
    if (installRes.unavailableReason) {
      await withLockedAutoUpdateState(
        teaHome,
        (cur) => ({
          next: { lastCheckedAt: now, latestVersion, lastInstalledVersion: cur.lastInstalledVersion },
          result: undefined,
        }),
        () => undefined,
      );
      return { status: "available", currentVersion, latestVersion, reason: installRes.unavailableReason };
    }
    const error = installRes.error ?? "npm install failed";
    await withLockedAutoUpdateState(
      teaHome,
      (cur) => ({
        next: { lastCheckedAt: now, latestVersion, lastInstalledVersion: cur.lastInstalledVersion, lastError: error },
        result: undefined,
      }),
      () => undefined,
    );
    return { status: "error", currentVersion, error };
  }

  await withLockedAutoUpdateState(
    teaHome,
    () => ({
      next: { lastCheckedAt: now, latestVersion, lastInstalledVersion: latestVersion },
      result: undefined,
    }),
    () => undefined,
  );
  return { status: "updated", currentVersion, latestVersion };
}

async function installNewerTeaVersion(params: {
  teaHome: string;
  force: boolean;
  now: number;
  currentVersion: string;
  latestVersion: string;
  isGlobalInstall: () => boolean;
  runNpmInstall: (version: string) => Promise<NpmInstallResult>;
}): Promise<AutoUpdateOutcome> {
  const { teaHome, force, now, currentVersion, latestVersion, isGlobalInstall, runNpmInstall } = params;
  type InstallClaim = { kind: "already_installed" | "local_checkout" | "in_progress" | "claimed" };
  const claim = await withLockedAutoUpdateState<InstallClaim>(
    teaHome,
    (cur) => {
      if (cur.lastInstalledVersion === latestVersion && !force) {
        return {
          next: { ...cur, lastCheckedAt: now, latestVersion },
          result: { kind: "already_installed" as const },
        };
      }
      if (!isGlobalInstall()) {
        return {
          next: { lastCheckedAt: now, latestVersion, lastInstalledVersion: cur.lastInstalledVersion },
          result: { kind: "local_checkout" as const },
        };
      }
      if (cur.installInProgressAt && now - cur.installInProgressAt < INSTALL_LOCK_LEASE_MS) {
        return { result: { kind: "in_progress" as const } };
      }
      return {
        next: { ...cur, lastCheckedAt: now, latestVersion, installInProgressAt: now },
        result: { kind: "claimed" as const },
      };
    },
    () => ({ kind: "in_progress" }),
  );

  if (claim.kind === "already_installed") {
    return { status: "available", currentVersion, latestVersion, reason: "already installed in background; restart tea" };
  }
  if (claim.kind === "local_checkout") {
    return { status: "available", currentVersion, latestVersion, reason: "local checkout (skipping global npm install)" };
  }
  if (claim.kind === "in_progress") {
    return { status: "skipped_throttle", currentVersion, latestVersion };
  }

  const installRes = await runNpmInstall(latestVersion);
  return await finalizeInstallOutcome({ teaHome, now, currentVersion, latestVersion, installRes });
}

function checkAutoUpdatePreconditions(params: {
  enabled: boolean;
  env: NodeJS.ProcessEnv;
  force: boolean;
  now: number;
  currentVersion: string;
  prev: AutoUpdateStateRecord;
}): AutoUpdateOutcome | null {
  const { enabled, env, force, now, currentVersion, prev } = params;
  if (force) return null;
  if (!enabled) return { status: "disabled", reason: "disabled in config", currentVersion };
  if (isAutoUpdateDisabledByEnv(env)) return { status: "disabled", reason: "disabled by environment", currentVersion };
  if (prev.lastCheckedAt && now - prev.lastCheckedAt < AUTO_UPDATE_INTERVAL_MS) {
    return { status: "skipped_throttle", currentVersion, latestVersion: prev.latestVersion };
  }
  return null;
}

async function runCheckAndAutoUpdateTea(options: {
  teaHome: string;
  enabled: boolean;
  env: NodeJS.ProcessEnv;
  force: boolean;
  now: number;
  currentVersion: string;
  isGlobalInstall: () => boolean;
  fetchLatestVersion: () => Promise<string>;
  runNpmInstall: (version: string) => Promise<NpmInstallResult>;
}): Promise<AutoUpdateOutcome> {
  const { teaHome, enabled, env, force, now, currentVersion } = options;
  const prev = readAutoUpdateState(teaHome);
  const skipped = checkAutoUpdatePreconditions({ enabled, env, force, now, currentVersion, prev });
  if (skipped) return skipped;

  let latestVersion: string;
  try {
    latestVersion = await options.fetchLatestVersion();
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    await withLockedAutoUpdateState(
      teaHome,
      (cur) => ({
        next: { ...cur, lastCheckedAt: now, lastError: error },
        result: undefined,
      }),
      () => undefined,
    );
    return { status: "error", currentVersion, error };
  }

  if (!isNewerSemver(latestVersion, currentVersion)) {
    await withLockedAutoUpdateState(
      teaHome,
      (cur) => ({
        next: { lastCheckedAt: now, latestVersion, lastInstalledVersion: cur.lastInstalledVersion },
        result: undefined,
      }),
      () => undefined,
    );
    return { status: "up_to_date", currentVersion, latestVersion };
  }

  return await installNewerTeaVersion({
    teaHome,
    force,
    now,
    currentVersion,
    latestVersion,
    isGlobalInstall: options.isGlobalInstall,
    runNpmInstall: options.runNpmInstall,
  });
}

export async function checkAndAutoUpdateTea(options: {
  teaHome: string;
  enabled: boolean;
  env?: NodeJS.ProcessEnv;
  force?: boolean;
  now?: () => number;
  currentVersion?: string;
  isGlobalInstall?: () => boolean;
  fetchLatestVersion?: () => Promise<string>;
  runNpmInstall?: (version: string) => Promise<NpmInstallResult>;
}): Promise<AutoUpdateOutcome> {
  const env = options.env ?? process.env;
  const key = options.teaHome;
  const inFlight = getInFlightMap();
  const existing = inFlight.get(key);
  if (existing) return await existing;

  const task = runCheckAndAutoUpdateTea({
    teaHome: options.teaHome,
    enabled: options.enabled,
    env,
    force: Boolean(options.force),
    now: (options.now ?? Date.now)(),
    currentVersion: options.currentVersion ?? readInstalledTeaVersion(),
    isGlobalInstall: options.isGlobalInstall ?? (() => isGlobalNodeModulesInstall()),
    fetchLatestVersion: options.fetchLatestVersion ?? defaultFetchLatestVersion,
    runNpmInstall: options.runNpmInstall ?? ((v) => defaultRunNpmInstall(v, env)),
  }).finally(() => {
    if (inFlight.get(key) === task) inFlight.delete(key);
  });
  inFlight.set(key, task);
  return await task;
}
