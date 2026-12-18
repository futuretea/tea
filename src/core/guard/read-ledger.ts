import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

export interface FileSnapshot {
  mtimeMs: number;
  size: number;
  ino: number;
}

export type FreshnessCheckResult =
  | { status: "ok" }
  | { status: "unread"; canonicalPath: string }
  | { status: "stale"; canonicalPath: string };

const MAX_LEDGER_ENTRIES = 500;

function resolveCanonicalTarget(rawPath: string, cwd: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  const abs = isAbsolute(trimmed) ? trimmed : resolve(cwd, trimmed);
  if (!existsSync(abs)) return null;
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function statSnapshot(filePath: string): FileSnapshot | null {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return null;
    return { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino };
  } catch {
    return null;
  }
}

/**
 * Bounded session-scoped LRU ledger tracking file snapshots read or written by the agent,
 * used by optional guardrails.staleWriteCheck to detect blind or stale overwrites.
 */
export class FileReadLedger {
  private readonly entries = new Map<string, FileSnapshot>();

  recordRead(rawPath: string, cwd: string): void {
    const canonical = resolveCanonicalTarget(rawPath, cwd);
    if (!canonical) return;
    const snap = statSnapshot(canonical);
    if (!snap) return;
    this.entries.delete(canonical);
    this.entries.set(canonical, snap);
    if (this.entries.size > MAX_LEDGER_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
  }

  checkBeforeWrite(rawPath: string, cwd: string): FreshnessCheckResult {
    const canonical = resolveCanonicalTarget(rawPath, cwd);
    if (!canonical) return { status: "ok" }; // New file creation is always allowed
    const current = statSnapshot(canonical);
    if (!current) return { status: "ok" };

    const prior = this.entries.get(canonical);
    if (!prior) return { status: "unread", canonicalPath: canonical };
    const unchanged =
      prior.mtimeMs === current.mtimeMs && prior.size === current.size && prior.ino === current.ino;
    return unchanged ? { status: "ok" } : { status: "stale", canonicalPath: canonical };
  }

  clear(): void {
    this.entries.clear();
  }
}
