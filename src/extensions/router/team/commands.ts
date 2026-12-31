import { basename } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  type SubagentEffort,
  type TeamRoleKey,
  VALID_SUBAGENT_EFFORTS,
} from "../../../core/config-schema.js";
import { clearEffectiveConfigCache, resolveEffectiveConfigCached } from "../../../core/config/config-cache.js";
import { resolveLocalConfigPath, resolveSharedConfigPath, resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import {
  parseTeaRouteIdFromRef,
  resolveActiveTeamProfile,
} from "../../../core/config/routing/team-config.js";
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
import { syncDefaultTeamLeaderSettings } from "./profile-actions.js";
import {
  TEAM_COMMAND_USAGE,
  formatTeamListText,
  handleTeamCreateSubcommand,
  handleTeamDefaultSubcommand,
  handleTeamDeleteSubcommand,
  handleTeamResetSubcommand,
  handleTeamUseSubcommand,
} from "./profile-commands.js";
import { resolveSessionTeam } from "./session-state.js";

const VALID_EFFORT_SET = new Set<string>(VALID_SUBAGENT_EFFORTS);

const TEAM_SUBCOMMANDS = [
  { value: "use ", label: "use <team>", description: "Switch this session to a pre-configured team" },
  { value: "list", label: "list", description: "List all configured team profiles" },
  { value: "status", label: "status", description: "Show effective model assignment for active team" },
  { value: "default ", label: "default <team|clear>", description: "Set or clear global default team for new sessions" },
  { value: "create ", label: "create <id>", description: "Create a new named team profile" },
  { value: "delete ", label: "delete <id>", description: "Delete a named team profile" },
  { value: "reset", label: "reset", description: "Reset this session back to the global default team" },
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
  teamIds: string[];
  refreshTeamIds?: () => void;
}

export function getTeamArgumentCompletions(prefix: string, teamIds: readonly string[] = []) {
  const trimmed = prefix.trimStart();
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("set ") || lower.startsWith("clear ")) {
    const rest = trimmed.slice(trimmed.indexOf(" ") + 1);
    if (rest.includes(" ")) return null;
    const needle = rest.trim().toLowerCase();
    const matched = TEAM_ROLE_COMPLETIONS.filter((r) => r.value.trim().startsWith(needle));
    return matched.length > 0 ? matched.map((r) => ({ ...r })) : null;
  }
  if (
    lower.startsWith("use ") ||
    lower.startsWith("switch ") ||
    lower.startsWith("default ") ||
    lower.startsWith("delete ")
  ) {
    const rest = trimmed.slice(trimmed.indexOf(" ") + 1);
    if (rest.includes(" ")) return null;
    const needle = rest.trim().toLowerCase();
    const extra = lower.startsWith("default ") ? ["clear"] : [];
    const candidates = [...teamIds, ...extra];
    const matched = candidates
      .filter((id) => id.toLowerCase().startsWith(needle))
      .map((id) => ({
        value: id,
        label: id,
        description: id === "clear" ? "Clear global default team" : "Configured team profile",
      }));
    return matched.length > 0 ? matched : null;
  }
  if (trimmed.includes(" ")) return null;
  const matched = TEAM_SUBCOMMANDS.filter((c) => c.value.trim().startsWith(lower));
  return matched.length > 0 ? matched.map((c) => ({ ...c })) : null;
}

function parseTeamRoleFlags(tokens: readonly string[]):
  | { readonly ok: true; readonly saveTarget: TeamConfigTarget; readonly teamFlag?: string; readonly positional: string[] }
  | { readonly ok: false; readonly error: string } {
  let saveTarget: TeamConfigTarget = "local";
  let teamFlag: string | undefined;
  const positional: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token === "--save" || token === "--save=shared" || token === "--save=global") { saveTarget = "shared"; continue; }
    if (token === "--save=local" || token === "--save-local") { saveTarget = "local"; continue; }
    if (token === "--team") {
      const next = tokens[i + 1];
      if (!next) return { ok: false, error: `--team requires a team ID. ${TEAM_COMMAND_USAGE}` };
      teamFlag = next.trim();
      i += 1;
      continue;
    }
    if (token.startsWith("--team=")) {
      const value = token.slice("--team=".length).trim();
      if (!value) return { ok: false, error: `--team requires a non-empty team ID. ${TEAM_COMMAND_USAGE}` };
      teamFlag = value;
      continue;
    }
    if (token.startsWith("--")) {
      return { ok: false, error: `Unknown flag "${sanitizeTerminalInlineText(token)}". ${TEAM_COMMAND_USAGE}` };
    }
    positional.push(token);
  }
  return { ok: true, saveTarget, ...(teamFlag ? { teamFlag } : {}), positional };
}

