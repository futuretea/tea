import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveTeaHome } from "../core/config-layers.js";
import { resolveEffectiveConfigCached } from "../core/config/config-cache.js";
import { GateBypassManager, runGatesForTrigger } from "../core/gate-engine.js";
import {
  detectGitWriteSubcommand,
  evaluateToolCallGuardrail,
  isShellMutatingCommand,
} from "../core/guardrails.js";
import { handleGateSlashCommand, handleGitAllowSlashCommand } from "./guard/guard-commands.js";
import { registerGateMessageRenderers } from "./guard/gate-message-renderer.js";
import {
  type OptionalGuardsState,
  applyOptionalPostToolGuards,
  createOptionalGuardsState,
  evaluateOptionalPreWriteGuard,
} from "./guard/tool-output-guard.js";
import { findLatestBranchCustomEntryData } from "./session/branch-state.js";
import { readSessionActiveWorkflowRunPaths } from "./workflow/active-run-state.js";

const READONLY_MODE_ENTRY_TYPE = "tea-readonly-mode";
const READONLY_NOTICE_MESSAGE_TYPE = "tea-readonly-notice";
const LEGACY_PLAN_MODE_ENTRY_TYPE = "tea-plan-mode";
const READONLY_STATUS_KEY = "tea-readonly";
const GIT_ALLOW_STATUS_KEY = "tea-git-allow";
const GATE_BYPASS_STATUS_KEY = "tea-gate-bypass";
const READONLY_PROMPT_NOTICE =
  "[tea-readonly] Session read-only guardrail mode is ON. Do not attempt file edits, writes, or mutating shell commands; the user can run /readonly off when ready to edit.";
const READONLY_OFF_PROMPT_NOTICE =
  "[tea-readonly] Session read-only guardrail mode is now OFF. File edits, writes, and workspace mutations are permitted again (subject to normal guardrails).";
const SUBAGENT_MUTATION_TOOLS = new Set(["subagent", "parallel_readonly_subagents", "workflow_step"]);
const GATE_AUDIT_ENTRY_TYPE = "tea-gate-audit";
const MAX_CONSECUTIVE_SAME_SUMMARY = 2;
const MAX_TOTAL_AUTO_CONTINUE = 3;

function restoreReadonlyMode(ctx: ExtensionContext): boolean {
  const data = findLatestBranchCustomEntryData<{ enabled?: unknown }>(ctx, [
    READONLY_MODE_ENTRY_TYPE,
    LEGACY_PLAN_MODE_ENTRY_TYPE,
  ]);
  return typeof data?.enabled === "boolean" ? data.enabled : false;
}

function isEffectiveReadonlyActive(sessionEnabled: boolean, cwd: string, env: NodeJS.ProcessEnv): boolean {
  if (sessionEnabled) return true;
  const { effective } = resolveEffectiveConfigCached(resolveTeaHome(env), cwd, env);
  return effective.guardrails.readonly;
}

function syncReadonlyUiStatus(ctx: ExtensionContext, active: boolean): void {
  const uiWithStatus = ctx.ui as { setStatus?: (key: string, text: string | undefined) => void };
  uiWithStatus.setStatus?.(READONLY_STATUS_KEY, active ? "[READONLY]" : undefined);
}

function restoreLastAnnouncedReadonly(ctx: ExtensionContext): boolean | null {
  const sm = ctx.sessionManager as {
    buildContextEntries?: () => ReadonlyArray<{ type?: unknown; customType?: unknown; details?: { enabled?: unknown } }>;
    getBranch?: () => ReadonlyArray<{ type?: unknown; customType?: unknown; details?: { enabled?: unknown } }>;
    getEntries?: () => ReadonlyArray<{ type?: unknown; customType?: unknown; details?: { enabled?: unknown } }>;
  };
  const entries =
    typeof sm?.buildContextEntries === "function"
      ? sm.buildContextEntries()
      : typeof sm?.getBranch === "function"
        ? sm.getBranch()
        : sm?.getEntries?.() ?? [];
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry?.type === "custom_message" && entry.customType === READONLY_NOTICE_MESSAGE_TYPE) {
      if (typeof entry.details?.enabled === "boolean") return entry.details.enabled;
    }
  }
  return null;
}

