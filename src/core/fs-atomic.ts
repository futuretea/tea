import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import lockfile from "proper-lockfile";

export type LockedJsonSymlinkPolicy = "refuse" | "pre-resolved";

export type LockedJsonUpdateStage = "path" | "lock" | "parse" | "write";

export interface LockedJsonUpdateOptions<T> {
  filePath: string;
  initialContent?: string;
  symlinkPolicy?: LockedJsonSymlinkPolicy;
  allowEmptyAsObject?: boolean;
  allowCorruptFallback?: boolean;
  mutate: (current: Record<string, unknown>) => { next?: Record<string, unknown>; result: T };
}

export type LockedJsonUpdateResult<T> =
  | { ok: true; result: T; wrote: boolean }
  | { ok: false; stage: LockedJsonUpdateStage; error: string; cause?: unknown };

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function validateRegularFileNoSymlink(filePath: string): { ok: true } | { ok: false; error: string } {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return { ok: false, error: `Refusing to write through symlink or non-regular file at ${filePath}` };
    }
    return { ok: true };
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") return { ok: true };
    return { ok: false, error: `Unable to inspect ${filePath}: ${errorMessage(err)}` };
  }
}

function ensureParentDirNoSymlink(dirPath: string, mode = 0o700): { ok: true } | { ok: false; error: string } {
  try {
    const st = lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { ok: false, error: `Refusing to use symlink or non-directory parent at ${dirPath}` };
    }
    return { ok: true };
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
      return { ok: false, error: `Unable to inspect ${dirPath}: ${errorMessage(err)}` };
    }
    try {
      mkdirSync(dirPath, { recursive: true, mode });
      return { ok: true };
    } catch (mkdirErr) {
      return { ok: false, error: `Failed to create ${dirPath}: ${errorMessage(mkdirErr)}` };
    }
  }
}

export function createIfMissingAtomicWx(filePath: string, initialContent: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  try {
    writeFileSync(filePath, initialContent, { flag: "wx", encoding: "utf8" });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== "EEXIST") throw err;
  }
}

export function writeFileExclusive(filePath: string, content: string, mode = 0o600): void {
  writeFileSync(filePath, content, { encoding: "utf8", flag: "wx", mode });
}

export function writeBinaryFileExclusive(filePath: string, content: Uint8Array, mode = 0o600): void {
  writeFileSync(filePath, content, { flag: "wx", mode });
}

export function atomicWriteTextFile(
  filePath: string,
  content: string,
  options: { mode?: number; dirMode?: number } = {},
): void {
  const mode = options.mode ?? 0o600;
  const dir = dirname(filePath);
  if (options.dirMode !== undefined) {
    mkdirSync(dir, { recursive: true, mode: options.dirMode });
  } else {
    mkdirSync(dir, { recursive: true });
  }
  const tmpPath = join(dir, `.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmpPath, content, { encoding: "utf8", flag: "wx", mode });
    chmodSync(tmpPath, mode);
    renameSync(tmpPath, filePath);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

export function atomicWriteJsonFile(filePath: string, data: unknown): void {
  atomicWriteTextFile(filePath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
}

export function copyFileAtomicWithMode(srcPath: string, destPath: string, mode = 0o600): void {
  const dir = dirname(destPath);
  mkdirSync(dir, { recursive: true });
  const content = readFileSync(srcPath);
  const tmpPath = join(dir, `.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmpPath, content, { flag: "wx", mode });
    chmodSync(tmpPath, mode);
    renameSync(tmpPath, destPath);
    chmodSync(destPath, mode);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

export async function acquireFileLockWithBackoff(targetPath: string, maxAttempts = 25): Promise<() => void> {
  let delayMs = 15;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return lockfile.lockSync(targetPath, { realpath: false, stale: 10_000 });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== "ELOCKED" || attempt === maxAttempts) throw err;
      await new Promise((resolveDelay) => setTimeout(resolveDelay, delayMs));
      delayMs = Math.min(delayMs * 1.5, 200);
    }
  }
  throw new Error(`Failed to acquire lock for ${targetPath}`);
}

function readLockedJsonObject(
  filePath: string,
  allowEmptyAsObject: boolean,
  allowCorruptFallback: boolean,
): { ok: true; data: Record<string, unknown> } | { ok: false; error: string; cause?: unknown } {
  try {
    const raw = readFileSync(filePath, "utf8");
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      if (allowEmptyAsObject || allowCorruptFallback) return { ok: true, data: {} };
      return { ok: false, error: `Refusing to overwrite empty JSON file at ${filePath}` };
    }
    const parsed: unknown = JSON.parse(trimmed);
    if (!isJsonRecord(parsed)) {
      if (allowCorruptFallback) return { ok: true, data: {} };
      return { ok: false, error: `Refusing to overwrite non-object JSON at ${filePath}` };
    }
    return { ok: true, data: { ...parsed } };
  } catch (err) {
    if (allowCorruptFallback) return { ok: true, data: {} };
    return {
      ok: false,
      error: `Refusing to overwrite invalid JSON at ${filePath}: ${errorMessage(err)}`,
      cause: err,
    };
  }
}

