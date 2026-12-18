import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import lockfile from "proper-lockfile";

export function createIfMissingAtomicWx(filePath: string, initialContent: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  try {
    writeFileSync(filePath, initialContent, { flag: "wx", encoding: "utf8" });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== "EEXIST") throw err;
  }
}

export function atomicWriteJsonFile(filePath: string, data: unknown): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.${randomUUID()}.tmp`);
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  try {
    writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    renameSync(tmpPath, filePath);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

export function copyFileAtomicWithMode(srcPath: string, destPath: string, mode = 0o600): void {
  const dir = dirname(destPath);
  mkdirSync(dir, { recursive: true });
  const content = readFileSync(srcPath);
  const tmpPath = join(dir, `.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmpPath, content, { mode });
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
