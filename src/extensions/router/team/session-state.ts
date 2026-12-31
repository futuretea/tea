import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TeamConfig } from "../../../core/config-schema.js";
import {
  IMPLICIT_BASE_TEAM_KEY,
  type ResolvedActiveTeam,
  listConfiguredTeamProfiles,
  normalizeTeamProfileId,
  resolveActiveTeamProfile,
  resolveDefaultTeamProfile,
} from "../../../core/config/routing/team-config.js";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import {
  findLatestBranchCustomEntryData,
  getSessionBranchEntries,
  isInteractiveTuiMode,
} from "../../session/branch-state.js";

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
