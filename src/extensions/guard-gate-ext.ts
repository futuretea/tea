import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveEffectiveConfig, resolveTeaHome } from "../core/config-layers.js";
import {
  type BypassTriggerScope,
  GateBypassManager,
  runGatesForTrigger,
} from "../core/gate-engine.js";
import {
  detectGitWriteSubcommand,
  evaluateToolCallGuardrail,
  isShellMutatingCommand,
} from "../core/guardrails.js";

const READONLY_MODE_ENTRY_TYPE = "tea-readonly-mode";
const LEGACY_PLAN_MODE_ENTRY_TYPE = "tea-plan-mode";
const READONLY_STATUS_KEY = "tea-readonly";
const GIT_ALLOW_STATUS_KEY = "tea-git-allow";
const GATE_BYPASS_STATUS_KEY = "tea-gate-bypass";
const READONLY_PROMPT_NOTICE =
  "[tea-readonly] Session read-only guardrail mode is ON. Do not attempt file edits, writes, or mutating shell commands; the user can run /readonly off when ready to edit.";
const SUBAGENT_MUTATION_TOOLS = new Set(["subagent", "parallel_readonly_subagents"]);
const GATE_AUDIT_ENTRY_TYPE = "tea-gate-audit";
const MAX_CONSECUTIVE_SAME_SUMMARY = 2;
const MAX_TOTAL_AUTO_CONTINUE = 3;

const GATE_USAGE =
  'Usage: /gate [run|status|bypass --once "<reason>" [--trigger pre_commit|before_settle]|bypass clear]';

type ParsedBypassCommand =
  | { action: "clear" }
  | { action: "issue"; reason: string; triggerScope: BypassTriggerScope }
  | { action: "error"; error: string };

