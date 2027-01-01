import { randomBytes } from "node:crypto";
import type { SubagentCapability } from "../config-schema.js";
import type { SubagentGlobalRule } from "./subagent-context.js";
import {
  MAX_SUBAGENT_STORED_STEPS,
  type SubagentStepRecord,
  type SubagentUsageTotals,
  mergeSubagentUsages,
} from "./activity-log.js";
import {
  MAX_PERSISTED_SUBAGENT_PROMPT_CHARS,
  MAX_PERSISTED_SUBAGENT_SUMMARY_CHARS,
  type PersistedRecoveryFailureCode,
  type PersistedSubagentRunRecord,
  type SubagentArtifactRef,
  type SubagentPersistenceContext,
  type SubagentPersistenceStore,
  boundStoredSubagentText,
  buildPersistedRunSnapshot,
  extractSubagentArtifactRefs,
} from "./persistence/store.js";

export const MAX_SUBAGENT_HISTORY_ENTRIES = 12;
export const DEFAULT_MAX_RESUMABLE_SUBAGENT_ENTRIES = 128;
export const DEFAULT_RESUMABLE_SUBAGENT_TTL_MS = 2 * 60 * 60 * 1_000;

export interface SubagentRunHistoryEntry {
  id: string;
  role: string;
  agent?: string;
  capability: SubagentCapability;
  cwd: string;
  model?: string;
  effort?: string;
  prompt: string;
  status: string;
  summary: string;
  turnsUsed: number;
  durationMs: number;
  toolCalls: number;
  usage: SubagentUsageTotals;
  steps: SubagentStepRecord[];
  mutated: boolean;
  resumedCount: number;
  completedAt: number;
  sessionId?: string;
  globalRules?: SubagentGlobalRule[];
  disclosedContextPaths?: string[];
  artifacts?: SubagentArtifactRef[];
  messages: unknown[];
}

export interface SubagentRunHistoryStoreOptions {
  readonly maxRecentEntries?: number;
  readonly maxResumableEntries?: number;
  readonly resumableTtlMs?: number;
  readonly now?: () => number;
  readonly persistence?: SubagentPersistenceStore;
}

export interface RecordSubagentRunOptions extends SubagentPersistenceContext {
  readonly runId?: string;
}

export type HydratedPersistedRecoveryResult =
  | { readonly ok: true; readonly entry: SubagentRunHistoryEntry; readonly record: PersistedSubagentRunRecord }
  | {
      readonly ok: false;
      readonly code: PersistedRecoveryFailureCode;
      readonly error: string;
      readonly record?: PersistedSubagentRunRecord;
    };

type SubagentUiHistoryRecord = Omit<
  SubagentRunHistoryEntry,
  "sessionId" | "globalRules" | "disclosedContextPaths" | "messages"
>;

interface ResumableRunRecord {
  entry: SubagentRunHistoryEntry;
  expiresAt: number;
  batchId?: string;
}

function normalizeHistorySlug(role: string): string {
  const cleaned = role.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned || "subagent";
}

