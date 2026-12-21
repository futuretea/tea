import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type ResolvedAgentCards, formatAgentProfileBadge } from "../../core/agent-cards.js";
import { truncateHeadTail } from "../../core/guard/output-truncation.js";
import {
  type SubagentRunHistoryEntry,
  type SubagentRunHistoryStore,
  clipRedactedPreview,
  sumSubagentUsageTokens,
} from "../../core/subagent-activity.js";
import type { SubagentResult } from "../../core/subagent-policy.js";
import {
  formatRelativeAge,
  formatSubagentDuration,
  formatSubagentStatusMeta,
} from "../../core/subagent/subagent-render-helpers.js";
import { formatCompactTokens } from "../../core/tui-footer.js";

import { isInteractiveTuiMode } from "../session/branch-state.js";
import {
  type SubagentCompletionCache,
  getSubagentEffortCompletions,
  getSubagentModelCompletions,
} from "../subagent-overrides.js";

const SUBAGENT_USAGE =
  "Usage: /subagent [dashboard] | [@<agent>] <prompt> | model [...] | effort [...] | resume <run-id> <prompt> | stop <sa-id> | history [id] | list | help";
const MAX_SINGLE_SUBAGENT_SUMMARY_CHARS = 16_000;

const SUBAGENT_SUBCOMMANDS: ReadonlyArray<{ value: string; description: string }> = [
  { value: "dashboard", description: "Open interactive subagent dashboard" },
  { value: "model", description: "Switch model for subagents (default or @<role>)" },
  { value: "effort", description: "Switch effort for subagents (default or @<role>)" },
  { value: "resume", description: "Resume a previous subagent run by id" },
  { value: "stop", description: "Stop a running background subagent" },
  { value: "history", description: "Inspect recent subagent runs" },
  { value: "list", description: "List mounted subagent roles" },
  { value: "help", description: "Show /subagent usage" },
];

export function getSubagentArgumentCompletions(
  prefix: string,
  cache: SubagentCompletionCache,
): Array<{ value: string; label: string; description?: string }> | null {
  const modelMatch = /^model\s+([\s\S]*)$/i.exec(prefix);
  if (modelMatch) {
    const items = getSubagentModelCompletions(modelMatch[1] ?? "", cache);
    return items ? items.map((item) => ({ ...item, value: `model ${item.value}` })) : null;
  }
  const effortMatch = /^effort\s+([\s\S]*)$/i.exec(prefix);
  if (effortMatch) {
    const items = getSubagentEffortCompletions(effortMatch[1] ?? "", cache);
    return items ? items.map((item) => ({ ...item, value: `effort ${item.value}` })) : null;
  }
  if (prefix.includes(" ")) return null;
  const needle = prefix.trim().toLowerCase();
  const candidates = [
    ...SUBAGENT_SUBCOMMANDS.map((item) => ({ value: item.value, label: item.value, description: item.description })),
    ...cache.roles.map((role) => ({ value: `@${role}`, label: `@${role}`, description: "Mounted subagent role" })),
  ].filter((item) => item.value.toLowerCase().startsWith(needle));
  return candidates.length > 0 ? candidates : null;
}

export function formatHistorySummaryLine(entry: SubagentRunHistoryEntry, nowMs: number = Date.now()): string {
  const statusLabel = formatSubagentStatusMeta(entry.status).label;
  const tok = sumSubagentUsageTokens(entry.usage);
  const badges = [
    entry.mutated ? "[mutated]" : undefined,
    entry.resumedCount > 0 ? `${entry.resumedCount + 1}x` : undefined,
  ].filter(Boolean);
  const metrics = [
    `${entry.toolCalls}t`,
    tok > 0 ? formatCompactTokens(tok) : undefined,
    formatSubagentDuration(entry.durationMs),
    formatRelativeAge(entry.completedAt, nowMs),
  ].filter(Boolean);
  const preview = clipRedactedPreview(entry.summary || entry.prompt, 64);
  const badgePart = badges.length > 0 ? ` ${badges.join(" ")}` : "";
  return `#${entry.id} [${entry.capability}]  ${statusLabel}${badgePart}  ${metrics.join(" ")}  ·  ${preview}`;
}

