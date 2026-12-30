import { existsSync, rmSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getCapabilities } from "@earendil-works/pi-tui";
import { type EffectsDisplayMode, TEA_RESUME_HINT_FILE_ENV, type TeaResumeHintPayload } from "../core/config-schema.js";
import { resolveEffectiveConfigCached } from "../core/config/config-cache.js";
import {
  type ContextPanelTab,
  TUI_EFFECTS_CHANGED_EVENT,
  TUI_OPEN_CONTEXT_PANEL_EVENT,
  isTerminalColorDisabled,
  normalizeEffectsDisplayMode,
  normalizeFooterDisplayMode,
  persistDisplayConfig,
  resolveEffectiveEffectsState,
} from "../core/config/display-config.js";
import { resolveLocalConfigPath, resolveTeaHome } from "../core/config/paths/tea-paths.js";
import { atomicWriteTextFile } from "../core/fs-atomic.js";
import { sanitizeTerminalInlineText } from "../core/guard/terminal-sanitize.js";
import {
  type FooterHitBox,
  type FooterHoverTarget,
  type FooterLayoutMode,
  type FooterThemeAdapter,
  TokenRateTracker,
  renderTeaFooterLines,
} from "../core/tui-footer.js";
import {
  type TuiMouseEventLike,
  type TuiMouseResultLike,
  findMouseHit,
  isLeftClick,
  isPointerHoverOrPress,
} from "../core/tui/action-hint.js";
import { FooterEffectsTracker } from "../core/tui/footer/effects.js";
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

const FOOTER_COMPLETIONS = [
  { value: "compact", label: "compact", description: "Clean single-line status bar (saved to tea.local.json)" },
  { value: "detailed", label: "detailed", description: "Two-line telemetry bar with tokens, cache, and cost (saved)" },
  { value: "on", label: "on", description: "Enable Tea custom footer" },
  { value: "off", label: "off", description: "Restore Pi built-in footer" },
  { value: "status", label: "status", description: "Show current footer state" },
] as const;

interface FooterDataView {
  getGitBranch(): string | null;
  getExtensionStatuses(): ReadonlyMap<string, string>;
  getAvailableProviderCount(): number;
  onBranchChange(cb: () => void): () => void;
}

interface FooterComponentInstance {
  render(width: number): string[];
  invalidate(): void;
  handleMouse?(event: TuiMouseEventLike): TuiMouseResultLike | undefined;
  dispose?(): void;
}

interface UiWithFooter {
  setFooter?: (
    factory: ((tui: { requestRender(): void }, theme: FooterThemeAdapter, footerData: FooterDataView) => FooterComponentInstance) | undefined,
  ) => void;
}

interface FooterControllerState {
  readonly rateTracker: TokenRateTracker;
  readonly effectsTracker: FooterEffectsTracker;
  readonly env: NodeJS.ProcessEnv;
  enabled: boolean;
  layout: FooterLayoutMode;
  effectsMode: EffectsDisplayMode;
  hoveredTarget: FooterHoverTarget | null;
  lastHitBoxes: readonly FooterHitBox[];
  activeCtx: ExtensionContext | null;
  requestRender: (() => void) | null;
  throttleTimer: ReturnType<typeof setTimeout> | null;
  effectTimer: ReturnType<typeof setTimeout> | null;
  unsubRouteState: (() => void) | null;
  unsubEffectsBus: (() => void) | null;
  cachedUsage: CachedFooterUsage | null;
  cachedContext: CachedFooterContextSnapshot | null;
}

function resolveConfiguredFooterLayout(ctx: ExtensionContext, env: NodeJS.ProcessEnv): FooterLayoutMode {
  try {
    const display = resolveEffectiveConfigCached(resolveTeaHome(env), ctx.cwd || process.cwd(), env).effective.display;
    return normalizeFooterDisplayMode(display.footer) ?? "compact";
  } catch {
    return "compact";
  }
}

function resolveFooterEffectsMode(ctx: ExtensionContext, env: NodeJS.ProcessEnv): EffectsDisplayMode {
  if (!isInteractiveTuiMode(ctx)) return "off";
  try {
    const display = resolveEffectiveConfigCached(resolveTeaHome(env), ctx.cwd || process.cwd(), env).effective.display;
    return resolveEffectiveEffectsState(display, env).mode;
  } catch {
    return "off";
  }
}

function restoreFooterSettings(ctx: ExtensionContext, env: NodeJS.ProcessEnv): { enabled: boolean; layout: FooterLayoutMode } {
  const data = findLatestBranchCustomEntryData<{ enabled?: unknown; layout?: unknown }>(ctx, [FOOTER_MODE_ENTRY_TYPE]);
  const enabled = typeof data?.enabled === "boolean" ? data.enabled : true;
  const layout = normalizeFooterDisplayMode(data?.layout) ?? resolveConfiguredFooterLayout(ctx, env);
  return { enabled, layout };
}

