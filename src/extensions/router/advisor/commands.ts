import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveLocalConfigPath, resolveSharedConfigPath, resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import { clearEffectiveConfigCache, resolveEffectiveConfigCached } from "../../../core/config/config-cache.js";
import { type SubagentEffort, VALID_SUBAGENT_EFFORTS } from "../../../core/config-schema.js";
import { persistAdvisorConfig, resolveAdvisorTarget } from "../../../core/config/advisor/config.js";
import { formatAdvisorStatusText } from "../../../core/config/advisor/render.js";
import { parseTeaRouteIdFromRef } from "../../../core/config/routing/team-config.js";
import { persistTeamRoleUpdate } from "../../../core/config/routing/team-store.js";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import { isInteractiveTuiMode } from "../../session/branch-state.js";
import {
  loadModelGroupsSafe,
  pickSubagentModelWithEffortCascade,
  promptSubagentSaveTarget,
  resolveSubagentModelEfforts,
} from "../../subagent/subagent-model-cascade.js";
import { handleManualAdvisorAsk, registerAdvisorManualRenderer, safeNotifyAdvisor } from "./manual-ask.js";
import {
  type AdvisorSessionRuntime,
  type EffectiveAdvisorState,
  resolveEffectiveAdvisorState,
  syncAdvisorUiStatus,
  updateSessionAdvisorOverride,
} from "./state.js";
import { resolveSessionTeam } from "../team/session-state.js";

export { registerAdvisorManualRenderer };

const ADVISOR_USAGE =
  "Usage: /advisor [on | off | status | reset | ask <question> | cancel | help | <provider/model|tea/route> [effort]]";

const ADVISOR_SUBCOMMANDS = [
  { value: "on", label: "on", description: "Enable autonomous Model Advisor on this branch" },
  { value: "off", label: "off", description: "Disable autonomous Model Advisor on this branch" },
  { value: "status", label: "status", description: "Show Advisor configuration and session usage" },
  { value: "ask ", label: "ask <question>", description: "Manually consult the Advisor model once" },
  { value: "cancel", label: "cancel", description: "Cancel an in-flight /advisor ask consultation" },
  { value: "reset", label: "reset", description: "Reset branch overrides back to team config" },
  { value: "help", label: "help", description: "Show /advisor usage" },
] as const;

const VALID_EFFORT_SET = new Set<string>(VALID_SUBAGENT_EFFORTS);

function buildStatusSnapshot(state: EffectiveAdvisorState, runtime: AdvisorSessionRuntime) {
  return {
    enabled: state.enabled,
    active: state.active,
    standbyReason: state.standbyReason,
    modelRef: state.model,
    effort: state.effort,
    teamFastModelRef: state.teamFastModelRef,
    maxContextChars: state.maxContextChars,
    maxCallsPerTurn: state.maxCallsPerTurn,
    source: state.source,
    sessionCalls: runtime.sessionCalls,
    manualCalls: runtime.manualCalls,
    totalInputTokens: runtime.totalInputTokens,
    totalOutputTokens: runtime.totalOutputTokens,
    totalCostUsd: runtime.totalCostUsd,
  };
}

function maybeNotifyStandbyStatus(ctx: ExtensionContext, state: EffectiveAdvisorState, fallbackMsg: string): void {
  if (state.standbyReason === "same-as-current" && state.model) {
    safeNotifyAdvisor(
      ctx,
      `${fallbackMsg} (standby while current model matches ${sanitizeTerminalInlineText(state.model)}; auto-activates on Worker or another model).`,
      "info",
    );
    return;
  }
  safeNotifyAdvisor(ctx, fallbackMsg, "info");
}

export function getAdvisorArgumentCompletions(prefix: string) {
  if (prefix.trimStart().toLowerCase().startsWith("ask ")) return null;
  const normalized = prefix.trimStart().toLowerCase();
  const matched = ADVISOR_SUBCOMMANDS.filter((c) => c.value.trim().startsWith(normalized));
  return matched.length > 0 ? matched.map((c) => ({ ...c })) : null;
}

