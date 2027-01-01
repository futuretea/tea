import { basename } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TeamProfileConfig } from "../../../core/config-schema.js";
import { clearEffectiveConfigCache, resolveEffectiveConfigCached } from "../../../core/config/config-cache.js";
import { resolveLocalConfigPath, resolveSharedConfigPath, resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import {
  IMPLICIT_BASE_TEAM_KEY,
  extractTeamSlots,
  listConfiguredTeamProfiles,
  normalizeTeamProfileId,
  resolveActiveTeamProfile,
  resolveDefaultTeamProfile,
} from "../../../core/config/routing/team-config.js";
import {
  type TeamConfigTarget,
  deleteTeamProfile,
  persistTeamDefaultProfile,
  persistTeamProfileUpsert,
} from "../../../core/config/routing/team-store.js";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import { syncDefaultTeamLeaderSettings } from "./profile-actions.js";
import { resolveSessionTeam, syncTeamUiStatus } from "./session-state.js";
import { switchSessionToTeamProfile } from "./session-switch.js";

export const TEAM_COMMAND_USAGE =
  "Usage: /team [status | list | use <id> | reset | default <id|clear> | create <id> [--from <src>] [--name <label>] | delete <id> | set <role> <model> [effort] [--team <id>] | clear <role> [--team <id>] | help] [--save=shared|local]";

export function formatTeamListText(ctx: ExtensionContext, env: NodeJS.ProcessEnv): string {
  const teaHome = resolveTeaHome(env);
  const { effective } = resolveEffectiveConfigCached(teaHome, ctx.cwd || process.cwd(), env);
  const active = resolveSessionTeam(ctx, effective.team, env);
  const configured = listConfiguredTeamProfiles(effective.team);
  const lines = [
    `[Configured Teams] (active: ${sanitizeTerminalInlineText(active.key)}, scope: ${active.scope})`,
    ...configured.map((entry) => {
      const isActive = entry.key === active.key && entry.isBase === active.isBase;
      const marker = isActive ? "●" : "◦";
      const tags = [
        ...(isActive ? ["active"] : []),
        ...(entry.isDefault ? ["default"] : []),
      ];
      const tagStr = tags.length > 0 ? ` [${tags.join(", ")}]` : "";
      const namePart =
        entry.displayName && entry.displayName.toLowerCase() !== entry.key.toLowerCase()
          ? ` (${sanitizeTerminalInlineText(entry.displayName)})`
          : "";
      const lead = entry.slots.leader?.model
        ? `leader=${sanitizeTerminalInlineText(entry.slots.leader.model)}${entry.slots.leader.effort ? `·${entry.slots.leader.effort}` : ""}`
        : "leader=(settings.json)";
      const work = entry.slots.worker?.model ? `, worker=${sanitizeTerminalInlineText(entry.slots.worker.model)}` : "";
      return `- ${marker} ${sanitizeTerminalInlineText(entry.key)}${namePart}${tagStr}: ${lead}${work}`;
    }),
  ];
  return lines.join("\n");
}

function resolveTargetConfigPath(teaHome: string, env: NodeJS.ProcessEnv, saveTarget: TeamConfigTarget): string {
  return saveTarget === "local" ? resolveLocalConfigPath(teaHome) : resolveSharedConfigPath(teaHome, env);
}

export async function handleTeamUseSubcommand(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  tokens: readonly string[],
): Promise<void> {
  if (tokens.length !== 1 || !tokens[0]?.trim()) {
    ctx.ui?.notify?.(`Usage: /team use <id>. ${TEAM_COMMAND_USAGE}`, "warning");
    return;
  }
  const teamId = tokens[0].trim();
  const res = await switchSessionToTeamProfile({ pi, ctx, env, teamId });
  if (!res.ok) {
    ctx.ui?.notify?.(sanitizeTerminalInlineText(res.error), "error");
    return;
  }
  const safeKey = sanitizeTerminalInlineText(res.activeTeam.key);
  const modelNote = res.switchedModelRef
    ? ` · model → ${sanitizeTerminalInlineText(res.switchedModelRef)}${res.switchedEffort ? ` (${res.switchedEffort})` : ""}`
    : res.deferredForPlanWorker
      ? " (leader model will apply after /plan exit)"
      : "";
  if (res.warning) {
    ctx.ui?.notify?.(`Switched session team → ${safeKey}${modelNote}, but ${sanitizeTerminalInlineText(res.warning)}`, "warning");
    return;
  }
  ctx.ui?.notify?.(`Switched session team → ${safeKey}${modelNote}.`, "info");
}

export async function handleTeamResetSubcommand(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  tokens: readonly string[],
): Promise<void> {
  if (tokens.length > 0) {
    ctx.ui?.notify?.("Usage: /team reset (resets session team override back to global default)", "warning");
    return;
  }
  const res = await switchSessionToTeamProfile({ pi, ctx, env, teamId: null });
  if (!res.ok) {
    ctx.ui?.notify?.(sanitizeTerminalInlineText(res.error), "error");
    return;
  }
  const safeKey = sanitizeTerminalInlineText(res.activeTeam.key);
  const modelNote = res.switchedModelRef
    ? ` · model → ${sanitizeTerminalInlineText(res.switchedModelRef)}${res.switchedEffort ? ` (${res.switchedEffort})` : ""}`
    : res.deferredForPlanWorker
      ? " (leader model will apply after /plan exit)"
      : "";
  if (res.warning) {
    ctx.ui?.notify?.(`Reset session team to default (${safeKey})${modelNote}, but ${sanitizeTerminalInlineText(res.warning)}`, "warning");
    return;
  }
  ctx.ui?.notify?.(`Reset session team to global default (${safeKey})${modelNote}.`, "info");
}

function parseSaveFlagSimple(tokens: readonly string[]):
  | { readonly ok: true; readonly saveTarget: TeamConfigTarget; readonly positional: string[] }
  | { readonly ok: false; readonly error: string } {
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
      return { ok: false, error: `Unknown flag "${sanitizeTerminalInlineText(token)}". ${TEAM_COMMAND_USAGE}` };
    }
    positional.push(token);
  }
  return { ok: true, saveTarget, positional };
}