export function formatTeamStatusText(ctx: ExtensionContext, env: NodeJS.ProcessEnv): string {
  const snap = buildTeamPanelSnapshot({ ctx, env, saveTarget: "local" });
  const header = `[Team Models: ${sanitizeTerminalInlineText(snap.activeTeamKey)} (${snap.activeTeamScope}) | default: ${sanitizeTerminalInlineText(snap.defaultTeamKey)}]`;
  const lines = [
    header,
    ...snap.rows.map((r) => {
      const model = r.modelRef ? sanitizeTerminalInlineText(r.modelRef) : "(unset)";
      const eff = r.effort && !r.isRoute ? ` · ${r.effort}` : "";
      const tag = r.statusTag ? ` ${r.statusTag}` : "";
      const err = r.healthError ? ` [ERROR: ${sanitizeTerminalInlineText(r.healthError)}]` : "";
      return `- ${r.label.padEnd(16)} ${model}${eff} (${r.sourceLabel})${tag}${err}`;
    }),
    `- /plan handoff    ${snap.planHandoff}`,
    `- Smart routes     ${snap.routes.length > 0 ? snap.routes.map((r) => `tea/${r.route.id}`).join(", ") : "(none)"}`,
    ...(snap.profiles.length > 1
      ? [`- Teams (${snap.profiles.length})        ${snap.profiles.map((p) => `${sanitizeTerminalInlineText(p.key)}${p.isActive ? "*" : ""}`).join(", ")}`]
      : []),
  ];
  return lines.join("\n");
}

async function applyLeaderRuntimeSync(args: {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  env: NodeJS.ProcessEnv;
  canonicalRef: string;
  effort?: SubagentEffort;
  syncGlobalSettings: boolean;
  switchActiveSession: boolean;
}): Promise<string | undefined> {
  const { pi, ctx, env, canonicalRef, effort, syncGlobalSettings, switchActiveSession } = args;
  const teaHome = resolveTeaHome(env);
  const slashIdx = canonicalRef.indexOf("/");
  if (slashIdx <= 0 || slashIdx >= canonicalRef.length - 1) return undefined;
  const provider = canonicalRef.slice(0, slashIdx);
  const id = canonicalRef.slice(slashIdx + 1);
  const isRoute = Boolean(parseTeaRouteIdFromRef(canonicalRef));
  const warning = syncGlobalSettings
    ? await syncDefaultTeamLeaderSettings(teaHome, { model: canonicalRef, ...(effort ? { effort } : {}) })
    : undefined;
  if (!switchActiveSession) return warning;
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
  return warning;
}

function parseTeamSetArgs(tokens: readonly string[]):
  | {
      readonly ok: true;
      readonly role: TeamRoleKey;
      readonly modelRaw: string;
      readonly effort?: SubagentEffort;
      readonly saveTarget: TeamConfigTarget;
      readonly teamFlag?: string;
    }
  | { readonly ok: false; readonly error: string } {
  const parsed = parseTeamRoleFlags(tokens);
  if (!parsed.ok) return parsed;
  const [roleRaw, modelRaw, effortRaw, ...extra] = parsed.positional;
  if (!roleRaw || !modelRaw || extra.length > 0) return { ok: false, error: TEAM_COMMAND_USAGE };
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
  return {
    ok: true,
    role,
    modelRaw,
    ...(effort ? { effort: effort as SubagentEffort } : {}),
    saveTarget: parsed.saveTarget,
    ...(parsed.teamFlag ? { teamFlag: parsed.teamFlag } : {}),
  };
}

function resolveTargetTeamForEdit(
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  teamFlag: string | undefined,
):
  | { readonly ok: true; readonly profileId?: string; readonly label: string; readonly isActive: boolean; readonly isDefault: boolean }
  | { readonly ok: false; readonly error: string } {
  const teaHome = resolveTeaHome(env);
  const { effective } = resolveEffectiveConfigCached(teaHome, ctx.cwd || process.cwd(), env);
  const active = resolveSessionTeam(ctx, effective.team, env);
  if (!teamFlag) {
    return {
      ok: true,
      ...(active.profileId ? { profileId: active.profileId } : {}),
      label: active.profileId ? `team.profiles.${active.profileId}` : "team",
      isActive: true,
      isDefault: active.isDefault,
    };
  }
  const target = resolveActiveTeamProfile(effective.team, { teamId: teamFlag });
  if (target.missingRequestedId) {
    return { ok: false, error: `Unknown team "${teamFlag}". Create it first via /team create ${teamFlag}.` };
  }
  return {
    ok: true,
    ...(target.profileId ? { profileId: target.profileId } : {}),
    label: target.profileId ? `team.profiles.${target.profileId}` : "team",
    isActive: target.key === active.key && target.isBase === active.isBase,
    isDefault: target.isDefault,
  };
}