async function maybePersistAdvisorToggle(args: {
  ctx: ExtensionContext;
  env: NodeJS.ProcessEnv;
  runtime: AdvisorSessionRuntime;
  epoch: number;
  signal: AbortSignal;
  enabled: boolean;
  sessionSummary: string;
  savedPrefix: string;
}): Promise<void> {
  const { ctx, env, runtime, epoch, signal, enabled, sessionSummary, savedPrefix } = args;
  const saveChoice = await promptSubagentSaveTarget(ctx.ui, env, signal);
  if (runtime.sessionEpoch !== epoch || signal.aborted) return;
  if (saveChoice.cancelled || !saveChoice.saveTarget) {
    safeNotifyAdvisor(ctx, sessionSummary, "info");
    return;
  }
  const teaHome = resolveTeaHome(env);
  const targetPath =
    saveChoice.saveTarget === "shared" ? resolveSharedConfigPath(teaHome, env) : resolveLocalConfigPath(teaHome);
  const saved = await persistAdvisorConfig(targetPath, saveChoice.saveTarget, { enabled });
  if (runtime.sessionEpoch !== epoch || signal.aborted) return;
  if (!saved.ok) {
    safeNotifyAdvisor(ctx, `${sessionSummary} Failed to save: ${saved.error}`, "warning");
    return;
  }
  safeNotifyAdvisor(ctx, `${savedPrefix} and saved to ${saved.configPath}.`, "info");
}

async function maybePersistAdvisorModel(args: {
  ctx: ExtensionContext;
  env: NodeJS.ProcessEnv;
  runtime: AdvisorSessionRuntime;
  epoch: number;
  signal: AbortSignal;
  model: string;
  effort?: SubagentEffort;
  sessionSummary: string;
  savedPrefix: string;
}): Promise<void> {
  const { ctx, env, runtime, epoch, signal, model, effort, sessionSummary, savedPrefix } = args;
  const saveChoice = await promptSubagentSaveTarget(ctx.ui, env, signal);
  if (runtime.sessionEpoch !== epoch || signal.aborted) return;
  if (saveChoice.cancelled || !saveChoice.saveTarget) {
    maybeNotifyStandbyStatus(ctx, resolveEffectiveAdvisorState(ctx, env), sessionSummary);
    return;
  }
  const teaHome = resolveTeaHome(env);
  const activeTeam = resolveSessionTeam(
    ctx,
    resolveEffectiveConfigCached(teaHome, ctx.cwd || process.cwd(), env).effective.team,
    env,
  );
  const targetPath =
    saveChoice.saveTarget === "shared" ? resolveSharedConfigPath(teaHome, env) : resolveLocalConfigPath(teaHome);
  const savedTeam = await persistTeamRoleUpdate(
    targetPath,
    saveChoice.saveTarget,
    "advisor",
    {
      model,
      ...(effort ? { effort } : {}),
    },
    activeTeam.profileId,
  );
  clearEffectiveConfigCache();
  if (runtime.sessionEpoch !== epoch || signal.aborted) return;
  if (!savedTeam.ok) {
    safeNotifyAdvisor(ctx, `${sessionSummary} Failed to save: ${savedTeam.error}`, "warning");
    return;
  }
  const savedToggle = await persistAdvisorConfig(targetPath, saveChoice.saveTarget, { enabled: true });
  if (runtime.sessionEpoch !== epoch || signal.aborted) return;
  if (!savedToggle.ok) {
    safeNotifyAdvisor(ctx, `${savedPrefix} to team.advisor, but failed to save advisor.enabled: ${savedToggle.error}`, "warning");
    return;
  }
  maybeNotifyStandbyStatus(ctx, resolveEffectiveAdvisorState(ctx, env), `${savedPrefix} and saved to ${savedTeam.configPath}`);
}

