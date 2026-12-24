import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveTeaHome } from "../core/config-layers.js";
import { resolveEffectiveConfigCached } from "../core/config/config-cache.js";
import { GateBypassManager, runGatesForTrigger } from "../core/gate-engine.js";
import {
  createPlanRedirMatcher,
  createTempRedirMatcher,
} from "../core/guard/plan-guard.js";
import { sanitizeTerminalInlineText, sanitizeTerminalMultilineText } from "../core/guard/terminal-sanitize.js";
import {
  applyDefaultBashTimeout,
  evaluateToolCallGuardrail,
  isShellMutatingCommand,
} from "../core/guardrails.js";
import {
  type GitAuthResolution,
  type PendingBlockedCommit,
  buildReadonlyTransitionMessage,
  didToolResultMutateWorkspace,
  handleGateSlashCommand,
  handleGitAllowSlashCommand,
  lookupToolAnnotations,
  resolveGitAuthorizationAndCommit,
  restoreLastAnnouncedReadonly,
  syncGuardTokenStatus,
} from "./guard/guard-commands.js";
import { registerGateMessageRenderers } from "./guard/gate-message-renderer.js";
import {
  type OptionalGuardsState,
  applyOptionalPostToolGuards,
  createOptionalGuardsState,
  evaluateOptionalPreWriteGuard,
} from "./guard/tool-output-guard.js";
import { isSessionPlanReadonlyActive, resolveActivePlanGuardState } from "./plan/plan-state.js";
import { readSessionReadonlyMode } from "./session/branch-state.js";
import { readSessionActiveWorkflowRunPaths } from "./workflow/active-run-state.js";

const READONLY_MODE_ENTRY_TYPE = "tea-readonly-mode";
const READONLY_STATUS_KEY = "tea-readonly";
const BUILTIN_GUARDED_TOOLS = new Set(["write", "edit", "bash", "powershell"]);
const GATE_AUDIT_ENTRY_TYPE = "tea-gate-audit";
const MAX_CONSECUTIVE_SAME_SUMMARY = 2;
const MAX_TOTAL_AUTO_CONTINUE = 3;

function isEffectiveReadonlyActive(sessionEnabled: boolean, cwd: string, env: NodeJS.ProcessEnv): boolean {
  if (sessionEnabled) return true;
  const { effective } = resolveEffectiveConfigCached(resolveTeaHome(env), cwd, env);
  return effective.guardrails.readonly;
}

function syncReadonlyUiStatus(ctx: ExtensionContext, active: boolean): void {
  const uiWithStatus = ctx.ui as { setStatus?: (key: string, text: string | undefined) => void };
  uiWithStatus.setStatus?.(READONLY_STATUS_KEY, active ? "[READONLY]" : undefined);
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
  pendingBlockedCommit: PendingBlockedCommit | null;
  mutationVersion: number;
  hasMutationThisRun: boolean;
  lastBeforeSettlePassed: boolean;
  totalAutoContinue: number;
  consecutiveSameSummary: number;
  lastBlockedSummary: string;
  readonly blockedToolCallIds: Set<string>;
  readonly bypassManager: GateBypassManager;
  readonly optionalGuards: OptionalGuardsState;
}

function recordWorkspaceMutation(state: GuardGateRuntimeState): void {
  state.mutationVersion += 1;
  state.hasMutationThisRun = true;
  state.lastBeforeSettlePassed = false;
}

function resetTurnCounters(state: GuardGateRuntimeState): void {
  state.totalAutoContinue = 0;
  state.consecutiveSameSummary = 0;
  state.lastBlockedSummary = "";
  state.blockedToolCallIds.clear();
}

function resetRunTracking(state: GuardGateRuntimeState): void {
  state.mutationVersion += 1;
  state.hasMutationThisRun = false;
  state.lastBeforeSettlePassed = false;
  resetTurnCounters(state);
}

function resetSessionAuthState(state: GuardGateRuntimeState): void {
  state.gitWriteAuthorizedOnce = false;
  state.pendingBlockedCommit = null;
  state.bypassManager.clear();
}

function buildTrustBlockedGuidance(ledgerCorrupt: boolean): string {
  return ledgerCorrupt
    ? "Trust ledger (trust.json) is corrupted. Inspect or repair <TEA_HOME>/trust.json before running repository gates."
    : "Project is not trusted for repository gates. Run 'tea trust approve' in your terminal to authorize this repo.";
}

