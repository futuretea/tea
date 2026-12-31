import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import {
  type ActionHintItem,
  type MouseHitBox,
  computeBoundedListWindow,
  renderFittedActionHints,
  renderPanelBottomRule,
  renderPanelDivider,
  resolveAdaptivePanelViewport,
} from "../action-hint.js";
import { alignRow } from "../row-layout.js";
import { type FooterThemeAdapter, measureVisibleWidth, truncateAnsiToWidth } from "../tui-primitives.js";
import {
  TEAM_ADVANCED_ROWS,
  TEAM_PANEL_TABS,
  type TeamAdvancedRowId,
  type TeamPanelHitMap,
  type TeamPanelState,
  type TeamPanelTab,
  type TeamRoleDisplayRow,
  type TeamRowSection,
} from "./panel-state.js";
import {
  type TeamBodyEntriesResult,
  type TeamBodyEntry,
  buildProfileEditorEntries,
  buildProfilesTabEntries,
  renderProfileEditorExplainer,
  renderProfilesTabExplainer,
} from "./panel-render-profiles.js";
import { buildRouteEditorEntries, buildRoutesTabEntries } from "./panel-render-routes.js";

export interface TeamPanelRenderOptions {
  readonly terminalRows?: number;
  readonly onHitMap?: (map: TeamPanelHitMap) => void;
}

const SECTION_TITLES: Readonly<Record<TeamRowSection, string>> = {
  execution: "Execution",
  review: "Independent Review (never downgrades to economy)",
  utility: "Utility",
};

const COMPACT_SECTION_TITLES: Readonly<Record<TeamRowSection, string>> = {
  execution: "Execution",
  review: "Review (no-economy)",
  utility: "Utility",
};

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

function formatActiveTeamScopeTag(scope: TeamPanelState["snapshot"]["activeTeamScope"], isDefault: boolean): string {
  if (scope === "session") return "session";
  if (scope === "cli") return "--team";
  if (scope === "env") return "TEA_TEAM";
  return isDefault ? "default" : "base";
}

function renderStatusHeaderLine(state: TeamPanelState, width: number, theme: FooterThemeAdapter): string {
  const s = state.snapshot;
  const hasError = s.rows.some((r) => Boolean(r.healthError)) || s.routes.some((r) => Boolean(r.healthError));
  const leadIcon = hasError ? theme.fg("error", "!") : theme.fg("success", "●");
  const safeTeamKey = sanitizeTerminalInlineText(s.activeTeamKey);
  const scopeTag = formatActiveTeamScopeTag(s.activeTeamScope, s.activeTeamIsDefault);
  const teamPart = `${leadIcon} ${theme.fg("accent", safeTeamKey)} ${theme.fg("dim", `(${scopeTag})`)}`;
  const leadPart = theme.fg("text", `Leader: ${sanitizeTerminalInlineText(s.leaderSummary)}`);
  const advPart = !s.advisorEnabled
    ? theme.fg("dim", "Advisor: off")
    : s.advisorActive
      ? theme.fg("success", "Advisor: active")
      : s.advisorStandbyReason === "same-as-current"
        ? theme.fg("muted", "Advisor: standby (same as current)")
        : theme.fg("warning", `Advisor: ${s.advisorStandbyReason ?? "standby"}`);
  if (width < 60) return clamp(`  ${teamPart}`, width);
  if (width < 92) return clamp(`  ${teamPart}  ${theme.fg("dim", "│")}  ${leadPart}`, width);
  return clamp(`  ${teamPart}  ${theme.fg("dim", "│")}  ${leadPart}  ${theme.fg("dim", "│")}  ${advPart}`, width);
}