function resolveModelSupportsReasoning(
  ctx: ExtensionContext,
  modelRef: string,
  state: EffectiveAdvisorState,
): boolean {
  if (parseTeaRouteIdFromRef(modelRef)) return false;
  const resolved = resolveAdvisorTarget({
    modelRef,
    routes: state.routingRoutes,
    registry: ctx.modelRegistry,
    label: "Advisor",
  });
  if (!resolved.ok || resolved.kind === "route") return false;
  return resolveSubagentModelEfforts(resolved.model).length > 1;
}

async function applyInteractivePickerSelection(args: {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  env: NodeJS.ProcessEnv;
  runtime: AdvisorSessionRuntime;
  epoch: number;
  signal: AbortSignal;
  state: EffectiveAdvisorState;
  modelRef: string;
  pickedEffort?: SubagentEffort;
  skipSavePrompt?: boolean;
}): Promise<void> {
  const { pi, ctx, env, runtime, epoch, signal, state, modelRef, pickedEffort, skipSavePrompt } = args;
  const supportsReasoning = resolveModelSupportsReasoning(ctx, modelRef, state);
  const effort: SubagentEffort | null | undefined = supportsReasoning ? (pickedEffort ?? state.effort) : null;
  const displayEffort = typeof effort === "string" ? effort : undefined;
  const label = `${modelRef}${displayEffort ? ` (${displayEffort})` : ""}`;
  updateSessionAdvisorOverride(pi, ctx, {
    enabled: true,
    model: modelRef,
    ...(effort !== undefined ? { effort } : {}),
  });
  const nextState = resolveEffectiveAdvisorState(ctx, env);
  syncAdvisorUiStatus(ctx, nextState);

  if (skipSavePrompt) {
    maybeNotifyStandbyStatus(ctx, nextState, `Advisor set for this branch: ${label}`);
    return;
  }
  await maybePersistAdvisorModel({
    ctx,
    env,
    runtime,
    epoch,
    signal,
    model: modelRef,
    effort: displayEffort,
    sessionSummary: `Advisor set for this branch: ${label}`,
    savedPrefix: `Advisor set to ${label}`,
  });
}

async function handleInteractiveAdvisorPicker(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  runtime: AdvisorSessionRuntime,
): Promise<void> {
  const state = resolveEffectiveAdvisorState(ctx, env);
  if (!isInteractiveTuiMode(ctx)) {
    safeNotifyAdvisor(ctx, `${formatAdvisorStatusText(buildStatusSnapshot(state, runtime))}\n${ADVISOR_USAGE}`, "info");
    return;
  }

  runtime.pickerAbort?.abort();
  const pickerController = new AbortController();
  runtime.pickerAbort = pickerController;
  const epoch = runtime.sessionEpoch;
  try {
    const picked = await pickSubagentModelWithEffortCascade({
      ctx,
      title: "Select Advisor Model (or Smart Route)",
      targetLabel: "advisor",
      customGroups: loadModelGroupsSafe(ctx.cwd, env),
      currentModelRef: state.model,
      currentEffort: state.effort,
      clearLabel: "(disable advisor)",
      allowTeaVirtualRoutes: true,
      signal: pickerController.signal,
      env,
    });
    if (runtime.sessionEpoch !== epoch || pickerController.signal.aborted) return;
    if (picked.kind === "cancel") return;
    if (picked.kind === "no_models") {
      safeNotifyAdvisor(ctx, "No authenticated models found in model registry.", "warning");
      return;
    }

    if (picked.kind === "clear") {
      updateSessionAdvisorOverride(pi, ctx, { enabled: false });
      syncAdvisorUiStatus(ctx, resolveEffectiveAdvisorState(ctx, env));
      await maybePersistAdvisorToggle({
        ctx,
        env,
        runtime,
        epoch,
        signal: pickerController.signal,
        enabled: false,
        sessionSummary: "Advisor disabled for this branch.",
        savedPrefix: "Advisor disabled",
      });
      return;
    }

    await applyInteractivePickerSelection({
      pi,
      ctx,
      env,
      runtime,
      epoch,
      signal: pickerController.signal,
      state,
      modelRef: picked.modelRef,
      pickedEffort: picked.effort,
      skipSavePrompt: picked.skipSavePrompt,
    });
  } finally {
    if (runtime.pickerAbort === pickerController) runtime.pickerAbort = null;
  }
}

