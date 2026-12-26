import { existsSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getCapabilities } from "@earendil-works/pi-tui";
import { TEA_RESUME_HINT_FILE_ENV, type TeaResumeHintPayload } from "../core/config-schema.js";
import { atomicWriteTextFile } from "../core/fs-atomic.js";
import {
  type FooterLayoutMode,
  type FooterThemeAdapter,
  TokenRateTracker,
  renderTeaFooterLines,
} from "../core/tui-footer.js";
import {
  type CachedFooterContextSnapshot,
  type CachedFooterUsage,
  type FooterSessionManagerProbe,
  NO_MODEL_HINTS,
  buildFooterRenderKey,
  extractDeltaFromAssistantEvent,
  readAssistantOutputTokens,
  readCachedContextSnapshot,
  readCachedUsageTotals,
} from "../core/tui/footer-usage.js";
import { findLatestBranchCustomEntryData, isInteractiveTuiMode, readSelectedModel } from "./session/branch-state.js";

const STREAM_RENDER_THROTTLE_MS = 100;
const FOOTER_MODE_ENTRY_TYPE = "tea-footer-mode";

function restoreFooterSettings(ctx: ExtensionContext): { enabled: boolean; layout: FooterLayoutMode } {
  const data = findLatestBranchCustomEntryData<{ enabled?: unknown; layout?: unknown }>(ctx, [FOOTER_MODE_ENTRY_TYPE]);
  const enabled = typeof data?.enabled === "boolean" ? data.enabled : true;
  const layout: FooterLayoutMode = data?.layout === "detailed" ? "detailed" : "compact";
  return { enabled, layout };
}

function supportsTerminalHyperlinks(): boolean {
  try {
    return Boolean(getCapabilities().hyperlinks);
  } catch {
    return false;
  }
}

interface FooterDataView {
  getGitBranch(): string | null;
  getExtensionStatuses(): ReadonlyMap<string, string>;
  getAvailableProviderCount(): number;
  onBranchChange(cb: () => void): () => void;
}

interface FooterComponentInstance {
  render(width: number): string[];
  invalidate(): void;
  dispose?(): void;
}

interface UiWithFooter {
  setFooter?: (
    factory: ((tui: { requestRender(): void }, theme: FooterThemeAdapter, footerData: FooterDataView) => FooterComponentInstance) | undefined,
  ) => void;
}

interface FooterControllerState {
  readonly rateTracker: TokenRateTracker;
  enabled: boolean;
  layout: FooterLayoutMode;
  activeCtx: ExtensionContext | null;
  requestRender: (() => void) | null;
  throttleTimer: ReturnType<typeof setTimeout> | null;
  unsubRouteState: (() => void) | null;
  cachedUsage: CachedFooterUsage | null;
  cachedContext: CachedFooterContextSnapshot | null;
}

function clearRenderThrottle(state: FooterControllerState): void {
  if (state.throttleTimer !== null) {
    clearTimeout(state.throttleTimer);
    state.throttleTimer = null;
  }
}

function scheduleFooterRender(state: FooterControllerState, immediate = false): void {
  if (!state.requestRender) return;
  if (immediate) {
    clearRenderThrottle(state);
    state.requestRender();
    return;
  }
  if (state.throttleTimer !== null) return;
  state.throttleTimer = setTimeout(() => {
    state.throttleTimer = null;
    state.requestRender?.();
  }, STREAM_RENDER_THROTTLE_MS);
  state.throttleTimer.unref?.();
}