function supportsTerminalHyperlinks(): boolean {
  try { return Boolean(getCapabilities().hyperlinks); } catch { return false; }
}

function clearRenderThrottle(state: FooterControllerState): void {
  if (state.throttleTimer === null) return;
  clearTimeout(state.throttleTimer);
  state.throttleTimer = null;
}

function clearEffectTimer(state: FooterControllerState): void {
  if (state.effectTimer === null) return;
  clearTimeout(state.effectTimer);
  state.effectTimer = null;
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

function scheduleEffectTick(state: FooterControllerState): void {
  clearEffectTimer(state);
  if (!state.requestRender || state.effectsMode === "off") return;
  const delayMs = state.effectsTracker.getNextDelayMs(state.effectsMode);
  if (delayMs === null) return;
  state.effectTimer = setTimeout(() => {
    state.effectTimer = null;
    state.requestRender?.();
    scheduleEffectTick(state);
  }, delayMs);
  state.effectTimer.unref?.();
}

function syncEffectsFromUsage(state: FooterControllerState, contextPercent: number | null): void {
  const totals = state.cachedUsage?.totals;
  const triggered = state.effectsTracker.observe({
    contextPercent,
    mainRequestCount: totals?.mainRequestCount ?? 0,
    latestHitRate: totals?.latestCacheHitRate,
    latestCold: totals?.latestStepCold,
    latestAvoidableMiss: totals?.latestStepAvoidableMiss,
    latestPrefixDrift: totals?.latestPrefixDrift,
    effectsMode: state.effectsMode,
  });
  if (triggered) scheduleEffectTick(state);
}

function observeFooterEffects(state: FooterControllerState, ctx: ExtensionContext): void {
  if (!isInteractiveTuiMode(ctx) || state.effectsMode === "off") return;
  const sm = ctx.sessionManager as Partial<FooterSessionManagerProbe> | undefined;
  if (typeof sm?.getSessionId === "function" && typeof sm?.getEntries === "function") {
    state.cachedUsage = readCachedUsageTotals(sm as FooterSessionManagerProbe, state.cachedUsage);
  }
  const contextUsage = typeof ctx.getContextUsage === "function" ? ctx.getContextUsage() : undefined;
  syncEffectsFromUsage(state, contextUsage?.percent ?? null);
}

function emitOpenContextPanel(pi: ExtensionAPI, target: FooterHoverTarget, ctx: ExtensionContext): void {
  const tab: ContextPanelTab = target === "ctx" ? "context" : "usage";
  try { pi.events?.emit?.(TUI_OPEN_CONTEXT_PANEL_EVENT, { tab, ctx }); } catch (err) { void err; }
}

function resolveFooterModelLabel(ctx: ExtensionContext, model: ExtensionContext["model"]): string {
  if (model?.id) return model.id;
  const registry = ctx.modelRegistry;
  return registry?.getError?.() || registry?.getAvailable?.().length ? NO_MODEL_HINTS.select : NO_MODEL_HINTS.login;
}

function handleFooterMouseEvent(
  pi: ExtensionAPI,
  state: FooterControllerState,
  initialCtx: ExtensionContext,
  tui: { requestRender(): void },
  invalidateCache: () => void,
  event: TuiMouseEventLike,
): TuiMouseResultLike | undefined {
  const hit = findMouseHit(state.lastHitBoxes, event.x, event.y) ?? null;
  if (isPointerHoverOrPress(event)) {
    if (hit !== state.hoveredTarget) {
      state.hoveredTarget = hit;
      invalidateCache();
      tui.requestRender();
      return hit ? { handled: true, render: true } : undefined;
    }
    return hit ? { handled: true, render: false } : undefined;
  }
  if (isLeftClick(event) && hit) {
    if (state.hoveredTarget !== null) {
      state.hoveredTarget = null;
      invalidateCache();
      tui.requestRender();
    }
    emitOpenContextPanel(pi, hit, state.activeCtx ?? initialCtx);
    return { handled: true };
  }
  return undefined;
}

function buildFooterRenderInput(params: {
  readonly pi: ExtensionAPI;
  readonly state: FooterControllerState;
  readonly ctx: ExtensionContext;
  readonly width: number;
  readonly homeDir: string | undefined;
  readonly enableHyperlinks: boolean;
  readonly footerData: FooterDataView;
}) {
  const { pi, state, ctx, width, homeDir, enableHyperlinks, footerData } = params;
  const sm = ctx.sessionManager as FooterSessionManagerProbe & { getSessionName?: () => string | undefined };
  state.cachedUsage = readCachedUsageTotals(sm, state.cachedUsage);
  const model = readSelectedModel(ctx);
  state.cachedContext = readCachedContextSnapshot(model, sm, state.cachedUsage, state.cachedContext);
  const contextUsage = typeof ctx.getContextUsage === "function" ? ctx.getContextUsage() : undefined;
  const tokenRate = state.rateTracker.getSnapshot();
  syncEffectsFromUsage(state, contextUsage?.percent ?? null);

  return {
    width,
    cwd: ctx.cwd,
    homeDir,
    gitBranch: footerData.getGitBranch(),
    sessionName: typeof sm.getSessionName === "function" ? sm.getSessionName() : undefined,
    provider: model?.provider,
    modelId: resolveFooterModelLabel(ctx, model),
    modelSupportsReasoning: model?.reasoning,
    thinkingLevel: typeof pi.getThinkingLevel === "function" ? pi.getThinkingLevel() : undefined,
    virtualRoute: state.cachedContext.virtualRoute,
    availableProviderCount: footerData.getAvailableProviderCount(),
    usageTotals: state.cachedUsage.totals,
    contextUsage,
    tokenRate,
    extensionStatuses: footerData.getExtensionStatuses(),
    layout: state.layout,
    enableHyperlinks,
    effectsKey: state.effectsTracker.formatCacheKey(state.effectsMode, tokenRate.active),
    hoveredTarget: state.hoveredTarget,
    effects: {
      effectsMode: state.effectsMode,
      hoveredTarget: state.hoveredTarget,
      frame: state.effectsTracker.evaluate(state.effectsMode, tokenRate.active),
      onHitBoxes: (boxes: readonly FooterHitBox[]) => { state.lastHitBoxes = boxes; },
    },
  };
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
        clearEffectTimer(state);
        state.requestRender = null;
      }
      state.hoveredTarget = null;
      state.lastHitBoxes = [];
      cachedLines = null;
      unsubBranch();
    },
    handleMouse: (event) => handleFooterMouseEvent(pi, state, initialCtx, tui, () => { cachedLines = null; }, event),
    render(width: number): string[] {
      const input = buildFooterRenderInput({ pi, state, ctx: state.activeCtx ?? initialCtx, width, homeDir, enableHyperlinks, footerData });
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
    clearEffectTimer(state);
    state.requestRender = null;
    ui.setFooter(undefined);
    return;
  }
  ui.setFooter((tui, theme, footerData) => buildFooterComponent(pi, state, ctx, tui, theme, footerData));
}

