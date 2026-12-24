import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { atomicWriteJsonFile, validateRegularFileNoSymlink } from "../../fs-atomic.js";
import type {
  SessionCatalogEntry,
  SessionIndexRecord,
  SessionSourceAdapter,
  SessionSourceDescriptor,
  SessionTurnSummary,
} from "./types.js";

const INDEX_SCHEMA_VERSION = 1;
const MAX_DETAIL_CACHE_FILES = 200;
const MAX_CATALOG_ENTRIES = 1_000;
const CATALOG_STRING_KEYS = ["refKey", "source", "id", "locator", "cwd", "title"] as const;
const CATALOG_NUMBER_KEYS = [
  "createdAtMs",
  "updatedAtMs",
  "sourceMtimeMs",
  "sourceSizeBytes",
  "turnCount",
  "messageCount",
] as const;

interface CatalogFilePayload {
  readonly schemaVersion: 1;
  readonly entries: Record<string, SessionCatalogEntry>;
}

function hashRefKey(refKey: string): string {
  return createHash("sha256").update(refKey).digest("hex").slice(0, 24);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function hasFieldTypes(rec: Record<string, unknown>, keys: readonly string[], expectedType: "string" | "number"): boolean {
  return keys.every((key) => typeof rec[key] === expectedType);
}

function isValidCatalogEntry(raw: unknown): raw is SessionCatalogEntry {
  if (!raw || typeof raw !== "object") return false;
  const r = raw as Record<string, unknown>;
  return (
    hasFieldTypes(r, CATALOG_STRING_KEYS, "string") &&
    hasFieldTypes(r, CATALOG_NUMBER_KEYS, "number") &&
    isStringArray(r.filesTouched) &&
    isStringArray(r.recentTopics)
  );
}

function isValidTurnSummary(raw: unknown): raw is SessionTurnSummary {
  if (!raw || typeof raw !== "object") return false;
  const r = raw as Record<string, unknown>;
  return (
    typeof r.turnIndex === "number" &&
    typeof r.entryId === "string" &&
    typeof r.userPreview === "string" &&
    typeof r.assistantPreview === "string" &&
    isStringArray(r.toolsUsed) &&
    isStringArray(r.filesTouched)
  );
}

function isValidIndexRecord(raw: unknown): raw is SessionIndexRecord {
  if (!raw || typeof raw !== "object") return false;
  const r = raw as Record<string, unknown>;
  return (
    r.schemaVersion === INDEX_SCHEMA_VERSION &&
    isValidCatalogEntry(r) &&
    typeof r.hasCompaction === "boolean" &&
    Array.isArray(r.turns) &&
    r.turns.every((t) => isValidTurnSummary(t))
  );
}

function isExistingDirNoSymlink(dirPath: string): boolean {
  try {
    const st = lstatSync(dirPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

function ensureDirNoSymlink(dirPath: string, mode = 0o700): boolean {
  try {
    const st = lstatSync(dirPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== "ENOENT") return false;
    try {
      mkdirSync(dirPath, { recursive: true, mode });
      return isExistingDirNoSymlink(dirPath);
    } catch {
      return false;
    }
  }
}

export function toCatalogEntry(record: SessionIndexRecord): SessionCatalogEntry {
  return {
    refKey: record.refKey,
    source: record.source,
    id: record.id,
    locator: record.locator,
    cwd: record.cwd,
    title: record.title,
    createdAtMs: record.createdAtMs,
    updatedAtMs: record.updatedAtMs,
    sourceMtimeMs: record.sourceMtimeMs,
    sourceSizeBytes: record.sourceSizeBytes,
    turnCount: record.turnCount,
    messageCount: record.messageCount,
    filesTouched: record.filesTouched.slice(0, 12),
    recentTopics: record.recentTopics.slice(0, 3),
  };
}

export class SessionRefIndexStore {
  readonly rootDir: string;
  readonly catalogPath: string;
  readonly detailDir: string;

  constructor(teaHome: string) {
    this.rootDir = join(resolve(teaHome), "session-ref-index");
    this.catalogPath = join(this.rootDir, "catalog.v1.json");
    this.detailDir = join(this.rootDir, "sessions");
  }

  private ensureDirs(): boolean {
    return ensureDirNoSymlink(this.rootDir, 0o700) && ensureDirNoSymlink(this.detailDir, 0o700);
  }

  private detailFilePath(refKey: string): string {
    return join(this.detailDir, `${hashRefKey(refKey)}.v1.json`);
  }

  loadCatalog(): Map<string, SessionCatalogEntry> {
    const map = new Map<string, SessionCatalogEntry>();
    if (!isExistingDirNoSymlink(this.rootDir)) return map;
    if (!existsSync(this.catalogPath) || !validateRegularFileNoSymlink(this.catalogPath).ok) return map;
    try {
      const parsed = JSON.parse(readFileSync(this.catalogPath, "utf8")) as Partial<CatalogFilePayload>;
      if (parsed.schemaVersion !== INDEX_SCHEMA_VERSION || !parsed.entries || typeof parsed.entries !== "object") {
        return map;
      }
      for (const [key, entry] of Object.entries(parsed.entries)) {
        if (isValidCatalogEntry(entry) && entry.refKey === key) map.set(key, entry);
      }
    } catch {
      return new Map();
    }
    return map;
  }

  saveCatalog(entries: ReadonlyMap<string, SessionCatalogEntry>): void {
    if (!this.ensureDirs()) return;
    if (existsSync(this.catalogPath) && !validateRegularFileNoSymlink(this.catalogPath).ok) {
      return;
    }
    const sorted =
      entries.size > MAX_CATALOG_ENTRIES
        ? Array.from(entries.entries())
            .sort((a, b) => b[1].updatedAtMs - a[1].updatedAtMs)
            .slice(0, MAX_CATALOG_ENTRIES)
        : Array.from(entries.entries());
    const recordObj: Record<string, SessionCatalogEntry> = {};
    for (const [key, value] of sorted) recordObj[key] = value;
    try {
      atomicWriteJsonFile(this.catalogPath, { schemaVersion: INDEX_SCHEMA_VERSION, entries: recordObj } satisfies CatalogFilePayload);
    } catch (err) {
      void err;
    }
  }

  readFreshDetail(descriptor: SessionSourceDescriptor): SessionIndexRecord | undefined {
    if (!isExistingDirNoSymlink(this.rootDir) || !isExistingDirNoSymlink(this.detailDir)) return undefined;
    const filePath = this.detailFilePath(descriptor.refKey);
    if (!existsSync(filePath) || !validateRegularFileNoSymlink(filePath).ok) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
      if (!isValidIndexRecord(parsed)) return undefined;
      if (
        parsed.refKey !== descriptor.refKey ||
        parsed.locator !== descriptor.locator ||
        parsed.sourceMtimeMs !== descriptor.mtimeMs ||
        parsed.sourceSizeBytes !== descriptor.sizeBytes
      ) {
        return undefined;
      }
      return parsed;
    } catch {
      return undefined;
    }
  }

  writeDetail(record: SessionIndexRecord): void {
    if (!this.ensureDirs()) return;
    const filePath = this.detailFilePath(record.refKey);
    if (existsSync(filePath) && !validateRegularFileNoSymlink(filePath).ok) {
      return;
    }
    try {
      atomicWriteJsonFile(filePath, record);
      this.pruneDetailCacheBestEffort();
    } catch (err) {
      void err;
    }
  }

  getOrBuildSessionIndex(adapter: SessionSourceAdapter, descriptor: SessionSourceDescriptor): SessionIndexRecord {
    const cached = this.readFreshDetail(descriptor);
    if (cached) return cached;
    const built = adapter.extractIndexRecord(descriptor);
    this.writeDetail(built);
    return built;
  }

  private pruneDetailCacheBestEffort(): void {
    if (!isExistingDirNoSymlink(this.rootDir) || !isExistingDirNoSymlink(this.detailDir)) return;
    try {
      const files = readdirSync(this.detailDir).filter((f) => f.endsWith(".v1.json"));
      if (files.length <= MAX_DETAIL_CACHE_FILES) return;
      const ranked = files
        .map((name) => {
          const full = join(this.detailDir, name);
          try {
            const st = lstatSync(full);
            if (st.isSymbolicLink() || !st.isFile()) return null;
            return { full, mtimeMs: st.mtimeMs };
          } catch {
            return null;
          }
        })
        .filter((item): item is { full: string; mtimeMs: number } => item !== null)
        .sort((a, b) => a.mtimeMs - b.mtimeMs);
      const excess = ranked.length - MAX_DETAIL_CACHE_FILES;
      for (let i = 0; i < excess; i += 1) {
        const victim = ranked[i]!.full;
        if (!validateRegularFileNoSymlink(victim).ok) continue;
        try {
          rmSync(victim, { force: true });
        } catch (err) {
          void err;
        }
      }
    } catch (err) {
      void err;
    }
  }
}
