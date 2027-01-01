import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import {
  type SubagentEffort,
  type TeamPlanHandoffMode,
  VALID_SUBAGENT_EFFORTS,
} from "../../core/config-schema.js";
import {
  isValidPlanId,
  readManagedPlanFile,
  resolveManagedPlanDir,
  resolveManagedPlanFilePath,
} from "../../core/config/plan-store.js";
import type { PlanModeGuardState } from "../../core/guard/plan-guard.js";
import { redactHighConfidenceSecrets } from "../../core/guard/secret-redact.js";
import { sanitizeTerminalInlineText } from "../../core/guard/terminal-sanitize.js";
import { findLatestBranchCustomEntryData, getSessionBranchEntries, readSessionReadonlyMode } from "../session/branch-state.js";

export const PLAN_STATE_ENTRY_TYPE = "tea-plan-state";
export const PLAN_NOTICE_MESSAGE_TYPE = "tea-plan-notice";
export const PLAN_STATUS_KEY = "tea-plan";
export const PLAN_SPARSE_REFRESH_TURNS = 5;

const MAX_INLINE_PLAN_SNAPSHOT_CHARS = 24_000;
const MAX_PLAN_APPROACH_OPTIONS = 6;

export type PlanPhase = "idle" | "planning" | "reviewing" | "executing";

export interface PlanApproachOption {
  readonly label: string;
  readonly description?: string;
}

export interface PlanPreviousMainModel {
  readonly provider: string;
  readonly id: string;
  readonly thinkingLevel?: SubagentEffort;
}

export interface PlanBranchState {
  readonly phase: PlanPhase;
  readonly planId?: string;
  readonly revision: number;
  readonly summary?: string;
  readonly approvedRevision?: number;
  readonly options?: readonly PlanApproachOption[];
  readonly selectedOption?: string;
  readonly handoffMode?: TeamPlanHandoffMode;
  readonly switchedToWorker?: boolean;
  readonly previousMainModel?: PlanPreviousMainModel;
  readonly deferredLeaderSwitch?: boolean;
}

const VALID_PHASES = new Set<PlanPhase>(["idle", "planning", "reviewing", "executing"]);
const VALID_EFFORTS = new Set<string>(VALID_SUBAGENT_EFFORTS);

export function isPlanExtensionEnabled(cwd: string, env: NodeJS.ProcessEnv): boolean {
  const { effective } = resolveEffectiveConfigCached(resolveTeaHome(env), cwd, env);
  return effective.bundledExtensions.plan !== false;
}

function readNonNegInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

function redactAndSanitizeInline(value: string, maxChars: number): string {
  // Redact BEFORE flattening newlines or slicing (REVIEW.md Pitfall #10).
  return sanitizeTerminalInlineText(redactHighConfidenceSecrets(value).text).slice(0, maxChars).trim();
}

export function normalizePlanSubmitOptions(raw: unknown): PlanApproachOption[] | undefined {
  if (!Array.isArray(raw) || raw.length < 2) return undefined;
  const out: PlanApproachOption[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as { label?: unknown; description?: unknown };
    const label = typeof rec.label === "string" ? redactAndSanitizeInline(rec.label, 80) : "";
    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const desc = typeof rec.description === "string" ? redactAndSanitizeInline(rec.description, 160) : "";
    out.push(desc ? { label, description: desc } : { label });
    if (out.length >= MAX_PLAN_APPROACH_OPTIONS) break;
  }
  return out.length >= 2 ? out : undefined;
}

function readOptionalTrimmed(value: unknown, sanitizeMax?: number): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  if (sanitizeMax === undefined) return value.trim();
  return redactAndSanitizeInline(value, sanitizeMax) || undefined;
}

function parsePreviousMainModel(raw: unknown): PlanPreviousMainModel | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as { provider?: unknown; id?: unknown; thinkingLevel?: unknown };
  const provider = typeof rec.provider === "string" ? rec.provider.trim() : "";
  const id = typeof rec.id === "string" ? rec.id.trim() : "";
  if (!provider || !id) return undefined;
  const level = typeof rec.thinkingLevel === "string" && VALID_EFFORTS.has(rec.thinkingLevel.trim().toLowerCase())
    ? (rec.thinkingLevel.trim().toLowerCase() as SubagentEffort)
    : undefined;
  return { provider, id, ...(level ? { thinkingLevel: level } : {}) };
}

