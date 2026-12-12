import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type ResolvedAgentCards, formatAgentProfileBadge } from "../core/agent-cards.js";
import { type SubagentCapability } from "../core/config-layers.js";
import {
  type SubagentRunHistoryEntry,
  type SubagentRunHistoryStore,
  clipRedactedPreview,
  createEmptySubagentUsage,
  sumSubagentUsageTokens,
} from "../core/subagent-activity.js";
import {
  DEFAULT_SUBAGENT_MAX_TURNS,
  type SubagentActivityEvent,
  SubagentActivityLog,
  type SubagentLiveProgress,
  type SubagentResult,
  formatSubagentActivity,
} from "../core/subagent-policy.js";
import {
  type ActiveSubagentWidgetEntry,
  type PlainRenderComponent,
  type SubagentRenderOptions,
  type ToolResultLike,
  formatRelativeAge,
  formatSubagentDuration,
  formatSubagentStatusMeta,
  makeLinesComponent,
  renderActiveSubagentsWidgetLines,
  renderParallelCallLines,
  renderParallelResultLines,
  renderSubagentCallLines,
  renderSubagentResultLines,
} from "../core/subagent-render.js";
import { type FooterThemeAdapter, formatCompactTokens } from "../core/tui-footer.js";

const ACTIVE_WIDGET_KEY = "tea-subagents";

