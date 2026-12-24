import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  type TodoBranchState,
  type TodoPlanRef,
  type TodoTaskInput,
  analyzeTodoGraph,
  formatTodoResumeNotice,
  validateAndNormalizeTodoTasks,
} from "../../../core/tui/todo/graph.js";
import { findLatestBranchCustomEntryData } from "../../session/branch-state.js";

export const TODO_STATE_ENTRY_TYPE = "tea-todo-state";
export const TODO_NOTICE_MESSAGE_TYPE = "tea-todo-notice";
export const TODO_WIDGET_KEY = "tea-todo-active";

export interface TodoContextSnapshot {
  readonly revision: number;
  readonly cleared: boolean;
}

export interface TodoNoticeMessage {
  readonly customType: string;
  readonly content: string;
  readonly display: false;
  readonly details: {
    readonly revision: number;
    readonly kind: "resume" | "cleared";
  };
}

interface ContextEntryLike {
  readonly type?: unknown;
  readonly id?: unknown;
  readonly customType?: unknown;
  readonly details?: { readonly revision?: unknown; readonly kind?: unknown };
  readonly message?: {
    readonly role?: unknown;
    readonly toolName?: unknown;
    readonly details?: { readonly revision?: unknown; readonly cleared?: unknown };
  };
}

interface SessionManagerContextLike {
  readonly buildContextEntries?: () => ReadonlyArray<ContextEntryLike>;
  readonly getBranch?: () => ReadonlyArray<ContextEntryLike>;
  readonly getEntries?: () => ReadonlyArray<ContextEntryLike>;
}

function readNonNegInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

function parsePlanRef(raw: unknown): TodoPlanRef | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const rec = raw as Record<string, unknown>;
  const planId = typeof rec.planId === "string" && rec.planId.trim() ? rec.planId.trim() : undefined;
  const revision = readNonNegInt(rec.revision);
  if (!planId || revision === undefined) return undefined;
  return { planId, revision };
}

export function createEmptyTodoState(revision = 0): TodoBranchState {
  return { revision, tasks: [] };
}

export function readSessionTodoState(ctx: ExtensionContext): TodoBranchState {
  const raw = findLatestBranchCustomEntryData<Record<string, unknown>>(ctx, [TODO_STATE_ENTRY_TYPE]);
  if (!raw || typeof raw !== "object") return createEmptyTodoState(0);
  const revision = readNonNegInt(raw.revision) ?? 0;
  const updatedAt = typeof raw.updatedAt === "string" && raw.updatedAt.trim() ? raw.updatedAt : undefined;
  const planRef = parsePlanRef(raw.planRef);
  const rawTasks = Array.isArray(raw.tasks) ? (raw.tasks as TodoTaskInput[]) : [];
  const validated = validateAndNormalizeTodoTasks(rawTasks);
  if (!validated.ok) return createEmptyTodoState(revision);
  return {
    revision,
    tasks: validated.tasks,
    ...(updatedAt ? { updatedAt } : {}),
    ...(planRef ? { planRef } : {}),
  };
}

export function persistSessionTodoState(pi: ExtensionAPI, state: TodoBranchState): void {
  pi.appendEntry(TODO_STATE_ENTRY_TYPE, state);
}

function getContextWindowEntries(ctx: ExtensionContext): ReadonlyArray<ContextEntryLike> {
  const sm = ctx.sessionManager as unknown as SessionManagerContextLike | undefined;
  try {
    if (typeof sm?.buildContextEntries === "function") return sm.buildContextEntries();
    if (typeof sm?.getBranch === "function") return sm.getBranch();
    if (typeof sm?.getEntries === "function") return sm.getEntries();
  } catch {
    return [];
  }
  return [];
}

/**
 * Inspects the active post-compaction context window (`buildContextEntries()`) to find the
 * latest todo revision currently visible to the LLM (either via a `todo_write` toolResult
 * or a hidden `tea-todo-notice` custom message).
 */
