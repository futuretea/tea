import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { SubagentCapability, TeaEffectiveConfig } from "../../../core/config-schema.js";
import { resolveEffectiveConfigCached } from "../../../core/config/config-cache.js";
import type { TeaLensClient } from "../../../core/config/lens/client.js";
import {
  LENS_TOOL_NAME,
  LensToolParams,
  createActiveLensToolForChildSession,
  createLensToolDefinitionCore,
  extractEditedFilePath,
  runLensPostEditDiagnostics,
} from "../../../core/config/lens/tools.js";
import { resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import type { PlanModeGuardState } from "../../../core/guard/plan-guard.js";
import type { SubagentRequest } from "../../../core/subagent-policy.js";
import { readSessionPlanState } from "../../plan/plan-state.js";
import { readSessionReadonlyMode } from "../branch-state.js";

export { LENS_TOOL_NAME, LensToolParams };

export interface LensToolDeps {
  readonly getClient: () => TeaLensClient;
  readonly getSessionId: () => string;
  readonly env: NodeJS.ProcessEnv;
  readonly onDiagnosticsObserved?: (errorCount: number, backend?: string) => void;
}

function checkRenameWritePermission(
  ctx: ExtensionContext,
  cwd: string,
  env: NodeJS.ProcessEnv,
  overrides?: { readonly teaHome?: string; readonly readonlyModeEnabled?: boolean; readonly planMode?: PlanModeGuardState },
): string | null {
  const teaHome = overrides?.teaHome ?? resolveTeaHome(env);
  const { effective } = resolveEffectiveConfigCached(teaHome, cwd, env);
  if (effective.guardrails.readonly || overrides?.readonlyModeEnabled || readSessionReadonlyMode(ctx)) {
    return "[guard-readonly] Blocked mutating lens rename while read-only mode is active.";
  }
  const livePlanPhase = effective.bundledExtensions.plan !== false ? readSessionPlanState(ctx).phase : "idle";
  if (overrides?.planMode?.active || livePlanPhase === "planning" || livePlanPhase === "reviewing") {
    return "[guard-plan-readonly] Blocked mutating lens rename while Plan mode is active.";
  }
  return null;
}

export function createLensToolDefinition(deps: LensToolDeps): ToolDefinition<any, any, any> {
  return createLensToolDefinitionCore({
    mode: "full",
    defaultActive: false,
    getClient: deps.getClient,
    getSessionId: () => deps.getSessionId(),
    isEnabled: (cwd) =>
      resolveEffectiveConfigCached(resolveTeaHome(deps.env), cwd, deps.env).effective.bundledExtensions.teaLens !== false,
    getProtectedGlobs: (cwd) =>
      (resolveEffectiveConfigCached(resolveTeaHome(deps.env), cwd, deps.env).effective.guardrails.protectedPaths ?? []).map(
        (p) => p.glob,
      ),
    checkWritePermission: (ctx, cwd) => checkRenameWritePermission(ctx, cwd, deps.env),
    onDiagnosticsObserved: deps.onDiagnosticsObserved,
  });
}

export interface SubagentLensAttachmentArgs {
  readonly teaHome: string;
  readonly cwd: string;
  readonly capability: SubagentCapability;
  readonly effective: TeaEffectiveConfig;
  readonly readonlyModeEnabled: boolean;
  readonly planMode: PlanModeGuardState | undefined;
  readonly parentCtx: ExtensionContext;
  readonly env: NodeJS.ProcessEnv;
  readonly getClient: () => TeaLensClient;
  readonly isPaused: () => boolean;
}

export type SubagentLensAttachment = Pick<SubagentRequest, "extraTools" | "onPostEditToolResult"> & {
  readonly readonlyLensTool?: NonNullable<SubagentRequest["extraReadonlyTools"]>[number];
};

export function buildSubagentLensAttachment(args: SubagentLensAttachmentArgs): SubagentLensAttachment {
  const isLensEnabled = (cwd: string) =>
    resolveEffectiveConfigCached(args.teaHome, cwd, args.env).effective.bundledExtensions.teaLens !== false;
  const activeLens = createActiveLensToolForChildSession({
    teaHome: args.teaHome,
    cwd: args.cwd,
    capability: args.capability,
    enabled: args.effective.bundledExtensions.teaLens !== false,
    env: args.env,
    getClient: args.getClient,
    isEnabled: isLensEnabled,
    getProtectedGlobs: (cwd) =>
      (resolveEffectiveConfigCached(args.teaHome, cwd, args.env).effective.guardrails.protectedPaths ?? []).map(
        (p) => p.glob,
      ),
    checkWritePermission:
      args.capability === "write"
        ? (_childCtx, cwd) =>
            checkRenameWritePermission(args.parentCtx, cwd, args.env, {
              teaHome: args.teaHome,
              readonlyModeEnabled: args.readonlyModeEnabled,
              planMode: args.planMode,
            })
        : undefined,
  });
  if (!activeLens) return {};
  if (activeLens.mode !== "full") return { readonlyLensTool: activeLens.tool };
  return {
    extraTools: [activeLens.tool],
    onPostEditToolResult: async ({ input, cwd, sessionId, signal }) => {
      if (args.isPaused() || !isLensEnabled(cwd)) return null;
      return await runLensPostEditDiagnostics({
        client: activeLens.client,
        cwd,
        sessionId,
        filePath: extractEditedFilePath(input),
        signal,
      });
    },
  };
}
