import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { redactHighConfidenceSecrets } from "../../guardrails.js";
import { SessionRefIndexStore, toCatalogEntry } from "./index-store.js";
import { PI_SESSION_SOURCE_KIND, createPiSessionSourceAdapter } from "./pi-adapter.js";
import type {
  AttachedSessionRef,
  SessionCatalogEntry,
  SessionDiscoverScope,
  SessionIndexRecord,
  SessionReadTurnsResult,
  SessionSearchResult,
  SessionSourceAdapter,
  SessionSourceDescriptor,
  SessionSourceKind,
  SourceFailureCode,
} from "./types.js";

const MAX_NOTICE_PER_REF_CHARS = 420;
const MAX_NOTICE_TOTAL_CHARS = 2200;
const DEFAULT_READ_TURNS_WINDOW = 5;
const DEFAULT_READ_MAX_CHARS = 12_000;
const MAX_READ_MAX_CHARS = 24_000;
const DEFAULT_SEARCH_MAX_HITS = 20;
const DEFAULT_SEARCH_CONTEXT_CHARS = 180;

export interface SessionListItem extends SessionCatalogEntry {
  readonly isCurrentProject: boolean;
}

export interface VerifyAttachedFailure {
  readonly ref: AttachedSessionRef;
  readonly code: Exclude<SourceFailureCode, "ambiguous" | "self_reference">;
  readonly error: string;
}

export type VerifyAttachedResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly failures: readonly VerifyAttachedFailure[] };

export type AttachResolveResult =
  | { readonly ok: true; readonly ref: AttachedSessionRef; readonly index: SessionIndexRecord }
  | {
      readonly ok: false;
      readonly code: SourceFailureCode;
      readonly error: string;
      readonly candidates?: readonly SessionSourceDescriptor[];
    };

export interface InspectRefRequest {
  readonly ref: string;
  readonly action: "outline" | "read_turns" | "search";
  readonly startTurn?: number;
  readonly endTurn?: number;
  readonly query?: string;
  readonly includeToolResults?: boolean;
  readonly maxChars?: number;
}

export type InspectRefResult =
  | { readonly ok: true; readonly ref: AttachedSessionRef; readonly text: string; readonly summary: string }
  | { readonly ok: false; readonly error: string };

