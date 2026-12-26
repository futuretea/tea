import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

interface SessionManagerLike {
  getBranch?: () => ReadonlyArray<unknown>;
  getEntries?: () => ReadonlyArray<unknown>;
}

interface CustomEntryLike {
  type?: unknown;
  customType?: unknown;
  data?: unknown;
}

/**
 * Returns entries along the active branch when available, falling back to getEntries()
 * only for test harnesses that do not implement getBranch().
 */
export function getSessionBranchEntries(ctx: ExtensionContext): ReadonlyArray<unknown> {
  try {
    const sm: SessionManagerLike | undefined = ctx.sessionManager;
    if (typeof sm?.getBranch === "function") return sm.getBranch();
    if (typeof sm?.getEntries === "function") return sm.getEntries();
  } catch {
    return [];
  }
  return [];
}

/**
 * Finds the most recent custom entry data along the active session branch.
 */
export function findLatestBranchCustomEntryData<T>(
  ctx: ExtensionContext,
  customTypes: readonly string[],
): T | undefined {
  if (customTypes.length === 0) return undefined;
  const entries = getSessionBranchEntries(ctx);
  const singleType = customTypes.length === 1 ? customTypes[0] : undefined;
  const allowed = singleType === undefined ? new Set(customTypes) : undefined;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const raw = entries[i];
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as CustomEntryLike;
    if (entry.type !== "custom" || typeof entry.customType !== "string") continue;
    if (singleType !== undefined ? entry.customType === singleType : allowed!.has(entry.customType)) {
      return entry.data as T;
    }
  }
  return undefined;
}

/**
 * Guards terminal-only TUI components (custom footer/header/editor/overlays) so RPC/print/json
 * sessions never mount interactive terminal widgets. Falls back to hasUI only when test mocks
 * omit ctx.mode.
 */
export function isInteractiveTuiMode(ctx: ExtensionContext): boolean {
  if (!ctx.hasUI) return false;
  const mode = (ctx as { mode?: unknown }).mode;
  if (typeof mode === "string") return mode === "tui";
  return true;
}

/** Pi uses an all-unknown placeholder before a session has a selected model. */
export function readSelectedModel(ctx: ExtensionContext): ExtensionContext["model"] {
  const model = ctx.model;
  if (model?.provider === "unknown" && model.id === "unknown" && model.api === "unknown") return undefined;
  return model;
}

const SESSION_READONLY_ENTRY_TYPES = ["tea-readonly-mode", "tea-plan-mode"] as const;
const FOOTER_MODE_ENTRY_TYPE = "tea-footer-mode";
export const TURN_HEADER_ENTRY_TYPE = "tea-turn-header";

/**
 * Reads the active branch's session read-only toggle (`tea-readonly-mode` / legacy `tea-plan-mode`).
 */
export function readSessionReadonlyMode(ctx: ExtensionContext): boolean {
  const data = findLatestBranchCustomEntryData<{ enabled?: unknown }>(ctx, SESSION_READONLY_ENTRY_TYPES);
  return typeof data?.enabled === "boolean" ? data.enabled : false;
}

/**
 * Reads whether the active session branch has switched TUI telemetry/footer to detailed layout.
 */
export function readSessionDetailedTelemetryMode(ctx: ExtensionContext): boolean {
  const data = findLatestBranchCustomEntryData<{ layout?: unknown }>(ctx, [FOOTER_MODE_ENTRY_TYPE]);
  return data?.layout === "detailed";
}

/**
 * Returns branch entries strictly after the latest `compaction` entry (or all
 * entries when no compaction has occurred on the active branch).
 */
export function getBranchEntriesAfterLatestCompaction(entries: ReadonlyArray<unknown>): ReadonlyArray<unknown> {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const raw = entries[i];
    if (raw && typeof raw === "object" && (raw as { type?: unknown }).type === "compaction") {
      return entries.slice(i + 1);
    }
  }
  return entries;
}

/**
 * Pure left-fold over active branch entries following the latest compaction
 * boundary so append-only reminders self-heal across `/compact` and `/tree`.
 */
export function foldBranchAfterCompaction<S>(
  entries: ReadonlyArray<unknown>,
  initialState: S,
  reducer: (state: S, entry: unknown) => S,
): S {
  let state = initialState;
  for (const entry of getBranchEntriesAfterLatestCompaction(entries)) {
    state = reducer(state, entry);
  }
  return state;
}
