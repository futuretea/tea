import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { alignRow } from "../row-layout.js";
import { type FooterThemeAdapter, measureVisibleWidth, truncateAnsiToWidth } from "../tui-primitives.js";
import type { TeamPanelState, TeamProfileDisplayRow } from "./panel-state.js";
import {
  PROFILE_EDITOR_FIELDS,
  type ProfileEditorFieldId,
  type ProfileEditorState,
} from "./profile-editor-state.js";

export interface TeamBodyEntry {
  readonly line: string;
  readonly interactiveRowIndex?: number;
}

export interface TeamBodyEntriesResult {
  readonly entries: readonly TeamBodyEntry[];
  readonly focusedLineIndex: number;
}

function clamp(line: string, width: number): string {
  return measureVisibleWidth(line) <= width ? line : truncateAnsiToWidth(line, width, "…");
}

function shortModelName(ref: string | undefined): string {
  if (!ref) return "(unset)";
  const safe = sanitizeTerminalInlineText(ref);
  if (safe.startsWith("tea/")) return safe;
  const idx = safe.indexOf("/");
  return idx >= 0 && idx < safe.length - 1 ? safe.slice(idx + 1) : safe;
}

function formatProfileBadges(item: TeamProfileDisplayRow, width: number, theme: FooterThemeAdapter): string {
  const badges: string[] = [];
  if (item.isActive) badges.push(theme.fg("success", "[active]"));
  if (item.isDefault) badges.push(theme.fg("accent", "[default]"));
  if (badges.length === 0 && width >= 92 && item.sourceLabel) {
    badges.push(theme.fg("dim", sanitizeTerminalInlineText(item.sourceLabel)));
  }
  return badges.join(" ");
}

function renderSingleProfileRow(
  item: TeamProfileDisplayRow,
  focused: boolean,
  width: number,
  theme: FooterThemeAdapter,
): string {
  const cursor = focused ? theme.bold(theme.fg("accent", "›")) : " ";
  const dot = item.healthError
    ? theme.fg("error", "✗")
    : item.isActive
      ? theme.fg("success", "●")
      : theme.fg("dim", "◦");
  const safeKey = sanitizeTerminalInlineText(item.key);
  const keyCol = width >= 72 ? safeKey.padEnd(14) : safeKey.padEnd(10);
  const keyStyled = focused ? theme.bold(theme.fg("accent", keyCol)) : theme.fg("text", keyCol);

  const labelDiffers = item.displayName && item.displayName.toLowerCase() !== item.key.toLowerCase();
  const namePart = width >= 96 && labelDiffers
    ? `${theme.fg("muted", sanitizeTerminalInlineText(item.displayName))}  `
    : "";
  const modelHint = width >= 72
    ? (item.leaderRef
        ? theme.fg("dim", `lead:${shortModelName(item.leaderRef)}${item.workerRef ? ` · work:${shortModelName(item.workerRef)}` : ""}`)
        : theme.fg("dim", "inherit settings.json"))
    : "";

  const left = ` ${cursor} ${dot} ${keyStyled} ${namePart}${modelHint}`;
  if (width < 56) return clamp(left, width);
  const right = formatProfileBadges(item, width, theme);
  return right ? clamp(alignRow(left, `${right} `, width), width) : clamp(left, width);
}

export function buildProfilesTabEntries(
  state: TeamPanelState,
  width: number,
  theme: FooterThemeAdapter,
): TeamBodyEntriesResult {
  const entries: TeamBodyEntry[] = [];
  let focusedLineIndex = 0;

  for (let i = 0; i < state.snapshot.profiles.length; i += 1) {
    if (i === state.profilesIndex) focusedLineIndex = entries.length;
    entries.push({
      line: renderSingleProfileRow(state.snapshot.profiles[i]!, i === state.profilesIndex, width, theme),
      interactiveRowIndex: i,
    });
  }

  const newFocused = state.profilesIndex === state.snapshot.profiles.length;
  if (newFocused) focusedLineIndex = entries.length;
  const newCursor = newFocused ? theme.bold(theme.fg("accent", "›")) : " ";
  const newLabel = newFocused
    ? theme.bold(theme.fg("accent", "+ New team profile…"))
    : theme.fg("accent", "+ New team profile…");
  const newDesc = width >= 72 ? theme.fg("dim", "  Pre-configure another team for session switching") : "";
  entries.push({
    line: clamp(` ${newCursor} ${newLabel}${newDesc}`, width),
    interactiveRowIndex: state.snapshot.profiles.length,
  });

  if (state.snapshot.profiles.length <= 1 && width >= 64) {
    entries.push({ line: "" });
    entries.push({
      line: clamp(`  ${theme.fg("dim", "Tip: Create named teams (e.g. claude, codex) to switch per session via /team use or --team.")}`, width),
    });
  }

  return { entries, focusedLineIndex };
}

