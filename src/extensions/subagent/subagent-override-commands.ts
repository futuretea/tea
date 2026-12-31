import { basename } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type DiscoveredAgentCard, type ResolvedAgentCards, formatModelRef, resolveSubagentModel } from "../../core/agent-cards.js";
import { resolveSharedConfigPath } from "../../core/config/paths/tea-paths.js";
import { type SubagentEffort, type TeaEffectiveConfig, VALID_SUBAGENT_EFFORTS } from "../../core/config-schema.js";
import { isVirtualModelLike } from "../../core/config/routing/config.js";
import { resolveInheritedTeamSlot } from "../../core/config/routing/team-resolver.js";
import { inferTeamSubagentRole } from "../../core/config/routing/team-roles.js";
import { resolveSessionTeam } from "../router/team/session-state.js";
import {
  type SubagentConfigTarget,
  type SubagentConfigUpdate,
  persistSubagentConfigUpdate,
} from "../../core/subagent/config-store.js";
import {
  type SubagentCompletionCache,
  type SubagentSessionOverrides,
  cloneSessionOverrides,
  getSubagentEffortCompletions,
  getSubagentModelCompletions,
  isForbiddenRoleKey,
  normalizeEffortInput,
  persistSessionSubagentOverrides,
  pruneEmptyRoleOverride,
  readSessionSubagentOverrides,
  refreshCompletionCache,
  resolveEffectiveSubagentModel,
} from "./subagent-overrides.js";
import {
  persistSubagentModelAndEffort,
  pickSubagentEffortOnly,
  pickSubagentModelWithEffortCascade,
  promptSubagentSaveTarget,
} from "./subagent-model-cascade.js";

const MODEL_USAGE =
  "Usage: /agents model [@<role>] [<provider>/<modelId> | clear [--all] | status] [--save | --save=local]";
const EFFORT_USAGE =
  `Usage: /agents effort [@<role>] [${VALID_SUBAGENT_EFFORTS.join("|")} | clear [--all] | status] [--save | --save=local]`;

export type OverrideKind = "model" | "effort";

type ParsedOverrideCommand =
  | { ok: true; action: "interactive"; role?: string; saveTarget?: SubagentConfigTarget }
  | { ok: true; action: "status"; role?: string }
  | { ok: true; action: "clear"; role?: string; all: boolean; saveTarget?: SubagentConfigTarget }
  | { ok: true; action: "set"; role?: string; value: string; saveTarget?: SubagentConfigTarget }
  | { ok: false; error: string };

export interface SubagentRuntimeSnapshot {
  teaHome: string;
  effective: TeaEffectiveConfig;
  mounted: ResolvedAgentCards;
}

export interface SubagentOverrideCommandContext {
  pi: ExtensionAPI; rawArgs: string; ctx: ExtensionContext; env: NodeJS.ProcessEnv;
  loadRuntime: () => SubagentRuntimeSnapshot; signal?: AbortSignal; isStale?: () => boolean;
}

interface UiWithSelect {
  select?: (title: string, options: string[], opts?: { signal?: AbortSignal }) => Promise<string | undefined>;
}

function parseSaveFlag(token: string): SubagentConfigTarget | null {
  if (token === "--save" || token === "--save=shared" || token === "--save=global") return "shared";
  return token === "--save=local" || token === "--save-local" ? "local" : null;
}

function extractCommandFlags(
  tokens: readonly string[],
  usage: string,
): { ok: true; positional: string[]; all: boolean; saveTarget?: SubagentConfigTarget } | { ok: false; error: string } {
  let saveTarget: SubagentConfigTarget | undefined;
  let all = false;
  const positional: string[] = [];
  for (const token of tokens) {
    if (token === "--all") { all = true; continue; }
    const parsedSave = parseSaveFlag(token);
    if (parsedSave) { saveTarget = parsedSave; continue; }
    if (token.startsWith("--")) return { ok: false, error: `Unknown flag "${token}". ${usage}` };
    positional.push(token);
  }
  return { ok: true, positional, all, saveTarget };
}

