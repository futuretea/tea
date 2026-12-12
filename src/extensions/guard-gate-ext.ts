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
const READONLY_PROMPT_NOTICE =
  "[tea-readonly] Session read-only guardrail mode is ON. Do not attempt file edits, writes, or mutating shell commands; the user can run /readonly off when ready to edit.";
const SUBAGENT_MUTATION_TOOLS = new Set(["subagent", "parallel_readonly_subagents"]);
const GATE_AUDIT_ENTRY_TYPE = "tea-gate-audit";
const MAX_CONSECUTIVE_SAME_SUMMARY = 2;
const MAX_TOTAL_AUTO_CONTINUE = 3;

function parseBypassCommandArgs(raw: string): { reason?: string; triggerScope: BypassTriggerScope; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("bypass")) return { triggerScope: "any", error: "Not a bypass subcommand" };
  let rest = trimmed.slice("bypass".length).trim();
  if (!rest.startsWith("--once")) {
    return { triggerScope: "any", error: "Usage: /gate bypass --once <reason> [--trigger pre_commit|before_settle]" };
  }
  rest = rest.slice("--once".length).trim();

  let triggerScope: BypassTriggerScope = "any";
  const triggerMatch = /--trigger(?:=|\s+)(pre_commit|before_settle)\b/.exec(rest);
  if (triggerMatch) {
    triggerScope = triggerMatch[1] as BypassTriggerScope;
    rest = `${rest.slice(0, triggerMatch.index)} ${rest.slice(triggerMatch.index + triggerMatch[0].length)}`.trim();
  }

  const unquoted = rest.replace(/^["']|["']$/g, "").trim();
  if (!unquoted) {
    return { triggerScope, error: "Bypass requires a non-empty reason: /gate bypass --once \"<reason>\"" };
  }
  return { reason: unquoted, triggerScope };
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
  if (event.isError) return false;
  if (event.toolName === "write" || event.toolName === "edit") {
    return !isBundledPlanDraftPath(event.input as Record<string, unknown> | undefined, cwd, env);
  }
  if (event.toolName === "bash" || event.toolName === "powershell") {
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

export function registerGuardGateExtension(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  let readonlyModeEnabled = false;
  let gitWriteAuthorizedOnce = false;
  let hasMutationThisRun = false;
  let totalAutoContinue = 0;
  let consecutiveSameSummary = 0;
  let lastBlockedSummary = "";
  const bypassManager = new GateBypassManager();

  const resetRunTracking = () => {
    hasMutationThisRun = false;
    totalAutoContinue = 0;
    consecutiveSameSummary = 0;
    lastBlockedSummary = "";
  };

  pi.on("session_start", (_event, ctx) => {
    readonlyModeEnabled = restoreReadonlyMode(ctx);
    resetRunTracking();
    syncReadonlyUiAndPrompt(ctx, isEffectiveReadonlyActive(readonlyModeEnabled, ctx.cwd, env));
  });

  pi.on("before_agent_start", (event, ctx) => {
    resetRunTracking();
    syncReadonlyUiAndPrompt(
      ctx,
      isEffectiveReadonlyActive(readonlyModeEnabled, ctx.cwd, env),
      event.systemPromptOptions,
    );
    return undefined;
  });

  pi.on("agent_settled", () => {
    resetRunTracking();
  });

  pi.on("tool_call", async (event, ctx) => {
    const teaHome = resolveTeaHome(env);
    const { effective } = resolveEffectiveConfig(teaHome, ctx.cwd, env);
    const input = (event.input ?? {}) as Record<string, unknown>;

    const decision = evaluateToolCallGuardrail(
      { toolName: event.toolName, input, cwd: ctx.cwd },
      effective.guardrails,
      { readonlyModeEnabled, gitWriteAuthorizedOnce },
    );

    let usedOnceToken = false;
    let isGitCommit = false;

    if (decision.action === "block") {
      if (decision.ruleId === "guard-git-write-auth" && ctx.hasUI) {
        const cmd = typeof input.command === "string" ? input.command : "";
        const confirmed = await ctx.ui.confirm(
          "Authorize Git write operation?",
          `Command: ${cmd}\n\nAllow this single Git write command?`,
        );
        if (!confirmed) {
          return { block: true, reason: decision.reason };
        }
        isGitCommit = detectGitWriteSubcommand(cmd).isGitCommit;
      } else {
        return { block: true, reason: decision.reason };
      }
    } else {
      usedOnceToken = Boolean(decision.gitWriteMatched && gitWriteAuthorizedOnce);
      isGitCommit = Boolean(decision.gitCommitMatched);
      if (!isGitCommit && (event.toolName === "bash" || event.toolName === "powershell")) {
        const cmd = typeof input.command === "string" ? input.command : "";
        isGitCommit = detectGitWriteSubcommand(cmd).isGitCommit;
      }
    }

    // Seam #3: git commit order MUST be: auth verified -> pre_commit gate -> consume once-token.
    if (isGitCommit) {
      const suite = await runGatesForTrigger(
        effective.gates,
        { teaHome, cwd: ctx.cwd, trigger: "pre_commit", env },
        {
          manager: bypassManager,
          writeAudit: (record) => pi.appendEntry(GATE_AUDIT_ENTRY_TYPE, record),
        },
      );
      for (const r of suite.results) {
        if (r.status === "missing_warn") ctx.ui.notify(r.summary, "warning");
      }
      if (suite.blocked) {
        return {
          block: true,
          reason: `[pre_commit gate blocked]\n${suite.summary}\nUse /gate bypass --once "<reason>" --trigger pre_commit only when justified.`,
        };
      }
    }

    if (usedOnceToken) {
      gitWriteAuthorizedOnce = false;
    }
    return undefined;
  });

  pi.on("tool_result", (event, ctx) => {
    if (didToolResultMutateWorkspace(event, ctx.cwd, env)) {
      hasMutationThisRun = true;
    }
    return undefined;
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    // Seam #4: skip when outcome !== "completed" or no mutation happened in this run.
    if (event.outcome !== "completed" || !hasMutationThisRun) {
      return undefined;
    }

    const teaHome = resolveTeaHome(env);
    const { effective } = resolveEffectiveConfig(teaHome, ctx.cwd, env);
    const suite = await runGatesForTrigger(
      effective.gates,
      { teaHome, cwd: ctx.cwd, trigger: "before_settle", env },
      {
        manager: bypassManager,
        writeAudit: (record) => pi.appendEntry(GATE_AUDIT_ENTRY_TYPE, record),
      },
    );

    for (const r of suite.results) {
      if (r.status === "missing_warn") ctx.ui.notify(r.summary, "warning");
    }

    if (!suite.blocked) {
      consecutiveSameSummary = 0;
      lastBlockedSummary = "";
      return undefined;
    }

    consecutiveSameSummary = suite.summary === lastBlockedSummary ? consecutiveSameSummary + 1 : 1;
    lastBlockedSummary = suite.summary;

    const canAutoContinue =
      consecutiveSameSummary <= MAX_CONSECUTIVE_SAME_SUMMARY &&
      totalAutoContinue < MAX_TOTAL_AUTO_CONTINUE;

    if (canAutoContinue) {
      totalAutoContinue += 1;
      return {
        entries: [
          ...event.entries,
          {
            type: "custom_message",
            customType: "tea-gate-remediation",
            content: `External gate failed before settle (attempt ${totalAutoContinue}/${MAX_TOTAL_AUTO_CONTINUE}). Fix the issue and retry:\n${suite.summary}`,
            display: true,
          },
        ],
        continue: true,
      };
    }

    const blockedMsg =
      `External gate blocked settlement after loop-breaker limit (${totalAutoContinue} auto-continues).\n` +
      `${suite.summary}\n` +
      `To override once with audit: /gate bypass --once "<reason>"`;
    ctx.ui.notify(blockedMsg, "error");
    return {
      entries: [
        ...event.entries,
        {
          type: "custom_message",
          customType: "tea-gate-blocked",
          content: blockedMsg,
          display: true,
        },
      ],
      continue: false,
    };
  });

  pi.registerCommand("readonly", {
    description: "Toggle session read-only guardrail mode: /readonly [on|off|status]",
    async handler(args, ctx) {
      readonlyModeEnabled = applyReadonlyCommand(pi, args, readonlyModeEnabled, ctx, env);
    },
  });

  pi.registerCommand("git-allow", {
    description: "Authorize one Git write command in this session: /git-allow [--once|status|clear]",
    async handler(args, ctx) {
      const sub = args.trim().toLowerCase();
      if (sub === "--once" || sub === "once" || sub === "") {
        gitWriteAuthorizedOnce = true;
        ctx.ui.notify("Authorized next single Git write command in this session.", "info");
      } else if (sub === "clear") {
        gitWriteAuthorizedOnce = false;
        ctx.ui.notify("Cleared pending single-use Git write authorization.", "info");
      } else {
        ctx.ui.notify(`Git write one-time auth: ${gitWriteAuthorizedOnce ? "READY" : "NONE"}.`, "info");
      }
    },
  });

  pi.registerCommand("gate", {
    description: "Run external gates or issue audited single-use bypass: /gate [run|status|bypass --once <reason>]",
    async handler(args, ctx) {
      const trimmed = args.trim();
      const teaHome = resolveTeaHome(env);
      const { effective } = resolveEffectiveConfig(teaHome, ctx.cwd, env);

      if (trimmed.startsWith("bypass")) {
        const parsed = parseBypassCommandArgs(trimmed);
        if (parsed.error || !parsed.reason) {
          ctx.ui.notify(parsed.error ?? "Invalid bypass command", "warning");
          return;
        }
        const token = bypassManager.issueOnce(parsed.reason, parsed.triggerScope);
        ctx.ui.notify(
          `Issued single-use gate bypass (scope=${token.triggerScope}, reason="${token.reason}"). Audit will be logged on consumption.`,
          "warning",
        );
        return;
      }

      if (trimmed === "status") {
        const active = bypassManager.getActive();
        const gateNames = effective.gates.map((g) => `${g.id}(${g.enabled ? "on" : "off"},${g.onMissing})`).join(", ");
        ctx.ui.notify(
          `Gates: ${gateNames || "none"} | Pending bypass: ${active ? `${active.triggerScope} ("${active.reason}")` : "none"}`,
          "info",
        );
        return;
      }

      const suite = await runGatesForTrigger(effective.gates, { teaHome, cwd: ctx.cwd, trigger: "manual", env });
      ctx.ui.notify(suite.summary, suite.blocked ? "error" : "info");
    },
  });
}