function validateAdvisorEffortArg(args: {
  ctx: ExtensionContext;
  canonicalRef: string;
  isRoute: boolean;
  supportedEfforts: readonly SubagentEffort[];
  effortArg: string | undefined;
  fallbackEffort: SubagentEffort | undefined;
}): { ok: true; effortPatch: SubagentEffort | null | undefined; nextEffort: SubagentEffort | undefined } | { ok: false } {
  const { ctx, canonicalRef, isRoute, supportedEfforts, effortArg, fallbackEffort } = args;
  const supportsReasoning = !isRoute && supportedEfforts.length > 1;
  if (effortArg && !supportsReasoning) {
    safeNotifyAdvisor(
      ctx,
      isRoute
        ? `Smart route ${sanitizeTerminalInlineText(canonicalRef)} manages its own tier effort; ignoring "${effortArg}".`
        : `Model ${sanitizeTerminalInlineText(canonicalRef)} does not support reasoning effort; ignoring "${effortArg}".`,
      "warning",
    );
  } else if (effortArg && !supportedEfforts.includes(effortArg as SubagentEffort)) {
    safeNotifyAdvisor(
      ctx,
      `Effort "${effortArg}" is not supported by ${sanitizeTerminalInlineText(canonicalRef)} (supported: ${supportedEfforts.join(", ")}).`,
      "warning",
    );
    return { ok: false };
  }
  return {
    ok: true,
    effortPatch: supportsReasoning ? (effortArg as SubagentEffort | undefined) : null,
    nextEffort: supportsReasoning ? ((effortArg as SubagentEffort | undefined) ?? fallbackEffort) : undefined,
  };
}

async function handleAdvisorModelArg(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  rawParts: readonly string[],
): Promise<void> {
  const modelArg = rawParts[0] ?? "";
  const effortArg = rawParts[1]?.toLowerCase();
  if (rawParts.length > 2) { safeNotifyAdvisor(ctx, ADVISOR_USAGE, "warning"); return; }
  if (effortArg && !VALID_EFFORT_SET.has(effortArg)) {
    safeNotifyAdvisor(ctx, `Invalid effort "${effortArg}". Valid values: ${VALID_SUBAGENT_EFFORTS.join(", ")}.`, "warning");
    return;
  }
  const state = resolveEffectiveAdvisorState(ctx, env);
  const resolved = resolveAdvisorTarget({
    modelRef: modelArg, routes: state.routingRoutes, registry: ctx.modelRegistry, label: "Advisor",
  });
  if (!resolved.ok) { safeNotifyAdvisor(ctx, `[advisor] ${resolved.error}`, "error"); return; }

  const isRoute = resolved.kind === "route";
  const canonicalRef = isRoute ? resolved.routeRef : resolved.modelRef;
  const supportedEfforts = isRoute ? ["off" as SubagentEffort] : resolveSubagentModelEfforts(resolved.model);
  const checked = validateAdvisorEffortArg({
    ctx, canonicalRef, isRoute, supportedEfforts, effortArg, fallbackEffort: state.effort,
  });
  if (!checked.ok) return;

  updateSessionAdvisorOverride(pi, ctx, {
    enabled: true,
    model: canonicalRef,
    ...(checked.effortPatch !== undefined ? { effort: checked.effortPatch } : {}),
  });
  const nextState = resolveEffectiveAdvisorState(ctx, env);
  syncAdvisorUiStatus(ctx, nextState);
  maybeNotifyStandbyStatus(
    ctx,
    nextState,
    `Advisor set on this branch: ${sanitizeTerminalInlineText(canonicalRef)}${checked.nextEffort ? ` (${checked.nextEffort})` : ""}. Use /team to save persistently`,
  );
}

const HELP_FLAGS = new Set(["help", "-h", "--help"]);
const NO_ARG_SUBCOMMANDS = new Set(["status", "off", "reset", "cancel"]);