function parseBypassCommandArgs(raw: string): ParsedBypassCommand {
  const trimmed = raw.trim();
  const bypassMatch = /^bypass(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!bypassMatch) return { action: "error", error: GATE_USAGE };
  let rest = (bypassMatch[1] ?? "").trim();
  if (rest === "clear") return { action: "clear" };
  if (!/^--once(?:\s|$)/.test(rest)) {
    return { action: "error", error: GATE_USAGE };
  }
  rest = rest.slice("--once".length).trim();

  let triggerScope: BypassTriggerScope = "any";
  const triggerPattern = /(?:^|\s)--trigger(?:=(\S*)|\s+(\S+))?/g;
  const triggerMatches = [...rest.matchAll(triggerPattern)];
  if (triggerMatches.length > 1) {
    return { action: "error", error: "Only one --trigger flag may be specified (pre_commit or before_settle)." };
  }
  if (triggerMatches.length === 1 && triggerMatches[0]) {
    const match = triggerMatches[0];
    const value = match[1] ?? match[2] ?? "";
    if (value !== "pre_commit" && value !== "before_settle") {
      return {
        action: "error",
        error: `Invalid --trigger value "${value || "(missing)"}". Expected "pre_commit" or "before_settle" (underscore, not hyphen).`,
      };
    }
    triggerScope = value;
    const start = match.index ?? 0;
    rest = `${rest.slice(0, start)} ${rest.slice(start + match[0].length)}`.trim();
  }

  const unquoted = rest.replace(/^["']|["']$/g, "").trim();
  if (!unquoted) {
    return { action: "error", error: 'Bypass requires a non-empty reason: /gate bypass --once "<reason>"' };
  }
  return { action: "issue", reason: unquoted, triggerScope };
}

function restoreReadonlyMode(ctx: ExtensionContext): boolean {
  let enabled = false;
  try {
    const entries = ctx.sessionManager.getEntries();
    for (const entry of entries) {
      if (
        entry.type === "custom" &&
        (entry.customType === READONLY_MODE_ENTRY_TYPE || entry.customType === LEGACY_PLAN_MODE_ENTRY_TYPE)
      ) {
        const data = entry.data as { enabled?: unknown } | undefined;
        if (typeof data?.enabled === "boolean") enabled = data.enabled;
      }
    }
  } catch {
    return enabled;
  }
  return enabled;
}

function isEffectiveReadonlyActive(sessionEnabled: boolean, cwd: string, env: NodeJS.ProcessEnv): boolean {
  if (sessionEnabled) return true;
  const { effective } = resolveEffectiveConfig(resolveTeaHome(env), cwd, env);
  return effective.guardrails.readonly;
}

function syncReadonlyUiAndPrompt(
  ctx: ExtensionContext,
  active: boolean,
  systemPromptOptions?: { sections?: Record<string, string> },
): void {
  const uiWithStatus = ctx.ui as { setStatus?: (key: string, text: string | undefined) => void };
  uiWithStatus.setStatus?.(READONLY_STATUS_KEY, active ? "[READONLY]" : undefined);
  if (!systemPromptOptions) return;
  if (active) {
    if (!systemPromptOptions.sections) systemPromptOptions.sections = {};
    systemPromptOptions.sections.tea_readonly = READONLY_PROMPT_NOTICE;
  } else if (systemPromptOptions.sections && "tea_readonly" in systemPromptOptions.sections) {
    delete systemPromptOptions.sections.tea_readonly;
  }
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

function didToolResultMutateWorkspace(
  event: { toolName: string; isError?: boolean; input?: unknown; details?: unknown },
  cwd: string,
  env: NodeJS.ProcessEnv,
): boolean {
  if (SUBAGENT_MUTATION_TOOLS.has(event.toolName)) {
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
    syncReadonlyUiAndPrompt(ctx, currentlyActive);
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
  syncReadonlyUiAndPrompt(ctx, active);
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
  totalAutoContinue: number;
  consecutiveSameSummary: number;
  lastBlockedSummary: string;
  readonly blockedToolCallIds: Set<string>;
  readonly bypassManager: GateBypassManager;
}

function resetRunTracking(state: GuardGateRuntimeState): void {
  state.hasMutationThisRun = false;
  state.totalAutoContinue = 0;
  state.consecutiveSameSummary = 0;
  state.lastBlockedSummary = "";
  state.blockedToolCallIds.clear();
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
}): Promise<{ blocked?: { block: true; reason: string }; usedOnceToken: boolean; isGitCommit: boolean }> {
  const { event, decision, state, ctx } = args;
  const input = (event.input ?? {}) as Record<string, unknown>;
  const cmd = typeof input.command === "string" ? input.command : "";

  if (decision.action === "block") {
    if (decision.ruleId === "guard-git-write-auth" && ctx.hasUI) {
      const confirmed = await ctx.ui.confirm(
        "Authorize Git write operation?",
        `Command: ${cmd}\n\nAllow this single Git write command?`,
      );
      if (!confirmed) return { blocked: { block: true, reason: decision.reason }, usedOnceToken: false, isGitCommit: false };
      return { usedOnceToken: false, isGitCommit: detectGitWriteSubcommand(cmd).isGitCommit };
    }
    return { blocked: { block: true, reason: decision.reason }, usedOnceToken: false, isGitCommit: false };
  }

  const usedOnceToken = Boolean(decision.gitWriteMatched && state.gitWriteAuthorizedOnce);
  let isGitCommit = Boolean(decision.gitCommitMatched);
  if (!isGitCommit && (event.toolName === "bash" || event.toolName === "powershell") && cmd) {
    isGitCommit = detectGitWriteSubcommand(cmd).isGitCommit;
  }
  return { usedOnceToken, isGitCommit };
}

async function handleGuardToolCall(
  pi: ExtensionAPI,
  event: { toolCallId?: string; toolName: string; input?: unknown },
  ctx: ExtensionContext,
  state: GuardGateRuntimeState,
  env: NodeJS.ProcessEnv,
): Promise<{ block: true; reason: string } | undefined> {
  const teaHome = resolveTeaHome(env);
  const { effective } = resolveEffectiveConfig(teaHome, ctx.cwd, env);
  const input = (event.input ?? {}) as Record<string, unknown>;
  const decision = evaluateToolCallGuardrail(
    { toolName: event.toolName, input, cwd: ctx.cwd },
    effective.guardrails,
    { readonlyModeEnabled: state.readonlyModeEnabled, gitWriteAuthorizedOnce: state.gitWriteAuthorizedOnce },
  );

  const auth = await resolveGitAuthorizationAndCommit({ event, decision, state, ctx });
  if (auth.blocked) {
    if (event.toolCallId) state.blockedToolCallIds.add(event.toolCallId);
    return auth.blocked;
  }

  // Seam #3: git commit order MUST be: auth verified -> pre_commit gate -> consume once-token.
  if (auth.isGitCommit) {
    const suite = await runGatesForTrigger(
      effective.gates,
      { teaHome, cwd: ctx.cwd, trigger: "pre_commit", env },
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
  if (event.outcome !== "completed" || !state.hasMutationThisRun) return undefined;
  const teaHome = resolveTeaHome(env);
  const { effective } = resolveEffectiveConfig(teaHome, ctx.cwd, env);
  const suite = await runGatesForTrigger(
    effective.gates,
    { teaHome, cwd: ctx.cwd, trigger: "before_settle", env },
    { manager: state.bypassManager, writeAudit: (record) => pi.appendEntry(GATE_AUDIT_ENTRY_TYPE, record) },
  );
  syncGuardTokenStatus(ctx, state);
  for (const r of suite.results) {
    if (r.status === "missing_warn") ctx.ui.notify(r.summary, "warning");
  }
  if (!suite.blocked) {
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
    return {
      entries: [
        ...event.entries,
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

  const blockedMsg =
    `External gate blocked settlement after loop-breaker limit (${state.totalAutoContinue} auto-continues).\n` +
    `${suite.summary}\n` +
    `To override once with audit: /gate bypass --once "<reason>"`;
  ctx.ui.notify(blockedMsg, "error");
  return {
    entries: [
      ...event.entries,
      { type: "custom_message", customType: "tea-gate-blocked", content: blockedMsg, display: true },
    ],
    continue: false,
  };
}

function handleGitAllowSlashCommand(args: string, ctx: ExtensionContext, state: GuardGateRuntimeState): void {
  const sub = args.trim().toLowerCase();
  if (sub === "--once" || sub === "once" || sub === "") {
    state.gitWriteAuthorizedOnce = true;
    syncGuardTokenStatus(ctx, state);
    ctx.ui.notify("Authorized next single Git write command in this session.", "info");
    return;
  }
  if (sub === "clear") {
    state.gitWriteAuthorizedOnce = false;
    syncGuardTokenStatus(ctx, state);
    ctx.ui.notify("Cleared pending single-use Git write authorization.", "info");
    return;
  }
  if (sub === "status") {
    ctx.ui.notify(`Git write one-time auth: ${state.gitWriteAuthorizedOnce ? "READY" : "NONE"}.`, "info");
    return;
  }
  ctx.ui.notify("Usage: /git-allow [--once|status|clear]", "warning");
}

async function handleGateSlashCommand(
  args: string,
  ctx: ExtensionContext,
  state: GuardGateRuntimeState,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const trimmed = args.trim();
  const teaHome = resolveTeaHome(env);
  const { effective } = resolveEffectiveConfig(teaHome, ctx.cwd, env);

  if (/^bypass(?:\s|$)/.test(trimmed)) {
    const parsed = parseBypassCommandArgs(trimmed);
    if (parsed.action === "error") {
      ctx.ui.notify(parsed.error, "warning");
      return;
    }
    if (parsed.action === "clear") {
      state.bypassManager.clear();
      syncGuardTokenStatus(ctx, state);
      ctx.ui.notify("Cleared pending single-use gate bypass.", "info");
      return;
    }
    const token = state.bypassManager.issueOnce(parsed.reason, parsed.triggerScope);
    syncGuardTokenStatus(ctx, state);
    ctx.ui.notify(
      `Issued single-use gate bypass (scope=${token.triggerScope}, reason="${token.reason}"). Audit will be logged on consumption.`,
      "warning",
    );
    return;
  }

  if (trimmed === "status") {
    const active = state.bypassManager.getActive();
    const gateNames = effective.gates
      .map((g) => `${g.id}(${g.enabled ? "on" : "off"},${g.triggers.join("+")},${g.onMissing})`)
      .join(", ");
    ctx.ui.notify(
      `Gates: ${gateNames || "none"} | Pending bypass: ${active ? `${active.triggerScope} ("${active.reason}")` : "none"}`,
      "info",
    );
    return;
  }

  if (trimmed === "" || trimmed === "run") {
    const suite = await runGatesForTrigger(effective.gates, { teaHome, cwd: ctx.cwd, trigger: "manual", env });
    ctx.ui.notify(suite.summary, suite.blocked ? "error" : "info");
    return;
  }

  ctx.ui.notify(GATE_USAGE, "warning");
}

export function registerGuardGateExtension(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  const state: GuardGateRuntimeState = {
    readonlyModeEnabled: false,
    gitWriteAuthorizedOnce: false,
    hasMutationThisRun: false,
    totalAutoContinue: 0,
    consecutiveSameSummary: 0,
    lastBlockedSummary: "",
    blockedToolCallIds: new Set<string>(),
    bypassManager: new GateBypassManager(),
  };

  pi.on("session_start", (_event, ctx) => {
    state.readonlyModeEnabled = restoreReadonlyMode(ctx);
    resetRunTracking(state);
    resetSessionAuthState(state);
    syncReadonlyUiAndPrompt(ctx, isEffectiveReadonlyActive(state.readonlyModeEnabled, ctx.cwd, env));
    syncGuardTokenStatus(ctx, state);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    resetRunTracking(state);
    resetSessionAuthState(state);
    syncGuardTokenStatus(ctx, state);
  });

  pi.on("before_agent_start", (event, ctx) => {
    resetRunTracking(state);
    syncReadonlyUiAndPrompt(ctx, isEffectiveReadonlyActive(state.readonlyModeEnabled, ctx.cwd, env), event.systemPromptOptions);
    return undefined;
  });

  pi.on("agent_settled", () => {
    resetRunTracking(state);
  });

  pi.on("tool_call", (event, ctx) => handleGuardToolCall(pi, event, ctx, state, env));

  pi.on("tool_result", (event, ctx) => {
    if (event.toolCallId && state.blockedToolCallIds.delete(event.toolCallId)) return undefined;
    if (didToolResultMutateWorkspace(event, ctx.cwd, env)) state.hasMutationThisRun = true;
    return undefined;
  });

  pi.on("agent_before_settle", (event, ctx) => handleBeforeSettle(pi, event, ctx, state, env) as never);

  pi.registerCommand("readonly", {
    description: "Toggle session read-only guardrail mode: /readonly [on|off|status]",
    async handler(args, ctx) {
      state.readonlyModeEnabled = applyReadonlyCommand(pi, args, state.readonlyModeEnabled, ctx, env);
    },
  });

  pi.registerCommand("git-allow", {
    description: "Authorize one Git write command in this session: /git-allow [--once|status|clear]",
    async handler(args, ctx) {
      handleGitAllowSlashCommand(args, ctx, state);
    },
  });

  pi.registerCommand("gate", {
    description:
      'Run external gates or manage audited single-use bypass: /gate [run|status|bypass --once "<reason>" [--trigger pre_commit|before_settle]|bypass clear]',
    async handler(args, ctx) {
      await handleGateSlashCommand(args, ctx, state, env);
    },
  });
}
