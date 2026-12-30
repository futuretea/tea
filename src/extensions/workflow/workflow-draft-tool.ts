import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resolveMountedAgents } from "../../core/agent-cards.js";
import { resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import { discoverUnifiedSessionSkills } from "../../core/native-skills.js";
import { verifyProjectTrust } from "../../core/trust-ledger.js";
import {
  isValidWorkflowName,
  preflightWorkflowSave,
  resolveWorkflowSavePath,
  saveWorkflowDefinition,
} from "../../core/workflow/catalog.js";
import {
  formatWorkflowPreviewCard,
  formatWorkflowRunExample,
} from "../../core/workflow/preview-render.js";
import {
  validateAndRenderTwlDraftAsync,
  validateTwlTextAsync,
} from "../../core/workflow/twl-cli.js";
import { isEffectiveSessionReadonly, isSessionPlanReadonlyActive } from "../plan/plan-state.js";

export const WorkflowDraftParams = Type.Object({
  action: Type.Union([Type.Literal("validate"), Type.Literal("save")]),
  name: Type.String({ description: "Workflow name (lowercase [a-z0-9._-], no '..')." }),
  twlContent: Type.String({ description: "Self-contained TWL (.twl) workflow definition text." }),
  scope: Type.Optional(Type.Union([Type.Literal("project"), Type.Literal("user")])),
  overwrite: Type.Optional(Type.Boolean()),
  confirmed: Type.Optional(Type.Boolean()),
});

function textResult(text: string, details: Record<string, unknown> = {}, isError = false) {
  return {
    content: [{ type: "text" as const, text }],
    details,
    ...(isError ? { isError: true } : {}),
  };
}

export async function handleWorkflowDraftValidate(
  params: { name: string; twlContent: string; scope?: "project" | "user" },
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
) {
  if (!isValidWorkflowName(params.name)) {
    return textResult(`[workflow_draft] Invalid workflow name "${params.name}". Use lowercase [a-z0-9._-] without "..".`, { ok: false }, true);
  }
  const teaHome = resolveTeaHome(env);
  const { effective } = resolveEffectiveConfigCached(teaHome, ctx.cwd, env);
  const draft = await validateAndRenderTwlDraftAsync(params.twlContent, ctx.cwd, env, signal);
  if (!draft.ok) {
    return textResult(`[workflow_draft] Validation failed:\n${draft.error}`, { ok: false }, true);
  }

  const unified = discoverUnifiedSessionSkills({ mountsConfig: effective.mounts, cwd: ctx.cwd, teaHome, env });
  const mountedSkillNames = new Set(unified.byName.keys());
  const mountedAgents = resolveMountedAgents(
    effective.mounts.agents,
    effective.subagents,
    ctx.cwd,
    undefined,
    effective.mounts.packs,
    { includeBuiltinTeamRoles: true },
  ).agents;
  const scope = params.scope ?? "project";
  const savePath = resolveWorkflowSavePath({ name: params.name, scope, cwd: ctx.cwd, teaHome });
  const card = formatWorkflowPreviewCard({
    name: params.name,
    ir: draft.ir,
    sourceLabel: `draft -> ${scope}`,
    savePath,
    mountedSkillNames,
    mountedAgents,
  });
  const body = draft.mermaid ? `${card}\n\n\`\`\`mermaid\n${draft.mermaid}\n\`\`\`` : card;
  return textResult(body, { ok: true, workflowId: draft.ir.id, savePath });
}

export async function handleWorkflowDraftSave(
  params: { name: string; twlContent: string; scope?: "project" | "user"; overwrite?: boolean; confirmed?: boolean },
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
) {
  const teaHome = resolveTeaHome(env);
  const { effective } = resolveEffectiveConfigCached(teaHome, ctx.cwd, env);
  const scope = params.scope ?? "project";
  if (isSessionPlanReadonlyActive(ctx, env)) {
    return textResult("[workflow_draft] [guard-plan-readonly] Blocked workflow_draft(save) while Plan mode is active.", { ok: false }, true);
  }
  const readonlyModeEnabled = isEffectiveSessionReadonly(ctx, env);

  // Validate name, byte cap, guardrails, symlink chain, overwrite & TWL syntax BEFORE prompting user.
  const preflight = preflightWorkflowSave({
    name: params.name,
    twlContent: params.twlContent,
    scope,
    cwd: ctx.cwd,
    teaHome,
    overwrite: params.overwrite,
    guardrails: effective.guardrails,
    readonlyModeEnabled,
  });
  if (!preflight.ok) return textResult(`[workflow_draft] ${preflight.error}`, { ok: false }, true);

  const validated = await validateTwlTextAsync(params.twlContent, ctx.cwd, env, signal);
  if (!validated.ok) return textResult(`[workflow_draft] Workflow failed TWL validation:\n${validated.error}`, { ok: false }, true);

  if (ctx.hasUI) {
    const ok = await ctx.ui.confirm(
      "Save workflow definition?",
      `Write validated TWL workflow "${params.name}" to:\n${preflight.targetPath}${params.overwrite ? "\n(overwrites existing file)" : ""}`,
      { blockedKind: "permission", signal: signal ?? ctx.signal },
    );
    if (!ok) return textResult("[workflow_draft] Save cancelled by user.", { ok: false, cancelled: true }, true);
  } else {
    if (params.confirmed !== true) {
      return textResult("[workflow_draft] Headless save requires explicit confirmed=true after user approval.", { ok: false }, true);
    }
    if (scope === "project" && verifyProjectTrust(teaHome, ctx.cwd).status !== "trusted") {
      return textResult("[workflow_draft] Project workflow save blocked in non-TUI mode until project is trusted (tea trust approve).", { ok: false }, true);
    }
  }

  const saved = saveWorkflowDefinition({
    name: params.name,
    twlContent: params.twlContent,
    scope,
    cwd: ctx.cwd,
    teaHome,
    overwrite: params.overwrite,
    guardrails: effective.guardrails,
    readonlyModeEnabled,
    env,
    skipValidation: true,
  });
  if (!saved.ok) {
    return textResult(`[workflow_draft] ${saved.error}`, { ok: false }, true);
  }
  const runExample = formatWorkflowRunExample(params.name, validated.ir.request);
  return textResult(
    `Saved workflow "${params.name}" to ${saved.filePath}.\nRun it anytime with: ${runExample}\nOr ask the agent to start it immediately via workflow_step(action="start", workflow="${params.name}", ...).`,
    { ok: true, filePath: saved.filePath, scope, runExample },
  );
}