function buildFooterComponent(
  pi: ExtensionAPI,
  state: FooterControllerState,
  initialCtx: ExtensionContext,
  tui: { requestRender(): void },
  theme: FooterThemeAdapter,
  footerData: FooterDataView,
): FooterComponentInstance {
  const requestRender = () => tui.requestRender();
  state.requestRender = requestRender;
  const unsubBranch = footerData.onBranchChange(() => tui.requestRender());
  const enableHyperlinks = supportsTerminalHyperlinks();
  const homeDir = process.env.HOME || process.env.USERPROFILE;
  let cachedWidth = -1;
  let cachedKey = "";
  let cachedLines: string[] | null = null;

  return {
    invalidate() {
      state.cachedContext = null;
      cachedLines = null;
    },
    dispose() {
      if (state.requestRender === requestRender) {
        clearRenderThrottle(state);
        state.requestRender = null;
      }
      cachedLines = null;
      unsubBranch();
    },
    render(width: number): string[] {
      const currentCtx = state.activeCtx ?? initialCtx;
      const sm = currentCtx.sessionManager as FooterSessionManagerProbe & { getSessionName?: () => string | undefined };
      state.cachedUsage = readCachedUsageTotals(sm, state.cachedUsage);
      const model = readSelectedModel(currentCtx);
      const registry = currentCtx.modelRegistry;
      const modelLabel = model?.id ?? (registry?.getError?.() || registry?.getAvailable?.().length
        ? NO_MODEL_HINTS.select
        : NO_MODEL_HINTS.login);
      state.cachedContext = readCachedContextSnapshot(model, sm, state.cachedUsage, state.cachedContext);
      const input = {
        width,
        cwd: currentCtx.cwd,
        homeDir,
        gitBranch: footerData.getGitBranch(),
        sessionName: typeof sm.getSessionName === "function" ? sm.getSessionName() : undefined,
        provider: model?.provider,
        modelId: modelLabel,
        modelSupportsReasoning: model?.reasoning,
        thinkingLevel: typeof pi.getThinkingLevel === "function" ? pi.getThinkingLevel() : undefined,
        virtualRoute: state.cachedContext.virtualRoute,
        availableProviderCount: footerData.getAvailableProviderCount(),
        usageTotals: state.cachedUsage.totals,
        contextUsage: typeof currentCtx.getContextUsage === "function" ? currentCtx.getContextUsage() : undefined,
        tokenRate: state.rateTracker.getSnapshot(),
        extensionStatuses: footerData.getExtensionStatuses(),
        layout: state.layout,
        enableHyperlinks,
      };
      const key = buildFooterRenderKey(input);
      if (cachedLines !== null && cachedWidth === width && cachedKey === key) return cachedLines;
      cachedWidth = width;
      cachedKey = key;
      cachedLines = renderTeaFooterLines(input, theme);
      return cachedLines;
    },
  };
}

function applyFooterInstall(pi: ExtensionAPI, state: FooterControllerState, ctx: ExtensionContext): void {
  state.activeCtx = ctx;
  if (!isInteractiveTuiMode(ctx)) return;
  const ui = ctx.ui as UiWithFooter;
  if (typeof ui.setFooter !== "function") return;
  if (!state.enabled) {
    clearRenderThrottle(state);
    state.requestRender = null;
    ui.setFooter(undefined);
    return;
  }
  ui.setFooter((tui, theme, footerData) => buildFooterComponent(pi, state, ctx, tui, theme, footerData));
}

function handleFooterCommand(pi: ExtensionAPI, state: FooterControllerState, args: string, ctx: ExtensionContext): void {
  const sub = args.trim().toLowerCase();
  if (sub === "status") {
    ctx.ui.notify(
      `Tea custom TUI footer is currently ${state.enabled ? `ON (${state.layout})` : "OFF"}.`,
      "info",
    );
    return;
  }
  if (sub === "compact" || sub === "default" || sub === "detailed") {
    const nextLayout: FooterLayoutMode = sub === "detailed" ? "detailed" : "compact";
    state.enabled = true;
    state.layout = nextLayout;
    pi.appendEntry(FOOTER_MODE_ENTRY_TYPE, { enabled: state.enabled, layout: state.layout });
    applyFooterInstall(pi, state, ctx);
    scheduleFooterRender(state, true);
    ctx.ui.notify(
      nextLayout === "detailed"
        ? "Tea TUI footer & per-turn telemetry switched to detailed layout."
        : "Tea TUI footer & per-turn telemetry switched to compact layout.",
      "info",
    );
    return;
  }
  if (sub !== "" && sub !== "on" && sub !== "off") {
    ctx.ui.notify("Usage: /footer [compact|detailed|on|off|status]", "warning");
    return;
  }
  state.enabled = sub === "on" ? true : sub === "off" ? false : !state.enabled;
  pi.appendEntry(FOOTER_MODE_ENTRY_TYPE, { enabled: state.enabled, layout: state.layout });
  applyFooterInstall(pi, state, ctx);
  ctx.ui.notify(state.enabled ? `Tea custom TUI footer enabled (${state.layout}).` : "Restored Pi built-in footer.", "info");
}