function canonicalizeCwd(cwd: string): string {
  const abs = resolve(cwd);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

export function resolveResumeTarget(
  rawResumeId: string,
  requestedAgent: string | undefined,
  cwd: string,
  historyStore: SubagentRunHistoryStore,
): { ok: true; entry: SubagentRunHistoryEntry } | { ok: false; error: string } {
  const entry = historyStore.get(rawResumeId);
  if (!entry) {
    const recent = historyStore.list().map((e) => e.id).join(", ") || "none";
    return { ok: false, error: `Unknown subagent run "${rawResumeId}". Recent session runs: ${recent}.` };
  }
  if (canonicalizeCwd(entry.cwd) !== canonicalizeCwd(cwd)) {
    return { ok: false, error: `Cannot resume run "${entry.id}" from a different working directory.` };
  }
  const normalizedRequested = requestedAgent?.trim();
  if (normalizedRequested && normalizedRequested !== (entry.agent ?? "")) {
    return {
      ok: false,
      error: `Cannot resume run "${entry.id}" (agent=${entry.agent ?? "default"}) with different agent "${normalizedRequested}".`,
    };
  }
  if (entry.messages.length === 0) {
    return { ok: false, error: `Run "${entry.id}" has no resumable conversation history.` };
  }
  return { ok: true, entry };
}

export function syncActiveSubagentsWidget(
  ctx: ExtensionContext,
  activeRuns: ReadonlyMap<string, ActiveSubagentWidgetEntry>,
): void {
  if (!ctx.hasUI) return;
  const ui = ctx.ui as {
    setWidget?: (
      key: string,
      content: ((tui: unknown, theme: FooterThemeAdapter) => PlainRenderComponent) | undefined,
    ) => void;
  };
  if (typeof ui.setWidget !== "function") return;
  if (activeRuns.size === 0) {
    ui.setWidget(ACTIVE_WIDGET_KEY, undefined);
    return;
  }
  const snapshot = [...activeRuns.values()];
  ui.setWidget(ACTIVE_WIDGET_KEY, (_tui, theme) =>
    makeLinesComponent((w) => renderActiveSubagentsWidgetLines(snapshot, w, theme)),
  );
}

export function createInitialSubagentProgress(args: {
  role: string;
  capability: SubagentCapability;
  model?: string;
  effort?: string;
  maxTurns?: number;
  startedAt: number;
}): SubagentLiveProgress {
  return {
    kind: "subagent_progress",
    role: args.role,
    capability: args.capability,
    model: args.model,
    effort: args.effort,
    turn: 1,
    maxTurns: args.maxTurns ?? DEFAULT_SUBAGENT_MAX_TURNS,
    startedAt: args.startedAt,
    toolCalls: 0,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
    steps: [],
    totalSteps: 0,
  };
}

export function createSingleActivityUpdater(args: {
  toolLabel: string;
  role: string;
  capability: SubagentCapability;
  model?: string;
  effort?: string;
  maxTurns: number;
  startedAt: number;
  onUpdate: ((partial: { content: Array<{ type: "text"; text: string }>; details: unknown }) => void) | undefined;
  onDetailChange?: (detail: string) => void;
}): (event: SubagentActivityEvent) => void {
  const log = new SubagentActivityLog();
  let currentTurn = 1;
  let latestUsage = createEmptySubagentUsage();
  return (event) => {
    currentTurn = event.turn;
    if (event.kind === "tool_call") log.recordToolCall(event.toolName ?? "tool", event.detail, event.toolCallId);
    else if (event.kind === "tool_blocked") {
      log.recordToolBlocked(event.toolName ?? "tool", event.detail ?? "blocked", event.toolCallId);
    } else if (event.kind === "tool_result") {
      log.recordToolResult(event.toolName ?? "tool", Boolean(event.isError), event.toolCallId);
    }
    if (event.usage) latestUsage = { ...event.usage };

    const usage = { ...latestUsage };
    const activityLine = formatSubagentActivity(event);
    if (event.kind !== "usage_update") {
      const detail = event.toolName ? `${event.toolName}${event.detail ? ` ${event.detail}` : ""}` : "thinking";
      args.onDetailChange?.(detail);
    }

    const progress: SubagentLiveProgress = {
      kind: "subagent_progress",
      role: args.role,
      capability: args.capability,
      model: args.model,
      effort: args.effort,
      turn: currentTurn,
      maxTurns: event.maxTurns || args.maxTurns,
      startedAt: args.startedAt,
      toolCalls: log.getTotalSteps(),
      usage,
      steps: log.getSteps(),
      totalSteps: log.getTotalSteps(),
    };
    args.onUpdate?.({
      content: [{ type: "text", text: `[${args.toolLabel}] Running @${args.role} [${args.capability}] (${activityLine})` }],
      details: progress,
    });
  };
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

const SUBAGENT_USAGE =
  "Usage: /subagent [@<agent>] <prompt> | resume <run-id> <prompt> | history [id] | list | help";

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

export function clampOptionalCeiling(requested: number | undefined, ceiling: number | undefined): number | undefined {
  if (requested !== undefined && ceiling !== undefined) return Math.min(requested, ceiling);
  return requested ?? ceiling;
}

const CAPABILITY_RANK: Record<SubagentCapability, number> = {
  readonly: 0,
  "readonly-shell": 1,
  shell: 2,
  write: 3,
};

export function clampCapabilityCeiling(
  current: SubagentCapability,
  ceiling: SubagentCapability | undefined,
): SubagentCapability {
  if (!ceiling) return current;
  return CAPABILITY_RANK[current] <= CAPABILITY_RANK[ceiling] ? current : ceiling;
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

export async function handleSubagentSlashCommand(args: {
  rawArgs: string;
  ctx: ExtensionContext;
  historyStore: SubagentRunHistoryStore;
  loadMounted: () => ResolvedAgentCards;
  runTask: (task: { agent?: string; prompt: string; resume?: string }) => Promise<{ text: string; result?: SubagentResult; isError?: boolean }>;
}): Promise<void> {
  const trimmed = args.rawArgs.trim();
  if (trimmed === "help" || trimmed === "--help" || trimmed === "-h") {
    args.ctx.ui.notify(SUBAGENT_USAGE, "info");
    return;
  }
  const historyMatch = /^history(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!trimmed || historyMatch) {
    await handleHistorySubcommand(historyMatch?.[1]?.trim() ?? "", args.ctx, args.historyStore, args.loadMounted);
    return;
  }
  if (trimmed === "list") {
    handleListSubcommand(args.ctx, args.loadMounted);
    return;
  }
  const resumeMatch = /^resume(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (resumeMatch) {
    await handleResumeSubcommand(resumeMatch[1]?.trim() ?? "", args.ctx, args.runTask);
    return;
  }
  const parsed = parseDirectSlashPrompt(trimmed);
  if (!parsed.ok) {
    args.ctx.ui.notify(parsed.usage, "warning");
    return;
  }
  const notice = parsed.agent ? `Starting isolated subagent @${parsed.agent}...` : "Starting isolated subagent...";
  await runAndNotifySlashSubagent(args.ctx, notice, args.runTask, { agent: parsed.agent, prompt: parsed.prompt });
}

function formatSubagentBody(summary: string, error: string | undefined): string {
  if (summary && error) return `${summary}\n\nError: ${error}`;
  if (error) return `Error: ${error}`;
  return summary || "(no summary returned)";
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

export function normalizeTaskId(rawId: string | undefined, agent: string | undefined, index: number, used: Set<string>): string {
  const base = rawId?.trim() || (agent?.trim() ? `${agent.trim()}-${index + 1}` : `task-${index + 1}`);
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let suffix = 2;
  while (used.has(`${base}#${suffix}`)) suffix += 1;
  const unique = `${base}#${suffix}`;
  used.add(unique);
  return unique;
}

export function persistRunHistory(
  historyStore: SubagentRunHistoryStore,
  result: SubagentResult,
  meta: { prompt: string; cwd: string; resumedId?: string },
): SubagentResult {
  const role = result.agent ?? "subagent";
  const recordPayload = {
    capability: result.capability,
    model: result.model,
    effort: result.effort,
    prompt: meta.prompt,
    status: result.status,
    summary: result.error
      ? result.summary
        ? `${result.summary}\n\nError: ${result.error}`
        : `Error: ${result.error}`
      : result.summary,
    turnsUsed: result.turnsUsed,
    durationMs: result.durationMs,
    toolCalls: result.toolCalls ?? result.steps?.length ?? 0,
    usage: result.usage ?? createEmptySubagentUsage(),
    steps: result.steps ?? [],
    mutated: result.mutated,
    completedAt: Date.now(),
    messages: [...(result.messages ?? [])],
  };

  const { messages: _omitted, ...publicResult } = result;
  if (meta.resumedId) {
    const updated = historyStore.updateResumed(meta.resumedId, recordPayload);
    return {
      ...publicResult,
      ...(updated ? { runId: updated.id } : {}),
      resumedFrom: meta.resumedId,
    };
  }
  const saved = historyStore.record({ ...recordPayload, role, agent: result.agent, cwd: meta.cwd });
  return { ...publicResult, runId: saved.id };
}

interface SubagentRenderContextLike {
  state?: Record<string, unknown>;
  outputPad?: number;
  invalidate?: () => void;
}

export interface SubagentBlinkController {
  isFilled(): boolean;
  track(key: object | undefined, active: boolean, invalidate?: () => void): void;
  stop(): void;
  activeCount(): number;
}

export function createSubagentBlinkController(): SubagentBlinkController {
  let filled = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  const activeInvalidators = new Map<object, () => void>();

  const stop = (): void => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    activeInvalidators.clear();
    filled = false;
  };

  const track = (key: object | undefined, active: boolean, invalidate?: () => void): void => {
    if (key) {
      if (active && invalidate) activeInvalidators.set(key, invalidate);
      else activeInvalidators.delete(key);
    }
    if (activeInvalidators.size === 0) {
      stop();
      return;
    }
    if (timer !== null) return;
    timer = setInterval(() => {
      if (activeInvalidators.size === 0) {
        stop();
        return;
      }
      filled = !filled;
      for (const cb of activeInvalidators.values()) cb();
    }, 500);
    timer.unref?.();
  };

  return {
    isFilled: () => filled,
    track,
    stop,
    activeCount: () => activeInvalidators.size,
  };
}

export function renderSubagentCallComponent(
  args: { agent?: string; prompt?: string; resume?: string } | undefined,
  theme: unknown,
  context?: unknown,
  blink?: SubagentBlinkController,
): PlainRenderComponent {
  const ctx = (context ?? {}) as SubagentRenderContextLike;
  const state = ctx.state;
  if (blink && !state?.__teaHasSubagentResult) {
    blink.track(state, true, ctx.invalidate);
  }
  return makeLinesComponent((w) => {
    if (state?.__teaHasSubagentResult) return [];
    return renderSubagentCallLines(args, w, theme as FooterThemeAdapter, {
      padX: ctx.outputPad ?? 1,
      runningFilled: blink?.isFilled() ?? false,
    });
  });
}

export function renderSubagentResultComponent(
  result: ToolResultLike,
  options: SubagentRenderOptions,
  theme: unknown,
  context?: unknown,
  blink?: SubagentBlinkController,
): PlainRenderComponent {
  const ctx = (context ?? {}) as SubagentRenderContextLike;
  if (ctx.state) ctx.state.__teaHasSubagentResult = true;
  blink?.track(ctx.state, options.isPartial, ctx.invalidate);
  return makeLinesComponent((w) =>
    renderSubagentResultLines(
      result,
      { ...options, padX: ctx.outputPad ?? 1, runningFilled: blink?.isFilled() ?? false },
      w,
      theme as FooterThemeAdapter,
    ),
  );
}

export function renderParallelCallComponent(
  args: { tasks?: ReadonlyArray<{ id?: string; agent?: string }> } | undefined,
  theme: unknown,
  context?: unknown,
  blink?: SubagentBlinkController,
): PlainRenderComponent {
  const ctx = (context ?? {}) as SubagentRenderContextLike;
  const state = ctx.state;
  if (blink && !state?.__teaHasSubagentResult) {
    blink.track(state, true, ctx.invalidate);
  }
  return makeLinesComponent((w) => {
    if (state?.__teaHasSubagentResult) return [];
    return renderParallelCallLines(args, w, theme as FooterThemeAdapter, {
      padX: ctx.outputPad ?? 1,
      runningFilled: blink?.isFilled() ?? false,
    });
  });
}

export function renderParallelResultComponent(
  result: ToolResultLike,
  options: SubagentRenderOptions,
  theme: unknown,
  context?: unknown,
  blink?: SubagentBlinkController,
): PlainRenderComponent {
  const ctx = (context ?? {}) as SubagentRenderContextLike;
  if (ctx.state) ctx.state.__teaHasSubagentResult = true;
  blink?.track(ctx.state, options.isPartial, ctx.invalidate);
  return makeLinesComponent((w) =>
    renderParallelResultLines(
      result,
      { ...options, padX: ctx.outputPad ?? 1, runningFilled: blink?.isFilled() ?? false },
      w,
      theme as FooterThemeAdapter,
    ),
  );
}
