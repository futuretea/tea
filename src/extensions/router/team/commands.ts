import { basename } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  type SubagentEffort,
  type TeamRoleKey,
  VALID_SUBAGENT_EFFORTS,
} from "../../../core/config-schema.js";
import { clearEffectiveConfigCache, resolveEffectiveConfigCached } from "../../../core/config/config-cache.js";
import { persistDefaultPiModel, persistDefaultPiThinkingLevel } from "../../../core/config/default-model-store.js";
import { resolveLocalConfigPath, resolveSharedConfigPath, resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import { parseTeaRouteIdFromRef } from "../../../core/config/routing/team-config.js";
import { resolveTeamTargetModel } from "../../../core/config/routing/team-resolver.js";
import { normalizeTeamRoleKey } from "../../../core/config/routing/team-roles.js";
import { type TeamConfigTarget, persistTeamRoleUpdate } from "../../../core/config/routing/team-store.js";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import { switchMainSessionModelProgrammatically } from "../../plan/plan-handoff.js";
import { isPlanExtensionEnabled, readSessionPlanState } from "../../plan/plan-state.js";
import { isInteractiveTuiMode } from "../../session/branch-state.js";
import {
  readSessionAdvisorOverride,
  resolveEffectiveAdvisorState,
  syncAdvisorUiStatus,
  updateSessionAdvisorOverride,
} from "../advisor/state.js";
import { buildTeamPanelSnapshot, openTeamPanel } from "./panel-host.js";

const TEAM_USAGE =
  "Usage: /team [status | set <role> <provider/model|tea/route> [effort] [--save=shared|local] | clear <role> [--save=shared|local] | help]";

const VALID_EFFORT_SET = new Set<string>(VALID_SUBAGENT_EFFORTS);

const TEAM_SUBCOMMANDS = [
  { value: "status", label: "status", description: "Show effective model assignment for all team roles" },
  { value: "set ", label: "set <role> <model>", description: "Assign a physical model or tea/<route> to a team role" },
  { value: "clear ", label: "clear <role>", description: "Clear a role override so it inherits its parent role" },
  { value: "help", label: "help", description: "Show /team usage" },
] as const;

const TEAM_ROLE_COMPLETIONS = [
  { value: "leader ", label: "leader", description: "Main session orchestrator / planner" },
  { value: "worker ", label: "worker", description: "Coding & fixes (@worker & /plan approve)" },
  { value: "advisor ", label: "advisor", description: "Tool-free consultant (auto-gated)" },
  { value: "reviewer ", label: "reviewer", description: "Work / code review (@code-reviewer)" },
  { value: "plan-reviewer ", label: "plan-reviewer", description: "Plan / proposal review (@plan-reviewer)" },
  { value: "security-reviewer ", label: "security-reviewer", description: "Security audit (@security-reviewer)" },
  { value: "fast ", label: "fast", description: "Utility model (suggestions, polish, summary)" },
] as const;

export interface TeamCommandRuntime {
  sessionEpoch: number;
  activeCloser: (() => void) | null;
}

export function getTeamArgumentCompletions(prefix: string) {
  const trimmed = prefix.trimStart();
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("set ") || lower.startsWith("clear ")) {
    const rest = trimmed.slice(trimmed.indexOf(" ") + 1);
    if (rest.includes(" ")) return null;
    const needle = rest.trim().toLowerCase();
    const matched = TEAM_ROLE_COMPLETIONS.filter((r) => r.value.trim().startsWith(needle));
    return matched.length > 0 ? matched.map((r) => ({ ...r })) : null;
  }
  if (trimmed.includes(" ")) return null;
  const matched = TEAM_SUBCOMMANDS.filter((c) => c.value.trim().startsWith(lower));
  return matched.length > 0 ? matched.map((c) => ({ ...c })) : null;
}

function parseSaveFlag(tokens: readonly string[]): {
  readonly ok: true;
  readonly saveTarget: TeamConfigTarget;
  readonly positional: string[];
} | { readonly ok: false; readonly error: string } {
  let saveTarget: TeamConfigTarget = "local";
  const positional: string[] = [];
  for (const token of tokens) {
    if (token === "--save" || token === "--save=shared" || token === "--save=global") {
      saveTarget = "shared";
      continue;
    }
    if (token === "--save=local" || token === "--save-local") {
      saveTarget = "local";
      continue;
    }
    if (token.startsWith("--")) {
      return { ok: false, error: `Unknown flag "${sanitizeTerminalInlineText(token)}". ${TEAM_USAGE}` };
    }
    positional.push(token);
  }
  return { ok: true, saveTarget, positional };
}

