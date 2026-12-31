import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { alignRow } from "../row-layout.js";
import { type FooterThemeAdapter, measureVisibleWidth, truncateAnsiToWidth } from "../tui-primitives.js";
import type { TeamPanelState } from "./panel-state.js";
import type { TeamBodyEntriesResult, TeamBodyEntry } from "./panel-render-profiles.js";
import { ROUTE_EDITOR_FIELDS, type RouteEditorFieldId, type RouteEditorState } from "./route-editor-state.js";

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

function renderSingleRouteRow(
  item: TeamPanelState["snapshot"]["routes"][number],
  focused: boolean,
  width: number,
  theme: FooterThemeAdapter,
): string {
  const cursor = focused ? theme.bold(theme.fg("accent", "›")) : " ";
  const dot = item.healthError ? theme.fg("error", "✗") : theme.fg("success", "●");
  const idLabel = `tea/${sanitizeTerminalInlineText(item.route.id)}`.padEnd(18);
  const idStyled = focused ? theme.bold(theme.fg("accent", idLabel)) : theme.fg("text", idLabel);
  const pri = `${shortModelName(item.route.primary.model)}${item.route.primary.effort ? `·${item.route.primary.effort}` : ""}`;
  const eco = item.route.economy ? `eco:${shortModelName(item.route.economy.model)}` : "HA failover";
  const fb = item.route.fallback.length > 0 ? `  ${theme.fg("dim", `fb:+${item.route.fallback.length}`)}` : "";
  const detail = width >= 80
    ? `${theme.fg("text", pri)}  ${theme.fg("dim", eco)}${fb}`
    : theme.fg("muted", pri);
  const left = ` ${cursor} ${dot} ${idStyled} ${detail}`;
  const usedRight = item.usedByRoles.length > 0 && width >= 96
    ? `${theme.fg("dim", `used by: ${item.usedByRoles.map((r) => sanitizeTerminalInlineText(r)).join(", ")}`)} `
    : "";
  return usedRight ? clamp(alignRow(left, usedRight, width), width) : clamp(left, width);
}

export function buildRoutesTabEntries(
  state: TeamPanelState,
  width: number,
  theme: FooterThemeAdapter,
): TeamBodyEntriesResult {
  const entries: TeamBodyEntry[] = [];
  let focusedLineIndex = 0;
  if (state.snapshot.routes.length === 0) {
    entries.push({ line: clamp(`  ${theme.fg("muted", "No smart routes configured yet.")}`, width) });
    entries.push({ line: clamp(`  ${theme.fg("dim", "Create a route for HA failover (primary + fallback) or 2-tier cost routing.")}`, width) });
    entries.push({ line: "" });
  }
  for (let i = 0; i < state.snapshot.routes.length; i += 1) {
    if (i === state.routesIndex) focusedLineIndex = entries.length;
    entries.push({
      line: renderSingleRouteRow(state.snapshot.routes[i]!, i === state.routesIndex, width, theme),
      interactiveRowIndex: i,
    });
  }
  const newFocused = state.routesIndex === state.snapshot.routes.length;
  if (newFocused) focusedLineIndex = entries.length;
  const newCursor = newFocused ? theme.bold(theme.fg("accent", "›")) : " ";
  const newLabel = newFocused ? theme.bold(theme.fg("accent", "+ New smart route…")) : theme.fg("accent", "+ New smart route…");
  const newDesc = width >= 72 ? theme.fg("dim", "  Create HA failover or 2-tier cost strategy") : "";
  entries.push({ line: clamp(` ${newCursor} ${newLabel}${newDesc}`, width), interactiveRowIndex: state.snapshot.routes.length });
  return { entries, focusedLineIndex };
}

function formatStickyTokensLabel(tokens: number | undefined): string {
  if (tokens === 0) return "off (always allow economy)";
  if (tokens === undefined) return "20k tokens (default cache guard)";
  return `${Math.round(tokens / 1000)}k tokens`;
}

