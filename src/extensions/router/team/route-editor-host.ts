import { basename } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { RouteDefinitionConfig, SubagentEffort } from "../../../core/config-schema.js";
import { clearEffectiveConfigCache, resolveEffectiveConfigCached } from "../../../core/config/config-cache.js";
import { resolveLocalConfigPath, resolveSharedConfigPath, resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import {
  type TeamConfigTarget,
  deleteRoutingRoute,
  persistRoutingRouteUpdate,
} from "../../../core/config/routing/team-store.js";
import type { TeamPanelBanner, TeamPanelState } from "../../../core/tui/team/panel-state.js";
import type { RouteEditorAction } from "../../../core/tui/team/route-editor-state.js";
import { resolveSubagentModelEfforts } from "../../subagent/subagent-model-cascade.js";
import {
  createModelRegistryRefresher,
  listAuthenticatedPickerModels,
  openGroupedModelPicker,
} from "../../tui/model-picker-host.js";
import { reconcileRegisteredRoutes } from "../index.js";

export interface TeamRouteEditorHostContext {
  readonly pi: ExtensionAPI;
  readonly ctx: ExtensionContext;
  readonly env: NodeJS.ProcessEnv;
  readonly saveTarget: TeamConfigTarget;
  readonly state: TeamPanelState;
  readonly signal: AbortSignal;
  readonly isCurrent: () => boolean;
  readonly refreshPanel: (banner?: TeamPanelBanner) => void;
}

function resolveTargetConfigPath(teaHome: string, env: NodeJS.ProcessEnv, target: TeamConfigTarget): string {
  return target === "local" ? resolveLocalConfigPath(teaHome) : resolveSharedConfigPath(teaHome, env);
}

function loadCustomModelGroupsSafe(teaHome: string, cwd: string | undefined, env: NodeJS.ProcessEnv) {
  try {
    return resolveEffectiveConfigCached(teaHome, cwd ?? process.cwd(), env).effective.models.groups;
  } catch {
    return [];
  }
}

function resolveModelEffortsForPhysicalRef(ctx: ExtensionContext, modelRef: string | undefined): SubagentEffort[] {
  if (!modelRef) return [];
  const models = listAuthenticatedPickerModels(ctx.modelRegistry, { excludeVirtual: true });
  const match = models.find((m) => m.ref.toLowerCase() === modelRef.toLowerCase());
  return match?.raw ? resolveSubagentModelEfforts(match.raw) : [];
}

function stepEffortValue(
  current: SubagentEffort | undefined,
  available: readonly SubagentEffort[],
  delta: -1 | 1,
): SubagentEffort | undefined {
  if (available.length <= 1) return undefined;
  const idx = current ? available.indexOf(current) : -1;
  if (idx < 0) return delta > 0 ? available[0] : available[available.length - 1];
  return available[(idx + delta + available.length) % available.length];
}

const ROUTE_FIELD_TITLES: Readonly<Record<"primary" | "economy" | "fallback" | "classifier", string>> = {
  primary: "Route Primary Model (physical model only)",
  economy: "Route Economy Tier Model (optional — leave empty for HA failover)",
  fallback: "Add Fallback Failover Model (physical model only)",
  classifier: "Route Classifier Model (optional lightweight model)",
};

function currentRouteFieldModelRef(
  draft: NonNullable<TeamPanelState["routeEditor"]>["draft"],
  field: "primary" | "economy" | "fallback" | "classifier",
): string | undefined {
  if (field === "primary") return draft.primaryModel || undefined;
  if (field === "economy") return draft.economyModel;
  return field === "classifier" ? draft.classifierModel : undefined;
}

function applyPickedRouteFieldModel(
  draft: NonNullable<TeamPanelState["routeEditor"]>["draft"],
  field: "primary" | "economy" | "fallback" | "classifier",
  ref: string,
  rawModel: unknown,
): void {
  const supportedEfforts = resolveSubagentModelEfforts(rawModel);
  if (field === "primary") {
    draft.primaryModel = ref;
    if (draft.primaryEffort && !supportedEfforts.includes(draft.primaryEffort)) draft.primaryEffort = undefined;
    return;
  }
  if (field === "economy") {
    draft.economyModel = ref;
    if (draft.economyEffort && !supportedEfforts.includes(draft.economyEffort)) draft.economyEffort = undefined;
    return;
  }
  if (field === "classifier") { draft.classifierModel = ref; return; }
  const lower = ref.toLowerCase();
  if (draft.primaryModel.toLowerCase() !== lower && !draft.fallback.some((f) => f.toLowerCase() === lower)) {
    draft.fallback.push(ref);
  }
}

async function pickPhysicalModelForRouteField(
  host: TeamRouteEditorHostContext,
  field: "primary" | "economy" | "fallback" | "classifier",
): Promise<void> {
  const editor = host.state.routeEditor;
  if (!editor) return;
  const models = listAuthenticatedPickerModels(host.ctx.modelRegistry, { excludeVirtual: true });
  if (models.length === 0) {
    editor.error = "No authenticated physical models available. Connect a provider via /login first.";
    host.refreshPanel();
    return;
  }

  const teaHome = resolveTeaHome(host.env);
  const picked = await openGroupedModelPicker({
    ctx: host.ctx, title: ROUTE_FIELD_TITLES[field], models,
    customGroups: loadCustomModelGroupsSafe(teaHome, host.ctx.cwd, host.env),
    currentModelRef: currentRouteFieldModelRef(editor.draft, field),
    allowClear: field === "economy" || field === "classifier",
    clearLabel: field === "economy" ? "(none — pure HA failover)" : "(use local heuristics only)",
    signal: host.signal,
    onRefresh: createModelRegistryRefresher(host.ctx.modelRegistry, host.env, { excludeVirtual: true }),
    env: host.env,
  });
  if (!host.isCurrent() || host.signal.aborted || picked.kind === "cancel") return;

  if (picked.kind === "clear") {
    if (field === "economy") { editor.draft.economyModel = undefined; editor.draft.economyEffort = undefined; }
    else if (field === "classifier") { editor.draft.classifierModel = undefined; }
  } else {
    applyPickedRouteFieldModel(editor.draft, field, picked.item.ref, picked.item.raw);
  }
  editor.error = undefined;
  host.refreshPanel();
}

function stepRouteDraftEffort(
  host: TeamRouteEditorHostContext,
  field: "primary" | "economy",
  delta: -1 | 1,
): void {
  const editor = host.state.routeEditor;
  if (!editor) return;
  const ref = field === "primary" ? editor.draft.primaryModel : editor.draft.economyModel;
  const available = resolveModelEffortsForPhysicalRef(host.ctx, ref);
  if (available.length <= 1) {
    editor.error = `Model ${ref || "(unset)"} does not support configurable effort.`;
    host.refreshPanel();
    return;
  }
  const current = field === "primary" ? editor.draft.primaryEffort : editor.draft.economyEffort;
  const next = stepEffortValue(current, available, delta);
  if (field === "primary") editor.draft.primaryEffort = next;
  else editor.draft.economyEffort = next;
  editor.error = undefined;
  host.refreshPanel();
}

async function saveRouteDefinition(host: TeamRouteEditorHostContext, route: RouteDefinitionConfig): Promise<void> {
  const teaHome = resolveTeaHome(host.env);
  const configPath = resolveTargetConfigPath(teaHome, host.env, host.saveTarget);
  const saved = await persistRoutingRouteUpdate(configPath, host.saveTarget, route);
  if (!host.isCurrent()) return;
  if (!saved.ok) {
    if (host.state.routeEditor) host.state.routeEditor.error = saved.error;
    host.refreshPanel();
    return;
  }
  clearEffectiveConfigCache();
  reconcileRegisteredRoutes(host.pi, host.ctx, host.env);
  host.state.closeRouteEditor();
  host.refreshPanel({
    level: "info",
    text: `Saved tea/${route.id} to ${basename(saved.configPath)} (ready to assign in Team tab).`,
  });
}

export async function handleRouteEditorAction(
  host: TeamRouteEditorHostContext,
  action: RouteEditorAction,
): Promise<void> {
  if (action.kind === "route_cancel") {
    host.state.closeRouteEditor();
    host.refreshPanel();
    return;
  }
  if (action.kind === "route_pick_model") {
    await pickPhysicalModelForRouteField(host, action.field);
    return;
  }
  if (action.kind === "route_step_effort") {
    stepRouteDraftEffort(host, action.field, action.delta);
    return;
  }
  await saveRouteDefinition(host, action.route);
}

export async function handleDeleteRouteAction(
  host: TeamRouteEditorHostContext,
  routeId: string,
): Promise<void> {
  const routeItem = host.state.snapshot.routes.find((r) => r.route.id === routeId);
  if (routeItem && routeItem.usedByRoles.length > 0) {
    host.refreshPanel({
      level: "warning",
      text: `Cannot delete tea/${routeId}: still assigned to ${routeItem.usedByRoles.join(", ")}. Clear or reassign them first.`,
    });
    return;
  }

  const teaHome = resolveTeaHome(host.env);
  const targetPath = resolveTargetConfigPath(teaHome, host.env, host.saveTarget);
  const res = await deleteRoutingRoute(targetPath, host.saveTarget, routeId);
  if (!host.isCurrent()) return;
  if (!res.ok) {
    host.refreshPanel({ level: "error", text: res.error });
    return;
  }
  clearEffectiveConfigCache();
  reconcileRegisteredRoutes(host.pi, host.ctx, host.env);
  const stillExists = resolveEffectiveConfigCached(teaHome, host.ctx.cwd || process.cwd(), host.env)
    .effective.routing.routes.some((r) => r.id === routeId);
  if (stillExists) {
    const other = host.saveTarget === "local" ? basename(resolveSharedConfigPath(teaHome, host.env)) : "tea.local.json";
    host.refreshPanel({
      level: "warning",
      text: `tea/${routeId} is defined in ${other}. Press 's' to switch save scope and delete it there.`,
    });
    return;
  }
  host.refreshPanel({
    level: "info",
    text: `Deleted smart route tea/${routeId} from ${basename(res.configPath)}.`,
  });
}
