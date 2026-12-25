/**
 * Pure KV-cache-safe append-only `<system-reminder>` builders for dynamic
 * session signals that must never mutate the system prompt:
 * 1. Local date & timezone (initial Turn 1 / post-compaction + rollover delta).
 * 2. One-shot user-interruption notice after an aborted turn.
 * 3. One-shot post-compaction reminder of still-running background tasks.
 */

import { clipRedactedPreview } from "../redacted-preview.js";

export const DATE_NOTICE_MESSAGE_TYPE = "tea-date-notice";
export const INTERRUPTION_NOTICE_MESSAGE_TYPE = "tea-interruption-notice";
export const BG_ACTIVE_NOTICE_MESSAGE_TYPE = "tea-bg-active-notice";

export interface DisclosedDateState {
  readonly localDate: string;
  readonly timeZone: string;
}

export interface ActiveBackgroundTaskSummary {
  readonly id: string;
  readonly kind: "process" | "subagent";
  readonly label: string;
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;

export function formatLocalDateSnapshot(now: Date = new Date(), timeZone?: string): {
  readonly localDate: string;
  readonly weekday: string;
  readonly timeZone: string;
} {
  const tz = timeZone?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "long",
    }).formatToParts(now);
    const year = parts.find((p) => p.type === "year")?.value ?? String(now.getFullYear());
    const month = parts.find((p) => p.type === "month")?.value ?? String(now.getMonth() + 1).padStart(2, "0");
    const day = parts.find((p) => p.type === "day")?.value ?? String(now.getDate()).padStart(2, "0");
    const weekday = parts.find((p) => p.type === "weekday")?.value ?? WEEKDAYS[now.getDay()] ?? "Monday";
    return { localDate: `${year}-${month}-${day}`, weekday, timeZone: tz };
  } catch {
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, "0");
    const d = String(now.getDate()).padStart(2, "0");
    return { localDate: `${y}-${m}-${d}`, weekday: WEEKDAYS[now.getDay()] ?? "Monday", timeZone: tz };
  }
}

/**
 * Computes a KV-cache-safe date/timezone `<system-reminder>` when absent on the
 * active post-compaction branch or when the local date or timezone changed.
 */
export function resolveDateTimeZoneNotice(args: {
  readonly lastDisclosed?: DisclosedDateState;
  readonly now?: Date;
  readonly timeZone?: string;
}): {
  readonly content: string;
  readonly details: DisclosedDateState;
} | null {
  const current = formatLocalDateSnapshot(args.now ?? new Date(), args.timeZone);
  const prev = args.lastDisclosed;
  if (prev && prev.localDate === current.localDate && prev.timeZone === current.timeZone) {
    return null;
  }
  const details: DisclosedDateState = { localDate: current.localDate, timeZone: current.timeZone };
  const body = prev
    ? `The local date or timezone has changed. Today's date is now ${current.localDate} (${current.weekday}) in timezone ${current.timeZone}.`
    : `Today's date is ${current.localDate} (${current.weekday}) in the local machine's timezone (${current.timeZone}).`;
  return {
    content: `<system-reminder>\n${body}\n</system-reminder>`,
    details,
  };
}

/**
 * One-shot reminder informing the model that the previous turn was aborted by
 * the user before completion (since Pi strips aborted assistant messages).
 */
export function buildUserInterruptionNotice(): string {
  return [
    "<system-reminder>",
    "The previous turn was interrupted before completion; any partial output or tool calls from that turn may be incomplete. Treat the user's next message as the continuation.",
    "</system-reminder>",
  ].join("\n");
}

/**
 * One-shot post-compaction reminder listing active background processes or
 * subagents so the model does not start duplicate long-running tasks.
 */
export function buildPostCompactionActiveBgNotice(tasks: readonly ActiveBackgroundTaskSummary[]): string | null {
  if (tasks.length === 0) return null;
  const lines = tasks.slice(0, 12).map((task) => {
    const safeId = clipRedactedPreview(task.id, 60) || "task";
    const safeLabel = clipRedactedPreview(task.label, 120) || "background task";
    return `- [${task.kind}] ${safeId}: ${safeLabel}`;
  });
  const overflow = tasks.length > 12 ? `\n- ... and ${tasks.length - 12} more running task(s)` : "";
  return [
    "<system-reminder>",
    "The following background task(s) are still running after context compaction (inspect or stop them instead of starting duplicates):",
    ...lines,
    ...(overflow ? [overflow.trimStart()] : []),
    "</system-reminder>",
  ].join("\n");
}
