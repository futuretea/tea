import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BgProcessManager, BgTaskEvent, BgTaskRecord } from "../../core/tui/bg-process-manager.js";
import { formatBgTaskSummaryLine, renderBgResultLines } from "../../core/tui/bg-tasks-panel.js";
import { makeToggleableLinesComponent } from "../../core/tui/action-hint.js";
import type { FooterThemeAdapter } from "../../core/tui/tui-primitives.js";

export const BG_TASK_WAKE_MESSAGE_TYPE = "tea-bg-task-exit";

const WAKE_LOG_TAIL_LINES = 20;
const WAKE_LOG_SECTION_MAX_CHARS = 3500;

export interface BgTaskWakeController {
  arm(taskId: string, ctx: ExtensionContext): void;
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

export function createBgTaskWakeController(
  pi: ExtensionAPI,
  manager: BgProcessManager,
): BgTaskWakeController {
  let epoch = 0;
  let activeCtx: ExtensionContext | null = null;
  let disposed = false;
  let unsubscribe: (() => void) | null = null;
  const armed = new Map<string, number>();

  const handleManagerEvent = (event: BgTaskEvent): void => {
    const task = event.task;
    if (!task) return;
    if (event.kind === "stopped") {
      armed.delete(task.id);
      return;
    }
    if (event.kind !== "exited") return;
    const entryEpoch = armed.get(task.id);
    if (entryEpoch === undefined) return;
    // Consume before delivering so duplicate/late exit notifications can never fire twice.
    armed.delete(task.id);
    if (disposed || entryEpoch !== epoch || !activeCtx) return;
    try {
      if (typeof pi.sendMessage !== "function") return;
      pi.sendMessage(
        {
          customType: BG_TASK_WAKE_MESSAGE_TYPE,
          content: buildWakeContent(manager, task),
          display: true,
          details: { taskId: task.id, status: task.status, exitCode: task.exitCode, signal: task.signal },
        },
        { triggerTurn: true, deliverAs: "followUp" },
      );
    } catch {
      // Fail open to the existing notifyBgTaskTransition toast; never throw into manager emit.
      return;
    }
  };

  const subscribeManager = (): void => {
    if (disposed || unsubscribe) return;
    unsubscribe = manager.subscribe(handleManagerEvent);
  };

  pi.on("session_start", (_event, ctx) => {
    epoch += 1;
    armed.clear();
    activeCtx = ctx;
    disposed = false;
    subscribeManager();
  });
  pi.on("session_tree", (_event, ctx) => {
    epoch += 1;
    armed.clear();
    activeCtx = ctx;
  });
  pi.on("session_shutdown", () => {
    epoch += 1;
    armed.clear();
    disposed = true;
    activeCtx = null;
    unsubscribe?.();
    unsubscribe = null;
  });

  registerBgTaskWakeRenderer(pi);
  subscribeManager();

  return {
    arm(taskId: string, ctx: ExtensionContext): void {
      if (disposed || !taskId) return;
      activeCtx = ctx;
      armed.set(taskId, epoch);
    },
  };
}