export function formatTeamStatusText(ctx: ExtensionContext, env: NodeJS.ProcessEnv): string {
  const snap = buildTeamPanelSnapshot({ ctx, env, saveTarget: "local" });
  const lines = [
    "[Team Models]",
    ...snap.rows.map((r) => {
      const model = r.modelRef ? sanitizeTerminalInlineText(r.modelRef) : "(unset)";
      const eff = r.effort && !r.isRoute ? ` · ${r.effort}` : "";
      const tag = r.statusTag ? ` ${r.statusTag}` : "";
      const err = r.healthError ? ` [ERROR: ${sanitizeTerminalInlineText(r.healthError)}]` : "";
      return `- ${r.label.padEnd(16)} ${model}${eff} (${r.sourceLabel})${tag}${err}`;
    }),
    `- /plan handoff    ${snap.planHandoff}`,
    `- Smart routes     ${snap.routes.length > 0 ? snap.routes.map((r) => `tea/${r.route.id}`).join(", ") : "(none)"}`,
  ];
  return lines.join("\n");
}

async function applyLeaderRuntimeSync(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  canonicalRef: string,
  effort?: SubagentEffort,
): Promise<string | undefined> {
  const teaHome = resolveTeaHome(env);
  const slashIdx = canonicalRef.indexOf("/");
  if (slashIdx <= 0 || slashIdx >= canonicalRef.length - 1) return undefined;
  const provider = canonicalRef.slice(0, slashIdx);
  const id = canonicalRef.slice(slashIdx + 1);
  const isRoute = Boolean(parseTeaRouteIdFromRef(canonicalRef));
  const warnings: string[] = [];
  const modelRes = await persistDefaultPiModel(teaHome, provider, id);
  if (!modelRes.ok) warnings.push(`settings.json model sync failed: ${modelRes.error}`);
  if (effort && !isRoute) {
    const effRes = await persistDefaultPiThinkingLevel(teaHome, effort);
    if (!effRes.ok) warnings.push(`settings.json effort sync failed: ${effRes.error}`);
  }
  const inWorker = (() => {
    try {
      return Boolean(ctx.cwd && isPlanExtensionEnabled(ctx.cwd, env) && readSessionPlanState(ctx).switchedToWorker);
    } catch {
      return false;
    }
  })();
  if (!inWorker) {
    const model = ctx.modelRegistry?.find?.(provider, id);
    if (model) await switchMainSessionModelProgrammatically(pi, model, isRoute ? undefined : effort);
  }
  return warnings.length > 0 ? warnings.join("; ") : undefined;
}

function parseTeamSetArgs(tokens: readonly string[]):
  | { readonly ok: true; readonly role: TeamRoleKey; readonly modelRaw: string; readonly effort?: SubagentEffort; readonly saveTarget: TeamConfigTarget }
  | { readonly ok: false; readonly error: string } {
  const parsed = parseSaveFlag(tokens);
  if (!parsed.ok) return parsed;
  const [roleRaw, modelRaw, effortRaw, ...extra] = parsed.positional;
  if (!roleRaw || !modelRaw || extra.length > 0) return { ok: false, error: TEAM_USAGE };
  const role = normalizeTeamRoleKey(roleRaw);
  if (!role) {
    return {
      ok: false,
      error: `Unknown team role "${sanitizeTerminalInlineText(roleRaw)}". Valid roles: leader, worker, advisor, reviewer, plan-reviewer, security-reviewer, fast.`,
    };
  }
  const effort = effortRaw?.toLowerCase();
  if (effort && !VALID_EFFORT_SET.has(effort)) {
    return {
      ok: false,
      error: `Invalid effort "${sanitizeTerminalInlineText(effortRaw ?? "")}". Valid values: ${VALID_SUBAGENT_EFFORTS.join(", ")}.`,
    };
  }
  return { ok: true, role, modelRaw, ...(effort ? { effort: effort as SubagentEffort } : {}), saveTarget: parsed.saveTarget };
}

async function handleTeamSetSubcommand(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  tokens: readonly string[],
): Promise<void> {
  const input = parseTeamSetArgs(tokens);
  if (!input.ok) { ctx.ui?.notify?.(sanitizeTerminalInlineText(input.error), "warning"); return; }

  const teaHome = resolveTeaHome(env);
  const { effective } = resolveEffectiveConfigCached(teaHome, ctx.cwd || process.cwd(), env);
  const resolved = resolveTeamTargetModel({
    modelRef: input.modelRaw, effort: input.effort, role: input.role,
    routes: effective.routing.routes, registry: ctx.modelRegistry, allowVirtualTeaRoute: true, label: `Team "${input.role}"`,
  });
  if (!resolved.ok) { ctx.ui?.notify?.(sanitizeTerminalInlineText(resolved.error), "error"); return; }

  const canonicalRef = resolved.kind === "route" ? resolved.routeRef : resolved.modelRef;
  const effectiveEffort = resolved.kind === "route" ? undefined : input.effort;
  const targetPath = input.saveTarget === "local" ? resolveLocalConfigPath(teaHome) : resolveSharedConfigPath(teaHome, env);
  const saved = await persistTeamRoleUpdate(targetPath, input.saveTarget, input.role, {
    model: canonicalRef, ...(effectiveEffort ? { effort: effectiveEffort } : {}),
  });
  if (!saved.ok) { ctx.ui?.notify?.(sanitizeTerminalInlineText(saved.error), "error"); return; }
  let syncWarning: string | undefined;
  if (input.role === "leader") {
    syncWarning = await applyLeaderRuntimeSync(pi, ctx, env, canonicalRef, effectiveEffort);
  } else if (input.role === "advisor" && readSessionAdvisorOverride(ctx)) {
    updateSessionAdvisorOverride(pi, ctx, { reset: true });
  }
  clearEffectiveConfigCache();
  syncAdvisorUiStatus(ctx, resolveEffectiveAdvisorState(ctx, env));
  const safeRef = sanitizeTerminalInlineText(canonicalRef);
  const safeFile = sanitizeTerminalInlineText(basename(saved.configPath));
  if (syncWarning) {
    ctx.ui?.notify?.(
      `Set team.${input.role} → ${safeRef}${effectiveEffort ? ` · ${effectiveEffort}` : ""} (saved to ${safeFile}), but ${sanitizeTerminalInlineText(syncWarning)}.`,
      "warning",
    );
    return;
  }
  ctx.ui?.notify?.(
    `Set team.${input.role} → ${safeRef}${effectiveEffort ? ` · ${effectiveEffort}` : ""} (saved to ${safeFile}).`,
    "info",
  );
}