export async function handleTeamDefaultSubcommand(
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  tokens: readonly string[],
  onProfilesChanged?: () => void,
): Promise<void> {
  const parsed = parseSaveFlagSimple(tokens);
  if (!parsed.ok) { ctx.ui?.notify?.(parsed.error, "warning"); return; }
  const [targetRaw, ...extra] = parsed.positional;
  if (!targetRaw || extra.length > 0) {
    ctx.ui?.notify?.("Usage: /team default <profile-id | clear> [--save=shared|local]", "warning");
    return;
  }
  const teaHome = resolveTeaHome(env);
  const cwd = ctx.cwd || process.cwd();
  const { effective } = resolveEffectiveConfigCached(teaHome, cwd, env);
  const isClear = targetRaw.toLowerCase() === "clear" || targetRaw.toLowerCase() === "none";
  let nextProfileId: string | null = null;
  if (!isClear) {
    const normalized = normalizeTeamProfileId(targetRaw);
    if (!normalized || !effective.team.profiles || !Object.hasOwn(effective.team.profiles, normalized)) {
      const available = Object.keys(effective.team.profiles ?? {}).sort().join(", ") || "none";
      ctx.ui?.notify?.(
        `Unknown team profile "${sanitizeTerminalInlineText(targetRaw)}". Named profiles: ${available}.`,
        "error",
      );
      return;
    }
    nextProfileId = normalized;
  }

  const targetPath = resolveTargetConfigPath(teaHome, env, parsed.saveTarget);
  const saved = await persistTeamDefaultProfile(targetPath, parsed.saveTarget, nextProfileId);
  if (!saved.ok) { ctx.ui?.notify?.(sanitizeTerminalInlineText(saved.error), "error"); return; }

  clearEffectiveConfigCache();
  const updated = resolveEffectiveConfigCached(teaHome, cwd, env).effective;
  const defaultTeam = resolveDefaultTeamProfile(updated.team);
  const syncWarning = await syncDefaultTeamLeaderSettings(teaHome, defaultTeam.slots.leader);
  syncTeamUiStatus(ctx, resolveSessionTeam(ctx, updated.team, env), updated.team);
  onProfilesChanged?.();

  const fileLabel = sanitizeTerminalInlineText(basename(saved.configPath));
  const targetLabel = nextProfileId ? sanitizeTerminalInlineText(nextProfileId) : `cleared (using ${sanitizeTerminalInlineText(defaultTeam.key)})`;
  if (syncWarning) {
    ctx.ui?.notify?.(`Set global default team → ${targetLabel} (${fileLabel}), but ${sanitizeTerminalInlineText(syncWarning)}.`, "warning");
    return;
  }
  ctx.ui?.notify?.(`Set global default team → ${targetLabel} (${fileLabel}).`, "info");
}

