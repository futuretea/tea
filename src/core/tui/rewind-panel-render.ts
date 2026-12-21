import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { type FooterThemeAdapter, measureVisibleWidth, truncateAnsiToWidth } from "../tui-footer.js";
import { formatActionHintItems } from "./action-hint.js";
import type { RewindCandidate } from "./rewind-checkpoint-index.js";
import type { RewindActionOption, RewindPanelState } from "./rewind-panel-state.js";

const MAX_VISIBLE_CHECKPOINTS = 8;

function clamp(line: string, width: number): string {
  return measureVisibleWidth(line) <= width ? line : truncateAnsiToWidth(line, width, "");
}

function renderDivider(title: string, width: number, theme: FooterThemeAdapter, tone: "accent" | "warning"): string {
  const left = ` ${theme.fg("dim", "╌")} ${theme.bold(theme.fg(tone, title))} `;
  const fillCount = Math.max(0, width - measureVisibleWidth(left));
  return clamp(`${left}${theme.fg("borderMuted", "─".repeat(fillCount))}`, width);
}

function renderBottomRule(width: number, theme: FooterThemeAdapter): string {
  return clamp(` ${theme.fg("borderMuted", "╌".repeat(Math.max(0, width - 2)))}`, width);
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

function computeWindow(total: number, cursor: number, maxVisible: number): { start: number; end: number } {
  if (total <= maxVisible) return { start: 0, end: total };
  const half = Math.floor(maxVisible / 2);
  const start = Math.max(0, Math.min(cursor - half, total - maxVisible));
  return { start, end: Math.min(total, start + maxVisible) };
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

function renderCheckpointListPhase(state: RewindPanelState, width: number, theme: FooterThemeAdapter): string[] {
  const snap = state.snapshot;
  const lines: string[] = [renderDivider("Rewind · Choose a checkpoint", width, theme, "accent")];
  if (!snap.isGitRepo) {
    lines.push(clamp(`  ${theme.fg("muted", "Not a Git repository — conversation rewind only.")}`, width));
  } else if (snap.readonlyActive) {
    lines.push(clamp(`  ${theme.fg("warning", "Read-only mode is ON — code restoration is disabled.")}`, width));
  }
  if (snap.candidates.length === 0) {
    lines.push(clamp(`  ${theme.fg("muted", "No previous turns in this session yet.")}`, width), "");
    lines.push(clamp(`  ${formatActionHintItems([{ key: "Esc", label: "close" }], theme)}`, width));
    lines.push(renderBottomRule(width, theme));
    return lines;
  }

  const win = computeWindow(snap.candidates.length, snap.checkpointIndex, MAX_VISIBLE_CHECKPOINTS);
  if (win.start > 0) lines.push(clamp(`  ${theme.fg("dim", `… ${win.start} newer above`)}`, width));
  for (let i = win.start; i < win.end; i += 1) {
    lines.push(renderCheckpointRow(snap.candidates[i]!, i, i === snap.checkpointIndex, width, theme));
  }
  if (win.end < snap.candidates.length) {
    lines.push(clamp(`  ${theme.fg("dim", `… ${snap.candidates.length - win.end} older below`)}`, width));
  }

  const maxKey = Math.min(9, snap.candidates.length);
  lines.push("");
  lines.push(
    clamp(
      `  ${formatActionHintItems(
        [
          { key: "↑↓", label: "move" },
          { key: `1-${maxKey}`, label: "pick" },
          { key: "Enter", label: "choose" },
          { key: "Esc", label: "cancel" },
        ],
        theme,
      )}`,
      width,
    ),
  );
  lines.push(renderBottomRule(width, theme));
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

function renderActionPhase(state: RewindPanelState, width: number, theme: FooterThemeAdapter): string[] {
  const snap = state.snapshot;
  const candidate = snap.selectedCandidate;
  if (!candidate) return renderCheckpointListPhase(state, width, theme);

  const lines: string[] = [renderDivider("Rewind · Choose action", width, theme, "accent")];
  const headerPrefix = candidate.kind === "undo" ? "↩ " : candidate.turnNumber ? `#${candidate.turnNumber} ` : "";
  for (const wrapped of wrapTextWithAnsi(theme.bold(theme.fg("text", `${headerPrefix}${candidate.displayPrompt}`)), Math.max(12, width - 4))) {
    lines.push(clamp(`  ${wrapped}`, width));
  }
  lines.push(clamp(`  ${formatDiffBadge(candidate, theme)}`, width));
  if (candidate.headChanged) {
    lines.push(clamp(`  ${theme.fg("warning", "Note: Git HEAD changed since this turn; HEAD stays untouched (files restore as unstaged).")}`, width));
  }
  if (snap.readonlyActive && candidate.snapshot) {
    lines.push(clamp(`  ${theme.fg("warning", "Read-only mode is ON — file restore is disabled.")}`, width));
  }
  lines.push("");

  for (let i = 0; i < snap.actions.length; i += 1) {
    lines.push(...renderActionRow(snap.actions[i]!, i, i === snap.actionIndex, width, theme));
  }

  const enabledCount = snap.actions.filter((a) => a.enabled).length;
  lines.push("");
  lines.push(
    clamp(
      `  ${formatActionHintItems(
        enabledCount > 0
          ? [
              ...(enabledCount > 1 ? [{ key: "↑↓", label: "move" }] : []),
              { key: `1-${snap.actions.length}`, label: "run" },
              { key: "Enter", label: "confirm" },
              { key: "Esc", label: "back" },
            ]
          : [{ key: "Esc", label: "back" }],
        theme,
      )}`,
      width,
    ),
  );
  lines.push(renderBottomRule(width, theme));
  return lines;
}

export function renderRewindPanel(state: RewindPanelState, width: number, theme: FooterThemeAdapter): string[] {
  const safeWidth = Math.max(0, Math.floor(width));
  if (safeWidth === 0) return [];
  return state.snapshot.phase === "select_checkpoint"
    ? renderCheckpointListPhase(state, safeWidth, theme)
    : renderActionPhase(state, safeWidth, theme);
}
