import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import {
  isValidPlanId,
  readManagedPlanFile,
  resolveManagedPlanDir,
  resolveManagedPlanFilePath,
} from "../../core/config/plan-store.js";
import type { PlanModeGuardState } from "../../core/guard/plan-guard.js";
import { findLatestBranchCustomEntryData, readSessionReadonlyMode } from "../session/branch-state.js";

export const PLAN_STATE_ENTRY_TYPE = "tea-plan-state";
export const PLAN_NOTICE_MESSAGE_TYPE = "tea-plan-notice";
export const PLAN_STATUS_KEY = "tea-plan";

const MAX_INLINE_PLAN_SNAPSHOT_CHARS = 24_000;

export type PlanPhase = "idle" | "planning" | "reviewing" | "executing";

export interface PlanBranchState {
  readonly phase: PlanPhase;
  readonly planId?: string;
  readonly revision: number;
  readonly summary?: string;
  readonly approvedRevision?: number;
}

const VALID_PHASES = new Set<PlanPhase>(["idle", "planning", "reviewing", "executing"]);

export function isPlanExtensionEnabled(cwd: string, env: NodeJS.ProcessEnv): boolean {
  const { effective } = resolveEffectiveConfigCached(resolveTeaHome(env), cwd, env);
  return effective.bundledExtensions.plan !== false;
}

function readNonNegInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

export function readSessionPlanState(ctx: ExtensionContext): PlanBranchState {
  const raw = findLatestBranchCustomEntryData<Record<string, unknown>>(ctx, [PLAN_STATE_ENTRY_TYPE]);
  if (!raw || typeof raw !== "object") return { phase: "idle", revision: 0 };
  const phase = typeof raw.phase === "string" && VALID_PHASES.has(raw.phase as PlanPhase)
    ? (raw.phase as PlanPhase)
    : "idle";
  const planId = typeof raw.planId === "string" && isValidPlanId(raw.planId) ? raw.planId : undefined;
  if (phase !== "idle" && !planId) return { phase: "idle", revision: 0 };
  const revision = readNonNegInt(raw.revision) ?? 0;
  const summary = typeof raw.summary === "string" && raw.summary.trim() ? raw.summary.trim() : undefined;
  const approvedRevision = readNonNegInt(raw.approvedRevision);
  return {
    phase,
    ...(planId ? { planId } : {}),
    revision,
    ...(summary ? { summary } : {}),
    ...(approvedRevision !== undefined ? { approvedRevision } : {}),
  };
}

export function resolveActivePlanGuardState(
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  planEnabled?: boolean,
): PlanModeGuardState | undefined {
  if (planEnabled === false || (planEnabled === undefined && !isPlanExtensionEnabled(ctx.cwd, env))) return undefined;
  const state = readSessionPlanState(ctx);
  if (state.phase !== "planning" && state.phase !== "reviewing") return undefined;
  const teaHome = resolveTeaHome(env);
  if (!state.planId) return { active: true, allowPlanFileWrite: false, teaHome };
  const allowPlanFileWrite = state.phase === "planning";
  return {
    active: true,
    allowPlanFileWrite,
    teaHome,
    ...(allowPlanFileWrite
      ? {
          allowedPlanFilePath: resolveManagedPlanFilePath(teaHome, state.planId),
          allowedPlanDir: resolveManagedPlanDir(teaHome, state.planId),
        }
      : {}),
  };
}

export function isSessionPlanReadonlyActive(ctx: ExtensionContext, env: NodeJS.ProcessEnv): boolean {
  return Boolean(resolveActivePlanGuardState(ctx, env)?.active);
}

export function isEffectiveSessionReadonly(ctx: ExtensionContext, env: NodeJS.ProcessEnv): boolean {
  return readSessionReadonlyMode(ctx) || isSessionPlanReadonlyActive(ctx, env);
}

export function persistSessionPlanState(pi: ExtensionAPI, state: PlanBranchState): void {
  pi.appendEntry(PLAN_STATE_ENTRY_TYPE, state);
}

export function syncPlanUiStatus(ctx: ExtensionContext, state: PlanBranchState, enabled: boolean): void {
  const ui = ctx.ui as { setStatus?: (key: string, text: string | undefined) => void } | undefined;
  if (!enabled || state.phase === "idle" || state.phase === "executing") {
    ui?.setStatus?.(PLAN_STATUS_KEY, undefined);
    return;
  }
  ui?.setStatus?.(PLAN_STATUS_KEY, state.phase === "reviewing" ? "[PLAN:REVIEW]" : "[PLAN]");
}

