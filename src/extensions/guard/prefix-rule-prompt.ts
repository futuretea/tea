import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CommandPrefixRule } from "../../core/config-schema.js";
import {
  type PrefixRuleMatchInfo,
  evaluateCommandPrefixRules,
} from "../../core/guard/shell/prefix-rules.js";
import { redactHighConfidenceSecrets } from "../../core/guard/secret-redact.js";
import { sanitizeTerminalInlineText, sanitizeTerminalMultilineText } from "../../core/guard/terminal-sanitize.js";
import { type GuardrailDecision, detectGitWriteSubcommand } from "../../core/guardrails.js";
import type { TeaInteractionBridge } from "../session/interaction-bridge.js";
import {
  type GitAuthResolution,
  type GuardSlashStateLike,
  resolveGitAuthorizationAndCommit,
} from "./guard-commands.js";
import { resolveMcpReadonlyPrompt } from "./mcp-readonly-prompt.js";

export interface PrefixRulePromptResolution {
  readonly approved: boolean;
  readonly blocked?: { readonly block: true; readonly reason: string };
}

function buildConfirmMessage(cmd: string, match: PrefixRuleMatchInfo | undefined): string {
  const safeCmd = sanitizeTerminalMultilineText(redactHighConfidenceSecrets(cmd).text);
  const parts: string[] = [`Command: ${safeCmd}`];
  if (match?.matchedPrefix && match.matchedPrefix.length > 0) {
    const prefix = sanitizeTerminalInlineText(redactHighConfidenceSecrets(match.matchedPrefix.join(" ")).text);
    const idPart = match.ruleId ? ` (rule "${sanitizeTerminalInlineText(match.ruleId)}")` : "";
    parts.push(`Matched prefix: ${prefix}${idPart}`);
  }
  if (match?.justification) {
    parts.push(`Reason: ${sanitizeTerminalInlineText(redactHighConfidenceSecrets(match.justification).text)}`);
  }
  parts.push("", "Allow this shell command once?");
  return parts.join("\n");
}

export function notifyPrefixRuleConfigErrors(ctx: ExtensionContext, errors: readonly string[]): void {
  const prefixErrors = errors.filter((err) => err.startsWith("[prefixRules]"));
  if (prefixErrors.length === 0) return;
  const body = prefixErrors.map((e) => sanitizeTerminalInlineText(e)).join("\n");
  ctx.ui?.notify?.(`Guardrail prefixRules config issues:\n${body}`, "warning");
}

/**
 * Interactive confirmation for `guard-prefix-rule-prompt` hits in the main session.
 * Races TUI confirmation with `interactionBridge` (`category: "prefix-rule-prompt"`) when wired,
 * and fails closed whenever interactive UI is unavailable and no external bridge claims the request.
 */
export async function resolvePrefixRulePrompt(params: {
  readonly cmd: string;
  readonly reason: string;
  readonly match?: PrefixRuleMatchInfo;
  readonly ctx: ExtensionContext;
  readonly interactionBridge?: TeaInteractionBridge;
}): Promise<PrefixRulePromptResolution> {
  const { cmd, reason, match, ctx, interactionBridge } = params;
  const confirmTitle = "Authorize shell command?";
  const confirmMessage = buildConfirmMessage(cmd, match);
  const canUseTui = Boolean(ctx.hasUI && typeof ctx.ui?.confirm === "function");

  let approved = false;
  if (interactionBridge) {
    const raced = await interactionBridge.requestConfirm({
      category: "prefix-rule-prompt",
      title: confirmTitle,
      message: confirmMessage,
      command: cmd,
      signal: ctx.signal,
      canUseTui,
      runTui: (raceSignal) =>
        ctx.ui.confirm(confirmTitle, confirmMessage, { blockedKind: "permission", signal: raceSignal }),
    });
    approved =
      (raced.source === "tui" && raced.value === true) ||
      (raced.source === "external" && raced.response.kind === "approved");
  } else if (canUseTui) {
    approved = Boolean(
      await ctx.ui.confirm(confirmTitle, confirmMessage, { blockedKind: "permission", signal: ctx.signal }),
    );
  }

  if (approved) return { approved: true };
  return { approved: false, blocked: { block: true, reason } };
}

