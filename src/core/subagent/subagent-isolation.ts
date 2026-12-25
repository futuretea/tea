import { SettingsManager } from "@earendil-works/pi-coding-agent";
import type { GuardrailsConfig, SubagentCapability } from "../config-schema.js";
import { type PlanModeGuardState, createTempRedirMatcher } from "../guard/plan-guard.js";
import { detectGitWriteSubcommand, evaluateToolCallGuardrail, isShellMutatingCommand } from "../guardrails.js";

export const READONLY_SUBAGENT_TOOLS = ["read", "grep", "find", "ls"] as const;
export const SHELL_SUBAGENT_TOOLS = ["read", "grep", "find", "ls", "bash"] as const;
export const WRITE_SUBAGENT_TOOLS = ["read", "grep", "find", "ls", "edit", "write", "bash"] as const;

export const SUBAGENT_ALWAYS_EXCLUDED_TOOLS = [
  "powershell",
  "codemode",
  "tool_search",
  "mcp__*",
  "subagent",
  "parallel_readonly_subagents",
  "ask_user",
  "html_view",
  "background_task",
  "plan_submit",
  "advisor",
  "todo_write",
  "read_referenced_session",
] as const;

export const READONLY_SUBAGENT_EXCLUDED_TOOLS = [
  "bash",
  "powershell",
  "edit",
  "write",
  "codemode",
  "tool_search",
  "mcp__*",
  "subagent",
  "parallel_readonly_subagents",
  "ask_user",
  "html_view",
  "background_task",
  "plan_submit",
  "advisor",
  "todo_write",
  "read_referenced_session",
] as const;

const READONLY_TOOL_SET = new Set<string>(READONLY_SUBAGENT_TOOLS);

export const DEFAULT_SUBAGENT_MAX_TURNS: number | undefined = undefined;
export const HARD_MAX_SUBAGENT_TURNS: number | undefined = undefined;
export const DEFAULT_SUBAGENT_TIMEOUT_MS = 24 * 60 * 60 * 1000;
// Cap at 7 days (well below Node's 32-bit signed setTimeout limit of ~24.85 days to prevent 1ms overflow).
export const HARD_MAX_SUBAGENT_TIMEOUT_MS = 7 * 24 * 60 * 60 * 1000;
const MIN_SUBAGENT_TIMEOUT_MS = 50;
export const DEFAULT_SUBAGENT_SOFT_TIMEOUT_RATIO = 0.6;
export const MIN_SUBAGENT_SOFT_TIMEOUT_MS = 100;

export interface SubagentBudget {
  maxTurns?: number;
  timeoutMs: number;
}

export function resolveSubagentBudget(input?: { maxTurns?: number; timeoutMs?: number }): SubagentBudget {
  let maxTurns: number | undefined = DEFAULT_SUBAGENT_MAX_TURNS;
  if (input?.maxTurns !== undefined && Number.isFinite(input.maxTurns)) {
    const floored = Math.floor(input.maxTurns);
    maxTurns = floored > 0 ? floored : undefined;
  }

  const rawTimeout = input?.timeoutMs ?? DEFAULT_SUBAGENT_TIMEOUT_MS;
  const timeoutMs = Number.isFinite(rawTimeout)
    ? Math.max(MIN_SUBAGENT_TIMEOUT_MS, Math.min(HARD_MAX_SUBAGENT_TIMEOUT_MS, Math.floor(rawTimeout)))
    : DEFAULT_SUBAGENT_TIMEOUT_MS;

  return { maxTurns, timeoutMs };
}

export function resolveSoftTimeoutDelayMs(
  timeoutMs: number,
  ratio: number | undefined = DEFAULT_SUBAGENT_SOFT_TIMEOUT_RATIO,
): number | undefined {
  if (!Number.isFinite(timeoutMs) || timeoutMs < MIN_SUBAGENT_SOFT_TIMEOUT_MS) return undefined;
  const effectiveRatio = ratio ?? DEFAULT_SUBAGENT_SOFT_TIMEOUT_RATIO;
  if (!Number.isFinite(effectiveRatio) || effectiveRatio <= 0 || effectiveRatio >= 1) return undefined;
  const delayMs = Math.floor(timeoutMs * effectiveRatio);
  return delayMs >= 1 && delayMs < timeoutMs ? delayMs : undefined;
}

