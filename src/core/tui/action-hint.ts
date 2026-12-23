import { measureVisibleWidth, truncateAnsiToWidth } from "../tui-footer.js";

export interface ActionHintTheme {
  fg(color: string, text: string): string;
  bold(text: string): string;
}

export interface ActionHintItem {
  readonly key: string;
  readonly label?: string;
}

/**
 * Renders operable keyboard shortcuts with clear visual hierarchy:
 * bold primary text for keycaps, muted for descriptions, dim for separators.
 */
export function formatActionHintItem(item: ActionHintItem, theme: ActionHintTheme): string {
  const key = theme.bold(theme.fg("text", item.key));
  return item.label ? `${key} ${theme.fg("muted", item.label)}` : key;
}

export function formatActionHintItems(items: readonly ActionHintItem[], theme: ActionHintTheme): string {
  const sep = theme.fg("dim", " · ");
  return items.map((item) => formatActionHintItem(item, theme)).join(sep);
}

function clampSafeWidth(width: number): number {
  return typeof width === "number" && Number.isFinite(width) && width > 0 ? Math.floor(width) : 0;
}

/**
 * Shared top divider for transient inline TUI panels (` ╌ Title ───`).
 */
export function renderPanelDivider(
  title: string,
  width: number,
  theme: ActionHintTheme,
  tone: "accent" | "warning" = "accent",
): string {
  const safeWidth = clampSafeWidth(width);
  if (safeWidth === 0) return "";
  const left = ` ${theme.fg("dim", "╌")} ${theme.bold(theme.fg(tone, title))} `;
  const fill = Math.max(0, safeWidth - measureVisibleWidth(left));
  const line = `${left}${theme.fg("borderMuted", "─".repeat(fill))}`;
  return measureVisibleWidth(line) <= safeWidth ? line : truncateAnsiToWidth(line, safeWidth, "");
}

/**
 * Shared bottom rule for transient inline TUI panels (` ╌╌╌╌`).
 */
export function renderPanelBottomRule(width: number, theme: ActionHintTheme): string {
  const safeWidth = clampSafeWidth(width);
  if (safeWidth === 0) return "";
  const line = ` ${theme.fg("borderMuted", "╌".repeat(Math.max(0, safeWidth - 2)))}`;
  return measureVisibleWidth(line) <= safeWidth ? line : truncateAnsiToWidth(line, safeWidth, "");
}

/**
 * Shared inset hairline separating `belowEditor` dock widgets from the footer (` ╶───╴ `).
 */
export function renderDockHairline(width: number, theme: ActionHintTheme): string {
  const safeWidth = clampSafeWidth(width);
  if (safeWidth === 0) return "";
  if (safeWidth < 6) return theme.fg("borderMuted", "─".repeat(safeWidth));
  return ` ${theme.fg("borderMuted", `╶${"─".repeat(safeWidth - 4)}╴`)} `;
}

/**
 * Formats an expand cue like "ctrl+o to expand" into "(<bold key> <muted desc>)"
 * without washing the operable keybinding into dim metadata.
 */
export function formatExpandCue(expandHint: string | undefined, theme: ActionHintTheme): string {
  const raw = (expandHint ?? "").trim();
  if (!raw) return "";
  // Strip any embedded ANSI before re-applying consistent keycap typography.
  const plain = raw.replace(/\x1b\[[0-9;]*m/g, "").trim();
  if (!plain) return "";
  const spaceIdx = plain.indexOf(" ");
  if (spaceIdx <= 0) {
    return `${theme.fg("dim", "(")}${theme.bold(theme.fg("text", plain))}${theme.fg("dim", ")")}`;
  }
  const key = plain.slice(0, spaceIdx);
  const desc = plain.slice(spaceIdx + 1).trim();
  const body = desc ? `${theme.bold(theme.fg("text", key))} ${theme.fg("muted", desc)}` : theme.bold(theme.fg("text", key));
  return `${theme.fg("dim", "(")}${body}${theme.fg("dim", ")")}`;
}