function normalizePathSafe(p: string): string {
  if (!p) return "";
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function sameProjectDir(a: string, b: string): boolean {
  if (!a || !b) return false;
  return normalizePathSafe(a) === normalizePathSafe(b);
}

function formatIsoDateShort(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "unknown";
  return new Date(ms).toISOString().replace("T", " ").slice(0, 16);
}

function clipPlain(text: string, maxChars: number): string {
  const safe = sanitizeTerminalInlineText(redactHighConfidenceSecrets(text).text).trim();
  if (safe.length <= maxChars) return safe;
  return `${safe.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function findAuthorizedRef(
  refs: readonly AttachedSessionRef[],
  rawQuery: string,
): { ref?: AttachedSessionRef; ambiguous?: boolean } {
  const needle = rawQuery.trim();
  if (!needle) return {};
  const exact = refs.find((r) => r.id === needle || r.refKey === needle);
  if (exact) return { ref: exact };
  const lower = needle.toLowerCase();
  const prefixMatches = refs.filter((r) => r.id.toLowerCase().startsWith(lower));
  if (prefixMatches.length === 1) return { ref: prefixMatches[0] };
  if (prefixMatches.length > 1) return { ambiguous: true };
  return {};
}

function isFreshCatalogHit(cached: SessionCatalogEntry | undefined, desc: SessionSourceDescriptor): cached is SessionCatalogEntry {
  return Boolean(
    cached &&
      cached.locator === desc.locator &&
      cached.sourceMtimeMs === desc.mtimeMs &&
      cached.sourceSizeBytes === desc.sizeBytes,
  );
}

function buildDescriptorFromRef(ref: AttachedSessionRef, mtimeMs: number, sizeBytes: number): SessionSourceDescriptor {
  return {
    refKey: ref.refKey,
    source: ref.source,
    id: ref.id,
    locator: ref.locator,
    cwd: ref.cwd,
    title: ref.title,
    createdAtMs: ref.attachedAtMs,
    updatedAtMs: mtimeMs,
    sizeBytes,
    mtimeMs,
  };
}

function formatOutlineOutput(ref: AttachedSessionRef, index: SessionIndexRecord): string {
  const lines: string[] = [
    `Session ${ref.id} · ${clipPlain(index.title, 100)}`,
    `Project: ${sanitizeTerminalInlineText(index.cwd || "(unknown)")}`,
    `Updated: ${formatIsoDateShort(index.updatedAtMs)} · Turns: ${index.turnCount} · Messages: ${index.messageCount}${index.hasCompaction ? " · Compacted" : ""}`,
  ];
  if (index.filesTouched.length > 0) {
    lines.push(`Files touched: ${index.filesTouched.slice(0, 15).join(", ")}`);
  }
  lines.push("", "Turn outline:");
  if (index.turns.length === 0) {
    lines.push("  (no conversation turns recorded)");
  } else {
    if (index.turnCount > index.turns.length) {
      const omitted = index.turnCount - index.turns.length;
      lines.push(`  (earlier turns 1-${omitted} omitted from outline; use search or read_turns to inspect them)`);
    }
    for (const turn of index.turns) {
      const tools = turn.toolsUsed.length > 0 ? ` [tools: ${turn.toolsUsed.join(", ")}]` : "";
      lines.push(`- Turn ${turn.turnIndex}: User: ${turn.userPreview || "(empty)"}${tools}`);
      if (turn.assistantPreview) lines.push(`  Assistant: ${turn.assistantPreview}`);
    }
  }
  return lines.join("\n");
}

function formatReadTurnsOutput(ref: AttachedSessionRef, result: SessionReadTurnsResult): string {
  const lines: string[] = [
    `Session ${ref.id} · Turns ${result.startTurn}-${result.endTurn} of ${result.totalTurns}${result.truncated ? " (truncated)" : ""}`,
  ];
  if (result.messages.length === 0) {
    lines.push("(no messages in requested turn range)");
    return lines.join("\n");
  }
  for (const msg of result.messages) {
    const label =
      msg.role === "toolResult" && msg.toolName
        ? `Turn ${msg.turnIndex} · toolResult (${msg.toolName}${msg.isError ? ", error" : ""})`
        : `Turn ${msg.turnIndex} · ${msg.role}`;
    lines.push("", `### ${label}`, msg.text);
  }
  return lines.join("\n");
}

function formatSearchOutput(ref: AttachedSessionRef, query: string, result: SessionSearchResult): string {
  const lines: string[] = [
    `Session ${ref.id} · Search "${sanitizeTerminalInlineText(query)}" · ${result.totalHits} match${result.totalHits === 1 ? "" : "es"}`,
  ];
  if (result.hits.length === 0) {
    lines.push("(no matches found)");
    return lines.join("\n");
  }
  for (const hit of result.hits) {
    const roleLabel = hit.toolName ? `${hit.role}:${hit.toolName}` : hit.role;
    lines.push(`- Turn ${hit.turnIndex} (${roleLabel}): ${hit.snippet}`);
  }
  if (result.totalHits > result.hits.length) {
    lines.push(`… showing first ${result.hits.length} of ${result.totalHits} matches. Narrow query or use read_turns.`);
  }
  return lines.join("\n");
}

function formatRefOverviewBlock(ref: AttachedSessionRef, index: SessionIndexRecord | undefined): string {
  const lines = [
    `- ref: ${ref.id} | title: ${clipPlain(index?.title ?? ref.title, 80)} | cwd: ${sanitizeTerminalInlineText(ref.cwd || "(unknown)")}`,
  ];
  if (index) {
    lines.push(`  updated: ${formatIsoDateShort(index.updatedAtMs)} | turns: ${index.turnCount}`);
    if (index.filesTouched.length > 0) lines.push(`  files: ${index.filesTouched.slice(0, 6).join(", ")}`);
    if (index.recentTopics.length > 0) {
      lines.push(`  topics: ${index.recentTopics.slice(0, 3).map((t) => clipPlain(t, 64)).join(" ; ")}`);
    }
  }
  const joined = lines.join("\n");
  return joined.length <= MAX_NOTICE_PER_REF_CHARS ? joined : `${joined.slice(0, MAX_NOTICE_PER_REF_CHARS - 1).trimEnd()}…`;
}

