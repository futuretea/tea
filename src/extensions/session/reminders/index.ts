/**
 * Unified append-only session reminders extension:
 * 1. On-demand nested `AGENTS.md` / `CLAUDE.md` discovery on `tool_result`
 *    (branch-folded after compaction so `/compact` and `/tree` self-heal).
 * 2. Local date/timezone notice (`tea-date-notice`) on Turn 1, post-compaction,
 *    or midnight/timezone rollover.
 * 3. One-shot user-interruption notice (`tea-interruption-notice`) after abort.
 * 4. One-shot post-compaction active background task notice (`tea-bg-active-notice`).
 *
 * Strictly KV-cache safe: never mutates `systemPromptOptions` or returns `{ systemPrompt }`.
 */

import type { ExtensionAPI, ExtensionContext, ToolResultEvent, ToolResultEventResult } from "@earendil-works/pi-coding-agent";
import {
  NESTED_AGENTS_DISCLOSED_ENTRY_TYPE,
  discoverUndisclosedNestedAgentsFiles,
  extractAccessedPathsFromToolEvent,
  formatNestedAgentsReminder,
} from "../../../core/guard/context/nested-agents-md.js";
import {
  type ActiveBackgroundTaskSummary,
  BG_ACTIVE_NOTICE_MESSAGE_TYPE,
  DATE_NOTICE_MESSAGE_TYPE,
  type DisclosedDateState,
  INTERRUPTION_NOTICE_MESSAGE_TYPE,
  buildPostCompactionActiveBgNotice,
  buildUserInterruptionNotice,
  resolveDateTimeZoneNotice,
} from "../../../core/guard/context/session-reminders.js";
import { foldBranchAfterCompaction, getSessionBranchEntries } from "../branch-state.js";

export interface SessionRemindersDeps {
  readonly getActiveBackgroundTasks?: () => readonly ActiveBackgroundTaskSummary[];
  readonly now?: () => Date;
  readonly timeZone?: () => string | undefined;
}

interface ReminderRuntime {
  pendingInterruption: boolean;
  pendingPostCompactionBg: boolean;
}

function readDisclosedAgentsPaths(ctx: ExtensionContext): Set<string> {
  const entries = getSessionBranchEntries(ctx);
  return foldBranchAfterCompaction(entries, new Set<string>(), (acc, raw) => {
    if (!raw || typeof raw !== "object") return acc;
    const entry = raw as { type?: unknown; customType?: unknown; data?: { paths?: unknown } };
    if (entry.type !== "custom" || entry.customType !== NESTED_AGENTS_DISCLOSED_ENTRY_TYPE) return acc;
    if (!Array.isArray(entry.data?.paths)) return acc;
    for (const p of entry.data.paths) {
      if (typeof p === "string" && p) acc.add(p);
    }
    return acc;
  });
}

function readLastDisclosedDate(ctx: ExtensionContext): DisclosedDateState | undefined {
  const entries = getSessionBranchEntries(ctx);
  return foldBranchAfterCompaction<DisclosedDateState | undefined>(entries, undefined, (acc, raw) => {
    if (!raw || typeof raw !== "object") return acc;
    const entry = raw as {
      type?: unknown;
      customType?: unknown;
      details?: { localDate?: unknown; timeZone?: unknown };
    };
    if (entry.type !== "custom_message" || entry.customType !== DATE_NOTICE_MESSAGE_TYPE) return acc;
    if (typeof entry.details?.localDate === "string" && typeof entry.details?.timeZone === "string") {
      return { localDate: entry.details.localDate, timeZone: entry.details.timeZone };
    }
    return acc;
  });
}