function normalizeRunIdKey(rawId: string): string {
  return rawId.trim().replace(/^#/, "").toLowerCase();
}

function normalizePositiveLimit(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(1, Math.floor(value)) : fallback;
}

function cloneHistoryEntry(entry: SubagentRunHistoryEntry): SubagentRunHistoryEntry {
  return {
    ...entry,
    usage: { ...entry.usage },
    steps: entry.steps.map((s) => ({ ...s })),
    ...(entry.globalRules ? { globalRules: entry.globalRules.map((r) => ({ ...r })) } : {}),
    ...(entry.disclosedContextPaths ? { disclosedContextPaths: [...entry.disclosedContextPaths] } : {}),
    ...(entry.artifacts && entry.artifacts.length > 0 ? { artifacts: entry.artifacts.map((a) => ({ ...a })) } : {}),
    messages: [...entry.messages],
  };
}

function toUiHistoryRecord(entry: SubagentRunHistoryEntry): SubagentUiHistoryRecord {
  const { sessionId: _s, globalRules: _g, disclosedContextPaths: _d, messages: _m, ...ui } = entry;
  return {
    ...ui,
    usage: { ...ui.usage },
    steps: ui.steps.map((s) => ({ ...s })),
    ...(ui.artifacts && ui.artifacts.length > 0 ? { artifacts: ui.artifacts.map((a) => ({ ...a })) } : {}),
  };
}

function applyResumedPatch(
  base: SubagentRunHistoryEntry,
  patch: Omit<SubagentRunHistoryEntry, "id" | "role" | "agent" | "cwd" | "resumedCount">,
  mergedArtifacts: SubagentArtifactRef[],
): void {
  base.capability = patch.capability;
  base.model = patch.model ?? base.model;
  base.effort = patch.effort ?? base.effort;
  base.prompt = boundStoredSubagentText(patch.prompt, MAX_PERSISTED_SUBAGENT_PROMPT_CHARS);
  base.status = patch.status;
  base.summary = boundStoredSubagentText(patch.summary, MAX_PERSISTED_SUBAGENT_SUMMARY_CHARS);
  base.turnsUsed += patch.turnsUsed;
  base.durationMs += patch.durationMs;
  base.toolCalls += patch.toolCalls;
  base.usage = mergeSubagentUsages([base.usage, patch.usage]);
  base.steps = [...base.steps, ...patch.steps].slice(-MAX_SUBAGENT_STORED_STEPS);
  base.mutated = base.mutated || patch.mutated;
  base.resumedCount += 1;
  base.completedAt = patch.completedAt;
  if (mergedArtifacts.length > 0) base.artifacts = mergedArtifacts;
  if (patch.sessionId) base.sessionId = patch.sessionId;
  if (patch.globalRules && !base.globalRules) base.globalRules = patch.globalRules.map((r) => ({ ...r }));
  if (patch.messages.length > 0) {
    base.messages = [...patch.messages];
    if (patch.disclosedContextPaths !== undefined) {
      base.disclosedContextPaths = [...patch.disclosedContextPaths];
    }
  }
}

export class SubagentRunHistoryStore {
  private readonly maxRecentEntries: number;
  private readonly maxResumableEntries: number;
  private readonly resumableTtlMs: number;
  private readonly now: () => number;
  private readonly persistence?: SubagentPersistenceStore;
  private readonly recentEntries: SubagentUiHistoryRecord[] = [];
  private readonly resumableEntries = new Map<string, ResumableRunRecord>();
  private readonly expiredIds = new Set<string>();
  private sequence = 0;
  private batchSequence = 0;

  constructor(optionsOrMaxRecent: number | SubagentRunHistoryStoreOptions = MAX_SUBAGENT_HISTORY_ENTRIES) {
    const opts = typeof optionsOrMaxRecent === "number" ? { maxRecentEntries: optionsOrMaxRecent } : optionsOrMaxRecent;
    this.maxRecentEntries = normalizePositiveLimit(opts.maxRecentEntries, MAX_SUBAGENT_HISTORY_ENTRIES);
    this.maxResumableEntries = normalizePositiveLimit(
      opts.maxResumableEntries,
      Math.max(DEFAULT_MAX_RESUMABLE_SUBAGENT_ENTRIES, this.maxRecentEntries),
    );
    this.resumableTtlMs =
      typeof opts.resumableTtlMs === "number" && Number.isFinite(opts.resumableTtlMs)
        ? Math.max(0, opts.resumableTtlMs)
        : DEFAULT_RESUMABLE_SUBAGENT_TTL_MS;
    this.now = opts.now ?? Date.now;
    this.persistence = opts.persistence;
  }

  get resumableCount(): number {
    this.pruneExpired();
    return this.resumableEntries.size;
  }

  beginBatch(): string {
    this.batchSequence += 1;
    return `batch-${this.batchSequence}`;
  }

  allocateRunId(role: string): string {
    return this.nextUniqueRunId(role);
  }

  recordDispatchStarted(args: {
    readonly id: string;
    readonly role: string;
    readonly agent?: string;
    readonly capability: SubagentCapability;
    readonly cwd: string;
    readonly model?: string;
    readonly effort?: string;
    readonly prompt: string;
    readonly context?: SubagentPersistenceContext;
  }): void {
    this.persistence?.recordDispatchStarted(args);
  }

  findDuplicateDispatch(args: {
    readonly parentSessionId: string;
    readonly parentToolCallId: string;
    readonly promptHash?: string;
  }): PersistedSubagentRunRecord | undefined {
    return this.persistence?.findDuplicateDispatch(args);
  }

  markPersistedRunTerminal(runId: string, status: "aborted" | "error", errorSummary?: string): void {
    this.persistence?.markRunTerminal(runId, status, errorSummary);
  }

  getPersistedRecord(rawId: string): PersistedSubagentRunRecord | undefined {
    return this.persistence?.getRecord(rawId);
  }

  getWithPersisted(rawId: string): SubagentRunHistoryEntry | undefined {
    const inMemory = this.get(rawId);
    if (inMemory) return inMemory;
    const persisted = this.persistence?.getRecord(rawId);
    if (!persisted) return undefined;
    return {
      ...buildPersistedRunSnapshot(persisted, persisted.checkpointMessageCount > 0 ? [{}] : []),
      steps: [],
    };
  }

  listWithPersisted(cwd?: string): SubagentRunHistoryEntry[] {
    const inMemory = this.list();
    if (!this.persistence) return inMemory;
    const seen = new Set(inMemory.map((e) => e.id.toLowerCase()));
    const persisted = this.persistence
      .listRecords({ cwd, readonlyOnly: false })
      .filter((rec) => {
        if (rec.status === "running" || seen.has(rec.id.toLowerCase())) return false;
        return (
          rec.checkpointMessageCount > 0 ||
          rec.turnsUsed > 0 ||
          rec.toolCalls > 0 ||
          rec.artifacts.length > 0 ||
          (rec.status !== "aborted" && rec.summary.trim().length > 0)
        );
      })
      .map((rec) => ({
        ...buildPersistedRunSnapshot(rec, rec.checkpointMessageCount > 0 ? [{}] : []),
        steps: [],
      }));
    return [...inMemory, ...persisted];
  }

  listPersistedRecoverable(cwd?: string, options?: { readonly readonlyOnly?: boolean }): SubagentRunHistoryEntry[] {
    if (!this.persistence) return [];
    return this.persistence
      .listRecords({ cwd, readonlyOnly: options?.readonlyOnly ?? true })
      .filter((rec) => rec.checkpointMessageCount > 0)
      .map((rec) => ({
        ...buildPersistedRunSnapshot(rec, [{}]),
        steps: [],
      }));
  }

  recoverPersisted(
    rawId: string,
    options: {
      readonly cwd: string;
      readonly requestedAgent?: string;
      readonly allowWriteRecovery?: boolean;
      readonly hydrate?: boolean;
    },
  ): HydratedPersistedRecoveryResult {
    if (!this.persistence) {
      return { ok: false, code: "not_found", error: `Unknown subagent run "${rawId}".` };
    }
    const recovered = this.persistence.recoverRun(rawId, options);
    if (!recovered.ok) return recovered;
    const entry: SubagentRunHistoryEntry = { ...recovered.entry, steps: [] };
    if (options.hydrate === true) {
      this.hydrateRecovered(entry, recovered.record.batchId);
    }
    return { ok: true, entry: cloneHistoryEntry(entry), record: recovered.record };
  }

  private hydrateRecovered(entry: SubagentRunHistoryEntry, batchId?: string): void {
    const nowMs = this.now();
    const cloned = cloneHistoryEntry(entry);
    const key = cloned.id.toLowerCase();
    this.expiredIds.delete(key);
    this.resumableEntries.set(key, {
      entry: cloned,
      expiresAt: this.computeExpiresAt(nowMs),
      ...(batchId ? { batchId } : {}),
    });
    this.evictResumableOverflow(batchId);
    this.upsertRecent(toUiHistoryRecord(cloned));
  }

  private nextUniqueRunId(role: string): string {
    const slug = normalizeHistorySlug(role);
    for (;;) {
      this.sequence += 1;
      const id = `${slug}-${this.sequence}-${randomBytes(3).toString("hex")}`;
      const key = id.toLowerCase();
      if (!this.resumableEntries.has(key) && !this.recentEntries.some((e) => e.id.toLowerCase() === key)) {
        return id;
      }
    }
  }

  private computeExpiresAt(nowMs: number): number {
    return this.resumableTtlMs > 0 ? nowMs + this.resumableTtlMs : Number.POSITIVE_INFINITY;
  }

  private markExpired(key: string): void {
    this.expiredIds.delete(key);
    this.expiredIds.add(key);
    const cap = Math.max(64, this.maxResumableEntries * 2);
    if (this.expiredIds.size > cap) {
      const oldest = this.expiredIds.values().next().value;
      if (oldest !== undefined) this.expiredIds.delete(oldest);
    }
  }

  pruneExpired(nowMs: number = this.now()): number {
    if (this.resumableTtlMs <= 0 || this.resumableEntries.size === 0) return 0;
    let removed = 0;
    for (const [key, rec] of this.resumableEntries) {
      if (nowMs >= rec.expiresAt) {
        this.resumableEntries.delete(key);
        this.markExpired(key);
        removed += 1;
      }
    }
    return removed;
  }

  private upsertRecent(record: SubagentUiHistoryRecord): void {
    const key = record.id.toLowerCase();
    const idx = this.recentEntries.findIndex((e) => e.id.toLowerCase() === key);
    if (idx >= 0) this.recentEntries.splice(idx, 1);
    this.recentEntries.push(record);
    while (this.recentEntries.length > this.maxRecentEntries) {
      this.recentEntries.shift();
    }
  }

  private evictResumableOverflow(protectedBatchId?: string): void {
    while (this.resumableEntries.size > this.maxResumableEntries) {
      let evictKey: string | undefined;
      for (const [key, rec] of this.resumableEntries) {
        if (!protectedBatchId || rec.batchId !== protectedBatchId) {
          evictKey = key;
          break;
        }
      }
      if (!evictKey) break;
      this.resumableEntries.delete(evictKey);
    }
  }

  record(
    input: Omit<SubagentRunHistoryEntry, "id" | "resumedCount">,
    options?: RecordSubagentRunOptions,
  ): SubagentRunHistoryEntry {
    const nowMs = this.now();
    this.pruneExpired(nowMs);
    const id = options?.runId?.trim() || this.nextUniqueRunId(input.role);
    const artifacts = extractSubagentArtifactRefs(input.summary, [
      ...(input.artifacts ?? []),
      ...(options?.artifacts ?? []),
    ]);
    const rawEntry = cloneHistoryEntry({
      ...input,
      id,
      resumedCount: 0,
      ...(artifacts.length > 0 ? { artifacts } : {}),
    });
    const entry: SubagentRunHistoryEntry = {
      ...rawEntry,
      prompt: boundStoredSubagentText(rawEntry.prompt, MAX_PERSISTED_SUBAGENT_PROMPT_CHARS),
      summary: boundStoredSubagentText(rawEntry.summary, MAX_PERSISTED_SUBAGENT_SUMMARY_CHARS),
    };
    this.upsertRecent(toUiHistoryRecord(entry));
    if (entry.messages.length > 0) {
      const key = id.toLowerCase();
      this.expiredIds.delete(key);
      this.resumableEntries.set(key, {
        entry,
        expiresAt: this.computeExpiresAt(nowMs),
        ...(options?.batchId ? { batchId: options.batchId } : {}),
      });
      this.evictResumableOverflow(options?.batchId);
    }
    this.persistence?.saveRun(rawEntry, options);
    return cloneHistoryEntry(entry);
  }

  private resolveResumedBase(
    id: string,
    key: string,
  ): { base: SubagentRunHistoryEntry; batchId?: string } | undefined {
    const resumableRec = this.resumableEntries.get(key);
    if (resumableRec) return { base: resumableRec.entry, batchId: resumableRec.batchId };
    const recentRec = this.recentEntries.find((e) => e.id.toLowerCase() === key);
    if (recentRec) {
      return {
        base: { ...recentRec, usage: { ...recentRec.usage }, steps: recentRec.steps.map((s) => ({ ...s })), messages: [] },
      };
    }
    const persisted = this.persistence?.getRecord(id);
    if (!persisted) return undefined;
    return { base: { ...buildPersistedRunSnapshot(persisted, []), steps: [] }, batchId: persisted.batchId };
  }

  updateResumed(
    id: string,
    patch: Omit<SubagentRunHistoryEntry, "id" | "role" | "agent" | "cwd" | "resumedCount">,
    context?: SubagentPersistenceContext,
  ): SubagentRunHistoryEntry | undefined {
    const key = normalizeRunIdKey(id);
    if (!key) return undefined;
    const nowMs = this.now();
    this.pruneExpired(nowMs);
    const resolved = this.resolveResumedBase(id, key);
    if (!resolved) return undefined;
    const { base, batchId: preservedBatchId } = resolved;

    const mergedArtifacts = extractSubagentArtifactRefs(patch.summary, [
      ...(base.artifacts ?? []),
      ...(patch.artifacts ?? []),
      ...(context?.artifacts ?? []),
    ]);
    applyResumedPatch(base, patch, mergedArtifacts);
    if (base.messages.length > 0) {
      this.resumableEntries.delete(key);
      this.expiredIds.delete(key);
      this.resumableEntries.set(key, {
        entry: base,
        expiresAt: this.computeExpiresAt(nowMs),
        ...(preservedBatchId ? { batchId: preservedBatchId } : {}),
      });
      this.evictResumableOverflow(preservedBatchId);
    }
    this.upsertRecent(toUiHistoryRecord(base));
    this.persistence?.saveRun(
      { ...base, prompt: patch.prompt, summary: patch.summary },
      { ...context, ...(preservedBatchId && !context?.batchId ? { batchId: preservedBatchId } : {}) },
    );
    return cloneHistoryEntry(base);
  }

  getResumable(rawId: string): SubagentRunHistoryEntry | undefined {
    const key = normalizeRunIdKey(rawId);
    if (!key) return undefined;
    this.pruneExpired();
    const rec = this.resumableEntries.get(key);
    return rec ? cloneHistoryEntry(rec.entry) : undefined;
  }

  wasExpired(rawId: string): boolean {
    const key = normalizeRunIdKey(rawId);
    if (!key) return false;
    this.pruneExpired();
    return this.expiredIds.has(key);
  }

  get(rawId: string): SubagentRunHistoryEntry | undefined {
    const key = normalizeRunIdKey(rawId);
    if (!key) return undefined;
    this.pruneExpired();
    const resumable = this.resumableEntries.get(key);
    if (resumable) return cloneHistoryEntry(resumable.entry);
    const recent = this.recentEntries.find((e) => e.id.toLowerCase() === key);
    return recent ? cloneHistoryEntry({ ...recent, messages: [] }) : undefined;
  }

  list(): SubagentRunHistoryEntry[] {
    this.pruneExpired();
    return [...this.recentEntries].reverse().map((ui) => {
      const resumable = this.resumableEntries.get(ui.id.toLowerCase());
      return resumable ? cloneHistoryEntry(resumable.entry) : cloneHistoryEntry({ ...ui, messages: [] });
    });
  }

  listResumable(): SubagentRunHistoryEntry[] {
    this.pruneExpired();
    return [...this.resumableEntries.values()].reverse().map((rec) => cloneHistoryEntry(rec.entry));
  }

  clear(): void {
    this.recentEntries.length = 0;
    this.resumableEntries.clear();
    this.expiredIds.clear();
  }
}