export class SessionRefService {
  private readonly adapters = new Map<SessionSourceKind, SessionSourceAdapter>();
  readonly indexStore: SessionRefIndexStore;

  constructor(teaHome: string, adapters?: readonly SessionSourceAdapter[]) {
    this.indexStore = new SessionRefIndexStore(teaHome);
    for (const adapter of adapters ?? [createPiSessionSourceAdapter(teaHome)]) {
      this.adapters.set(adapter.kind, adapter);
    }
  }

  getAdapter(kind: SessionSourceKind): SessionSourceAdapter | undefined {
    return this.adapters.get(kind);
  }

  private resolveCatalogEntry(
    adapter: SessionSourceAdapter,
    desc: SessionSourceDescriptor,
    catalog: Map<string, SessionCatalogEntry>,
  ): { entry?: SessionCatalogEntry; dirty: boolean } {
    const cached = catalog.get(desc.refKey);
    if (isFreshCatalogHit(cached, desc)) return { entry: cached, dirty: false };
    try {
      const entry = toCatalogEntry(adapter.extractIndexRecord(desc));
      catalog.set(desc.refKey, entry);
      return { entry, dirty: true };
    } catch {
      return { dirty: false };
    }
  }

  async listSessions(options: {
    cwd: string;
    scope: SessionDiscoverScope;
    currentSessionId?: string;
    sessionDir?: string;
    signal?: AbortSignal;
  }): Promise<readonly SessionListItem[]> {
    const catalog = this.indexStore.loadCatalog();
    let catalogDirty = false;
    let completed = false;
    const items: SessionListItem[] = [];
    const seenKeys = new Set<string>();

    try {
      for (const adapter of this.adapters.values()) {
        const descriptors = await adapter.discover(options);
        for (const desc of descriptors) {
          options.signal?.throwIfAborted();
          seenKeys.add(desc.refKey);
          if (options.currentSessionId && desc.id === options.currentSessionId) continue;
          const resolved = this.resolveCatalogEntry(adapter, desc, catalog);
          if (resolved.dirty) {
            catalogDirty = true;
            await new Promise<void>((r) => setImmediate(r));
          }
          if (resolved.entry) {
            items.push({ ...resolved.entry, isCurrentProject: sameProjectDir(resolved.entry.cwd, options.cwd) });
          }
        }
      }
      completed = true;
    } finally {
      if (completed && options.scope === "all") {
        for (const key of Array.from(catalog.keys())) {
          if (seenKeys.has(key)) continue;
          catalog.delete(key);
          catalogDirty = true;
        }
      }
      if (catalogDirty) this.indexStore.saveCatalog(catalog);
    }

    items.sort((a, b) =>
      a.isCurrentProject !== b.isCurrentProject ? (a.isCurrentProject ? -1 : 1) : b.updatedAtMs - a.updatedAtMs,
    );
    return items;
  }

  private buildAttachedFromDescriptor(
    adapter: SessionSourceAdapter,
    descriptor: SessionSourceDescriptor,
    updateCatalog: boolean,
  ): AttachResolveResult {
    try {
      const index = this.indexStore.getOrBuildSessionIndex(adapter, descriptor);
      if (updateCatalog) {
        const catalog = this.indexStore.loadCatalog();
        catalog.set(index.refKey, toCatalogEntry(index));
        this.indexStore.saveCatalog(catalog);
      }
      return {
        ok: true,
        ref: {
          refKey: index.refKey,
          source: index.source,
          id: index.id,
          locator: index.locator,
          cwd: index.cwd,
          title: index.title,
          attachedAtMs: Date.now(),
        },
        index,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, code: "corrupt", error: `Failed to parse referenced session "${descriptor.id}": ${msg}` };
    }
  }

