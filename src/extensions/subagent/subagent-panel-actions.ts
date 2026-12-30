import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import type { SubagentEffort } from "../../core/config-schema.js";
import {
  type SubagentConfigTarget,
  persistSubagentConfigUpdate,
} from "../../core/subagent/config-store.js";
import type {
  DashboardAgentItem,
  SubagentDashboardAction,
  SubagentDashboardData,
} from "../../core/subagent/panel-state.js";
import type { BackgroundSubagentManager } from "./background-manager.js";
import type { ForegroundSubagentTracker } from "./foreground-tracker.js";
import {
  buildSubagentConfigPatch,
  loadModelGroupsSafe,
  persistSubagentModelAndEffort,
  pickSubagentEffortOnly,
  pickSubagentModelWithEffortCascade,
  promptSubagentSaveTarget,
} from "./subagent-model-cascade.js";
import {
  cloneSessionOverrides,
  createEmptySessionOverrides,
  isForbiddenRoleKey,
  persistSessionSubagentOverrides,
  pruneEmptyRoleOverride,
  readSessionSubagentOverrides,
} from "./subagent-overrides.js";
import {
  type InputUiLike,
  createUnifiedSubagentSteerer,
  promptAndSteerSubagentInPlace,
  sanitizeSteerError,
} from "./subagent-steer.js";

const CLEAR_OVERRIDE_LABEL = "(clear override — inherit default)";

interface SelectUiLike {
  select?: (title: string, options: string[], opts?: { signal?: AbortSignal }) => Promise<string | undefined>;
}

export interface SubagentDashboardPanelHandle {
  readonly state: {
    readonly snapshot: {
      readonly data: {
        readonly agents: ReadonlyArray<DashboardAgentItem>;
      };
    };
  };
  refreshData(next: SubagentDashboardData): void;
  closeWithAction(action: SubagentDashboardAction): void;
  setModalPaused?(paused: boolean): void;
}

function updateSessionOverrideField(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  kind: "model" | "effort",
  role: string | undefined,
  value: string | null,
): void {
  if (role && isForbiddenRoleKey(role)) return;
  const next = cloneSessionOverrides(readSessionSubagentOverrides(ctx));
  if (role) {
    const existing = Object.hasOwn(next.profiles, role) ? next.profiles[role] : undefined;
    const roleEntry = { ...(existing ?? {}) };
    if (value === null) delete roleEntry[kind];
    else if (kind === "model") roleEntry.model = value;
    else roleEntry.effort = value as SubagentEffort;
    next.profiles[role] = roleEntry;
    pruneEmptyRoleOverride(next, role);
  } else if (kind === "model") {
    if (value === null) delete next.defaultModel;
    else next.defaultModel = value;
  } else if (value === null) {
    delete next.defaultEffort;
  } else {
    next.defaultEffort = value as SubagentEffort;
  }
  persistSessionSubagentOverrides(pi, ctx, next);
}

function applyEffortCycle(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  role: string | undefined,
  nextEffort: SubagentEffort | "clear",
): void {
  if (role && isForbiddenRoleKey(role)) return;
  updateSessionOverrideField(pi, ctx, "effort", role, nextEffort === "clear" ? null : nextEffort);
  const target = role ? `@${role}` : "default";
  ctx.ui.notify(
    nextEffort === "clear" ? `Cleared session effort override for ${target}.` : `Set session effort for ${target} to ${nextEffort}.`,
    "info",
  );
}