function handleToolResultNestedAgents(
  pi: ExtensionAPI,
  event: ToolResultEvent,
  ctx: ExtensionContext,
): ToolResultEventResult | undefined {
  if (event.isError || !ctx.cwd) return undefined;
  const { accessedPaths, selfKnownAgentsPaths } = extractAccessedPathsFromToolEvent({
    toolName: event.toolName,
    input: event.input,
    cwd: ctx.cwd,
  });
  if (accessedPaths.length === 0 && selfKnownAgentsPaths.length === 0) return undefined;

  const disclosed = readDisclosedAgentsPaths(ctx);
  const newSelfKnown = selfKnownAgentsPaths.filter((p) => !disclosed.has(p));
  const selfKnownSet = new Set(selfKnownAgentsPaths);

  const discovered = discoverUndisclosedNestedAgentsFiles({
    accessedPaths,
    cwd: ctx.cwd,
    disclosedCanonicalPaths: disclosed,
    selfKnownCanonicalPaths: selfKnownSet,
  });

  const pathsToRecord = [...newSelfKnown, ...discovered.map((d) => d.canonicalPath)];
  if (pathsToRecord.length > 0 && typeof pi.appendEntry === "function") {
    pi.appendEntry(NESTED_AGENTS_DISCLOSED_ENTRY_TYPE, { paths: pathsToRecord });
  }
  if (discovered.length === 0) return undefined;

  const reminderText = formatNestedAgentsReminder(discovered);
  const existing = Array.isArray(event.content) ? [...event.content] : [];
  const nextContent = [...existing, { type: "text" as const, text: reminderText }];
  const structured = (event as { structuredContent?: unknown }).structuredContent;
  return structured !== undefined
    ? ({ content: nextContent, structuredContent: structured } as ToolResultEventResult)
    : { content: nextContent };
}

function buildBeforeAgentStartReminders(
  runtime: ReminderRuntime,
  ctx: ExtensionContext,
  deps: SessionRemindersDeps,
): { customType: string; content: string; display: false; details?: Record<string, unknown> } | undefined {
  const parts: string[] = [];
  let primaryCustomType = DATE_NOTICE_MESSAGE_TYPE;
  let primaryDetails: Record<string, unknown> | undefined;

  const dateNotice = resolveDateTimeZoneNotice({
    lastDisclosed: readLastDisclosedDate(ctx),
    now: deps.now?.() ?? new Date(),
    timeZone: deps.timeZone?.(),
  });
  if (dateNotice) {
    parts.push(dateNotice.content);
    primaryCustomType = DATE_NOTICE_MESSAGE_TYPE;
    primaryDetails = { ...dateNotice.details };
  }

  if (runtime.pendingInterruption) {
    runtime.pendingInterruption = false;
    parts.push(buildUserInterruptionNotice());
    if (!dateNotice) primaryCustomType = INTERRUPTION_NOTICE_MESSAGE_TYPE;
  }

  if (runtime.pendingPostCompactionBg) {
    runtime.pendingPostCompactionBg = false;
    const active = deps.getActiveBackgroundTasks?.() ?? [];
    const bgNotice = buildPostCompactionActiveBgNotice(active);
    if (bgNotice) {
      parts.push(bgNotice);
      if (!dateNotice && primaryCustomType === DATE_NOTICE_MESSAGE_TYPE) {
        primaryCustomType = BG_ACTIVE_NOTICE_MESSAGE_TYPE;
      }
    }
  }

  if (parts.length === 0) return undefined;
  return {
    customType: primaryCustomType,
    content: parts.join("\n\n"),
    display: false,
    ...(primaryDetails ? { details: primaryDetails } : {}),
  };
}

export function registerSessionRemindersExtension(
  pi: ExtensionAPI,
  _env: NodeJS.ProcessEnv = process.env,
  deps: SessionRemindersDeps = {},
): void {
  const runtime: ReminderRuntime = {
    pendingInterruption: false,
    pendingPostCompactionBg: false,
  };

  const reset = (): void => {
    runtime.pendingInterruption = false;
    runtime.pendingPostCompactionBg = false;
  };

  pi.on("session_start", reset);
  pi.on("session_tree", reset);
  pi.on("session_shutdown", reset);

  pi.on("session_compact", () => {
    runtime.pendingInterruption = false;
    runtime.pendingPostCompactionBg = (deps.getActiveBackgroundTasks?.().length ?? 0) > 0;
  });

  pi.on("turn_end", (event) => {
    const msg = (event as { message?: { role?: unknown; stopReason?: unknown } } | undefined)?.message;
    if (msg?.role === "assistant" && msg.stopReason === "aborted") {
      runtime.pendingInterruption = true;
    }
  });

  pi.on("agent_settled", (event) => {
    if ((event as { aborted?: unknown } | undefined)?.aborted === true) {
      runtime.pendingInterruption = true;
    }
  });

  pi.on("tool_result", (event, ctx) => handleToolResultNestedAgents(pi, event, ctx));

  pi.on("before_agent_start", (event, ctx) => {
    const typed = event as { messageType?: unknown } | undefined;
    if (typed?.messageType && typed.messageType !== "user") return undefined;
    const message = buildBeforeAgentStartReminders(runtime, ctx, deps);
    return message ? { message } : undefined;
  });
}