function buildReadonlyTransitionMessage(
  active: boolean,
  lastAnnounced: boolean | null,
): { nextAnnounced: boolean | null; message?: { customType: string; content: string; display: false; details: { enabled: boolean } } } {
  if (active && lastAnnounced !== true) {
    return {
      nextAnnounced: true,
      message: {
        customType: READONLY_NOTICE_MESSAGE_TYPE,
        content: READONLY_PROMPT_NOTICE,
        display: false,
        details: { enabled: true },
      },
    };
  }
  if (!active && lastAnnounced === true) {
    return {
      nextAnnounced: false,
      message: {
        customType: READONLY_NOTICE_MESSAGE_TYPE,
        content: READONLY_OFF_PROMPT_NOTICE,
        display: false,
        details: { enabled: false },
      },
    };
  }
  return { nextAnnounced: lastAnnounced };
}

function syncGuardTokenStatus(ctx: ExtensionContext, state: GuardGateRuntimeState): void {
  const uiWithStatus = ctx.ui as { setStatus?: (key: string, text: string | undefined) => void };
  uiWithStatus.setStatus?.(GIT_ALLOW_STATUS_KEY, state.gitWriteAuthorizedOnce ? "[GIT-ALLOW once]" : undefined);
  const bypass = state.bypassManager.getActive();
  const bypassBadge = bypass
    ? `[GATE-BYPASS once${bypass.triggerScope === "any" ? "" : `:${bypass.triggerScope}`}]`
    : undefined;
  uiWithStatus.setStatus?.(GATE_BYPASS_STATUS_KEY, bypassBadge);
}

function canonicalizePathForContainment(target: string): string {
  const abs = resolve(target);
  if (existsSync(abs)) {
    try {
      return realpathSync(abs);
    } catch {
      return abs;
    }
  }
  const parts: string[] = [];
  let cur = abs;
  while (true) {
    const parent = dirname(cur);
    if (parent === cur) return abs;
    parts.unshift(basename(cur));
    cur = parent;
    if (existsSync(cur)) {
      try {
        return resolve(realpathSync(cur), ...parts);
      } catch {
        return abs;
      }
    }
  }
}