async function commitDashboardOverrideSelection(params: {
  pi: ExtensionAPI; ctx: ExtensionContext; env: NodeJS.ProcessEnv;
  kind: "model" | "effort"; role: string | undefined; value: string | null; saveTarget?: SubagentConfigTarget;
  panel: SubagentDashboardPanelHandle; loadData: () => SubagentDashboardData; isCurrent: () => boolean;
}): Promise<void> {
  const { pi, ctx, env, kind, role, value, saveTarget, panel, loadData, isCurrent } = params;
  const targetLabel = role ? `@${role}` : "default";
  if (saveTarget && role) {
    const saved = await persistSubagentConfigUpdate(resolveTeaHome(env), buildSubagentConfigPatch(kind, role, value), env, saveTarget);
    if (!isCurrent()) return;
    if (!saved.ok) {
      ctx.ui?.notify?.(saved.error, "warning");
      return;
    }
    updateSessionOverrideField(pi, ctx, kind, role, null);
    const verb = value === null ? `Cleared ${targetLabel} ${kind}` : `Set ${targetLabel} ${kind} to ${value}`;
    ctx.ui?.notify?.(`${verb} and saved to ${saved.configPath}.`, "info");
    panel.refreshData(loadData());
    return;
  }
  updateSessionOverrideField(pi, ctx, kind, role, value);
  const verb = value === null ? `Cleared session ${kind} override for ${targetLabel}.` : `Set session ${kind} for ${targetLabel} to ${value}.`;
  ctx.ui?.notify?.(verb, "info");
  panel.refreshData(loadData());
}

async function commitDashboardModelAndEffort(params: {
  pi: ExtensionAPI; ctx: ExtensionContext; env: NodeJS.ProcessEnv;
  role: string | undefined; modelValue: string | null; effortValue?: SubagentEffort; saveTarget?: SubagentConfigTarget;
  panel: SubagentDashboardPanelHandle; loadData: () => SubagentDashboardData; isCurrent: () => boolean;
}): Promise<void> {
  const { pi, ctx, env, role, modelValue, effortValue, saveTarget, panel, loadData, isCurrent } = params;
  const targetLabel = role ? `@${role}` : "default";
  const effortSuffix = effortValue ? ` · effort: ${effortValue}` : "";
  if (saveTarget && role) {
    const saved = await persistSubagentModelAndEffort({
      teaHome: resolveTeaHome(env), env, target: saveTarget, role, modelValue, effortValue,
    });
    if (!isCurrent()) return;
    if (!saved.ok) {
      if (saved.modelSaved) {
        updateSessionOverrideField(pi, ctx, "model", role, null);
        panel.refreshData(loadData());
      }
      ctx.ui?.notify?.(saved.error, "warning");
      return;
    }
    updateSessionOverrideField(pi, ctx, "model", role, null);
    if (effortValue !== undefined) updateSessionOverrideField(pi, ctx, "effort", role, null);
    const verb = modelValue === null ? `Cleared ${targetLabel} model` : `Set ${targetLabel} model to ${modelValue}${effortSuffix}`;
    ctx.ui?.notify?.(`${verb} and saved to ${saved.configPath}.`, "info");
    panel.refreshData(loadData());
    return;
  }
  updateSessionOverrideField(pi, ctx, "model", role, modelValue);
  if (effortValue !== undefined) updateSessionOverrideField(pi, ctx, "effort", role, effortValue);
  const verb = modelValue === null
    ? `Cleared session model override for ${targetLabel}.`
    : `Set session model for ${targetLabel} to ${modelValue}${effortSuffix}.`;
  ctx.ui?.notify?.(verb, "info");
  panel.refreshData(loadData());
}

