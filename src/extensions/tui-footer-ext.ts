import { basename } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getCapabilities } from "@earendil-works/pi-tui";
import type { EffectsDisplayMode, EffectsPreset } from "../core/config-schema.js";
import { resolveEffectiveConfigCached } from "../core/config/config-cache.js";
import {
  type ContextPanelTab, DEFAULT_EFFECTS_PRESET, TUI_EFFECTS_CHANGED_EVENT,
  TUI_OPEN_CONTEXT_PANEL_EVENT, TUI_OPEN_EFFORT_PICKER_EVENT, TUI_OPEN_MODEL_PICKER_EVENT,
  isTerminalColorDisabled, normalizeEffectsDisplayMode, normalizeEffectsPreset,
  normalizeFooterDisplayMode, persistDisplayConfig, resolveEffectiveEffectsState,
} from "../core/config/display-config.js";
import { resolveLocalConfigPath, resolveTeaHome } from "../core/config/paths/tea-paths.js";
import { TEA_SHAKE_CHANGED_EVENT } from "../core/guard/shake/types.js";
import { sanitizeTerminalInlineText } from "../core/guard/terminal-sanitize.js";
import {
  DETAILED_DECK_MIN_ROWS, type FooterHitBox, type FooterHoverTarget, type FooterLayoutMode,
  type FooterThemeAdapter, TokenRateTracker, renderTeaFooterLines,
} from "../core/tui-footer.js";
import {
  type TuiMouseEventLike, type TuiMouseResultLike, findMouseHit,
  isLeftClick, isPointerHoverOrPress, resolvePositiveTerminalRows,
} from "../core/tui/action-hint.js";
import { FooterEffectsTracker } from "../core/tui/footer/effects.js";
import { type ResumeHintSessionManagerLike, writeSessionResumeHint } from "../core/tui/footer/resume-hint.js";
import {
  type CachedFooterContextSnapshot, type CachedFooterUsage, type FooterSessionManagerProbe,
  NO_MODEL_HINTS, buildFooterRenderKey, extractDeltaFromAssistantEvent, extractPhaseFromAssistantEvent,
  readAssistantOutputTokens, readCachedContextSnapshot, readCachedUsageTotals, resolveAdjustedFooterContextUsage,
} from "../core/tui/footer-usage.js";
import { findLatestBranchCustomEntryData, isInteractiveTuiMode, readSelectedModel } from "./session/branch-state.js";

const STREAM_RENDER_THROTTLE_MS = 100;
const FOOTER_MODE_ENTRY_TYPE = "tea-footer-mode";

