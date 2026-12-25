import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import { type RouteDefinitionConfig, type SubagentEffort, VALID_SUBAGENT_EFFORTS } from "../../../core/config-schema.js";
import { resolveEffectiveConfigCached } from "../../../core/config/config-cache.js";
import type { AdvisorContextEntryLike, AdvisorSessionStateSnapshot } from "../../../core/config/advisor/context.js";
import {
  type AdvisorConsultationSuccess,
  AdvisorSummaryCache,
} from "../../../core/config/advisor/engine.js";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import { toPiUsageRecord } from "../../../core/guard/session/usage-bridge.js";
import { isPlanExtensionEnabled, readSessionPlanState } from "../../plan/plan-state.js";
import {
  findLatestBranchCustomEntryData,
  isInteractiveTuiMode,
  readSessionReadonlyMode,
} from "../../session/branch-state.js";

export const ADVISOR_OVERRIDE_ENTRY_TYPE = "tea-advisor-override";
export const ADVISOR_NOTICE_MESSAGE_TYPE = "tea-advisor-notice";
export const ADVISOR_MANUAL_MESSAGE_TYPE = "tea-advisor-manual";
export const ADVISOR_STATUS_KEY = "tea-advisor";

const VALID_EFFORT_SET = new Set<SubagentEffort>(VALID_SUBAGENT_EFFORTS);

export interface AdvisorBranchOverride {
  readonly enabled?: boolean;
  readonly model?: string | null;
  readonly effort?: SubagentEffort | null;
  readonly reset?: boolean;
}

export interface EffectiveAdvisorState {
  readonly enabled: boolean;
  readonly model?: string;
  readonly effort?: SubagentEffort;
  readonly summaryModel?: string;
  readonly maxContextChars: number;
  readonly maxCallsPerTurn: number;
  readonly source: "session-override" | "config";
  readonly routingRoutes: readonly RouteDefinitionConfig[];
}

export interface AdvisorSessionRuntime {
  sessionEpoch: number;
  callsThisTurn: number;
  sessionCalls: number;
  manualCalls: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCostUsd: number;
  lastAnnouncedKey: string | null;
  readonly summaryCache: AdvisorSummaryCache;
  manualAbort: AbortController | null;
  pickerAbort: AbortController | null;
}

export function createAdvisorSessionRuntime(): AdvisorSessionRuntime {
  return {
    sessionEpoch: 0,
    callsThisTurn: 0,
    sessionCalls: 0,
    manualCalls: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCostUsd: 0,
    lastAnnouncedKey: null,
    summaryCache: new AdvisorSummaryCache(),
    manualAbort: null,
    pickerAbort: null,
  };
}