function renderTabsBar(
  state: TeamPanelState,
  width: number,
  theme: FooterThemeAdapter,
  rowIndex: number,
): {
  readonly line: string;
  readonly tabHits: readonly MouseHitBox<TeamPanelTab>[];
  readonly saveTargetHit?: MouseHitBox<"save_target">;
} {
  const parts: string[] = [];
  const tabHits: MouseHitBox<TeamPanelTab>[] = [];
  let x = 2;
  for (let i = 0; i < TEAM_PANEL_TABS.length; i += 1) {
    if (i > 0) { parts.push("  "); x += 2; }
    const tab = TEAM_PANEL_TABS[i]!;
    const active = state.tab === tab.id;
    const hovered = state.hoveredTab === tab.id;
    const suffix = tab.id === "routes"
      ? ` (${state.snapshot.routes.length})`
      : tab.id === "profiles"
        ? ` (${state.snapshot.profiles.length})`
        : "";
    const plain = active ? `[${tab.label}${suffix}]` : `${tab.label}${suffix}`;
    const w = measureVisibleWidth(plain);
    const styled = active
      ? theme.bold(theme.fg("accent", plain))
      : hovered
        ? theme.fg("text", plain)
        : theme.fg("dim", plain);
    parts.push(styled);
    if (x < width) tabHits.push({ row: rowIndex, startX: x, endX: Math.min(width, x + w), value: tab.id });
    x += w;
  }
  const left = `  ${parts.join("")}`;
  const savePlain = `Save: ${sanitizeTerminalInlineText(state.snapshot.saveTargetLabel)} [s]`;
  const right = `${theme.fg("dim", "Save: ")}${theme.fg("accent", sanitizeTerminalInlineText(state.snapshot.saveTargetLabel))} ${theme.fg("dim", "[s]")} `;
  if (width >= 76) {
    const rightW = measureVisibleWidth(savePlain) + 1;
    const startX = Math.max(x + 2, width - rightW);
    return {
      line: clamp(alignRow(left, right, width), width),
      tabHits,
      saveTargetHit: { row: rowIndex, startX, endX: width, value: "save_target" },
    };
  }
  return { line: clamp(left, width), tabHits };
}

function formatRoleModelColumn(row: TeamRoleDisplayRow, width: number, theme: FooterThemeAdapter): string {
  if (!row.modelRef) return theme.fg("dim", "(unset)");
  const base = width >= 96 ? sanitizeTerminalInlineText(row.modelRef) : shortModelName(row.modelRef);
  if (row.isRoute) {
    const resolvedPart =
      width >= 88 && row.resolvedPrimaryRef
        ? ` ${theme.fg("dim", "→")} ${theme.fg("muted", shortModelName(row.resolvedPrimaryRef))}`
        : "";
    const effortPart = row.effort && width >= 100 ? theme.fg("dim", ` · ${row.effort}`) : "";
    return `${theme.fg("accent", base)}${resolvedPart}${effortPart}`;
  }
  const effortPart = row.effort ? ` ${theme.fg("dim", "·")} ${theme.fg("warning", row.effort)}` : "";
  const modelColor = row.healthError ? "error" : row.isExplicit ? "text" : "muted";
  return `${theme.fg(modelColor, base)}${effortPart}`;
}

function renderTeamRoleRow(
  row: TeamRoleDisplayRow,
  focused: boolean,
  width: number,
  theme: FooterThemeAdapter,
): string {
  const cursor = focused ? theme.bold(theme.fg("accent", "›")) : " ";
  const dot = row.healthError
    ? theme.fg("error", "✗")
    : row.isExplicit
      ? theme.fg("success", "●")
      : theme.fg("dim", "◦");
  const labelText = width >= 72 ? row.label : row.shortLabel;
  const paddedLabel = width >= 72 ? labelText.padEnd(17) : labelText.padEnd(11);
  const labelStyled = focused ? theme.bold(theme.fg("accent", paddedLabel)) : theme.fg("text", paddedLabel);
  const modelCol = formatRoleModelColumn(row, width, theme);
  const left = ` ${cursor} ${dot} ${labelStyled} ${modelCol}`;
  if (width < 60) return clamp(left, width);
  const tagPart = row.statusTag ? ` ${theme.fg(row.statusTag === "[active]" ? "success" : "muted", row.statusTag)}` : "";
  const right = `${theme.fg("dim", sanitizeTerminalInlineText(row.sourceLabel))}${tagPart} `;
  return clamp(alignRow(left, right, width), width);
}

type BodyEntry = TeamBodyEntry;
type BodyEntriesResult = TeamBodyEntriesResult;

function buildTeamTabEntries(state: TeamPanelState, width: number, theme: FooterThemeAdapter): BodyEntriesResult {
  const entries: BodyEntry[] = [];
  let focusedLineIndex = 0;
  let lastSection: TeamRowSection | null = null;
  const sectionTitles = width >= 76 ? SECTION_TITLES : COMPACT_SECTION_TITLES;
  for (let i = 0; i < state.snapshot.rows.length; i += 1) {
    const row = state.snapshot.rows[i]!;
    if (row.section !== lastSection) {
      if (lastSection !== null) entries.push({ line: "" });
      entries.push({ line: clamp(`  ${theme.fg("dim", sectionTitles[row.section])}`, width) });
      lastSection = row.section;
    }
    if (i === state.teamIndex) focusedLineIndex = entries.length;
    entries.push({ line: renderTeamRoleRow(row, i === state.teamIndex, width, theme), interactiveRowIndex: i });
  }
  if (!state.snapshot.hasAnyExplicitSubRole && width >= 64) {
    entries.push({ line: "" });
    entries.push({ line: clamp(`  ${theme.fg("dim", "Tip: All roles inherit Leader. Press Enter on Worker or Work Review to specialize.")}`, width) });
  }
  return { entries, focusedLineIndex };
}