const FOOTER_COMPLETIONS = [
  { value: "compact", label: "compact", description: "Clean single-line status bar (saved to tea.local.json)" },
  { value: "detailed", label: "detailed", description: "3-row Telemetry Deck with live waveform, cache health & context (saved)" },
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

interface FooterTuiHandle {
  requestRender(): void;
  readonly terminal?: { readonly rows?: number };
}

interface FooterComponentInstance {
  render(width: number): string[];
  invalidate(): void;
  handleMouse?(event: TuiMouseEventLike): TuiMouseResultLike | undefined;
  dispose?(): void;
}

interface UiWithFooter {
  setFooter?: (
    factory: ((tui: FooterTuiHandle, theme: FooterThemeAdapter, footerData: FooterDataView) => FooterComponentInstance) | undefined,
  ) => void;
}

interface FooterControllerState {
  readonly rateTracker: TokenRateTracker;
  readonly effectsTracker: FooterEffectsTracker;
  readonly env: NodeJS.ProcessEnv;
  enabled: boolean;
  layout: FooterLayoutMode;
  effectsMode: EffectsDisplayMode;
  effectsPreset: EffectsPreset;
  hoveredTarget: FooterHoverTarget | null;
  lastHitBoxes: readonly FooterHitBox[];
  activeCtx: ExtensionContext | null;
  requestRender: (() => void) | null;
  throttleTimer: ReturnType<typeof setTimeout> | null;
  effectTimer: ReturnType<typeof setTimeout> | null;
  busesSubscribed: boolean;
  readonly busUnsubs: Array<() => void>;
  cachedUsage: CachedFooterUsage | null;
  cachedContext: CachedFooterContextSnapshot | null;
}

function resolveConfiguredFooterLayout(ctx: ExtensionContext, env: NodeJS.ProcessEnv): FooterLayoutMode {
  try {
    return normalizeFooterDisplayMode(resolveEffectiveConfigCached(resolveTeaHome(env), ctx.cwd || process.cwd(), env).effective.display.footer) ?? "compact";
  } catch { return "compact"; }
}

function resolveFooterEffectsConfig(
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
): { readonly mode: EffectsDisplayMode; readonly preset: EffectsPreset } {
  if (!isInteractiveTuiMode(ctx)) return { mode: "off", preset: DEFAULT_EFFECTS_PRESET };
  try {
    const { mode, preset } = resolveEffectiveEffectsState(
      resolveEffectiveConfigCached(resolveTeaHome(env), ctx.cwd || process.cwd(), env).effective.display,
      env,
    );
    return { mode, preset };
  } catch { return { mode: "off", preset: DEFAULT_EFFECTS_PRESET }; }
}

function restoreFooterSettings(ctx: ExtensionContext, env: NodeJS.ProcessEnv): { enabled: boolean; layout: FooterLayoutMode } {
  const data = findLatestBranchCustomEntryData<{ enabled?: unknown; layout?: unknown }>(ctx, [FOOTER_MODE_ENTRY_TYPE]);
  return {
    enabled: typeof data?.enabled === "boolean" ? data.enabled : true,
    layout: normalizeFooterDisplayMode(data?.layout) ?? resolveConfiguredFooterLayout(ctx, env),
  };
}

function supportsTerminalHyperlinks(): boolean {
  try { return Boolean(getCapabilities().hyperlinks); } catch { return false; }
}

function clearRenderThrottle(state: FooterControllerState): void {
  if (state.throttleTimer !== null) { clearTimeout(state.throttleTimer); state.throttleTimer = null; }
}

function clearEffectTimer(state: FooterControllerState): void {
  if (state.effectTimer !== null) { clearTimeout(state.effectTimer); state.effectTimer = null; }
}

function scheduleFooterRender(state: FooterControllerState, immediate = false): void {
  if (!state.requestRender) return;
  if (immediate) { clearRenderThrottle(state); state.requestRender(); return; }
  if (state.throttleTimer !== null) return;
  state.throttleTimer = setTimeout(() => { state.throttleTimer = null; state.requestRender?.(); }, STREAM_RENDER_THROTTLE_MS);
  state.throttleTimer.unref?.();
}

function isFooterLiveActive(state: FooterControllerState): boolean {
  return state.layout === "detailed" && state.rateTracker.getLiveTelemetry().phase !== "idle";
}

function scheduleEffectTick(state: FooterControllerState): void {
  clearEffectTimer(state);
  if (!state.requestRender || state.effectsMode === "off") return;
  const delayMs = state.effectsTracker.getNextDelayMs(state.effectsMode, undefined, isFooterLiveActive(state));
  if (delayMs === null) return;
  state.effectTimer = setTimeout(() => { state.effectTimer = null; state.requestRender?.(); scheduleEffectTick(state); }, delayMs);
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
    const probe = sm as FooterSessionManagerProbe;
    state.cachedUsage = readCachedUsageTotals(probe, state.cachedUsage);
    state.cachedContext = readCachedContextSnapshot(readSelectedModel(ctx), probe, state.cachedUsage, state.cachedContext);
  }
  const rawUsage = typeof ctx.getContextUsage === "function" ? ctx.getContextUsage() : undefined;
  const contextUsage = resolveAdjustedFooterContextUsage(rawUsage, state.cachedContext);
  syncEffectsFromUsage(state, contextUsage?.percent ?? null);
}

function dispatchFooterClick(pi: ExtensionAPI, target: FooterHoverTarget, ctx: ExtensionContext): void {
  try {
    if (target === "model") pi.events?.emit?.(TUI_OPEN_MODEL_PICKER_EVENT, { ctx });
    else if (target === "effort") pi.events?.emit?.(TUI_OPEN_EFFORT_PICKER_EVENT, { ctx });
    else pi.events?.emit?.(TUI_OPEN_CONTEXT_PANEL_EVENT, { tab: (target === "ctx" ? "context" : "usage") as ContextPanelTab, ctx });
  } catch (err) { void err; }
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
    dispatchFooterClick(pi, hit, state.activeCtx ?? initialCtx);
    return { handled: true };
  }
  return undefined;
}