export function readSessionAdvisorOverride(ctx: ExtensionContext): AdvisorBranchOverride | undefined {
  const raw = findLatestBranchCustomEntryData<Record<string, unknown>>(ctx, [ADVISOR_OVERRIDE_ENTRY_TYPE]);
  if (!raw || typeof raw !== "object" || raw.reset === true) return undefined;
  const out: { enabled?: boolean; model?: string | null; effort?: SubagentEffort | null } = {};
  if (typeof raw.enabled === "boolean") out.enabled = raw.enabled;
  if (raw.model === null) out.model = null;
  else if (typeof raw.model === "string" && raw.model.trim()) out.model = raw.model.trim();
  if (raw.effort === null) out.effort = null;
  else if (typeof raw.effort === "string" && VALID_EFFORT_SET.has(raw.effort as SubagentEffort)) {
    out.effort = raw.effort as SubagentEffort;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function persistSessionAdvisorOverride(pi: ExtensionAPI, override: AdvisorBranchOverride): void {
  pi.appendEntry(ADVISOR_OVERRIDE_ENTRY_TYPE, override);
}

export function updateSessionAdvisorOverride(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  patch: AdvisorBranchOverride,
): void {
  if (patch.reset) {
    persistSessionAdvisorOverride(pi, { reset: true });
    return;
  }
  const prev = readSessionAdvisorOverride(ctx) ?? {};
  const merged: AdvisorBranchOverride = {
    ...(prev.enabled !== undefined ? { enabled: prev.enabled } : {}),
    ...("model" in prev ? { model: prev.model } : {}),
    ...("effort" in prev ? { effort: prev.effort } : {}),
    ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
    ...("model" in patch ? { model: patch.model } : {}),
    ...("effort" in patch ? { effort: patch.effort } : {}),
  };
  persistSessionAdvisorOverride(pi, merged);
}

export function resolveEffectiveAdvisorState(
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
): EffectiveAdvisorState {
  const teaHome = resolveTeaHome(env);
  const { effective } = resolveEffectiveConfigCached(teaHome, ctx.cwd || process.cwd(), env);
  const base = effective.advisor;
  const override = readSessionAdvisorOverride(ctx);

  const enabled = override?.enabled !== undefined ? override.enabled : base.enabled;
  const model =
    override && "model" in override
      ? (override.model ?? undefined)
      : base.model;
  const effort =
    override && "effort" in override
      ? (override.effort ?? undefined)
      : base.effort;

  return {
    enabled,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(base.summaryModel ? { summaryModel: base.summaryModel } : {}),
    maxContextChars: base.maxContextChars,
    maxCallsPerTurn: base.maxCallsPerTurn,
    source: override ? "session-override" : "config",
    routingRoutes: effective.routing.routes,
  };
}

export function syncAdvisorUiStatus(
  ctx: ExtensionContext,
  state: EffectiveAdvisorState,
  busyPhase?: string,
): void {
  if (!isInteractiveTuiMode(ctx)) return;
  const ui = ctx.ui as { setStatus?: (key: string, text: string | undefined) => void } | undefined;
  if (typeof ui?.setStatus !== "function") return;
  if (busyPhase) {
    ui.setStatus(ADVISOR_STATUS_KEY, `[advisor: ${sanitizeTerminalInlineText(busyPhase)}]`);
    return;
  }
  if (!state.enabled || !state.model) {
    ui.setStatus(ADVISOR_STATUS_KEY, undefined);
    return;
  }
  const shortModel = state.model.includes("/") ? state.model.slice(state.model.indexOf("/") + 1) : state.model;
  const label = state.effort ? `${shortModel}·${state.effort}` : shortModel;
  ui.setStatus(ADVISOR_STATUS_KEY, `advisor: ${sanitizeTerminalInlineText(label)}`);
}

export function restoreLastAnnouncedAdvisorKey(ctx: ExtensionContext): string | null {
  const sm = ctx.sessionManager as {
    buildContextEntries?: () => ReadonlyArray<{ type?: unknown; customType?: unknown; details?: { key?: unknown } }>;
    getBranch?: () => ReadonlyArray<{ type?: unknown; customType?: unknown; details?: { key?: unknown } }>;
    getEntries?: () => ReadonlyArray<{ type?: unknown; customType?: unknown; details?: { key?: unknown } }>;
  } | undefined;
  const entries =
    typeof sm?.buildContextEntries === "function"
      ? sm.buildContextEntries()
      : typeof sm?.getBranch === "function"
        ? sm.getBranch()
        : sm?.getEntries?.() ?? [];
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry?.type === "custom_message" && entry.customType === ADVISOR_NOTICE_MESSAGE_TYPE) {
      if (typeof entry.details?.key === "string") return entry.details.key;
    }
  }
  return null;
}

