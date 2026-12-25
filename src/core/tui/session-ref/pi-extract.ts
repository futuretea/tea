import { closeSync, constants as fsConstants, fstatSync, openSync, readSync } from "node:fs";
import {
  type FileEntry,
  type ProjectedSessionEntry,
  type SessionEntry,
  type SessionHeader,
  buildSessionProjection,
  migrateSessionEntries,
  parseSessionEntries,
} from "@earendil-works/pi-coding-agent";
import { truncateHeadTail } from "../../guard/output-truncation.js";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { redactHighConfidenceSecrets } from "../../guard/secret-redact.js";
import type {
  SessionIndexRecord,
  SessionMessageRole,
  SessionMessageView,
  SessionReadTurnsOptions,
  SessionReadTurnsResult,
  SessionSearchHit,
  SessionSearchOptions,
  SessionSearchResult,
  SessionSourceDescriptor,
  SessionTurnSummary,
} from "./types.js";

export const MAX_SESSION_FILE_BYTES = 32 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;

export interface OpenedSessionFile {
  readonly fd: number;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly birthtimeMs: number;
}

export function openSessionFileNoFollow(filePath: string): OpenedSessionFile {
  const noFollow = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  const nonBlock = typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0;
  const fd = openSync(filePath, fsConstants.O_RDONLY | noFollow | nonBlock);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      const err = new Error("Session path is not a regular file.") as NodeJS.ErrnoException;
      err.code = "ENOTREG";
      throw err;
    }
    if (st.size > MAX_SESSION_FILE_BYTES) {
      const err = new Error(`Session file exceeds maximum supported size (${MAX_SESSION_FILE_BYTES} bytes).`) as NodeJS.ErrnoException;
      err.code = "EFBIG";
      throw err;
    }
    return {
      fd,
      sizeBytes: st.size,
      mtimeMs: Math.floor(st.mtimeMs),
      birthtimeMs: Math.floor(st.birthtimeMs || st.mtimeMs),
    };
  } catch (err) {
    closeSync(fd);
    throw err;
  }
}