function parseOptionalPlanFields(raw: Record<string, unknown>): Omit<PlanBranchState, "phase" | "planId" | "revision"> {
  const out: {
    summary?: string;
    approvedRevision?: number;
    options?: PlanBranchState["options"];
    selectedOption?: string;
    handoffMode?: TeamPlanHandoffMode;
    switchedToWorker?: boolean;
    previousMainModel?: PlanBranchState["previousMainModel"];
    deferredLeaderSwitch?: boolean;
  } = {};
  const summary = readOptionalTrimmed(raw.summary);
  if (summary) out.summary = summary;
  const approvedRevision = readNonNegInt(raw.approvedRevision);
  if (approvedRevision !== undefined) out.approvedRevision = approvedRevision;
  const options = normalizePlanSubmitOptions(raw.options);
  if (options) out.options = options;
  const selectedOption = readOptionalTrimmed(raw.selectedOption, 80);
  if (selectedOption) out.selectedOption = selectedOption;
  if (raw.handoffMode === "compact" || raw.handoffMode === "keep") out.handoffMode = raw.handoffMode;
  if (raw.switchedToWorker === true) out.switchedToWorker = true;
  const previousMainModel = parsePreviousMainModel(raw.previousMainModel);
  if (previousMainModel) out.previousMainModel = previousMainModel;
  if (raw.deferredLeaderSwitch === true) out.deferredLeaderSwitch = true;
  return out;
}

export function readSessionPlanState(ctx: ExtensionContext): PlanBranchState {
  const raw = findLatestBranchCustomEntryData<Record<string, unknown>>(ctx, [PLAN_STATE_ENTRY_TYPE]);
  if (!raw || typeof raw !== "object") return { phase: "idle", revision: 0 };
  const phase: PlanPhase = typeof raw.phase === "string" && VALID_PHASES.has(raw.phase as PlanPhase)
    ? (raw.phase as PlanPhase)
    : "idle";
  const planId = typeof raw.planId === "string" && isValidPlanId(raw.planId) ? raw.planId : undefined;
  if (phase !== "idle" && !planId) return { phase: "idle", revision: 0 };
  return {
    phase,
    ...(planId ? { planId } : {}),
    revision: readNonNegInt(raw.revision) ?? 0,
    ...parseOptionalPlanFields(raw),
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
    "- Separate two kinds of unknowns before asking:",
    "  1. Discoverable facts (repo code, symbols, configs, existing contracts): explore with read-only tools first; never ask the user questions you can answer from the codebase.",
    "  2. Preferences and tradeoffs (intent, scope, risk tolerance, UX choices): clarify early via ask_user with 2-4 distinct options and a recommended default instead of guessing.",
    "- Make the plan decision-complete for a single deliverable slice (goals, non-goals, concrete file/module changes, risks/invariants, and final verification/review steps) so implementation leaves no design decisions open; omit speculative phases or unrequested promises.",
    "- Plan mode governs read-only design alignment (do not confuse it with todo_write, which tracks execution progress after approval).",
    "- For non-trivial changes, you may delegate a read-only subagent to review the plan file before calling plan_submit({ summary }) alone for user review and approval.",
  ].join("\n");
}

export function countPlanningAssistantTurnsSinceLastNotice(ctx: ExtensionContext): number {
  const entries = getSessionBranchEntries(ctx);
  let assistantTurns = 0;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const raw = entries[i];
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as { type?: unknown; customType?: unknown; message?: { role?: unknown } };
    if (entry.type === "compaction") break;
    if (entry.type === "custom_message" && entry.customType === PLAN_NOTICE_MESSAGE_TYPE) break;
    if (entry.type === "message" && entry.message?.role === "assistant") assistantTurns += 1;
  }
  return assistantTurns;
}

export function buildPlanApprovalPrompt(selectedOption?: string): string {
  if (!selectedOption) {
    return "The implementation plan has been approved. Proceed with implementation now.";
  }
  return `The implementation plan has been approved. Selected approach: ${selectedOption}. Execute ONLY the selected approach.`;
}

export function formatPlanOptionsMarkdown(options?: readonly PlanApproachOption[]): string {
  if (!options || options.length < 2) return "";
  const lines = options.map((opt, idx) =>
    opt.description ? `${idx + 1}. ${opt.label} — ${opt.description}` : `${idx + 1}. ${opt.label}`,
  );
  return `\n\nApproaches:\n${lines.join("\n")}`;
}