function notifySetRoleResult(args: {
  ctx: ExtensionContext;
  teamLabel: string;
  role: TeamRoleKey;
  canonicalRef: string;
  effort?: SubagentEffort;
  configPath: string;
  syncWarning?: string;
}): void {
  const safeRef = sanitizeTerminalInlineText(args.canonicalRef);
  const safeFile = sanitizeTerminalInlineText(basename(args.configPath));
  const effSuffix = args.effort ? ` · ${args.effort}` : "";
  const baseMsg = `Set ${args.teamLabel}.${args.role} → ${safeRef}${effSuffix} (saved to ${safeFile})`;
  if (args.syncWarning) {
    args.ctx.ui?.notify?.(`${baseMsg}, but ${sanitizeTerminalInlineText(args.syncWarning)}.`, "warning");
    return;
  }
  args.ctx.ui?.notify?.(`${baseMsg}.`, "info");
}

async function handleTeamSetSubcommand(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  tokens: readonly string[],
): Promise<void> {
  const input = parseTeamSetArgs(tokens);
  if (!input.ok) { ctx.ui?.notify?.(sanitizeTerminalInlineText(input.error), "warning"); return; }

  const targetTeam = resolveTargetTeamForEdit(ctx, env, input.teamFlag);
  if (!targetTeam.ok) { ctx.ui?.notify?.(sanitizeTerminalInlineText(targetTeam.error), "error"); return; }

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
  const saved = await persistTeamRoleUpdate(
    targetPath, input.saveTarget, input.role,
    { model: canonicalRef, ...(effectiveEffort ? { effort: effectiveEffort } : {}) },
    targetTeam.profileId,
  );
  if (!saved.ok) { ctx.ui?.notify?.(sanitizeTerminalInlineText(saved.error), "error"); return; }

  let syncWarning: string | undefined;
  if (input.role === "leader") {
    syncWarning = await applyLeaderRuntimeSync({
      pi, ctx, env, canonicalRef, effort: effectiveEffort,
      syncGlobalSettings: targetTeam.isDefault, switchActiveSession: targetTeam.isActive,
    });
  } else if (input.role === "advisor" && targetTeam.isActive && readSessionAdvisorOverride(ctx)) {
    updateSessionAdvisorOverride(pi, ctx, { reset: true });
  }
  clearEffectiveConfigCache();
  syncAdvisorUiStatus(ctx, resolveEffectiveAdvisorState(ctx, env));
  notifySetRoleResult({
    ctx, teamLabel: targetTeam.label, role: input.role, canonicalRef,
    effort: effectiveEffort, configPath: saved.configPath, syncWarning,
  });
}

async function handleTeamClearSubcommand(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  tokens: readonly string[],
): Promise<void> {
  const parsed = parseTeamRoleFlags(tokens);
  if (!parsed.ok) { ctx.ui?.notify?.(sanitizeTerminalInlineText(parsed.error), "warning"); return; }
  const [roleRaw, ...extra] = parsed.positional;
  if (!roleRaw || extra.length > 0) { ctx.ui?.notify?.(TEAM_COMMAND_USAGE, "warning"); return; }
  const role = normalizeTeamRoleKey(roleRaw);
  if (!role) {
    ctx.ui?.notify?.(
      `Unknown team role "${sanitizeTerminalInlineText(roleRaw)}". Valid roles: leader, worker, advisor, reviewer, plan-reviewer, security-reviewer, fast.`,
      "warning",
    );
    return;
  }
  const targetTeam = resolveTargetTeamForEdit(ctx, env, parsed.teamFlag);
  if (!targetTeam.ok) { ctx.ui?.notify?.(sanitizeTerminalInlineText(targetTeam.error), "error"); return; }

  const teaHome = resolveTeaHome(env);
  const targetPath = parsed.saveTarget === "local" ? resolveLocalConfigPath(teaHome) : resolveSharedConfigPath(teaHome, env);
  const saved = await persistTeamRoleUpdate(targetPath, parsed.saveTarget, role, null, targetTeam.profileId);
  if (!saved.ok) { ctx.ui?.notify?.(sanitizeTerminalInlineText(saved.error), "error"); return; }
  if (role === "advisor" && targetTeam.isActive && readSessionAdvisorOverride(ctx)) {
    updateSessionAdvisorOverride(pi, ctx, { reset: true });
  }
  clearEffectiveConfigCache();
  syncAdvisorUiStatus(ctx, resolveEffectiveAdvisorState(ctx, env));
  ctx.ui?.notify?.(`Cleared ${targetTeam.label}.${role} in ${sanitizeTerminalInlineText(basename(saved.configPath))}.`, "info");
}