async function handleTeamClearSubcommand(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  tokens: readonly string[],
): Promise<void> {
  const parsed = parseSaveFlag(tokens);
  if (!parsed.ok) { ctx.ui?.notify?.(sanitizeTerminalInlineText(parsed.error), "warning"); return; }
  const [roleRaw, ...extra] = parsed.positional;
  if (!roleRaw || extra.length > 0) { ctx.ui?.notify?.(TEAM_USAGE, "warning"); return; }
  const role = normalizeTeamRoleKey(roleRaw);
  if (!role) {
    ctx.ui?.notify?.(
      `Unknown team role "${sanitizeTerminalInlineText(roleRaw)}". Valid roles: leader, worker, advisor, reviewer, plan-reviewer, security-reviewer, fast.`,
      "warning",
    );
    return;
  }
  const teaHome = resolveTeaHome(env);
  const targetPath = parsed.saveTarget === "local" ? resolveLocalConfigPath(teaHome) : resolveSharedConfigPath(teaHome, env);
  const saved = await persistTeamRoleUpdate(targetPath, parsed.saveTarget, role, null);
  if (!saved.ok) { ctx.ui?.notify?.(sanitizeTerminalInlineText(saved.error), "error"); return; }
  if (role === "advisor" && readSessionAdvisorOverride(ctx)) updateSessionAdvisorOverride(pi, ctx, { reset: true });
  clearEffectiveConfigCache();
  syncAdvisorUiStatus(ctx, resolveEffectiveAdvisorState(ctx, env));
  ctx.ui?.notify?.(`Cleared team.${role} in ${sanitizeTerminalInlineText(basename(saved.configPath))}.`, "info");
}

const HELP_HEADS = new Set(["help", "-h", "--help"]);

async function dispatchTeamSubcommand(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  head: string,
  rest: readonly string[],
): Promise<void> {
  if (HELP_HEADS.has(head)) { ctx.ui?.notify?.(TEAM_USAGE, rest.length > 0 ? "warning" : "info"); return; }
  if (head === "status") {
    ctx.ui?.notify?.(rest.length > 0 ? TEAM_USAGE : formatTeamStatusText(ctx, env), rest.length > 0 ? "warning" : "info");
    return;
  }
  if (head === "set") { await handleTeamSetSubcommand(pi, ctx, env, rest); return; }
  if (head === "clear" || head === "reset") { await handleTeamClearSubcommand(pi, ctx, env, rest); return; }
  ctx.ui?.notify?.(TEAM_USAGE, "warning");
}

export async function handleTeamCommand(args: {
  readonly pi: ExtensionAPI;
  readonly ctx: ExtensionContext;
  readonly env: NodeJS.ProcessEnv;
  readonly runtime: TeamCommandRuntime;
  readonly rawArgs: string;
}): Promise<void> {
  const { pi, ctx, env, runtime, rawArgs } = args;
  const trimmed = rawArgs.trim();
  if (!trimmed) {
    if (isInteractiveTuiMode(ctx) && typeof ctx.ui?.custom === "function") {
      await openTeamPanel({
        pi, ctx, env, getEpoch: () => runtime.sessionEpoch,
        setActiveCloser: (closer) => { runtime.activeCloser = closer; },
        clearActiveCloser: (closer) => { if (runtime.activeCloser === closer) runtime.activeCloser = null; },
        signal: ctx.signal,
      });
      return;
    }
    ctx.ui?.notify?.(formatTeamStatusText(ctx, env), "info");
    return;
  }
  const [headRaw = "", ...rest] = trimmed.split(/\s+/);
  await dispatchTeamSubcommand(pi, ctx, env, headRaw.toLowerCase(), rest);
}
