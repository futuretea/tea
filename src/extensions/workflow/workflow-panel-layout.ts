import { renderPanelBottomRule, renderPanelDivider } from "../../core/tui/action-hint.js";
import { type FooterThemeAdapter, measureVisibleWidth, truncateAnsiToWidth } from "../../core/tui/tui-primitives.js";
import type { WorkflowRunSnapshot } from "../../core/workflow/run-snapshot.js";

function workflowSnapshotFingerprint(snap: WorkflowRunSnapshot | null): string {
  if (!snap) return "none";
  return `${snap.runPath}:${snap.revision}:${snap.status}:${snap.updatedAt}:${snap.pendingDecisions.length}`;
}

export function workflowLiveStateFingerprint(
  activeRun: WorkflowRunSnapshot | null,
  discoveredRuns: readonly WorkflowRunSnapshot[],
): string {
  return `${workflowSnapshotFingerprint(activeRun)}|${discoveredRuns.map(workflowSnapshotFingerprint).join(",")}`;
}

export function resolveWorkflowDialogLayout(rawRows: unknown): {
  readonly dialogHeight: number;
  readonly compactChrome: boolean;
  readonly bodyHeight: number;
} {
  const rows = typeof rawRows === "number" && Number.isFinite(rawRows) && rawRows > 0 ? Math.floor(rawRows) : 30;
  const reservedOuter = rows >= 14 ? 4 : rows >= 10 ? 3 : rows >= 6 ? 2 : 1;
  const maxPanelRows = Math.max(1, rows - reservedOuter);
  const dialogHeight = Math.min(Math.max(17, Math.floor(rows * 0.72)), 24, maxPanelRows);
  const compactChrome = dialogHeight < 10;
  const bodyHeight = compactChrome ? Math.max(0, dialogHeight - 3) : Math.max(4, dialogHeight - 6);
  return { dialogHeight, compactChrome, bodyHeight };
}

export function clampWorkflowPanelRow(content: string, innerWidth: number): string {
  const clipped = truncateAnsiToWidth(content, innerWidth);
  const pad = " ".repeat(Math.max(0, innerWidth - measureVisibleWidth(clipped)));
  return `${clipped}${pad}`;
}

export function assembleWorkflowPanelFrame(params: {
  readonly dialogHeight: number;
  readonly compactChrome: boolean;
  readonly innerWidth: number;
  readonly header: string;
  readonly body: readonly string[];
  readonly footer: string;
  readonly theme: FooterThemeAdapter;
}): string[] {
  const { dialogHeight, compactChrome, innerWidth, header, body, footer, theme } = params;
  if (dialogHeight <= 1) return [footer];
  const topDivider = renderPanelDivider("Workflows", innerWidth, theme);
  if (dialogHeight === 2) return [topDivider, footer];
  if (compactChrome) return [topDivider, header, ...body, footer];
  return [topDivider, header, "", ...body, "", footer, renderPanelBottomRule(innerWidth, theme)];
}