async function runPreCommitGateCheck(params: {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  state: GuardGateRuntimeState;
  effective: ReturnType<typeof resolveEffectiveConfigCached>["effective"];
  teaHome: string;
  env: NodeJS.ProcessEnv;
  toolName: string;
  cmd: string;
  auth: GitAuthResolution;
  toolCallId?: string;
}): Promise<{ block: true; reason: string } | undefined> {
  const { pi, ctx, state, effective, teaHome, env, toolName, cmd, auth, toolCallId } = params;
  const suite = await runGatesWithWorkingStatus(
    ctx,
    effective.gates,
    { teaHome, cwd: ctx.cwd, trigger: "pre_commit", env, bundledExtensions: effective.bundledExtensions, signal: ctx.signal },
    { manager: state.bypassManager, writeAudit: (record) => pi.appendEntry(GATE_AUDIT_ENTRY_TYPE, record) },
  );
  for (const r of suite.results) {
    if (r.status === "missing_warn") ctx.ui.notify(sanitizeTerminalMultilineText(r.summary), "warning");
  }
  if (suite.blocked) {
    const safeSummary = sanitizeTerminalMultilineText(suite.summary);
    const untrusted = suite.results.some((r) => r.status === "untrusted_block");
    const ledgerCorrupt = suite.results.some((r) => r.status === "untrusted_block" && r.trustCheck?.status === "ledger_corrupt");
    const aborted = Boolean(ctx.signal?.aborted) || suite.results.some((r) => r.status === "aborted");
    if (aborted || untrusted) {
      state.pendingBlockedCommit = null;
    } else if (cmd.trim()) {
      state.pendingBlockedCommit = {
        toolName,
        command: cmd,
        cwd: ctx.cwd,
        interactiveAuthPreserved: Boolean(auth.confirmedInteractive || auth.reusedPreservedCommitAuth),
        resumePhase: "waiting",
      };
    }
    syncGuardTokenStatus(ctx, state);
    if (toolCallId) state.blockedToolCallIds.add(toolCallId);
    const guidance = untrusted
      ? buildTrustBlockedGuidance(ledgerCorrupt)
      : aborted
        ? "Pre-commit gate was aborted."
        : 'Use /gate bypass --once "<reason>" --trigger pre_commit only when justified.';
    return {
      block: true,
      reason: `[pre_commit gate blocked]\n${safeSummary}\n${guidance}`,
    };
  }
  state.pendingBlockedCommit = null;
  syncGuardTokenStatus(ctx, state);
  return undefined;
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
            ctx.ui.setWorkingMessage(`Running gate: ${sanitizeTerminalInlineText(gate.id)}...`);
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

function lookupGuardToolAnnotations(
  pi: ExtensionAPI,
  toolName: string,
  readonlyActive: boolean,
  planActive: boolean,
): { readOnlyHint?: boolean } | undefined {
  if ((!readonlyActive && !planActive) || BUILTIN_GUARDED_TOOLS.has(toolName)) return undefined;
  return lookupToolAnnotations(pi, toolName);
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
  const planMode = resolveActivePlanGuardState(ctx, env, effective.bundledExtensions.plan !== false);
  const toolAnnotations = lookupGuardToolAnnotations(
    pi,
    event.toolName,
    state.readonlyModeEnabled || effective.guardrails.readonly,
    Boolean(planMode?.active),
  );
  const decision = evaluateToolCallGuardrail(
    {
      toolName: event.toolName,
      input,
      cwd: ctx.cwd,
      ...(toolAnnotations ? { toolAnnotations } : {}),
    },
    effective.guardrails,
    {
      readonlyModeEnabled: state.readonlyModeEnabled,
      gitWriteAuthorizedOnce: state.gitWriteAuthorizedOnce,
      activeWorkflowRunPaths: readSessionActiveWorkflowRunPaths(ctx),
      planMode,
      teaHome,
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
    const cmd = typeof input.command === "string" ? input.command : "";
    const preCommitBlocked = await runPreCommitGateCheck({
      pi,
      ctx,
      state,
      effective,
      teaHome,
      env,
      toolName: event.toolName,
      cmd,
      auth,
      toolCallId: event.toolCallId,
    });
    if (preCommitBlocked) return preCommitBlocked;
  }

  if (auth.usedOnceToken) {
    state.gitWriteAuthorizedOnce = false;
    syncGuardTokenStatus(ctx, state);
  }
  applyDefaultBashTimeout(event.toolName, event.input as Record<string, unknown> | undefined, env);
  return undefined;
}

function buildBeforeSettleBlockedResult(
  event: { entries: unknown[] },
  ctx: ExtensionContext,
  state: GuardGateRuntimeState,
  summary: string,
  snapshotVersion: number,
  untrustedBlocked: boolean,
  ledgerCorrupt: boolean,
): { entries: unknown[]; continue: boolean } {
  const safeSummary = sanitizeTerminalMultilineText(summary);
  const baseEntries = Array.isArray(event.entries) ? event.entries : [];
  if (untrustedBlocked) {
    if (state.mutationVersion === snapshotVersion) state.hasMutationThisRun = false;
    const blockedMsg = `External gate blocked settlement (untrusted project).\n${safeSummary}\n${buildTrustBlockedGuidance(ledgerCorrupt)}`;
    ctx.ui.notify(blockedMsg, "error");
    return {
      entries: [...baseEntries, { type: "custom_message", customType: "tea-gate-blocked", content: blockedMsg, display: true }],
      continue: false,
    };
  }

  state.consecutiveSameSummary = safeSummary === state.lastBlockedSummary ? state.consecutiveSameSummary + 1 : 1;
  state.lastBlockedSummary = safeSummary;
  const canAutoContinue =
    state.consecutiveSameSummary <= MAX_CONSECUTIVE_SAME_SUMMARY && state.totalAutoContinue < MAX_TOTAL_AUTO_CONTINUE;

  if (canAutoContinue) {
    state.totalAutoContinue += 1;
    return {
      entries: [
        ...baseEntries,
        {
          type: "custom_message",
          customType: "tea-gate-remediation",
          content: `External gate failed before settle (attempt ${state.totalAutoContinue}/${MAX_TOTAL_AUTO_CONTINUE}). Fix the issue and retry:\n${safeSummary}`,
          display: true,
        },
      ],
      continue: true,
    };
  }

  if (state.mutationVersion === snapshotVersion) {
    state.hasMutationThisRun = false;
  }
  const blockedMsg =
    `External gate blocked settlement after loop-breaker limit (${state.totalAutoContinue} auto-continues).\n` +
    `${safeSummary}\n` +
    `To override once with audit: /gate bypass --once "<reason>"`;
  ctx.ui.notify(blockedMsg, "error");
  return {
    entries: [
      ...baseEntries,
      { type: "custom_message", customType: "tea-gate-blocked", content: blockedMsg, display: true },
    ],
    continue: false,
  };
}

async function handleBeforeSettle(
  pi: ExtensionAPI,
  event: { outcome: string; entries: unknown[] },
  ctx: ExtensionContext,
  state: GuardGateRuntimeState,
  env: NodeJS.ProcessEnv,
): Promise<{ entries: unknown[]; continue: boolean } | undefined> {
  if (ctx.signal?.aborted || event.outcome !== "completed" || !state.hasMutationThisRun) return undefined;
  const snapshotVersion = state.mutationVersion;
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
    if (r.status === "missing_warn") ctx.ui.notify(sanitizeTerminalMultilineText(r.summary), "warning");
  }
  if (!suite.blocked) {
    if (state.mutationVersion === snapshotVersion) {
      state.hasMutationThisRun = false;
      state.lastBeforeSettlePassed = true;
    }
    state.consecutiveSameSummary = 0;
    state.lastBlockedSummary = "";
    return undefined;
  }
  const untrustedBlocked = suite.results.some((r) => r.status === "untrusted_block");
  const ledgerCorrupt = suite.results.some((r) => r.status === "untrusted_block" && r.trustCheck?.status === "ledger_corrupt");
  return buildBeforeSettleBlockedResult(event, ctx, state, suite.summary, snapshotVersion, untrustedBlocked, ledgerCorrupt);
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
      await handleGateSlashCommand({
        pi,
        args,
        ctx,
        state,
        env,
        isReadonlyActive: () =>
          isEffectiveReadonlyActive(state.readonlyModeEnabled, ctx.cwd, env) || isSessionPlanReadonlyActive(ctx, env),
        syncTokens,
      });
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
    state.readonlyModeEnabled = readSessionReadonlyMode(ctx);
    lastAnnouncedReadonly = restoreLastAnnouncedReadonly(ctx);
    resetRunTracking(state);
    resetSessionAuthState(state);
    state.optionalGuards.readLedger.clear();
    state.optionalGuards.runawayGuard.reset();
    syncReadonlyUiStatus(ctx, isEffectiveReadonlyActive(state.readonlyModeEnabled, ctx.cwd, env));
    syncGuardTokenStatus(ctx, state);
  });

  pi.on("session_tree", (_event, ctx) => {
    state.readonlyModeEnabled = readSessionReadonlyMode(ctx);
    lastAnnouncedReadonly = restoreLastAnnouncedReadonly(ctx);
    state.pendingBlockedCommit = null;
    syncReadonlyUiStatus(ctx, isEffectiveReadonlyActive(state.readonlyModeEnabled, ctx.cwd, env));
    syncGuardTokenStatus(ctx, state);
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
    if (state.pendingBlockedCommit) {
      if (state.pendingBlockedCommit.resumePhase === "queued") {
        state.pendingBlockedCommit.resumePhase = "active";
      } else {
        state.pendingBlockedCommit = null;
        syncGuardTokenStatus(ctx, state);
      }
    }
    const { effective } = resolveEffectiveConfigCached(resolveTeaHome(env), ctx.cwd, env);
    const active = state.readonlyModeEnabled || effective.guardrails.readonly;
    const source = !active ? undefined : effective.guardrails.readonly ? "config" : "session";
    syncReadonlyUiStatus(ctx, active);
    // Deliver /readonly transitions via an append-only tail custom message instead of mutating
    // systemPromptOptions.sections so prompt caches survive toggling across all model providers.
    const transition = buildReadonlyTransitionMessage(active, lastAnnouncedReadonly, source);
    lastAnnouncedReadonly = transition.nextAnnounced;
    return transition.message ? { message: transition.message } : undefined;
  });
}