function classifyOverrideAction(args: {
  positional: readonly string[];
  role?: string;
  all: boolean;
  saveTarget?: SubagentConfigTarget;
  usage: string;
}): ParsedOverrideCommand {
  const { positional, role, all, saveTarget, usage } = args;
  const rawHead = positional[0];
  if (!rawHead) {
    if (all) return { ok: false, error: `--all can only be used with clear. ${usage}` };
    return { ok: true, action: "interactive", role, saveTarget };
  }
  if (positional.length > 1) return { ok: false, error: usage };

  const head = rawHead.toLowerCase();
  if (head === "status") {
    return all || saveTarget ? { ok: false, error: usage } : { ok: true, action: "status", role };
  }
  if (head === "clear" || head === "reset") {
    return role && all ? { ok: false, error: usage } : { ok: true, action: "clear", role, all, saveTarget };
  }
  return all ? { ok: false, error: usage } : { ok: true, action: "set", role, value: rawHead, saveTarget };
}

export function parseOverrideCommandArgs(rawArgs: string, kind: OverrideKind): ParsedOverrideCommand {
  const usage = kind === "model" ? MODEL_USAGE : EFFORT_USAGE;
  const tokens = rawArgs.trim() ? rawArgs.trim().split(/\s+/) : [];
  const extracted = extractCommandFlags(tokens, usage);
  if (!extracted.ok) return extracted;

  const { positional, all, saveTarget } = extracted;
  let role: string | undefined;
  if (positional[0]?.startsWith("@")) {
    role = positional.shift()!.slice(1).trim();
    if (!role) return { ok: false, error: `Role name after "@" cannot be empty. ${usage}` };
  }
  return classifyOverrideAction({ positional, role, all, saveTarget, usage });
}

function validateRoleForAction(
  role: string,
  allowKnownOverride: boolean,
  runtime: SubagentRuntimeSnapshot,
  overrides: SubagentSessionOverrides,
): string | null {
  if (isForbiddenRoleKey(role)) {
    return `Invalid subagent role name "@${role}".`;
  }
  if (runtime.mounted.byName.has(role)) return null;
  const hasKnown = Object.hasOwn(overrides.profiles, role) || Object.hasOwn(runtime.effective.subagents.profiles, role);
  if (allowKnownOverride && hasKnown) return null;
  const available = runtime.mounted.agents.map((a) => `@${a.name}`).join(", ") || "none";
  return `Unknown subagent role "@${role}". Mounted roles: ${available}.`;
}

function describeInheritedParentValue(
  kind: OverrideKind,
  card: Pick<DiscoveredAgentCard, "name" | "model" | "capability" | "teamRole"> | undefined,
  runtime: SubagentRuntimeSnapshot,
  overrides: SubagentSessionOverrides,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
): string {
  if (!isVirtualModelLike(ctx.model)) {
    const parentVal = kind === "model" ? formatModelRef(ctx.model) ?? "(none)" : ctx.thinkingLevel ?? "default";
    return `${parentVal} (inherit parent)`;
  }
  const activeTeamSlots = resolveSessionTeam(ctx, runtime.effective.team, env).slots;
  const resolved = resolveEffectiveSubagentModel({
    card,
    team: activeTeamSlots,
    overrides,
    ctx,
    capability: card?.capability ?? runtime.effective.subagents.defaultCapability,
    routingRoutes: runtime.effective.routing?.routes,
  });
  if (kind === "model") {
    return `${resolved.ok ? formatModelRef(resolved.model) ?? "(none)" : "unresolved"} (inherit parent)`;
  }
  return `${resolved.ok && resolved.thinkingLevel ? resolved.thinkingLevel : "default"} (inherit parent)`;
}

function resolveRoleOverrideValue(args: {
  kind: OverrideKind;
  role: string;
  card: DiscoveredAgentCard | undefined;
  runtime: SubagentRuntimeSnapshot;
  overrides: SubagentSessionOverrides;
  ctx: ExtensionContext;
  env: NodeJS.ProcessEnv;
}): string | undefined {
  const { kind, role, card, runtime, overrides, ctx, env } = args;
  const roleSession = Object.hasOwn(overrides.profiles, role) ? overrides.profiles[role]?.[kind] : undefined;
  if (roleSession) return `${roleSession} (session @${role} override)`;
  const roleConfig = kind === "model" ? card?.model : card?.effort;
  if (roleConfig) return `${roleConfig} (profile config)`;
  const inferredTeamRole = card
    ? inferTeamSubagentRole({ cardRole: card.teamRole, cardName: card.name, capability: card.capability })
    : undefined;
  if (!inferredTeamRole) return undefined;
  const activeTeam = resolveSessionTeam(ctx, runtime.effective.team, env);
  const teamSlot = resolveInheritedTeamSlot({ team: activeTeam.slots, role: inferredTeamRole });
  const teamVal = kind === "model" ? teamSlot.slot?.model : teamSlot.slot?.effort;
  if (!teamVal) return undefined;
  const teamPrefix = activeTeam.profileId ? `team:${activeTeam.profileId}.` : "team.";
  return `${teamVal} (${teamPrefix}${teamSlot.inheritedFrom ?? inferredTeamRole})`;
}

