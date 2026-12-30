import type { TranslateStyle } from "../../config-schema.js";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { extractAssistantMessageText, hasAssistantToolCalls } from "../code-copy/extract.js";
import type { TranslateInputKind } from "./prompt.js";

export const MAX_TRANSLATE_HISTORY_ENTRIES = 20;
const PREVIEW_MAX_CHARS = 72;

export interface TranslateHistoryEntry {
  readonly id: number;
  readonly sourceText: string;
  readonly translatedText: string;
  readonly sourceLang: string;
  readonly targetLang: string;
  readonly style: TranslateStyle;
  readonly modelRef: string;
  readonly origin: TranslateInputKind;
  readonly timestamp: number;
}

export interface SessionAssistantReplyItem {
  readonly index: number;
  readonly messageId?: string;
  readonly text: string;
  readonly preview: string;
  readonly timestamp?: number;
}

function buildInlinePreview(text: string): string {
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    const clean = sanitizeTerminalInlineText(line);
    if (!clean) continue;
    return clean.length > PREVIEW_MAX_CHARS ? `${clean.slice(0, PREVIEW_MAX_CHARS - 1)}…` : clean;
  }
  return "";
}

/**
 * In-memory-only ring store for recent translations. Never writes to disk so
 * pasted logs, snippets, or sensitive text cannot leak into `<TEA_HOME>/*.json`.
 */
export class TranslateHistoryStore {
  private readonly maxEntries: number;
  private entries: TranslateHistoryEntry[] = [];
  private nextId = 1;

  constructor(maxEntries = MAX_TRANSLATE_HISTORY_ENTRIES) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
  }

  list(): readonly TranslateHistoryEntry[] {
    return this.entries;
  }

  get(index: number): TranslateHistoryEntry | undefined {
    return this.entries[index];
  }

  get size(): number {
    return this.entries.length;
  }

  push(item: Omit<TranslateHistoryEntry, "id">): TranslateHistoryEntry {
    const latest = this.entries[0];
    if (
      latest &&
      latest.sourceText === item.sourceText &&
      latest.targetLang.toLowerCase() === item.targetLang.toLowerCase()
    ) {
      const updated: TranslateHistoryEntry = { ...item, id: latest.id };
      this.entries[0] = updated;
      return updated;
    }
    const created: TranslateHistoryEntry = { ...item, id: this.nextId++ };
    this.entries.unshift(created);
    if (this.entries.length > this.maxEntries) {
      this.entries.length = this.maxEntries;
    }
    return created;
  }

  clear(): void {
    this.entries = [];
  }
}

interface BranchEntryLike {
  readonly id?: unknown;
  readonly type?: unknown;
  readonly timestamp?: unknown;
  readonly message?: { readonly role?: unknown; readonly content?: unknown };
}

function parseTimestamp(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string") {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return undefined;
}

/**
 * Collects recent visible assistant replies (newest first, excluding thinking blocks
 * and empty tool-call-only turns) on the active session branch.
 */
export function collectSessionAssistantReplies(
  branchEntries: ReadonlyArray<unknown>,
  maxReplies = 20,
): SessionAssistantReplyItem[] {
  const out: SessionAssistantReplyItem[] = [];
  const limit = Math.max(1, Math.floor(maxReplies));
  for (let i = branchEntries.length - 1; i >= 0 && out.length < limit; i -= 1) {
    const item = branchEntries[i] as BranchEntryLike | undefined;
    if (item?.type !== "message" || item.message?.role !== "assistant") continue;
    if (hasAssistantToolCalls(item.message.content)) continue;
    const text = extractAssistantMessageText(item.message.content).trim();
    if (!text) continue;
    const messageId = typeof item.id === "string" && item.id.trim() ? item.id.trim() : undefined;
    const timestamp = parseTimestamp(item.timestamp);
    out.push({
      index: out.length,
      ...(messageId ? { messageId } : {}),
      text,
      preview: buildInlinePreview(text),
      ...(timestamp !== undefined ? { timestamp } : {}),
    });
  }
  return out;
}