function isBundledPlanDraftPath(
  input: Record<string, unknown> | undefined,
  cwd: string,
  env: NodeJS.ProcessEnv,
): boolean {
  const rawPath =
    typeof input?.path === "string"
      ? input.path
      : typeof input?.file_path === "string"
        ? input.file_path
        : "";
  if (!rawPath) return false;
  const draftsRoot = canonicalizePathForContainment(resolve(resolveTeaHome(env), "pi-plan-mode", "drafts"));
  const resolvedTarget = canonicalizePathForContainment(resolve(cwd, rawPath));
  const rel = relative(draftsRoot, resolvedTarget);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function lookupToolAnnotations(
  pi: ExtensionAPI,
  toolName: string,
): { readOnlyHint?: boolean } | undefined {
  if (typeof pi.getAllTools !== "function") return undefined;
  try {
    const found = pi.getAllTools().find((t) => t.name === toolName);
    return found?.annotations;
  } catch {
    return undefined;
  }
}

function didToolResultMutateWorkspace(
  pi: ExtensionAPI,
  event: { toolName: string; isError?: boolean; input?: unknown; details?: unknown },
  cwd: string,
  env: NodeJS.ProcessEnv,
): boolean {
  if (SUBAGENT_MUTATION_TOOLS.has(event.toolName) || event.toolName === "background_task") {
    const details = event.details as { mutated?: unknown } | undefined;
    return details?.mutated === true;
  }
  if (event.toolName === "write" || event.toolName === "edit") {
    if (event.isError) return false;
    return !isBundledPlanDraftPath(event.input as Record<string, unknown> | undefined, cwd, env);
  }
  if (event.toolName === "bash" || event.toolName === "powershell") {
    // Non-zero bash exit (e.g. `sed -i ... && failing-test`) can still have mutated workspace files.
    const input = event.input as Record<string, unknown> | undefined;
    const cmd = typeof input?.command === "string" ? input.command : "";
    return Boolean(cmd && isShellMutatingCommand(cmd));
  }
  const annotations = lookupToolAnnotations(pi, event.toolName);
  if (annotations?.readOnlyHint === false && !event.isError) return true;
  return false;
}

function applyReadonlyCommand(
  pi: ExtensionAPI,
  args: string,
  current: boolean,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
): boolean {
  const sub = args.trim().toLowerCase();
  const currentlyActive = isEffectiveReadonlyActive(current, ctx.cwd, env);
  if (sub === "status") {
    syncReadonlyUiStatus(ctx, currentlyActive);
    ctx.ui.notify(`Read-only guardrail mode is currently ${currentlyActive ? "ON" : "OFF"}.`, "info");
    return current;
  }
  if (sub !== "" && sub !== "on" && sub !== "off") {
    ctx.ui.notify("Usage: /readonly [on|off|status]", "warning");
    return current;
  }
  const next = sub === "on" ? true : sub === "off" ? false : !currentlyActive;
  pi.appendEntry(READONLY_MODE_ENTRY_TYPE, { enabled: next });
  const active = isEffectiveReadonlyActive(next, ctx.cwd, env);
  syncReadonlyUiStatus(ctx, active);
  const message =
    !next && active
      ? "Session read-only toggle cleared, but guardrails.readonly config keeps read-only mode ON."
      : `Read-only guardrail mode ${next ? "enabled" : "disabled"}.`;
  ctx.ui.notify(message, "info");
  return next;
}

interface GuardGateRuntimeState {
  readonlyModeEnabled: boolean;
  gitWriteAuthorizedOnce: boolean;
  hasMutationThisRun: boolean;
  lastBeforeSettlePassed: boolean;
  totalAutoContinue: number;
  consecutiveSameSummary: number;
  lastBlockedSummary: string;
  readonly blockedToolCallIds: Set<string>;
  readonly bypassManager: GateBypassManager;
  readonly optionalGuards: OptionalGuardsState;
}

function resetTurnCounters(state: GuardGateRuntimeState): void {
  state.totalAutoContinue = 0;
  state.consecutiveSameSummary = 0;
  state.lastBlockedSummary = "";
  state.blockedToolCallIds.clear();
}

function resetRunTracking(state: GuardGateRuntimeState): void {
  state.hasMutationThisRun = false;
  state.lastBeforeSettlePassed = false;
  resetTurnCounters(state);
}

function resetSessionAuthState(state: GuardGateRuntimeState): void {
  state.gitWriteAuthorizedOnce = false;
  state.bypassManager.clear();
}

async function resolveGitAuthorizationAndCommit(args: {
  event: { toolName: string; input?: unknown };
  decision: ReturnType<typeof evaluateToolCallGuardrail>;
  state: GuardGateRuntimeState;
  ctx: ExtensionContext;
}): Promise<{ blocked?: { block: true; reason: string; terminate?: boolean }; usedOnceToken: boolean; isGitCommit: boolean }> {
  const { event, decision, state, ctx } = args;
  const input = (event.input ?? {}) as Record<string, unknown>;
  const cmd = typeof input.command === "string" ? input.command : "";

  if (decision.action === "block") {
    if (decision.ruleId === "guard-git-write-auth" && ctx.hasUI) {
      const confirmed = await ctx.ui.confirm(
        "Authorize Git write operation?",
        `Command: ${cmd}\n\nAllow this single Git write command?`,
        { blockedKind: "permission", signal: ctx.signal },
      );
      if (!confirmed) return { blocked: { block: true, reason: decision.reason }, usedOnceToken: false, isGitCommit: false };
      return { usedOnceToken: false, isGitCommit: detectGitWriteSubcommand(cmd).isGitCommit };
    }
    const hardTerminate = decision.ruleId !== "guard-git-write-auth";
    return {
      blocked: { block: true, reason: decision.reason, ...(hardTerminate ? { terminate: true } : {}) },
      usedOnceToken: false,
      isGitCommit: false,
    };
  }

  const usedOnceToken = Boolean(decision.gitWriteMatched && state.gitWriteAuthorizedOnce);
  let isGitCommit = Boolean(decision.gitCommitMatched);
  if (!isGitCommit && (event.toolName === "bash" || event.toolName === "powershell") && cmd) {
    isGitCommit = detectGitWriteSubcommand(cmd).isGitCommit;
  }
  return { usedOnceToken, isGitCommit };
}

async function runGatesWithWorkingStatus(
  ctx: ExtensionContext,
  gates: ReturnType<typeof resolveEffectiveConfigCached>["effective"]["gates"],
  runCtx: Parameters<typeof runGatesForTrigger>[1],
  bypass?: Parameters<typeof runGatesForTrigger>[2],
) {
  let setMsg = false;
  try {
    return await runGatesForTrigger(
      gates,
      {
        ...runCtx,
        onGateStart: (gate) => {
          if (typeof ctx.ui.setWorkingMessage === "function") {
            ctx.ui.setWorkingMessage(`Running gate: ${gate.id}...`);
            setMsg = true;
          }
        },
      },
      bypass,
    );
  } finally {
    if (setMsg && typeof ctx.ui.setWorkingMessage === "function") {
      ctx.ui.setWorkingMessage();
    }
  }
}

async function handleGuardToolCall(
  pi: ExtensionAPI,
  event: { toolCallId?: string; toolName: string; input?: unknown },
  ctx: ExtensionContext,
  state: GuardGateRuntimeState,
  env: NodeJS.ProcessEnv,
): Promise<{ block: true; reason: string; terminate?: boolean } | undefined> {
  const teaHome = resolveTeaHome(env);
  const { effective } = resolveEffectiveConfigCached(teaHome, ctx.cwd, env);
  const input = (event.input ?? {}) as Record<string, unknown>;
  const decision = evaluateToolCallGuardrail(
    {
      toolName: event.toolName,
      input,
      cwd: ctx.cwd,
      toolAnnotations: lookupToolAnnotations(pi, event.toolName),
    },
    effective.guardrails,
    {
      readonlyModeEnabled: state.readonlyModeEnabled,
      gitWriteAuthorizedOnce: state.gitWriteAuthorizedOnce,
      activeWorkflowRunPaths: readSessionActiveWorkflowRunPaths(ctx),
    },
  );

  const auth = await resolveGitAuthorizationAndCommit({ event, decision, state, ctx });
  if (auth.blocked) {
    if (event.toolCallId) state.blockedToolCallIds.add(event.toolCallId);
    return auth.blocked;
  }

  const staleBlocked = evaluateOptionalPreWriteGuard(event, effective.guardrails, ctx, state.optionalGuards);
  if (staleBlocked) {
    if (event.toolCallId) state.blockedToolCallIds.add(event.toolCallId);
    return staleBlocked;
  }

  // Seam #3: git commit order MUST be: auth verified -> pre_commit gate -> consume once-token.
  if (auth.isGitCommit) {
    const suite = await runGatesWithWorkingStatus(
      ctx,
      effective.gates,
      { teaHome, cwd: ctx.cwd, trigger: "pre_commit", env, bundledExtensions: effective.bundledExtensions, signal: ctx.signal },
      { manager: state.bypassManager, writeAudit: (record) => pi.appendEntry(GATE_AUDIT_ENTRY_TYPE, record) },
    );
    syncGuardTokenStatus(ctx, state);
    for (const r of suite.results) {
      if (r.status === "missing_warn") ctx.ui.notify(r.summary, "warning");
    }
    if (suite.blocked) {
      if (event.toolCallId) state.blockedToolCallIds.add(event.toolCallId);
      return {
        block: true,
        reason: `[pre_commit gate blocked]\n${suite.summary}\nUse /gate bypass --once "<reason>" --trigger pre_commit only when justified.`,
      };
    }
  }

  if (auth.usedOnceToken) {
    state.gitWriteAuthorizedOnce = false;
    syncGuardTokenStatus(ctx, state);
  }
  return undefined;
}

async function handleBeforeSettle(
  pi: ExtensionAPI,
  event: { outcome: string; entries: unknown[] },
  ctx: ExtensionContext,
  state: GuardGateRuntimeState,
  env: NodeJS.ProcessEnv,
): Promise<{ entries: unknown[]; continue: boolean } | undefined> {
  if (ctx.signal?.aborted || event.outcome !== "completed" || !state.hasMutationThisRun) return undefined;
  const teaHome = resolveTeaHome(env);
  const { effective } = resolveEffectiveConfigCached(teaHome, ctx.cwd, env);
  const suite = await runGatesWithWorkingStatus(
    ctx,
    effective.gates,
    { teaHome, cwd: ctx.cwd, trigger: "before_settle", env, bundledExtensions: effective.bundledExtensions, signal: ctx.signal },
    { manager: state.bypassManager, writeAudit: (record) => pi.appendEntry(GATE_AUDIT_ENTRY_TYPE, record) },
  );
  syncGuardTokenStatus(ctx, state);
  if (ctx.signal?.aborted || suite.results.some((r) => r.status === "aborted")) {
    return undefined;
  }
  for (const r of suite.results) {
    if (r.status === "missing_warn") ctx.ui.notify(r.summary, "warning");
  }
  if (!suite.blocked) {
    state.hasMutationThisRun = false;
    state.lastBeforeSettlePassed = true;
    state.consecutiveSameSummary = 0;
    state.lastBlockedSummary = "";
    return undefined;
  }

  state.consecutiveSameSummary = suite.summary === state.lastBlockedSummary ? state.consecutiveSameSummary + 1 : 1;
  state.lastBlockedSummary = suite.summary;
  const canAutoContinue =
    state.consecutiveSameSummary <= MAX_CONSECUTIVE_SAME_SUMMARY && state.totalAutoContinue < MAX_TOTAL_AUTO_CONTINUE;

  if (canAutoContinue) {
    state.totalAutoContinue += 1;
    const baseEntries = Array.isArray(event.entries) ? event.entries : [];
    return {
      entries: [
        ...baseEntries,
        {
          type: "custom_message",
          customType: "tea-gate-remediation",
          content: `External gate failed before settle (attempt ${state.totalAutoContinue}/${MAX_TOTAL_AUTO_CONTINUE}). Fix the issue and retry:\n${suite.summary}`,
          display: true,
        },
      ],
      continue: true,
    };
  }

  state.hasMutationThisRun = false;
  const blockedMsg =
    `External gate blocked settlement after loop-breaker limit (${state.totalAutoContinue} auto-continues).\n` +
    `${suite.summary}\n` +
    `To override once with audit: /gate bypass --once "<reason>"`;
  ctx.ui.notify(blockedMsg, "error");
  const baseEntries = Array.isArray(event.entries) ? event.entries : [];
  return {
    entries: [
      ...baseEntries,
      { type: "custom_message", customType: "tea-gate-blocked", content: blockedMsg, display: true },
    ],
    continue: false,
  };
}

function registerGuardGateCommands(
  pi: ExtensionAPI,
  state: GuardGateRuntimeState,
  env: NodeJS.ProcessEnv,
): void {
  const syncTokens = (ctx: ExtensionContext) => syncGuardTokenStatus(ctx, state);
  pi.registerCommand("readonly", {
    description: "Toggle session read-only guardrail mode: /readonly [on|off|status]",
    async handler(args, ctx) {
      state.readonlyModeEnabled = applyReadonlyCommand(pi, args, state.readonlyModeEnabled, ctx, env);
    },
  });

  pi.registerCommand("git-allow", {
    description: "Authorize one Git write command in this session: /git-allow [--once|status|clear]",
    async handler(args, ctx) {
      handleGitAllowSlashCommand(args, ctx, state, syncTokens);
    },
  });

  pi.registerCommand("gate", {
    description:
      'Run external gates or manage audited single-use bypass: /gate [run|status|bypass --once "<reason>" [--trigger pre_commit|before_settle]|bypass clear]',
    async handler(args, ctx) {
      await handleGateSlashCommand(args, ctx, state, env, syncTokens);
    },
  });
}

function registerGuardSessionLifecycle(
  pi: ExtensionAPI,
  state: GuardGateRuntimeState,
  env: NodeJS.ProcessEnv,
): void {
  let lastAnnouncedReadonly: boolean | null = null;

  pi.on("session_start", (_event, ctx) => {
    state.readonlyModeEnabled = restoreReadonlyMode(ctx);
    lastAnnouncedReadonly = restoreLastAnnouncedReadonly(ctx);
    resetRunTracking(state);
    resetSessionAuthState(state);
    state.optionalGuards.readLedger.clear();
    state.optionalGuards.runawayGuard.reset();
    syncReadonlyUiStatus(ctx, isEffectiveReadonlyActive(state.readonlyModeEnabled, ctx.cwd, env));
    syncGuardTokenStatus(ctx, state);
  });

  pi.on("session_tree", (_event, ctx) => {
    state.readonlyModeEnabled = restoreReadonlyMode(ctx);
    lastAnnouncedReadonly = restoreLastAnnouncedReadonly(ctx);
    syncReadonlyUiStatus(ctx, isEffectiveReadonlyActive(state.readonlyModeEnabled, ctx.cwd, env));
  });

  pi.on("session_compact", (_event, ctx) => {
    lastAnnouncedReadonly = restoreLastAnnouncedReadonly(ctx);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    lastAnnouncedReadonly = null;
    resetRunTracking(state);
    resetSessionAuthState(state);
    state.optionalGuards.readLedger.clear();
    state.optionalGuards.runawayGuard.reset();
    syncGuardTokenStatus(ctx, state);
  });

  pi.on("before_agent_start", (_event, ctx) => {
    resetTurnCounters(state);
    state.optionalGuards.runawayGuard.reset();
    const active = isEffectiveReadonlyActive(state.readonlyModeEnabled, ctx.cwd, env);
    syncReadonlyUiStatus(ctx, active);
    // Deliver /readonly transitions via an append-only tail custom message instead of mutating
    // systemPromptOptions.sections so prompt caches survive toggling across all model providers.
    const transition = buildReadonlyTransitionMessage(active, lastAnnouncedReadonly);
    lastAnnouncedReadonly = transition.nextAnnounced;
    return transition.message ? { message: transition.message } : undefined;
  });
}

export function registerGuardGateExtension(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  const state: GuardGateRuntimeState = {
    readonlyModeEnabled: false,
    gitWriteAuthorizedOnce: false,
    hasMutationThisRun: false,
    lastBeforeSettlePassed: false,
    totalAutoContinue: 0,
    consecutiveSameSummary: 0,
    lastBlockedSummary: "",
    blockedToolCallIds: new Set<string>(),
    bypassManager: new GateBypassManager(),
    optionalGuards: createOptionalGuardsState(),
  };

  registerGuardSessionLifecycle(pi, state, env);

  pi.on("agent_settled", (event) => {
    const aborted = Boolean((event as { aborted?: unknown } | undefined)?.aborted);
    if (!aborted && state.lastBeforeSettlePassed) state.hasMutationThisRun = false;
    state.lastBeforeSettlePassed = false;
    resetTurnCounters(state);
  });

  pi.on("user_bash", (event, ctx) => {
    if (typeof event.command === "string" && isShellMutatingCommand(event.command)) {
      state.hasMutationThisRun = true;
      if (isEffectiveReadonlyActive(state.readonlyModeEnabled, ctx.cwd, env)) {
        ctx.ui.notify("Note: /readonly is active; direct user shell command was allowed and marked for before_settle gates.", "warning");
      }
    }
    return undefined;
  });

  pi.on("tool_call", (event, ctx) => handleGuardToolCall(pi, event, ctx, state, env));
  pi.on("tool_result", (event, ctx) => {
    if (event.toolCallId && state.blockedToolCallIds.delete(event.toolCallId)) return undefined;
    if (didToolResultMutateWorkspace(pi, event, ctx.cwd, env)) state.hasMutationThisRun = true;
    const { effective } = resolveEffectiveConfigCached(resolveTeaHome(env), ctx.cwd, env);
    return applyOptionalPostToolGuards(
      event as unknown as Parameters<typeof applyOptionalPostToolGuards>[0],
      effective.guardrails,
      ctx,
      state.optionalGuards,
    ) as never;
  });
  pi.on("agent_before_settle", (event, ctx) => handleBeforeSettle(pi, event, ctx, state, env) as never);

  registerGateMessageRenderers(pi);
  registerGuardGateCommands(pi, state, env);
}