const SHARED_SAVE_FLAGS = new Set(["--save", "--save=shared", "--save=global"]);
const LOCAL_SAVE_FLAGS = new Set(["--save=local", "--save-local"]);

function consumeCreateFlagToken(
  tokens: readonly string[],
  index: number,
  state: { saveTarget: TeamConfigTarget; fromRaw?: string; name?: string; positional: string[] },
): { readonly ok: true; readonly nextIndex: number } | { readonly ok: false; readonly error: string } {
  const token = tokens[index]!;
  if (SHARED_SAVE_FLAGS.has(token)) { state.saveTarget = "shared"; return { ok: true, nextIndex: index }; }
  if (LOCAL_SAVE_FLAGS.has(token)) { state.saveTarget = "local"; return { ok: true, nextIndex: index }; }
  if (token === "--from" || token === "--name") {
    const next = tokens[index + 1];
    if (!next) return { ok: false, error: `${token} requires a value.` };
    if (token === "--from") state.fromRaw = next; else state.name = next;
    return { ok: true, nextIndex: index + 1 };
  }
  if (token.startsWith("--from=")) {
    const val = token.slice("--from=".length).trim();
    if (!val) return { ok: false, error: "--from requires a non-empty source team ID." };
    state.fromRaw = val;
    return { ok: true, nextIndex: index };
  }
  if (token.startsWith("--name=")) {
    const val = token.slice("--name=".length).trim();
    if (!val) return { ok: false, error: "--name requires a non-empty display name." };
    state.name = val;
    return { ok: true, nextIndex: index };
  }
  if (token.startsWith("--")) return { ok: false, error: `Unknown flag "${sanitizeTerminalInlineText(token)}".` };
  state.positional.push(token);
  return { ok: true, nextIndex: index };
}

function parseCreateFlags(tokens: readonly string[]):
  | { readonly ok: true; readonly idRaw: string; readonly fromRaw?: string; readonly name?: string; readonly saveTarget: TeamConfigTarget }
  | { readonly ok: false; readonly error: string } {
  const state: { saveTarget: TeamConfigTarget; fromRaw?: string; name?: string; positional: string[] } = {
    saveTarget: "local",
    positional: [],
  };
  for (let i = 0; i < tokens.length; i += 1) {
    const step = consumeCreateFlagToken(tokens, i, state);
    if (!step.ok) return step;
    i = step.nextIndex;
  }
  if (state.positional.length !== 1 || !state.positional[0]) {
    return { ok: false, error: "Usage: /team create <id> [--from <source-id|current>] [--name <label>] [--save=shared|local]" };
  }
  return {
    ok: true,
    idRaw: state.positional[0],
    ...(state.fromRaw ? { fromRaw: state.fromRaw } : {}),
    ...(state.name ? { name: state.name } : {}),
    saveTarget: state.saveTarget,
  };
}