function formatRouteTextField(
  editor: RouteEditorState,
  field: "id" | "name",
  theme: FooterThemeAdapter,
): { label: string; value: string } {
  const d = editor.draft;
  if (field === "id") {
    if (editor.editingTextField === "id") {
      return { label: "Route ID", value: theme.fg("accent", `${sanitizeTerminalInlineText(editor.textBuffer)}▏`) };
    }
    return {
      label: "Route ID",
      value: d.id ? theme.fg("text", `tea/${sanitizeTerminalInlineText(d.id)}${d.isNew ? "" : " (locked)"}`) : theme.fg("warning", "(press Enter to type ID, e.g. leader-auto)"),
    };
  }
  if (editor.editingTextField === "name") {
    return { label: "Display Name", value: theme.fg("accent", `${sanitizeTerminalInlineText(editor.textBuffer)}▏`) };
  }
  return {
    label: "Display Name",
    value: d.name ? theme.fg("text", sanitizeTerminalInlineText(d.name)) : theme.fg("dim", "(optional display label)"),
  };
}

function formatRouteModelValue(
  model: string | undefined,
  effort: string | undefined,
  placeholder: string,
  theme: FooterThemeAdapter,
  warn = false,
): string {
  if (!model) return theme.fg(warn ? "warning" : "dim", placeholder);
  return `${theme.fg("text", sanitizeTerminalInlineText(model))}${effort ? theme.fg("warning", ` · ${effort}`) : ""}`;
}

function formatRouteEditorField(
  editor: RouteEditorState,
  field: RouteEditorFieldId,
  theme: FooterThemeAdapter,
): { label: string; value: string } {
  if (field === "id" || field === "name") return formatRouteTextField(editor, field, theme);
  const d = editor.draft;
  if (field === "primary") return { label: "Primary Model", value: formatRouteModelValue(d.primaryModel, d.primaryEffort, "(required — press Enter to pick physical model)", theme, true) };
  if (field === "economy") return { label: "Economy Tier", value: formatRouteModelValue(d.economyModel, d.economyEffort, "(none — pure HA failover, 100% cache-stable)", theme) };
  if (field === "fallback") {
    return { label: "Fallback Chain", value: d.fallback.length > 0 ? theme.fg("text", d.fallback.map((f) => shortModelName(f)).join(" → ")) : theme.fg("dim", "(none — Enter to add failover model)") };
  }
  if (field === "classifier") return { label: "Classifier", value: formatRouteModelValue(d.classifierModel, undefined, "(local heuristics — Enter to pick classifier)", theme) };
  if (field === "sticky") return { label: "Cache Sticky", value: theme.fg("accent", formatStickyTokensLabel(d.stickyPrimaryTokens)) };
  return { label: "Save Route", value: theme.bold(theme.fg("success", "[ Press Enter or Ctrl+S to save ]")) };
}

export function buildRouteEditorEntries(
  editor: RouteEditorState,
  width: number,
  theme: FooterThemeAdapter,
): TeamBodyEntriesResult {
  const title = editor.draft.isNew
    ? "New Smart Route"
    : `Edit Smart Route: tea/${sanitizeTerminalInlineText(editor.draft.id)}`;
  const entries: TeamBodyEntry[] = [
    { line: clamp(`  ${theme.bold(theme.fg("accent", title))}`, width) },
    { line: "" },
  ];
  let focusedLineIndex = 0;
  for (let i = 0; i < ROUTE_EDITOR_FIELDS.length; i += 1) {
    const field = ROUTE_EDITOR_FIELDS[i]!;
    const focused = i === editor.fieldIndex;
    if (focused) focusedLineIndex = entries.length;
    const cursor = focused ? theme.bold(theme.fg("accent", "›")) : " ";
    const { label, value } = formatRouteEditorField(editor, field, theme);
    const labelStyled = focused ? theme.bold(theme.fg("accent", label.padEnd(16))) : theme.fg("muted", label.padEnd(16));
    entries.push({ line: clamp(` ${cursor} ${labelStyled} ${value}`, width) });
  }
  if (editor.draft.usedByRoles.length > 0) {
    entries.push({ line: "" });
    entries.push({ line: clamp(`  ${theme.fg("dim", `Used by: ${editor.draft.usedByRoles.map((r) => sanitizeTerminalInlineText(r)).join(", ")}`)}`, width) });
  }
  return { entries, focusedLineIndex };
}
