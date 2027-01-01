import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type ResolvedAgentCards, formatAgentProfileBadge } from "../../core/agent-cards.js";
import { truncateHeadTail } from "../../core/guard/output-truncation.js";
import { redactHighConfidenceSecrets } from "../../core/guard/secret-redact.js";
import { clipRedactedPreview, sanitizeRedactedMultilineText } from "../../core/guard/redacted-preview.js";
import { sanitizeSubagentDisplayText, sumSubagentUsageTokens } from "../../core/subagent/activity-log.js";
import {
  type SubagentArtifactRef,
  type SubagentRunHistoryEntry,
  type SubagentRunHistoryStore,
  formatSubagentPartialBody,
} from "../../core/subagent/run-history.js";
import type { SubagentResult } from "../../core/subagent-policy.js";
import {
  formatRelativeAge,
  formatSubagentDuration,
  formatSubagentStatusMeta,
} from "../../core/subagent/subagent-render-helpers.js";
import { formatCompactTokens } from "../../core/tui/tui-primitives.js";

import { isInteractiveTuiMode } from "../session/branch-state.js";
import {
  type SubagentCompletionCache,
  getSubagentEffortCompletions,
  getSubagentModelCompletions,
} from "./subagent-overrides.js";
import { type SubagentSteerFn, sanitizeSteerError } from "./subagent-steer.js";

const SUBAGENT_USAGE =
  "Usage: /agents [dashboard] | [@<agent>] <prompt> | bg [@<agent>] <prompt> | model [...] | effort [...] | resume [--allow-write-recovery] <run-id> <prompt> | steer <run-id> <message> | stop <run-id> | history [id] | list | help";
const MAX_SINGLE_SUBAGENT_SUMMARY_CHARS = 16_000;

const SUBAGENT_SUBCOMMANDS: ReadonlyArray<{ value: string; description: string }> = [
  { value: "dashboard", description: "Open interactive subagent dashboard" },
  { value: "bg", description: "Run a read-only subagent in the background" },
  { value: "model", description: "Switch model for subagents (default or @<role>)" },
  { value: "effort", description: "Switch effort for subagents (default or @<role>)" },
  { value: "resume", description: "Resume a previous subagent run by id" },
  { value: "steer", description: "Send a live steering message to a running subagent" },
  { value: "stop", description: "Stop a running background subagent" },
  { value: "history", description: "Inspect recent subagent runs" },
  { value: "list", description: "List mounted subagent roles" },
  { value: "help", description: "Show /agents usage" },
];

export interface SubagentLiveCompletionSources {
  readonly listRunning?: () => ReadonlyArray<{ readonly id: string; readonly role: string }>;
  readonly listSteerable?: () => ReadonlyArray<{ readonly id: string; readonly role: string }>;
  readonly listHistory?: () => ReadonlyArray<SubagentRunHistoryEntry>;
  readonly listResumable?: () => ReadonlyArray<SubagentRunHistoryEntry>;
}