export function buildAdvisorTransitionNotice(
  state: EffectiveAdvisorState,
  lastAnnouncedKey: string | null,
): {
  readonly nextKey: string | null;
  readonly message?: {
    customType: string;
    content: string;
    display: false;
    details: { key: string; enabled: boolean; model?: string };
  };
} {
  const active = Boolean(state.enabled && state.model);
  if (!active) {
    if (!lastAnnouncedKey || lastAnnouncedKey === "off") return { nextKey: lastAnnouncedKey };
    return {
      nextKey: "off",
      message: {
        customType: ADVISOR_NOTICE_MESSAGE_TYPE,
        content: "[tea-advisor] Model Advisor is now OFF. Do not call the advisor tool until re-enabled.",
        display: false,
        details: { key: "off", enabled: false },
      },
    };
  }

  const key = `on:${state.model}:${state.effort ?? ""}:${state.maxCallsPerTurn}`;
  if (lastAnnouncedKey === key) return { nextKey: key };
  const effortSuffix = state.effort ? ` (effort: ${state.effort})` : "";
  const content = [
    `[tea-advisor] Model Advisor is ACTIVE using ${state.model}${effortSuffix} (limit: ${state.maxCallsPerTurn} calls/turn).`,
    "- Consult the `advisor` tool before committing to major architectural tradeoffs, when stuck on recurring errors, or for a final blind-spot review on complex multi-step work.",
    "- Do NOT call `advisor` for trivial file reads, routine edits, or simple syntax fixes.",
    "- The advisor sees budgeted session context without tool access; treat its advice as a second opinion and verify against local code before editing.",
  ].join("\n");
  return {
    nextKey: key,
    message: {
      customType: ADVISOR_NOTICE_MESSAGE_TYPE,
      content,
      display: false,
      details: { key, enabled: true, model: state.model },
    },
  };
}

export function readAdvisorContextEntries(ctx: ExtensionContext): readonly AdvisorContextEntryLike[] {
  const sm = ctx.sessionManager as {
    buildContextEntries?: () => ReadonlyArray<unknown>;
    getBranch?: () => ReadonlyArray<unknown>;
    getEntries?: () => ReadonlyArray<unknown>;
  } | undefined;
  const raw =
    typeof sm?.buildContextEntries === "function"
      ? sm.buildContextEntries()
      : typeof sm?.getBranch === "function"
        ? sm.getBranch()
        : sm?.getEntries?.() ?? [];
  return raw as readonly AdvisorContextEntryLike[];
}

export function collectAdvisorSessionState(
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
): AdvisorSessionStateSnapshot {
  let planPhase: AdvisorSessionStateSnapshot["planPhase"] = "idle";
  try {
    if (ctx.cwd && isPlanExtensionEnabled(ctx.cwd, env)) {
      planPhase = readSessionPlanState(ctx).phase;
    }
  } catch {
    planPhase = "idle";
  }
  let configReadonly = false;
  try {
    if (ctx.cwd) {
      configReadonly = resolveEffectiveConfigCached(resolveTeaHome(env), ctx.cwd, env).effective.guardrails.readonly;
    }
  } catch {
    configReadonly = false;
  }
  const model = ctx.model as { provider?: unknown; id?: unknown } | undefined;
  const mainModelRef =
    typeof model?.provider === "string" && typeof model?.id === "string"
      ? `${model.provider}/${model.id}`
      : undefined;
  return {
    cwd: ctx.cwd,
    ...(mainModelRef ? { mainModelRef } : {}),
    planPhase,
    readonlyMode: readSessionReadonlyMode(ctx) || configReadonly,
  };
}

export function recordAdvisorUsageAndStats(
  pi: ExtensionAPI,
  runtime: AdvisorSessionRuntime,
  result: AdvisorConsultationSuccess,
  manual: boolean,
): { inputTokens: number; outputTokens: number; costUsd: number } {
  if (manual) runtime.manualCalls += 1;
  else runtime.sessionCalls += 1;

  let inputTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;

  const append = (kind: string, modelRef: string, usage: AdvisorConsultationSuccess["usage"], note: string) => {
    const rec = toPiUsageRecord({ kind, modelRef, usage, note });
    if (!rec) return;
    inputTokens += rec.usage.input + rec.usage.cacheRead + rec.usage.cacheWrite;
    outputTokens += rec.usage.output;
    costUsd += rec.usage.cost.total;
    if (typeof pi.appendUsage === "function") {
      try {
        pi.appendUsage(rec);
      } catch (err) {
        void err;
      }
    }
  };

  if (result.summaryUsage) {
    append("advisor-summary", result.summaryUsage.modelRef, result.summaryUsage.usage, "advisor:summary");
  }
  append("advisor", result.modelRef, result.usage, manual ? "advisor:manual" : "advisor");

  runtime.totalInputTokens += inputTokens;
  runtime.totalOutputTokens += outputTokens;
  runtime.totalCostUsd += costUsd;
  return { inputTokens, outputTokens, costUsd };
}
