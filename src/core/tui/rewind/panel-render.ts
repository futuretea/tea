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
import type { RewindActionOption, RewindPanelState } from "./panel-state.js";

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
  const prefixPlain = ` ${activeFocus ? "›" : " "} ${index + 1}  `;
  const prefixStyled = activeFocus ? theme.bold(theme.fg("accent", prefixPlain)) : theme.fg("dim", prefixPlain);
  const labelText = action.enabled
    ? activeFocus
      ? theme.bold(theme.fg("accent", action.label))
      : theme.fg("text", action.label)
    : theme.fg("dim", action.label);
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

function renderActionPhase(
  state: RewindPanelState,
  width: number,
  theme: FooterThemeAdapter,
  options?: RewindPanelRenderOptions,
): string[] {
  const snap = state.snapshot;
  const candidate = snap.selectedCandidate;
  if (!candidate) return renderCheckpointListPhase(state, width, theme, options);

  const lines: string[] = [
    renderPanelDivider("Rewind · Choose action", width, theme, "accent"),
    ...formatBoundedActionPromptLines(candidate, width, theme),
    clamp(`  ${formatDiffBadge(candidate, theme)}`, width),
  ];
  if (candidate.headChanged) {
    lines.push(clamp(`  ${theme.fg("warning", "Note: Git HEAD changed since this turn; HEAD stays untouched (files restore as unstaged).")}`, width));
  }
  if (snap.readonlyActive && candidate.snapshot) {
    const roMsg =
      snap.readonlyReason === "plan"
        ? "Plan read-only mode is active — file restore is disabled."
        : "Read-only mode is ON — file restore is disabled.";
    lines.push(clamp(`  ${theme.fg("warning", roMsg)}`, width));
  }
  lines.push("");

  const actionRowMap = new Map<number, number>();
  for (let i = 0; i < snap.actions.length; i += 1) {
    const action = snap.actions[i]!;
    const startLen = lines.length;
    lines.push(...renderActionRow(action, i, i === snap.actionIndex, width, theme));
    if (action.enabled) {
      for (let r = startLen; r < lines.length; r += 1) actionRowMap.set(r, i);
    }
  }
  options?.onHitMap?.({ checkpointRowMap: new Map(), actionRowMap });

  const enabledCount = snap.actions.filter((a) => a.enabled).length;
  lines.push("");
  lines.push(
    renderFittedActionHints(
      enabledCount > 0
        ? [
            ...(enabledCount > 1 ? [{ key: "↑↓", label: "move", priority: "optional" as const }] : []),
            { key: `1-${snap.actions.length}`, label: "run", priority: "secondary" },
            { key: "Enter", label: "confirm", priority: "primary" },
            { key: "Esc", label: "back", priority: "primary" },
          ]
        : [{ key: "Esc", label: "back", priority: "primary" }],
      width,
      theme,
    ),
  );
  lines.push(renderPanelBottomRule(width, theme));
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