export function formatSoftDeadlineRemaining(remainingMs: number): string {
  const safeMs = Math.max(0, Math.floor(remainingMs));
  if (safeMs < 1000) return "<1s";
  const totalSec = Math.round(safeMs / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  if (totalMin < 60) {
    const secs = totalSec % 60;
    return secs > 0 ? `${totalMin}m ${secs}s` : `${totalMin}m`;
  }
  const totalHours = Math.floor(totalMin / 60);
  if (totalHours < 24) {
    const mins = totalMin % 60;
    return mins > 0 ? `${totalHours}h ${mins}m` : `${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
}

export function buildSoftDeadlineSteerMessage(remainingMs: number): string {
  const remaining = formatSoftDeadlineRemaining(remainingMs);
  return `[tea-subagent] Time check: about ${remaining} of your wall-clock budget remain. Stop starting new explorations and synthesize your complete findings and answer now before the hard timeout stops this run.`;
}

export function emitSoftDeadlineSteerIfContinuing(params: {
  pi: { sendMessage?: (message: { customType: string; content: string; display: false }, options: { triggerTurn: true; deliverAs: "steer" }) => void };
  tracker: {
    softDeadlineReached: boolean;
    softDeadlineSteerEmitted: boolean;
    hardDeadlineAtMs: number;
    activityLog: { recordSteer(detail: string): void };
  };
  turn: number;
  onSteerEvent: (turn: number, detail: string) => void;
}): void {
  if (!params.tracker.softDeadlineReached || params.tracker.softDeadlineSteerEmitted) return;
  params.tracker.softDeadlineSteerEmitted = true;
  const remainingMs = Math.max(0, params.tracker.hardDeadlineAtMs - Date.now());
  const detail = `soft-deadline wrap-up (${formatSoftDeadlineRemaining(remainingMs)} left)`;
  params.pi.sendMessage?.(
    { customType: "tea-subagent-soft-deadline", content: buildSoftDeadlineSteerMessage(remainingMs), display: false },
    { triggerTurn: true, deliverAs: "steer" },
  );
  params.tracker.activityLog.recordSteer(detail);
  params.onSteerEvent(params.turn, detail);
}

export function handleSubagentTurnEnd(params: {
  pi: { sendMessage?: (message: { customType: string; content: string; display: false }, options: { triggerTurn: true; deliverAs: "steer" }) => void };
  event: { toolResults?: unknown };
  tracker: {
    turnsUsed: number;
    turnBudgetExceeded: boolean;
    timedOut: boolean;
    abortedByParent: boolean;
    softDeadlineReached: boolean;
    softDeadlineSteerEmitted: boolean;
    hardDeadlineAtMs: number;
    activityLog: { recordSteer(detail: string): void };
  };
  maxTurns: number | undefined;
  finalTurnHintEmitted: boolean;
  currentTurn: () => number;
  triggerAbort: () => void;
  onSteerEvent: (turn: number, detail: string) => void;
}): void {
  const { tracker, maxTurns } = params;
  if (tracker.turnBudgetExceeded || tracker.timedOut || tracker.abortedByParent) return;
  tracker.turnsUsed += 1;
  const hasToolFollowup = Array.isArray(params.event.toolResults) && params.event.toolResults.length > 0;
  if (!hasToolFollowup) return;
  if (isTurnBudgetReached(tracker.turnsUsed, maxTurns)) {
    tracker.turnBudgetExceeded = true;
    params.triggerAbort();
    return;
  }
  if (!params.finalTurnHintEmitted) {
    emitSoftDeadlineSteerIfContinuing({
      pi: params.pi,
      tracker,
      turn: params.currentTurn(),
      onSteerEvent: params.onSteerEvent,
    });
  }
}

export function clearCommittedPartialText(
  tracker: { lastPartialAssistantText?: string },
  message: unknown,
): void {
  const rec = message as { role?: unknown; stopReason?: unknown } | undefined;
  if (rec?.role === "assistant" && rec.stopReason !== "aborted" && rec.stopReason !== "error") {
    tracker.lastPartialAssistantText = undefined;
  }
}

export function scheduleSubagentSoftDeadline(params: {
  timeoutMs: number;
  softTimeoutRatio?: number;
  onReached: () => void;
}): () => void {
  const softDelayMs = resolveSoftTimeoutDelayMs(params.timeoutMs, params.softTimeoutRatio);
  if (softDelayMs === undefined) return () => {};

  let cancelled = false;
  const timer = setTimeout(() => {
    if (!cancelled) params.onReached();
  }, softDelayMs);
  timer.unref?.();

  return () => {
    if (cancelled) return;
    cancelled = true;
    clearTimeout(timer);
  };
}

export function isTurnBudgetReached(turnsUsed: number, maxTurns: number | undefined): boolean {
  return maxTurns !== undefined && turnsUsed >= maxTurns;
}

export function shouldEmitFinalTurnNotice(
  emitted: boolean,
  turnsUsed: number,
  maxTurns: number | undefined,
): maxTurns is number {
  return !emitted && maxTurns !== undefined && maxTurns >= 2 && turnsUsed === maxTurns - 2;
}

export function isReadonlyToolAllowed(toolName: string): boolean {
  return READONLY_TOOL_SET.has(toolName);
}

export function resolveSubagentTools(capability: SubagentCapability): {
  tools: readonly string[];
  excludedTools: readonly string[];
} {
  if (capability === "write") {
    return {
      tools: WRITE_SUBAGENT_TOOLS,
      excludedTools: SUBAGENT_ALWAYS_EXCLUDED_TOOLS,
    };
  }
  if (capability === "shell" || capability === "readonly-shell") {
    return {
      tools: SHELL_SUBAGENT_TOOLS,
      excludedTools: ["edit", "write", ...SUBAGENT_ALWAYS_EXCLUDED_TOOLS],
    };
  }
  return {
    tools: READONLY_SUBAGENT_TOOLS,
    excludedTools: READONLY_SUBAGENT_EXCLUDED_TOOLS,
  };
}

export function createSubagentIsolationSettings(): SettingsManager {
  return SettingsManager.inMemory(
    {
      packages: [],
      extensions: [],
      skills: [],
      prompts: [],
      themes: [],
      cacheWarming: "off",
    },
    { projectTrusted: false },
  );
}

/**
 * Clamp ephemeral subagent/BTW requests to at most "short" (5m) cache retention
 * so short-lived child sessions never pay 1h ("long") cache-write surcharges when
 * PI_CACHE_RETENTION=long is enabled for the main session.
 */
export function clampEphemeralCacheRetention(optionsArg: unknown): unknown {
  if (!optionsArg || typeof optionsArg !== "object") {
    return { cacheRetention: "short" };
  }
  const opts = optionsArg as Record<string, unknown>;
  if (opts.cacheRetention === "none" || opts.cacheRetention === "short") {
    return optionsArg;
  }
  return { ...opts, cacheRetention: "short" };
}

export interface SubagentLivePolicy {
  guardrails?: GuardrailsConfig;
  readonlyModeEnabled?: boolean;
  planMode?: PlanModeGuardState;
  activeWorkflowRunPaths?: readonly string[];
}

export interface SubagentPolicyEvalRequest {
  cwd: string;
  agentDir: string;
  readonlyModeEnabled?: boolean;
  planMode?: PlanModeGuardState;
  activeWorkflowRunPaths?: readonly string[];
  resolvePolicy?: () => SubagentLivePolicy;
}

export function resolveEffectiveSubagentPolicy(
  request: SubagentPolicyEvalRequest,
  capability: SubagentCapability,
  fallbackGuardrails: GuardrailsConfig,
) {
  const live = request.resolvePolicy?.();
  return {
    guardrails: live?.guardrails ?? fallbackGuardrails,
    readonlyModeEnabled:
      capability === "readonly-shell" || (live?.readonlyModeEnabled ?? request.readonlyModeEnabled ?? false),
    activeWorkflowRunPaths: live?.activeWorkflowRunPaths ?? request.activeWorkflowRunPaths,
    planMode: live && "planMode" in live ? live.planMode : request.planMode,
  };
}

export function evaluateSubagentToolBlock(
  toolName: string,
  rawInput: unknown,
  request: SubagentPolicyEvalRequest,
  capability: SubagentCapability,
  allowedToolSet: ReadonlySet<string>,
  effectiveGuardrails: GuardrailsConfig,
): string | null {
  if (!allowedToolSet.has(toolName)) {
    return `Subagent policy (${capability}) blocked disallowed tool '${toolName}'.`;
  }
  if (capability === "readonly") return null;

  const input = (rawInput ?? {}) as Record<string, unknown>;
  const policy = resolveEffectiveSubagentPolicy(request, capability, effectiveGuardrails);
  const decision = evaluateToolCallGuardrail(
    { toolName, input, cwd: request.cwd },
    policy.guardrails,
    {
      readonlyModeEnabled: policy.readonlyModeEnabled,
      gitWriteAuthorizedOnce: false,
      activeWorkflowRunPaths: policy.activeWorkflowRunPaths,
      planMode: policy.planMode,
      teaHome: request.agentDir,
      ...(capability === "readonly-shell" ? { readonlySource: "subagent" as const } : {}),
    },
  );
  if (decision.action === "block") return decision.reason;

  // Even if gitWriteAuth is disabled globally, subagents must never bypass parent pre_commit gates.
  if (toolName === "bash" || toolName === "powershell") {
    const cmd = typeof input.command === "string" ? input.command : "";
    if (cmd && detectGitWriteSubcommand(cmd).isGitCommit) {
      return '[guard-subagent-git] Blocked "git commit" inside isolated subagent (pre_commit gates require parent session).';
    }
  }
  return null;
}

export function recordSubagentMutation(
  toolName: string,
  input: Record<string, unknown> | undefined,
  isError: boolean,
  cwd: string,
  agentDir: string,
  tracker: { mutated: boolean },
): void {
  if (toolName === "write" || toolName === "edit") {
    if (!isError) tracker.mutated = true;
    return;
  }
  if (toolName === "bash" || toolName === "powershell") {
    // Non-zero bash exit (e.g. `sed -i ... && failing-test`) can still have mutated workspace files.
    const cmd = typeof input?.command === "string" ? input.command : "";
    if (cmd && isShellMutatingCommand(cmd, 0, { isAllowedRedirTarget: createTempRedirMatcher([cwd, agentDir]) })) {
      tracker.mutated = true;
    }
  }
}

export type SubagentSteerResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: string };

export interface SubagentLiveController {
  steer(text: string): Promise<SubagentSteerResult>;
}

export function createSubagentLiveController(params: {
  session: { steer(text: string, images?: undefined, opts?: { source?: "interactive" }): Promise<unknown> };
  canAcceptSteer: () => boolean;
  onSteered: (text: string) => void;
}): SubagentLiveController {
  return {
    steer: async (rawText: string): Promise<SubagentSteerResult> => {
      const trimmed = rawText.trim();
      if (!trimmed) return { ok: false, error: "Steer message cannot be empty." };
      if (!params.canAcceptSteer()) return { ok: false, error: "Subagent is no longer accepting steering." };
      try {
        await params.session.steer(trimmed, undefined, { source: "interactive" });
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      if (!params.canAcceptSteer()) return { ok: false, error: "Subagent is no longer accepting steering." };
      params.onSteered(trimmed);
      return { ok: true };
    },
  };
}

export function attachSubagentLiveController(params: {
  session: { steer(text: string, images?: undefined, opts?: { source?: "interactive" }): Promise<unknown> };
  signal?: AbortSignal;
  tracker: {
    turnsUsed: number;
    abortedByParent: boolean;
    timedOut: boolean;
    turnBudgetExceeded: boolean;
    activityLog: { recordSteer(detail: string): void };
  };
  maxTurns: number | undefined;
  onLiveController?: (controller: SubagentLiveController | null) => void;
  onSteerEvent: (turn: number, detail: string) => void;
}): () => void {
  let active = true;
  const isSteerable = () =>
    active &&
    !params.signal?.aborted &&
    !params.tracker.abortedByParent &&
    !params.tracker.timedOut &&
    !params.tracker.turnBudgetExceeded;
  const onSteered = (detail: string) => {
    params.tracker.activityLog.recordSteer(detail);
    const nextTurn = params.tracker.turnsUsed + 1;
    const turn = params.maxTurns !== undefined ? Math.min(params.maxTurns, nextTurn) : nextTurn;
    params.onSteerEvent(turn, detail);
  };
  params.onLiveController?.(
    createSubagentLiveController({ session: params.session, canAcceptSteer: isSteerable, onSteered }),
  );
  return () => {
    if (!active) return;
    active = false;
    params.onLiveController?.(null);
  };
}