export async function handleTeamCreateSubcommand(
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  tokens: readonly string[],
  onProfilesChanged?: () => void,
): Promise<void> {
  const parsed = parseCreateFlags(tokens);
  if (!parsed.ok) { ctx.ui?.notify?.(sanitizeTerminalInlineText(parsed.error), "warning"); return; }

  if (parsed.idRaw.trim().toLowerCase() === IMPLICIT_BASE_TEAM_KEY) {
    ctx.ui?.notify?.(
      `Profile ID "${IMPLICIT_BASE_TEAM_KEY}" is reserved for top-level team.* slots. Choose a named ID like "claude" or "codex".`,
      "error",
    );
    return;
  }
  const profileId = normalizeTeamProfileId(parsed.idRaw);
  if (!profileId) {
    ctx.ui?.notify?.(
      `Invalid team profile ID "${sanitizeTerminalInlineText(parsed.idRaw)}". Must match [a-z0-9][a-z0-9._-]* (no "..").`,
      "error",
    );
    return;
  }

  const teaHome = resolveTeaHome(env);
  const cwd = ctx.cwd || process.cwd();
  const { effective } = resolveEffectiveConfigCached(teaHome, cwd, env);
  if (effective.team.profiles && Object.hasOwn(effective.team.profiles, profileId)) {
    ctx.ui?.notify?.(`Team profile "${profileId}" already exists. Use /team use ${profileId} or /team set ... --team ${profileId}.`, "warning");
    return;
  }

  let copiedSlots: TeamProfileConfig = {};
  if (parsed.fromRaw) {
    const src = parsed.fromRaw.trim().toLowerCase() === "current"
      ? resolveSessionTeam(ctx, effective.team, env)
      : resolveActiveTeamProfile(effective.team, { teamId: parsed.fromRaw });
    if (src.missingRequestedId) {
      ctx.ui?.notify?.(`Source team "${sanitizeTerminalInlineText(parsed.fromRaw)}" not found.`, "error");
      return;
    }
    copiedSlots = extractTeamSlots(src.slots);
  }
  const profile: TeamProfileConfig = {
    ...(parsed.name?.trim() ? { name: parsed.name.trim() } : {}),
    ...copiedSlots,
  };

  const targetPath = resolveTargetConfigPath(teaHome, env, parsed.saveTarget);
  const saved = await persistTeamProfileUpsert(targetPath, parsed.saveTarget, profileId, profile);
  if (!saved.ok) { ctx.ui?.notify?.(sanitizeTerminalInlineText(saved.error), "error"); return; }

  clearEffectiveConfigCache();
  onProfilesChanged?.();
  const fromNote = parsed.fromRaw ? ` (copied from ${sanitizeTerminalInlineText(parsed.fromRaw)})` : "";
  ctx.ui?.notify?.(
    `Created team profile "${profileId}"${fromNote} in ${sanitizeTerminalInlineText(basename(saved.configPath))}. Run /team use ${profileId} to activate in this session.`,
    "info",
  );
}

async function finalizeDeletedProfileCommand(args: {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  env: NodeJS.ProcessEnv;
  teaHome: string;
  cwd: string;
  profileId: string;
  wasDefault: boolean;
  wasActive: boolean;
}): Promise<string | undefined> {
  const { pi, ctx, env, teaHome, cwd, profileId, wasDefault, wasActive } = args;
  const warnings: string[] = [];
  let latest = resolveEffectiveConfigCached(teaHome, cwd, env).effective;
  if (latest.team.default === profileId) {
    const cleared = await persistTeamDefaultProfile(resolveLocalConfigPath(teaHome), "local", null);
    if (!cleared.ok) warnings.push(`failed to clear dangling team.default: ${cleared.error}`);
    clearEffectiveConfigCache();
    latest = resolveEffectiveConfigCached(teaHome, cwd, env).effective;
  }
  if (wasDefault) {
    const syncWarn = await syncDefaultTeamLeaderSettings(teaHome, resolveDefaultTeamProfile(latest.team).slots.leader);
    if (syncWarn) warnings.push(syncWarn);
  }
  if (wasActive) {
    const resetRes = await switchSessionToTeamProfile({ pi, ctx, env, teamId: null });
    if (!resetRes.ok) {
      warnings.push(resetRes.error);
      await switchSessionToTeamProfile({ pi, ctx, env, teamId: null, skipModelSwitch: true });
    }
  } else {
    syncTeamUiStatus(ctx, resolveSessionTeam(ctx, latest.team, env), latest.team);
  }
  return warnings.length > 0 ? warnings.join("; ") : undefined;
}

