import { sanitizeCardText } from "../guard/terminal-sanitize.js";
import { alignRowWithDroppableHint } from "../tui/row-layout.js";
import { type FooterThemeAdapter, truncateAnsiToWidth } from "../tui/tui-primitives.js";
import {
  type WorkflowEffectFrame,
  formatAnimatedWorkflowBurstGlyph,
  isWorkflowRailNodeWaveHighlighted,
} from "./effects.js";
import type { WorkflowNodeSnapshot, WorkflowRunSnapshot } from "./run-snapshot.js";

const MAX_FOOTER_WORKFLOW_ID_CHARS = 18;
const MAX_INLINE_RAIL_NODES = 6;

function sanitizeSingleLine(text: string): string {
  return sanitizeCardText(text).replace(/\n+/g, " ");
}

export function formatWorkflowNodeGlyph(
  status: string,
  theme: FooterThemeAdapter,
): { glyph: string; color: string } {
  if (status === "done") return { glyph: theme.fg("success", "✓"), color: "success" };
  if (status === "running") return { glyph: theme.fg("accent", "●"), color: "accent" };
  if (status === "waiting_decision") return { glyph: theme.fg("warning", "◐"), color: "warning" };
  if (status === "ready") return { glyph: theme.fg("accent", "○"), color: "accent" };
  return { glyph: theme.fg("dim", "·"), color: "dim" };
}

export function renderWorkflowNodeRail(
  nodes: readonly WorkflowNodeSnapshot[],
  theme: FooterThemeAdapter,
  maxNodes = MAX_INLINE_RAIL_NODES,
  effectFrame?: WorkflowEffectFrame | null,
): string {
  if (nodes.length === 0) return "";
  const shown = nodes.slice(0, maxNodes);
  const arrow = theme.fg("dim", "  →  ");
  const items = shown.map((node, idx) => {
    const safeId = sanitizeSingleLine(node.nodeId);
    if (
      effectFrame
      && effectFrame.completedIds.has(node.nodeId)
      && (effectFrame.kind === "node_done" || effectFrame.isBurstBright)
    ) {
      const glyph = formatAnimatedWorkflowBurstGlyph(effectFrame, theme);
      const label = effectFrame.isBurstBright
        ? theme.bold(theme.fg("success", safeId))
        : theme.fg("muted", safeId);
      return `${glyph} ${label}`;
    }
    const wave = effectFrame ? isWorkflowRailNodeWaveHighlighted(node.status, idx, effectFrame) : null;
    if (wave === "peak") {
      return `${theme.bold(theme.fg("accent", "✦"))} ${theme.bold(theme.fg("success", safeId))}`;
    }
    if (wave === "near") {
      return `${theme.bold(theme.fg("success", "✓"))} ${theme.fg("success", safeId)}`;
    }
    const { glyph } = formatWorkflowNodeGlyph(node.status, theme);
    const labelColor =
      node.status === "running" || node.status === "waiting_decision"
        ? "text"
        : node.status === "done"
          ? "muted"
          : "dim";
    const name = node.status === "running" ? theme.bold(theme.fg(labelColor, safeId)) : theme.fg(labelColor, safeId);
    return `${glyph} ${name}`;
  });
  const suffix = nodes.length > maxNodes ? theme.fg("dim", `  +${nodes.length - maxNodes}`) : "";
  return `${items.join(arrow)}${suffix}`;
}

