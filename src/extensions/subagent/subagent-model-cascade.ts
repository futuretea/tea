import { basename } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ModelGroupConfig, SubagentCapability, SubagentEffort } from "../../core/config-schema.js";
import { VALID_SUBAGENT_EFFORTS } from "../../core/config-schema.js";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import {
  type RouteDefinitionConfig,
  type RoutingModelRegistryLike,
  VIRTUAL_ROUTE_PROVIDER,
  isTeaVirtualRouteModel,
  isVirtualModelLike,
  resolveRouteConsumerTierForSubagent,
  unwrapVirtualRouteTarget,
} from "../../core/config/routing/config.js";
import { resolveSharedConfigPath, resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import {
  type SubagentConfigTarget,
  type SubagentConfigUpdate,
  persistSubagentConfigUpdate,
} from "../../core/subagent/config-store.js";
import type { PickerModelItem } from "../../core/tui/model-picker-state.js";
import { resolveAvailableMainEfforts } from "../effort-ext.js";
import { openEffortPicker } from "../tui/effort-picker-host.js";
import {
  createModelRegistryRefresher,
  listAuthenticatedPickerModels,
  openGroupedModelPicker,
} from "../tui/model-picker-host.js";

export const KEEP_CURRENT_EFFORT_LABEL = "(keep current effort)";

interface SelectUiLike {
  select?: (title: string, options: string[], opts?: { signal?: AbortSignal }) => Promise<string | undefined>;
}

export async function promptSubagentSaveTarget(
  ui: SelectUiLike,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<{ cancelled: true } | { cancelled: false; saveTarget?: SubagentConfigTarget }> {
  const teaHome = resolveTeaHome(env);
  const sharedName = basename(resolveSharedConfigPath(teaHome, env));
  const opts = ["Current session only", `Save to ${sharedName} (shared)`, "Save to tea.local.json (local override)"];
  const chosen = await ui.select?.("Where should this change apply?", opts, signal ? { signal } : undefined);
  if (!chosen || signal?.aborted) return { cancelled: true };
  if (chosen === opts[1]) return { cancelled: false, saveTarget: "shared" };
  if (chosen === opts[2]) return { cancelled: false, saveTarget: "local" };
  return { cancelled: false, saveTarget: undefined };
}

export type SubagentModelCascadeResult =
  | { readonly kind: "cancel" }
  | { readonly kind: "no_models" }
  | { readonly kind: "clear" }
  | { readonly kind: "select"; readonly modelRef: string; readonly effort?: SubagentEffort; readonly skipSavePrompt?: boolean };

export function resolveSubagentModelEfforts(rawModel: unknown): SubagentEffort[] {
  if (!rawModel || typeof rawModel !== "object") return [...VALID_SUBAGENT_EFFORTS];
  const rec = rawModel as { reasoning?: unknown; thinkingLevelMap?: Partial<Record<SubagentEffort, string | null>> };
  if (typeof rec.reasoning !== "boolean") return [...VALID_SUBAGENT_EFFORTS];
  return resolveAvailableMainEfforts({ reasoning: rec.reasoning, thinkingLevelMap: rec.thinkingLevelMap });
}

export function resolveTargetSubagentEfforts(
  ctx: ExtensionContext,
  modelRef: string | undefined,
  options?: { readonly routingRoutes?: readonly RouteDefinitionConfig[]; readonly capability?: SubagentCapability },
): SubagentEffort[] {
  if (modelRef) {
    const match = listAuthenticatedPickerModels(ctx.modelRegistry, { excludeVirtual: true }).find(
      (m) => m.ref.toLowerCase() === modelRef.toLowerCase(),
    );
    return match?.raw ? resolveSubagentModelEfforts(match.raw) : [...VALID_SUBAGENT_EFFORTS];
  }
  if (isVirtualModelLike(ctx.model)) {
    const unwrapped = unwrapVirtualRouteTarget({
      sessionModel: ctx.model,
      routes: options?.routingRoutes ?? [],
      consumerTier: resolveRouteConsumerTierForSubagent(options?.capability ?? "readonly"),
      registry: ctx.modelRegistry as RoutingModelRegistryLike | undefined,
    });
    return unwrapped.ok ? resolveSubagentModelEfforts(unwrapped.model) : [...VALID_SUBAGENT_EFFORTS];
  }
  return resolveSubagentModelEfforts(ctx.model);
}

export async function pickSubagentEffortOnly(params: {
  ctx: ExtensionContext;
  targetLabel: string;
  currentModelRef?: string;
  currentEffort?: string;
  canClear: boolean;
  clearLabel: string;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  routingRoutes?: readonly RouteDefinitionConfig[];
  capability?: SubagentCapability;
}): Promise<{ kind: "cancel" | "unsupported" | "clear" } | { kind: "select"; effort: SubagentEffort }> {
  const { ctx, targetLabel, currentModelRef, currentEffort, canClear, clearLabel, signal, env, routingRoutes, capability } = params;
  const available = resolveTargetSubagentEfforts(ctx, currentModelRef, { routingRoutes, capability });
  if (available.length <= 1 && !canClear) return { kind: "unsupported" };
  const picked = await openEffortPicker({
    ctx,
    title: `Select effort for ${targetLabel}`,
    available,
    currentEffort,
    allowClear: canClear,
    clearLabel,
    signal,
    env,
  });
  if (picked.kind === "cancel" || signal?.aborted) return { kind: "cancel" };
  if (picked.kind === "clear") return { kind: "clear" };
  return { kind: "select", effort: picked.effort };
}

export function loadModelGroupsSafe(cwd: string | undefined, env: NodeJS.ProcessEnv): readonly ModelGroupConfig[] {
  try {
    const teaHome = resolveTeaHome(env);
    return resolveEffectiveConfigCached(teaHome, cwd ?? process.cwd(), env).effective.models.groups;
  } catch {
    return [];
  }
}

function parseKnownEffort(raw: string | undefined): SubagentEffort | undefined {
  const normalized = raw?.trim().toLowerCase();
  return normalized && (VALID_SUBAGENT_EFFORTS as readonly string[]).includes(normalized)
    ? (normalized as SubagentEffort)
    : undefined;
}

async function promptFallbackSubagentEffort(params: {
  ui: SelectUiLike | undefined;
  targetLabel: string;
  item: PickerModelItem;
  currentEffort?: string;
  signal?: AbortSignal;
}): Promise<SubagentModelCascadeResult> {
  const { ui, targetLabel, item, currentEffort, signal } = params;
  const availableEfforts = resolveSubagentModelEfforts(item.raw);
  if (availableEfforts.length <= 1 || typeof ui?.select !== "function") {
    return { kind: "select", modelRef: item.ref };
  }
  const normalizedCurrent = currentEffort?.trim().toLowerCase();
  const effortOptions = availableEfforts.map((level) =>
    normalizedCurrent && level === normalizedCurrent ? `${level} (current)` : level,
  );
  const choice = await ui.select(
    `Select effort for ${targetLabel} (${item.ref})`,
    [KEEP_CURRENT_EFFORT_LABEL, ...effortOptions],
    { signal },
  );
  if (signal?.aborted) return { kind: "cancel" };
  // Pressing Esc on effort keeps the chosen model for the current session only (matching main /model).
  if (!choice) return { kind: "select", modelRef: item.ref, skipSavePrompt: true };
  const effort = choice === KEEP_CURRENT_EFFORT_LABEL ? undefined : parseKnownEffort(choice.split(" ")[0]);
  return { kind: "select", modelRef: item.ref, ...(effort ? { effort } : {}) };
}

export async function pickSubagentModelWithEffortCascade(params: {
  ctx: ExtensionContext;
  title: string;
  targetLabel: string;
  customGroups: readonly ModelGroupConfig[];
  currentModelRef?: string;
  currentEffort?: string;
  clearLabel: string;
  allowTeaVirtualRoutes?: boolean;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}): Promise<SubagentModelCascadeResult> {
  const { ctx, title, targetLabel, customGroups, currentModelRef, currentEffort, clearLabel, allowTeaVirtualRoutes, signal, env } = params;
  const listOpts = allowTeaVirtualRoutes
    ? { excludeVirtual: true, allowTeaVirtualRoutes: true }
    : { excludeVirtual: true };
  const models: PickerModelItem[] = listAuthenticatedPickerModels(ctx.modelRegistry, listOpts);
  if (models.length === 0) return { kind: "no_models" };

  const hasRoutes = Boolean(allowTeaVirtualRoutes && models.some((m) => isTeaVirtualRouteModel(m.raw)));
  const effectiveGroups: readonly ModelGroupConfig[] = hasRoutes
    ? [{ name: "Smart Routes", models: [`${VIRTUAL_ROUTE_PROVIDER}/*`] }, ...customGroups]
    : customGroups;

  const picked = await openGroupedModelPicker({
    ctx, title, models, customGroups: effectiveGroups, currentModelRef,
    allowClear: true, clearLabel, signal,
    onRefresh: createModelRegistryRefresher(ctx.modelRegistry, env, listOpts),
    effort: {
      initialEffort: parseKnownEffort(currentEffort),
      optional: true,
      resolveEfforts: (item) => (isVirtualModelLike(item.raw) ? ["off"] : resolveSubagentModelEfforts(item.raw)),
      fixedReason: (item) => (isVirtualModelLike(item.raw) ? "managed by route" : undefined),
    },
    env,
  });
  if (picked.kind === "cancel" || signal?.aborted) return { kind: "cancel" };
  if (picked.kind === "clear") return { kind: "clear" };
  if (isVirtualModelLike(picked.item.raw)) {
    return { kind: "select", modelRef: picked.item.ref };
  }
  if (picked.effortHandled) {
    return { kind: "select", modelRef: picked.item.ref, ...(picked.effort ? { effort: picked.effort } : {}) };
  }
  return await promptFallbackSubagentEffort({
    ui: ctx.ui as SelectUiLike | undefined,
    targetLabel,
    item: picked.item,
    currentEffort,
    signal,
  });
}

export function buildSubagentConfigPatch(
  kind: "model" | "effort",
  role: string,
  value: string | null,
): SubagentConfigUpdate {
  if (kind === "model") {
    return { kind: "model", scope: "role", role, value };
  }
  return { kind: "effort", scope: "role", role, value: value as SubagentEffort | null };
}

export async function persistSubagentModelAndEffort(params: {
  teaHome: string;
  env: NodeJS.ProcessEnv;
  target: SubagentConfigTarget;
  role: string;
  modelValue: string | null;
  effortValue?: SubagentEffort;
}): Promise<{ ok: true; configPath: string } | { ok: false; error: string; modelSaved?: boolean }> {
  const { teaHome, env, target, role, modelValue, effortValue } = params;
  const modelSaved = await persistSubagentConfigUpdate(
    teaHome,
    buildSubagentConfigPatch("model", role, modelValue),
    env,
    target,
  );
  if (!modelSaved.ok) return { ok: false, error: modelSaved.error };

  if (effortValue !== undefined) {
    const effortSaved = await persistSubagentConfigUpdate(
      teaHome,
      buildSubagentConfigPatch("effort", role, effortValue),
      env,
      target,
    );
    if (!effortSaved.ok) {
      return {
        ok: false,
        modelSaved: true,
        error: `Saved model to ${modelSaved.configPath}, but failed to save effort: ${effortSaved.error}`,
      };
    }
  }
  return { ok: true, configPath: modelSaved.configPath };
}