function describeEffectiveValue(
  kind: OverrideKind,
  role: string | undefined,
  runtime: SubagentRuntimeSnapshot,
  overrides: SubagentSessionOverrides,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
): string {
  const sessionDefault = kind === "model" ? overrides.defaultModel : overrides.defaultEffort;
  const card = role ? runtime.mounted.byName.get(role) : undefined;
  if (role) {
    const roleVal = resolveRoleOverrideValue({ kind, role, card, runtime, overrides, ctx, env });
    if (roleVal) return roleVal;
  }
  if (sessionDefault) return `${sessionDefault} (${role ? "session default" : "session override"})`;
  return describeInheritedParentValue(kind, card, runtime, overrides, ctx, env);
}

function formatStatusReport(
  kind: OverrideKind,
  roleFilter: string | undefined,
  runtime: SubagentRuntimeSnapshot,
  overrides: SubagentSessionOverrides,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
): string {
  const title = kind === "model" ? "Subagent model settings" : "Subagent effort settings";
  if (roleFilter) {
    return `[${title}] @${roleFilter}: ${describeEffectiveValue(kind, roleFilter, runtime, overrides, ctx, env)}`;
  }
  const lines = [`[${title}]`, `- default: ${describeEffectiveValue(kind, undefined, runtime, overrides, ctx, env)}`];
  for (const agent of runtime.mounted.agents) {
    lines.push(`- @${agent.name}: ${describeEffectiveValue(kind, agent.name, runtime, overrides, ctx, env)}`);
  }
  return lines.join("\n");
}

function buildConfigUpdate(
  kind: OverrideKind,
  scope: "role" | "all",
  role: string | undefined,
  value: string | null,
): SubagentConfigUpdate {
  if (scope === "all") return { kind, scope: "all", value: null };
  if (kind === "model") return { kind: "model", scope: "role", role: role!, value };
  return { kind: "effort", scope: "role", role: role!, value: value as SubagentEffort | null };
}

function setDefaultField(next: SubagentSessionOverrides, kind: OverrideKind, value: string | null): void {
  if (kind === "model") {
    if (value) next.defaultModel = value; else delete next.defaultModel;
  } else if (value) {
    next.defaultEffort = value as SubagentEffort;
  } else {
    delete next.defaultEffort;
  }
}

function setRoleField(next: SubagentSessionOverrides, role: string, kind: OverrideKind, value: string | null): void {
  const existing = Object.hasOwn(next.profiles, role) ? { ...next.profiles[role] } : undefined;
  if (value === null) {
    if (!existing) return;
    delete existing[kind];
    next.profiles[role] = existing;
    pruneEmptyRoleOverride(next, role);
    return;
  }
  const entry = existing ?? {};
  if (kind === "model") entry.model = value; else entry.effort = value as SubagentEffort;
  next.profiles[role] = entry;
}

function updateSessionOverridesInPlace(
  next: SubagentSessionOverrides,
  kind: OverrideKind,
  scope: "default" | "role" | "all",
  role: string | undefined,
  value: string | null,
): void {
  if (scope === "default") { setDefaultField(next, kind, value); return; }
  if (scope === "role") { setRoleField(next, role!, kind, value); return; }
  setDefaultField(next, kind, null);
  for (const key of Object.keys(next.profiles)) setRoleField(next, key, kind, null);
}

function readConfiguredValue(
  kind: OverrideKind,
  scope: "default" | "role",
  role: string | undefined,
  reloaded: SubagentRuntimeSnapshot,
): string | undefined {
  if (scope === "default") return undefined;
  const profile = Object.hasOwn(reloaded.effective.subagents.profiles, role!)
    ? reloaded.effective.subagents.profiles[role!]
    : undefined;
  const card = reloaded.mounted.byName.get(role!);
  return kind === "model" ? card?.model ?? profile?.model : card?.effort ?? profile?.effort;
}

