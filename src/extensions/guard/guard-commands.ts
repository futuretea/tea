import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveEffectiveConfig, resolveTeaHome } from "../../core/config-layers.js";
import { type BypassTriggerScope, type GateBypassManager, runGatesForTrigger } from "../../core/gate-engine.js";

export const GATE_USAGE =
  'Usage: /gate [run|status|bypass --once "<reason>" [--trigger pre_commit|before_settle]|bypass clear]';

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

export interface GuardSlashStateLike {
  gitWriteAuthorizedOnce: boolean;
  readonly bypassManager: GateBypassManager;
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
    syncTokens(ctx);
    ctx.ui.notify("Cleared pending single-use Git write authorization.", "info");
    return;
  }
  if (sub === "status") {
    ctx.ui.notify(`Git write one-time auth: ${state.gitWriteAuthorizedOnce ? "READY" : "NONE"}.`, "info");
    return;
  }
  ctx.ui.notify("Usage: /git-allow [--once|status|clear]", "warning");
}

export async function handleGateSlashCommand(
  args: string,
  ctx: ExtensionContext,
  state: GuardSlashStateLike,
  env: NodeJS.ProcessEnv,
  syncTokens: (ctx: ExtensionContext) => void,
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
      syncTokens(ctx);
      ctx.ui.notify("Cleared pending single-use gate bypass.", "info");
      return;
    }
    const token = state.bypassManager.issueOnce(parsed.reason, parsed.triggerScope);
    syncTokens(ctx);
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
    const suite = await runGatesForTrigger(effective.gates, {
      teaHome,
      cwd: ctx.cwd,
      trigger: "manual",
      env,
      bundledExtensions: effective.bundledExtensions,
      signal: ctx.signal,
    });
    ctx.ui.notify(suite.summary, suite.blocked ? "error" : "info");
    return;
  }

  ctx.ui.notify(GATE_USAGE, "warning");
}
