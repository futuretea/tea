import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import type { ShakeCacheImpact, ShakeRegion } from "../../guard/shake/types.js";
import {
  type ActionHintItem,
  computeBoundedListWindow,
  renderFittedActionHints,
  renderPanelBottomRule,
  resolveAdaptivePanelViewport,
} from "../action-hint.js";
import { alignRow, alignRowWithDroppableHint } from "../row-layout.js";
import {
  type FooterThemeAdapter,
  type FooterThemeColor,
  formatCompactTokens,
  measureVisibleWidth,
  truncateAnsiToWidth,
} from "../tui-primitives.js";
import type { ContextViewerPanelState, ContextViewerRenderOptions } from "./panel-state.js";
import type { ContextViewerShakeSnapshot } from "./snapshot.js";
import { renderContextTabDivider } from "./usage-render.js";

const DEFAULT_SHAKE_LIST_ROWS = 9;

type ScoredCandidate = ShakeRegion & { readonly score: number };

function clamp(line: string, width: number): string {
  return measureVisibleWidth(line) <= width ? line : truncateAnsiToWidth(line, width, "");
}

function formatCacheBadge(impact: ShakeCacheImpact, theme: FooterThemeAdapter): string {
  if (impact.recommendation === "noop") return theme.fg("dim", "idle");
  if (!impact.prefixWarm) return theme.fg("success", "COLD · free");
  if (impact.recommendation === "worthwhile") {
    return theme.fg("accent", `WARM · ~${impact.breakEvenTurns}t`);
  }
  return theme.fg("warning", `WARM · ~${impact.breakEvenTurns}t!`);
}

function summarizeSelectedCandidates(
  candidates: readonly ScoredCandidate[],
  selectedIds: ReadonlySet<string>,
): { readonly selectedTok: number; readonly deadCount: number } {
  const selectedExchanges = new Set<string>();
  for (const c of candidates) {
    if (c.kind === "toolExchange" && c.toolCallId && selectedIds.has(c.id)) {
      selectedExchanges.add(c.toolCallId);
    }
  }
  let selectedTok = 0;
  let deadCount = 0;
  for (const c of candidates) {
    if (c.deadWeightReason && c.kind !== "toolExchange") deadCount += 1;
    if (!selectedIds.has(c.id)) continue;
    if (c.kind === "toolResult" && c.toolCallId && selectedExchanges.has(c.toolCallId)) continue;
    selectedTok += c.tokens;
  }
  return { selectedTok, deadCount };
}

function renderShakeHeaderLines(
  shake: ContextViewerShakeSnapshot | undefined,
  selectedIds: ReadonlySet<string>,
  statusMessage: string | null,
  width: number,
  theme: FooterThemeAdapter,
): string[] {
  if (!shake) {
    return [clamp(`  ${theme.fg("muted", "Shake scanner unavailable for this view.")}`, width)];
  }
  const candidates = shake.plan.candidates;
  const { selectedTok, deadCount } = summarizeSelectedCandidates(candidates, selectedIds);
  const summaryLeft =
    `  ${theme.bold(theme.fg("text", `Selected ${selectedIds.size}/${candidates.length} · -~${formatCompactTokens(selectedTok)} tok`))}` +
    (deadCount > 0 && width >= 66 ? theme.fg("dim", ` (${deadCount} dead)`) : "");
  const badge = formatCacheBadge(shake.cacheImpact, theme);
  const lines = [alignRowWithDroppableHint(summaryLeft, badge, width)];

  if (statusMessage) {
    lines.push(clamp(`  ${theme.fg("success", sanitizeTerminalInlineText(statusMessage))}`, width));
    return lines;
  }

  const impact = shake.cacheImpact;
  let subline: string;
  if (impact.prefixWarm) {
    const color: FooterThemeColor = impact.recommendation === "cache-expensive" ? "warning" : "muted";
    subline = theme.fg(
      color,
      `Warm cache: invalidates ~${formatCompactTokens(impact.invalidatedPrefixTokens)} tok · break-even ~${impact.breakEvenTurns} turn(s)`,
    );
  } else {
    subline = theme.fg("dim", `${impact.warmReason || "Cold prefix"} · ${shake.plan.protectedCount} protected`);
  }
  const undoNote =
    shake.activeDeltaCount > 0
      ? theme.fg("accent", `${shake.activeDeltaCount} active · u undo`)
      : "";
  lines.push(alignRowWithDroppableHint(`  ${subline}`, undoNote, width));
  return lines;
}

function formatRegionTag(region: ScoredCandidate, theme: FooterThemeAdapter): string {
  if (region.deadWeightReason === "superseded-read") return theme.fg("success", "[superseded]");
  if (region.deadWeightReason === "resolved-error") return theme.fg("success", "[resolved]");
  if (region.deadWeightReason === "redundant-listing") return theme.fg("success", "[redundant]");
  if (region.kind === "thinking") return theme.fg("dim", "[think]");
  if (region.kind === "image") return theme.fg("muted", "[image]");
  if (region.kind === "toolExchange") return theme.fg("accent", "[call+out]");
  if (region.kind === "block") return theme.fg("muted", "[block]");
  if (region.kind === "prose") return theme.fg("muted", "[prose]");
  return theme.fg("accent", "[tool]");
}

