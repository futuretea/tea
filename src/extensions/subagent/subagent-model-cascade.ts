import { basename } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ModelGroupConfig, SubagentEffort } from "../../core/config-schema.js";
import { VALID_SUBAGENT_EFFORTS } from "../../core/config-schema.js";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import { resolveSharedConfigPath, resolveTeaHome } from "../../core/config-layers.js";
import {
  type SubagentConfigTarget,
  type SubagentConfigUpdate,
  persistSubagentConfigUpdate,
} from "../../core/subagent-config-store.js";
import type { PickerModelItem } from "../../core/tui/model-picker-state.js";
import { resolveAvailableMainEfforts } from "../effort-ext.js";
import { listAuthenticatedPickerModels, openGroupedModelPicker } from "../tui/model-picker-host.js";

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
  | { readonly kind: "select"; readonly modelRef: string; readonly effort?: SubagentEffort };

export function resolveSubagentModelEfforts(rawModel: unknown): SubagentEffort[] {
  if (!rawModel || typeof rawModel !== "object") return [...VALID_SUBAGENT_EFFORTS];
  const rec = rawModel as { reasoning?: unknown; thinkingLevelMap?: Partial<Record<SubagentEffort, string | null>> };
  if (typeof rec.reasoning !== "boolean") return [...VALID_SUBAGENT_EFFORTS];
  return resolveAvailableMainEfforts({ reasoning: rec.reasoning, thinkingLevelMap: rec.thinkingLevelMap });
}

export function loadModelGroupsSafe(cwd: string | undefined, env: NodeJS.ProcessEnv): readonly ModelGroupConfig[] {
  try {
    const teaHome = resolveTeaHome(env);
    return resolveEffectiveConfigCached(teaHome, cwd ?? process.cwd(), env).effective.models.groups;
  } catch {
    return [];
  }
}

export async function pickSubagentModelWithEffortCascade(params: {
  ctx: ExtensionContext;
  title: string;
  targetLabel: string;
  customGroups: readonly ModelGroupConfig[];
  currentModelRef?: string;
  clearLabel: string;
  signal?: AbortSignal;
}): Promise<SubagentModelCascadeResult> {
  const { ctx, title, targetLabel, customGroups, currentModelRef, clearLabel, signal } = params;
  const models: PickerModelItem[] = listAuthenticatedPickerModels(ctx.modelRegistry);
  if (models.length === 0) return { kind: "no_models" };

  const picked = await openGroupedModelPicker({
    ctx,
    title,
    models,
    customGroups,
    currentModelRef,
    allowClear: true,
    clearLabel,
    signal,
  });
  if (picked.kind === "cancel" || signal?.aborted) return { kind: "cancel" };
  if (picked.kind === "clear") return { kind: "clear" };

  const availableEfforts = resolveSubagentModelEfforts(picked.item.raw);
  const ui = ctx.ui as SelectUiLike | undefined;
  let effort: SubagentEffort | undefined;
  if (availableEfforts.length > 1 && typeof ui?.select === "function") {
    const choice = await ui.select(
      `Select effort for ${targetLabel} (${picked.item.ref})`,
      [KEEP_CURRENT_EFFORT_LABEL, ...availableEfforts],
      { signal },
    );
    if (!choice || signal?.aborted) return { kind: "cancel" };
    if (choice !== KEEP_CURRENT_EFFORT_LABEL) {
      effort = choice as SubagentEffort;
    }
  }
  return { kind: "select", modelRef: picked.item.ref, ...(effort ? { effort } : {}) };
}

export async function persistSubagentModelAndEffort(params: {
  teaHome: string;
  env: NodeJS.ProcessEnv;
  target: SubagentConfigTarget;
  role: string | undefined;
  modelValue: string | null;
  effortValue?: SubagentEffort;
}): Promise<{ ok: true; configPath: string } | { ok: false; error: string; modelSaved?: boolean }> {
  const { teaHome, env, target, role, modelValue, effortValue } = params;
  const modelUpdate: SubagentConfigUpdate = role
    ? { kind: "model", scope: "role", role, value: modelValue }
    : { kind: "model", scope: "default", value: modelValue };
  const modelSaved = await persistSubagentConfigUpdate(teaHome, modelUpdate, env, target);
  if (!modelSaved.ok) return { ok: false, error: modelSaved.error };

  if (effortValue !== undefined) {
    const effortUpdate: SubagentConfigUpdate = role
      ? { kind: "effort", scope: "role", role, value: effortValue }
      : { kind: "effort", scope: "default", value: effortValue };
    const effortSaved = await persistSubagentConfigUpdate(teaHome, effortUpdate, env, target);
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
