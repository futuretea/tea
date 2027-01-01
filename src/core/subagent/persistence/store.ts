import { lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import type { SubagentCapability } from "../../config-schema.js";
import {
  atomicWriteJsonFile,
  updateJsonObjectFileLockedSync,
  validateRegularFileNoSymlink,
} from "../../fs-atomic.js";
import { createEmptySubagentUsage } from "../activity-log.js";
import {
  DEFAULT_MAX_PERSISTED_SUBAGENT_RUNS,
  DEFAULT_PERSISTED_SUBAGENT_TTL_MS,
  MAX_PERSISTED_SUBAGENT_PROMPT_CHARS,
  MAX_PERSISTED_SUBAGENT_SUMMARY_CHARS,
  MAX_SUBAGENT_ARTIFACTS,
  type PersistedRecoveryFailureCode,
  type PersistedRecoveryResult,
  type PersistedSubagentCheckpoint,
  type PersistedSubagentEntrySnapshot,
  type PersistedSubagentRunRecord,
  type SubagentArtifactRef,
  type SubagentPersistenceContext,
  type SubagentPersistenceStoreOptions,
  boundStoredSubagentText,
  buildPersistedRunSnapshot,
  computeSubagentPromptHash,
  extractSubagentArtifactRefs,
  formatDuplicateDispatchMessage,
  formatSubagentArtifactLine,
  formatSubagentSummaryPreview,
  isReadonlyPersistedCapability,
  isSubagentArtifactAvailable,
  redactPersistedText,
  rewriteExpiredSpillPathsInText,
} from "./types.js";

export {
  DEFAULT_MAX_PERSISTED_SUBAGENT_RUNS,
  DEFAULT_PERSISTED_SUBAGENT_TTL_MS,
  MAX_PERSISTED_SUBAGENT_PROMPT_CHARS,
  MAX_PERSISTED_SUBAGENT_SUMMARY_CHARS,
  MAX_SUBAGENT_ARTIFACTS,
  type PersistedRecoveryFailureCode,
  type PersistedRecoveryResult,
  type PersistedSubagentCheckpoint,
  type PersistedSubagentEntrySnapshot,
  type PersistedSubagentRunRecord,
  type SubagentArtifactRef,
  type SubagentPersistenceContext,
  type SubagentPersistenceStoreOptions,
  boundStoredSubagentText,
  buildPersistedRunSnapshot,
  computeSubagentPromptHash,
  extractSubagentArtifactRefs,
  formatDuplicateDispatchMessage,
  formatSubagentArtifactLine,
  formatSubagentSummaryPreview,
  isReadonlyPersistedCapability,
  isSubagentArtifactAvailable,
  rewriteExpiredSpillPathsInText,
};

const PERSISTED_STORE_SCHEMA_VERSION = 1;
const MAX_EXPIRED_TOMBSTONES = 256;
const SAFE_RUN_ID_RE = /^[A-Za-z0-9._-]{1,120}$/;

function canonicalizePathSafe(rawPath: string): string {
  const abs = resolve(rawPath);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

const MAX_REDACT_DEPTH = 64;

function redactMessageValue(value: unknown, visited = new WeakSet<object>(), depth = 0): unknown {
  if (typeof value === "string") return redactPersistedText(value);
  if (!value || typeof value !== "object") return value;
  if (visited.has(value)) return "[redacted-cycle]";
  if (depth >= MAX_REDACT_DEPTH) return "[redacted-deep-value]";
  visited.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => redactMessageValue(item, visited, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactMessageValue(v, visited, depth + 1);
    }
    return out;
  } finally {
    visited.delete(value);
  }
}

function ensureSafeDirectory(dirPath: string): boolean {
  try {
    const st = lstatSync(dirPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== "ENOENT") return false;
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    const st = lstatSync(dirPath);
    return !st.isSymbolicLink() && st.isDirectory();
  }
}

function unlinkBestEffort(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch (err) {
    void err;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const FORBIDDEN_RUN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function createEmptyRunsMap(): Record<string, PersistedSubagentRunRecord> {
  return Object.create(null) as Record<string, PersistedSubagentRunRecord>;
}

function getOwnRun(
  runs: Record<string, PersistedSubagentRunRecord>,
  key: string,
): PersistedSubagentRunRecord | undefined {
  if (!key || FORBIDDEN_RUN_KEYS.has(key) || !Object.hasOwn(runs, key)) return undefined;
  return runs[key];
}

function parsePersistedIndex(raw: Record<string, unknown>): {
  runs: Record<string, PersistedSubagentRunRecord>;
  expiredIds: string[];
} {
  const runs = createEmptyRunsMap();
  if (isRecord(raw.runs)) {
    for (const [k, v] of Object.entries(raw.runs)) {
      if (FORBIDDEN_RUN_KEYS.has(k)) continue;
      if (isRecord(v) && typeof v.id === "string" && typeof v.cwd === "string" && typeof v.expiresAt === "number") {
        runs[k] = v as unknown as PersistedSubagentRunRecord;
      }
    }
  }
  const expiredIds = Array.isArray(raw.expiredIds)
    ? raw.expiredIds.filter((x): x is string => typeof x === "string" && x.length > 0).slice(-MAX_EXPIRED_TOMBSTONES)
    : [];
  return { runs, expiredIds };
}

function mergeOptionalRunFields(
  entry: PersistedSubagentEntrySnapshot,
  existing: PersistedSubagentRunRecord | undefined,
  context: SubagentPersistenceContext | undefined,
  checkpointFile: string | undefined,
): Partial<PersistedSubagentRunRecord> {
  const out: Record<string, unknown> = {};
  const pairs: ReadonlyArray<readonly [string, unknown]> = [
    ["parentSessionId", context?.parentSessionId ?? existing?.parentSessionId],
    ["parentRunId", context?.parentRunId ?? existing?.parentRunId],
    ["parentToolCallId", context?.parentToolCallId ?? existing?.parentToolCallId],
    ["batchId", context?.batchId ?? existing?.batchId],
    ["agent", entry.agent],
    ["model", entry.model],
    ["effort", entry.effort],
    ["checkpointFile", checkpointFile ?? existing?.checkpointFile],
    ["childSessionId", entry.sessionId ?? existing?.childSessionId],
  ];
  for (const [key, value] of pairs) {
    if (value !== undefined) out[key] = value;
  }
  if (entry.disclosedContextPaths) out.disclosedContextPaths = [...entry.disclosedContextPaths];
  return out as Partial<PersistedSubagentRunRecord>;
}

function buildSavedRunRecord(args: {
  readonly entry: PersistedSubagentEntrySnapshot;
  readonly existing: PersistedSubagentRunRecord | undefined;
  readonly context: SubagentPersistenceContext | undefined;
  readonly checkpointFile: string | undefined;
  readonly redactedPrompt: string;
  readonly redactedSummary: string;
  readonly canonicalCwd: string;
  readonly artifacts: readonly SubagentArtifactRef[];
  readonly nowMs: number;
  readonly ttlMs: number;
}): PersistedSubagentRunRecord {
  const { entry, existing, context, checkpointFile, redactedPrompt, redactedSummary, canonicalCwd, artifacts, nowMs, ttlMs } = args;
  return {
    id: entry.id,
    role: entry.role,
    capability: entry.capability,
    cwd: canonicalCwd,
    prompt: redactedPrompt,
    promptHash: computeSubagentPromptHash(entry.prompt),
    status: entry.status,
    summary: redactedSummary,
    turnsUsed: entry.turnsUsed,
    durationMs: entry.durationMs,
    toolCalls: entry.toolCalls,
    usage: { ...entry.usage },
    mutated: entry.mutated,
    resumedCount: entry.resumedCount,
    createdAt: existing?.createdAt ?? nowMs,
    updatedAt: nowMs,
    completedAt: entry.completedAt,
    expiresAt: nowMs + ttlMs,
    checkpointMessageCount: checkpointFile ? entry.messages.length : (existing?.checkpointMessageCount ?? 0),
    artifacts: extractSubagentArtifactRefs("", [...(existing?.artifacts ?? []), ...artifacts]),
    ...mergeOptionalRunFields(entry, existing, context, checkpointFile),
  };
}

/**
 * Atomic, symlink-safe cross-process persistence store for subagent runs under
 * `<TEA_HOME>/subagent-runs/`. Stores parent-child links, task state, model config,
 * secret-redacted session checkpoints, and artifact references with LRU capacity and TTL expiry.
 */
export class SubagentPersistenceStore {
  private readonly teaHome: string;
  private readonly rootDir: string;
  private readonly checkpointsDir: string;
  private readonly indexPath: string;
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(teaHome: string, options: SubagentPersistenceStoreOptions = {}) {
    this.teaHome = teaHome;
    this.rootDir = join(teaHome, "subagent-runs");
    this.checkpointsDir = join(this.rootDir, "checkpoints");
    this.indexPath = join(this.rootDir, "index.json");
    this.maxEntries =
      typeof options.maxEntries === "number" && Number.isFinite(options.maxEntries)
        ? Math.max(1, Math.floor(options.maxEntries))
        : DEFAULT_MAX_PERSISTED_SUBAGENT_RUNS;
    this.ttlMs =
      typeof options.ttlMs === "number" && Number.isFinite(options.ttlMs)
        ? Math.max(1, Math.floor(options.ttlMs))
        : DEFAULT_PERSISTED_SUBAGENT_TTL_MS;
    this.now = options.now ?? Date.now;
  }

  private ensureStoreDirs(): boolean {
    return ensureSafeDirectory(this.teaHome) && ensureSafeDirectory(this.rootDir) && ensureSafeDirectory(this.checkpointsDir);
  }

  private readIndexSafe(): { runs: Record<string, PersistedSubagentRunRecord>; expiredIds: string[] } {
    try {
      if (!validateRegularFileNoSymlink(this.indexPath).ok) return { runs: createEmptyRunsMap(), expiredIds: [] };
      const parsed = JSON.parse(readFileSync(this.indexPath, "utf8")) as unknown;
      return isRecord(parsed) ? parsePersistedIndex(parsed) : { runs: createEmptyRunsMap(), expiredIds: [] };
    } catch {
      return { runs: createEmptyRunsMap(), expiredIds: [] };
    }
  }

  private writeCheckpointSafe(runId: string, messages: readonly unknown[], nowMs: number): string | undefined {
    if (!SAFE_RUN_ID_RE.test(runId) || messages.length === 0 || !this.ensureStoreDirs()) return undefined;
    const fileName = `${runId}.json`;
    const filePath = join(this.checkpointsDir, fileName);
    if (!validateRegularFileNoSymlink(filePath).ok) return undefined;
    const payload: PersistedSubagentCheckpoint = {
      version: PERSISTED_STORE_SCHEMA_VERSION,
      id: runId,
      savedAt: nowMs,
      messages: messages.map((msg) => redactMessageValue(msg)),
    };
    try {
      atomicWriteJsonFile(filePath, payload);
      return fileName;
    } catch {
      return undefined;
    }
  }

  private readCheckpointSafe(fileName: string | undefined): readonly unknown[] | null {
    if (!fileName || !/^[A-Za-z0-9._-]{1,130}\.json$/.test(fileName)) return null;
    const filePath = join(this.checkpointsDir, fileName);
    try {
      if (!validateRegularFileNoSymlink(filePath).ok) return null;
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
      return isRecord(parsed) && Array.isArray(parsed.messages) ? parsed.messages : null;
    } catch {
      return null;
    }
  }

  private pruneAndEvictInPlace(
    runs: Record<string, PersistedSubagentRunRecord>,
    expiredIds: string[],
    nowMs: number,
    protectedBatchId?: string,
  ): string[] {
    const removedCheckpoints: string[] = [];
    for (const [key, rec] of Object.entries(runs)) {
      if (nowMs >= rec.expiresAt) {
        delete runs[key];
        if (!expiredIds.includes(key)) expiredIds.push(key);
        if (rec.checkpointFile) removedCheckpoints.push(rec.checkpointFile);
      }
    }
    const keys = Object.keys(runs);
    if (keys.length > this.maxEntries) {
      const candidates = keys
        .map((key) => ({ key, rec: runs[key]! }))
        .filter((item) => !protectedBatchId || item.rec.batchId !== protectedBatchId)
        .sort((a, b) => a.rec.updatedAt - b.rec.updatedAt);
      let excess = keys.length - this.maxEntries;
      for (const item of candidates) {
        if (excess <= 0) break;
        delete runs[item.key];
        if (item.rec.checkpointFile) removedCheckpoints.push(item.rec.checkpointFile);
        excess -= 1;
      }
    }
    while (expiredIds.length > MAX_EXPIRED_TOMBSTONES) expiredIds.shift();
    return removedCheckpoints;
  }

  private mutateIndex(
    mutator: (runs: Record<string, PersistedSubagentRunRecord>, expiredIds: string[], nowMs: number) => string | undefined,
  ): void {
    if (!this.ensureStoreDirs()) return;
    const nowMs = this.now();
    const res = updateJsonObjectFileLockedSync<string[]>({
      filePath: this.indexPath,
      initialContent: `${JSON.stringify({ version: PERSISTED_STORE_SCHEMA_VERSION, runs: {}, expiredIds: [] }, null, 2)}\n`,
      symlinkPolicy: "refuse",
      allowEmptyAsObject: true,
      allowCorruptFallback: false,
      mutate: (current) => {
        const { runs, expiredIds } = parsePersistedIndex(current);
        const protectedBatchId = mutator(runs, expiredIds, nowMs);
        const checkpointsToRemove = this.pruneAndEvictInPlace(runs, expiredIds, nowMs, protectedBatchId);
        return {
          next: { version: PERSISTED_STORE_SCHEMA_VERSION, runs, expiredIds },
          result: checkpointsToRemove,
        };
      },
    });
    if (!res.ok) return;
    for (const fileName of res.result) unlinkBestEffort(join(this.checkpointsDir, fileName));
  }

  markRunTerminal(runId: string, status: "aborted" | "error", errorSummary?: string): void {
    const key = runId.trim().replace(/^#/, "").toLowerCase();
    if (!key || FORBIDDEN_RUN_KEYS.has(key)) return;
    const safeSummary = errorSummary ? boundStoredSubagentText(errorSummary, MAX_PERSISTED_SUBAGENT_SUMMARY_CHARS) : undefined;
    this.mutateIndex((runs, _expiredIds, nowMs) => {
      const existing = getOwnRun(runs, key);
      if (!existing || existing.status !== "running") return undefined;
      runs[key] = {
        ...existing,
        status,
        ...(safeSummary ? { summary: safeSummary } : {}),
        updatedAt: nowMs,
        completedAt: nowMs,
        expiresAt: nowMs + this.ttlMs,
      };
      return existing.batchId;
    });
  }

  recordDispatchStarted(args: {
    readonly id: string; readonly role: string; readonly agent?: string; readonly capability: SubagentCapability;
    readonly cwd: string; readonly model?: string; readonly effort?: string; readonly prompt: string;
    readonly context?: SubagentPersistenceContext;
  }): void {
    const key = args.id.toLowerCase();
    if (!key || FORBIDDEN_RUN_KEYS.has(key)) return;
    const redactedPrompt = boundStoredSubagentText(args.prompt, MAX_PERSISTED_SUBAGENT_PROMPT_CHARS);
    const canonicalCwd = canonicalizePathSafe(args.cwd);
    const promptHash = computeSubagentPromptHash(args.prompt);
    this.mutateIndex((runs, expiredIds, nowMs) => {
      const idx = expiredIds.indexOf(key);
      if (idx >= 0) expiredIds.splice(idx, 1);
      runs[key] = {
        id: args.id, role: args.role, capability: args.capability, cwd: canonicalCwd, prompt: redactedPrompt,
        promptHash, status: "running", summary: "", turnsUsed: 0, durationMs: 0, toolCalls: 0,
        usage: createEmptySubagentUsage(), mutated: false, resumedCount: 0, createdAt: nowMs, updatedAt: nowMs,
        expiresAt: nowMs + this.ttlMs, checkpointMessageCount: 0, artifacts: [],
        ...(args.context?.parentSessionId ? { parentSessionId: args.context.parentSessionId } : {}),
        ...(args.context?.parentRunId ? { parentRunId: args.context.parentRunId } : {}),
        ...(args.context?.parentToolCallId ? { parentToolCallId: args.context.parentToolCallId } : {}),
        ...(args.context?.batchId ? { batchId: args.context.batchId } : {}),
        ...(args.agent ? { agent: args.agent } : {}),
        ...(args.model ? { model: args.model } : {}),
        ...(args.effort ? { effort: args.effort } : {}),
      };
      return args.context?.batchId;
    });
  }

  saveRun(entry: PersistedSubagentEntrySnapshot, context?: SubagentPersistenceContext): void {
    const nowMs = this.now();
    const key = entry.id.toLowerCase();
    if (!key || FORBIDDEN_RUN_KEYS.has(key)) return;
    const checkpointFile = this.writeCheckpointSafe(entry.id, entry.messages, nowMs);
    const rawRedactedSummary = redactPersistedText(entry.summary);
    const artifacts = extractSubagentArtifactRefs(rawRedactedSummary, [
      ...(entry.artifacts ?? []),
      ...(context?.artifacts ?? []),
    ]);
    const redactedPrompt = boundStoredSubagentText(entry.prompt, MAX_PERSISTED_SUBAGENT_PROMPT_CHARS);
    const redactedSummary = boundStoredSubagentText(rawRedactedSummary, MAX_PERSISTED_SUBAGENT_SUMMARY_CHARS, true);
    const canonicalCwd = canonicalizePathSafe(entry.cwd);
    this.mutateIndex((runs, expiredIds, currentNow) => {
      const existing = getOwnRun(runs, key);
      const idx = expiredIds.indexOf(key);
      if (idx >= 0) expiredIds.splice(idx, 1);
      const record = buildSavedRunRecord({
        entry, existing, context, checkpointFile, redactedPrompt, redactedSummary, canonicalCwd, artifacts,
        nowMs: currentNow, ttlMs: this.ttlMs,
      });
      runs[key] = record;
      return record.batchId;
    });
  }

  getRecord(rawId: string): PersistedSubagentRunRecord | undefined {
    const key = rawId.trim().replace(/^#/, "").toLowerCase();
    if (!key) return undefined;
    const rec = getOwnRun(this.readIndexSafe().runs, key);
    return rec && this.now() < rec.expiresAt ? rec : undefined;
  }

  listRecords(filter?: { readonly cwd?: string; readonly readonlyOnly?: boolean }): PersistedSubagentRunRecord[] {
    const nowMs = this.now();
    const { runs } = this.readIndexSafe();
    const targetCwd = filter?.cwd ? canonicalizePathSafe(filter.cwd) : undefined;
    return Object.values(runs)
      .filter((rec) => nowMs < rec.expiresAt)
      .filter((rec) => !targetCwd || canonicalizePathSafe(rec.cwd) === targetCwd)
      .filter((rec) => !filter?.readonlyOnly || (isReadonlyPersistedCapability(rec.capability) && !rec.mutated))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  findDuplicateDispatch(args: {
    readonly parentSessionId: string;
    readonly parentToolCallId: string;
    readonly promptHash?: string;
  }): PersistedSubagentRunRecord | undefined {
    if (!args.parentSessionId || !args.parentToolCallId) return undefined;
    const nowMs = this.now();
    for (const rec of Object.values(this.readIndexSafe().runs)) {
      if (nowMs >= rec.expiresAt) continue;
      if (rec.parentSessionId !== args.parentSessionId || rec.parentToolCallId !== args.parentToolCallId) continue;
      if (args.promptHash && rec.promptHash !== args.promptHash) continue;
      const didWork = rec.status === "running" || rec.status === "completed" || rec.mutated || rec.turnsUsed > 0 || rec.toolCalls > 0;
      if (!didWork) continue;
      return rec;
    }
    return undefined;
  }

  recoverRun(
    rawId: string,
    options: { readonly cwd: string; readonly requestedAgent?: string; readonly allowWriteRecovery?: boolean },
  ): PersistedRecoveryResult {
    const key = rawId.trim().replace(/^#/, "").toLowerCase();
    if (!key) return { ok: false, code: "not_found", error: `Unknown subagent run "${rawId}".` };
    const nowMs = this.now();
    const { runs, expiredIds } = this.readIndexSafe();
    const rec = getOwnRun(runs, key);
    if (!rec) {
      return expiredIds.includes(key)
        ? { ok: false, code: "expired", error: `Persisted subagent run "${rawId}" has expired and is no longer recoverable.` }
        : { ok: false, code: "not_found", error: `Unknown subagent run "${rawId}".` };
    }
    if (nowMs >= rec.expiresAt) {
      this.pruneExpired();
      return { ok: false, code: "expired", error: `Persisted subagent run "${rec.id}" has expired and is no longer recoverable.` };
    }
    if (canonicalizePathSafe(rec.cwd) !== canonicalizePathSafe(options.cwd)) {
      return { ok: false, code: "cwd_mismatch", error: `Cannot recover run "${rec.id}" from a different working directory.`, record: rec };
    }
    const reqAgent = options.requestedAgent?.trim();
    if (reqAgent && reqAgent !== (rec.agent ?? "")) {
      return {
        ok: false,
        code: "agent_mismatch",
        error: `Cannot recover run "${rec.id}" (agent=${rec.agent ?? "default"}) with different agent "${reqAgent}".`,
        record: rec,
      };
    }
    const isMutating = !isReadonlyPersistedCapability(rec.capability) || rec.mutated;
    if (isMutating && options.allowWriteRecovery !== true) {
      return {
        ok: false,
        code: "write_confirmation_required",
        error:
          `Cross-process recovery of mutating subagent run "${rec.id}" (capability=${rec.capability}, status=${rec.status}) is blocked by default to avoid blind write replay. ` +
          `Inspect workspace state first and retry explicitly with allowWriteRecovery=true (or /agents resume --allow-write-recovery #${rec.id} <prompt>).`,
        record: rec,
      };
    }
    const messages = this.readCheckpointSafe(rec.checkpointFile);
    if (!messages || messages.length === 0) {
      return { ok: false, code: "missing_checkpoint", error: `Persisted subagent run "${rec.id}" has no recoverable checkpoint messages.`, record: rec };
    }
    return { ok: true, entry: buildPersistedRunSnapshot(rec, messages), record: rec };
  }

  pruneExpired(): number {
    let removed = 0;
    this.mutateIndex((runs, _expiredIds, nowMs) => {
      for (const rec of Object.values(runs)) {
        if (nowMs >= rec.expiresAt) removed += 1;
      }
      return undefined;
    });
    return removed;
  }
}