export function restoreLastAnnouncedPlanKey(ctx: ExtensionContext): string | null {
  const sm = ctx.sessionManager as {
    buildContextEntries?: () => ReadonlyArray<{ type?: unknown; customType?: unknown; details?: { key?: unknown } }>;
    getBranch?: () => ReadonlyArray<{ type?: unknown; customType?: unknown; details?: { key?: unknown } }>;
    getEntries?: () => ReadonlyArray<{ type?: unknown; customType?: unknown; details?: { key?: unknown } }>;
  };
  const entries =
    typeof sm?.buildContextEntries === "function"
      ? sm.buildContextEntries()
      : typeof sm?.getBranch === "function"
        ? sm.getBranch()
        : sm?.getEntries?.() ?? [];
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry?.type === "custom_message" && entry.customType === PLAN_NOTICE_MESSAGE_TYPE) {
      if (typeof entry.details?.key === "string") return entry.details.key;
    }
  }
  return null;
}

function buildPlanningNoticeText(planPath: string): string {
  return [
    "[tea-plan] Plan mode is ACTIVE (project repository is strictly read-only until explicit user approval).",
    `- Write or revise the complete implementation plan ONLY at: ${planPath}`,
    "- Project file writes, mutating shell commands, and non-/tmp redirections are blocked (read-only commands and absolute literal /tmp/... redirections are allowed).",
    "- Read relevant source files first; clarify blocking ambiguities or high-impact tradeoffs with ask_user instead of guessing.",
    "- Keep the plan focused on a single deliverable slice (goals, non-goals, concrete file/module changes, risks/invariants, and final verification/review steps); simplify before submitting and omit speculative phases or unrequested promises.",
    "- For non-trivial changes, you may delegate a read-only subagent to review the plan file before calling plan_submit({ summary }) alone for user review and approval.",
  ].join("\n");
}

function buildExecutingNoticeText(teaHome: string, state: PlanBranchState): string {
  const planPath = state.planId ? resolveManagedPlanFilePath(teaHome, state.planId) : "";
  const loaded = state.planId ? readManagedPlanFile(teaHome, state.planId) : undefined;
  const finishDiscipline =
    "Initialize the session task graph with todo_write from the approved plan's key steps (using blockedBy for dependent steps), keep task statuses synced as you work, run the plan's declared build, test, and review/verification steps before concluding, and report any deviations or blockers explicitly instead of silently skipping them.";
  if (!loaded || !loaded.ok) {
    return `[tea-plan] Plan approved (rev ${state.approvedRevision ?? state.revision}). Workspace edits are now unlocked; follow the approved plan at ${planPath}. ${finishDiscipline}`;
  }
  const clipped =
    loaded.content.length > MAX_INLINE_PLAN_SNAPSHOT_CHARS
      ? `${loaded.content.slice(0, MAX_INLINE_PLAN_SNAPSHOT_CHARS)}\n\n[Plan truncated; read full plan at ${loaded.path}]`
      : loaded.content;
  return [
    `[tea-plan] Plan approved (rev ${state.approvedRevision ?? state.revision}). Workspace edits are now unlocked (subject to normal guardrails and gates). ${finishDiscipline}`,
    "",
    "Approved plan:",
    "",
    clipped,
  ].join("\n");
}

export function buildPlanTransitionNotice(
  state: PlanBranchState,
  teaHome: string,
  lastAnnouncedKey: string | null,
): {
  readonly nextKey: string | null;
  readonly message?: { customType: string; content: string; display: false; details: { key: string; phase: PlanPhase } };
} {
  if (state.phase === "idle") {
    if (!lastAnnouncedKey || lastAnnouncedKey === "idle") return { nextKey: lastAnnouncedKey };
    return {
      nextKey: "idle",
      message: {
        customType: PLAN_NOTICE_MESSAGE_TYPE,
        content: "[tea-plan] Plan mode is now OFF. Normal workspace edits are permitted again.",
        display: false,
        details: { key: "idle", phase: "idle" },
      },
    };
  }
  if (!state.planId) return { nextKey: lastAnnouncedKey };

  if (state.phase === "planning") {
    const key = `planning:${state.planId}:${state.revision}`;
    if (lastAnnouncedKey === key) return { nextKey: key };
    const planPath = resolveManagedPlanFilePath(teaHome, state.planId);
    return {
      nextKey: key,
      message: {
        customType: PLAN_NOTICE_MESSAGE_TYPE,
        content: buildPlanningNoticeText(planPath),
        display: false,
        details: { key, phase: "planning" },
      },
    };
  }

  if (state.phase === "reviewing") {
    const key = `reviewing:${state.planId}:${state.revision}`;
    if (lastAnnouncedKey === key) return { nextKey: key };
    return {
      nextKey: key,
      message: {
        customType: PLAN_NOTICE_MESSAGE_TYPE,
        content: "[tea-plan] The submitted plan is awaiting user review. Keep the workspace strictly read-only until approved or revised.",
        display: false,
        details: { key, phase: "reviewing" },
      },
    };
  }

  const key = `executing:${state.planId}:${state.approvedRevision ?? state.revision}`;
  if (lastAnnouncedKey === key) return { nextKey: key };
  return {
    nextKey: key,
    message: {
      customType: PLAN_NOTICE_MESSAGE_TYPE,
      content: buildExecutingNoticeText(teaHome, state),
      display: false,
      details: { key, phase: "executing" },
    },
  };
}