function formatProfileEditorField(
  editor: ProfileEditorState,
  field: ProfileEditorFieldId,
  theme: FooterThemeAdapter,
): { readonly label: string; readonly value: string } {
  const d = editor.draft;
  if (field === "id") {
    if (editor.editingTextField === "id") {
      return { label: "Profile ID", value: theme.fg("accent", `${sanitizeTerminalInlineText(editor.textBuffer)}▏`) };
    }
    return {
      label: "Profile ID",
      value: d.id
        ? theme.fg("text", sanitizeTerminalInlineText(d.id))
        : theme.fg("warning", "(press Enter to type ID, e.g. codex, budget)"),
    };
  }
  if (field === "name") {
    if (editor.editingTextField === "name") {
      return { label: "Display Name", value: theme.fg("accent", `${sanitizeTerminalInlineText(editor.textBuffer)}▏`) };
    }
    return {
      label: "Display Name",
      value: d.name ? theme.fg("text", sanitizeTerminalInlineText(d.name)) : theme.fg("dim", "(optional friendly label)"),
    };
  }
  if (field === "copyFrom") {
    return {
      label: "Copy Roles",
      value: theme.fg("accent", sanitizeTerminalInlineText(editor.selectedCopyOption.label)),
    };
  }
  return {
    label: "Create Team",
    value: theme.bold(theme.fg("success", "[ Press Enter or Ctrl+S to create & activate ]")),
  };
}

export function buildProfileEditorEntries(
  editor: ProfileEditorState,
  width: number,
  theme: FooterThemeAdapter,
): TeamBodyEntriesResult {
  const entries: TeamBodyEntry[] = [
    { line: clamp(`  ${theme.bold(theme.fg("accent", "New Team Profile"))}`, width) },
    { line: "" },
  ];
  let focusedLineIndex = 0;
  for (let i = 0; i < PROFILE_EDITOR_FIELDS.length; i += 1) {
    const field = PROFILE_EDITOR_FIELDS[i]!;
    const focused = i === editor.fieldIndex;
    if (focused) focusedLineIndex = entries.length;
    const cursor = focused ? theme.bold(theme.fg("accent", "›")) : " ";
    const { label, value } = formatProfileEditorField(editor, field, theme);
    const labelStyled = focused ? theme.bold(theme.fg("accent", label.padEnd(16))) : theme.fg("muted", label.padEnd(16));
    entries.push({ line: clamp(` ${cursor} ${labelStyled} ${value}`, width) });
  }
  return { entries, focusedLineIndex };
}

export function renderProfilesTabExplainer(
  state: TeamPanelState,
  width: number,
  theme: FooterThemeAdapter,
): string {
  const item = state.snapshot.profiles[state.profilesIndex];
  if (!item) {
    return clamp(`  ${theme.fg("muted", "▸ Create a named team profile (isolated role models + plan handoff) and switch per session.")}`, width);
  }
  if (item.healthError) {
    return clamp(`  ${theme.fg("error", `✗ ${sanitizeTerminalInlineText(item.healthError)}`)}`, width);
  }
  const safeKey = sanitizeTerminalInlineText(item.key);
  const summary = sanitizeTerminalInlineText(item.roleSummary);
  return clamp(`  ${theme.fg("muted", `▸ ${safeKey}: ${summary}`)}`, width);
}

export function renderProfileEditorExplainer(
  editor: ProfileEditorState,
  width: number,
  theme: FooterThemeAdapter,
): string {
  if (editor.error) {
    return clamp(`  ${theme.fg("error", `! ${sanitizeTerminalInlineText(editor.error)}`)}`, width);
  }
  const tip = editor.editingTextField
    ? "Type value and press Enter to confirm, or Esc to cancel."
    : "Profiles are self-contained (roles inherit only inside the same team). Press Ctrl+S to create.";
  return clamp(`  ${theme.fg("dim", `▸ ${tip}`)}`, width);
}