export function formatHistoryEntryDetail(entry: SubagentRunHistoryEntry, nowMs: number = Date.now()): string {
  const tok = sumSubagentUsageTokens(entry.usage);
  const statusLabel = formatSubagentStatusMeta(entry.status).label;
  const header = [
    `[subagent history] #${entry.id}`,
    `role=${entry.role}`,
    `capability=${entry.capability}`,
    entry.model ? `model=${entry.model}` : undefined,
    entry.effort ? `effort=${entry.effort}` : undefined,
    `status=${statusLabel}`,
    `turns=${entry.turnsUsed}`,
    `tools=${entry.toolCalls}`,
    tok > 0 ? `tokens=${formatCompactTokens(tok)}` : undefined,
    `duration=${formatSubagentDuration(entry.durationMs)}`,
    `updated=${formatRelativeAge(entry.completedAt, nowMs)}`,
    entry.resumedCount > 0 ? `resumed=${entry.resumedCount}x` : undefined,
    entry.mutated ? "mutated=true" : undefined,
  ]
    .filter(Boolean)
    .join(" ");

  const stepLines =
    entry.steps.length > 0
      ? `\nSteps:\n${entry.steps.map((s) => `  - ${s.toolName}${s.detail ? ` ${s.detail}` : ""} [${s.status}]`).join("\n")}`
      : "";
  const resumeHint = entry.messages.length > 0 ? `\nResume: /subagent resume ${entry.id} <follow-up prompt>` : "";
  return `${header}${stepLines}\n\n${entry.summary || "(no summary)"}${resumeHint}`;
}

async function handleHistorySubcommand(
  rawArg: string,
  ctx: ExtensionContext,
  historyStore: SubagentRunHistoryStore,
  loadMounted?: () => ResolvedAgentCards,
): Promise<void> {
  const targetId = rawArg.trim();
  if (targetId) {
    const entry = historyStore.get(targetId);
    if (!entry) {
      ctx.ui.notify(`No subagent run found with id "${targetId}".`, "warning");
      return;
    }
    ctx.ui.notify(formatHistoryEntryDetail(entry), "info");
    return;
  }

  const entries = historyStore.list();
  if (entries.length === 0) {
    const mountedCount = loadMounted ? loadMounted().agents.length : 0;
    const mountedHint = mountedCount > 0 ? ` (${mountedCount} mounted agents; run /subagent list to view)` : "";
    ctx.ui.notify(`No subagent runs recorded in this session yet${mountedHint}.\n${SUBAGENT_USAGE}`, "info");
    return;
  }

  const uiWithSelect = ctx.ui as { select?: (title: string, options: string[]) => Promise<string | undefined> };
  if (ctx.hasUI && typeof uiWithSelect.select === "function") {
    const options = entries.map((e) => formatHistorySummaryLine(e));
    const chosen = await uiWithSelect.select("Subagent History (select a run to inspect)", options);
    const idx = chosen ? options.indexOf(chosen) : -1;
    if (idx >= 0 && entries[idx]) {
      ctx.ui.notify(formatHistoryEntryDetail(entries[idx]), "info");
    }
    return;
  }

  const listText = entries.map((e) => `- ${formatHistorySummaryLine(e)}`).join("\n");
  ctx.ui.notify(`Recent subagent runs (${entries.length}):\n${listText}`, "info");
}