async function selectSubagentModelInPlace(params: {
  pi: ExtensionAPI; ctx: ExtensionContext; env: NodeJS.ProcessEnv;
  role: string | undefined; target: string;
  panel: SubagentDashboardPanelHandle; loadData: () => SubagentDashboardData;
  signal: AbortSignal; isCurrent: () => boolean;
}): Promise<void> {
  const { pi, ctx, env, role, target, panel, loadData, signal, isCurrent } = params;
  const agentRow = panel.state.snapshot.data.agents.find((a) => (role ? a.name === role : a.isDefault));
  const currentModelRef = agentRow?.modelLabel.includes("/") ? agentRow.modelLabel : undefined;
  const currentEffort = agentRow?.effortLabel.split(" ")[0];
  const picked = await pickSubagentModelWithEffortCascade({
    ctx, title: `Select model for ${target}`, targetLabel: target,
    customGroups: loadModelGroupsSafe(ctx.cwd, env), currentModelRef, currentEffort, clearLabel: CLEAR_OVERRIDE_LABEL,
    allowTeaVirtualRoutes: true, signal, env,
  });
  if (!isCurrent() || signal.aborted) return;
  if (picked.kind === "no_models") { panel.closeWithAction({ kind: "prefill_model", role }); return; }
  if (picked.kind === "cancel") return;
  const persistence =
    !role || (picked.kind === "select" && picked.skipSavePrompt)
      ? { cancelled: false as const, saveTarget: undefined }
      : await promptSubagentSaveTarget(ctx.ui as SelectUiLike, env, signal);
  if (persistence.cancelled || signal.aborted || !isCurrent()) return;
  await commitDashboardModelAndEffort({
    pi, ctx, env, role,
    modelValue: picked.kind === "clear" ? null : picked.modelRef,
    effortValue: picked.kind === "select" ? picked.effort : undefined,
    saveTarget: persistence.saveTarget, panel, loadData, isCurrent,
  });
}

async function selectSubagentSettingInPlace(params: {
  pi: ExtensionAPI; ctx: ExtensionContext; env: NodeJS.ProcessEnv;
  kind: "model" | "effort"; role: string | undefined;
  panel: SubagentDashboardPanelHandle; loadData: () => SubagentDashboardData;
  signal: AbortSignal; isCurrent: () => boolean;
}): Promise<void> {
  const { pi, ctx, env, kind, role, panel, loadData, signal, isCurrent } = params;
  const target = role ? `@${role}` : "default subagents";
  if (kind === "model") {
    await selectSubagentModelInPlace({ pi, ctx, env, role, target, panel, loadData, signal, isCurrent });
    return;
  }
  const agentRow = panel.state.snapshot.data.agents.find((a) => (role ? a.name === role : a.isDefault));
  const picked = await pickSubagentEffortOnly({
    ctx,
    targetLabel: target,
    currentModelRef: agentRow?.modelLabel.includes("/") ? agentRow.modelLabel : undefined,
    currentEffort: agentRow?.effortLabel.split(" ")[0],
    canClear: agentRow?.effortPolicy !== "inherit_parent",
    clearLabel: CLEAR_OVERRIDE_LABEL,
    signal,
    env,
  });
  if (!isCurrent() || signal.aborted || picked.kind === "cancel") return;
  if (picked.kind === "unsupported") {
    ctx.ui?.notify?.(`Model for ${target} does not support adjustable effort.`, "info");
    return;
  }
  const persistence = role
    ? await promptSubagentSaveTarget(ctx.ui as SelectUiLike, env, signal)
    : { cancelled: false as const, saveTarget: undefined };
  if (persistence.cancelled || signal.aborted || !isCurrent()) return;
  await commitDashboardOverrideSelection({
    pi, ctx, env, kind: "effort", role,
    value: picked.kind === "select" ? picked.effort : null,
    saveTarget: persistence.saveTarget, panel, loadData, isCurrent,
  });
}

function resolvePrefillEditorText(action: SubagentDashboardAction): string | undefined {
  if (action.kind === "prefill_resume") return `/agents resume #${action.runId} `;
  if (action.kind === "prefill_launch") return action.agentName ? `/agents @${action.agentName} ` : "/agents ";
  if (action.kind === "prefill_model" || action.kind === "select_model") {
    return action.role ? `/agents model @${action.role} ` : "/agents model ";
  }
  if (action.kind === "prefill_steer" || action.kind === "steer_running") {
    return `/agents steer #${action.runId} `;
  }
  return undefined;
}

