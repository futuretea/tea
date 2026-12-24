export type SessionSourceKind = string;

export type SessionDiscoverScope = "current" | "all";

export interface SessionSourceDescriptor {
  readonly refKey: string;
  readonly source: SessionSourceKind;
  readonly id: string;
  readonly locator: string;
  readonly cwd: string;
  readonly title: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
}

export interface SessionTurnSummary {
  readonly turnIndex: number;
  readonly entryId: string;
  readonly timestampMs?: number;
  readonly userPreview: string;
  readonly assistantPreview: string;
  readonly toolsUsed: readonly string[];
  readonly filesTouched: readonly string[];
}

export interface SessionIndexRecord {
  readonly schemaVersion: 1;
  readonly refKey: string;
  readonly source: SessionSourceKind;
  readonly id: string;
  readonly locator: string;
  readonly cwd: string;
  readonly title: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly sourceMtimeMs: number;
  readonly sourceSizeBytes: number;
  readonly turnCount: number;
  readonly messageCount: number;
  readonly hasCompaction: boolean;
  readonly filesTouched: readonly string[];
  readonly recentTopics: readonly string[];
  readonly turns: readonly SessionTurnSummary[];
}

export interface SessionCatalogEntry {
  readonly refKey: string;
  readonly source: SessionSourceKind;
  readonly id: string;
  readonly locator: string;
  readonly cwd: string;
  readonly title: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly sourceMtimeMs: number;
  readonly sourceSizeBytes: number;
  readonly turnCount: number;
  readonly messageCount: number;
  readonly filesTouched: readonly string[];
  readonly recentTopics: readonly string[];
}

export interface AttachedSessionRef {
  readonly refKey: string;
  readonly source: SessionSourceKind;
  readonly id: string;
  readonly locator: string;
  readonly cwd: string;
  readonly title: string;
  readonly attachedAtMs: number;
}

export type SessionMessageRole = "user" | "assistant" | "toolResult" | "compaction" | "branchSummary";

export interface SessionMessageView {
  readonly turnIndex: number;
  readonly role: SessionMessageRole;
  readonly timestampMs?: number;
  readonly text: string;
  readonly toolName?: string;
  readonly isError?: boolean;
}

export interface SessionSearchHit {
  readonly turnIndex: number;
  readonly role: SessionMessageRole;
  readonly snippet: string;
  readonly toolName?: string;
}

export type SourceFailureCode = "not_found" | "ambiguous" | "corrupt" | "unreadable" | "self_reference";

export type SourceVerifyResult =
  | { readonly ok: true; readonly mtimeMs: number; readonly sizeBytes: number }
  | { readonly ok: false; readonly code: Exclude<SourceFailureCode, "ambiguous" | "self_reference">; readonly error: string };

export type SourceResolveResult =
  | { readonly ok: true; readonly descriptor: SessionSourceDescriptor }
  | {
      readonly ok: false;
      readonly code: SourceFailureCode;
      readonly error: string;
      readonly candidates?: readonly SessionSourceDescriptor[];
    };

export interface SessionReadTurnsOptions {
  readonly startTurn: number;
  readonly endTurn: number;
  readonly includeToolResults: boolean;
  readonly maxChars: number;
}

export interface SessionReadTurnsResult {
  readonly totalTurns: number;
  readonly startTurn: number;
  readonly endTurn: number;
  readonly messages: readonly SessionMessageView[];
  readonly truncated: boolean;
}

export interface SessionSearchOptions {
  readonly query: string;
  readonly includeToolResults: boolean;
  readonly maxHits: number;
  readonly contextChars: number;
}

export interface SessionSearchResult {
  readonly totalHits: number;
  readonly hits: readonly SessionSearchHit[];
}

export interface SessionDiscoverOptions {
  readonly cwd: string;
  readonly scope: SessionDiscoverScope;
  readonly sessionDir?: string;
  readonly signal?: AbortSignal;
}

export interface SessionResolveByIdOptions {
  readonly id: string;
  readonly cwd: string;
  readonly sessionDir?: string;
  readonly excludeId?: string;
  readonly signal?: AbortSignal;
}

export interface SessionSourceAdapter {
  readonly kind: SessionSourceKind;
  discover(options: SessionDiscoverOptions): Promise<readonly SessionSourceDescriptor[]>;
  resolveById(options: SessionResolveByIdOptions): Promise<SourceResolveResult>;
  verifyLocator(locator: string, expectedId: string, allowedSessionDir?: string): SourceVerifyResult;
  extractIndexRecord(descriptor: SessionSourceDescriptor): SessionIndexRecord;
  readTurns(locator: string, options: SessionReadTurnsOptions): SessionReadTurnsResult;
  searchText(locator: string, options: SessionSearchOptions): SessionSearchResult;
}

export function makeSessionRefKey(source: SessionSourceKind, id: string): string {
  return `${source}:${id}`;
}
