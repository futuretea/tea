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