function handleNoArgAdvisorSubcommand(
  head: string,
  parts: readonly string[],
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  runtime: AdvisorSessionRuntime,
): boolean {
  if (HELP_FLAGS.has(head)) {
    safeNotifyAdvisor(ctx, ADVISOR_USAGE, parts.length > 1 ? "warning" : "info");
    return true;
  }
  if (!NO_ARG_SUBCOMMANDS.has(head)) return false;
  if (parts.length > 1) {
    safeNotifyAdvisor(ctx, ADVISOR_USAGE, "warning");
    return true;
  }
  if (head === "status") {
    safeNotifyAdvisor(ctx, formatAdvisorStatusText(buildStatusSnapshot(resolveEffectiveAdvisorState(ctx, env), runtime)), "info");
    return true;
  }
  if (head === "cancel") {
    const active = runtime.manualAbort;
    active?.abort();
    safeNotifyAdvisor(ctx, active ? "Cancelling in-flight /advisor ask consultation…" : "No /advisor ask consultation is currently in progress.", "info");
    return true;
  }
  if (head === "off") {
    updateSessionAdvisorOverride(pi, ctx, { enabled: false });
    syncAdvisorUiStatus(ctx, resolveEffectiveAdvisorState(ctx, env));
    safeNotifyAdvisor(ctx, "Advisor disabled on this branch.", "info");
    return true;
  }
  updateSessionAdvisorOverride(pi, ctx, { reset: true });
  const next = resolveEffectiveAdvisorState(ctx, env);
  syncAdvisorUiStatus(ctx, next);
  const desc = !next.enabled
    ? "disabled"
    : next.active
      ? `active: ${next.model ?? "unset"}`
      : `standby (${next.standbyReason ?? "inactive"}: ${next.model ?? "unset"})`;
  safeNotifyAdvisor(ctx, `Advisor reset to team config (${desc}).`, "info");
  return true;
}

export function registerAdvisorCommands(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv,
  runtime: AdvisorSessionRuntime,
): void {
  registerAdvisorManualRenderer(pi);

  pi.registerCommand("advisor", {
    description: "Configure or consult Model Advisor: /advisor [on | off | status | reset | ask <question> | cancel | help | <provider/model|tea/route> [effort]]",
    getArgumentCompletions: getAdvisorArgumentCompletions,
    async handler(args, ctx) {
      const trimmed = args.trim();
      if (!trimmed) {
        await handleInteractiveAdvisorPicker(pi, ctx, env, runtime);
        return;
      }

      const parts = trimmed.split(/\s+/);
      const head = (parts[0] ?? "").toLowerCase();

      if (handleNoArgAdvisorSubcommand(head, parts, pi, ctx, env, runtime)) return;

      if (head === "on") {
        if (parts.length > 1) {
          await handleAdvisorModelArg(pi, ctx, env, parts.slice(1));
          return;
        }
        const current = resolveEffectiveAdvisorState(ctx, env);
        if (!current.model) {
          await handleInteractiveAdvisorPicker(pi, ctx, env, runtime);
          return;
        }
        const resolved = resolveAdvisorTarget({
          modelRef: current.model,
          routes: current.routingRoutes,
          registry: ctx.modelRegistry,
          label: "Advisor",
        });
        if (!resolved.ok) {
          safeNotifyAdvisor(ctx, `[advisor] ${resolved.error}`, "error");
          return;
        }
        updateSessionAdvisorOverride(pi, ctx, { enabled: true });
        const nextState = resolveEffectiveAdvisorState(ctx, env);
        syncAdvisorUiStatus(ctx, nextState);
        const ref = resolved.kind === "route" ? resolved.routeRef : resolved.modelRef;
        maybeNotifyStandbyStatus(ctx, nextState, `Advisor enabled on this branch: ${ref}`);
        return;
      }

      if (head === "ask") {
        await handleManualAdvisorAsk(pi, ctx, env, runtime, trimmed.slice(parts[0]!.length).trim());
        return;
      }

      await handleAdvisorModelArg(pi, ctx, env, parts);
    },
  });
}
