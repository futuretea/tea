import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  type RouteDefinitionConfig,
  type SubagentEffort,
  type TeamConfig,
  VALID_SUBAGENT_EFFORTS,
} from "../../../core/config-schema.js";
import { readPersistedPiDefaults } from "../../../core/config/default-model-store.js";
import { VIRTUAL_ROUTE_PROVIDER } from "../../../core/config/routing/config.js";
import {
  IMPLICIT_BASE_TEAM_KEY,
  type ResolvedActiveTeam,
  listConfiguredTeamProfiles,
  normalizeTeamProfileId,
  resolveActiveTeamProfile,
  resolveDefaultTeamProfile,
} from "../../../core/config/routing/team-config.js";
import { resolveTeamTargetModel } from "../../../core/config/routing/team-resolver.js";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import {
  findLatestBranchCustomEntryData,
  getSessionBranchEntries,
  isInteractiveTuiMode,
} from "../../session/branch-state.js";

const VALID_LEADER_EFFORT_SET = new Set<string>(VALID_SUBAGENT_EFFORTS);

export const TEAM_SESSION_ENTRY_TYPE = "tea-team-selection";
export const TEAM_STATUS_KEY = "tea-team";
export const TEAM_ENV_VAR = "TEA_TEAM";
export const TEAM_MODEL_EXPLICIT_ENV_VAR = "TEA_TEAM_MODEL_EXPLICIT";
export const TEAM_RESUMED_SESSION_ENV_VAR = "TEA_TEAM_RESUMED_SESSION";
export const TEAM_SESSION_CHANGED_EVENT = "tea:team-changed";

const SESSION_HISTORY_ENTRY_TYPES = new Set(["message", "compaction", "branch_summary"]);

export function hasExistingSessionHistory(ctx: ExtensionContext): boolean {
  const entries = getSessionBranchEntries(ctx);
  for (const raw of entries) {
    if (!raw || typeof raw !== "object") continue;
    const type = (raw as { type?: unknown }).type;
    if (typeof type === "string" && SESSION_HISTORY_ENTRY_TYPES.has(type)) return true;
  }
  return false;
}

export interface TeamSessionSelectionEntry {
  /** Selected named profile ID (or `"default"` for explicit base), or `null` when reset to global default. */
  readonly teamId: string | null;
}

export function readSessionTeamSelection(ctx: ExtensionContext): TeamSessionSelectionEntry | undefined {
  const raw = findLatestBranchCustomEntryData<Record<string, unknown>>(ctx, [TEAM_SESSION_ENTRY_TYPE]);
  if (!raw || typeof raw !== "object") return undefined;
  if (raw.teamId === null) return { teamId: null };
  if (typeof raw.teamId === "string" && raw.teamId.trim()) {
    const trimmed = raw.teamId.trim();
    const normalized = normalizeTeamProfileId(trimmed) ?? trimmed;
    return { teamId: normalized };
  }
  return undefined;
}

export function persistSessionTeamSelection(pi: ExtensionAPI, teamId: string | null): void {
  if (typeof pi.appendEntry !== "function") return;
  const normalized = teamId === null ? null : (normalizeTeamProfileId(teamId) ?? teamId.trim());
  pi.appendEntry(TEAM_SESSION_ENTRY_TYPE, { teamId: normalized });
}

export function resolveSessionTeam(
  ctx: ExtensionContext,
  teamConfig: TeamConfig | undefined,
  env: NodeJS.ProcessEnv = process.env,
  cliTeamFlag?: string,
): ResolvedActiveTeam {
  const branchEntry = readSessionTeamSelection(ctx);
  if (branchEntry !== undefined) {
    if (branchEntry.teamId === null) {
      return resolveDefaultTeamProfile(teamConfig);
    }
    return resolveActiveTeamProfile(teamConfig, { teamId: branchEntry.teamId, scope: "session" });
  }

  const cliTeam = cliTeamFlag?.trim();
  if (cliTeam) {
    return resolveActiveTeamProfile(teamConfig, { teamId: cliTeam, scope: "cli" });
  }

  const envTeam = env[TEAM_ENV_VAR]?.trim();
  if (envTeam && env[TEAM_RESUMED_SESSION_ENV_VAR] !== "1" && !hasExistingSessionHistory(ctx)) {
    return resolveActiveTeamProfile(teamConfig, { teamId: envTeam, scope: "env" });
  }

  return resolveDefaultTeamProfile(teamConfig);
}