function buildFooterRenderInput(params: {
  readonly pi: ExtensionAPI;
  readonly state: FooterControllerState;
  readonly ctx: ExtensionContext;
  readonly width: number;
  readonly terminalRows: number | undefined;
  readonly homeDir: string | undefined;
  readonly enableHyperlinks: boolean;
  readonly footerData: FooterDataView;
}) {
  const { pi, state, ctx, width, terminalRows, homeDir, enableHyperlinks, footerData } = params;
  const sm = ctx.sessionManager as FooterSessionManagerProbe & { getSessionName?: () => string | undefined };
  state.cachedUsage = readCachedUsageTotals(sm, state.cachedUsage);
  const model = readSelectedModel(ctx);
  state.cachedContext = readCachedContextSnapshot(model, sm, state.cachedUsage, state.cachedContext);
  const rawUsage = typeof ctx.getContextUsage === "function" ? ctx.getContextUsage() : undefined;
  const contextUsage = resolveAdjustedFooterContextUsage(rawUsage, state.cachedContext);
  const tokenRate = state.rateTracker.getSnapshot();
  const liveTelemetry = state.rateTracker.getLiveTelemetry();
  const liveActive = tokenRate.active || liveTelemetry.phase !== "idle";
  syncEffectsFromUsage(state, contextUsage?.percent ?? null);

  return {
    width,
    terminalRows,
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
    liveTelemetry,
    extensionStatuses: footerData.getExtensionStatuses(),
    layout: state.layout,
    shortViewport: terminalRows !== undefined && terminalRows < DETAILED_DECK_MIN_ROWS,
    enableHyperlinks,
    effectsKey: state.effectsTracker.formatCacheKey(state.effectsMode, liveActive),
    effectsPreset: state.effectsPreset,
    hoveredTarget: state.hoveredTarget,
    effects: {
      effectsMode: state.effectsMode,
      effectsPreset: state.effectsPreset,
      hoveredTarget: state.hoveredTarget,
      frame: state.effectsTracker.evaluate(state.effectsMode, liveActive),
      onHitBoxes: (boxes: readonly FooterHitBox[]) => { state.lastHitBoxes = boxes; },
    },
  };
}