async function applyFooterLayoutChoice(
  pi: ExtensionAPI,
  state: FooterControllerState,
  nextLayout: FooterLayoutMode,
  ctx: ExtensionContext,
): Promise<void> {
  state.enabled = true;
  state.layout = nextLayout;
  pi.appendEntry(FOOTER_MODE_ENTRY_TYPE, { enabled: true, layout: nextLayout });
  applyFooterInstall(pi, state, ctx);
  scheduleFooterRender(state, true);
  const saved = await persistDisplayConfig(resolveLocalConfigPath(resolveTeaHome(state.env)), "local", { footer: nextLayout });
  const suffix = saved.ok
    ? ` (saved to ${basename(saved.configPath)})`
    : ` (branch only; failed to save default: ${sanitizeTerminalInlineText(saved.error)})`;
  ctx.ui.notify(`Tea TUI footer & per-turn telemetry switched to ${nextLayout} layout${suffix}.`, saved.ok ? "info" : "warning");
}

async function handleFooterCommand(pi: ExtensionAPI, state: FooterControllerState, args: string, ctx: ExtensionContext): Promise<void> {
  const sub = args.trim().toLowerCase();
  if (sub === "status") {
    ctx.ui.notify(`Tea custom TUI footer is currently ${state.enabled ? `ON (${state.layout})` : "OFF"}.`, "info");
    return;
  }
  const layoutChoice = normalizeFooterDisplayMode(sub);
  if (layoutChoice) {
    await applyFooterLayoutChoice(pi, state, layoutChoice, ctx);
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
    if ((event.message as { role?: unknown } | undefined)?.role === "assistant") {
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
    if ((event.message as { role?: unknown } | undefined)?.role === "assistant") {
      state.rateTracker.onStreamEnd(readAssistantOutputTokens(event.message));
      observeFooterEffects(state, ctx);
      scheduleFooterRender(state, true);
    }
  });
  pi.on("turn_end", (_ev, ctx) => { state.activeCtx = ctx; observeFooterEffects(state, ctx); scheduleFooterRender(state, true); });
  pi.on("agent_end", (_ev, ctx) => { state.activeCtx = ctx; state.rateTracker.onStreamEnd(); observeFooterEffects(state, ctx); scheduleFooterRender(state, true); });
  pi.on("session_compact", (_ev, ctx) => { state.activeCtx = ctx; observeFooterEffects(state, ctx); scheduleFooterRender(state, true); });
  pi.on("thinking_level_select", (_ev, ctx) => { state.activeCtx = ctx; scheduleFooterRender(state, true); });
  pi.on("model_select", (_ev, ctx) => { state.activeCtx = ctx; state.cachedContext = null; scheduleFooterRender(state, true); });
  pi.on("ui_prompt_start", () => {
    if (state.hoveredTarget === null) return;
    state.hoveredTarget = null;
    scheduleFooterRender(state, true);
  });
}