function truncateLabel(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(1, maxChars - 1))}…`;
}

function formatBudgetPart(budget: WorkflowRunSnapshot["budget"]): string {
  return budget.limit !== undefined ? `budget ${budget.used}/${budget.limit}` : `budget ${budget.used}`;
}

export function formatWorkflowFooterBadge(snapshot: WorkflowRunSnapshot | null): string | undefined {
  if (!snapshot) return undefined;
  const wfLabel = truncateLabel(sanitizeSingleLine(snapshot.workflowId), MAX_FOOTER_WORKFLOW_ID_CHARS);
  if (snapshot.status === "blocked") return `[WF:${wfLabel} BLOCKED]`;
  if (snapshot.status !== "active") return undefined;
  if (snapshot.pendingDecisions.length > 0) return `[WF:${wfLabel} DECISION]`;
  return `[WF:${wfLabel} ${snapshot.nodeStats.done}/${snapshot.nodeStats.total}]`;
}

function formatWorkflowWidgetSummary(
  snapshot: WorkflowRunSnapshot,
  theme: FooterThemeAdapter,
  effectFrame?: WorkflowEffectFrame | null,
): string {
  if (effectFrame?.kind === "node_done") {
    const doneName = sanitizeSingleLine(effectFrame.headlineNodeId);
    const extra = effectFrame.completedCount > 1 ? ` (+${effectFrame.completedCount - 1})` : "";
    const text = `${doneName}${extra}`;
    const label = effectFrame.isBurstBright ? theme.bold(theme.fg("success", text)) : theme.fg("success", text);
    return `${formatAnimatedWorkflowBurstGlyph(effectFrame, theme)}  ${label}`;
  }
  const active = snapshot.activeAttempts[0];
  if (active) {
    const nodeStatus = snapshot.nodes.find((n) => n.nodeId === active.nodeId)?.status ?? "running";
    const { glyph } = formatWorkflowNodeGlyph(nodeStatus, theme);
    const safeExecMode = sanitizeSingleLine(active.executionMode);
    const roleTag = active.executor
      ? `@${sanitizeSingleLine(active.executor)}`
      : active.skill
        ? `${safeExecMode}:${sanitizeSingleLine(active.skill)}`
        : safeExecMode;
    const more = snapshot.activeAttempts.length > 1 ? ` +${snapshot.activeAttempts.length - 1}` : "";
    const label = `${theme.fg("text", sanitizeSingleLine(active.nodeId))} ${theme.fg("muted", `(${roleTag})${more}`)}`;
    return `${glyph}  ${label}`;
  }
  const pending = snapshot.pendingDecisions[0];
  if (pending) {
    const { glyph } = formatWorkflowNodeGlyph("waiting_decision", theme);
    return `${glyph}  ${theme.fg("warning", `waiting: ${sanitizeSingleLine(pending.nodeId)}`)}`;
  }
  const ready = snapshot.readyNodes[0];
  if (ready) {
    const { glyph } = formatWorkflowNodeGlyph("ready", theme);
    const more = snapshot.readyNodes.length > 1 ? ` +${snapshot.readyNodes.length - 1}` : "";
    return `${glyph}  ${theme.fg("muted", `ready: ${sanitizeSingleLine(ready.nodeId)}${more}`)}`;
  }
  if (snapshot.finishReached) {
    const { glyph } = formatWorkflowNodeGlyph("done", theme);
    return `${glyph}  ${theme.fg("success", "ready to finish")}`;
  }
  return theme.fg("muted", sanitizeSingleLine(snapshot.status));
}

function renderWorkflowCompletedWidgetLine(
  snapshot: WorkflowRunSnapshot,
  safeWidth: number,
  theme: FooterThemeAdapter,
  effectFrame: WorkflowEffectFrame,
): string[] {
  const leadGlyph =
    effectFrame.frameIndex % 4 < 2
      ? theme.bold(theme.fg("accent", "✦"))
      : theme.bold(theme.fg("success", "✓"));
  const prefix = `${leadGlyph} ${theme.bold(theme.fg("success", "/wf"))}`;
  const wfName = theme.fg("text", sanitizeSingleLine(snapshot.workflowId));
  const progress = theme.bold(theme.fg("success", `${snapshot.nodeStats.done}/${snapshot.nodeStats.total} done`));
  const headlineText = "Workflow complete";
  const headline = effectFrame.frameIndex < 4
    ? theme.bold(theme.fg("text", headlineText))
    : theme.fg("text", headlineText);
  const left = ` ${prefix}  ${wfName}  ${progress}   ${headline}`;
  const rail = renderWorkflowNodeRail(snapshot.nodes, theme, MAX_INLINE_RAIL_NODES, effectFrame);
  return [alignRowWithDroppableHint(left, rail, safeWidth, 4)];
}

function formatWorkflowSubline(
  snapshot: WorkflowRunSnapshot,
  safeWidth: number,
  theme: FooterThemeAdapter,
): string | null {
  const pending = snapshot.pendingDecisions[0];
  if (pending) {
    const safePreview = sanitizeSingleLine(pending.promptPreview);
    const more = snapshot.pendingDecisions.length > 1 ? ` (+${snapshot.pendingDecisions.length - 1} more)` : "";
    const status = theme.fg(
      "warning",
      `Waiting decision (${sanitizeSingleLine(pending.id)}) on ${sanitizeSingleLine(pending.nodeId)}`,
    );
    const detailText = safePreview ? `${safePreview}${more}` : more.trim();
    const detail = detailText ? `  ${theme.fg("muted", detailText)}` : "";
    return truncateAnsiToWidth(`   ${theme.fg("dim", "⎿")} ${status}${detail}`, safeWidth);
  }
  if (snapshot.status === "blocked") {
    const reason = sanitizeSingleLine(snapshot.blockReason ?? "workflow blocked");
    return truncateAnsiToWidth(
      `   ${theme.fg("dim", "⎿")} ${theme.fg("error", "Blocked")}  ${theme.fg("muted", reason)}`,
      safeWidth,
    );
  }
  return null;
}

export function renderWorkflowActiveWidgetLines(
  snapshot: WorkflowRunSnapshot | null,
  width: number,
  theme: FooterThemeAdapter,
  effectFrame?: WorkflowEffectFrame | null,
): string[] {
  if (!snapshot) return [];
  const safeWidth = Math.max(1, Math.floor(width));
  if (snapshot.status === "completed") {
    return effectFrame?.kind === "run_done"
      ? renderWorkflowCompletedWidgetLine(snapshot, safeWidth, theme, effectFrame)
      : [];
  }
  if (snapshot.status !== "active" && snapshot.status !== "blocked") {
    return [];
  }

  const headerColor = snapshot.status === "blocked" ? "error" : snapshot.pendingDecisions.length > 0 ? "warning" : "accent";
  const prefix = theme.bold(theme.fg(headerColor, "▸ /wf"));
  const wfName = theme.fg("text", sanitizeSingleLine(snapshot.workflowId));
  const progressText = `${snapshot.nodeStats.done}/${snapshot.nodeStats.total}`;
  const progress = effectFrame?.kind === "node_done" && effectFrame.isBurstBright
    ? theme.bold(theme.fg("success", progressText))
    : theme.fg("muted", progressText);
  const summary = formatWorkflowWidgetSummary(snapshot, theme, effectFrame);
  const budget = theme.fg("dim", formatBudgetPart(snapshot.budget));

  const left = ` ${prefix}  ${wfName}  ${progress}   ${summary}   ${budget}`;
  const rail = renderWorkflowNodeRail(snapshot.nodes, theme, MAX_INLINE_RAIL_NODES, effectFrame);
  const lines: string[] = [alignRowWithDroppableHint(left, rail, safeWidth, 4)];
  const subline = formatWorkflowSubline(snapshot, safeWidth, theme);
  if (subline) lines.push(subline);
  return lines;
}

export function formatWorkflowStatusReport(snapshot: WorkflowRunSnapshot): string {
  const lines = [
    `Workflow: ${sanitizeSingleLine(snapshot.workflowId)} (run: ${sanitizeSingleLine(snapshot.runId)})`,
    `- Status: ${snapshot.status} | revision=${snapshot.revision} | finish_reached=${snapshot.finishReached ? "yes" : "no"}`,
    `- Progress: done=${snapshot.nodeStats.done}/${snapshot.nodeStats.total} | running=${snapshot.nodeStats.running} | ready=${snapshot.nodeStats.ready} | waiting_decision=${snapshot.nodeStats.waitingDecision}`,
    `- Budget: ${formatBudgetPart(snapshot.budget)}`,
    `- Run file: ${sanitizeSingleLine(snapshot.runPath)}`,
  ];
  if (snapshot.blockReason) {
    lines.push(`- Block reason: ${sanitizeSingleLine(snapshot.blockReason)}`);
  }
  if (snapshot.activeAttempts.length > 0) {
    lines.push("- Active attempts:");
    for (const a of snapshot.activeAttempts) {
      const execPart = a.executor ? ` executor=${sanitizeSingleLine(a.executor)}` : "";
      const skillPart = a.skill ? ` skill=${sanitizeSingleLine(a.skill)}` : "";
      const scopePart = a.readonly
        ? " readonly"
        : a.writeScope.length > 0
          ? ` write_scope=[${a.writeScope.map(sanitizeSingleLine).join(", ")}]`
          : "";
      lines.push(
        `  * ${sanitizeSingleLine(a.nodeId)} (${sanitizeSingleLine(a.attemptId)}, ${sanitizeSingleLine(a.status)}, ${sanitizeSingleLine(a.executionMode)}${skillPart}${execPart}${scopePart})`,
      );
    }
  }
  if (snapshot.readyNodes.length > 0) {
    lines.push(`- Ready nodes: ${snapshot.readyNodes.map((n) => sanitizeSingleLine(n.nodeId)).join(", ")}`);
  }
  if (snapshot.pendingDecisions.length > 0) {
    lines.push("- Pending decisions:");
    for (const d of snapshot.pendingDecisions) {
      const safePreview = sanitizeSingleLine(d.promptPreview);
      lines.push(`  * ${sanitizeSingleLine(d.id)} on ${sanitizeSingleLine(d.nodeId)}: ${safePreview || "(no prompt)"}`);
    }
  }
  return lines.join("\n");
}
