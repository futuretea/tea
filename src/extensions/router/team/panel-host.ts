import { basename } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SubagentEffort, TeamRoleKey } from "../../../core/config-schema.js";
import { clearEffectiveConfigCache, resolveEffectiveConfigCached } from "../../../core/config/config-cache.js";
import { resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import {
  MAX_ADVISOR_MAX_CALLS_PER_TURN,
  MIN_ADVISOR_MAX_CALLS_PER_TURN,
  persistAdvisorConfig,
} from "../../../core/config/advisor/config.js";
import { persistPromptSuggestionConfig } from "../../../core/config/prompt-suggestion-config.js";
import { VIRTUAL_ROUTE_PROVIDER, isTeaVirtualRouteModel } from "../../../core/config/routing/config.js";
import { parseTeaRouteIdFromRef } from "../../../core/config/routing/team-config.js";
import {
  type TeamConfigTarget,
  persistTeamPlanHandoffDefault,
  persistTeamRoleUpdate,
} from "../../../core/config/routing/team-store.js";
import {
  type TuiMouseEventLike,
  type TuiMouseResultLike,
  resolvePositiveTerminalRows,
} from "../../../core/tui/action-hint.js";
import { renderTeamPanel } from "../../../core/tui/team/panel-render.js";
import {
  type TeamPanelAction,
  type TeamPanelBanner,
  type TeamPanelHitMap,
  type TeamPanelSnapshot,
  TeamPanelState,
} from "../../../core/tui/team/panel-state.js";
import type { FooterThemeAdapter } from "../../../core/tui/tui-primitives.js";
import { persistVoiceConfig } from "../../../core/tui/voice/config.js";
import { switchMainSessionModelProgrammatically } from "../../plan/plan-handoff.js";
import { isPlanExtensionEnabled, readSessionPlanState } from "../../plan/plan-state.js";
import { isInteractiveTuiMode } from "../../session/branch-state.js";
import { resolveSubagentModelEfforts } from "../../subagent/subagent-model-cascade.js";
import {
  createModelRegistryRefresher,
  listAuthenticatedPickerModels,
  openGroupedModelPicker,
} from "../../tui/model-picker-host.js";
import {
  readSessionAdvisorOverride,
  resolveEffectiveAdvisorState,
  syncAdvisorUiStatus,
  updateSessionAdvisorOverride,
} from "../advisor/state.js";
import {
  TEAM_ROLE_SHORT_LABELS,
  buildTeamPanelSnapshot,
  formatTeamSaveTargetLabel,
  resolveTeamConfigFilePath,
} from "./panel-snapshot.js";
import { handleTeamProfileAction, syncDefaultTeamLeaderSettings } from "./profile-actions.js";
import { handleDeleteRouteAction, handleRouteEditorAction } from "./route-editor-host.js";

export { buildTeamPanelSnapshot };

const ADVISOR_CONTEXT_PRESETS: readonly number[] = [16_000, 32_000, 48_000, 64_000, 96_000, 128_000];

interface TeamPanelTuiLike {
  requestRender(): void;
  readonly terminal?: { readonly rows?: number };
}

class TeaTeamPanel {
  focused = false;
  readonly capturesViewportInput = true;
  readonly state: TeamPanelState;
  private readonly tui: TeamPanelTuiLike;
  private readonly theme: FooterThemeAdapter;
  private readonly onDone: () => void;
  private readonly onLiveAction: (action: TeamPanelAction) => void;
  private lastHitMap: TeamPanelHitMap | null = null;
  private closed = false;

  constructor(
    initial: TeamPanelSnapshot,
    tui: TeamPanelTuiLike,
    theme: FooterThemeAdapter,
    onDone: () => void,
    onLiveAction: (action: TeamPanelAction) => void,
  ) {
    this.state = new TeamPanelState(initial);
    this.tui = tui;
    this.theme = theme;
    this.onDone = onDone;
    this.onLiveAction = onLiveAction;
  }

  refreshSnapshot(next: TeamPanelSnapshot, banner?: TeamPanelBanner): void {
    if (this.closed) return;
    this.state.updateSnapshot(next, banner);
    this.tui.requestRender();
  }

  handleInput(data: string): void {
    if (this.closed) return;
    const action = this.state.handleInput(data);
    if (action) {
      if (action.kind === "close") { this.forceClose(); return; }
      this.onLiveAction(action);
      return;
    }
    this.tui.requestRender();
  }

  handleMouse(event: TuiMouseEventLike): TuiMouseResultLike | undefined {
    if (this.closed) return undefined;
    const outcome = this.state.handleMouse(event, this.lastHitMap);
    if (outcome.action) {
      if (outcome.action.kind === "close") this.forceClose();
      else this.onLiveAction(outcome.action);
      return outcome.result;
    }
    if (outcome.render) this.tui.requestRender();
    return outcome.result;
  }

  render(width: number): string[] {
    const terminalRows = resolvePositiveTerminalRows(this.tui.terminal?.rows, process.stdout.rows);
    return renderTeamPanel(this.state, width, this.theme, {
      terminalRows,
      onHitMap: (map) => { this.lastHitMap = map; },
    });
  }

  invalidate(): void {}

  dispose(): void {
    this.closed = true;
  }

  forceClose(): void {
    if (this.closed) return;
    this.closed = true;
    this.onDone();
  }
}

function isPlanSwitchedToWorker(ctx: ExtensionContext, env: NodeJS.ProcessEnv): boolean {
  try {
    return Boolean(ctx.cwd && isPlanExtensionEnabled(ctx.cwd, env) && readSessionPlanState(ctx).switchedToWorker);
  } catch {
    return false;
  }
}

async function syncLeaderRuntimeAndSettings(args: {
  readonly pi: ExtensionAPI;
  readonly ctx: ExtensionContext;
  readonly env: NodeJS.ProcessEnv;
  readonly modelRef: string;
  readonly effort?: SubagentEffort;
  readonly syncGlobalSettings: boolean;
}): Promise<{ readonly suffix: string; readonly warning?: string }> {
  const { pi, ctx, env, modelRef, effort, syncGlobalSettings } = args;
  const slashIdx = modelRef.indexOf("/");
  if (slashIdx <= 0 || slashIdx >= modelRef.length - 1) return { suffix: "" };
  const provider = modelRef.slice(0, slashIdx).trim();
  const id = modelRef.slice(slashIdx + 1).trim();
  const isRoute = Boolean(parseTeaRouteIdFromRef(modelRef));
  const warning = syncGlobalSettings
    ? await syncDefaultTeamLeaderSettings(resolveTeaHome(env), { model: modelRef, ...(effort ? { effort } : {}) })
    : undefined;
  if (isPlanSwitchedToWorker(ctx, env)) {
    return { suffix: " (saved; will apply after /plan exit)", ...(warning ? { warning } : {}) };
  }
  const model = ctx.modelRegistry?.find?.(provider, id);
  if (model) {
    await switchMainSessionModelProgrammatically(pi, model, isRoute ? undefined : effort);
  }
  return { suffix: "", ...(warning ? { warning } : {}) };
}

async function clearPickedRoleModel(args: {
  pi: ExtensionAPI; ctx: ExtensionContext; env: NodeJS.ProcessEnv;
  role: TeamRoleKey; profileId?: string; saveTarget: TeamConfigTarget; targetPath: string;
  isCurrent: () => boolean; refreshPanel: (banner?: TeamPanelBanner) => void;
}): Promise<void> {
  const { pi, ctx, env, role, profileId, saveTarget, targetPath, isCurrent, refreshPanel } = args;
  const res = await persistTeamRoleUpdate(targetPath, saveTarget, role, null, profileId);
  if (!isCurrent()) return;
  if (!res.ok) { refreshPanel({ level: "error", text: res.error }); return; }
  if (role === "advisor" && readSessionAdvisorOverride(ctx)) updateSessionAdvisorOverride(pi, ctx, { reset: true });
  clearEffectiveConfigCache();
  syncAdvisorUiStatus(ctx, resolveEffectiveAdvisorState(ctx, env));
  refreshPanel({ level: "info", text: `Cleared ${TEAM_ROLE_SHORT_LABELS[role]} in ${basename(res.configPath)}.` });
}

function resolvePickedEffortForModel(
  picked: Extract<Awaited<ReturnType<typeof openGroupedModelPicker>>, { readonly kind: "select" }>,
  priorEffort?: SubagentEffort,
): SubagentEffort | undefined {
  if (isTeaVirtualRouteModel(picked.item.raw)) return undefined;
  const candidate = picked.effortHandled ? picked.effort : priorEffort;
  const valid = resolveSubagentModelEfforts(picked.item.raw);
  return candidate && valid.length > 1 && valid.includes(candidate) ? candidate : undefined;
}

async function commitRoleModelPick(args: {
  pi: ExtensionAPI; ctx: ExtensionContext; env: NodeJS.ProcessEnv;
  role: TeamRoleKey; profileId?: string; syncGlobalSettings: boolean; saveTarget: TeamConfigTarget; targetPath: string;
  picked: Exclude<Awaited<ReturnType<typeof openGroupedModelPicker>>, { readonly kind: "cancel" }>;
  priorEffort?: SubagentEffort; isCurrent: () => boolean; refreshPanel: (banner?: TeamPanelBanner) => void;
}): Promise<void> {
  const { pi, ctx, env, role, profileId, syncGlobalSettings, saveTarget, targetPath, picked, priorEffort, isCurrent, refreshPanel } = args;
  if (picked.kind === "clear") {
    await clearPickedRoleModel({ pi, ctx, env, role, profileId, saveTarget, targetPath, isCurrent, refreshPanel });
    return;
  }
  const effort = resolvePickedEffortForModel(picked, priorEffort);
  const saved = await persistTeamRoleUpdate(targetPath, saveTarget, role, { model: picked.item.ref, ...(effort ? { effort } : {}) }, profileId);
  if (!isCurrent()) return;
  if (!saved.ok) { refreshPanel({ level: "error", text: saved.error }); return; }

  let extraNote = "";
  let syncWarning: string | undefined;
  if (role === "leader") {
    const sync = await syncLeaderRuntimeAndSettings({ pi, ctx, env, modelRef: picked.item.ref, effort, syncGlobalSettings });
    extraNote = sync.suffix;
    syncWarning = sync.warning;
  } else if (role === "advisor" && readSessionAdvisorOverride(ctx)) {
    updateSessionAdvisorOverride(pi, ctx, { reset: true });
  }
  clearEffectiveConfigCache();
  syncAdvisorUiStatus(ctx, resolveEffectiveAdvisorState(ctx, env));
  refreshPanel({
    level: syncWarning ? "warning" : "info",
    text: syncWarning
      ? `Set ${TEAM_ROLE_SHORT_LABELS[role]} → ${picked.item.ref}${effort ? ` · ${effort}` : ""} (${basename(saved.configPath)}), but ${syncWarning}.`
      : `Set ${TEAM_ROLE_SHORT_LABELS[role]} → ${picked.item.ref}${effort ? ` · ${effort}` : ""} (${basename(saved.configPath)})${extraNote}.`,
  });
}

async function handlePickRoleModel(args: {
  pi: ExtensionAPI; ctx: ExtensionContext; env: NodeJS.ProcessEnv;
  role: TeamRoleKey; saveTarget: TeamConfigTarget; state: TeamPanelState;
  signal: AbortSignal; isCurrent: () => boolean; refreshPanel: (banner?: TeamPanelBanner) => void;
}): Promise<void> {
  const { pi, ctx, env, role, saveTarget, state, signal, isCurrent, refreshPanel } = args;
  const teaHome = resolveTeaHome(env);
  const row = state.snapshot.rows.find((r) => r.role === role);
  const listOpts = { excludeVirtual: true, allowTeaVirtualRoutes: true };
  const models = listAuthenticatedPickerModels(ctx.modelRegistry, listOpts);
  if (models.length === 0) {
    refreshPanel({ level: "warning", text: "No authenticated models available. Run /login to connect a provider." });
    return;
  }
  const customGroups = resolveEffectiveConfigCached(teaHome, ctx.cwd || process.cwd(), env).effective.models.groups;
  const hasRoutes = models.some((m) => isTeaVirtualRouteModel(m.raw));
  const groups = hasRoutes ? [{ name: "Smart Routes", models: [`${VIRTUAL_ROUTE_PROVIDER}/*`] }, ...customGroups] : customGroups;
  const clearLabel = role === "leader" ? "(clear team.leader — use settings.json default)" : `(inherit default for ${TEAM_ROLE_SHORT_LABELS[role]})`;

  const picked = await openGroupedModelPicker({
    ctx, title: `Select Model or Smart Route for ${TEAM_ROLE_SHORT_LABELS[role]}`, models, customGroups: groups,
    currentModelRef: row?.modelRef, allowClear: role !== "leader" || Boolean(row?.isExplicit), clearLabel, signal,
    onRefresh: createModelRegistryRefresher(ctx.modelRegistry, env, listOpts),
    effort: {
      initialEffort: row?.isRoute ? undefined : row?.effort, optional: true,
      resolveEfforts: (item) => (isTeaVirtualRouteModel(item.raw) ? ["off"] : resolveSubagentModelEfforts(item.raw)),
      fixedReason: (item) => (isTeaVirtualRouteModel(item.raw) ? "managed by route" : undefined),
    },
    env,
  });
  if (!isCurrent() || signal.aborted || picked.kind === "cancel") return;
  await commitRoleModelPick({
    pi, ctx, env, role,
    profileId: state.snapshot.activeTeamProfileId,
    syncGlobalSettings: state.snapshot.activeTeamIsDefault,
    saveTarget, targetPath: resolveTeamConfigFilePath(teaHome, env, saveTarget),
    picked, priorEffort: row?.effort, isCurrent, refreshPanel,
  });
}

async function handleStepRoleEffort(args: {
  pi: ExtensionAPI; ctx: ExtensionContext; env: NodeJS.ProcessEnv;
  role: TeamRoleKey; delta: -1 | 1; saveTarget: TeamConfigTarget; state: TeamPanelState;
  isCurrent: () => boolean; refreshPanel: (banner?: TeamPanelBanner) => void;
}): Promise<void> {
  const { pi, ctx, env, role, delta, saveTarget, state, isCurrent, refreshPanel } = args;
  const row = state.snapshot.rows.find((r) => r.role === role);
  if (!row?.modelRef) {
    refreshPanel({ level: "info", text: `Pick a model for ${TEAM_ROLE_SHORT_LABELS[role]} first (press Enter).` });
    return;
  }
  if (row.availableEfforts.length <= 1) {
    refreshPanel({ level: "info", text: `${row.modelRef} does not support adjustable reasoning effort.` });
    return;
  }
  const idx = row.effort ? row.availableEfforts.indexOf(row.effort) : -1;
  const nextEffort = idx < 0
    ? (delta > 0 ? row.availableEfforts[0]! : row.availableEfforts[row.availableEfforts.length - 1]!)
    : row.availableEfforts[(idx + delta + row.availableEfforts.length) % row.availableEfforts.length]!;

  const teaHome = resolveTeaHome(env);
  const targetPath = resolveTeamConfigFilePath(teaHome, env, saveTarget);
  const saved = await persistTeamRoleUpdate(
    targetPath, saveTarget, role, { model: row.modelRef, effort: nextEffort }, state.snapshot.activeTeamProfileId,
  );
  if (!isCurrent()) return;
  if (!saved.ok) { refreshPanel({ level: "error", text: saved.error }); return; }

  let syncWarning: string | undefined;
  if (role === "leader") {
    syncWarning = (await syncLeaderRuntimeAndSettings({
      pi, ctx, env, modelRef: row.modelRef, effort: nextEffort, syncGlobalSettings: state.snapshot.activeTeamIsDefault,
    })).warning;
  } else if (role === "advisor" && readSessionAdvisorOverride(ctx)) {
    updateSessionAdvisorOverride(pi, ctx, { reset: true });
  }
  clearEffectiveConfigCache();
  syncAdvisorUiStatus(ctx, resolveEffectiveAdvisorState(ctx, env));
  refreshPanel({
    level: syncWarning ? "warning" : "info",
    text: syncWarning
      ? `${TEAM_ROLE_SHORT_LABELS[role]} effort → ${nextEffort} (${basename(saved.configPath)}), but ${syncWarning}.`
      : `${TEAM_ROLE_SHORT_LABELS[role]} effort → ${nextEffort} (${basename(saved.configPath)}).`,
  });
}

async function handleUtilityOverrideAction(args: {
  ctx: ExtensionContext; env: NodeJS.ProcessEnv; saveTarget: TeamConfigTarget; targetPath: string;
  utility: "promptSuggestion" | "voicePolish"; clearOnly: boolean; state: TeamPanelState;
  signal: AbortSignal; isCurrent: () => boolean; refreshPanel: (banner?: TeamPanelBanner) => void;
}): Promise<void> {
  const { ctx, env, saveTarget, targetPath, utility, clearOnly, state, signal, isCurrent, refreshPanel } = args;
  const label = utility === "promptSuggestion" ? "Prompt Suggestion Override" : "Voice Polish Override";
  let nextModel: string | null = null;
  if (!clearOnly) {
    const models = listAuthenticatedPickerModels(ctx.modelRegistry, { excludeVirtual: true });
    if (models.length === 0) { refreshPanel({ level: "warning", text: "No authenticated physical models available." }); return; }
    const currentRef = utility === "promptSuggestion" ? state.snapshot.promptSuggestionModel : state.snapshot.voicePolishModel;
    const teaHome = resolveTeaHome(env);
    const picked = await openGroupedModelPicker({
      ctx, title: `Select ${label}`, models,
      customGroups: resolveEffectiveConfigCached(teaHome, ctx.cwd || process.cwd(), env).effective.models.groups,
      currentModelRef: currentRef, allowClear: true, clearLabel: "(inherit Team Fast)", signal,
      onRefresh: createModelRegistryRefresher(ctx.modelRegistry, env, { excludeVirtual: true }), env,
    });
    if (!isCurrent() || signal.aborted || picked.kind === "cancel") return;
    nextModel = picked.kind === "clear" ? null : picked.item.ref;
  }
  const res = utility === "promptSuggestion"
    ? await persistPromptSuggestionConfig(targetPath, saveTarget, { model: nextModel })
    : await persistVoiceConfig(targetPath, { polishModel: nextModel });
  if (!isCurrent()) return;
  if (!res.ok) { refreshPanel({ level: "error", text: res.error }); return; }
  clearEffectiveConfigCache();
  refreshPanel({ level: "info", text: `${label} → ${nextModel ?? "inherit Team Fast"} (${basename(res.configPath)}).` });
}

async function handleAdvisorSettingAction(args: {
  pi: ExtensionAPI; ctx: ExtensionContext; env: NodeJS.ProcessEnv; saveTarget: TeamConfigTarget; targetPath: string;
  action: Extract<TeamPanelAction, { readonly kind: "toggle_advisor" | "step_advisor_max_calls" | "step_advisor_max_context" }>;
  state: TeamPanelState; isCurrent: () => boolean; refreshPanel: (banner?: TeamPanelBanner) => void;
}): Promise<void> {
  const { pi, ctx, env, saveTarget, targetPath, action, state, isCurrent, refreshPanel } = args;
  let update: { enabled?: boolean; maxCallsPerTurn?: number; maxContextChars?: number };
  let summary: string;
  if (action.kind === "toggle_advisor") {
    const nextEnabled = !state.snapshot.advisorEnabled;
    update = { enabled: nextEnabled };
    summary = `Advisor auto-gate ${nextEnabled ? "enabled" : "disabled"}`;
  } else if (action.kind === "step_advisor_max_calls") {
    const next = Math.max(MIN_ADVISOR_MAX_CALLS_PER_TURN, Math.min(MAX_ADVISOR_MAX_CALLS_PER_TURN, state.snapshot.advisorMaxCalls + action.delta));
    update = { maxCallsPerTurn: next };
    summary = `Advisor calls/turn → ${next}`;
  } else {
    const curIdx = ADVISOR_CONTEXT_PRESETS.findIndex((v) => v >= state.snapshot.advisorMaxContext);
    const next = ADVISOR_CONTEXT_PRESETS[((curIdx >= 0 ? curIdx : 2) + action.delta + ADVISOR_CONTEXT_PRESETS.length) % ADVISOR_CONTEXT_PRESETS.length]!;
    update = { maxContextChars: next };
    summary = `Advisor context cap → ${Math.round(next / 1000)}k chars`;
  }
  const res = await persistAdvisorConfig(targetPath, saveTarget, update);
  if (!isCurrent()) return;
  if (!res.ok) { refreshPanel({ level: "error", text: res.error }); return; }
  if (update.enabled !== undefined) updateSessionAdvisorOverride(pi, ctx, { enabled: update.enabled });
  clearEffectiveConfigCache();
  if (update.enabled !== undefined) syncAdvisorUiStatus(ctx, resolveEffectiveAdvisorState(ctx, env));
  refreshPanel({ level: "info", text: `${summary} (${basename(res.configPath)}).` });
}

async function handleAdvancedOrToggleAction(args: {
  pi: ExtensionAPI; ctx: ExtensionContext; env: NodeJS.ProcessEnv;
  action: TeamPanelAction; saveTarget: TeamConfigTarget; state: TeamPanelState;
  signal: AbortSignal; isCurrent: () => boolean; refreshPanel: (banner?: TeamPanelBanner) => void;
}): Promise<void> {
  const { pi, ctx, env, action, saveTarget, state, signal, isCurrent, refreshPanel } = args;
  const targetPath = resolveTeamConfigFilePath(resolveTeaHome(env), env, saveTarget);

  if (action.kind === "clear_role") {
    const res = await persistTeamRoleUpdate(targetPath, saveTarget, action.role, null, state.snapshot.activeTeamProfileId);
    if (!isCurrent()) return;
    if (!res.ok) { refreshPanel({ level: "error", text: res.error }); return; }
    if (action.role === "advisor" && readSessionAdvisorOverride(ctx)) updateSessionAdvisorOverride(pi, ctx, { reset: true });
    clearEffectiveConfigCache();
    syncAdvisorUiStatus(ctx, resolveEffectiveAdvisorState(ctx, env));
    refreshPanel({ level: "info", text: `Cleared ${TEAM_ROLE_SHORT_LABELS[action.role]} (${basename(res.configPath)}).` });
    return;
  }
  if (action.kind === "toggle_advisor" || action.kind === "step_advisor_max_calls" || action.kind === "step_advisor_max_context") {
    await handleAdvisorSettingAction({ pi, ctx, env, saveTarget, targetPath, action, state, isCurrent, refreshPanel });
    return;
  }
  if (action.kind === "toggle_plan_handoff") {
    const nextMode = state.snapshot.planHandoff === "compact" ? "keep" : "compact";
    const res = await persistTeamPlanHandoffDefault(targetPath, saveTarget, nextMode, state.snapshot.activeTeamProfileId);
    if (!isCurrent()) return;
    if (!res.ok) { refreshPanel({ level: "error", text: res.error }); return; }
    clearEffectiveConfigCache();
    refreshPanel({ level: "info", text: `/plan approve handoff default → ${nextMode} (${basename(res.configPath)}).` });
    return;
  }
  if (action.kind === "clear_utility_model" || action.kind === "pick_utility_model") {
    await handleUtilityOverrideAction({
      ctx, env, saveTarget, targetPath, utility: action.utility, clearOnly: action.kind === "clear_utility_model",
      state, signal, isCurrent, refreshPanel,
    });
  }
}

async function executeTeamPanelAsyncAction(args: {
  pi: ExtensionAPI; ctx: ExtensionContext; env: NodeJS.ProcessEnv; saveTarget: TeamConfigTarget;
  state: TeamPanelState; action: TeamPanelAction; signal: AbortSignal;
  isCurrent: () => boolean; refreshPanel: (banner?: TeamPanelBanner) => void;
  onProfilesChanged?: () => void;
}): Promise<void> {
  const { pi, ctx, env, saveTarget, state, action, signal, isCurrent, refreshPanel, onProfilesChanged } = args;
  if (
    action.kind === "use_profile" ||
    action.kind === "reset_session_team" ||
    action.kind === "set_default_profile" ||
    action.kind === "delete_profile" ||
    action.kind === "profile_save" ||
    action.kind === "profile_cancel"
  ) {
    await handleTeamProfileAction({ pi, ctx, env, saveTarget, state, isCurrent, refreshPanel, onProfilesChanged }, action);
    return;
  }
  if (action.kind === "route_pick_model" || action.kind === "route_step_effort" || action.kind === "route_save" || action.kind === "route_cancel") {
    await handleRouteEditorAction({ pi, ctx, env, saveTarget, state, signal, isCurrent, refreshPanel }, action);
    return;
  }
  if (action.kind === "delete_route") {
    await handleDeleteRouteAction({ pi, ctx, env, saveTarget, state, signal, isCurrent, refreshPanel }, action.routeId);
    return;
  }
  if (action.kind === "pick_role_model") {
    await handlePickRoleModel({ pi, ctx, env, role: action.role, saveTarget, state, signal, isCurrent, refreshPanel });
    return;
  }
  if (action.kind === "step_role_effort") {
    await handleStepRoleEffort({ pi, ctx, env, role: action.role, delta: action.delta, saveTarget, state, isCurrent, refreshPanel });
    return;
  }
  await handleAdvancedOrToggleAction({ pi, ctx, env, action, saveTarget, state, signal, isCurrent, refreshPanel });
}

function createTeamPanelDispatcher(args: {
  pi: ExtensionAPI; ctx: ExtensionContext; env: NodeJS.ProcessEnv;
  getPanel: () => TeaTeamPanel | null;
  getSaveTarget: () => TeamConfigTarget;
  toggleSaveTarget: () => TeamConfigTarget;
  modalAbortRef: { current: AbortController | null };
  isCurrent: () => boolean;
  refreshPanel: (banner?: TeamPanelBanner) => void;
  onProfilesChanged?: () => void;
}): (action: TeamPanelAction) => void {
  let busy = false;
  return (action) => {
    const panel = args.getPanel();
    if (!args.isCurrent() || !panel || busy) return;
    if (action.kind === "toggle_save_target") {
      const next = args.toggleSaveTarget();
      args.refreshPanel({ level: "info", text: `Save target switched to ${formatTeamSaveTargetLabel(resolveTeaHome(args.env), args.env, next)}.` });
      return;
    }
    busy = true;
    const ac = new AbortController();
    args.modalAbortRef.current = ac;
    void executeTeamPanelAsyncAction({
      pi: args.pi, ctx: args.ctx, env: args.env, saveTarget: args.getSaveTarget(),
      state: panel.state, action, signal: ac.signal, isCurrent: args.isCurrent, refreshPanel: args.refreshPanel,
      onProfilesChanged: args.onProfilesChanged,
    })
      .catch((err) => {
        if (!ac.signal.aborted && args.isCurrent()) {
          args.refreshPanel({ level: "error", text: err instanceof Error ? err.message : String(err) });
        }
      })
      .finally(() => {
        if (args.modalAbortRef.current === ac) args.modalAbortRef.current = null;
        busy = false;
      });
  };
}

export async function openTeamPanel(params: {
  readonly pi: ExtensionAPI;
  readonly ctx: ExtensionContext;
  readonly env: NodeJS.ProcessEnv;
  readonly getEpoch: () => number;
  readonly setActiveCloser: (closer: (() => void) | null) => void;
  readonly clearActiveCloser: (closer: () => void) => void;
  readonly onProfilesChanged?: () => void;
  readonly signal?: AbortSignal;
}): Promise<void> {
  const { pi, ctx, env, getEpoch, setActiveCloser, clearActiveCloser, onProfilesChanged, signal } = params;
  if (!isInteractiveTuiMode(ctx) || typeof ctx.ui?.custom !== "function" || signal?.aborted) return;

  const startEpoch = getEpoch();
  let saveTarget: TeamConfigTarget = "local";
  let closed = false;
  const modalAbortRef: { current: AbortController | null } = { current: null };
  let panelRef: TeaTeamPanel | null = null;
  let myCloser: (() => void) | null = null;
  const isCurrent = () => !closed && getEpoch() === startEpoch && !signal?.aborted;
  const refreshPanel = (banner?: TeamPanelBanner) => {
    if (isCurrent() && panelRef) panelRef.refreshSnapshot(buildTeamPanelSnapshot({ ctx, env, saveTarget }), banner);
  };
  const dispatchAction = createTeamPanelDispatcher({
    pi, ctx, env, getPanel: () => panelRef, getSaveTarget: () => saveTarget,
    toggleSaveTarget: () => { saveTarget = saveTarget === "local" ? "shared" : "local"; return saveTarget; },
    modalAbortRef, isCurrent, refreshPanel, onProfilesChanged,
  });

  const onAbort = () => { modalAbortRef.current?.abort(); panelRef?.forceClose(); };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const initial = buildTeamPanelSnapshot({ ctx, env, saveTarget });
    await ctx.ui.custom<void>((tui, theme, _kb, done) => {
      const panel = new TeaTeamPanel(initial, tui, theme as FooterThemeAdapter, done, dispatchAction);
      panelRef = panel;
      myCloser = () => { modalAbortRef.current?.abort(); panel.forceClose(); };
      setActiveCloser(myCloser);
      if (signal?.aborted) panel.forceClose();
      return panel;
    });
  } finally {
    closed = true;
    modalAbortRef.current?.abort();
    modalAbortRef.current = null;
    signal?.removeEventListener("abort", onAbort);
    if (myCloser) clearActiveCloser(myCloser);
    (panelRef as TeaTeamPanel | null)?.dispose();
    panelRef = null;
  }
}