function buildIdCompletions(
  subcommand: string,
  restPrefix: string,
  items: ReadonlyArray<{ value: string; label: string; description?: string }>,
): Array<{ value: string; label: string; description?: string }> | null {
  if (restPrefix.includes(" ")) return null;
  const needle = restPrefix.trim().replace(/^#/, "").toLowerCase();
  const matched = items
    .filter((item) => item.value.toLowerCase().startsWith(needle))
    .map((item) => ({ ...item, value: `${subcommand} ${item.value}` }));
  return matched.length > 0 ? matched : null;
}

function completeBgRoles(restPrefix: string, roles: readonly string[]): Array<{ value: string; label: string; description?: string }> | null {
  if (restPrefix.includes(" ")) return null;
  const needle = restPrefix.trim().toLowerCase();
  const matched = roles
    .map((role) => ({ value: `bg @${role}`, label: `@${role}`, description: "Run mounted role in background" }))
    .filter((item) => item.label.toLowerCase().startsWith(needle));
  return matched.length > 0 ? matched : null;
}

function completeRunningIdList(
  subcommand: string,
  restPrefix: string,
  list: (() => ReadonlyArray<{ readonly id: string; readonly role: string }>) | undefined,
): Array<{ value: string; label: string; description?: string }> | null {
  if (!list) return null;
  const items = list().map((r) => ({ value: r.id, label: `#${r.id}`, description: `@${r.role} (running)` }));
  return buildIdCompletions(subcommand, restPrefix, items);
}

function completeSubcommandId(
  prefix: string,
  sources?: SubagentLiveCompletionSources,
): Array<{ value: string; label: string; description?: string }> | null | undefined {
  const stopMatch = /^stop\s+([\s\S]*)$/i.exec(prefix);
  if (stopMatch) return completeRunningIdList("stop", stopMatch[1] ?? "", sources?.listRunning);
  const steerMatch = /^steer\s+([\s\S]*)$/i.exec(prefix);
  if (steerMatch) return completeRunningIdList("steer", steerMatch[1] ?? "", sources?.listSteerable ?? sources?.listRunning);
  const resumeMatch = /^resume\s+([\s\S]*)$/i.exec(prefix);
  if (resumeMatch) {
    const listResumable = sources?.listResumable ?? sources?.listHistory;
    if (!listResumable) return null;
    const items = listResumable()
      .filter((e) => e.messages.length > 0)
      .map((e) => ({ value: e.id, label: `#${e.id}`, description: `@${e.role} · ${clipRedactedPreview(e.summary || e.prompt, 44)}` }));
    return buildIdCompletions("resume", resumeMatch[1] ?? "", items);
  }
  const historyMatch = /^history\s+([\s\S]*)$/i.exec(prefix);
  if (historyMatch) {
    if (!sources?.listHistory) return null;
    const items = sources.listHistory().map((e) => ({
      value: e.id,
      label: `#${e.id}`,
      description: `@${e.role} · ${clipRedactedPreview(e.summary || e.prompt, 44)}`,
    }));
    return buildIdCompletions("history", historyMatch[1] ?? "", items);
  }
  return undefined;
}

export function getSubagentArgumentCompletions(
  prefix: string,
  cache: SubagentCompletionCache,
  sources?: SubagentLiveCompletionSources,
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
  const bgMatch = /^bg\s+([\s\S]*)$/i.exec(prefix);
  if (bgMatch) return completeBgRoles(bgMatch[1] ?? "", cache.roles);
  const idCompleted = completeSubcommandId(prefix, sources);
  if (idCompleted !== undefined) return idCompleted;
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
  const safeId = sanitizeSubagentDisplayText(entry.id) || "run";
  const safeRole = sanitizeSubagentDisplayText(entry.role) || "subagent";
  const header = [
    `[subagent history] #${safeId}`,
    `role=${safeRole}`,
    `capability=${entry.capability}`,
    entry.model ? `model=${sanitizeSubagentDisplayText(entry.model)}` : undefined,
    entry.effort ? `effort=${sanitizeSubagentDisplayText(entry.effort)}` : undefined,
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
      ? `\nSteps:\n${entry.steps
          .map((s) => {
            const safeTool = sanitizeSubagentDisplayText(s.toolName) || "tool";
            const safeDetail = s.detail ? clipRedactedPreview(s.detail, 160) : "";
            return `  - ${safeTool}${safeDetail ? ` ${safeDetail}` : ""} [${s.status}]`;
          })
          .join("\n")}`
      : "";
  const safeSummary = sanitizeRedactedMultilineText(entry.summary || "(no summary)");
  const resumeHint = entry.messages.length > 0 ? `\nResume: /agents resume ${safeId} <follow-up prompt>` : "";
  return `${header}${stepLines}\n\n${safeSummary}${resumeHint}`;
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
    if (entry) {
      ctx.ui.notify(formatHistoryEntryDetail(entry), "info");
      return;
    }
    const persisted = historyStore.getPersistedRecord(targetId);
    if (persisted) {
      const artifactLines =
        persisted.artifacts.length > 0
          ? `\nArtifacts:\n${persisted.artifacts.map((a) => `  - [${a.kind}] ${sanitizeSubagentDisplayText(a.path)}`).join("\n")}`
          : "";
      const detail = formatHistoryEntryDetail({
        id: persisted.id, role: persisted.role, agent: persisted.agent, capability: persisted.capability,
        cwd: persisted.cwd, model: persisted.model, effort: persisted.effort, prompt: persisted.prompt,
        status: persisted.status, summary: persisted.summary, turnsUsed: persisted.turnsUsed,
        durationMs: persisted.durationMs, toolCalls: persisted.toolCalls, usage: persisted.usage,
        steps: [], mutated: persisted.mutated, resumedCount: persisted.resumedCount,
        completedAt: persisted.completedAt ?? persisted.updatedAt,
        messages: persisted.checkpointMessageCount > 0 ? [{}] : [],
      });
      ctx.ui.notify(`${detail}${artifactLines}`, "info");
      return;
    }
    ctx.ui.notify(`No subagent run found with id "${targetId}".`, "warning");
    return;
  }

  const inMemoryEntries = historyStore.list();
  const seenIds = new Set(inMemoryEntries.map((e) => e.id.toLowerCase()));
  const persistedEntries = historyStore
    .listPersistedRecoverable(ctx.cwd, { readonlyOnly: false })
    .filter((e) => !seenIds.has(e.id.toLowerCase()));
  const entries = [...inMemoryEntries, ...persistedEntries];
  if (entries.length === 0) {
    const mountedCount = loadMounted ? loadMounted().agents.length : 0;
    const mountedHint = mountedCount > 0 ? ` (${mountedCount} mounted agents; run /agents list to view)` : "";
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
    .map((a) => {
      const safeName = sanitizeSubagentDisplayText(a.name) || "agent";
      const safeDesc = a.description ? sanitizeSubagentDisplayText(a.description) : "";
      return `- ${safeName} [${formatAgentProfileBadge(a)}]${safeDesc ? `: ${safeDesc}` : ""}`;
    })
    .join("\n");
  ctx.ui.notify(`Mounted subagents (${mounted.agents.length}):\n${summary}`, "info");
}

type SlashSubagentTask = { agent?: string; prompt: string; resume?: string; allowWriteRecovery?: boolean };

async function runAndNotifySlashSubagent(
  ctx: ExtensionContext,
  startNotice: string,
  runTask: (task: SlashSubagentTask) => Promise<{ text: string; result?: SubagentResult; isError?: boolean; stale?: boolean }>,
  task: SlashSubagentTask,
  publishResultCard?: (text: string, result: SubagentResult) => boolean,
): Promise<void> {
  ctx.ui.notify(startNotice, "info");
  const outcome = await runTask(task);
  if (outcome.stale) return;
  if (outcome.result && publishResultCard?.(outcome.text, outcome.result)) return;
  const level = outcome.isError || outcome.result?.status !== "completed" ? "warning" : "info";
  ctx.ui.notify(sanitizeRedactedMultilineText(outcome.text), level);
}

async function handleResumeSubcommand(
  rawArgs: string,
  ctx: ExtensionContext,
  runTask: (task: SlashSubagentTask) => Promise<{ text: string; result?: SubagentResult; isError?: boolean; stale?: boolean }>,
  publishResultCard?: (text: string, result: SubagentResult) => boolean,
): Promise<void> {
  let rest = rawArgs.trim();
  let allowWriteRecovery = false;
  if (/^--allow-write-recovery(?:\s+|$)/.test(rest)) {
    allowWriteRecovery = true;
    rest = rest.slice("--allow-write-recovery".length).trim();
  }
  const match = /^(\S+)\s+([\s\S]+)$/.exec(rest);
  if (!match?.[1] || !match[2]?.trim()) {
    ctx.ui.notify("Usage: /agents resume [--allow-write-recovery] <run-id> <follow-up prompt>", "warning");
    return;
  }
  const normalizedId = match[1].replace(/^#/, "");
  await runAndNotifySlashSubagent(
    ctx,
    `Resuming isolated subagent #${normalizedId}...`,
    runTask,
    { resume: match[1], prompt: match[2].trim(), ...(allowWriteRecovery ? { allowWriteRecovery: true } : {}) },
    publishResultCard,
  );
}

function handleBgSubcommand(
  rawArgs: string,
  ctx: ExtensionContext,
  launchBackground?: (task: { agent?: string; prompt: string }) => { ok: true; bgId: string; role: string; capability: string } | { ok: false; errorText: string },
): void {
  const trimmed = rawArgs.trim();
  if (!trimmed) {
    ctx.ui.notify("Usage: /agents bg [@<agent>] <prompt>", "warning");
    return;
  }
  const parsed = parseDirectSlashPrompt(trimmed);
  if (!parsed.ok) {
    ctx.ui.notify("Usage: /agents bg [@<agent>] <prompt>", "warning");
    return;
  }
  if (!launchBackground) {
    ctx.ui.notify("Background subagent launch is unavailable in this session.", "warning");
    return;
  }
  const launched = launchBackground({ agent: parsed.agent, prompt: parsed.prompt });
  if (!launched.ok) {
    ctx.ui.notify(launched.errorText, "warning");
    return;
  }
  ctx.ui.notify(
    `Started background subagent #${launched.bgId} (@${launched.role} [${launched.capability}]). Inspect via /agents.`,
    "info",
  );
}

function parseDirectSlashPrompt(trimmed: string): { ok: true; agent?: string; prompt: string } | { ok: false; usage: string } {
  if (!trimmed.startsWith("@")) return { ok: true, prompt: trimmed };
  const atMatch = /^@(\S+)(?:\s+([\s\S]+))?$/.exec(trimmed);
  const agent = atMatch?.[1];
  const prompt = atMatch?.[2]?.trim() ?? "";
  if (!agent || !prompt) return { ok: false, usage: "Usage: /agents @<agent> <prompt>" };
  return { ok: true, agent, prompt };
}

function handleStopSubcommand(
  rawRunId: string,
  ctx: ExtensionContext,
  stopRunning?: (runId: string) => boolean,
): void {
  const runId = rawRunId.trim().replace(/^#/, "");
  if (!runId) {
    ctx.ui.notify("Usage: /agents stop <run-id>", "warning");
    return;
  }
  const stopped = stopRunning?.(runId) ?? false;
  ctx.ui.notify(stopped ? `Stopping subagent #${runId}...` : `No stoppable running subagent "${runId}".`, stopped ? "info" : "warning");
}

async function handleSteerSubcommand(
  rawArgs: string,
  ctx: ExtensionContext,
  steerRunning?: SubagentSteerFn,
): Promise<void> {
  const match = /^(\S+)\s+([\s\S]+)$/.exec(rawArgs.trim());
  if (!match?.[1] || !match[2]?.trim()) {
    ctx.ui.notify("Usage: /agents steer <run-id> <message>", "warning");
    return;
  }
  if (!steerRunning) {
    ctx.ui.notify("Subagent steering is unavailable in this session.", "warning");
    return;
  }
  const normalizedId = match[1].replace(/^#/, "");
  const outcome = await steerRunning(normalizedId, match[2].trim());
  if (outcome.ok) {
    ctx.ui.notify(`Queued steering message for #${normalizedId}.`, "info");
  } else {
    ctx.ui.notify(sanitizeSteerError(outcome.error), "warning");
  }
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
  steerRunning?: SubagentSteerFn;
  launchBackground?: (task: { agent?: string; prompt: string }) => { ok: true; bgId: string; role: string; capability: string } | { ok: false; errorText: string };
  publishResultCard?: (text: string, result: SubagentResult) => boolean;
  onOverrideCommand?: (kind: "model" | "effort", rawArgs: string) => Promise<void>;
  runTask: (task: SlashSubagentTask) => Promise<{ text: string; result?: SubagentResult; isError?: boolean; stale?: boolean }>;
};

function tryDispatchSyncSubagentSubcommand(trimmed: string, args: SubagentSlashArgs): boolean {
  if (trimmed === "help" || trimmed === "--help" || trimmed === "-h") {
    args.ctx.ui.notify(SUBAGENT_USAGE, "info");
    return true;
  }
  if (trimmed === "list") {
    handleListSubcommand(args.ctx, args.loadMounted);
    return true;
  }
  const bgMatch = /^bg(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (bgMatch) {
    handleBgSubcommand(bgMatch[1] ?? "", args.ctx, args.launchBackground);
    return true;
  }
  const stopMatch = /^stop(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (stopMatch) {
    handleStopSubcommand(stopMatch[1] ?? "", args.ctx, args.stopBackground);
    return true;
  }
  return false;
}

async function tryDispatchSubagentSubcommand(trimmed: string, args: SubagentSlashArgs): Promise<boolean> {
  if (tryDispatchSyncSubagentSubcommand(trimmed, args)) return true;
  const overrideMatch = /^(model|effort)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (overrideMatch && args.onOverrideCommand) {
    await args.onOverrideCommand(overrideMatch[1] as "model" | "effort", overrideMatch[2]?.trim() ?? "");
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
  const resumeMatch = /^resume(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (resumeMatch) {
    await handleResumeSubcommand(resumeMatch[1]?.trim() ?? "", args.ctx, args.runTask, args.publishResultCard);
    return true;
  }
  const steerMatch = /^steer(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (steerMatch) {
    await handleSteerSubcommand(steerMatch[1] ?? "", args.ctx, args.steerRunning);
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
  await runAndNotifySlashSubagent(args.ctx, notice, args.runTask, { agent: parsed.agent, prompt: parsed.prompt }, args.publishResultCard);
}

export function prepareSubagentOutputBody(res: SubagentResult): {
  readonly body: string;
  readonly spillArtifact?: SubagentArtifactRef;
} {
  const redactedSummary = res.summary ? redactHighConfidenceSecrets(res.summary).text : "";
  const redactedError = res.error ? redactHighConfidenceSecrets(res.error).text : undefined;
  const truncated = redactedSummary
    ? truncateHeadTail(redactedSummary, { maxChars: MAX_SINGLE_SUBAGENT_SUMMARY_CHARS, spillPrefix: "tea-subagent" })
    : undefined;
  const body =
    formatSubagentPartialBody(res.status, truncated?.text ?? "", redactedError, {
      turnsUsed: res.turnsUsed,
      toolCalls: res.toolCalls,
      steps: res.steps,
      lastStopReason: res.lastStopReason,
      mutated: res.mutated,
    }) || "(no summary returned)";
  return {
    body,
    ...(truncated?.fullOutputPath ? { spillArtifact: { kind: "spill" as const, path: truncated.fullOutputPath, label: "spilled output" } } : {}),
  };
}

export function formatSubagentOutput(
  toolLabel: string,
  res: SubagentResult,
  skippedSkills: ReadonlyArray<{ name: string; reason: string }> = [],
  preformattedBody?: string,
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
  const body = preformattedBody ?? prepareSubagentOutputBody(res).body;
  return `${parts.join(" ")}${warnings}\n\n${body}`;
}
