import { sanitizeAskUserText } from "../ask-user/schema.js";
import { type RewindDiffStats, isValidGitHash } from "./rewind-snapshot-store.js";

export const REWIND_CHECKPOINT_ENTRY_TYPE = "tea-rewind-checkpoint";
export const REWIND_UNDO_ENTRY_TYPE = "tea-rewind-undo";

export interface RewindCheckpointRecord {
  readonly userEntryId: string;
  readonly treeHash: string;
  readonly headCommit: string | null;
  readonly repoRoot: string;
  readonly capturedAt: number;
}

export interface RewindUndoRecord {
  readonly treeHash: string;
  readonly headCommit: string | null;
  readonly repoRoot: string;
  readonly capturedAt: number;
}

export interface RewindCandidate {
  readonly kind: "turn" | "undo";
  readonly id: string;
  readonly userEntryId?: string;
  readonly turnNumber?: number;
  readonly displayPrompt: string;
  readonly timestamp?: number;
  readonly snapshot?: {
    readonly treeHash: string;
    readonly headCommit: string | null;
    readonly repoRoot: string;
  };
  readonly diffStats?: RewindDiffStats;
  readonly headChanged?: boolean;
}

interface SessionEntryLike {
  readonly id?: unknown;
  readonly type?: unknown;
  readonly customType?: unknown;
  readonly timestamp?: unknown;
  readonly data?: unknown;
  readonly message?: {
    readonly role?: unknown;
    readonly content?: unknown;
    readonly timestamp?: unknown;
  };
}

const SKILL_BLOCK_RE = /^<skill name="([^"]+)" location="[^"]+">\n[\s\S]*?\n<\/skill>(?:\n\n([\s\S]+))?$/;

export function extractRawUserContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part): part is { type: string; text?: string } => Boolean(part && typeof part === "object"))
    .map((part) => (part.type === "text" && typeof part.text === "string" ? part.text : ""))
    .join("");
}

export function extractUserPromptDisplayText(content: unknown): string {
  const raw = extractRawUserContentText(content).trim();
  if (!raw) return "(empty prompt)";
  const skillMatch = SKILL_BLOCK_RE.exec(raw);
  if (skillMatch) {
    const skillName = sanitizeAskUserText(skillMatch[1] ?? "");
    const userMsg = sanitizeAskUserText(skillMatch[2] ?? "");
    return userMsg ? `/skill:${skillName} ${userMsg}` : `/skill:${skillName}`;
  }
  return sanitizeAskUserText(raw) || "(empty prompt)";
}

function parseTimestamp(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === "string") {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

function parseCheckpointRecord(data: unknown): RewindCheckpointRecord | null {
  if (!data || typeof data !== "object") return null;
  const rec = data as Record<string, unknown>;
  if (typeof rec.userEntryId !== "string" || !isValidGitHash(rec.treeHash) || typeof rec.repoRoot !== "string") {
    return null;
  }
  const headCommit = isValidGitHash(rec.headCommit) ? rec.headCommit : null;
  const capturedAt = typeof rec.capturedAt === "number" && Number.isFinite(rec.capturedAt) ? rec.capturedAt : 0;
  return { userEntryId: rec.userEntryId, treeHash: rec.treeHash, headCommit, repoRoot: rec.repoRoot, capturedAt };
}

function parseUndoRecord(data: unknown): RewindUndoRecord | null {
  if (!data || typeof data !== "object") return null;
  const rec = data as Record<string, unknown>;
  if (!isValidGitHash(rec.treeHash) || typeof rec.repoRoot !== "string") return null;
  const headCommit = isValidGitHash(rec.headCommit) ? rec.headCommit : null;
  const capturedAt = typeof rec.capturedAt === "number" && Number.isFinite(rec.capturedAt) ? rec.capturedAt : 0;
  return { treeHash: rec.treeHash, headCommit, repoRoot: rec.repoRoot, capturedAt };
}

export function findLatestUserEntryId(branchEntries: ReadonlyArray<unknown>): string | null {
  for (let i = branchEntries.length - 1; i >= 0; i -= 1) {
    const entry = branchEntries[i] as SessionEntryLike | undefined;
    if (entry?.type === "message" && entry.message?.role === "user" && typeof entry.id === "string") {
      return entry.id;
    }
  }
  return null;
}

function indexCustomCheckpointEntries(
  allEntries: ReadonlyArray<unknown>,
  currentRepoRoot: string | null,
): { checkpointsByUserId: Map<string, RewindCheckpointRecord>; latestUndo: RewindUndoRecord | null } {
  const checkpointsByUserId = new Map<string, RewindCheckpointRecord>();
  let latestUndo: RewindUndoRecord | null = null;
  for (const raw of allEntries) {
    const entry = raw as SessionEntryLike | undefined;
    if (entry?.type !== "custom") continue;
    if (entry.customType === REWIND_CHECKPOINT_ENTRY_TYPE) {
      const parsed = parseCheckpointRecord(entry.data);
      if (parsed && (!currentRepoRoot || parsed.repoRoot === currentRepoRoot)) {
        checkpointsByUserId.set(parsed.userEntryId, parsed);
      }
    } else if (entry.customType === REWIND_UNDO_ENTRY_TYPE && currentRepoRoot) {
      const parsed = parseUndoRecord(entry.data);
      if (parsed && parsed.repoRoot === currentRepoRoot) latestUndo = parsed;
    }
  }
  return { checkpointsByUserId, latestUndo };
}

function collectTurnCandidates(
  branchEntries: ReadonlyArray<unknown>,
  checkpointsByUserId: ReadonlyMap<string, RewindCheckpointRecord>,
  currentRepoRoot: string | null,
): RewindCandidate[] {
  const turns: RewindCandidate[] = [];
  let turnNumber = 0;
  for (const raw of branchEntries) {
    const entry = raw as SessionEntryLike | undefined;
    if (entry?.type !== "message" || entry.message?.role !== "user" || typeof entry.id !== "string") continue;
    turnNumber += 1;
    const cp = checkpointsByUserId.get(entry.id);
    const snapshot =
      cp && currentRepoRoot && cp.repoRoot === currentRepoRoot
        ? { treeHash: cp.treeHash, headCommit: cp.headCommit, repoRoot: cp.repoRoot }
        : undefined;
    turns.push({
      kind: "turn",
      id: entry.id,
      userEntryId: entry.id,
      turnNumber,
      displayPrompt: extractUserPromptDisplayText(entry.message.content),
      timestamp: parseTimestamp(entry.message.timestamp) ?? parseTimestamp(entry.timestamp),
      ...(snapshot ? { snapshot } : {}),
    });
  }
  return turns.reverse();
}

export function buildRewindCandidates(params: {
  branchEntries: ReadonlyArray<unknown>;
  allEntries: ReadonlyArray<unknown>;
  currentRepoRoot: string | null;
}): RewindCandidate[] {
  const { checkpointsByUserId, latestUndo } = indexCustomCheckpointEntries(params.allEntries, params.currentRepoRoot);
  const turns = collectTurnCandidates(params.branchEntries, checkpointsByUserId, params.currentRepoRoot);
  if (!latestUndo) return turns;
  return [
    {
      kind: "undo",
      id: `undo:${latestUndo.treeHash}`,
      displayPrompt: "Restore pre-rewind workspace snapshot (undo last rewind)",
      timestamp: latestUndo.capturedAt || undefined,
      snapshot: { treeHash: latestUndo.treeHash, headCommit: latestUndo.headCommit, repoRoot: latestUndo.repoRoot },
    },
    ...turns,
  ];
}