function buildEffectiveConfigNote(
  kind: OverrideKind,
  scope: "default" | "role" | "all",
  role: string | undefined,
  expectedValue: string | null,
  target: SubagentConfigTarget,
  reloaded: SubagentRuntimeSnapshot,
  env: NodeJS.ProcessEnv,
): string {
  if (scope === "all") return "";
  const cfgVal = readConfiguredValue(kind, scope, role, reloaded);
  const sharedName = basename(resolveSharedConfigPath(reloaded.teaHome, env));
  if (target === "shared" && expectedValue !== null && cfgVal !== expectedValue) {
    return ` (note: tea.local.json overrides this with "${cfgVal ?? "unset"}")`;
  }
  if (expectedValue === null && cfgVal) {
    const layerHint = target === "local" ? sharedName : "tea.local.json";
    return ` (note: ${layerHint} still sets "${cfgVal}")`;
  }
  return "";
}

async function applyOverrideChange(args: {
  cmd: SubagentOverrideCommandContext;
  kind: OverrideKind;
  scope: "default" | "role" | "all";
  role?: string;
  value: string | null;
  saveTarget?: SubagentConfigTarget;
  runtime: SubagentRuntimeSnapshot;
  overrides: SubagentSessionOverrides;
}): Promise<void> {
  const { cmd, kind, scope, role, value, saveTarget, runtime, overrides } = args;
  const next = cloneSessionOverrides(overrides);
  const label = scope === "all" ? "all subagent" : scope === "role" ? `@${role}` : "default subagent";

  if (saveTarget) {
    if (scope === "default") {
      cmd.ctx.ui.notify("Persistent default subagent models are now configured via /team (team.leader / team.worker / team.reviewer). Pass @<role> to save a per-card override.", "warning");
      return;
    }
    const saved = await persistSubagentConfigUpdate(runtime.teaHome, buildConfigUpdate(kind, scope, role, value), cmd.env, saveTarget);
    if (!saved.ok) {
      cmd.ctx.ui.notify(saved.error, "warning");
      return;
    }
    updateSessionOverridesInPlace(next, kind, scope, role, null);
    persistSessionSubagentOverrides(cmd.pi, cmd.ctx, next);
    const note = buildEffectiveConfigNote(kind, scope, role, value, saveTarget, cmd.loadRuntime(), cmd.env);
    const verb = value === null ? `Cleared ${label} ${kind}` : `Set ${label} ${kind} to ${value}`;
    cmd.ctx.ui.notify(`${verb} and saved to ${saved.configPath}.${note}`, "info");
    return;
  }

  updateSessionOverridesInPlace(next, kind, scope, role, value);
  persistSessionSubagentOverrides(cmd.pi, cmd.ctx, next);
  const verb = value === null ? `Cleared session ${label} ${kind} override` : `Set session ${label} ${kind} to ${value}`;
  cmd.ctx.ui.notify(`${verb} (applies to newly dispatched subagents in this session).`, "info");
}

async function choosePersistenceTarget(
  ctx: ExtensionContext, env: NodeJS.ProcessEnv,
  presetTarget: SubagentConfigTarget | undefined, signal?: AbortSignal,
): Promise<{ cancelled: true } | { cancelled: false; saveTarget?: SubagentConfigTarget }> {
  if (presetTarget) return { cancelled: false, saveTarget: presetTarget };
  const ui = ctx.ui as UiWithSelect;
  if (!ctx.hasUI || typeof ui.select !== "function") return { cancelled: false, saveTarget: undefined };
  return promptSubagentSaveTarget(ui, env, signal ?? ctx.signal);
}

