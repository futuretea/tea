import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sanitizeTerminalInlineText } from "../../core/guard/terminal-sanitize.js";
import { redactHighConfidenceSecrets } from "../../core/guard/secret-redact.js";
import type { SubagentSteerResult } from "../../core/subagent-policy.js";

export type SubagentSteerFn = (runId: string, text: string) => Promise<SubagentSteerResult>;

export interface SteerableRunStore {
  hasRunning(id: string): boolean;
  steer(id: string, text: string): Promise<SubagentSteerResult>;
}

export interface InputUiLike {
  input?: (title: string, placeholder?: string, opts?: { signal?: AbortSignal }) => Promise<string | undefined>;
}

export function sanitizeSteerError(raw: string): string {
  return sanitizeTerminalInlineText(redactHighConfidenceSecrets(raw).text) || "Failed to steer subagent.";
}

export function createUnifiedSubagentSteerer(
  bgManager: SteerableRunStore,
  foregroundTracker?: SteerableRunStore,
): SubagentSteerFn {
  return async (rawRunId: string, text: string): Promise<SubagentSteerResult> => {
    const id = rawRunId.trim().replace(/^#/, "");
    if (!id) return { ok: false, error: "Subagent run id is required." };
    if (bgManager.hasRunning(id)) {
      return bgManager.steer(id, text);
    }
    if (foregroundTracker?.hasRunning(id)) {
      return foregroundTracker.steer(id, text);
    }
    return { ok: false, error: `No running subagent found with id "${id}".` };
  };
}

export async function promptAndSteerSubagentInPlace(params: {
  ctx: ExtensionContext;
  runId: string;
  role: string;
  steerRunning: SubagentSteerFn;
  signal: AbortSignal;
  isCurrent: () => boolean;
}): Promise<void> {
  const { ctx, runId, role, steerRunning, signal, isCurrent } = params;
  const ui = ctx.ui as InputUiLike | undefined;
  if (typeof ui?.input !== "function" || signal.aborted || !isCurrent()) return;
  const safeRole = sanitizeTerminalInlineText(role) || "subagent";
  const entered = await ui.input(`Steer #${runId} (@${safeRole})`, "Enter steering instruction...", { signal });
  if (signal.aborted || !isCurrent() || entered === undefined) return;
  const trimmed = entered.trim();
  if (!trimmed) return;
  const outcome = await steerRunning(runId, trimmed);
  if (!isCurrent()) return;
  if (outcome.ok) {
    ctx.ui?.notify?.(`Queued steering message for #${runId}.`, "info");
  } else {
    ctx.ui?.notify?.(sanitizeSteerError(outcome.error), "warning");
  }
}