function acquireFileLockSyncWithBackoff(targetPath: string, maxAttempts = 12): () => void {
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
  let delayMs = 10;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return lockfile.lockSync(targetPath, { realpath: false, stale: 10_000 });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== "ELOCKED" || attempt === maxAttempts) throw err;
      Atomics.wait(sleepBuf, 0, 0, Math.round(delayMs));
      delayMs = Math.min(delayMs * 1.5, 50);
    }
  }
  throw new Error(`Failed to acquire lock for ${targetPath}`);
}

export function updateJsonObjectFileLockedSync<T>(
  options: LockedJsonUpdateOptions<T>,
): LockedJsonUpdateResult<T> {
  const {
    filePath,
    initialContent = "{}\n",
    symlinkPolicy = "refuse",
    allowEmptyAsObject = true,
    allowCorruptFallback = false,
    mutate,
  } = options;

  if (symlinkPolicy === "refuse") {
    const dirCheck = ensureParentDirNoSymlink(dirname(filePath), 0o700);
    if (!dirCheck.ok) return { ok: false, stage: "path", error: dirCheck.error };
    const preCheck = validateRegularFileNoSymlink(filePath);
    if (!preCheck.ok) return { ok: false, stage: "path", error: preCheck.error };
  }

  let release: (() => void) | undefined;
  try {
    createIfMissingAtomicWx(filePath, initialContent);
    if (symlinkPolicy === "refuse") {
      const postCreateCheck = validateRegularFileNoSymlink(filePath);
      if (!postCreateCheck.ok) return { ok: false, stage: "path", error: postCreateCheck.error };
    }
    release = acquireFileLockSyncWithBackoff(filePath);
  } catch (err) {
    return {
      ok: false,
      stage: "lock",
      error: `Failed to lock ${filePath}: ${errorMessage(err)}`,
      cause: err,
    };
  }

  try {
    if (symlinkPolicy === "refuse") {
      const lockedCheck = validateRegularFileNoSymlink(filePath);
      if (!lockedCheck.ok) return { ok: false, stage: "path", error: lockedCheck.error };
    }
    const readRes = readLockedJsonObject(filePath, allowEmptyAsObject, allowCorruptFallback);
    if (!readRes.ok) {
      return { ok: false, stage: "parse", error: readRes.error, cause: readRes.cause };
    }
    const { next, result } = mutate(readRes.data);
    if (next !== undefined) {
      atomicWriteJsonFile(filePath, next);
      return { ok: true, result, wrote: true };
    }
    return { ok: true, result, wrote: false };
  } catch (err) {
    return {
      ok: false,
      stage: "write",
      error: `Failed to update ${filePath}: ${errorMessage(err)}`,
      cause: err,
    };
  } finally {
    release?.();
  }
}

export async function updateJsonObjectFileLocked<T>(
  options: LockedJsonUpdateOptions<T>,
): Promise<LockedJsonUpdateResult<T>> {
  const {
    filePath,
    initialContent = "{}\n",
    symlinkPolicy = "refuse",
    allowEmptyAsObject = true,
    allowCorruptFallback = false,
    mutate,
  } = options;

  if (symlinkPolicy === "refuse") {
    const dirCheck = ensureParentDirNoSymlink(dirname(filePath), 0o700);
    if (!dirCheck.ok) return { ok: false, stage: "path", error: dirCheck.error };
    const preCheck = validateRegularFileNoSymlink(filePath);
    if (!preCheck.ok) return { ok: false, stage: "path", error: preCheck.error };
  }

  let release: (() => void) | undefined;
  try {
    createIfMissingAtomicWx(filePath, initialContent);
    if (symlinkPolicy === "refuse") {
      const postCreateCheck = validateRegularFileNoSymlink(filePath);
      if (!postCreateCheck.ok) return { ok: false, stage: "path", error: postCreateCheck.error };
    }
    release = await acquireFileLockWithBackoff(filePath);
  } catch (err) {
    return {
      ok: false,
      stage: "lock",
      error: `Failed to lock ${filePath}: ${errorMessage(err)}`,
      cause: err,
    };
  }

  try {
    // Keep the locked critical section strictly synchronous so Pi's synchronous FileSettingsStorage never starves.
    if (symlinkPolicy === "refuse") {
      const lockedCheck = validateRegularFileNoSymlink(filePath);
      if (!lockedCheck.ok) return { ok: false, stage: "path", error: lockedCheck.error };
    }
    const readRes = readLockedJsonObject(filePath, allowEmptyAsObject, allowCorruptFallback);
    if (!readRes.ok) {
      return { ok: false, stage: "parse", error: readRes.error, cause: readRes.cause };
    }
    const { next, result } = mutate(readRes.data);
    if (next !== undefined) {
      atomicWriteJsonFile(filePath, next);
      return { ok: true, result, wrote: true };
    }
    return { ok: true, result, wrote: false };
  } catch (err) {
    return {
      ok: false,
      stage: "write",
      error: `Failed to update ${filePath}: ${errorMessage(err)}`,
      cause: err,
    };
  } finally {
    release?.();
  }
}