async function applyInteractiveModelAndEffort(args: {
  cmd: SubagentOverrideCommandContext;
  role?: string;
  modelValue: string | null;
  effortValue?: SubagentEffort;
  saveTarget?: SubagentConfigTarget;
  runtime: SubagentRuntimeSnapshot;
  overrides: SubagentSessionOverrides;
}): Promise<void> {
  const { cmd, role, modelValue, effortValue, saveTarget, runtime, overrides } = args;
  if (effortValue === undefined) {
    await applyOverrideChange({ cmd, kind: "model", scope: role ? "role" : "default", role, value: modelValue, saveTarget, runtime, overrides });
    return;
  }
  const scope = role ? "role" : "default";
  const label = role ? `@${role}` : "default subagent";
  const next = cloneSessionOverrides(overrides);
  if (saveTarget) {
    if (!role) {
      cmd.ctx.ui.notify("Persistent team role models are configured via /team. Pass @<role> to save a per-card override.", "warning");
      return;
    }
    const saved = await persistSubagentModelAndEffort({
      teaHome: runtime.teaHome,
      env: cmd.env,
      target: saveTarget,
      role,
      modelValue,
      effortValue,
    });
    if (!saved.ok) {
      if (saved.modelSaved) {
        updateSessionOverridesInPlace(next, "model", scope, role, null);
        persistSessionSubagentOverrides(cmd.pi, cmd.ctx, next);
      }
      cmd.ctx.ui.notify(saved.error, "warning");
      return;
    }
    updateSessionOverridesInPlace(next, "model", scope, role, null);
    updateSessionOverridesInPlace(next, "effort", scope, role, null);
    persistSessionSubagentOverrides(cmd.pi, cmd.ctx, next);
    const note = buildEffectiveConfigNote("model", scope, role, modelValue, saveTarget, cmd.loadRuntime(), cmd.env);
    cmd.ctx.ui.notify(`Set ${label} model to ${modelValue} · effort: ${effortValue} and saved to ${saved.configPath}.${note}`, "info");
    return;
  }
  updateSessionOverridesInPlace(next, "model", scope, role, modelValue);
  updateSessionOverridesInPlace(next, "effort", scope, role, effortValue);
  persistSessionSubagentOverrides(cmd.pi, cmd.ctx, next);
  cmd.ctx.ui.notify(
    `Set session ${label} model to ${modelValue} · effort: ${effortValue} (applies to newly dispatched subagents in this session).`,
    "info",
  );
}

function isOverrideAborted(cmd: SubagentOverrideCommandContext, signal: AbortSignal | undefined): boolean {
  return Boolean(cmd.isStale?.() || signal?.aborted);
}

async function resolveModelPickerSaveChoice(args: {
  cmd: SubagentOverrideCommandContext;
  role?: string;
  presetSaveTarget?: SubagentConfigTarget;
  skipSavePrompt?: boolean;
  signal?: AbortSignal;
}): Promise<{ cancelled: true } | { cancelled: false; saveTarget?: SubagentConfigTarget }> {
  const { cmd, role, presetSaveTarget, skipSavePrompt, signal } = args;
  if (!role || skipSavePrompt) {
    return { cancelled: false, saveTarget: role ? presetSaveTarget : undefined };
  }
  return await choosePersistenceTarget(cmd.ctx, cmd.env, presetSaveTarget, signal);
}

async function runInteractiveModelPicker(args: {
  cmd: SubagentOverrideCommandContext;
  role?: string;
  presetSaveTarget?: SubagentConfigTarget;
  runtime: SubagentRuntimeSnapshot;
  overrides: SubagentSessionOverrides;
  title: string;
  clearLabel: string;
}): Promise<void> {
  const { cmd, role, presetSaveTarget, runtime, overrides, title, clearLabel } = args;
  const currentHead = describeEffectiveValue("model", role, runtime, overrides, cmd.ctx, cmd.env).split(" ")[0] ?? "";
  const currentEffort = describeEffectiveValue("effort", role, runtime, overrides, cmd.ctx, cmd.env).split(" ")[0];
  const signal = cmd.signal ?? cmd.ctx.signal;
  const picked = await pickSubagentModelWithEffortCascade({
    ctx: cmd.ctx, title, targetLabel: role ? `@${role}` : "default subagents",
    customGroups: runtime.effective.models.groups,
    currentModelRef: currentHead.includes("/") ? currentHead : undefined,
    currentEffort, clearLabel, allowTeaVirtualRoutes: true, signal, env: cmd.env,
  });
  if (isOverrideAborted(cmd, signal) || picked.kind === "cancel") return;
  if (picked.kind === "no_models") { cmd.ctx.ui.notify("No authenticated models available in model registry.", "warning"); return; }
  const targetChoice = await resolveModelPickerSaveChoice({
    cmd, role, presetSaveTarget, skipSavePrompt: picked.kind === "select" && picked.skipSavePrompt, signal,
  });
  if (targetChoice.cancelled || isOverrideAborted(cmd, signal)) return;
  await applyInteractiveModelAndEffort({
    cmd, role, modelValue: picked.kind === "clear" ? null : picked.modelRef,
    effortValue: picked.kind === "select" ? picked.effort : undefined,
    saveTarget: targetChoice.saveTarget, runtime, overrides,
  });
}

