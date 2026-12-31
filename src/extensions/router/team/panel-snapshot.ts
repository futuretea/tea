import { basename } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveMountedAgents } from "../../../core/agent-cards.js";
import {
  type SubagentEffort,
  TEAM_ROLE_KEYS,
  type TeamRoleKey,
  type TeamSlotConfig,
  type TeamSlotsConfig,
} from "../../../core/config-schema.js";
import { resolveEffectiveConfigCached } from "../../../core/config/config-cache.js";
import { readPersistedPiDefaults } from "../../../core/config/default-model-store.js";
import { resolveLocalConfigPath, resolveSharedConfigPath, resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import { VIRTUAL_ROUTE_PROVIDER } from "../../../core/config/routing/config.js";
import {
  type ConfiguredTeamEntry,
  inspectTeamProfileLayerSources,
  inspectTeamRoleLayerSources,
  listConfiguredTeamProfiles,
  parseTeaRouteIdFromRef,
  resolveDefaultTeamProfile,
} from "../../../core/config/routing/team-config.js";
import {
  resolveInheritedTeamSlot,
  resolveTeamTargetModel,
} from "../../../core/config/routing/team-resolver.js";
import type { TeamConfigTarget } from "../../../core/config/routing/team-store.js";
import type {
  TeamPanelSnapshot,
  TeamProfileDisplayRow,
  TeamRoleDisplayRow,
  TeamRouteDisplayRow,
  TeamRowSection,
} from "../../../core/tui/team/panel-state.js";
import { resolveSubagentModelEfforts } from "../../subagent/subagent-model-cascade.js";
import { resolveEffectiveAdvisorState } from "../advisor/state.js";
import { resolveSessionTeam } from "./session-state.js";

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
    description: "Main session orchestrator, planning, and complex reasoning.",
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
  teamSlots: TeamSlotsConfig;
  routes: ReturnType<typeof resolveEffectiveConfigCached>["effective"]["routing"]["routes"];
  layerSources: ReturnType<typeof inspectTeamRoleLayerSources>;
  leaderFallback: TeamSlotConfig | undefined;
  advisorState: ReturnType<typeof resolveEffectiveAdvisorState>;
  registry: ExtensionContext["modelRegistry"];
}): TeamRoleDisplayRow {
  const { role, teamSlots, routes, layerSources, leaderFallback, advisorState, registry } = args;
  const meta = ROLE_META[role];
  const inherited = resolveInheritedTeamSlot({ team: teamSlots, role, leaderFallback });
  const modelRef = inherited.slot?.model;
  const routeId = modelRef ? parseTeaRouteIdFromRef(modelRef) : undefined;
  const resolved = modelRef
    ? resolveTeamTargetModel({ modelRef, effort: inherited.slot?.effort, role, routes, registry, allowVirtualTeaRoute: true })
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

function collectCrossTeamRouteUsage(configuredTeams: readonly ConfiguredTeamEntry[]): Map<string, string[]> {
  const usage = new Map<string, string[]>();
  const multiTeam = configuredTeams.length > 1;
  for (const team of configuredTeams) {
    for (const role of TEAM_ROLE_KEYS) {
      const ref = team.slots[role]?.model;
      const routeId = ref ? parseTeaRouteIdFromRef(ref) : undefined;
      if (!routeId) continue;
      const list = usage.get(routeId) ?? [];
      const label = multiTeam ? `${team.key}:${TEAM_ROLE_SHORT_LABELS[role]}` : TEAM_ROLE_SHORT_LABELS[role];
      if (!list.includes(label)) list.push(label);
      usage.set(routeId, list);
    }
  }
  return usage;
}

function resolveProfileSourceLabel(
  entry: ConfiguredTeamEntry,
  profileLayers: ReturnType<typeof inspectTeamProfileLayerSources>,
): string {
  if (entry.isBase) return "base";
  const inLocal = Boolean(profileLayers.local[entry.key]);
  const inShared = Boolean(profileLayers.shared[entry.key]);
  if (inLocal && inShared) return "shared+local";
  return inLocal ? "local" : "shared";
}

function summarizeProfileRoles(
  entry: ConfiguredTeamEntry,
  routes: ReturnType<typeof resolveEffectiveConfigCached>["effective"]["routing"]["routes"],
  registry: ExtensionContext["modelRegistry"],
): { readonly roleSummary: string; readonly healthError?: string } {
  const summaryParts: string[] = [];
  let healthError: string | undefined;
  for (const role of TEAM_ROLE_KEYS) {
    const slot = entry.slots[role];
    if (!slot?.model) continue;
    summaryParts.push(`${TEAM_ROLE_SHORT_LABELS[role]} ${slot.model}${slot.effort ? `·${slot.effort}` : ""}`);
    if (!healthError) {
      const resolved = resolveTeamTargetModel({
        modelRef: slot.model, effort: slot.effort, role, routes, registry,
        allowVirtualTeaRoute: true, label: `Team "${entry.key}" "${role}"`,
      });
      if (!resolved.ok) healthError = resolved.error;
    }
  }
  return {
    roleSummary: summaryParts.length > 0 ? summaryParts.join(" · ") : "all roles inherit settings.json",
    ...(healthError ? { healthError } : {}),
  };
}

function buildProfileDisplayRow(args: {
  readonly entry: ConfiguredTeamEntry;
  readonly activeKey: string;
  readonly activeIsBase: boolean;
  readonly profileLayers: ReturnType<typeof inspectTeamProfileLayerSources>;
  readonly routes: ReturnType<typeof resolveEffectiveConfigCached>["effective"]["routing"]["routes"];
  readonly registry: ExtensionContext["modelRegistry"];
}): TeamProfileDisplayRow {
  const { entry, activeKey, activeIsBase, profileLayers, routes, registry } = args;
  const { roleSummary, healthError } = summarizeProfileRoles(entry, routes, registry);
  return {
    key: entry.key,
    ...(entry.profileId ? { profileId: entry.profileId } : {}),
    displayName: entry.displayName,
    isBase: entry.isBase,
    isActive: entry.key === activeKey && entry.isBase === activeIsBase,
    isDefault: entry.isDefault,
    ...(entry.slots.leader?.model ? { leaderRef: entry.slots.leader.model } : {}),
    ...(entry.slots.worker?.model ? { workerRef: entry.slots.worker.model } : {}),
    roleSummary,
    sourceLabel: resolveProfileSourceLabel(entry, profileLayers),
    ...(healthError ? { healthError } : {}),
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
  const activeTeam = resolveSessionTeam(ctx, effective.team, env);
  const defaultTeam = resolveDefaultTeamProfile(effective.team);
  const configuredTeams = listConfiguredTeamProfiles(effective.team);
  const layerSources = inspectTeamRoleLayerSources(teaHome, env, activeTeam.profileId);
  const profileLayers = inspectTeamProfileLayerSources(teaHome, env);
  const leaderFallback = resolveLeaderFallbackSlot(teaHome, ctx);
  const advisorState = resolveEffectiveAdvisorState(ctx, env);
  const routeUsage = collectCrossTeamRouteUsage(configuredTeams);

  const rows = TEAM_ROLE_KEYS.map((role) =>
    buildRoleDisplayRow({
      role, teamSlots: activeTeam.slots, routes: effective.routing.routes,
      layerSources, leaderFallback, advisorState, registry: ctx.modelRegistry,
    }),
  );
  const profiles: TeamProfileDisplayRow[] = configuredTeams.map((entry) =>
    buildProfileDisplayRow({
      entry, activeKey: activeTeam.key, activeIsBase: activeTeam.isBase,
      profileLayers, routes: effective.routing.routes, registry: ctx.modelRegistry,
    }),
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
    activeTeamKey: activeTeam.key,
    ...(activeTeam.profileId ? { activeTeamProfileId: activeTeam.profileId } : {}),
    activeTeamName: activeTeam.displayName,
    activeTeamScope: activeTeam.scope,
    activeTeamIsDefault: activeTeam.isDefault,
    defaultTeamKey: defaultTeam.key,
    profiles,
    rows,
    routes: routeRows,
    advisorEnabled: advisorState.enabled, advisorActive: advisorState.active,
    ...(advisorState.standbyReason ? { advisorStandbyReason: advisorState.standbyReason } : {}),
    advisorMaxCalls: effective.advisor.maxCallsPerTurn, advisorMaxContext: effective.advisor.maxContextChars,
    planHandoff: activeTeam.slots.planHandoff ?? "compact",
    ...(effective.promptSuggestion.model ? { promptSuggestionModel: effective.promptSuggestion.model } : {}),
    ...(effective.voice.polishModel ? { voicePolishModel: effective.voice.polishModel } : {}),
    ...(activeTeam.slots.fast?.model ? { fastModelRef: activeTeam.slots.fast.model } : {}),
    customCardsSummary, leaderSummary, saveTarget,
    saveTargetLabel: formatTeamSaveTargetLabel(teaHome, env, saveTarget),
    hasAnyExplicitSubRole: rows.some((r) => r.role !== "leader" && r.isExplicit),
  };
}