async function resolveDirectPrefixPromptDecision(args: {
  readonly cmd: string;
  readonly decision: Extract<GuardrailDecision, { action: "block" }>;
  readonly state: GuardSlashStateLike;
  readonly ctx: ExtensionContext;
  readonly interactionBridge?: TeaInteractionBridge;
}): Promise<GitAuthResolution> {
  const { cmd, decision, state, ctx, interactionBridge } = args;
  const prompted = await resolvePrefixRulePrompt({
    cmd,
    reason: decision.reason,
    match: decision.prefixRuleMatch,
    ctx,
    interactionBridge,
  });
  if (prompted.blocked) {
    return {
      blocked: prompted.blocked,
      usedOnceToken: false,
      confirmedInteractive: false,
      reusedPreservedCommitAuth: false,
      isGitCommit: false,
    };
  }
  const isGitCommit = Boolean(decision.gitCommitMatched) || (Boolean(cmd) && detectGitWriteSubcommand(cmd).isGitCommit);
  return {
    usedOnceToken: Boolean(decision.gitWriteMatched && state.gitWriteAuthorizedOnce),
    confirmedInteractive: false,
    reusedPreservedCommitAuth: false,
    isGitCommit,
  };
}

async function confirmChainedPrefixPrompt(args: {
  readonly cmd: string;
  readonly prefixRules: readonly CommandPrefixRule[] | undefined;
  readonly auth: GitAuthResolution;
  readonly ctx: ExtensionContext;
  readonly interactionBridge?: TeaInteractionBridge;
}): Promise<GitAuthResolution> {
  const { cmd, prefixRules, auth, ctx, interactionBridge } = args;
  if (!cmd || !prefixRules?.length) return auth;
  const hit = evaluateCommandPrefixRules(cmd, prefixRules, "prompt");
  if (!hit) return auth;
  const prompted = await resolvePrefixRulePrompt({
    cmd,
    reason: hit.reason,
    match: {
      ...(hit.rule.id ? { ruleId: hit.rule.id } : {}),
      matchedPrefix: hit.matchedPrefix,
      ...(hit.rule.justification ? { justification: hit.rule.justification } : {}),
    },
    ctx,
    interactionBridge,
  });
  return prompted.blocked ? { ...auth, blocked: prompted.blocked, usedOnceToken: false } : auth;
}

/**
 * Resolves interactive authorization across `guard-git-write-auth` and `guard-prefix-rule-prompt`
 * without letting either approval bypass the other on chained shell commands.
 */
export async function resolveToolCallAuthAndPrefixPrompt(args: {
  readonly event: { toolName: string; input?: unknown };
  readonly decision: GuardrailDecision;
  readonly prefixRules: readonly CommandPrefixRule[] | undefined;
  readonly state: GuardSlashStateLike;
  readonly ctx: ExtensionContext;
  readonly interactionBridge?: TeaInteractionBridge;
}): Promise<GitAuthResolution> {
  const { event, decision, prefixRules, state, ctx, interactionBridge } = args;
  const input = (event.input ?? {}) as Record<string, unknown>;
  const cmd = typeof input.command === "string" ? input.command : "";

  if (decision.action === "block" && decision.ruleId === "guard-mcp-readonly-prompt" && decision.mcpReadonlyPrompt) {
    const prompted = await resolveMcpReadonlyPrompt({
      toolName: event.toolName,
      input,
      reason: decision.reason,
      meta: decision.mcpReadonlyPrompt,
      ctx,
      interactionBridge,
    });
    return {
      ...(prompted.blocked ? { blocked: prompted.blocked } : {}),
      usedOnceToken: false,
      confirmedInteractive: prompted.approved,
      reusedPreservedCommitAuth: false,
      isGitCommit: false,
    };
  }

  if (decision.action === "block" && decision.ruleId === "guard-prefix-rule-prompt") {
    return resolveDirectPrefixPromptDecision({ cmd, decision, state, ctx, interactionBridge });
  }

  const auth = await resolveGitAuthorizationAndCommit({ event, decision, state, ctx, interactionBridge });
  if (auth.blocked) return auth;

  if (decision.action === "block" && decision.ruleId === "guard-git-write-auth") {
    return confirmChainedPrefixPrompt({ cmd, prefixRules, auth, ctx, interactionBridge });
  }
  return auth;
}