interface InteractiveEffortArgs {
  cmd: SubagentOverrideCommandContext; role?: string; presetSaveTarget?: SubagentConfigTarget;
  runtime: SubagentRuntimeSnapshot; overrides: SubagentSessionOverrides; clearLabel: string; current: string;
}

function hasConfiguredEffortOverride(role: string | undefined, runtime: SubagentRuntimeSnapshot, overrides: SubagentSessionOverrides): boolean {
  if (!role) return Boolean(overrides.defaultEffort);
  const roleSession = Object.hasOwn(overrides.profiles, role) ? overrides.profiles[role]?.effort : undefined;
  const roleCfg = Object.hasOwn(runtime.effective.subagents.profiles, role) ? runtime.effective.subagents.profiles[role]?.effort : undefined;
  return Boolean(roleSession ?? runtime.mounted.byName.get(role)?.effort ?? roleCfg);
}

async function runInteractiveEffortPicker(args: InteractiveEffortArgs): Promise<void> {
  const { cmd, role, presetSaveTarget, runtime, overrides, clearLabel, current } = args;
  const modelHead = describeEffectiveValue("model", role, runtime, overrides, cmd.ctx, cmd.env).split(" ")[0] ?? "";
  const card = role ? runtime.mounted.byName.get(role) : undefined;
  const targetLabel = role ? `@${role}` : "default subagents";
  const signal = cmd.signal ?? cmd.ctx.signal;
  const picked = await pickSubagentEffortOnly({
    ctx: cmd.ctx, targetLabel,
    currentModelRef: modelHead.includes("/") ? modelHead : undefined,
    currentEffort: current.split(" ")[0] ?? undefined,
    canClear: hasConfiguredEffortOverride(role, runtime, overrides),
    clearLabel, signal, env: cmd.env,
    routingRoutes: runtime.effective.routing?.routes,
    capability: card?.capability ?? runtime.effective.subagents.defaultCapability,
  });
  if (isOverrideAborted(cmd, signal) || picked.kind === "cancel") return;
  if (picked.kind === "unsupported") { cmd.ctx.ui.notify(`Selected model for ${targetLabel} does not support configurable reasoning effort.`, "info"); return; }
  const targetChoice = await choosePersistenceTarget(cmd.ctx, cmd.env, presetSaveTarget, signal);
  if (targetChoice.cancelled || isOverrideAborted(cmd, signal)) return;
  await applyOverrideChange({
    cmd, kind: "effort", scope: role ? "role" : "default", role,
    value: picked.kind === "select" ? picked.effort : null, saveTarget: targetChoice.saveTarget, runtime, overrides,
  });
}

async function runInteractivePicker(args: {
  cmd: SubagentOverrideCommandContext; kind: OverrideKind; role?: string;
  presetSaveTarget?: SubagentConfigTarget; runtime: SubagentRuntimeSnapshot; overrides: SubagentSessionOverrides;
}): Promise<void> {
  const { cmd, kind, role, presetSaveTarget, runtime, overrides } = args;
  const ui = cmd.ctx.ui as UiWithSelect;
  if (!cmd.ctx.hasUI || typeof ui.select !== "function") { cmd.ctx.ui.notify(formatStatusReport(kind, role, runtime, overrides, cmd.ctx, cmd.env), "info"); return; }
  const clearLabel = role ? `Reset @${role} ${kind} override` : `Reset default subagent ${kind} override`;
  const current = describeEffectiveValue(kind, role, runtime, overrides, cmd.ctx, cmd.env);
  if (kind === "model") {
    const title = role ? `Select ${kind} for @${role} (${current})` : `Select default subagent ${kind} (${current})`;
    await runInteractiveModelPicker({ cmd, role, presetSaveTarget, runtime, overrides, title, clearLabel });
    return;
  }
  await runInteractiveEffortPicker({ cmd, role, presetSaveTarget, runtime, overrides, clearLabel, current });
}