function handleEffectsBusPayload(state: FooterControllerState, payload: unknown): void {
  if (!payload || typeof payload !== "object") return;
  const rec = payload as { mode?: unknown; enabled?: unknown };
  const parsed = normalizeEffectsDisplayMode(rec.mode) ?? (typeof rec.enabled === "boolean" ? (rec.enabled ? "power" : "off") : undefined);
  if (!parsed) return;
  const allowed = !isTerminalColorDisabled(state.env) && (!state.activeCtx || isInteractiveTuiMode(state.activeCtx));
  state.effectsMode = allowed ? parsed : "off";
  if (state.effectsMode === "off") {
    clearEffectTimer(state);
    state.effectsTracker.clearAnimations();
  }
  scheduleFooterRender(state, true);
}

function subscribeFooterBuses(pi: ExtensionAPI, state: FooterControllerState): void {
  if (typeof pi.events?.on !== "function") return;
  if (!state.unsubRouteState) {
    const unsub = pi.events.on("tea:route-state-changed", () => {
      state.cachedContext = null;
      if (state.activeCtx) scheduleFooterRender(state, true);
    });
    state.unsubRouteState = typeof unsub === "function" ? unsub : null;
  }
  if (!state.unsubEffectsBus) {
    const unsub = pi.events.on(TUI_EFFECTS_CHANGED_EVENT, (payload: unknown) => {
      handleEffectsBusPayload(state, payload);
    });
    state.unsubEffectsBus = typeof unsub === "function" ? unsub : null;
  }
}

function resetFooterRuntime(state: FooterControllerState): void {
  clearEffectTimer(state);
  state.effectsTracker.reset();
  state.hoveredTarget = null;
  state.cachedUsage = null;
  state.cachedContext = null;
}

function wireFooterLifecycleHooks(pi: ExtensionAPI, state: FooterControllerState, env: NodeJS.ProcessEnv): void {
  pi.on("session_start", (_event, ctx) => {
    const restored = restoreFooterSettings(ctx, env);
    state.enabled = restored.enabled;
    state.layout = restored.layout;
    state.effectsMode = resolveFooterEffectsMode(ctx, env);
    state.lastHitBoxes = [];
    state.rateTracker.reset();
    resetFooterRuntime(state);
    subscribeFooterBuses(pi, state);
    applyFooterInstall(pi, state, ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    state.activeCtx = ctx;
    const restored = restoreFooterSettings(ctx, env);
    state.effectsMode = resolveFooterEffectsMode(ctx, env);
    resetFooterRuntime(state);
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
    state.unsubEffectsBus?.();
    state.unsubEffectsBus = null;
    clearRenderThrottle(state);
    resetFooterRuntime(state);
    state.lastHitBoxes = [];
    state.requestRender = null;
    state.activeCtx = null;
  });
}

export function registerTuiFooterExtension(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  const state: FooterControllerState = {
    rateTracker: new TokenRateTracker(),
    effectsTracker: new FooterEffectsTracker(),
    env,
    enabled: true,
    layout: "compact",
    effectsMode: "off",
    hoveredTarget: null,
    lastHitBoxes: [],
    activeCtx: null,
    requestRender: null,
    throttleTimer: null,
    effectTimer: null,
    unsubRouteState: null,
    unsubEffectsBus: null,
    cachedUsage: null,
    cachedContext: null,
  };
  subscribeFooterBuses(pi, state);
  wireFooterLifecycleHooks(pi, state, env);
  wireFooterStreamEvents(pi, state);

  pi.registerCommand("footer", {
    description: "Toggle Tea custom TUI footer or layout: /footer [compact|detailed|on|off|status]",
    getArgumentCompletions(prefix) {
      if (prefix.includes(" ")) return null;
      const needle = prefix.trim().toLowerCase();
      const opts = FOOTER_COMPLETIONS.filter((item) => item.value.startsWith(needle));
      return opts.length > 0 ? [...opts] : null;
    },
    async handler(args, ctx) {
      await handleFooterCommand(pi, state, args, ctx);
    },
  });
}