function readFdBoundedUtf8(fd: number, maxBytes: number): string {
  const buf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  const chunks: Buffer[] = [];
  let total = 0;
  while (true) {
    const bytesRead = readSync(fd, buf, 0, buf.length, total);
    if (bytesRead <= 0) break;
    total += bytesRead;
    if (total > maxBytes) {
      const err = new Error(`Session file exceeds maximum supported size (${maxBytes} bytes).`) as NodeJS.ErrnoException;
      err.code = "EFBIG";
      throw err;
    }
    chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function readBoundedSessionFileUtf8(locator: string): string {
  const opened = openSessionFileNoFollow(locator);
  try {
    return readFdBoundedUtf8(opened.fd, MAX_SESSION_FILE_BYTES);
  } finally {
    closeSync(opened.fd);
  }
}

const MAX_TITLE_CHARS = 100;
const MAX_PREVIEW_CHARS = 180;
const MAX_TURN_TOOLS = 8;
const MAX_TURN_FILES = 8;
const MAX_INDEX_FILES = 24;
const MAX_RECENT_TOPICS = 4;
const MAX_TURNS_IN_INDEX = 400;
const FILE_TOOL_NAMES = new Set(["read", "edit", "write", "ls"]);

interface TurnBucket {
  readonly turnIndex: number;
  readonly entryId: string;
  readonly timestampMs?: number;
  readonly userText: string;
  assistantTexts: string[];
  toolsUsed: string[];
  filesTouched: string[];
  messages: SessionMessageView[];
}

interface BucketBuildState {
  readonly buckets: TurnBucket[];
  readonly captureToolResults: boolean;
  current?: TurnBucket;
  hasCompaction: boolean;
  messageCount: number;
}

export function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function redactAndClipInline(raw: string, maxChars: number): string {
  const redacted = redactHighConfidenceSecrets(raw).text;
  const cleaned = sanitizeTerminalInlineText(redacted).replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function redactText(raw: string): string {
  return redactHighConfidenceSecrets(raw).text;
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const rec = part as { type?: unknown; text?: unknown };
    if (rec.type === "text" && typeof rec.text === "string") parts.push(rec.text);
  }
  return parts.join("\n");
}

function extractFileArgFromToolCall(name: string, args: unknown): string | undefined {
  if (!FILE_TOOL_NAMES.has(name) || !args || typeof args !== "object") return undefined;
  const rec = args as { path?: unknown; file_path?: unknown };
  const raw = typeof rec.file_path === "string" ? rec.file_path : typeof rec.path === "string" ? rec.path : "";
  const cleaned = sanitizeTerminalInlineText(redactText(raw)).trim();
  return cleaned || undefined;
}

function extractAssistantToolMeta(content: unknown): { tools: string[]; files: string[] } {
  const tools: string[] = [];
  const files: string[] = [];
  if (!Array.isArray(content)) return { tools, files };
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const rec = part as { type?: unknown; name?: unknown; arguments?: unknown };
    if (rec.type !== "toolCall" || typeof rec.name !== "string") continue;
    const safeTool = sanitizeTerminalInlineText(rec.name).trim();
    if (safeTool && !tools.includes(safeTool) && tools.length < MAX_TURN_TOOLS) tools.push(safeTool);
    const file = extractFileArgFromToolCall(rec.name, rec.arguments);
    if (file && !files.includes(file) && files.length < MAX_TURN_FILES) files.push(file);
  }
  return { tools, files };
}

function addUniqueCapped(target: string[], values: readonly string[], limit: number): void {
  for (const val of values) {
    if (!val || target.includes(val)) continue;
    if (target.length >= limit) break;
    target.push(val);
  }
}

function ensureImplicitBucket(state: BucketBuildState, entry: SessionEntry): TurnBucket {
  if (state.current) return state.current;
  state.current = {
    turnIndex: 1,
    entryId: entry.id,
    timestampMs: parseTimestampMs(entry.timestamp),
    userText: "",
    assistantTexts: [],
    toolsUsed: [],
    filesTouched: [],
    messages: [],
  };
  state.buckets.push(state.current);
  return state.current;
}

function appendProjectedSummary(
  state: BucketBuildState,
  entry: SessionEntry,
  role: "compaction" | "branchSummary",
  rawSummary: string | undefined,
): void {
  if (role === "compaction") state.hasCompaction = true;
  const bucket = ensureImplicitBucket(state, entry);
  const summary = redactText(rawSummary ?? "").trim();
  if (!summary) return;
  bucket.messages.push({ turnIndex: bucket.turnIndex, role, timestampMs: parseTimestampMs(entry.timestamp), text: summary });
}

function appendProjectedMessage(state: BucketBuildState, entry: SessionEntry, msg: ProjectedSessionEntry["messages"][number]): void {
  const ts = parseTimestampMs((msg as { timestamp?: unknown }).timestamp ?? entry.timestamp);
  if (msg.role === "user") {
    state.messageCount += 1;
    const text = redactText(extractMessageText(msg.content)).trim();
    const turnIndex = state.buckets.length + 1;
    state.current = {
      turnIndex,
      entryId: entry.id,
      timestampMs: ts,
      userText: text,
      assistantTexts: [],
      toolsUsed: [],
      filesTouched: [],
      messages: text ? [{ turnIndex, role: "user", timestampMs: ts, text }] : [],
    };
    state.buckets.push(state.current);
    return;
  }

  if (msg.role === "assistant") {
    state.messageCount += 1;
    const bucket = ensureImplicitBucket(state, entry);
    const text = redactText(extractMessageText(msg.content)).trim();
    const meta = extractAssistantToolMeta(msg.content);
    addUniqueCapped(bucket.toolsUsed, meta.tools, MAX_TURN_TOOLS);
    addUniqueCapped(bucket.filesTouched, meta.files, MAX_TURN_FILES);
    if (text) {
      bucket.assistantTexts.push(text);
      bucket.messages.push({ turnIndex: bucket.turnIndex, role: "assistant", timestampMs: ts, text });
    }
    return;
  }

  if (msg.role === "toolResult" && state.captureToolResults) {
    const bucket = ensureImplicitBucket(state, entry);
    const text = redactText(extractMessageText(msg.content)).trim();
    if (!text) return;
    const rawTool = typeof msg.toolName === "string" ? sanitizeTerminalInlineText(msg.toolName).trim() : "";
    bucket.messages.push({
      turnIndex: bucket.turnIndex,
      role: "toolResult",
      timestampMs: ts,
      text,
      toolName: rawTool || undefined,
      isError: Boolean((msg as { isError?: unknown }).isError),
    });
  }
}

function buildTurnBuckets(projected: readonly ProjectedSessionEntry[], captureToolResults: boolean): BucketBuildState {
  const state: BucketBuildState = { buckets: [], captureToolResults, hasCompaction: false, messageCount: 0 };
  for (const item of projected) {
    if (item.messages.length === 0) continue;
    const entry = item.sourceEntry;
    if (entry.type === "compaction") {
      appendProjectedSummary(state, entry, "compaction", entry.summary);
      continue;
    }
    if (entry.type === "branch_summary") {
      appendProjectedSummary(state, entry, "branchSummary", entry.summary);
      continue;
    }
    for (const msg of item.messages) {
      appendProjectedMessage(state, entry, msg);
    }
  }
  return state;
}

function breakCyclicParentLinks(entries: readonly SessionEntry[]): SessionEntry[] {
  const byId = new Map<string, SessionEntry>();
  for (const entry of entries) byId.set(entry.id, entry);

  const cycleBrokenIds = new Set<string>();
  const safeIds = new Set<string>();
  for (const entry of entries) {
    if (safeIds.has(entry.id) || cycleBrokenIds.has(entry.id)) continue;
    const path = new Set<string>();
    let cur: SessionEntry | undefined = entry;
    while (cur && !safeIds.has(cur.id)) {
      if (path.has(cur.id)) {
        cycleBrokenIds.add(cur.id);
        break;
      }
      path.add(cur.id);
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
    for (const visitedId of path) safeIds.add(visitedId);
  }

  if (cycleBrokenIds.size === 0) return entries as SessionEntry[];
  return entries.map((e) => (cycleBrokenIds.has(e.id) ? ({ ...e, parentId: null } as SessionEntry) : e));
}

function loadProjectedSession(locator: string): {
  allEntries: SessionEntry[];
  projectedEntries: ProjectedSessionEntry[];
} {
  const raw = readBoundedSessionFileUtf8(locator);
  const parsed: FileEntry[] = parseSessionEntries(raw);
  const header = parsed.find((e): e is SessionHeader => e.type === "session");
  if (!header || typeof header.id !== "string" || !header.id.trim()) {
    throw new Error(`Invalid Pi session file (missing session header): ${locator}`);
  }
  migrateSessionEntries(parsed);
  const rawEntries = parsed.filter((e): e is SessionEntry => e.type !== "session");
  const acyclic = breakCyclicParentLinks(rawEntries);
  const projection = buildSessionProjection(acyclic);
  return { allEntries: acyclic, projectedEntries: projection.entries };
}

function extractSessionDisplayTitle(
  allEntries: readonly SessionEntry[],
  buckets: readonly TurnBucket[],
  fallbackId: string,
): string {
  for (let i = allEntries.length - 1; i >= 0; i -= 1) {
    const entry = allEntries[i];
    if (entry?.type === "session_info" && typeof entry.name === "string" && entry.name.trim()) {
      return redactAndClipInline(entry.name, MAX_TITLE_CHARS);
    }
  }
  for (const bucket of buckets) {
    if (bucket.userText) return redactAndClipInline(bucket.userText, MAX_TITLE_CHARS);
  }
  return redactAndClipInline(fallbackId, 12) || "session";
}

function buildSnippetAround(text: string, hitIndex: number, queryLen: number, contextChars: number): string {
  const half = Math.max(24, Math.floor(contextChars / 2));
  const start = Math.max(0, hitIndex - half);
  const end = Math.min(text.length, hitIndex + queryLen + half);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < text.length ? "…" : "";
  const raw = text.slice(start, end).replace(/\s+/g, " ").trim();
  return `${prefix}${sanitizeTerminalInlineText(raw)}${suffix}`;
}

export function extractPiSessionIndexRecord(descriptor: SessionSourceDescriptor): SessionIndexRecord {
  const { allEntries, projectedEntries } = loadProjectedSession(descriptor.locator);
  const { buckets, hasCompaction, messageCount } = buildTurnBuckets(projectedEntries, false);
  const title = extractSessionDisplayTitle(allEntries, buckets, descriptor.id);

  const allFiles: string[] = [];
  const turns: SessionTurnSummary[] = [];
  const boundedBuckets = buckets.length > MAX_TURNS_IN_INDEX ? buckets.slice(-MAX_TURNS_IN_INDEX) : buckets;

  for (const bucket of boundedBuckets) {
    addUniqueCapped(allFiles, bucket.filesTouched, MAX_INDEX_FILES);
    const lastAssistant = bucket.assistantTexts[bucket.assistantTexts.length - 1] ?? "";
    turns.push({
      turnIndex: bucket.turnIndex,
      entryId: bucket.entryId,
      ...(bucket.timestampMs !== undefined ? { timestampMs: bucket.timestampMs } : {}),
      userPreview: redactAndClipInline(bucket.userText, MAX_PREVIEW_CHARS),
      assistantPreview: redactAndClipInline(lastAssistant, MAX_PREVIEW_CHARS),
      toolsUsed: bucket.toolsUsed,
      filesTouched: bucket.filesTouched,
    });
  }

  const recentTopics: string[] = [];
  for (let i = buckets.length - 1; i >= 0 && recentTopics.length < MAX_RECENT_TOPICS; i -= 1) {
    const preview = redactAndClipInline(buckets[i]!.userText, 96);
    if (preview && !recentTopics.includes(preview)) recentTopics.push(preview);
  }
  recentTopics.reverse();

  return {
    schemaVersion: 1,
    refKey: descriptor.refKey,
    source: descriptor.source,
    id: descriptor.id,
    locator: descriptor.locator,
    cwd: descriptor.cwd,
    title,
    createdAtMs: descriptor.createdAtMs,
    updatedAtMs: descriptor.updatedAtMs,
    sourceMtimeMs: descriptor.mtimeMs,
    sourceSizeBytes: descriptor.sizeBytes,
    turnCount: buckets.length,
    messageCount,
    hasCompaction,
    filesTouched: allFiles,
    recentTopics,
    turns,
  };
}

export function readPiSessionTurns(locator: string, options: SessionReadTurnsOptions): SessionReadTurnsResult {
  const { projectedEntries } = loadProjectedSession(locator);
  const { buckets } = buildTurnBuckets(projectedEntries, options.includeToolResults);
  const totalTurns = buckets.length;
  if (totalTurns === 0) return { totalTurns: 0, startTurn: 1, endTurn: 0, messages: [], truncated: false };

  const startTurn = Math.max(1, Math.min(totalTurns, Math.floor(options.startTurn)));
  const endTurn = Math.max(startTurn, Math.min(totalTurns, Math.floor(options.endTurn)));
  const maxChars = Math.max(200, Math.floor(options.maxChars));
  const messages: SessionMessageView[] = [];
  let usedChars = 0;
  let truncated = false;

  for (const bucket of buckets) {
    if (bucket.turnIndex < startTurn || bucket.turnIndex > endTurn) continue;
    for (const msg of bucket.messages) {
      const remaining = maxChars - usedChars;
      if (remaining <= 80) {
        truncated = true;
        break;
      }
      const clipped = truncateHeadTail(msg.text, { maxChars: remaining });
      if (clipped.truncated) truncated = true;
      messages.push({ ...msg, text: clipped.text });
      usedChars += clipped.text.length;
    }
    if (truncated) break;
  }

  return { totalTurns, startTurn, endTurn, messages, truncated };
}

export function searchPiSessionText(locator: string, options: SessionSearchOptions): SessionSearchResult {
  const needle = options.query.trim().toLowerCase();
  if (!needle) return { totalHits: 0, hits: [] };

  const { projectedEntries } = loadProjectedSession(locator);
  const { buckets } = buildTurnBuckets(projectedEntries, options.includeToolResults);
  const maxHits = Math.max(1, Math.min(50, Math.floor(options.maxHits)));
  const contextChars = Math.max(60, Math.min(400, Math.floor(options.contextChars)));
  const hits: SessionSearchHit[] = [];
  let totalHits = 0;

  for (const bucket of buckets) {
    for (const msg of bucket.messages) {
      const idx = msg.text.toLowerCase().indexOf(needle);
      if (idx === -1) continue;
      totalHits += 1;
      if (hits.length < maxHits) {
        hits.push({
          turnIndex: bucket.turnIndex,
          role: msg.role as SessionMessageRole,
          snippet: buildSnippetAround(msg.text, idx, needle.length, contextChars),
          ...(msg.toolName ? { toolName: msg.toolName } : {}),
        });
      }
    }
  }

  return { totalHits, hits };
}
