import { randomBytes } from "node:crypto";
import type { SubagentCapability } from "../config-schema.js";
import type { SubagentGlobalRule } from "./subagent-context.js";
import {
  MAX_SUBAGENT_STORED_STEPS,
  type SubagentStepRecord,
  type SubagentUsageTotals,
  mergeSubagentUsages,
} from "./activity-log.js";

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
  messages: unknown[];
}

export interface SubagentRunHistoryStoreOptions {
  readonly maxRecentEntries?: number;
  readonly maxResumableEntries?: number;
  readonly resumableTtlMs?: number;
  readonly now?: () => number;
}

export interface RecordSubagentRunOptions {
  readonly batchId?: string;
}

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
    messages: [...entry.messages],
  };
}

function toUiHistoryRecord(entry: SubagentRunHistoryEntry): SubagentUiHistoryRecord {
  const { sessionId: _s, globalRules: _g, disclosedContextPaths: _d, messages: _m, ...ui } = entry;
  return { ...ui, usage: { ...ui.usage }, steps: ui.steps.map((s) => ({ ...s })) };
}

function applyResumedPatch(
  base: SubagentRunHistoryEntry,
  patch: Omit<SubagentRunHistoryEntry, "id" | "role" | "agent" | "cwd" | "resumedCount">,
): void {
  base.capability = patch.capability;
  base.model = patch.model ?? base.model;
  base.effort = patch.effort ?? base.effort;
  base.prompt = patch.prompt;
  base.status = patch.status;
  base.summary = patch.summary;
  base.turnsUsed += patch.turnsUsed;
  base.durationMs += patch.durationMs;
  base.toolCalls += patch.toolCalls;
  base.usage = mergeSubagentUsages([base.usage, patch.usage]);
  base.steps = [...base.steps, ...patch.steps].slice(-MAX_SUBAGENT_STORED_STEPS);
  base.mutated = base.mutated || patch.mutated;
  base.resumedCount += 1;
  base.completedAt = patch.completedAt;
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
  }

  get resumableCount(): number {
    this.pruneExpired();
    return this.resumableEntries.size;
  }

  beginBatch(): string {
    this.batchSequence += 1;
    return `batch-${this.batchSequence}`;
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
    const id = this.nextUniqueRunId(input.role);
    const entry = cloneHistoryEntry({ ...input, id, resumedCount: 0 });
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
    return cloneHistoryEntry(entry);
  }

  updateResumed(
    id: string,
    patch: Omit<SubagentRunHistoryEntry, "id" | "role" | "agent" | "cwd" | "resumedCount">,
  ): SubagentRunHistoryEntry | undefined {
    const key = normalizeRunIdKey(id);
    if (!key) return undefined;
    const nowMs = this.now();
    this.pruneExpired(nowMs);
    const resumableRec = this.resumableEntries.get(key);
    const recentRec = this.recentEntries.find((e) => e.id.toLowerCase() === key);
    const base: SubagentRunHistoryEntry | undefined = resumableRec
      ? resumableRec.entry
      : recentRec
        ? { ...recentRec, usage: { ...recentRec.usage }, steps: recentRec.steps.map((s) => ({ ...s })), messages: [] }
        : undefined;
    if (!base) return undefined;

    applyResumedPatch(base, patch);
    if (base.messages.length > 0) {
      const preservedBatchId = resumableRec?.batchId;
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
