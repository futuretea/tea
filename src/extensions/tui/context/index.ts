import type {
  BuildSystemPromptOptions,
  ExtensionAPI,
  ExtensionContext,
  ToolInfo,
} from "@earendil-works/pi-coding-agent";
import {
  type ContextPanelTab,
  TUI_OPEN_CONTEXT_PANEL_EVENT,
} from "../../../core/config/display-config.js";
import {
  type ContextViewerSnapshot,
  buildContextViewerSnapshot,
  formatContextSnapshotPlainText,
} from "../../../core/tui/context/snapshot.js";
import { isInteractiveTuiMode, readSelectedModel } from "../../session/branch-state.js";
import { type TeaContextViewerPanel, openContextViewerPanel } from "./panel-host.js";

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

function readProjectedMessages(ctx: ExtensionContext): readonly unknown[] {
  const sm = ctx.sessionManager;
  if (!sm) return [];
  if (typeof sm.buildSessionProjection === "function") {
    try {
      const proj = sm.buildSessionProjection();
      if (Array.isArray(proj?.messages)) return proj.messages;
    } catch (err) {
      void err;
    }
  }
  if (typeof sm.buildContextEntries === "function") {
    try {
      return sm.buildContextEntries()
        .map((e) => (e.type === "message" ? e.message : undefined))
        .filter((m) => m !== undefined);
    } catch (err) {
      void err;
    }
  }
  return [];
}

function readSessionEntries(ctx: ExtensionContext): readonly unknown[] {
  const sm = ctx.sessionManager as { getEntries?: () => readonly unknown[] } | undefined;
  if (typeof sm?.getEntries !== "function") return [];
  try { return sm.getEntries(); } catch { return []; }
}

function captureContextSnapshot(pi: ExtensionAPI, ctx: ExtensionContext): ContextViewerSnapshot {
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

  return buildContextViewerSnapshot({
    modelLabel: resolveModelLabel(ctx),
    usage,
    systemPromptText,
    systemPromptOptions,
    activeToolNames,
    allTools,
    sessionMessages: readProjectedMessages(ctx),
    sessionEntries: readSessionEntries(ctx),
  });
}

function parseInitialTab(args: string): ContextPanelTab {
  const head = args.trim().toLowerCase();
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
  runtime: ContextViewerRuntime,
  ctx: ExtensionContext,
  initialTab: ContextPanelTab,
  signal?: AbortSignal,
): Promise<void> {
  const snapshot = captureContextSnapshot(pi, ctx);
  if (!isInteractiveTuiMode(ctx) || typeof ctx.ui?.custom !== "function") {
    ctx.ui?.notify?.(formatContextSnapshotPlainText(snapshot), "info");
    return;
  }
  if (runtime.activeCloser || runtime.openingOwnPanel) return;
  runtime.openingOwnPanel = true;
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
    });
  } finally {
    runtime.openingOwnPanel = false;
  }
}

function handleOpenPanelEvent(pi: ExtensionAPI, runtime: ContextViewerRuntime, payload: unknown): void {
  if (!payload || typeof payload !== "object") return;
  const rec = payload as { tab?: unknown; ctx?: ExtensionContext };
  const tab: ContextPanelTab = rec.tab === "usage" ? "usage" : "context";
  if (runtime.activePanel) {
    if (runtime.activePanel.isBuried) return;
    if (runtime.activePanel.activeTab === tab) closeActivePanel(runtime);
    else runtime.activePanel.switchTab(tab);
    return;
  }
  if (runtime.openingOwnPanel || runtime.otherPromptDepth > 0 || !rec.ctx) return;
  void openContextPanel(pi, runtime, rec.ctx, tab).catch((err: unknown) => { void err; });
}

function subscribeOpenEvent(pi: ExtensionAPI, runtime: ContextViewerRuntime): void {
  if (runtime.unsubOpenEvent || typeof pi.events?.on !== "function") return;
  const unsub = pi.events.on(TUI_OPEN_CONTEXT_PANEL_EVENT, (payload: unknown) => {
    handleOpenPanelEvent(pi, runtime, payload);
  });
  runtime.unsubOpenEvent = typeof unsub === "function" ? unsub : null;
}

function wireContextLifecycleHooks(pi: ExtensionAPI, runtime: ContextViewerRuntime): void {
  pi.on("ui_prompt_start", () => {
    if (!runtime.openingOwnPanel && !runtime.activePanel) runtime.otherPromptDepth += 1;
  });
  pi.on("ui_prompt_end", () => {
    if (!runtime.openingOwnPanel && !runtime.activePanel && runtime.otherPromptDepth > 0) runtime.otherPromptDepth -= 1;
  });
  pi.on("session_start", () => {
    runtime.otherPromptDepth = 0;
    closeActivePanel(runtime);
    subscribeOpenEvent(pi, runtime);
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

export function registerContextViewerExtension(pi: ExtensionAPI): void {
  const runtime: ContextViewerRuntime = {
    sessionEpoch: 0,
    activeCloser: null,
    activePanel: null,
    openingOwnPanel: false,
    otherPromptDepth: 0,
    unsubOpenEvent: null,
  };
  subscribeOpenEvent(pi, runtime);
  wireContextLifecycleHooks(pi, runtime);

  pi.registerCommand("context", {
    description: "Inspect active context window breakdown and session token/cache usage: /context [usage]",
    getArgumentCompletions(prefix) {
      if (prefix.includes(" ")) return null;
      const needle = prefix.trim().toLowerCase();
      return "usage".startsWith(needle)
        ? [{ value: "usage", label: "usage", description: "Open the Session Usage & Cache Health tab" }]
        : null;
    },
    async handler(args, ctx) {
      await openContextPanel(pi, runtime, ctx, parseInitialTab(args), ctx.signal);
    },
  });
}
