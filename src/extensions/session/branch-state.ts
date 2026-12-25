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
    const sm = ctx.sessionManager as unknown as SessionManagerLike | undefined;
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