function describeAdvancedRow(state: TeamPanelState, id: TeamAdvancedRowId, theme: FooterThemeAdapter): { label: string; value: string; desc: string } {
  const s = state.snapshot;
  if (id === "advisorEnabled") {
    return {
      label: "Advisor Auto-Gate",
      value: s.advisorEnabled ? theme.fg("success", "enabled (auto-active when current ≠ advisor)") : theme.fg("dim", "disabled globally"),
      desc: "When enabled, Advisor stays silent on Leader and wakes automatically on Worker or cross-provider setups.",
    };
  }
  if (id === "advisorMaxCalls") {
    return {
      label: "Advisor Calls / Turn",
      value: theme.fg("accent", `${s.advisorMaxCalls}`),
      desc: "Maximum autonomous advisor tool consultations allowed per user turn (1–5). Use ←/→ to adjust.",
    };
  }
  if (id === "advisorMaxContext") {
    return {
      label: "Advisor Context Cap",
      value: theme.fg("accent", `${Math.round(s.advisorMaxContext / 1000)}k chars`),
      desc: "Outbound transcript budget sent to Advisor (clamped to advisor context window). Use ←/→ to adjust.",
    };
  }
  if (id === "planHandoff") {
    return {
      label: "/plan Approve Handoff",
      value: s.planHandoff === "compact"
        ? theme.fg("success", "compact (fresh worker context · best KV cache)")
        : theme.fg("accent", "keep (preserve full planning transcript)"),
      desc: "Default handoff mode when /plan approve switches main session to Worker (override per-plan with Y).",
    };
  }
  if (id === "promptSuggestionModel") {
    return {
      label: "Suggestion Override",
      value: s.promptSuggestionModel
        ? theme.fg("text", sanitizeTerminalInlineText(s.promptSuggestionModel))
        : theme.fg("dim", s.fastModelRef ? `← Fast (${shortModelName(s.fastModelRef)})` : "session model"),
      desc: "Optional model override solely for ghost-text prompt suggestions (defaults to Team Fast). Press c to inherit.",
    };
  }
  if (id === "voicePolishModel") {
    return {
      label: "Voice Polish Override",
      value: s.voicePolishModel
        ? theme.fg("text", sanitizeTerminalInlineText(s.voicePolishModel))
        : theme.fg("dim", s.fastModelRef ? `← Fast (${shortModelName(s.fastModelRef)})` : "session model"),
      desc: "Optional model override solely for /polish semantic cleanup (defaults to Team Fast). Press c to inherit.",
    };
  }
  return {
    label: "Custom Agent Cards",
    value: theme.fg(
      "muted",
      s.customCardsSummary.length > 0
        ? s.customCardsSummary.map((c) => sanitizeTerminalInlineText(c)).join(" · ")
        : "(none — using built-in team roles)",
    ),
    desc: "Mounted custom agent cards and role bindings. Manage per-card capabilities and runs in /agents.",
  };
}

function buildAdvancedTabEntries(state: TeamPanelState, width: number, theme: FooterThemeAdapter): BodyEntriesResult {
  const entries: BodyEntry[] = [];
  let focusedLineIndex = 0;
  for (let i = 0; i < TEAM_ADVANCED_ROWS.length; i += 1) {
    const id = TEAM_ADVANCED_ROWS[i]!;
    const focused = i === state.advancedIndex;
    if (focused) focusedLineIndex = entries.length;
    const cursor = focused ? theme.bold(theme.fg("accent", "›")) : " ";
    const { label, value } = describeAdvancedRow(state, id, theme);
    const labelStyled = focused ? theme.bold(theme.fg("accent", label.padEnd(22))) : theme.fg("text", label.padEnd(22));
    entries.push({ line: clamp(` ${cursor} ${labelStyled} ${value}`, width), interactiveRowIndex: i });
  }
  return { entries, focusedLineIndex };
}

