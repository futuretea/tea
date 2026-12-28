import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { WorkflowRunSnapshot } from "../../core/workflow/run-snapshot.js";
import { findLatestBranchCustomEntryData, getSessionBranchEntries } from "../session/branch-state.js";

export const WORKFLOW_ACTIVE_RUN_ENTRY_TYPE = "tea-workflow-active-run";

export interface WorkflowObserverController {
  getTrackedPath(): string | null;
  pinRun(ctx: ExtensionContext, runPath: string, notifyOnTerminal?: boolean): WorkflowRunSnapshot | null;
  detachRun(ctx: ExtensionContext): void;
  refreshRun(ctx: ExtensionContext, options?: { notifyOnTerminal?: boolean; force?: boolean }): WorkflowRunSnapshot | null;
  syncFromBranchBash(ctx: ExtensionContext, notifyOnTerminal?: boolean): boolean;
  isEnabled(cwd: string): boolean;
  clearUi(ctx: ExtensionContext): void;
  getSessionEpoch?(): number;
  registerActivePanelCloser?(closer: (() => void) | null, expected?: () => void): void;
  registerActivePanelClearEffect?(clearEffect: (() => void) | null, expected?: () => void): void;
  isEffectsEnabled?(): boolean;
  now?(): number;
}

export interface SessionWorkflowRunState {
  readonly pinned: boolean;
  readonly runPath: string | null;
}

export interface BranchBashExecution {
  readonly index: number;
  readonly command: string;
  readonly output: string;
}

export function readSessionWorkflowRunPath(ctx: ExtensionContext): SessionWorkflowRunState {
  const data = findLatestBranchCustomEntryData<{ runPath?: unknown }>(ctx, [WORKFLOW_ACTIVE_RUN_ENTRY_TYPE]);
  if (!data || typeof data !== "object") {
    return { pinned: false, runPath: null };
  }
  if (data.runPath === null) {
    return { pinned: true, runPath: null };
  }
  if (typeof data.runPath === "string" && data.runPath.trim().length > 0) {
    return { pinned: true, runPath: data.runPath.trim() };
  }
  return { pinned: false, runPath: null };
}

export function readSessionActiveWorkflowRunPaths(ctx: ExtensionContext): string[] {
  const { runPath } = readSessionWorkflowRunPath(ctx);
  return runPath ? [runPath] : [];
}

/**
 * Walks the active branch in reverse and returns all bashExecution entries (newest-first)
 * occurring after the most recent WORKFLOW_ACTIVE_RUN_ENTRY_TYPE custom entry, so explicit
 * /workflow detach or /workflow attach is never undone by older !bash entries while still
 * finding an earlier !tea-workflow command followed by !git status.
 */
export function extractBashExecutionsSinceRunEntry(ctx: ExtensionContext): BranchBashExecution[] {
  const entries = getSessionBranchEntries(ctx);
  const out: BranchBashExecution[] = [];
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const raw = entries[i];
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as {
      type?: unknown;
      customType?: unknown;
      message?: { role?: unknown; command?: unknown; output?: unknown };
    };
    if (entry.type === "custom" && entry.customType === WORKFLOW_ACTIVE_RUN_ENTRY_TYPE) {
      break;
    }
    if (entry.type === "message" && entry.message?.role === "bashExecution") {
      const command = typeof entry.message.command === "string" ? entry.message.command : "";
      const output = typeof entry.message.output === "string" ? entry.message.output : "";
      if (command) out.push({ index: i, command, output });
    }
  }
  return out;
}
