import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import { makeCachedLinesComponent } from "../../../core/tui/action-hint.js";
import { TeaHtmlNativeDaemon } from "../../../core/tui/html-view/native-daemon.js";
import {
  renderHtmlViewCallLines,
  renderHtmlViewResultLines,
} from "../../../core/tui/html-view/panel-render.js";
import {
  HTML_VIEW_PROMPT_SNIPPET,
  HTML_VIEW_TOOL_DESCRIPTION,
  HTML_VIEW_TOOL_NAME,
  HtmlViewParameters,
  type HtmlViewPanelOutcome,
  formatHtmlViewModelResult,
  normalizeHtmlViewRequest,
} from "../../../core/tui/html-view/schema.js";
import type { FooterThemeAdapter } from "../../../core/tui/tui-primitives.js";
import { isInteractiveTuiMode } from "../../session/branch-state.js";
import { type HtmlPanelCloseFn, type HtmlViewHostDeps, openHtmlViewInlinePanel } from "./panel-host.js";

function firstResultText(result: { content: ReadonlyArray<{ type: string; text?: string }> }): string {
  const hit = result.content.find((part) => part.type === "text" && typeof part.text === "string");
  return hit?.text ?? "";
}

function createHtmlViewCallComponent(
  args: unknown,
  theme: unknown,
  context: { state?: Record<string, unknown>; outputPad?: number },
) {
  const state = context.state;
  if (state) state.__teaHasHtmlViewResult = false;
  return makeCachedLinesComponent(
    (width) =>
      state?.__teaHasHtmlViewResult
        ? []
        : renderHtmlViewCallLines(args, width, theme as FooterThemeAdapter, context.outputPad),
    () => (state?.__teaHasHtmlViewResult ? 1 : 0),
  );
}

function createHtmlViewResultComponent(
  result: { content: ReadonlyArray<{ type: string; text?: string }>; details?: unknown },
  options: { expanded: boolean; isPartial: boolean },
  theme: unknown,
  context: { state?: Record<string, unknown>; outputPad?: number; keyHint?: (id: string, desc: string) => string },
) {
  if (context.state) context.state.__teaHasHtmlViewResult = true;
  const expandHint =
    typeof context.keyHint === "function" ? context.keyHint("app.tools.expand", "to expand") : undefined;
  return makeCachedLinesComponent((width) =>
    renderHtmlViewResultLines(result.details, firstResultText(result), width, theme as FooterThemeAdapter, {
      expanded: options.expanded,
      isPartial: options.isPartial,
      padX: context.outputPad,
      ...(expandHint ? { expandHint } : {}),
    }),
  );
}

function stripOuterQuotes(input: string): string {
  const trimmed = input.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function notifyCommandOutcome(ctx: ExtensionContext, outcome: HtmlViewPanelOutcome): void {
  if (typeof ctx.ui?.notify !== "function") return;
  switch (outcome.kind) {
    case "submitted": {
      const preview = sanitizeTerminalInlineText(outcome.serializedJson);
      const compact = preview.length > 160 ? `${preview.slice(0, 159)}…` : preview;
      ctx.ui.notify(`HTML submitted: ${compact}`, "info");
      return;
    }
    case "helper_unavailable":
    case "gui_unavailable":
      ctx.ui.notify(sanitizeTerminalInlineText(outcome.message), "warning");
      return;
    case "error":
      ctx.ui.notify(`HTML view failed: ${sanitizeTerminalInlineText(outcome.message)}`, "error");
      return;
    case "ui_unavailable":
      ctx.ui.notify("Interactive HTML view requires interactive TUI mode.", "warning");
      return;
    case "cancelled":
    case "aborted":
      return;
  }
}

interface HtmlViewPanelLifecycle {
  getEpoch(): number;
  tryAcquire(): number | null;
  setActiveClose(token: number, close: HtmlPanelCloseFn): void;
  release(token: number): void;
  getDaemon(executablePath: string, env: NodeJS.ProcessEnv): TeaHtmlNativeDaemon;
}

function registerHtmlViewTool(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv,
  deps: HtmlViewHostDeps,
  lifecycle: HtmlViewPanelLifecycle,
): void {
  pi.registerTool({
    name: HTML_VIEW_TOOL_NAME,
    label: "HTML View",
    description: HTML_VIEW_TOOL_DESCRIPTION,
    promptSnippet: HTML_VIEW_PROMPT_SNIPPET,
    parameters: HtmlViewParameters,
    exposure: "model-only",
    executionMode: "sequential",
    renderShell: "self",
    renderCall: (args, theme, context) =>
      createHtmlViewCallComponent(args, theme, context as { state?: Record<string, unknown>; outputPad?: number }),
    renderResult: (result, options, theme, context) =>
      createHtmlViewResultComponent(
        result,
        options,
        theme,
        context as {
          state?: Record<string, unknown>;
          outputPad?: number;
          keyHint?: (id: string, desc: string) => string;
        },
      ),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const normalized = normalizeHtmlViewRequest(params);
      if (!normalized.ok) throw new Error(normalized.error);
      if (signal?.aborted) {
        const formatted = formatHtmlViewModelResult(normalized.request, { kind: "aborted" });
        return { content: [{ type: "text", text: formatted.text }], details: formatted.details };
      }
      if (!isInteractiveTuiMode(ctx) || typeof ctx.ui?.custom !== "function") {
        const formatted = formatHtmlViewModelResult(normalized.request, { kind: "ui_unavailable" });
        return { content: [{ type: "text", text: formatted.text }], details: formatted.details };
      }
      const token = lifecycle.tryAcquire();
      if (token === null) {
        const formatted = formatHtmlViewModelResult(normalized.request, {
          kind: "error",
          message: "Another HTML view window is already open.",
        });
        return { content: [{ type: "text", text: formatted.text }], details: formatted.details };
      }

      const startEpoch = lifecycle.getEpoch();
      let outcome: HtmlViewPanelOutcome;
      try {
        outcome = await openHtmlViewInlinePanel(
          pi,
          normalized.request,
          ctx,
          signal,
          env,
          (execPath, childEnv) => lifecycle.getDaemon(execPath, childEnv),
          (close) => lifecycle.setActiveClose(token, close),
          () => lifecycle.release(token),
          deps,
          () => lifecycle.getEpoch() !== startEpoch,
        );
      } finally {
        lifecycle.release(token);
      }
      const effectiveOutcome: HtmlViewPanelOutcome =
        lifecycle.getEpoch() !== startEpoch ? { kind: "aborted" } : outcome;
      const formatted = formatHtmlViewModelResult(normalized.request, effectiveOutcome);
      return { content: [{ type: "text", text: formatted.text }], details: formatted.details };
    },
  });
}

