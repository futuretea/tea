import type {
  BuildSystemPromptOptions,
  ExtensionAPI,
  ExtensionContext,
  ToolInfo,
} from "@earendil-works/pi-coding-agent";
import {
  COMPACTION_CACHE_WATERMARK_ENTRY_TYPE,
  applyMonotonicToolOutputClearing,
  readLatestCompactionWatermark,
} from "../../../core/config/compaction/tool-output-clearing.js";
import { resolveEffectiveConfigCached } from "../../../core/config/config-cache.js";
import {
  type ContextPanelTab,
  TUI_OPEN_CONTEXT_PANEL_EVENT,
} from "../../../core/config/display-config.js";
import { resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import { applyShakeDeltasToMessages, readActiveShakeDeltas } from "../../../core/guard/shake/project.js";
import {
  type ContextViewerShakeSnapshot,
  type ContextViewerSnapshot,
  buildContextViewerSnapshot,
  formatContextSnapshotPlainText,
} from "../../../core/tui/context/snapshot.js";
import { formatCompactTokens } from "../../../core/tui/tui-primitives.js";
import { getSessionBranchEntries, isInteractiveTuiMode, readSelectedModel } from "../../session/branch-state.js";
import {
  executeSessionShake,
  executeSessionShakeUndo,
  previewSessionShake,
} from "../../session/shake/executor.js";
import {
  type ContextViewerShakeMutationOutcome,
  type TeaContextViewerPanel,
  openContextViewerPanel,
} from "./panel-host.js";

interface ContextViewerRuntime {
  sessionEpoch: number;
  activeCloser: (() => void) | null;
  activePanel: TeaContextViewerPanel | null;
  openingOwnPanel: boolean;
  otherPromptDepth: number;
  unsubOpenEvent: (() => void) | null;
}

function resolveModelLabel(ctx: ExtensionContext): string | undefined {
  const model = isInteractiveTuiMode(ctx) ? readSelectedModel(ctx) : ctx.model;
  if (!model || typeof model !== "object") return undefined;
  const provider = typeof model.provider === "string" ? model.provider : "";
  const id = typeof model.id === "string" ? model.id : "";
  if (provider && id) return `${provider}/${id}`;
  return id || provider || undefined;
}

function isToolOutputClearingEnabled(ctx: ExtensionContext, env: NodeJS.ProcessEnv): boolean {
  try {
    const cwd = typeof ctx.cwd === "string" && ctx.cwd ? ctx.cwd : process.cwd();
    return resolveEffectiveConfigCached(resolveTeaHome(env), cwd, env).effective.compactionCache.toolOutputClearing;
  } catch (err) {
    void err;
    return true;
  }
}

function readProjectedMessages(ctx: ExtensionContext, env: NodeJS.ProcessEnv): readonly unknown[] {
  const sm = ctx.sessionManager;
  if (!sm) return [];
  let rawMessages: readonly unknown[] = [];
  if (typeof sm.buildSessionProjection === "function") {
    try {
      const proj = sm.buildSessionProjection();
      if (Array.isArray(proj?.messages)) rawMessages = proj.messages;
    } catch (err) {
      void err;
    }
  } else if (typeof sm.buildContextEntries === "function") {
    try {
      rawMessages = sm.buildContextEntries()
        .map((e) => (e.type === "message" ? e.message : undefined))
        .filter((m) => m !== undefined);
    } catch (err) {
      void err;
    }
  }
  const branchEntries = getSessionBranchEntries(ctx);
  const watermark = isToolOutputClearingEnabled(ctx, env) ? readLatestCompactionWatermark(branchEntries) : undefined;
  const afterWatermark = watermark ? applyMonotonicToolOutputClearing(rawMessages, watermark).messages : rawMessages;
  const activeDeltas = readActiveShakeDeltas(branchEntries);
  return activeDeltas.length > 0 ? applyShakeDeltasToMessages(afterWatermark, activeDeltas).messages : afterWatermark;
}

function findLastAnsweredAssistantIndex(branchEntries: readonly unknown[]): number {
  for (let i = branchEntries.length - 1; i >= 0; i -= 1) {
    const entry = branchEntries[i];
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as { type?: unknown; message?: { role?: unknown; stopReason?: unknown } };
    if (
      rec.type === "message" &&
      rec.message?.role === "assistant" &&
      rec.message.stopReason !== "aborted" &&
      rec.message.stopReason !== "error"
    ) {
      return i;
    }
  }
  return -1;
}

function hasPostAssistantContextMutation(branchEntries: readonly unknown[]): boolean {
  const lastAssistantIdx = findLastAnsweredAssistantIndex(branchEntries);
  for (let i = lastAssistantIdx + 1; i < branchEntries.length; i += 1) {
    const entry = branchEntries[i];
    if (entry && typeof entry === "object" && (entry as { type?: unknown; customType?: unknown }).type === "custom" && (entry as { customType?: unknown }).customType === COMPACTION_CACHE_WATERMARK_ENTRY_TYPE) {
      return true;
    }
  }
  const beforeIds = readActiveShakeDeltas(branchEntries.slice(0, lastAssistantIdx + 1)).map((d) => d.deltaId);
  const nowIds = readActiveShakeDeltas(branchEntries).map((d) => d.deltaId);
  return beforeIds.length !== nowIds.length || beforeIds.some((id, idx) => id !== nowIds[idx]);
}

function readSessionEntries(ctx: ExtensionContext): readonly unknown[] {
  const sm = ctx.sessionManager as { getEntries?: () => readonly unknown[] } | undefined;
  if (typeof sm?.getEntries !== "function") return [];
  try { return sm.getEntries(); } catch { return []; }
}

function captureShakeSnapshot(ctx: ExtensionContext, env: NodeJS.ProcessEnv): ContextViewerShakeSnapshot | undefined {
  try {
    const preview = previewSessionShake(ctx, env, { mode: "auto" });
    return {
      plan: preview.plan,
      cacheImpact: preview.cacheImpact,
      activeDeltaCount: preview.activeDeltas.length,
      cumulativeFreedTokens: preview.activeDeltas.reduce((sum, d) => sum + d.tokensFreed, 0),
      latestDeltaId: preview.activeDeltas.at(-1)?.deltaId,
    };
  } catch {
    return undefined;
  }
}

function captureContextSnapshot(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
): ContextViewerSnapshot {
  let systemPromptText = "";
  if (typeof ctx.getSystemPrompt === "function") {
    try { systemPromptText = ctx.getSystemPrompt(); } catch { systemPromptText = ""; }
  }
  let systemPromptOptions: BuildSystemPromptOptions | undefined;
  const cmdCtx = ctx as ExtensionContext & { getSystemPromptOptions?: () => BuildSystemPromptOptions | undefined };
  if (typeof cmdCtx.getSystemPromptOptions === "function") {
    try { systemPromptOptions = cmdCtx.getSystemPromptOptions(); } catch { systemPromptOptions = undefined; }
  }
  let usage: ReturnType<ExtensionContext["getContextUsage"]>;
  if (typeof ctx.getContextUsage === "function") {
    try { usage = ctx.getContextUsage(); } catch { usage = undefined; }
  }
  let activeToolNames: string[] | undefined;
  if (typeof pi.getActiveTools === "function") {
    try { activeToolNames = pi.getActiveTools(); } catch { activeToolNames = undefined; }
  }
  let allTools: ToolInfo[] | undefined;
  if (typeof pi.getAllTools === "function") {
    try { allTools = pi.getAllTools(); } catch { allTools = undefined; }
  }

  const branchEntries = getSessionBranchEntries(ctx);
  const effectiveUsage =
    usage && hasPostAssistantContextMutation(branchEntries)
      ? { tokens: null, contextWindow: usage.contextWindow, percent: null }
      : usage;

  return buildContextViewerSnapshot({
    modelLabel: resolveModelLabel(ctx),
    usage: effectiveUsage,
    systemPromptText,
    systemPromptOptions,
    activeToolNames,
    allTools,
    sessionMessages: readProjectedMessages(ctx, env),
    sessionEntries: readSessionEntries(ctx),
    shake: captureShakeSnapshot(ctx, env),
  });
}

function parseInitialTab(args: string): ContextPanelTab {
  const head = args.trim().toLowerCase();
  if (head === "shake" || head === "shaken" || head === "trim") return "shake";
  return head === "usage" || head === "cache" || head === "tokens" ? "usage" : "context";
}

function closeActivePanel(runtime: ContextViewerRuntime): void {
  runtime.sessionEpoch += 1;
  const closer = runtime.activeCloser;
  runtime.activeCloser = null;
  runtime.activePanel = null;
  closer?.();
}

async function openContextPanel(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv,
  runtime: ContextViewerRuntime,
  ctx: ExtensionContext,
  initialTab: ContextPanelTab,
  signal?: AbortSignal,
): Promise<void> {
  const snapshot = captureContextSnapshot(pi, ctx, env);
  if (!isInteractiveTuiMode(ctx) || typeof ctx.ui?.custom !== "function") {
    ctx.ui?.notify?.(formatContextSnapshotPlainText(snapshot), "info");
    return;
  }
  if (runtime.activeCloser || runtime.openingOwnPanel) return;
  runtime.openingOwnPanel = true;
  const onApplyShake = (selectedIds: ReadonlySet<string>): ContextViewerShakeMutationOutcome | null => {
    const res = executeSessionShake(pi, ctx, env, {
      mode: "auto",
      reason: "context-panel",
      selectedRegionIds: selectedIds,
    });
    const nextSnap = captureContextSnapshot(pi, ctx, env);
    if (!res.applied) return { snapshot: nextSnap, message: "No eligible changes applied." };
    return {
      snapshot: nextSnap,
      message: `✓ Shaken -~${formatCompactTokens(res.plan.tokensFreed)} tok (${res.plan.items.length} item(s)) · press u to undo`,
    };
  };
  const onUndoShake = (): ContextViewerShakeMutationOutcome | null => {
    const res = executeSessionShakeUndo(pi, ctx);
    const nextSnap = captureContextSnapshot(pi, ctx, env);
    if (!res.undone || !res.target) return { snapshot: nextSnap, message: "Nothing to undo." };
    return {
      snapshot: nextSnap,
      message: `↩ Undid shake ${res.target.deltaId} (restored ~${formatCompactTokens(res.target.tokensFreed)} tok)`,
    };
  };
  try {
    await openContextViewerPanel({
      ctx,
      snapshot,
      initialTab,
      signal,
      getEpoch: () => runtime.sessionEpoch,
      setActivePanel: (panel) => { runtime.activePanel = panel; },
      setActiveCloser: (close) => { runtime.activeCloser = close; },
      clearActiveCloser: (close) => { if (runtime.activeCloser === close) runtime.activeCloser = null; },
      onApplyShake,
      onUndoShake,
    });
  } finally {
    runtime.openingOwnPanel = false;
  }
}

function handleOpenPanelEvent(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv,
  runtime: ContextViewerRuntime,
  payload: unknown,
): void {
  if (!payload || typeof payload !== "object") return;
  const rec = payload as { tab?: unknown; ctx?: ExtensionContext };
  const tab: ContextPanelTab = rec.tab === "usage" ? "usage" : rec.tab === "shake" ? "shake" : "context";
  if (runtime.activePanel) {
    if (runtime.activePanel.isBuried) return;
    if (runtime.activePanel.activeTab === tab) closeActivePanel(runtime);
    else runtime.activePanel.switchTab(tab);
    return;
  }
  if (runtime.openingOwnPanel || runtime.otherPromptDepth > 0 || !rec.ctx) return;
  void openContextPanel(pi, env, runtime, rec.ctx, tab).catch((err: unknown) => { void err; });
}

function subscribeOpenEvent(pi: ExtensionAPI, env: NodeJS.ProcessEnv, runtime: ContextViewerRuntime): void {
  if (runtime.unsubOpenEvent || typeof pi.events?.on !== "function") return;
  const unsub = pi.events.on(TUI_OPEN_CONTEXT_PANEL_EVENT, (payload: unknown) => {
    handleOpenPanelEvent(pi, env, runtime, payload);
  });
  runtime.unsubOpenEvent = typeof unsub === "function" ? unsub : null;
}

function wireContextLifecycleHooks(pi: ExtensionAPI, env: NodeJS.ProcessEnv, runtime: ContextViewerRuntime): void {
  pi.on("ui_prompt_start", () => {
    if (!runtime.openingOwnPanel && !runtime.activePanel) runtime.otherPromptDepth += 1;
  });
  pi.on("ui_prompt_end", () => {
    if (!runtime.openingOwnPanel && !runtime.activePanel && runtime.otherPromptDepth > 0) runtime.otherPromptDepth -= 1;
  });
  pi.on("session_start", () => {
    runtime.otherPromptDepth = 0;
    closeActivePanel(runtime);
    subscribeOpenEvent(pi, env, runtime);
  });
  pi.on("session_tree", () => {
    runtime.otherPromptDepth = 0;
    closeActivePanel(runtime);
  });
  pi.on("session_shutdown", () => {
    runtime.otherPromptDepth = 0;
    closeActivePanel(runtime);
    runtime.unsubOpenEvent?.();
    runtime.unsubOpenEvent = null;
  });
}

export function registerContextViewerExtension(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  const runtime: ContextViewerRuntime = {
    sessionEpoch: 0,
    activeCloser: null,
    activePanel: null,
    openingOwnPanel: false,
    otherPromptDepth: 0,
    unsubOpenEvent: null,
  };
  subscribeOpenEvent(pi, env, runtime);
  wireContextLifecycleHooks(pi, env, runtime);

  pi.registerCommand("context", {
    description: "Inspect context breakdown, interactively shake stale regions, and view usage: /context [shake|usage]",
    getArgumentCompletions(prefix) {
      if (prefix.includes(" ")) return null;
      const needle = prefix.trim().toLowerCase();
      const opts = [
        { value: "shake", label: "shake", description: "Open the interactive Shake surgical cleanup tab" },
        { value: "usage", label: "usage", description: "Open the Session Usage & Cache Health tab" },
      ].filter((o) => o.value.startsWith(needle));
      return opts.length > 0 ? opts : null;
    },
    async handler(args, ctx) {
      await openContextPanel(pi, env, runtime, ctx, parseInitialTab(args), ctx.signal);
    },
  });
}