export function registerGuardGateExtension(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv = process.env,
  options?: { canSuggestAdvisor?: (ctx: ExtensionContext) => boolean },
): { markWorkspaceMutated: () => void } {
  const state: GuardGateRuntimeState = {
    readonlyModeEnabled: false,
    gitWriteAuthorizedOnce: false,
    pendingBlockedCommit: null,
    mutationVersion: 0,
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

  pi.on("agent_settled", (event, ctx) => {
    const aborted = Boolean((event as { aborted?: unknown } | undefined)?.aborted);
    if (!aborted && state.lastBeforeSettlePassed) state.hasMutationThisRun = false;
    state.lastBeforeSettlePassed = false;
    if (state.pendingBlockedCommit && (state.pendingBlockedCommit.resumePhase === "active" || aborted)) {
      state.pendingBlockedCommit = null;
      syncGuardTokenStatus(ctx, state);
    }
    resetTurnCounters(state);
  });

  pi.on("user_bash", (event, ctx) => {
    if (typeof event.command === "string") {
      const teaHome = resolveTeaHome(env);
      const planMode = resolveActivePlanGuardState(ctx, env);
      const allowRedir = planMode?.active
        ? createPlanRedirMatcher(planMode, ctx.cwd)
        : createTempRedirMatcher([ctx.cwd, teaHome]);
      if (isShellMutatingCommand(event.command, 0, { isAllowedRedirTarget: allowRedir })) {
        recordWorkspaceMutation(state);
        if (isEffectiveReadonlyActive(state.readonlyModeEnabled, ctx.cwd, env)) {
          ctx.ui.notify("Note: /readonly is active; direct user shell command was allowed and marked for before_settle gates.", "warning");
        }
      }
    }
    return undefined;
  });

  pi.on("tool_call", (event, ctx) => handleGuardToolCall(pi, event, ctx, state, env));
  pi.on("tool_result", (event, ctx) => {
    if (event.toolCallId && state.blockedToolCallIds.delete(event.toolCallId)) return undefined;
    const { effective } = resolveEffectiveConfigCached(resolveTeaHome(env), ctx.cwd, env);
    const planMode = resolveActivePlanGuardState(ctx, env, effective.bundledExtensions.plan !== false);
    if (didToolResultMutateWorkspace(pi, event, ctx.cwd, env, planMode)) {
      recordWorkspaceMutation(state);
    }
    return applyOptionalPostToolGuards(
      event as unknown as Parameters<typeof applyOptionalPostToolGuards>[0],
      effective.guardrails,
      ctx,
      state.optionalGuards,
      options?.canSuggestAdvisor ? () => Boolean(options.canSuggestAdvisor?.(ctx)) : undefined,
    ) as never;
  });
  pi.on("agent_before_settle", (event, ctx) => handleBeforeSettle(pi, event, ctx, state, env) as never);

  registerGateMessageRenderers(pi);
  registerGuardGateCommands(pi, state, env);
  return { markWorkspaceMutated: () => recordWorkspaceMutation(state) };
}