const HELP_HEADS = new Set(["help", "-h", "--help"]);

type TeamSubcommandAction = (args: {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  env: NodeJS.ProcessEnv;
  runtime: TeamCommandRuntime;
  rest: readonly string[];
}) => Promise<void>;

const TEAM_SUBCOMMAND_DISPATCH: Readonly<Record<string, TeamSubcommandAction>> = {
  status: async ({ ctx, env, rest }) => {
    ctx.ui?.notify?.(rest.length > 0 ? TEAM_COMMAND_USAGE : formatTeamStatusText(ctx, env), rest.length > 0 ? "warning" : "info");
  },
  list: async ({ ctx, env, rest }) => {
    ctx.ui?.notify?.(rest.length > 0 ? TEAM_COMMAND_USAGE : formatTeamListText(ctx, env), rest.length > 0 ? "warning" : "info");
  },
  ls: async ({ ctx, env, rest }) => {
    ctx.ui?.notify?.(rest.length > 0 ? TEAM_COMMAND_USAGE : formatTeamListText(ctx, env), rest.length > 0 ? "warning" : "info");
  },
  use: ({ pi, ctx, env, rest }) => handleTeamUseSubcommand(pi, ctx, env, rest),
  switch: ({ pi, ctx, env, rest }) => handleTeamUseSubcommand(pi, ctx, env, rest),
  reset: ({ pi, ctx, env, rest }) =>
    rest.length === 0 ? handleTeamResetSubcommand(pi, ctx, env, rest) : handleTeamClearSubcommand(pi, ctx, env, rest),
  default: ({ ctx, env, runtime, rest }) => handleTeamDefaultSubcommand(ctx, env, rest, runtime.refreshTeamIds),
  create: ({ ctx, env, runtime, rest }) => handleTeamCreateSubcommand(ctx, env, rest, runtime.refreshTeamIds),
  new: ({ ctx, env, runtime, rest }) => handleTeamCreateSubcommand(ctx, env, rest, runtime.refreshTeamIds),
  delete: ({ pi, ctx, env, runtime, rest }) => handleTeamDeleteSubcommand(pi, ctx, env, rest, runtime.refreshTeamIds),
  rm: ({ pi, ctx, env, runtime, rest }) => handleTeamDeleteSubcommand(pi, ctx, env, rest, runtime.refreshTeamIds),
  set: ({ pi, ctx, env, rest }) => handleTeamSetSubcommand(pi, ctx, env, rest),
  clear: ({ pi, ctx, env, rest }) => handleTeamClearSubcommand(pi, ctx, env, rest),
};

async function dispatchTeamSubcommand(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  runtime: TeamCommandRuntime,
  head: string,
  rest: readonly string[],
): Promise<void> {
  if (HELP_HEADS.has(head)) { ctx.ui?.notify?.(TEAM_COMMAND_USAGE, rest.length > 0 ? "warning" : "info"); return; }
  const action = Object.hasOwn(TEAM_SUBCOMMAND_DISPATCH, head) ? TEAM_SUBCOMMAND_DISPATCH[head] : undefined;
  if (!action) { ctx.ui?.notify?.(TEAM_COMMAND_USAGE, "warning"); return; }
  await action({ pi, ctx, env, runtime, rest });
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
        onProfilesChanged: runtime.refreshTeamIds,
        signal: ctx.signal,
      });
      return;
    }
    ctx.ui?.notify?.(formatTeamStatusText(ctx, env), "info");
    return;
  }
  const [headRaw = "", ...rest] = trimmed.split(/\s+/);
  await dispatchTeamSubcommand(pi, ctx, env, runtime, headRaw.toLowerCase(), rest);
}