function registerHtmlSlashCommand(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv,
  deps: HtmlViewHostDeps,
  lifecycle: HtmlViewPanelLifecycle,
): void {
  pi.registerCommand("html", {
    description: "Open and interact with a workspace HTML file in a native WebView window",
    handler: async (args, ctx) => {
      if (ctx.signal?.aborted) return;
      const fileArg = stripOuterQuotes(args);
      if (!fileArg) {
        ctx.ui?.notify?.("Usage: /html <workspace-html-file>", "info");
        return;
      }
      const normalized = normalizeHtmlViewRequest({ file: fileArg });
      if (!normalized.ok) {
        ctx.ui?.notify?.(normalized.error, "error");
        return;
      }
      const token = lifecycle.tryAcquire();
      if (token === null) {
        ctx.ui?.notify?.("Another HTML view window is already open.", "warning");
        return;
      }
      const startEpoch = lifecycle.getEpoch();
      let outcome: HtmlViewPanelOutcome;
      try {
        outcome = await openHtmlViewInlinePanel(
          pi,
          normalized.request,
          ctx,
          ctx.signal,
          env,
          (execPath, childEnv) => lifecycle.getDaemon(execPath, childEnv),
          (close) => lifecycle.setActiveClose(token, close),
          () => lifecycle.release(token),
          deps,
          () => lifecycle.getEpoch() !== startEpoch,
        );
      } finally {
        lifecycle.release(token);
      }
      const effectiveOutcome: HtmlViewPanelOutcome =
        lifecycle.getEpoch() !== startEpoch ? { kind: "aborted" } : outcome;
      notifyCommandOutcome(ctx, effectiveOutcome);
    },
  });
}

export function registerHtmlViewExtension(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv = process.env,
  deps: HtmlViewHostDeps = {},
): void {
  let closeRunningPanel: HtmlPanelCloseFn | null = null;
  let activeToken: number | null = null;
  let nextToken = 0;
  let sessionEpoch = 0;
  let sharedDaemon: { readonly executablePath: string; readonly daemon: TeaHtmlNativeDaemon } | null = null;

  const disposeSharedDaemon = (sync: boolean) => {
    const existing = sharedDaemon;
    sharedDaemon = null;
    if (!existing) return;
    if (sync) {
      existing.daemon.disposeSync();
    } else {
      void existing.daemon.dispose().catch(() => {});
    }
  };

  const abortRunningPanel = (sync: boolean) => {
    sessionEpoch += 1;
    activeToken = null;
    const close = closeRunningPanel;
    closeRunningPanel = null;
    close?.({ kind: "aborted" }, { sync });
  };

  pi.on("session_start", () => abortRunningPanel(false));
  pi.on("session_tree", () => abortRunningPanel(false));
  pi.on("session_shutdown", () => {
    abortRunningPanel(true);
    disposeSharedDaemon(true);
  });

  const lifecycle: HtmlViewPanelLifecycle = {
    getEpoch: () => sessionEpoch,
    tryAcquire: () => {
      if (activeToken !== null) return null;
      nextToken += 1;
      activeToken = nextToken;
      return activeToken;
    },
    setActiveClose: (token, close) => {
      if (activeToken !== token) return;
      closeRunningPanel = close;
    },
    release: (token) => {
      if (activeToken !== token) return;
      activeToken = null;
      closeRunningPanel = null;
    },
    getDaemon: (executablePath, childEnv) => {
      if (sharedDaemon && sharedDaemon.executablePath === executablePath) {
        return sharedDaemon.daemon;
      }
      disposeSharedDaemon(false);
      const daemon = deps.createDaemon
        ? deps.createDaemon(executablePath, childEnv)
        : new TeaHtmlNativeDaemon({ executablePath, env: childEnv });
      sharedDaemon = { executablePath, daemon };
      return daemon;
    },
  };

  registerHtmlViewTool(pi, env, deps, lifecycle);
  registerHtmlSlashCommand(pi, env, deps, lifecycle);
}