function handleListSubcommand(ctx: ExtensionContext, loadMounted: () => ResolvedAgentCards): void {
  const mounted = loadMounted();
  if (mounted.agents.length === 0) {
    ctx.ui.notify("No mounted agent cards configured (set mounts.agents or mounts.packs in tea.config.json).", "info");
    return;
  }
  const summary = mounted.agents
    .map((a) => `- ${a.name} [${formatAgentProfileBadge(a)}]${a.description ? `: ${a.description}` : ""}`)
    .join("\n");
  ctx.ui.notify(`Mounted subagents (${mounted.agents.length}):\n${summary}`, "info");
}

async function runAndNotifySlashSubagent(
  ctx: ExtensionContext,
  startNotice: string,
  runTask: (task: { agent?: string; prompt: string; resume?: string }) => Promise<{ text: string; result?: SubagentResult; isError?: boolean }>,
  task: { agent?: string; prompt: string; resume?: string },
): Promise<void> {
  ctx.ui.notify(startNotice, "info");
  const outcome = await runTask(task);
  const level = outcome.isError || outcome.result?.status !== "completed" ? "warning" : "info";
  ctx.ui.notify(outcome.text, level);
}

async function handleResumeSubcommand(
  rawArgs: string,
  ctx: ExtensionContext,
  runTask: (task: { agent?: string; prompt: string; resume?: string }) => Promise<{ text: string; result?: SubagentResult; isError?: boolean }>,
): Promise<void> {
  const match = /^(\S+)\s+([\s\S]+)$/.exec(rawArgs);
  if (!match?.[1] || !match[2]?.trim()) {
    ctx.ui.notify("Usage: /subagent resume <run-id> <follow-up prompt>", "warning");
    return;
  }
  const normalizedId = match[1].replace(/^#/, "");
  await runAndNotifySlashSubagent(ctx, `Resuming isolated subagent #${normalizedId}...`, runTask, {
    resume: match[1],
    prompt: match[2].trim(),
  });
}

function parseDirectSlashPrompt(trimmed: string): { ok: true; agent?: string; prompt: string } | { ok: false; usage: string } {
  if (!trimmed.startsWith("@")) return { ok: true, prompt: trimmed };
  const atMatch = /^@(\S+)(?:\s+([\s\S]+))?$/.exec(trimmed);
  const agent = atMatch?.[1];
  const prompt = atMatch?.[2]?.trim() ?? "";
  if (!agent || !prompt) return { ok: false, usage: "Usage: /subagent @<agent> <prompt>" };
  return { ok: true, agent, prompt };
}

function handleStopSubcommand(
  rawBgId: string,
  ctx: ExtensionContext,
  stopBackground?: (bgId: string) => boolean,
): void {
  const bgId = rawBgId.trim().replace(/^#/, "");
  if (!bgId) {
    ctx.ui.notify("Usage: /subagent stop <sa-id>", "warning");
    return;
  }
  const stopped = stopBackground?.(bgId) ?? false;
  ctx.ui.notify(stopped ? `Stopping background subagent #${bgId}...` : `No running background subagent "${bgId}".`, stopped ? "info" : "warning");
}

async function openDashboardOrHistory(args: {
  targetId?: string;
  ctx: ExtensionContext;
  historyStore: SubagentRunHistoryStore;
  loadMounted: () => ResolvedAgentCards;
  openDashboard?: (initialRunId?: string) => Promise<void>;
}): Promise<void> {
  const canMount = Boolean(args.openDashboard) && isInteractiveTuiMode(args.ctx) && typeof args.ctx.ui?.custom === "function";
  if (canMount && args.openDashboard) {
    await args.openDashboard(args.targetId || undefined);
    return;
  }
  await handleHistorySubcommand(args.targetId ?? "", args.ctx, args.historyStore, args.loadMounted);
}

type SubagentSlashArgs = {
  rawArgs: string;
  ctx: ExtensionContext;
  historyStore: SubagentRunHistoryStore;
  loadMounted: () => ResolvedAgentCards;
  openDashboard?: (initialRunId?: string) => Promise<void>;
  stopBackground?: (bgId: string) => boolean;
  onOverrideCommand?: (kind: "model" | "effort", rawArgs: string) => Promise<void>;
  runTask: (task: { agent?: string; prompt: string; resume?: string }) => Promise<{ text: string; result?: SubagentResult; isError?: boolean }>;
};

async function tryDispatchSubagentSubcommand(trimmed: string, args: SubagentSlashArgs): Promise<boolean> {
  if (trimmed === "help" || trimmed === "--help" || trimmed === "-h") {
    args.ctx.ui.notify(SUBAGENT_USAGE, "info");
    return true;
  }
  const overrideMatch = /^(model|effort)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (overrideMatch && args.onOverrideCommand) {
    await args.onOverrideCommand(overrideMatch[1] as "model" | "effort", overrideMatch[2]?.trim() ?? "");
    return true;
  }
  const stopMatch = /^stop(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (stopMatch) {
    handleStopSubcommand(stopMatch[1] ?? "", args.ctx, args.stopBackground);
    return true;
  }
  const historyMatch = /^history(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!trimmed || trimmed === "dashboard" || historyMatch) {
    await openDashboardOrHistory({
      targetId: historyMatch?.[1]?.trim(),
      ctx: args.ctx,
      historyStore: args.historyStore,
      loadMounted: args.loadMounted,
      openDashboard: args.openDashboard,
    });
    return true;
  }
  if (trimmed === "list") {
    handleListSubcommand(args.ctx, args.loadMounted);
    return true;
  }
  const resumeMatch = /^resume(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (resumeMatch) {
    await handleResumeSubcommand(resumeMatch[1]?.trim() ?? "", args.ctx, args.runTask);
    return true;
  }
  return false;
}

export async function handleSubagentSlashCommand(args: SubagentSlashArgs): Promise<void> {
  const trimmed = args.rawArgs.trim();
  if (await tryDispatchSubagentSubcommand(trimmed, args)) return;
  const parsed = parseDirectSlashPrompt(trimmed);
  if (!parsed.ok) {
    args.ctx.ui.notify(parsed.usage, "warning");
    return;
  }
  const notice = parsed.agent ? `Starting isolated subagent @${parsed.agent}...` : "Starting isolated subagent...";
  await runAndNotifySlashSubagent(args.ctx, notice, args.runTask, { agent: parsed.agent, prompt: parsed.prompt });
}

function formatSubagentBody(summary: string, error: string | undefined): string {
  const bounded = summary
    ? truncateHeadTail(summary, { maxChars: MAX_SINGLE_SUBAGENT_SUMMARY_CHARS, spillPrefix: "tea-subagent" }).text
    : "";
  if (bounded && error) return `${bounded}\n\nError: ${error}`;
  if (error) return `Error: ${error}`;
  return bounded || "(no summary returned)";
}

export function formatSubagentOutput(
  toolLabel: string,
  res: SubagentResult,
  skippedSkills: ReadonlyArray<{ name: string; reason: string }> = [],
): string {
  const parts = [
    `[${toolLabel}]`,
    res.runId ? `id=${res.runId}` : undefined,
    res.resumedFrom ? `resumed=${res.resumedFrom}` : undefined,
    res.agent ? `agent=${res.agent}` : undefined,
    `capability=${res.capability}`,
    res.model ? `model=${res.model}` : undefined,
    res.effort ? `effort=${res.effort}` : undefined,
    `status=${res.status}`,
    `turns=${res.turnsUsed}`,
    `durationMs=${res.durationMs}`,
    res.loadedSkills.length > 0 ? `skills=${res.loadedSkills.map((s) => s.name).join(",")}` : undefined,
  ].filter(Boolean);
  const warnings =
    skippedSkills.length > 0
      ? `\nSkipped skills: ${skippedSkills.map((s) => `${s.name} (${s.reason})`).join(", ")}`
      : "";
  const body = formatSubagentBody(res.summary, res.error);
  return `${parts.join(" ")}${warnings}\n\n${body}`;
}
