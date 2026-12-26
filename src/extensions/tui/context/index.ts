import type {
  BuildSystemPromptOptions,
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ToolInfo,
} from "@earendil-works/pi-coding-agent";
import {
  type ContextViewerSnapshot,
  buildContextViewerSnapshot,
  formatContextSnapshotPlainText,
} from "../../../core/tui/context/snapshot.js";
import { isInteractiveTuiMode, readSelectedModel } from "../../session/branch-state.js";
import { openContextViewerPanel } from "./panel-host.js";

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
      const entries = sm.buildContextEntries();
      return entries
        .map((e) => (e.type === "message" ? e.message : undefined))
        .filter((m) => m !== undefined);
    } catch (err) {
      void err;
      return [];
    }
  }
  return [];
}

function captureContextSnapshot(pi: ExtensionAPI, ctx: ExtensionCommandContext): ContextViewerSnapshot {
  let systemPromptText = "";
  if (typeof ctx.getSystemPrompt === "function") {
    try { systemPromptText = ctx.getSystemPrompt(); } catch { systemPromptText = ""; }
  }
  let systemPromptOptions: BuildSystemPromptOptions | undefined;
  if (typeof ctx.getSystemPromptOptions === "function") {
    try { systemPromptOptions = ctx.getSystemPromptOptions(); } catch { systemPromptOptions = undefined; }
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
  });
}

export function registerContextViewerExtension(pi: ExtensionAPI): void {
  let sessionEpoch = 0;
  let activeCloser: (() => void) | null = null;

  const closeActive = () => {
    sessionEpoch += 1;
    const closer = activeCloser;
    activeCloser = null;
    closer?.();
  };

  pi.on("session_start", closeActive);
  pi.on("session_tree", closeActive);
  pi.on("session_shutdown", closeActive);

  pi.registerCommand("context", {
    description: "Inspect active context token breakdown (system prompt, rules, skills, tools, messages)",
    async handler(_args, ctx) {
      const snapshot = captureContextSnapshot(pi, ctx);
      if (!isInteractiveTuiMode(ctx) || typeof ctx.ui?.custom !== "function") {
        ctx.ui?.notify?.(formatContextSnapshotPlainText(snapshot), "info");
        return;
      }
      if (activeCloser) return;
      await openContextViewerPanel({
        ctx,
        snapshot,
        signal: ctx.signal,
        getEpoch: () => sessionEpoch,
        setActiveCloser: (close) => { activeCloser = close; },
        clearActiveCloser: (close) => { if (activeCloser === close) activeCloser = null; },
      });
    },
  });
}