function writeSessionResumeHint(ctx: ExtensionContext, env: NodeJS.ProcessEnv): boolean {
  const hintPath = env[TEA_RESUME_HINT_FILE_ENV]?.trim();
  if (!hintPath) return false;
  try {
    const sm = ctx.sessionManager as {
      getSessionFile?: () => string | undefined;
      getSessionId?: () => string;
      getSessionDir?: () => string;
      getCustomSessionDir?: () => string | undefined;
    };
    const sessionFile = typeof sm.getSessionFile === "function" ? sm.getSessionFile() : undefined;
    if (!sessionFile || !existsSync(sessionFile)) {
      rmSync(hintPath, { force: true });
      return false;
    }
    const sessionDir = typeof sm.getSessionDir === "function" ? sm.getSessionDir() : undefined;
    const sessionId = typeof sm.getSessionId === "function" ? sm.getSessionId() : undefined;
    const inSessionDir = Boolean(sessionDir && sessionId && resolve(dirname(sessionFile)) === resolve(sessionDir));
    const customSessionDir = typeof sm.getCustomSessionDir === "function" ? sm.getCustomSessionDir() : undefined;
    const payload: TeaResumeHintPayload = {
      sessionTarget: inSessionDir && sessionId ? sessionId : sessionFile,
      ...(customSessionDir ? { customSessionDir } : {}),
    };
    atomicWriteTextFile(hintPath, JSON.stringify(payload), { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

function wireFooterStreamEvents(pi: ExtensionAPI, state: FooterControllerState): void {
  pi.on("message_start", (event, ctx) => {
    state.activeCtx = ctx;
    const msg = event.message as { role?: unknown } | undefined;
    if (msg?.role === "assistant") {
      state.rateTracker.onStreamStart();
      scheduleFooterRender(state, true);
    }
  });

  pi.on("message_update", (event, ctx) => {
    state.activeCtx = ctx;
    const { delta, partialOutput } = extractDeltaFromAssistantEvent(event.assistantMessageEvent);
    if (delta.length > 0 || (partialOutput !== undefined && partialOutput > 0)) {
      state.rateTracker.onStreamDelta(delta, partialOutput);
      scheduleFooterRender(state, false);
    }
  });

  pi.on("message_end", (event, ctx) => {
    state.activeCtx = ctx;
    const msg = event.message as { role?: unknown } | undefined;
    if (msg?.role === "assistant") {
      state.rateTracker.onStreamEnd(readAssistantOutputTokens(event.message));
      scheduleFooterRender(state, true);
    }
  });

  pi.on("turn_end", (_event, ctx) => { state.activeCtx = ctx; scheduleFooterRender(state, true); });
  pi.on("agent_end", (_event, ctx) => { state.activeCtx = ctx; state.rateTracker.onStreamEnd(); scheduleFooterRender(state, true); });
  pi.on("thinking_level_select", (_event, ctx) => { state.activeCtx = ctx; scheduleFooterRender(state, true); });
  pi.on("model_select", (_event, ctx) => { state.activeCtx = ctx; state.cachedContext = null; scheduleFooterRender(state, true); });
}

function subscribeRouteStateChanged(pi: ExtensionAPI, state: FooterControllerState): void {
  if (state.unsubRouteState || typeof pi.events?.on !== "function") return;
  const unsub = pi.events.on("tea:route-state-changed", () => {
    state.cachedContext = null;
    if (state.activeCtx) scheduleFooterRender(state, true);
  });
  state.unsubRouteState = typeof unsub === "function" ? unsub : null;
}

export function registerTuiFooterExtension(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  const state: FooterControllerState = {
    rateTracker: new TokenRateTracker(),
    enabled: true,
    layout: "compact",
    activeCtx: null,
    requestRender: null,
    throttleTimer: null,
    unsubRouteState: null,
    cachedUsage: null,
    cachedContext: null,
  };
  subscribeRouteStateChanged(pi, state);

  pi.on("session_start", (_event, ctx) => {
    const restored = restoreFooterSettings(ctx);
    state.enabled = restored.enabled;
    state.layout = restored.layout;
    state.rateTracker.reset();
    state.cachedUsage = null;
    state.cachedContext = null;
    subscribeRouteStateChanged(pi, state);
    applyFooterInstall(pi, state, ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    state.activeCtx = ctx;
    const restored = restoreFooterSettings(ctx);
    state.cachedUsage = null;
    state.cachedContext = null;
    if (restored.enabled !== state.enabled || restored.layout !== state.layout) {
      state.enabled = restored.enabled;
      state.layout = restored.layout;
      applyFooterInstall(pi, state, ctx);
    } else {
      scheduleFooterRender(state, true);
    }
  });

  pi.on("session_shutdown", (_event, ctx) => {
    writeSessionResumeHint(ctx, env);
    state.unsubRouteState?.();
    state.unsubRouteState = null;
    clearRenderThrottle(state);
    state.requestRender = null;
    state.activeCtx = null;
    state.cachedUsage = null;
    state.cachedContext = null;
  });

  wireFooterStreamEvents(pi, state);

  pi.registerCommand("footer", {
    description: "Toggle Tea custom TUI footer or layout: /footer [compact|detailed|on|off|status]",
    getArgumentCompletions(prefix) {
      if (prefix.includes(" ")) return null;
      const needle = prefix.trim().toLowerCase();
      const opts = [
        { value: "compact", label: "compact", description: "Clean single-line status bar (default)" },
        { value: "detailed", label: "detailed", description: "Two-line telemetry bar with tokens, cache, and cost" },
        { value: "on", label: "on", description: "Enable Tea custom footer" },
        { value: "off", label: "off", description: "Restore Pi built-in footer" },
        { value: "status", label: "status", description: "Show current footer state" },
      ].filter((item) => item.value.startsWith(needle));
      return opts.length > 0 ? opts : null;
    },
    async handler(args, ctx) {
      handleFooterCommand(pi, state, args, ctx);
    },
  });
}
