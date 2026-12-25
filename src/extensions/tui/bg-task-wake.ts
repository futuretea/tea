import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BgProcessManager, BgTaskEvent, BgTaskRecord } from "../../core/tui/bg-process-manager.js";
import { formatBgTaskSummaryLine, renderBgResultLines } from "../../core/tui/bg-tasks-panel.js";
import { makeToggleableLinesComponent } from "../../core/tui/action-hint.js";
import type { FooterThemeAdapter } from "../../core/tui/tui-primitives.js";
import {
  type BgNotificationItem,
  createBgNotificationHost,
} from "../session/bg-notification-delivery.js";

export const BG_TASK_WAKE_MESSAGE_TYPE = "tea-bg-task-exit";

const WAKE_LOG_TAIL_LINES = 20;
const WAKE_LOG_SECTION_MAX_CHARS = 3500;

export interface BgTaskWakeController {
  arm(taskId: string, ctx: ExtensionContext): void;
  markConsumed(taskId: string): void;
}

interface BgTaskWakePayload {
  readonly task: BgTaskRecord;
  readonly content: string;
}

function buildWakeContent(manager: BgProcessManager, task: BgTaskRecord): string {
  const summary = `[background task ${task.id} finished] ${formatBgTaskSummaryLine(task)}`;
  const hint = `Inspect full logs with background_task(action="logs", id="${task.id}").`;
  const found = manager.getLogs(task.id, WAKE_LOG_TAIL_LINES);
  const rawLogs = found ? found.lines.join("\n") : "";
  const logSection =
    rawLogs.length > WAKE_LOG_SECTION_MAX_CHARS ? rawLogs.slice(-WAKE_LOG_SECTION_MAX_CHARS) : rawLogs;
  return logSection ? `${summary}\n${logSection}\n${hint}` : `${summary}\n${hint}`;
}

function buildWakeBatchMessage(items: ReadonlyArray<BgNotificationItem<BgTaskWakePayload>>): {
  content: string;
  details: Record<string, unknown>;
} {
  if (items.length === 1) {
    const only = items[0]!;
    const { task, content } = only.payload;
    return {
      content,
      details: {
        taskId: task.id,
        status: task.status,
        exitCode: task.exitCode,
        signal: task.signal,
      },
    };
  }
  const anyFailed = items.some((item) => item.payload.task.status === "failed");
  const header = `[${items.length} background tasks finished]`;
  const content = `${header}\n\n${items.map((item) => item.payload.content).join("\n\n")}`;
  return {
    content,
    details: {
      batch: true,
      count: items.length,
      taskIds: items.map((item) => item.id),
      status: anyFailed ? "failed" : "exited",
      tasks: items.map((item) => ({
        taskId: item.payload.task.id,
        status: item.payload.task.status,
        exitCode: item.payload.task.exitCode,
        signal: item.payload.task.signal,
      })),
    },
  };
}

function registerBgTaskWakeRenderer(pi: ExtensionAPI): void {
  if (typeof pi.registerMessageRenderer !== "function") return;
  pi.registerMessageRenderer(BG_TASK_WAKE_MESSAGE_TYPE, (message, options, theme) => {
    const contentText = typeof message.content === "string" ? message.content : "";
    const status = (message.details as { status?: unknown } | undefined)?.status;
    return makeToggleableLinesComponent(Boolean(options?.expanded), (width, isExpanded) =>
      renderBgResultLines(contentText, width, theme as FooterThemeAdapter, {
        expanded: isExpanded,
        isError: status === "failed",
        padX: 1,
      }),
    );
  });
}

interface WakeControllerState {
  epoch: number;
  activeCtx: ExtensionContext | null;
  disposed: boolean;
  unsubscribe: (() => void) | null;
  readonly armed: Map<string, number>;
}

function handleWakeManagerEvent(
  event: BgTaskEvent,
  state: WakeControllerState,
  manager: BgProcessManager,
  deliveryHost: ReturnType<typeof createBgNotificationHost<BgTaskWakePayload>>,
): void {
  const task = event.task;
  if (!task) return;
  if (event.kind === "stopped") {
    state.armed.delete(task.id);
    deliveryHost.markConsumed(task.id);
    return;
  }
  if (event.kind !== "exited") return;
  const entryEpoch = state.armed.get(task.id);
  if (entryEpoch === undefined) return;
  state.armed.delete(task.id);
  if (state.disposed || entryEpoch !== state.epoch || !state.activeCtx) return;
  deliveryHost.notifyReady(
    task.id,
    { task, content: buildWakeContent(manager, task) },
    state.activeCtx,
    task.endedAt ?? Date.now(),
  );
}

export function createBgTaskWakeController(
  pi: ExtensionAPI,
  manager: BgProcessManager,
): BgTaskWakeController {
  const state: WakeControllerState = {
    epoch: 0,
    activeCtx: null,
    disposed: false,
    unsubscribe: null,
    armed: new Map<string, number>(),
  };

  const deliveryHost = createBgNotificationHost<BgTaskWakePayload>({
    pi,
    customType: BG_TASK_WAKE_MESSAGE_TYPE,
    manageSessionLifecycle: false,
    measureItemChars: (item) => item.payload.content.length,
    buildMessage: (items) => buildWakeBatchMessage(items),
    // Fail open to the existing notifyBgTaskTransition toast; never throw into manager emit.
    onDeliveryError: () => {},
  });

  const subscribeManager = (): void => {
    if (state.disposed || state.unsubscribe) return;
    state.unsubscribe = manager.subscribe((event) => handleWakeManagerEvent(event, state, manager, deliveryHost));
  };

  pi.on("session_start", (_event, ctx) => {
    state.epoch += 1;
    state.armed.clear();
    state.activeCtx = ctx;
    state.disposed = false;
    deliveryHost.activate();
    deliveryHost.reset();
    subscribeManager();
  });
  pi.on("session_tree", (_event, ctx) => {
    state.epoch += 1;
    state.armed.clear();
    state.activeCtx = ctx;
    deliveryHost.reset();
  });
  pi.on("session_shutdown", () => {
    state.epoch += 1;
    state.armed.clear();
    state.disposed = true;
    state.activeCtx = null;
    deliveryHost.dispose();
    state.unsubscribe?.();
    state.unsubscribe = null;
  });

  registerBgTaskWakeRenderer(pi);
  subscribeManager();

  return {
    arm(taskId: string, ctx: ExtensionContext): void {
      if (state.disposed || !taskId) return;
      state.activeCtx = ctx;
      state.armed.set(taskId, state.epoch);
    },
    markConsumed(taskId: string): void {
      if (!taskId) return;
      state.armed.delete(taskId);
      deliveryHost.markConsumed(taskId);
    },
  };
}
