import { basename } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveMountedAgents } from "../../../core/agent-cards.js";
import {
  type SubagentEffort,
  TEAM_ROLE_KEYS,
  type TeamRoleKey,
  type TeamSlotConfig,
} from "../../../core/config-schema.js";
import { resolveEffectiveConfigCached } from "../../../core/config/config-cache.js";
import { readPersistedPiDefaults } from "../../../core/config/default-model-store.js";
import { resolveLocalConfigPath, resolveSharedConfigPath, resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import { VIRTUAL_ROUTE_PROVIDER } from "../../../core/config/routing/config.js";
import {
  inspectTeamRoleLayerSources,
  parseTeaRouteIdFromRef,
} from "../../../core/config/routing/team-config.js";
import {
  resolveInheritedTeamSlot,
  resolveTeamTargetModel,
} from "../../../core/config/routing/team-resolver.js";
import type { TeamConfigTarget } from "../../../core/config/routing/team-store.js";
import type {
  TeamPanelSnapshot,
  TeamRoleDisplayRow,
  TeamRouteDisplayRow,
  TeamRowSection,
} from "../../../core/tui/team/panel-state.js";
import { resolveSubagentModelEfforts } from "../../subagent/subagent-model-cascade.js";
import { resolveEffectiveAdvisorState } from "../advisor/state.js";

export const TEAM_ROLE_SHORT_LABELS: Readonly<Record<TeamRoleKey, string>> = {
  leader: "Leader",
  worker: "Worker",
  advisor: "Advisor",
  reviewer: "Work Review",
  planReviewer: "Plan Review",
  securityReviewer: "Security Review",
  fast: "Fast",
};

const ROLE_META: Readonly<Record<TeamRoleKey, {
  readonly label: string;
  readonly shortLabel: string;
  readonly section: TeamRowSection;
  readonly description: string;
}>> = {
  leader: {
    label: "Leader",
    shortLabel: "Leader",
    section: "execution",
    description: "Main session orchestrator, planning, and complex reasoning (synced with settings.json).",
  },
  worker: {
    label: "Worker",
    shortLabel: "Worker",
    section: "execution",
    description: "Coding & fixes for delegated @worker subagents and /plan approve main-session switch.",
  },
  advisor: {
    label: "Advisor",
    shortLabel: "Advisor",
    section: "execution",
    description: "Tool-free second opinion (auto-activates only when current session model differs from Advisor).",
  },
  reviewer: {
    label: "Work Review",
    shortLabel: "Work Rev",
    section: "review",
    description: "Independent read-only code & test review (@code-reviewer; smart routes stay on primary).",
  },
  planReviewer: {
    label: "Plan Review",
    shortLabel: "Plan Rev",
    section: "review",
    description: "Independent read-only plan & proposal review (@plan-reviewer; inherits Work Review).",
  },
  securityReviewer: {
    label: "Security Review",
    shortLabel: "Sec Rev",
    section: "review",
    description: "Independent security & trust-boundary audit (@security-reviewer; inherits Work Review).",
  },
  fast: {
    label: "Fast Utility",
    shortLabel: "Fast",
    section: "utility",
    description: "Lightweight model for prompt suggestions, voice polish, and advisor context summary.",
  },
};

function resolveLeaderFallbackSlot(teaHome: string, ctx: ExtensionContext): TeamSlotConfig | undefined {
  const persisted = readPersistedPiDefaults(teaHome);
  if (persisted.defaultProvider && persisted.defaultModel) {
    return {
      model: `${persisted.defaultProvider}/${persisted.defaultModel}`,
      ...(persisted.defaultThinkingLevel ? { effort: persisted.defaultThinkingLevel as SubagentEffort } : {}),
    };
  }
  const active = ctx.model as { provider?: unknown; id?: unknown } | undefined;
  if (typeof active?.provider === "string" && typeof active?.id === "string" && active.provider && active.id) {
    const effort = (ctx as { thinkingLevel?: unknown }).thinkingLevel;
    return {
      model: `${active.provider}/${active.id}`,
      ...(typeof effort === "string" ? { effort: effort as SubagentEffort } : {}),
    };
  }
  return undefined;
}

export function formatTeamSaveTargetLabel(teaHome: string, env: NodeJS.ProcessEnv, target: TeamConfigTarget): string {
  return target === "local" ? "tea.local.json" : basename(resolveSharedConfigPath(teaHome, env));
}

export function resolveTeamConfigFilePath(teaHome: string, env: NodeJS.ProcessEnv, target: TeamConfigTarget): string {
  return target === "local" ? resolveLocalConfigPath(teaHome) : resolveSharedConfigPath(teaHome, env);
}

function formatRoleSourceLabel(
  role: TeamRoleKey,
  inherited: ReturnType<typeof resolveInheritedTeamSlot>,
  layerSources: ReturnType<typeof inspectTeamRoleLayerSources>,
): string {
  if (inherited.source === "explicit") return layerSources.local[role] ? "local" : "shared";
  if (inherited.source === "fallback") return "settings.json";
  if (inherited.source === "inherited" && inherited.inheritedFrom) {
    return `← ${TEAM_ROLE_SHORT_LABELS[inherited.inheritedFrom]}`;
  }
  return role === "fast" ? "session" : "unset";
}

function formatAdvisorStatusTag(
  role: TeamRoleKey,
  advisorState: ReturnType<typeof resolveEffectiveAdvisorState>,
): string | undefined {
  if (role !== "advisor") return undefined;
  if (!advisorState.enabled) return "[off]";
  return advisorState.active ? "[active]" : "[standby]";
}

function resolveRoleHealthAndEfforts(
  resolved: ReturnType<typeof resolveTeamTargetModel> | undefined,
  slotEffort: SubagentEffort | undefined,
): {
  readonly resolvedPrimaryRef?: string;
  readonly effort?: SubagentEffort;
  readonly availableEfforts: readonly SubagentEffort[];
  readonly healthError?: string;
} {
  if (!resolved) return { ...(slotEffort ? { effort: slotEffort } : {}), availableEfforts: [] };
  if (!resolved.ok) return { ...(slotEffort ? { effort: slotEffort } : {}), availableEfforts: [], healthError: resolved.error };
  if (resolved.kind === "route") {
    return {
      resolvedPrimaryRef: resolved.primaryModelRef,
      ...(resolved.primaryEffort ? { effort: resolved.primaryEffort } : {}),
      availableEfforts: [],
    };
  }
  return {
    ...(slotEffort ? { effort: slotEffort } : {}),
    availableEfforts: resolveSubagentModelEfforts(resolved.model),
  };
}

function buildRoleDisplayRow(args: {
  role: TeamRoleKey;
  effective: ReturnType<typeof resolveEffectiveConfigCached>["effective"];
  layerSources: ReturnType<typeof inspectTeamRoleLayerSources>;
  leaderFallback: TeamSlotConfig | undefined;
  advisorState: ReturnType<typeof resolveEffectiveAdvisorState>;
  registry: ExtensionContext["modelRegistry"];
  routeUsage: Map<string, string[]>;
}): TeamRoleDisplayRow {
  const { role, effective, layerSources, leaderFallback, advisorState, registry, routeUsage } = args;
  const meta = ROLE_META[role];
  const inherited = resolveInheritedTeamSlot({ team: effective.team, role, leaderFallback });
  const modelRef = inherited.slot?.model;
  const routeId = modelRef ? parseTeaRouteIdFromRef(modelRef) : undefined;
  if (routeId) {
    const list = routeUsage.get(routeId) ?? [];
    list.push(TEAM_ROLE_SHORT_LABELS[role]);
    routeUsage.set(routeId, list);
  }
  const resolved = modelRef
    ? resolveTeamTargetModel({ modelRef, effort: inherited.slot?.effort, role, routes: effective.routing.routes, registry, allowVirtualTeaRoute: true })
    : undefined;
  const details = resolveRoleHealthAndEfforts(resolved, inherited.slot?.effort);
  const statusTag = formatAdvisorStatusTag(role, advisorState);

  return {
    role, label: meta.label, shortLabel: meta.shortLabel, section: meta.section, description: meta.description,
    ...(modelRef ? { modelRef } : {}),
    ...details,
    isRoute: Boolean(routeId),
    sourceLabel: formatRoleSourceLabel(role, inherited, layerSources),
    isExplicit: inherited.source === "explicit",
    isInherited: inherited.source === "inherited",
    ...(statusTag ? { statusTag } : {}),
  };
}

export function buildTeamPanelSnapshot(params: {
  readonly ctx: ExtensionContext;
  readonly env: NodeJS.ProcessEnv;
  readonly saveTarget: TeamConfigTarget;
}): TeamPanelSnapshot {
  const { ctx, env, saveTarget } = params;
  const teaHome = resolveTeaHome(env);
  const cwd = ctx.cwd || process.cwd();
  const { effective } = resolveEffectiveConfigCached(teaHome, cwd, env);
  const layerSources = inspectTeamRoleLayerSources(teaHome, env);
  const leaderFallback = resolveLeaderFallbackSlot(teaHome, ctx);
  const advisorState = resolveEffectiveAdvisorState(ctx, env);
  const routeUsage = new Map<string, string[]>();

  const rows = TEAM_ROLE_KEYS.map((role) =>
    buildRoleDisplayRow({ role, effective, layerSources, leaderFallback, advisorState, registry: ctx.modelRegistry, routeUsage }),
  );
  const routeRows: TeamRouteDisplayRow[] = effective.routing.routes.map((route) => {
    const resolved = resolveTeamTargetModel({
      modelRef: `${VIRTUAL_ROUTE_PROVIDER}/${route.id}`, routes: effective.routing.routes,
      registry: ctx.modelRegistry, allowVirtualTeaRoute: true, label: `Route "${route.id}"`,
    });
    return { route, usedByRoles: routeUsage.get(route.id) ?? [], ...(resolved.ok ? {} : { healthError: resolved.error }) };
  });

  const mounted = resolveMountedAgents(effective.mounts.agents, effective.subagents, cwd, undefined, effective.mounts.packs);
  const customCardsSummary = mounted.agents.filter((a) => !a.builtin).map((a) => `@${a.name}${a.teamRole ? `(${a.teamRole})` : ""}`);
  const leaderRow = rows[0];
  const leaderSummary = leaderRow?.modelRef
    ? `${leaderRow.modelRef}${leaderRow.effort && !leaderRow.isRoute ? ` · ${leaderRow.effort}` : ""}`
    : "(unset)";

  return {
    rows, routes: routeRows,
    advisorEnabled: advisorState.enabled, advisorActive: advisorState.active,
    ...(advisorState.standbyReason ? { advisorStandbyReason: advisorState.standbyReason } : {}),
    advisorMaxCalls: effective.advisor.maxCallsPerTurn, advisorMaxContext: effective.advisor.maxContextChars,
    planHandoff: effective.team.planHandoff ?? "compact",
    ...(effective.promptSuggestion.model ? { promptSuggestionModel: effective.promptSuggestion.model } : {}),
    ...(effective.voice.polishModel ? { voicePolishModel: effective.voice.polishModel } : {}),
    ...(effective.team.fast?.model ? { fastModelRef: effective.team.fast.model } : {}),
    customCardsSummary, leaderSummary, saveTarget,
    saveTargetLabel: formatTeamSaveTargetLabel(teaHome, env, saveTarget),
    hasAnyExplicitSubRole: rows.some((r) => r.role !== "leader" && r.isExplicit),
  };
}