function parseDeleteProfileArgs(tokens: readonly string[]):
  | { readonly ok: true; readonly profileId: string; readonly saveTarget: TeamConfigTarget }
  | { readonly ok: false; readonly level: "warning" | "error"; readonly message: string } {
  const parsed = parseSaveFlagSimple(tokens);
  if (!parsed.ok) return { ok: false, level: "warning", message: parsed.error };
  const [idRaw, ...extra] = parsed.positional;
  if (!idRaw || extra.length > 0) {
    return { ok: false, level: "warning", message: "Usage: /team delete <profile-id> [--save=shared|local]" };
  }
  const profileId = normalizeTeamProfileId(idRaw);
  if (!profileId) {
    return { ok: false, level: "error", message: `Invalid team profile ID "${sanitizeTerminalInlineText(idRaw)}".` };
  }
  return { ok: true, profileId, saveTarget: parsed.saveTarget };
}

export async function handleTeamDeleteSubcommand(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  tokens: readonly string[],
  onProfilesChanged?: () => void,
): Promise<void> {
  const input = parseDeleteProfileArgs(tokens);
  if (!input.ok) { ctx.ui?.notify?.(input.message, input.level); return; }
  const { profileId, saveTarget } = input;

  const teaHome = resolveTeaHome(env);
  const cwd = ctx.cwd || process.cwd();
  const before = resolveEffectiveConfigCached(teaHome, cwd, env).effective;
  if (!before.team.profiles || !Object.hasOwn(before.team.profiles, profileId)) {
    const available = Object.keys(before.team.profiles ?? {}).sort().join(", ") || "none";
    ctx.ui?.notify?.(
      `Team profile "${profileId}" does not exist. Named profiles: ${sanitizeTerminalInlineText(available)}.`,
      "error",
    );
    return;
  }
  const wasDefault = before.team.default === profileId;
  const activeBefore = resolveSessionTeam(ctx, before.team, env);
  const targetPath = resolveTargetConfigPath(teaHome, env, saveTarget);
  const saved = await deleteTeamProfile(targetPath, saveTarget, profileId);
  if (!saved.ok) { ctx.ui?.notify?.(sanitizeTerminalInlineText(saved.error), "error"); return; }

  clearEffectiveConfigCache();
  onProfilesChanged?.();
  const updated = resolveEffectiveConfigCached(teaHome, cwd, env).effective;
  if (updated.team.profiles && Object.hasOwn(updated.team.profiles, profileId)) {
    const other = saveTarget === "local" ? basename(resolveSharedConfigPath(teaHome, env)) : "tea.local.json";
    ctx.ui?.notify?.(
      `Team "${profileId}" is defined in ${sanitizeTerminalInlineText(other)}. Re-run with --save=${saveTarget === "local" ? "shared" : "local"} to delete it there.`,
      "warning",
    );
    return;
  }

  const cleanupWarn = await finalizeDeletedProfileCommand({
    pi, ctx, env, teaHome, cwd, profileId, wasDefault, wasActive: activeBefore.profileId === profileId,
  });
  const fileLabel = sanitizeTerminalInlineText(basename(saved.configPath));
  if (cleanupWarn) {
    ctx.ui?.notify?.(
      `Deleted team profile "${profileId}" from ${fileLabel}, but ${sanitizeTerminalInlineText(cleanupWarn)}.`,
      "warning",
    );
    return;
  }
  ctx.ui?.notify?.(`Deleted team profile "${profileId}" from ${fileLabel}.`, "info");
}