  async resolveAndPrepareRef(options: {
    queryId: string;
    cwd: string;
    currentSessionId?: string;
    sessionDir?: string;
    signal?: AbortSignal;
  }): Promise<AttachResolveResult> {
    const raw = options.queryId.trim();
    if (!raw) return { ok: false, code: "not_found", error: "Session ID cannot be empty." };
    if (options.currentSessionId && raw === options.currentSessionId) {
      return { ok: false, code: "self_reference", error: "Cannot reference the currently active session." };
    }

    const candidates: SessionSourceDescriptor[] = [];
    for (const adapter of this.adapters.values()) {
      const resolved = await adapter.resolveById({
        id: raw,
        cwd: options.cwd,
        sessionDir: options.sessionDir,
        excludeId: options.currentSessionId,
        signal: options.signal,
      });
      if (resolved.ok) {
        return this.buildAttachedFromDescriptor(adapter, resolved.descriptor, true);
      }
      if (resolved.code === "self_reference") return resolved;
      if (resolved.code === "ambiguous" && resolved.candidates) candidates.push(...resolved.candidates);
      else if (resolved.code === "corrupt" || resolved.code === "unreadable") return resolved;
    }

    if (candidates.length > 0) {
      return {
        ok: false,
        code: "ambiguous",
        error: `Session ID prefix "${raw}" is ambiguous (${candidates.length} matches). Provide a longer prefix.`,
        candidates,
      };
    }
    return { ok: false, code: "not_found", error: `Session "${raw}" was not found.` };
  }

  prepareAttachedFromCatalogItem(item: SessionCatalogEntry, sessionDir?: string): AttachResolveResult {
    const adapter = this.adapters.get(item.source);
    if (!adapter) return { ok: false, code: "unreadable", error: `Unsupported session source "${item.source}".` };
    const verified = adapter.verifyLocator(item.locator, item.id, sessionDir);
    if (!verified.ok) return verified;

    return this.buildAttachedFromDescriptor(
      adapter,
      {
        refKey: item.refKey,
        source: item.source,
        id: item.id,
        locator: item.locator,
        cwd: item.cwd,
        title: item.title,
        createdAtMs: item.createdAtMs,
        updatedAtMs: verified.mtimeMs,
        sizeBytes: verified.sizeBytes,
        mtimeMs: verified.mtimeMs,
      },
      false,
    );
  }

  verifyAttachedRefs(refs: readonly AttachedSessionRef[], sessionDir?: string): VerifyAttachedResult {
    const failures: VerifyAttachedFailure[] = [];
    for (const ref of refs) {
      const adapter = this.adapters.get(ref.source);
      if (!adapter) {
        failures.push({ ref, code: "unreadable", error: `Unsupported session source "${ref.source}".` });
        continue;
      }
      const verified = adapter.verifyLocator(ref.locator, ref.id, sessionDir);
      if (!verified.ok) failures.push({ ref, code: verified.code, error: verified.error });
    }
    return failures.length === 0 ? { ok: true } : { ok: false, failures };
  }

  private runOutlineInspect(
    adapter: SessionSourceAdapter,
    ref: AttachedSessionRef,
    mtimeMs: number,
    sizeBytes: number,
  ): InspectRefResult {
    const index = this.indexStore.getOrBuildSessionIndex(adapter, buildDescriptorFromRef(ref, mtimeMs, sizeBytes));
    return {
      ok: true,
      ref,
      text: formatOutlineOutput(ref, index),
      summary: `${ref.id.slice(0, 8)} · outline (${index.turnCount} turns)`,
    };
  }

  private runSearchInspect(adapter: SessionSourceAdapter, ref: AttachedSessionRef, request: InspectRefRequest): InspectRefResult {
    const query = (request.query ?? "").trim();
    if (!query) return { ok: false, error: `Action "search" requires a non-empty "query" parameter.` };
    const result = adapter.searchText(ref.locator, {
      query,
      includeToolResults: Boolean(request.includeToolResults),
      maxHits: DEFAULT_SEARCH_MAX_HITS,
      contextChars: DEFAULT_SEARCH_CONTEXT_CHARS,
    });
    return {
      ok: true,
      ref,
      text: formatSearchOutput(ref, query, result),
      summary: `${ref.id.slice(0, 8)} · search "${clipPlain(query, 24)}" (${result.totalHits})`,
    };
  }

