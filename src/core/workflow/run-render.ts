import { sanitizeCardText } from "../tui/tool-codeblock-render.js";
import { type FooterThemeAdapter, measureVisibleWidth, truncateAnsiToWidth } from "../tui/tui-primitives.js";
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
): string {
  if (nodes.length === 0) return "";
  const shown = nodes.slice(0, maxNodes);
  const arrow = theme.fg("dim", " → ");
  const items = shown.map((node) => {
    const { glyph } = formatWorkflowNodeGlyph(node.status, theme);
    const safeId = sanitizeSingleLine(node.nodeId);
    const labelColor = node.status === "running" || node.status === "waiting_decision" ? "text" : node.status === "done" ? "muted" : "dim";
    const name = node.status === "running" ? theme.bold(theme.fg(labelColor, safeId)) : theme.fg(labelColor, safeId);
    return `${glyph}${name}`;
  });
  const suffix = nodes.length > maxNodes ? theme.fg("dim", ` +${nodes.length - maxNodes}`) : "";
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

function formatPrimaryStepSummary(snapshot: WorkflowRunSnapshot): string {
  const active = snapshot.activeAttempts[0];
  if (active) {
    const safeExecMode = sanitizeSingleLine(active.executionMode);
    const roleTag = active.executor
      ? `@${sanitizeSingleLine(active.executor)}`
      : active.skill
        ? `${safeExecMode}:${sanitizeSingleLine(active.skill)}`
        : safeExecMode;
    const more = snapshot.activeAttempts.length > 1 ? ` +${snapshot.activeAttempts.length - 1}` : "";
    return `${sanitizeSingleLine(active.nodeId)} (${roleTag})${more}`;
  }
  const ready = snapshot.readyNodes[0];
  if (ready) {
    const more = snapshot.readyNodes.length > 1 ? ` +${snapshot.readyNodes.length - 1}` : "";
    return `ready: ${sanitizeSingleLine(ready.nodeId)}${more}`;
  }
  if (snapshot.finishReached) return "ready to finish";
  return snapshot.status;
}

export function renderWorkflowActiveWidgetLines(
  snapshot: WorkflowRunSnapshot | null,
  width: number,
  theme: FooterThemeAdapter,
): string[] {
  if (!snapshot || (snapshot.status !== "active" && snapshot.status !== "blocked")) {
    return [];
  }
  const safeWidth = Math.max(1, Math.floor(width));
  const sep = theme.fg("dim", " · ");
  const headerColor = snapshot.status === "blocked" ? "error" : snapshot.pendingDecisions.length > 0 ? "warning" : "accent";
  const prefix = theme.bold(theme.fg(headerColor, "▸ WF"));
  const wfName = theme.fg("text", sanitizeSingleLine(snapshot.workflowId));
  const progress = theme.fg("muted", `(${snapshot.nodeStats.done}/${snapshot.nodeStats.total})`);
  const step = theme.fg("text", formatPrimaryStepSummary(snapshot));
  const budget = theme.fg("dim", formatBudgetPart(snapshot.budget));
  const panelHint = theme.fg("dim", "/wf");

  const rail = renderWorkflowNodeRail(snapshot.nodes, theme);
  const headerWithRail = ` ${prefix} ${wfName} ${progress}${sep}${step}${sep}${budget}${rail ? `${sep}${rail}` : ""}${sep}${panelHint}`;
  const headerCompact = ` ${prefix} ${wfName} ${progress}${sep}${step}${sep}${budget}${sep}${panelHint}`;
  const primaryLine = measureVisibleWidth(headerWithRail) <= safeWidth ? headerWithRail : headerCompact;

  const lines: string[] = [truncateAnsiToWidth(primaryLine, safeWidth)];

  const pending = snapshot.pendingDecisions[0];
  if (pending) {
    const safePreview = sanitizeSingleLine(pending.promptPreview);
    const detail = safePreview ? `: ${safePreview}` : "";
    const decisionLine = `   ${theme.fg("dim", "⎿")} ${theme.fg("warning", `Waiting decision (${sanitizeSingleLine(pending.id)}) on ${sanitizeSingleLine(pending.nodeId)}`)}${theme.fg("muted", detail)}`;
    lines.push(truncateAnsiToWidth(decisionLine, safeWidth));
  } else if (snapshot.status === "blocked") {
    const reason = sanitizeSingleLine(snapshot.blockReason ?? "workflow blocked");
    const blockedLine = `   ${theme.fg("dim", "⎿")} ${theme.fg("error", `Blocked: ${reason}`)}${sep}${theme.fg("dim", "/wf")}`;
    lines.push(truncateAnsiToWidth(blockedLine, safeWidth));
  }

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