function buildFooterComponent(
  pi: ExtensionAPI,
  state: FooterControllerState,
  initialCtx: ExtensionContext,
  tui: FooterTuiHandle,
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
      const terminalRows = resolvePositiveTerminalRows(tui.terminal?.rows);
      const input = buildFooterRenderInput({
        pi, state, ctx: state.activeCtx ?? initialCtx, width, terminalRows, homeDir, enableHyperlinks, footerData,
      });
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

function wireFooterStreamEvents(pi: ExtensionAPI, state: FooterControllerState): void {
  pi.on("message_start", (event, ctx) => {
    state.activeCtx = ctx;
    if ((event.message as { role?: unknown } | undefined)?.role === "assistant") {
      state.rateTracker.onStreamStart();
      scheduleEffectTick(state);
      scheduleFooterRender(state, true);
    }
  });
  pi.on("message_update", (event, ctx) => {
    state.activeCtx = ctx;
    const phaseHint = extractPhaseFromAssistantEvent(event.assistantMessageEvent);
    if (phaseHint) state.rateTracker.onStreamPhase(phaseHint);
    const { delta, partialOutput } = extractDeltaFromAssistantEvent(event.assistantMessageEvent);
    if (delta.length > 0 || (partialOutput !== undefined && partialOutput > 0)) {
      state.rateTracker.onStreamDelta(delta, partialOutput, phaseHint);
      scheduleFooterRender(state, false);
    } else if (phaseHint) {
      scheduleFooterRender(state, false);
    }
  });
  pi.on("message_end", (event, ctx) => {
    state.activeCtx = ctx;
    if ((event.message as { role?: unknown } | undefined)?.role === "assistant") {
      state.rateTracker.onStreamEnd(readAssistantOutputTokens(event.message));
      observeFooterEffects(state, ctx);
      scheduleEffectTick(state);
      scheduleFooterRender(state, true);
    }
  });
  pi.on("tool_execution_start", (_ev, ctx) => { state.activeCtx = ctx; state.rateTracker.onToolStart(); scheduleEffectTick(state); scheduleFooterRender(state, true); });
  pi.on("tool_execution_end", (_ev, ctx) => { state.activeCtx = ctx; state.rateTracker.onToolEnd(); scheduleEffectTick(state); scheduleFooterRender(state, true); });
  pi.on("turn_end", (_ev, ctx) => { state.activeCtx = ctx; observeFooterEffects(state, ctx); scheduleFooterRender(state, true); });
  pi.on("agent_end", (_ev, ctx) => { state.activeCtx = ctx; state.rateTracker.onAgentEnd(); observeFooterEffects(state, ctx); scheduleEffectTick(state); scheduleFooterRender(state, true); });
  pi.on("session_compact", (_ev, ctx) => { state.activeCtx = ctx; observeFooterEffects(state, ctx); scheduleFooterRender(state, true); });
  pi.on("thinking_level_select", (_ev, ctx) => { state.activeCtx = ctx; if (state.layout === "detailed" && state.effectsTracker.observeEffortChange(state.effectsMode)) scheduleEffectTick(state); scheduleFooterRender(state, true); });
  pi.on("model_select", (_ev, ctx) => { state.activeCtx = ctx; state.cachedContext = null; scheduleFooterRender(state, true); });
  pi.on("ui_prompt_start", () => { if (state.hoveredTarget !== null) { state.hoveredTarget = null; scheduleFooterRender(state, true); } });
}

function handleEffectsBusPayload(state: FooterControllerState, payload: unknown): void {
  if (!payload || typeof payload !== "object") return;
  const rec = payload as { mode?: unknown; enabled?: unknown; preset?: unknown };
  const parsed = normalizeEffectsDisplayMode(rec.mode) ?? (typeof rec.enabled === "boolean" ? (rec.enabled ? "power" : "off") : undefined);
  const parsedPreset = normalizeEffectsPreset(rec.preset);
  if (!parsed && !parsedPreset) return;
  if (parsedPreset) state.effectsPreset = parsedPreset;
  if (parsed) {
    const allowed = !isTerminalColorDisabled(state.env) && (!state.activeCtx || isInteractiveTuiMode(state.activeCtx));
    state.effectsMode = allowed ? parsed : "off";
  }
  if (state.effectsMode === "off") {
    clearEffectTimer(state);
    state.effectsTracker.clearAnimations();
  } else {
    scheduleEffectTick(state);
  }
  scheduleFooterRender(state, true);
}

function handleShakeBusPayload(state: FooterControllerState, payload: unknown): void {
  if (!payload || typeof payload !== "object") return;
  const kind = (payload as { kind?: unknown }).kind;
  if (kind !== "apply" && kind !== "undo") return;
  state.cachedContext = null;
  if (!state.activeCtx) return;
  observeFooterEffects(state, state.activeCtx);
  scheduleFooterRender(state, true);
}

function subscribeFooterBuses(pi: ExtensionAPI, state: FooterControllerState): void {
  if (state.busesSubscribed || typeof pi.events?.on !== "function") return;
  state.busesSubscribed = true;
  const register = (event: string, listener: (payload: unknown) => void) => {
    const unsub = pi.events.on(event, listener);
    if (typeof unsub === "function") state.busUnsubs.push(unsub);
  };
  register("tea:route-state-changed", () => { state.cachedContext = null; if (state.activeCtx) scheduleFooterRender(state, true); });
  register(TUI_EFFECTS_CHANGED_EVENT, (payload) => handleEffectsBusPayload(state, payload));
  register(TEA_SHAKE_CHANGED_EVENT, (payload) => handleShakeBusPayload(state, payload));
}

function resetFooterRuntime(state: FooterControllerState): void {
  clearRenderThrottle(state);
  clearEffectTimer(state);
  state.rateTracker.reset();
  state.effectsTracker.reset();
  state.hoveredTarget = null;
  state.cachedUsage = null;
  state.cachedContext = null;
}

function wireFooterLifecycleHooks(pi: ExtensionAPI, state: FooterControllerState, env: NodeJS.ProcessEnv): void {
  pi.on("session_start", (_event, ctx) => {
    const restored = restoreFooterSettings(ctx, env);
    const fx = resolveFooterEffectsConfig(ctx, env);
    state.enabled = restored.enabled;
    state.layout = restored.layout;
    state.effectsMode = fx.mode;
    state.effectsPreset = fx.preset;
    state.lastHitBoxes = [];
    resetFooterRuntime(state);
    subscribeFooterBuses(pi, state);
    applyFooterInstall(pi, state, ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    state.activeCtx = ctx;
    const restored = restoreFooterSettings(ctx, env);
    const fx = resolveFooterEffectsConfig(ctx, env);
    state.effectsMode = fx.mode;
    state.effectsPreset = fx.preset;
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
    writeSessionResumeHint(ctx.sessionManager as ResumeHintSessionManagerLike | undefined, env);
    for (const unsub of state.busUnsubs) unsub();
    state.busUnsubs.length = 0;
    state.busesSubscribed = false;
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
    effectsPreset: DEFAULT_EFFECTS_PRESET,
    hoveredTarget: null,
    lastHitBoxes: [],
    activeCtx: null,
    requestRender: null,
    throttleTimer: null,
    effectTimer: null,
    busesSubscribed: false,
    busUnsubs: [],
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
