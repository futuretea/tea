import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { type FooterThemeAdapter, measureVisibleWidth, truncateAnsiToWidth } from "../tui-primitives.js";
import {
  computeBoundedListWindow,
  renderFittedActionHints,
  renderPanelBottomRule,
  renderPanelDivider,
  resolveAdaptivePanelViewport,
} from "../action-hint.js";
import type { RewindCandidate } from "./checkpoint-index.js";
import type { RewindActionOption, RewindPanelSnapshot, RewindPanelState } from "./panel-state.js";

const MAX_VISIBLE_CHECKPOINTS = 8;

export interface RewindPanelHitMap {
  readonly checkpointRowMap: ReadonlyMap<number, number>;
  readonly actionRowMap: ReadonlyMap<number, number>;
}

export interface RewindPanelRenderOptions {
  readonly terminalRows?: number;
  readonly windowStart?: number;
  readonly onWindowStart?: (start: number) => void;
  readonly onHitMap?: (map: RewindPanelHitMap) => void;
}

function clamp(line: string, width: number): string {
  return measureVisibleWidth(line) <= width ? line : truncateAnsiToWidth(line, width, "");
}

function formatClock(timestamp: number | undefined): string {
  if (!timestamp) return "     ";
  const d = new Date(timestamp);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function formatDiffBadge(candidate: RewindCandidate, theme: FooterThemeAdapter): string {
  if (!candidate.snapshot) return theme.fg("dim", "conversation only");
  const stats = candidate.diffStats;
  if (!stats) return theme.fg("dim", "snapshot ready");
  if (stats.filesChanged === 0) return theme.fg("dim", "no code changes");
  const files = stats.filesChanged === 1 ? "1 file" : `${stats.filesChanged} files`;
  return `${theme.fg("success", `+${stats.insertions}`)} ${theme.fg("error", `-${stats.deletions}`)} ${theme.fg("dim", `· ${files}`)}`;
}

function renderCheckpointRow(
  candidate: RewindCandidate,
  index: number,
  focused: boolean,
  width: number,
  theme: FooterThemeAdapter,
): string {
  const num = index < 9 ? `${index + 1}` : "·";
  const cursor = focused ? theme.bold(theme.fg("accent", "›")) : " ";
  const numStyled = focused ? theme.bold(theme.fg("accent", num)) : theme.fg("dim", num);
  const prefix = ` ${cursor} ${numStyled}  ${theme.fg("dim", formatClock(candidate.timestamp))}  `;
  const badge = formatDiffBadge(candidate, theme);
  const badgeWidth = measureVisibleWidth(badge);
  const prefixWidth = measureVisibleWidth(prefix);
  const labelRaw = candidate.kind === "undo" ? `↩ ${candidate.displayPrompt}` : candidate.displayPrompt;

  if (width - prefixWidth - badgeWidth - 2 < 14) {
    const label = truncateAnsiToWidth(labelRaw, Math.max(8, width - prefixWidth), "…");
    const styled = focused ? theme.bold(theme.fg("accent", label)) : theme.fg("text", label);
    return clamp(`${prefix}${styled}`, width);
  }
  const label = truncateAnsiToWidth(labelRaw, Math.max(10, width - prefixWidth - badgeWidth - 2), "…");
  const styled = focused ? theme.bold(theme.fg("accent", label)) : theme.fg("text", label);
  const pad = " ".repeat(Math.max(2, width - prefixWidth - measureVisibleWidth(label) - badgeWidth));
  return clamp(`${prefix}${styled}${pad}${badge}`, width);
}

function renderCheckpointListPhase(
  state: RewindPanelState,
  width: number,
  theme: FooterThemeAdapter,
  options?: RewindPanelRenderOptions,
): string[] {
  const snap = state.snapshot;
  const lines: string[] = [renderPanelDivider("Rewind · Choose a checkpoint", width, theme, "accent")];
  if (!snap.isGitRepo) {
    lines.push(clamp(`  ${theme.fg("muted", "Not a Git repository — conversation rewind only.")}`, width));
  } else if (snap.readonlyActive) {
    const notice = snap.readonlyReason === "plan"
      ? "Plan read-only mode is active — code restoration is disabled."
      : "Read-only mode is ON — code restoration is disabled.";
    lines.push(clamp(`  ${theme.fg("warning", notice)}`, width));
  }
  lines.push("");
  const checkpointRowMap = new Map<number, number>();
  if (snap.candidates.length === 0) {
    options?.onHitMap?.({ checkpointRowMap, actionRowMap: new Map() });
    lines.push(clamp(`  ${theme.fg("muted", "No previous turns in this session yet.")}`, width), "");
    lines.push(renderFittedActionHints([{ key: "Esc", label: "close", priority: "primary" }], width, theme));
    lines.push(renderPanelBottomRule(width, theme));
    return lines;
  }

  const maxVisible = resolveAdaptivePanelViewport({
    terminalRows: options?.terminalRows,
    chromeRows: lines.length + 3,
    ratio: 0.52,
    minRows: 4,
    maxRows: 18,
    defaultRows: MAX_VISIBLE_CHECKPOINTS,
  });
  state.setListViewportRows(maxVisible);
  const win = computeBoundedListWindow(snap.candidates.length, snap.checkpointIndex, maxVisible, options?.windowStart);
  options?.onWindowStart?.(win.start);
  if (win.start > 0) lines.push(clamp(`  ${theme.fg("dim", `… ${win.start} newer above`)}`, width));
  for (let i = win.start; i < win.end; i += 1) {
    checkpointRowMap.set(lines.length, i);
    lines.push(renderCheckpointRow(snap.candidates[i]!, i, i === snap.checkpointIndex, width, theme));
  }
  if (win.end < snap.candidates.length) {
    lines.push(clamp(`  ${theme.fg("dim", `… ${snap.candidates.length - win.end} older below`)}`, width));
  }
  options?.onHitMap?.({ checkpointRowMap, actionRowMap: new Map() });

  const maxKey = Math.min(9, snap.candidates.length);
  lines.push("");
  lines.push(
    renderFittedActionHints(
      [
        { key: "↑↓", label: "move", priority: "optional" },
        { key: `1-${maxKey}`, label: "pick", priority: "secondary" },
        { key: "Enter", label: "choose", priority: "primary" },
        { key: "Esc", label: "cancel", priority: "primary" },
      ],
      width,
      theme,
    ),
  );
  lines.push(renderPanelBottomRule(width, theme));
  return lines;
}

function renderActionRow(
  action: RewindActionOption,
  index: number,
  focused: boolean,
  width: number,
  theme: FooterThemeAdapter,
): string[] {
  const activeFocus = focused && action.enabled;
  const prefixPlain = ` ${activeFocus ? "›" : action.enabled ? " " : "×"} ${index + 1}  `;
  const prefixStyled = activeFocus ? theme.bold(theme.fg("accent", prefixPlain)) : theme.fg("dim", prefixPlain);
  const labelText = activeFocus
    ? theme.bold(theme.fg("accent", action.label))
    : theme.fg(action.enabled ? "text" : "dim", action.label);
  const detail = action.enabled ? action.description : action.disabledReason ?? "unavailable";
  const indent = " ".repeat(measureVisibleWidth(prefixPlain));
  const out = [clamp(`${prefixStyled}${labelText}`, width)];
  for (const wrapped of wrapTextWithAnsi(theme.fg(action.enabled ? "muted" : "dim", detail), Math.max(10, width - indent.length))) {
    out.push(clamp(`${indent}${wrapped}`, width));
  }
  return out;
}

const MAX_ACTION_PROMPT_LINES = 3;

function formatBoundedActionPromptLines(candidate: RewindCandidate, width: number, theme: FooterThemeAdapter): string[] {
  const headerPrefix = candidate.kind === "undo" ? "↩ " : candidate.turnNumber ? `#${candidate.turnNumber} ` : "";
  const bodyWidth = Math.max(12, width - 4);
  const wrapped = wrapTextWithAnsi(theme.bold(theme.fg("text", `${headerPrefix}${candidate.displayPrompt}`)), bodyWidth);
  const bounded = wrapped.slice(0, MAX_ACTION_PROMPT_LINES);
  if (wrapped.length > MAX_ACTION_PROMPT_LINES) {
    bounded[MAX_ACTION_PROMPT_LINES - 1] = truncateAnsiToWidth(`${bounded[MAX_ACTION_PROMPT_LINES - 1] ?? ""}…`, bodyWidth, "…");
  }
  return bounded.map((line) => clamp(`  ${line}`, width));
}

function actionWarnings(snap: RewindPanelSnapshot, width: number, theme: FooterThemeAdapter): string[] {
  const warnings: string[] = [];
  if (snap.selectedCandidate?.headChanged) {
    warnings.push("HEAD changed; files restore unstaged without moving HEAD.");
  }
  if (snap.readonlyActive && snap.selectedCandidate?.snapshot) {
    const mode = snap.readonlyReason === "plan" ? "Plan" : "Read-only";
    warnings.push(`${mode}: file restore disabled`);
  }
  return warnings.map((msg) => clamp(`  ${theme.fg("warning", msg)}`, width));
}

function actionHints(snap: RewindPanelSnapshot, width: number, theme: FooterThemeAdapter): string {
  const enabledCount = snap.actions.filter((a) => a.enabled).length;
  const back = { key: "Esc", label: "back" };
  if (!enabledCount) return renderFittedActionHints([back], width, theme);
  return renderFittedActionHints([
    ...(enabledCount > 1 ? [{ key: "↑↓", label: "move", priority: "optional" as const }] : []),
    { key: `1-${snap.actions.length}`, label: "run", priority: "secondary" },
    { key: "Enter", label: "confirm" },
    back,
  ], width, theme);
}

function actionHeader(
  candidate: RewindCandidate,
  prompt: string[],
  warnings: string[],
  budget: number,
  width: number,
  theme: FooterThemeAdapter,
): string[] {
  const room = budget - warnings.length;
  if (room <= 0) return warnings.slice(0, Math.max(0, budget));
  const lines: string[] = [];
  if (room >= 3) lines.push(renderPanelDivider("Rewind · Choose action", width, theme));
  if (room >= 2) {
    // Keep the header and footer rules and both spacers before expanding the prompt.
    if (prompt.length === 1 || room >= prompt.length + 5) lines.push(...prompt);
    else lines.push(truncateAnsiToWidth(`${prompt[0] ?? ""}…`, width));
  }
  lines.push(clamp(`  ${formatDiffBadge(candidate, theme)}`, width), ...warnings);
  return lines;
}

function renderActionPhase(
  state: RewindPanelState,
  width: number,
  theme: FooterThemeAdapter,
  options?: RewindPanelRenderOptions,
): string[] {
  const snap = state.snapshot;
  const candidate = snap.selectedCandidate;
  if (!candidate) return renderCheckpointListPhase(state, width, theme, options);

  const prompt = formatBoundedActionPromptLines(candidate, width, theme);
  const warnings = actionWarnings(snap, width, theme);
  const groups = snap.actions.map((action, i) => renderActionRow(action, i, i === snap.actionIndex, width, theme));
  const expandedRows = groups.reduce((n, rows) => n + rows.length, 0);
  const fullRows = expandedRows + prompt.length + warnings.length + 6;
  const limit = resolveAdaptivePanelViewport({
    terminalRows: options?.terminalRows, chromeRows: 0, ratio: 1, minRows: 1, maxRows: fullRows, defaultRows: fullRows,
  });
  // Compact all actions together so hovering cannot shift another action under the pointer.
  const compact = fullRows > limit;
  const focusOnly = limit < warnings.length + groups.length + 1;
  const actionRows = focusOnly ? 1 : compact ? groups.length : expandedRows;
  const headerBudget = limit - actionRows - 1; // reserve the hint line
  const lines = actionHeader(candidate, prompt, warnings, headerBudget, width, theme);
  const spare = headerBudget - lines.length;
  if (spare >= 3) lines.push("");
  const actionRowMap = new Map<number, number>();
  for (const [i, rows] of groups.entries()) {
    if (focusOnly && i !== snap.actionIndex) continue;
    for (const line of compact ? rows.slice(0, 1) : rows) {
      if (snap.actions[i]!.enabled) actionRowMap.set(lines.length, i);
      lines.push(line);
    }
  }
  options?.onHitMap?.({ checkpointRowMap: new Map(), actionRowMap });
  if (spare >= 2) lines.push("");
  if (lines.length < limit) lines.push(actionHints(snap, width, theme));
  if (lines.length < limit) lines.push(renderPanelBottomRule(width, theme));
  return lines;
}

export function renderRewindPanel(
  state: RewindPanelState,
  width: number,
  theme: FooterThemeAdapter,
  options?: RewindPanelRenderOptions,
): string[] {
  const safeWidth = Math.max(0, Math.floor(width));
  if (safeWidth === 0) return [];
  return state.snapshot.phase === "select_checkpoint"
    ? renderCheckpointListPhase(state, safeWidth, theme, options)
    : renderActionPhase(state, safeWidth, theme, options);
}