  private runReadTurnsInspect(adapter: SessionSourceAdapter, ref: AttachedSessionRef, request: InspectRefRequest): InspectRefResult {
    const startTurn =
      request.startTurn !== undefined && Number.isFinite(request.startTurn) ? Math.max(1, Math.floor(request.startTurn)) : 1;
    const endTurn =
      request.endTurn !== undefined && Number.isFinite(request.endTurn)
        ? Math.max(startTurn, Math.floor(request.endTurn))
        : startTurn + DEFAULT_READ_TURNS_WINDOW - 1;
    const maxChars =
      request.maxChars !== undefined && Number.isFinite(request.maxChars)
        ? Math.max(400, Math.min(MAX_READ_MAX_CHARS, Math.floor(request.maxChars)))
        : DEFAULT_READ_MAX_CHARS;

    const result = adapter.readTurns(ref.locator, {
      startTurn,
      endTurn,
      includeToolResults: Boolean(request.includeToolResults),
      maxChars,
    });
    return {
      ok: true,
      ref,
      text: formatReadTurnsOutput(ref, result),
      summary: `${ref.id.slice(0, 8)} · turns ${result.startTurn}-${result.endTurn}/${result.totalTurns}`,
    };
  }

  inspectAuthorizedRef(refs: readonly AttachedSessionRef[], request: InspectRefRequest, sessionDir?: string): InspectRefResult {
    const lookup = findAuthorizedRef(refs, request.ref);
    if (!lookup.ref) {
      const safeRef = sanitizeTerminalInlineText(request.ref);
      const error = lookup.ambiguous
        ? `Ambiguous attached session prefix "${safeRef}". Specify the full session ID.`
        : `Access denied: session "${safeRef}" is not explicitly referenced in this session. Ask the user to attach it via /ref.`;
      return { ok: false, error };
    }
    const authorized = lookup.ref;
    const adapter = this.adapters.get(authorized.source);
    if (!adapter) return { ok: false, error: `Unsupported session source "${authorized.source}".` };
    const verified = adapter.verifyLocator(authorized.locator, authorized.id, sessionDir);
    if (!verified.ok) return { ok: false, error: verified.error };

    try {
      if (request.action === "outline") return this.runOutlineInspect(adapter, authorized, verified.mtimeMs, verified.sizeBytes);
      if (request.action === "search") return this.runSearchInspect(adapter, authorized, request);
      return this.runReadTurnsInspect(adapter, authorized, request);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: `Failed to inspect referenced session "${authorized.id}": ${msg}` };
    }
  }

  private tryLoadIndexForNotice(ref: AttachedSessionRef, sessionDir?: string): SessionIndexRecord | undefined {
    const adapter = this.adapters.get(ref.source);
    if (!adapter) return undefined;
    const verified = adapter.verifyLocator(ref.locator, ref.id, sessionDir);
    if (!verified.ok) return undefined;
    try {
      return this.indexStore.getOrBuildSessionIndex(adapter, buildDescriptorFromRef(ref, verified.mtimeMs, verified.sizeBytes));
    } catch {
      return undefined;
    }
  }

  buildCatalogNoticeContent(refs: readonly AttachedSessionRef[], sessionDir?: string): string {
    if (refs.length === 0) {
      return `<tea-session-refs status="cleared">All previously referenced sessions have been detached.</tea-session-refs>`;
    }
    const blocks: string[] = [
      "<tea-session-refs>",
      "The user explicitly referenced the following read-only historical session(s). Only lightweight overviews are included below; call `read_referenced_session` (`outline`, `search`, or `read_turns`) on demand when you need details. Do not assume unverified content.",
    ];
    let budget = MAX_NOTICE_TOTAL_CHARS;
    for (const ref of refs) {
      const block = formatRefOverviewBlock(ref, this.tryLoadIndexForNotice(ref, sessionDir));
      if (block.length > budget && blocks.length > 2) break;
      blocks.push(block);
      budget -= block.length;
    }
    blocks.push("</tea-session-refs>");
    return blocks.join("\n");
  }
}

export function createDefaultSessionRefService(teaHome: string): SessionRefService {
  return new SessionRefService(teaHome, [createPiSessionSourceAdapter(teaHome)]);
}

export { PI_SESSION_SOURCE_KIND };