export function formatTeamStatusBadge(activeTeam: ResolvedActiveTeam, teamConfig: TeamConfig): string | undefined {
  const configuredCount = listConfiguredTeamProfiles(teamConfig).length;
  const shouldShow =
    activeTeam.profileId !== undefined ||
    configuredCount > 1 ||
    activeTeam.scope === "session" ||
    activeTeam.scope === "cli" ||
    activeTeam.scope === "env";
  if (!shouldShow) return undefined;
  const safeKey = sanitizeTerminalInlineText(activeTeam.key || IMPLICIT_BASE_TEAM_KEY);
  return activeTeam.missingRequestedId ? `team: ${safeKey}!` : `team: ${safeKey}`;
}

export function syncTeamUiStatus(
  ctx: ExtensionContext,
  activeTeam: ResolvedActiveTeam,
  teamConfig: TeamConfig,
): void {
  if (!isInteractiveTuiMode(ctx)) return;
  const ui = ctx.ui as { setStatus?: (key: string, text: string | undefined) => void } | undefined;
  if (typeof ui?.setStatus !== "function") return;
  ui.setStatus(TEAM_STATUS_KEY, formatTeamStatusBadge(activeTeam, teamConfig));
}

function readNormalizedLeaderEffort(raw: unknown): SubagentEffort | undefined {
  if (typeof raw !== "string") return undefined;
  const lowered = raw.trim().toLowerCase();
  return VALID_LEADER_EFFORT_SET.has(lowered) ? (lowered as SubagentEffort) : undefined;
}

export function findRegistryModelByRef(
  registry: ExtensionContext["modelRegistry"] | undefined,
  provider: string,
  id: string,
): unknown | undefined {
  if (!registry) return undefined;
  if (typeof registry.find === "function") {
    const direct = registry.find(provider, id);
    if (direct) return direct;
  }
  if (typeof registry.getAll !== "function") return undefined;
  const lp = provider.toLowerCase();
  const li = id.toLowerCase();
  return registry.getAll().find((m) => m.provider.toLowerCase() === lp && m.id.toLowerCase() === li);
}

export type TeamLeaderSwitchTarget =
  | { readonly kind: "none" }
  | { readonly kind: "error"; readonly error: string }
  | {
      readonly kind: "target";
      readonly model: unknown;
      readonly modelRef: string;
      readonly effort?: SubagentEffort;
      readonly isRoute: boolean;
      readonly label: string;
      readonly resolved: Extract<ReturnType<typeof resolveTeamTargetModel>, { readonly ok: true }>;
    };

/**
 * Single source of truth for resolving a team's effective Leader switch target
 * across immediate `/team use` switches and deferred `/plan exit` restorations.
 */
export function resolveTeamLeaderSwitchTarget(args: {
  readonly teaHome: string;
  readonly activeTeam: ResolvedActiveTeam;
  readonly routes: readonly RouteDefinitionConfig[];
  readonly registry: ExtensionContext["modelRegistry"] | undefined;
  readonly fallbackToSettingsDefault: boolean;
}): TeamLeaderSwitchTarget {
  let leader = args.activeTeam.slots.leader?.model ? args.activeTeam.slots.leader : undefined;
  let label = `Team "${args.activeTeam.key}" leader`;
  if (!leader && args.fallbackToSettingsDefault) {
    const persisted = readPersistedPiDefaults(args.teaHome);
    if (persisted.defaultProvider && persisted.defaultModel) {
      const persistedEffort = readNormalizedLeaderEffort(persisted.defaultThinkingLevel);
      leader = {
        model: `${persisted.defaultProvider}/${persisted.defaultModel}`,
        ...(persistedEffort ? { effort: persistedEffort } : {}),
      };
      label = `Team "${args.activeTeam.key}" default model`;
    }
  }
  if (!leader) return { kind: "none" };

  const resolved = resolveTeamTargetModel({
    modelRef: leader.model,
    effort: leader.effort,
    role: "leader",
    routes: args.routes,
    registry: args.registry,
    allowVirtualTeaRoute: true,
    label,
  });
  if (!resolved.ok) return { kind: "error", error: resolved.error };

  if (resolved.kind === "route") {
    const virtualModel = findRegistryModelByRef(args.registry, VIRTUAL_ROUTE_PROVIDER, resolved.route.id);
    if (!virtualModel) {
      return {
        kind: "error",
        error: `Leader model "${resolved.routeRef}" is not registered in the active model registry. Run /reload.`,
      };
    }
    return {
      kind: "target",
      model: virtualModel,
      modelRef: resolved.routeRef,
      isRoute: true,
      label: resolved.routeRef,
      resolved,
    };
  }

  return {
    kind: "target",
    model: resolved.model,
    modelRef: resolved.modelRef,
    ...(resolved.effort ? { effort: resolved.effort } : {}),
    isRoute: false,
    label: `${resolved.modelRef}${resolved.effort ? ` (${resolved.effort})` : ""}`,
    resolved,
  };
}