function sliceScrollableBodyLines(args: {
  readonly body: BodyEntriesResult;
  readonly bodyBudget: number;
  readonly width: number;
  readonly theme: FooterThemeAdapter;
  readonly baseRow: number;
  readonly rowMap: Map<number, number>;
}): string[] {
  const { body, bodyBudget, width, theme, baseRow, rowMap } = args;
  const out: string[] = [];
  const win = computeBoundedListWindow(body.entries.length, body.focusedLineIndex, bodyBudget);
  if (win.start > 0) {
    out.push(clamp(`  ${theme.fg("dim", `… ${win.start} more above`)}`, width));
  }
  for (let i = win.start; i < win.end; i += 1) {
    const entry = body.entries[i]!;
    if (entry.interactiveRowIndex !== undefined) rowMap.set(baseRow + out.length, entry.interactiveRowIndex);
    out.push(entry.line);
  }
  if (win.end < body.entries.length) {
    out.push(clamp(`  ${theme.fg("dim", `… ${body.entries.length - win.end} more below`)}`, width));
  }
  return out;
}

function renderActiveTabExplainer(state: TeamPanelState, width: number, theme: FooterThemeAdapter): string {
  if (state.tab === "team") {
    const row = state.snapshot.rows[state.teamIndex];
    if (!row) return "";
    if (row.healthError) return clamp(`  ${theme.fg("error", `✗ ${sanitizeTerminalInlineText(row.healthError)}`)}`, width);
    return clamp(`  ${theme.fg("muted", `▸ ${row.label}: ${sanitizeTerminalInlineText(row.description)}`)}`, width);
  }
  if (state.tab === "profiles") return renderProfilesTabExplainer(state, width, theme);
  if (state.tab === "routes") {
    const item = state.snapshot.routes[state.routesIndex];
    if (!item) return clamp(`  ${theme.fg("muted", "▸ Create a reusable smart route strategy (HA failover or 2-tier economy/primary).")}`, width);
    if (item.healthError) return clamp(`  ${theme.fg("error", `✗ ${sanitizeTerminalInlineText(item.healthError)}`)}`, width);
    const fb = item.route.fallback.length > 0
      ? ` · fallback: ${item.route.fallback.map((f) => sanitizeTerminalInlineText(f)).join(" → ")}`
      : "";
    return clamp(`  ${theme.fg("muted", `▸ tea/${sanitizeTerminalInlineText(item.route.id)}: primary ${sanitizeTerminalInlineText(item.route.primary.model)}${fb}`)}`, width);
  }
  const advId = TEAM_ADVANCED_ROWS[state.advancedIndex];
  return advId ? clamp(`  ${theme.fg("muted", `▸ ${describeAdvancedRow(state, advId, theme).desc}`)}`, width) : "";
}

function renderContextualExplainer(state: TeamPanelState, width: number, theme: FooterThemeAdapter): string {
  if (state.routeEditor?.error) {
    return clamp(`  ${theme.fg("error", `! ${sanitizeTerminalInlineText(state.routeEditor.error)}`)}`, width);
  }
  if (state.profileEditor) return renderProfileEditorExplainer(state.profileEditor, width, theme);
  if (state.banner) {
    const prefix = state.banner.level === "info" ? "✓" : "!";
    const color = state.banner.level === "info" ? "success" : state.banner.level;
    return clamp(`  ${theme.fg(color, `${prefix} ${sanitizeTerminalInlineText(state.banner.text)}`)}`, width);
  }
  if (state.routeEditor) {
    const tip = state.routeEditor.editingTextField
      ? "Type value and press Enter to confirm, or Esc to cancel."
      : "Routes can be HA-only (leave Economy empty) or 2-tier cost-routing. Press Ctrl+S to save.";
    return clamp(`  ${theme.fg("dim", `▸ ${tip}`)}`, width);
  }
  return renderActiveTabExplainer(state, width, theme);
}

