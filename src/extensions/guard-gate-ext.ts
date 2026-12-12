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

const PLAN_MODE_ENTRY_TYPE = "tea-plan-mode";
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

function restorePlanMode(ctx: ExtensionContext): boolean {
  let enabled = false;
  try {
    const entries = ctx.sessionManager.getEntries();
    for (const entry of entries) {
      if (entry.type === "custom" && entry.customType === PLAN_MODE_ENTRY_TYPE) {
        const data = entry.data as { enabled?: unknown } | undefined;
        if (typeof data?.enabled === "boolean") enabled = data.enabled;
      }
    }
  } catch {
    return enabled;
  }
  return enabled;
}

export function registerGuardGateExtension(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  let planModeEnabled = false;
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
    planModeEnabled = restorePlanMode(ctx);
    resetRunTracking();
  });

  pi.on("before_agent_start", () => {
    resetRunTracking();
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
      { planModeEnabled, gitWriteAuthorizedOnce },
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

  pi.on("tool_result", (event) => {
    if (SUBAGENT_MUTATION_TOOLS.has(event.toolName)) {
      const details = event.details as { mutated?: unknown } | undefined;
      if (details?.mutated === true) {
        hasMutationThisRun = true;
      }
      return undefined;
    }
    if (event.isError) return undefined;
    if (event.toolName === "write" || event.toolName === "edit") {
      hasMutationThisRun = true;
      return undefined;
    }
    if (event.toolName === "bash" || event.toolName === "powershell") {
      const cmd = typeof event.input?.command === "string" ? event.input.command : "";
      if (cmd && isShellMutatingCommand(cmd)) {
        hasMutationThisRun = true;
      }
      return undefined;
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

  pi.registerCommand("plan", {
    description: "Toggle Plan read-only guardrail mode: /plan [on|off|status]",
    async handler(args, ctx) {
      const sub = args.trim().toLowerCase();
      if (sub === "on") {
        planModeEnabled = true;
        pi.appendEntry(PLAN_MODE_ENTRY_TYPE, { enabled: true });
        ctx.ui.notify("Plan read-only mode enabled.", "info");
      } else if (sub === "off") {
        planModeEnabled = false;
        pi.appendEntry(PLAN_MODE_ENTRY_TYPE, { enabled: false });
        ctx.ui.notify("Plan read-only mode disabled.", "info");
      } else {
        ctx.ui.notify(`Plan read-only mode is currently ${planModeEnabled ? "ON" : "OFF"}.`, "info");
      }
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