function validateAndCanonicalizeValue(
  kind: OverrideKind,
  rawValue: string,
  ctx: ExtensionContext,
  runtime: SubagentRuntimeSnapshot,
): { ok: true; value: string } | { ok: false; error: string } {
  if (kind === "model") {
    const resolved = resolveSubagentModel(rawValue, ctx.modelRegistry, runtime.effective.routing?.routes);
    return resolved.ok ? { ok: true, value: `${resolved.model.provider}/${resolved.model.id}` } : { ok: false, error: resolved.error };
  }
  const effort = normalizeEffortInput(rawValue);
  if (!effort) {
    return { ok: false, error: `Invalid subagent effort "${rawValue}". Expected one of: ${VALID_SUBAGENT_EFFORTS.join(", ")}.` };
  }
  return { ok: true, value: effort };
}

async function handleOverrideCommand(cmd: SubagentOverrideCommandContext, kind: OverrideKind): Promise<void> {
  const parsed = parseOverrideCommandArgs(cmd.rawArgs, kind);
  if (!parsed.ok) { cmd.ctx.ui.notify(parsed.error, "warning"); return; }

  const runtime = cmd.loadRuntime();
  const overrides = readSessionSubagentOverrides(cmd.ctx);
  if (parsed.role) {
    const roleErr = validateRoleForAction(parsed.role, parsed.action === "clear", runtime, overrides);
    if (roleErr) { cmd.ctx.ui.notify(roleErr, "warning"); return; }
  }
  if (parsed.action === "status") { cmd.ctx.ui.notify(formatStatusReport(kind, parsed.role, runtime, overrides, cmd.ctx, cmd.env), "info"); return; }
  if (parsed.action === "interactive") {
    await runInteractivePicker({ cmd, kind, role: parsed.role, presetSaveTarget: parsed.saveTarget, runtime, overrides });
    return;
  }
  if (parsed.action === "clear") {
    const scope = parsed.all ? "all" : parsed.role ? "role" : "default";
    await applyOverrideChange({ cmd, kind, scope, role: parsed.role, value: null, saveTarget: parsed.saveTarget, runtime, overrides });
    return;
  }
  const validated = validateAndCanonicalizeValue(kind, parsed.value, cmd.ctx, runtime);
  if (!validated.ok) { cmd.ctx.ui.notify(validated.error, "warning"); return; }
  await applyOverrideChange({
    cmd, kind, scope: parsed.role ? "role" : "default", role: parsed.role,
    value: validated.value, saveTarget: parsed.saveTarget, runtime, overrides,
  });
}

export { getSubagentEffortCompletions, getSubagentModelCompletions };

export async function executeSubagentOverrideCommand(args: {
  kind: OverrideKind; rawArgs: string; pi: ExtensionAPI; ctx: ExtensionContext; env: NodeJS.ProcessEnv;
  completionCache: SubagentCompletionCache; loadRuntime: (cwd: string) => SubagentRuntimeSnapshot;
  getEpoch?: () => number; setOverrideCancel?: (cancel: (() => void) | null, expected?: () => void) => void;
}): Promise<void> {
  const { kind, rawArgs, pi, ctx, env, completionCache, loadRuntime, getEpoch, setOverrideCancel } = args;
  const ac = new AbortController();
  const onCtxAbort = () => ac.abort();
  if (ctx.signal?.aborted) ac.abort();
  else ctx.signal?.addEventListener("abort", onCtxAbort, { once: true });
  const startEpoch = getEpoch?.();
  const cancel = () => ac.abort();
  setOverrideCancel?.(cancel);
  const isStale = () => ac.signal.aborted || (getEpoch !== undefined && getEpoch() !== startEpoch);
  try {
    await handleOverrideCommand({ pi, rawArgs, ctx, env, loadRuntime: () => loadRuntime(ctx.cwd), signal: ac.signal, isStale }, kind);
    if (!isStale()) refreshCompletionCache(completionCache, loadRuntime(ctx.cwd).mounted.agents, ctx.modelRegistry);
  } finally {
    ctx.signal?.removeEventListener("abort", onCtxAbort);
    setOverrideCancel?.(null, cancel);
  }
}