function buildActionHints(state: TeamPanelState): ActionHintItem[] {
  if (state.routeEditor) {
    return [
      { key: "Enter", label: "edit/pick", priority: "primary" },
      { key: "←/→", label: "effort/sticky", priority: "secondary" },
      { key: "c", label: "clear", priority: "secondary" },
      { key: "Ctrl+S", label: "save", priority: "primary" },
      { key: "Esc", label: "back", priority: "primary" },
    ];
  }
  if (state.profileEditor) {
    return [
      { key: "Enter", label: "edit/create", priority: "primary" },
      { key: "←/→", label: "copy from", priority: "secondary" },
      { key: "Ctrl+S", label: "create", priority: "primary" },
      { key: "Esc", label: "back", priority: "primary" },
    ];
  }
  if (state.tab === "team") {
    const row = state.snapshot.rows[state.teamIndex];
    return [
      { key: "Enter", label: "pick model/route", compactKey: "Enter", priority: "primary" },
      ...(row?.role === "advisor" ? [{ key: "Space", label: "on/off", priority: "primary" as const }] : []),
      { key: "←/→", label: "effort", priority: "secondary" },
      { key: "c", label: "inherit", priority: "secondary" },
      { key: "t", label: "switch team", priority: "secondary" },
      { key: "s", label: "save scope", priority: "optional" },
      { key: "Tab", label: "tab", priority: "secondary" },
      { key: "Esc", label: "close", priority: "primary" },
    ];
  }
  if (state.tab === "profiles") {
    return [
      { key: "Enter", label: "use in session", compactKey: "Enter", priority: "primary" },
      { key: "n", label: "new", priority: "secondary" },
      { key: "d", label: "duplicate", priority: "optional" },
      { key: "D", label: "set default", priority: "secondary" },
      { key: "x", label: "delete", priority: "optional" },
      { key: "r", label: "reset", priority: "optional" },
      { key: "Tab", label: "tab", priority: "secondary" },
      { key: "Esc", label: "close", priority: "primary" },
    ];
  }
  if (state.tab === "routes") {
    return [
      { key: "Enter", label: "edit/new", priority: "primary" },
      { key: "n", label: "new", priority: "secondary" },
      { key: "d", label: "delete", priority: "secondary" },
      { key: "s", label: "save scope", priority: "optional" },
      { key: "Tab", label: "tab", priority: "secondary" },
      { key: "Esc", label: "close", priority: "primary" },
    ];
  }
  return [
    { key: "Enter/←→", compactKey: "Enter", label: "change", priority: "primary" },
    { key: "c", label: "inherit", priority: "secondary" },
    { key: "s", label: "save scope", priority: "optional" },
    { key: "Tab", label: "tab", priority: "secondary" },
    { key: "Esc", label: "close", priority: "primary" },
  ];
}

export function renderTeamPanel(
  state: TeamPanelState,
  width: number,
  theme: FooterThemeAdapter,
  options?: TeamPanelRenderOptions,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const compactChrome = options?.terminalRows !== undefined && options.terminalRows <= 18;
  const rowMap = new Map<number, number>();
  const lines: string[] = [
    renderPanelDivider("Team Configuration", safeWidth, theme),
    renderStatusHeaderLine(state, safeWidth, theme),
  ];

  const tabBar = renderTabsBar(state, safeWidth, theme, lines.length);
  lines.push(tabBar.line);
  if (!compactChrome) lines.push("");

  const explainer = renderContextualExplainer(state, safeWidth, theme);
  const chromeRows = lines.length + (compactChrome ? 0 : 1) + (explainer ? 1 : 0) + 2;
  const bodyBudget = resolveAdaptivePanelViewport({
    terminalRows: options?.terminalRows,
    chromeRows,
    ratio: 0.7,
    minRows: 4,
    maxRows: 24,
    defaultRows: 24,
  });

  const body = state.routeEditor
    ? buildRouteEditorEntries(state.routeEditor, safeWidth, theme)
    : state.profileEditor
      ? buildProfileEditorEntries(state.profileEditor, safeWidth, theme)
      : state.tab === "team"
        ? buildTeamTabEntries(state, safeWidth, theme)
        : state.tab === "profiles"
          ? buildProfilesTabEntries(state, safeWidth, theme)
          : state.tab === "routes"
            ? buildRoutesTabEntries(state, safeWidth, theme)
            : buildAdvancedTabEntries(state, safeWidth, theme);
  lines.push(...sliceScrollableBodyLines({ body, bodyBudget, width: safeWidth, theme, baseRow: lines.length, rowMap }));

  if (!compactChrome) lines.push("");
  if (explainer) lines.push(explainer);
  lines.push(renderFittedActionHints(buildActionHints(state), safeWidth, theme));
  lines.push(renderPanelBottomRule(safeWidth, theme));

  options?.onHitMap?.({
    tabHits: tabBar.tabHits,
    rowMap,
    ...(tabBar.saveTargetHit ? { saveTargetHit: tabBar.saveTargetHit } : {}),
  });
  return lines;
}