export function applyDashboardAction(
  action: SubagentDashboardAction,
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  bgManager: BackgroundSubagentManager,
  foregroundTracker?: ForegroundSubagentTracker,
): void {
  if (action.kind === "close") return;
  const prefill = resolvePrefillEditorText(action);
  if (prefill !== undefined) {
    ctx.ui.setEditorText(prefill);
    return;
  }
  if (action.kind === "stop_bg") {
    const ok = bgManager.stop(action.bgId) || (foregroundTracker?.stop(action.bgId) ?? false);
    ctx.ui.notify(ok ? `Stopping subagent #${action.bgId}...` : `Subagent #${action.bgId} is no longer running.`, ok ? "info" : "warning");
    return;
  }
  if (action.kind === "cycle_effort") {
    applyEffortCycle(pi, ctx, action.role, action.nextEffort);
    return;
  }
  persistSessionSubagentOverrides(pi, ctx, createEmptySessionOverrides());
  ctx.ui.notify("Cleared all session subagent overrides.", "info");
}

function runDashboardModal(
  selectAbortRef: { current: AbortController | null },
  state: { modalOpen: boolean },
  panel: SubagentDashboardPanelHandle,
  work: (signal: AbortSignal) => Promise<void>,
  onError: (err: unknown) => void,
): void {
  if (state.modalOpen) return;
  state.modalOpen = true;
  panel.setModalPaused?.(true);
  const ac = new AbortController();
  selectAbortRef.current = ac;
  void work(ac.signal)
    .catch((err) => {
      if (!ac.signal.aborted) onError(err);
    })
    .finally(() => {
      if (selectAbortRef.current === ac) selectAbortRef.current = null;
      state.modalOpen = false;
      panel.setModalPaused?.(false);
    });
}

export function createDashboardLiveActionHandler(params: {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  env: NodeJS.ProcessEnv;
  bgManager: BackgroundSubagentManager;
  foregroundTracker?: ForegroundSubagentTracker;
  panel: SubagentDashboardPanelHandle;
  loadData: () => SubagentDashboardData;
  isCurrent: () => boolean;
  selectAbortRef: { current: AbortController | null };
}): (liveAction: SubagentDashboardAction) => void {
  const { pi, ctx, env, bgManager, foregroundTracker, panel, loadData, isCurrent, selectAbortRef } = params;
  const steerRunning = createUnifiedSubagentSteerer(bgManager, foregroundTracker);
  const modalState = { modalOpen: false };
  return (liveAction) => {
    if (!isCurrent()) return;
    if (liveAction.kind === "steer_running") {
      if (typeof (ctx.ui as InputUiLike | undefined)?.input !== "function") {
        panel.closeWithAction({ kind: "prefill_steer", runId: liveAction.runId });
        return;
      }
      runDashboardModal(
        selectAbortRef,
        modalState,
        panel,
        (signal) => promptAndSteerSubagentInPlace({ ctx, runId: liveAction.runId, role: liveAction.role, steerRunning, signal, isCurrent }),
        (err) => {
          if (isCurrent()) {
            const safeMsg = sanitizeSteerError(err instanceof Error ? err.message : String(err));
            ctx.ui?.notify?.(`Failed to steer subagent #${liveAction.runId}: ${safeMsg}`, "warning");
          }
        },
      );
      return;
    }
    const hasSelectUi = typeof (ctx.ui as SelectUiLike | undefined)?.select === "function";
    const selectKind: "model" | "effort" | null =
      liveAction.kind === "select_model" ? "model" : liveAction.kind === "cycle_effort" && hasSelectUi ? "effort" : null;
    if (!selectKind) {
      applyDashboardAction(liveAction, pi, ctx, bgManager, foregroundTracker);
      panel.refreshData(loadData());
      return;
    }
    const role = liveAction.kind === "select_model" || liveAction.kind === "cycle_effort" ? liveAction.role : undefined;
    runDashboardModal(
      selectAbortRef,
      modalState,
      panel,
      (signal) => selectSubagentSettingInPlace({ pi, ctx, env, kind: selectKind, role, panel, loadData, signal, isCurrent }),
      (err) => {
        if (isCurrent()) ctx.ui?.notify?.(`Failed to select subagent ${selectKind}: ${err instanceof Error ? err.message : String(err)}`, "warning");
      },
    );
  };
}