export function restoreLastContextTodoState(ctx: ExtensionContext): TodoContextSnapshot | null {
  const entries = getContextWindowEntries(ctx);
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "custom_message" && entry.customType === TODO_NOTICE_MESSAGE_TYPE) {
      const rev = readNonNegInt(entry.details?.revision);
      if (rev !== undefined) {
        return { revision: rev, cleared: entry.details?.kind === "cleared" };
      }
    }
    if (
      entry.type === "message" &&
      entry.message?.role === "toolResult" &&
      entry.message.toolName === "todo_write"
    ) {
      const rev = readNonNegInt(entry.message.details?.revision);
      if (rev !== undefined) {
        return { revision: rev, cleared: entry.message.details?.cleared === true };
      }
    }
  }
  return null;
}

/**
 * Decides whether to append a hidden `display: false` tail notice on `before_agent_start`:
 * - When compaction evicted the latest active task graph from the LLM window -> re-inject full graph.
 * - When the user cleared tasks manually while the model still remembers active tasks -> notify clear.
 * - When the model already has the latest revision in context -> emit nothing (preserves prompt cache).
 */
export function buildTodoContextSyncNotice(
  state: TodoBranchState,
  lastContext: TodoContextSnapshot | null,
): {
  readonly nextContext: TodoContextSnapshot | null;
  readonly message?: TodoNoticeMessage;
} {
  if (state.tasks.length === 0) {
    if (lastContext && !lastContext.cleared) {
      return {
        nextContext: { revision: state.revision, cleared: true },
        message: {
          customType: TODO_NOTICE_MESSAGE_TYPE,
          content: "[tea-todo] The user cleared the session task list.",
          display: false,
          details: { revision: state.revision, kind: "cleared" },
        },
      };
    }
    return { nextContext: lastContext };
  }

  const analysis = analyzeTodoGraph(state.tasks);
  if (analysis.stats.remaining === 0) {
    return { nextContext: lastContext };
  }

  if (lastContext && !lastContext.cleared && lastContext.revision === state.revision) {
    return { nextContext: lastContext };
  }

  return {
    nextContext: { revision: state.revision, cleared: false },
    message: {
      customType: TODO_NOTICE_MESSAGE_TYPE,
      content: formatTodoResumeNotice(state),
      display: false,
      details: { revision: state.revision, kind: "resume" },
    },
  };
}

export interface TodoContextMessageLike {
  readonly role?: unknown;
  readonly customType?: unknown;
  readonly toolName?: unknown;
  readonly content?: unknown;
  readonly details?: { readonly revision?: unknown; readonly kind?: unknown; readonly cleared?: unknown };
}

function hasPendingToolCallTail(messages: readonly TodoContextMessageLike[]): boolean {
  const last = messages[messages.length - 1];
  if (!last || last.role !== "assistant" || !Array.isArray(last.content)) return false;
  return last.content.some(
    (part) => Boolean(part && typeof part === "object" && (part as { type?: unknown }).type === "toolCall"),
  );
}

export function contextMessagesHaveTodoRevision(
  messages: readonly TodoContextMessageLike[],
  revision: number,
): boolean {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || typeof msg !== "object") continue;
    if (msg.role === "custom" && msg.customType === TODO_NOTICE_MESSAGE_TYPE) {
      if (readNonNegInt(msg.details?.revision) === revision && msg.details?.kind === "resume") return true;
    }
    if (msg.role === "toolResult" && msg.toolName === "todo_write") {
      if (readNonNegInt(msg.details?.revision) === revision && msg.details?.cleared !== true) return true;
    }
  }
  return false;
}

/**
 * Builds an in-flight custom message appended via Pi's `context` hook after mid-run
 * auto-compaction (threshold/overflow retry) where `before_agent_start` does not re-fire.
 */
export function buildMidRunTodoResumeMessage(
  state: TodoBranchState,
  messages: readonly TodoContextMessageLike[],
): (TodoNoticeMessage & { readonly role: "custom"; readonly timestamp: number }) | undefined {
  if (state.tasks.length === 0) return undefined;
  if (analyzeTodoGraph(state.tasks).stats.remaining === 0) return undefined;
  if (hasPendingToolCallTail(messages)) return undefined;
  if (contextMessagesHaveTodoRevision(messages, state.revision)) return undefined;
  return {
    role: "custom",
    customType: TODO_NOTICE_MESSAGE_TYPE,
    content: formatTodoResumeNotice(state),
    display: false,
    details: { revision: state.revision, kind: "resume" },
    timestamp: Date.now(),
  };
}
