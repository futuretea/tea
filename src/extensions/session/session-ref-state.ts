import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sanitizeTerminalInlineText } from "../../core/guard/terminal-sanitize.js";
import type { AttachedSessionRef } from "../../core/tui/session-ref/types.js";
import { type TuiMouseEventLike, isLeftClick, renderDockHairline } from "../../core/tui/action-hint.js";
import { type FooterThemeAdapter, truncateAnsiToWidth } from "../../core/tui-footer.js";
import { findLatestBranchCustomEntryData, getSessionBranchEntries, isInteractiveTuiMode } from "./branch-state.js";

export const SESSION_REFS_ENTRY_TYPE = "tea-session-refs";
export const SESSION_REF_NOTICE_MESSAGE_TYPE = "tea-session-ref-notice";
export const SESSION_REF_DOCK_WIDGET_KEY = "tea-session-ref-dock";
export const READ_REFERENCED_SESSION_TOOL = "read_referenced_session";

interface StoredSessionRefsEntry {
  readonly version?: unknown;
  readonly refs?: unknown;
}

function parseAttachedSessionRef(raw: unknown): AttachedSessionRef | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.refKey !== "string" ||
    typeof r.source !== "string" ||
    typeof r.id !== "string" ||
    typeof r.locator !== "string" ||
    typeof r.cwd !== "string" ||
    typeof r.title !== "string"
  ) {
    return undefined;
  }
  const attachedAtMs = typeof r.attachedAtMs === "number" && Number.isFinite(r.attachedAtMs) ? r.attachedAtMs : 0;
  return {
    refKey: r.refKey,
    source: r.source,
    id: r.id,
    locator: r.locator,
    cwd: r.cwd,
    title: r.title,
    attachedAtMs,
  };
}

export function readBranchSessionRefs(ctx: ExtensionContext): readonly AttachedSessionRef[] {
  const data = findLatestBranchCustomEntryData<StoredSessionRefsEntry>(ctx, [SESSION_REFS_ENTRY_TYPE]);
  if (!data || !Array.isArray(data.refs)) return [];
  const out: AttachedSessionRef[] = [];
  const seen = new Set<string>();
  for (const item of data.refs) {
    const parsed = parseAttachedSessionRef(item);
    if (!parsed || seen.has(parsed.refKey)) continue;
    seen.add(parsed.refKey);
    out.push(parsed);
  }
  return out;
}

export function persistBranchSessionRefs(pi: ExtensionAPI, refs: readonly AttachedSessionRef[]): void {
  pi.appendEntry(SESSION_REFS_ENTRY_TYPE, { version: 1, refs });
}

export function computeRefsDigest(refs: readonly AttachedSessionRef[]): string {
  if (refs.length === 0) return "";
  return [...refs]
    .map((r) => `${r.refKey}@${r.locator}`)
    .sort()
    .join("|");
}

export function restoreLastAnnouncedRefDigest(ctx: ExtensionContext): string {
  const sm = ctx.sessionManager as { buildContextEntries?: () => ReadonlyArray<unknown> } | undefined;
  const entries = typeof sm?.buildContextEntries === "function" ? sm.buildContextEntries() : getSessionBranchEntries(ctx);
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const raw = entries[i];
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as { type?: unknown; customType?: unknown; details?: { digest?: unknown } };
    if (entry.type === "custom_message" && entry.customType === SESSION_REF_NOTICE_MESSAGE_TYPE) {
      return typeof entry.details?.digest === "string" ? entry.details.digest : "";
    }
  }
  return "";
}

export function syncSessionRefToolActivation(pi: ExtensionAPI, refs: readonly AttachedSessionRef[]): void {
  if (typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") return;
  const active = pi.getActiveTools();
  const hasTool = active.includes(READ_REFERENCED_SESSION_TOOL);
  if (refs.length > 0 && !hasTool) {
    pi.setActiveTools([...active, READ_REFERENCED_SESSION_TOOL]);
  } else if (refs.length === 0 && hasTool) {
    pi.setActiveTools(active.filter((name) => name !== READ_REFERENCED_SESSION_TOOL));
  }
}

interface WidgetUiLike {
  setWidget?: (
    key: string,
    content:
      | ((
          tui: { requestRender(): void },
          theme: FooterThemeAdapter,
        ) => {
          render(width: number): string[];
          invalidate(): void;
          handleMouse?(event: TuiMouseEventLike): { handled?: boolean } | undefined;
        })
      | undefined,
    options?: { placement?: "aboveEditor" | "belowEditor" },
  ) => void;
}

export function formatSessionRefDockLines(
  refs: readonly AttachedSessionRef[],
  width: number,
  theme: FooterThemeAdapter,
): string[] {
  if (refs.length === 0) return [];
  const safeWidth = Math.max(1, Math.floor(width));
  const labels = refs.slice(0, 2).map((r) => {
    const safeTitle = sanitizeTerminalInlineText(r.title) || sanitizeTerminalInlineText(r.id).slice(0, 8);
    return safeTitle.length > 26 ? `${safeTitle.slice(0, 25)}…` : safeTitle;
  });
  const overflow = refs.length > 2 ? ` +${refs.length - 2}` : "";
  const prefix = theme.bold(theme.fg("accent", `Refs (${refs.length})`));
  const sep = theme.fg("dim", " · ");
  const names = theme.fg("muted", `${labels.join(", ")}${overflow}`);
  const hint = theme.fg("dim", "/ref to manage");
  const line = truncateAnsiToWidth(` ${prefix}${sep}${names}${sep}${hint}`, safeWidth, "…");
  return [line, renderDockHairline(safeWidth, theme)];
}

export function syncSessionRefDockWidget(
  ctx: ExtensionContext,
  refs: readonly AttachedSessionRef[],
  onOpenPicker: () => void,
): void {
  if (!isInteractiveTuiMode(ctx)) return;
  const ui = ctx.ui as unknown as WidgetUiLike | undefined;
  if (typeof ui?.setWidget !== "function") return;
  if (refs.length === 0) {
    ui.setWidget(SESSION_REF_DOCK_WIDGET_KEY, undefined, { placement: "belowEditor" });
    return;
  }
  const snapshot = [...refs];
  ui.setWidget(
    SESSION_REF_DOCK_WIDGET_KEY,
    (_tui, theme) => ({
      render(width: number): string[] {
        return formatSessionRefDockLines(snapshot, width, theme);
      },
      invalidate(): void {},
      handleMouse(event: TuiMouseEventLike): { handled?: boolean } | undefined {
        if (!isLeftClick(event) || event.y !== 0) return undefined;
        onOpenPicker();
        return { handled: true };
      },
    }),
    { placement: "belowEditor" },
  );
}