function renderShakeCandidateRow(
  region: ScoredCandidate,
  focused: boolean,
  selected: boolean,
  width: number,
  theme: FooterThemeAdapter,
): string {
  const cursor = focused ? theme.bold(theme.fg("accent", "›")) : " ";
  const check = selected ? theme.fg("success", "[✓]") : theme.fg("dim", "[ ]");
  const tag = width >= 54 ? `${formatRegionTag(region, theme)} ` : "";
  const ws = region.workingSetHit ? `${theme.fg("warning", "★")} ` : "";
  const cleanLabel = sanitizeTerminalInlineText(region.label);
  const label = focused ? theme.bold(theme.fg("accent", cleanLabel)) : theme.fg("text", cleanLabel);
  const right = theme.fg(selected ? "text" : "muted", `~${formatCompactTokens(region.tokens)} tok`);
  return clamp(alignRow(` ${cursor} ${check} ${tag}${ws}${label}`, right, width), width);
}

function appendShakeCandidateRows(params: {
  readonly state: ContextViewerPanelState;
  readonly candidates: readonly ScoredCandidate[];
  readonly maxListRows: number;
  readonly width: number;
  readonly theme: FooterThemeAdapter;
  readonly lines: string[];
  readonly rowMap: Map<number, number>;
}): void {
  const { state, candidates, maxListRows, width, theme, lines, rowMap } = params;
  const snap = state.snapshot;
  if (candidates.length === 0) {
    lines.push(clamp(`  ${theme.fg("dim", "No shakeable regions found (protected items & recent turns stay intact).")}`, width));
    return;
  }
  const win = computeBoundedListWindow(candidates.length, snap.shakeIndex, maxListRows, state.getShakeWindowStart());
  state.setShakeWindowStart(win.start);
  if (maxListRows >= 3 && win.start > 0) lines.push(clamp(`  ${theme.fg("dim", `… ${win.start} above`)}`, width));
  for (let i = win.start; i < win.end; i += 1) {
    const c = candidates[i]!;
    rowMap.set(lines.length, i);
    lines.push(renderShakeCandidateRow(c, i === snap.shakeIndex, snap.selectedShakeIds.has(c.id), width, theme));
  }
  if (maxListRows >= 3 && win.end < candidates.length) {
    lines.push(clamp(`  ${theme.fg("dim", `… ${candidates.length - win.end} below`)}`, width));
  }
}

function buildShakeFooterHints(candidateCount: number, selectedCount: number, hasUndo: boolean): ActionHintItem[] {
  const hints: ActionHintItem[] = [];
  if (candidateCount > 0) hints.push({ key: "Space", label: "toggle", priority: "primary" });
  if (selectedCount > 0) hints.push({ key: "Enter", label: "apply", priority: "primary" });
  if (candidateCount > 0) {
    hints.push({ key: "d", label: "dead", priority: "secondary" });
    hints.push({ key: "a", label: "auto", priority: "secondary" });
  }
  if (hasUndo) hints.push({ key: "u", label: "undo", priority: "primary" });
  hints.push({ key: "Tab", label: "usage", priority: "optional" });
  hints.push({ key: "Esc", label: "close", priority: "primary" });
  return hints;
}

export function renderShakeTabView(
  state: ContextViewerPanelState,
  width: number,
  theme: FooterThemeAdapter,
  options?: ContextViewerRenderOptions,
): string[] {
  const snap = state.snapshot;
  const shake = snap.data.shake;
  const candidates = shake?.plan.candidates ?? [];
  const tabBar = renderContextTabDivider("shake", snap.hoveredTab, width, theme);
  const headerLines = renderShakeHeaderLines(shake, snap.selectedShakeIds, snap.shakeStatusMessage, width, theme);

  const chromeRows = headerLines.length + 5;
  const budget = resolveAdaptivePanelViewport({
    terminalRows: options?.terminalRows,
    chromeRows: 0,
    ratio: 0.55,
    minRows: chromeRows + 4,
    maxRows: chromeRows + 16,
    defaultRows: chromeRows + DEFAULT_SHAKE_LIST_ROWS,
  });
  const compact = budget < chromeRows + 2;
  const compactRows = Math.min(budget, (options?.terminalRows ?? Infinity) - 4);
  const maxListRows = compact ? Math.max(1, compactRows - 3) : Math.max(2, budget - chromeRows);
  state.setListViewportRows(maxListRows);

  const lines: string[] = [tabBar.line, headerLines[0]!];
  if (!compact && headerLines.length > 1) lines.push(...headerLines.slice(1), "");
  else if (compact && snap.shakeStatusMessage && headerLines.length > 1) lines.push(headerLines[1]!);

  const rowMap = new Map<number, number>();
  appendShakeCandidateRows({ state, candidates, maxListRows, width, theme, lines, rowMap });
  options?.onHitMap?.({ rowMap, tabHits: tabBar.tabHits });

  const hints = buildShakeFooterHints(candidates.length, snap.selectedShakeIds.size, (shake?.activeDeltaCount ?? 0) > 0);
  if (!compact) lines.push("");
  lines.push(renderFittedActionHints(hints, width, theme));
  if (!compact) lines.push(renderPanelBottomRule(width, theme));
  return lines;
}