export function formatPlanNonTuiReviewText(
  content: string,
  options?: readonly PlanApproachOption[],
  includeApproveHint = true,
): string {
  const optsBlock = formatPlanOptionsMarkdown(options);
  if (!includeApproveHint) return `${content}${optsBlock}`;
  const approveCmd = options && options.length >= 2 ? `/plan approve [1..${options.length}]` : "/plan approve";
  return `${content}${optsBlock}\n\nRun ${approveCmd} to execute or reply to revise.`;
}

export function resolvePlanApproveOptionArg(
  rawArg: string,
  options?: readonly PlanApproachOption[],
): { readonly ok: true; readonly selectedOption?: string } | { readonly ok: false; readonly error: string } {
  const trimmed = rawArg.trim();
  if (!trimmed) return { ok: true };
  if (!options || options.length < 2) {
    return { ok: false, error: "Usage: /plan approve (no approach options were submitted for this plan)." };
  }
  if (/^\d+$/.test(trimmed)) {
    const idx = Number.parseInt(trimmed, 10) - 1;
    if (idx >= 0 && idx < options.length) return { ok: true, selectedOption: options[idx]!.label };
    return { ok: false, error: `Invalid approach option "${trimmed}". Choose 1..${options.length}.` };
  }
  const lower = trimmed.toLowerCase();
  const exact = options.find((opt) => opt.label.toLowerCase() === lower);
  if (exact) return { ok: true, selectedOption: exact.label };
  return {
    ok: false,
    error: `Unknown approach "${trimmed}". Choose 1..${options.length} (${options.map((o, i) => `${i + 1}: ${o.label}`).join(", ")}).`,
  };
}

function buildExecutingNoticeText(teaHome: string, state: PlanBranchState): string {
  const planPath = state.planId ? resolveManagedPlanFilePath(teaHome, state.planId) : "";
  const loaded = state.planId ? readManagedPlanFile(teaHome, state.planId) : undefined;
  const selectedLine = state.selectedOption
    ? `Selected approach: ${state.selectedOption}. Execute ONLY the selected approach.`
    : "";
  const finishDiscipline =
    "Initialize the session task graph with todo_write from the approved plan's key steps (using blockedBy for dependent steps), keep task statuses synced as you work, run the plan's declared build, test, and review/verification steps before concluding, and report any deviations or blockers explicitly instead of silently skipping them.";
  if (!loaded || !loaded.ok) {
    return [
      `[tea-plan] Plan approved (rev ${state.approvedRevision ?? state.revision}). Workspace edits are now unlocked; follow the approved plan at ${planPath}.`,
      selectedLine,
      finishDiscipline,
    ]
      .filter(Boolean)
      .join(" ");
  }
  const clipped =
    loaded.content.length > MAX_INLINE_PLAN_SNAPSHOT_CHARS
      ? `${loaded.content.slice(0, MAX_INLINE_PLAN_SNAPSHOT_CHARS)}\n\n[Plan truncated; read full plan at ${loaded.path}]`
      : loaded.content;
  return [
    `[tea-plan] Plan approved (rev ${state.approvedRevision ?? state.revision}). Workspace edits are now unlocked (subject to normal guardrails and gates). ${selectedLine ? `${selectedLine} ` : ""}${finishDiscipline}`,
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
  planningTurnsSinceNotice = 0,
): {
  readonly nextKey: string | null;
  readonly message?: { customType: string; content: string; display: false; details: { key: string; phase: PlanPhase; sparse?: boolean } };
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
    const planPath = resolveManagedPlanFilePath(teaHome, state.planId);
    if (lastAnnouncedKey === key) {
      if (planningTurnsSinceNotice >= PLAN_SPARSE_REFRESH_TURNS) {
        return {
          nextKey: key,
          message: {
            customType: PLAN_NOTICE_MESSAGE_TYPE,
            content: `[tea-plan] Reminder: Plan mode is still ACTIVE (read-only repo). Write or update the plan only at ${planPath} and call plan_submit when ready for user review.`,
            display: false,
            details: { key, phase: "planning", sparse: true },
          },
        };
      }
      return { nextKey: key };
    }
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
