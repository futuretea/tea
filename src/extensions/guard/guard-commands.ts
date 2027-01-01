import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveEffectiveConfig } from "../../core/config-layers.js";
import { resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import type { TeaEffectiveConfig } from "../../core/config-schema.js";
import { type BypassTriggerScope, type GateBypassManager, runGatesForTrigger } from "../../core/gate-engine.js";
import {
  type PlanModeGuardState,
  createPlanRedirMatcher,
  createTempRedirMatcher,
  isManagedPlanArtifactPath,
} from "../../core/guard/plan-guard.js";
import { scanHighConfidenceSecrets } from "../../core/guard/secret-redact.js";
import { sanitizeTerminalInlineText, sanitizeTerminalMultilineText } from "../../core/guard/terminal-sanitize.js";
import {
  type GuardrailDecision,
  detectGitWriteSubcommand,
  isShellMutatingCommand,
} from "../../core/guardrails.js";
import type { ToolGuardAnnotations } from "../../core/guard/tool-call/mcp-readonly-guard.js";
import { canonicalizePathBestEffort } from "../../core/protected-paths.js";
import type { TeaInteractionBridge } from "../session/interaction-bridge.js";

const READONLY_NOTICE_MESSAGE_TYPE = "tea-readonly-notice";
const READONLY_PROMPT_NOTICE =
  "[tea-readonly] Session read-only guardrail mode is ON. Do not attempt file edits, writes, or mutating shell commands; the user can run /readonly off when ready to edit.";
const READONLY_CONFIG_PROMPT_NOTICE =
  "[tea-readonly] Read-only guardrail mode is ON via configuration (guardrails.readonly). Do not attempt file edits, writes, or mutating shell commands; the user must update tea.config.json or tea.local.json to disable it.";
const READONLY_OFF_PROMPT_NOTICE =
  "[tea-readonly] Session read-only guardrail mode is now OFF. File edits, writes, and workspace mutations are permitted again (subject to normal guardrails).";
const SUBAGENT_MUTATION_TOOLS = new Set(["subagent", "parallel_readonly_subagents", "workflow_step"]);

export function restoreLastAnnouncedReadonly(ctx: ExtensionContext): boolean | null {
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

export function buildReadonlyTransitionMessage(
  active: boolean,
  lastAnnounced: boolean | null,
  source: "session" | "config" = "session",
): { nextAnnounced: boolean | null; message?: { customType: string; content: string; display: false; details: { enabled: boolean } } } {
  if (active && lastAnnounced !== true) {
    return {
      nextAnnounced: true,
      message: {
        customType: READONLY_NOTICE_MESSAGE_TYPE,
        content: source === "config" ? READONLY_CONFIG_PROMPT_NOTICE : READONLY_PROMPT_NOTICE,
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

export function lookupToolAnnotations(
  pi: ExtensionAPI,
  toolName: string,
): ToolGuardAnnotations | undefined {
  if (typeof pi.getAllTools !== "function") return undefined;
  try {
    const found = pi.getAllTools().find((t) => t.name === toolName);
    return found?.annotations as ToolGuardAnnotations | undefined;
  } catch {
    return undefined;
  }
}

function didBatchEditMutateWorkspace(details: unknown, cwd: string, teaHome: string): boolean {
  const rec = details as { mutated?: unknown; mutatedFiles?: unknown } | undefined;
  if (rec?.mutated !== true) return false;
  const files = Array.isArray(rec.mutatedFiles)
    ? rec.mutatedFiles.filter((f): f is string => typeof f === "string" && f.trim().length > 0)
    : [];
  if (files.length === 0) return true;
  return files.some((file) => !isManagedPlanArtifactPath({ path: file }, cwd, teaHome));
}

export function didToolResultMutateWorkspace(
  pi: ExtensionAPI,
  event: { toolName: string; isError?: boolean; input?: unknown; details?: unknown },
  cwd: string,
  env: NodeJS.ProcessEnv,
  planMode?: PlanModeGuardState,
): boolean {
  if (SUBAGENT_MUTATION_TOOLS.has(event.toolName) || event.toolName === "background_task" || event.toolName === "lens") {
    const details = event.details as { mutated?: unknown } | undefined;
    return details?.mutated === true;
  }
  const teaHome = resolveTeaHome(env);
  if (event.toolName === "batch_edit") return didBatchEditMutateWorkspace(event.details, cwd, teaHome);
  if (event.toolName === "write" || event.toolName === "edit") {
    if (event.isError) return false;
    return !isManagedPlanArtifactPath(event.input as Record<string, unknown> | undefined, cwd, teaHome);
  }
  if (event.toolName === "bash" || event.toolName === "powershell") {
    // Non-zero bash exit (e.g. `sed -i ... && failing-test`) can still have mutated workspace files.
    const input = event.input as Record<string, unknown> | undefined;
    const cmd = typeof input?.command === "string" ? input.command : "";
    if (!cmd) return false;
    const allowRedir = planMode?.active
      ? createPlanRedirMatcher(planMode, cwd)
      : createTempRedirMatcher([cwd, teaHome]);
    return isShellMutatingCommand(cmd, 0, { isAllowedRedirTarget: allowRedir });
  }
  const annotations = lookupToolAnnotations(pi, event.toolName);
  return annotations?.readOnlyHint === false && !event.isError;
}

export const GATE_USAGE =
  'Usage: /gate [run|status|bypass --once "<reason>" [--trigger pre_commit|before_settle]|bypass clear]';

const GIT_ALLOW_STATUS_KEY = "tea-git-allow";
const GATE_BYPASS_STATUS_KEY = "tea-gate-bypass";

export type PendingCommitResumePhase = "waiting" | "queued" | "active";

export interface PendingBlockedCommit {
  readonly toolName: string;
  readonly command: string;
  readonly cwd: string;
  interactiveAuthPreserved: boolean;
  resumePhase: PendingCommitResumePhase;
}

export interface GuardSlashStateLike {
  gitWriteAuthorizedOnce: boolean;
  pendingBlockedCommit: PendingBlockedCommit | null;
  readonly bypassManager: GateBypassManager;
}

export interface GitAuthResolution {
  blocked?: { block: true; reason: string; terminate?: boolean };
  usedOnceToken: boolean;
  confirmedInteractive: boolean;
  reusedPreservedCommitAuth: boolean;
  isGitCommit: boolean;
}

export function canReusePreservedCommitAuth(
  pending: PendingBlockedCommit | null,
  toolName: string,
  command: string,
  cwd: string,
): boolean {
  if (!pending || !pending.interactiveAuthPreserved) return false;
  if (pending.toolName !== toolName) return false;
  if (!command.trim() || command.trim() !== pending.command.trim()) return false;
  if (canonicalizePathBestEffort(pending.cwd) !== canonicalizePathBestEffort(cwd)) return false;
  return detectGitWriteSubcommand(command).isGitCommit;
}

export function syncGuardTokenStatus(ctx: ExtensionContext, state: GuardSlashStateLike): void {
  const uiWithStatus = ctx.ui as { setStatus?: (key: string, text: string | undefined) => void };
  const gitBadge = state.gitWriteAuthorizedOnce
    ? "[GIT-ALLOW once]"
    : state.pendingBlockedCommit?.interactiveAuthPreserved
      ? "[GIT-COMMIT once]"
      : undefined;
  uiWithStatus.setStatus?.(GIT_ALLOW_STATUS_KEY, gitBadge);
  const bypass = state.bypassManager.getActive();
  const bypassBadge = bypass
    ? `[GATE-BYPASS once${bypass.triggerScope === "any" ? "" : `:${bypass.triggerScope}`}]`
    : undefined;
  uiWithStatus.setStatus?.(GATE_BYPASS_STATUS_KEY, bypassBadge);
}

async function confirmGitWriteOperation(params: {
  cmd: string;
  ctx: ExtensionContext;
  interactionBridge?: TeaInteractionBridge;
}): Promise<boolean> {
  const { cmd, ctx, interactionBridge } = params;
  const confirmTitle = "Authorize Git write operation?";
  const confirmMessage = `Command: ${sanitizeTerminalMultilineText(cmd)}\n\nAllow this single Git write command?`;
  const canUseTui = Boolean(ctx.hasUI && typeof ctx.ui?.confirm === "function");
  if (interactionBridge) {
    const raced = await interactionBridge.requestConfirm({
      category: "git-write-auth",
      title: confirmTitle,
      message: confirmMessage,
      command: cmd,
      signal: ctx.signal,
      canUseTui,
      runTui: (raceSignal) =>
        ctx.ui.confirm(confirmTitle, confirmMessage, { blockedKind: "permission", signal: raceSignal }),
    });
    return (
      (raced.source === "tui" && raced.value === true) ||
      (raced.source === "external" && raced.response.kind === "approved")
    );
  }
  if (!canUseTui) return false;
  return Boolean(
    await ctx.ui.confirm(confirmTitle, confirmMessage, { blockedKind: "permission", signal: ctx.signal }),
  );
}

export async function resolveGitAuthorizationAndCommit(args: {
  event: { toolName: string; input?: unknown };
  decision: GuardrailDecision;
  state: GuardSlashStateLike;
  ctx: ExtensionContext;
  interactionBridge?: TeaInteractionBridge;
}): Promise<GitAuthResolution> {
  const { event, decision, state, ctx, interactionBridge } = args;
  const input = (event.input ?? {}) as Record<string, unknown>;
  const cmd = typeof input.command === "string" ? input.command : "";

  if (decision.action === "block") {
    if (decision.ruleId === "guard-git-write-auth") {
      if (canReusePreservedCommitAuth(state.pendingBlockedCommit, event.toolName, cmd, ctx.cwd)) {
        return { usedOnceToken: false, confirmedInteractive: false, reusedPreservedCommitAuth: true, isGitCommit: true };
      }
      if (await confirmGitWriteOperation({ cmd, ctx, interactionBridge })) {
        return {
          usedOnceToken: false,
          confirmedInteractive: true,
          reusedPreservedCommitAuth: false,
          isGitCommit: detectGitWriteSubcommand(cmd).isGitCommit,
        };
      }
    }
    const hardTerminate = decision.ruleId !== "guard-git-write-auth";
    return {
      blocked: { block: true, reason: decision.reason, ...(hardTerminate ? { terminate: true } : {}) },
      usedOnceToken: false,
      confirmedInteractive: false,
      reusedPreservedCommitAuth: false,
      isGitCommit: false,
    };
  }

  const usedOnceToken = Boolean(decision.gitWriteMatched && state.gitWriteAuthorizedOnce);
  let isGitCommit = Boolean(decision.gitCommitMatched);
  if (!isGitCommit && (event.toolName === "bash" || event.toolName === "powershell") && cmd) {
    isGitCommit = detectGitWriteSubcommand(cmd).isGitCommit;
  }
  return { usedOnceToken, confirmedInteractive: false, reusedPreservedCommitAuth: false, isGitCommit };
}

type ParsedBypassCommand =
  | { action: "clear" }
  | { action: "issue"; reason: string; triggerScope: BypassTriggerScope }
  | { action: "error"; error: string };

export function parseBypassCommandArgs(raw: string): ParsedBypassCommand {
  const trimmed = raw.trim();
  const bypassMatch = /^bypass(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!bypassMatch) return { action: "error", error: GATE_USAGE };
  let rest = (bypassMatch[1] ?? "").trim();
  if (rest === "clear") return { action: "clear" };
  if (!/^--once(?:\s|$)/.test(rest)) return { action: "error", error: GATE_USAGE };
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

function tryResumeBlockedCommit(params: {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  state: GuardSlashStateLike;
  isReadonlyActive: () => boolean;
  reasonLine: string;
}): boolean {
  const { pi, ctx, state, isReadonlyActive, reasonLine } = params;
  const pending = state.pendingBlockedCommit;
  if (!pending || ctx.signal?.aborted || isReadonlyActive()) return false;
  if (canonicalizePathBestEffort(pending.cwd) !== canonicalizePathBestEffort(ctx.cwd)) return false;
  if (typeof pi.sendUserMessage !== "function") return false;

  const commandHint =
    pending.command.trim() && scanHighConfidenceSecrets(pending.command).length === 0
      ? `\n\n\`\`\`sh\n${pending.command.trim()}\n\`\`\``
      : "";
  const prompt = `${reasonLine} Please retry the previously blocked commit command.${commandHint}`;
  const prevPhase = pending.resumePhase;
  try {
    pending.resumePhase = "queued";
    pi.sendUserMessage(prompt, { deliverAs: "followUp" });
    return true;
  } catch {
    pending.resumePhase = prevPhase;
    return false;
  }
}

export function handleGitAllowSlashCommand(
  args: string,
  ctx: ExtensionContext,
  state: GuardSlashStateLike,
  syncTokens: (ctx: ExtensionContext) => void,
): void {
  const sub = args.trim().toLowerCase();
  if (sub === "--once" || sub === "once" || sub === "") {
    state.gitWriteAuthorizedOnce = true;
    syncTokens(ctx);
    ctx.ui.notify("Authorized next single Git write command in this session.", "info");
    return;
  }
  if (sub === "clear") {
    state.gitWriteAuthorizedOnce = false;
    if (state.pendingBlockedCommit) state.pendingBlockedCommit.interactiveAuthPreserved = false;
    syncTokens(ctx);
    ctx.ui.notify("Cleared pending single-use Git write authorization.", "info");
    return;
  }
  if (sub === "status") {
    const ready = state.gitWriteAuthorizedOnce
      ? "READY"
      : state.pendingBlockedCommit?.interactiveAuthPreserved
        ? "READY (pending commit)"
        : "NONE";
    ctx.ui.notify(`Git write one-time auth: ${ready}.`, "info");
    return;
  }
  ctx.ui.notify("Usage: /git-allow [--once|status|clear]", "warning");
}

function handleGateBypassSubcommand(params: {
  pi: ExtensionAPI;
  trimmed: string;
  ctx: ExtensionContext;
  state: GuardSlashStateLike;
  isReadonlyActive: () => boolean;
  syncTokens: (ctx: ExtensionContext) => void;
}): void {
  const { pi, trimmed, ctx, state, isReadonlyActive, syncTokens } = params;
  const parsed = parseBypassCommandArgs(trimmed);
  if (parsed.action === "error") {
    ctx.ui.notify(sanitizeTerminalInlineText(parsed.error), "warning");
    return;
  }
  if (parsed.action === "clear") {
    state.bypassManager.clear();
    syncTokens(ctx);
    ctx.ui.notify("Cleared pending single-use gate bypass.", "info");
    return;
  }
  const token = state.bypassManager.issueOnce(parsed.reason, parsed.triggerScope);
  syncTokens(ctx);
  const resumed =
    token.triggerScope === "any" || token.triggerScope === "pre_commit"
      ? tryResumeBlockedCommit({
          pi,
          ctx,
          state,
          isReadonlyActive,
          reasonLine: `Issued single-use pre_commit gate bypass ("${token.reason}").`,
        })
      : false;
  ctx.ui.notify(
    `Issued single-use gate bypass (scope=${token.triggerScope}, reason="${sanitizeTerminalInlineText(token.reason)}"). Audit will be logged on consumption.${resumed ? " Resuming blocked commit..." : ""}`,
    "warning",
  );
}

function isGateSuiteAborted(
  suite: { results: ReadonlyArray<{ status: string }> },
  signal?: AbortSignal,
): boolean {
  return Boolean(signal?.aborted) || suite.results.some((r) => r.status === "aborted");
}

function canResumePendingCommitHere(
  pending: PendingBlockedCommit | null,
  cwd: string,
  isReadonlyActive: () => boolean,
): boolean {
  if (!pending || isReadonlyActive()) return false;
  return canonicalizePathBestEffort(pending.cwd) === canonicalizePathBestEffort(cwd);
}

async function handleGateRunSubcommand(params: {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  state: GuardSlashStateLike;
  effective: TeaEffectiveConfig;
  teaHome: string;
  env: NodeJS.ProcessEnv;
  isReadonlyActive: () => boolean;
}): Promise<void> {
  const { pi, ctx, state, effective, teaHome, env, isReadonlyActive } = params;
  const suite = await runGatesForTrigger(effective.gates, {
    teaHome,
    cwd: ctx.cwd,
    trigger: "manual",
    env,
    bundledExtensions: effective.bundledExtensions,
    signal: ctx.signal,
  });
  if (suite.blocked || isGateSuiteAborted(suite, ctx.signal)) {
    ctx.ui.notify(sanitizeTerminalMultilineText(suite.summary), suite.blocked ? "error" : "warning");
    return;
  }
  let summaryText = sanitizeTerminalMultilineText(suite.summary);
  const preCommitOnlyGates = effective.gates.filter(
    (g) => g.enabled && g.triggers.includes("pre_commit") && !g.triggers.includes("manual"),
  );
  if (canResumePendingCommitHere(state.pendingBlockedCommit, ctx.cwd, isReadonlyActive) && preCommitOnlyGates.length > 0) {
    const preCommitSuite = await runGatesForTrigger(preCommitOnlyGates, {
      teaHome,
      cwd: ctx.cwd,
      trigger: "pre_commit",
      env,
      bundledExtensions: effective.bundledExtensions,
      signal: ctx.signal,
    });
    const safePreSummary = sanitizeTerminalMultilineText(preCommitSuite.summary);
    if (preCommitSuite.blocked || isGateSuiteAborted(preCommitSuite, ctx.signal)) {
      ctx.ui.notify(safePreSummary, preCommitSuite.blocked ? "error" : "warning");
      return;
    }
    summaryText = suite.results.length > 0 ? `${summaryText}\n${safePreSummary}` : safePreSummary;
  }
  const resumed = tryResumeBlockedCommit({
    pi,
    ctx,
    state,
    isReadonlyActive,
    reasonLine: "Pre-commit gate checks now pass.",
  });
  ctx.ui.notify(resumed ? `${summaryText}\nResuming blocked commit...` : summaryText, "info");
}

export async function handleGateSlashCommand(params: {
  pi: ExtensionAPI;
  args: string;
  ctx: ExtensionContext;
  state: GuardSlashStateLike;
  env: NodeJS.ProcessEnv;
  isReadonlyActive: () => boolean;
  syncTokens: (ctx: ExtensionContext) => void;
}): Promise<void> {
  const { pi, args, ctx, state, env, isReadonlyActive, syncTokens } = params;
  const trimmed = args.trim();
  const teaHome = resolveTeaHome(env);
  const { effective } = resolveEffectiveConfig(teaHome, ctx.cwd, env);

  if (/^bypass(?:\s|$)/.test(trimmed)) {
    handleGateBypassSubcommand({ pi, trimmed, ctx, state, isReadonlyActive, syncTokens });
    return;
  }
  if (trimmed === "status") {
    const active = state.bypassManager.getActive();
    const gateNames = effective.gates
      .map((g) => `${sanitizeTerminalInlineText(g.id)}(${g.enabled ? "on" : "off"},${g.triggers.join("+")},${g.onMissing})`)
      .join(", ");
    ctx.ui.notify(
      `Gates: ${gateNames || "none"} | Pending bypass: ${active ? `${active.triggerScope} ("${sanitizeTerminalInlineText(active.reason)}")` : "none"}`,
      "info",
    );
    return;
  }
  if (trimmed === "" || trimmed === "run") {
    await handleGateRunSubcommand({ pi, ctx, state, effective, teaHome, env, isReadonlyActive });
    return;
  }
  ctx.ui.notify(GATE_USAGE, "warning");
}
