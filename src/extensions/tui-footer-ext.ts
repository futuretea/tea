import { existsSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getCapabilities } from "@earendil-works/pi-tui";
import { TEA_RESUME_HINT_FILE_ENV, type TeaResumeHintPayload } from "../core/config-schema.js";
import { atomicWriteTextFile } from "../core/fs-atomic.js";
import { type VirtualRouteFooterInfo, isTeaVirtualRouteModel } from "../core/config/routing/config.js";
import { type RouteBranchEntryLike, readLatestRouteBranchState } from "../core/config/routing/engine.js";
import {
  type FooterLayoutMode,
  type FooterThemeAdapter,
  type FooterUsageTotals,
  TokenRateTracker,
  accumulateSessionUsageEntries,
  extractSessionUsageTotals,
  renderTeaFooterLines,
} from "../core/tui-footer.js";
import { findLatestBranchCustomEntryData, isInteractiveTuiMode } from "./session/branch-state.js";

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

interface CachedUsage {
  sm: unknown;
  sessionId: string;
  leafId: string | null;
  smCount: number | undefined;
  entryCount: number;
  lastEntry: unknown;
  totals: FooterUsageTotals;
}

interface CachedContextSnapshot {
  sm: unknown;
  sessionId: string;
  leafId: string | null;
  smCount: number | undefined;
  entryCount: number;
  lastEntry: unknown;
  provider: string | undefined;
  modelId: string | undefined;
  virtualRoute: VirtualRouteFooterInfo | undefined;
}

interface FooterSessionManagerProbe {
  getSessionId(): string;
  getEntries(): ReadonlyArray<unknown>;
  getLeafId?: () => string | null;
  getEntryCount?: () => number;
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
  cachedUsage: CachedUsage | null;
  cachedContext: CachedContextSnapshot | null;
}

function resolveVirtualRouteFooterInfo(ctx: ExtensionContext): VirtualRouteFooterInfo | undefined {
  if (!isTeaVirtualRouteModel(ctx.model)) return undefined;
  const model = ctx.model as { provider: string; id: string };
  const routeId = model.id.trim();
  const sm = ctx.sessionManager as { getBranch?: () => readonly unknown[] } | undefined;
  const branchEntries = typeof sm?.getBranch === "function" ? sm.getBranch() : [];
  const branchState = readLatestRouteBranchState(
    branchEntries as readonly RouteBranchEntryLike[],
    model.provider,
    routeId,
  );
  if (!branchState) return { routeId };
  const slashIdx = branchState.modelRef.indexOf("/");
  const hasProvider = slashIdx > 0 && slashIdx < branchState.modelRef.length - 1;
  const physicalProvider = hasProvider ? branchState.modelRef.slice(0, slashIdx) : undefined;
  const physicalModelId = hasProvider ? branchState.modelRef.slice(slashIdx + 1) : branchState.modelRef;
  return {
    routeId,
    ...(physicalProvider ? { physicalProvider } : {}),
    physicalModelId,
    thinkingLevel: branchState.thinkingLevel,
    pin: branchState.pin,
  };
}

function readAssistantOutputTokens(message: unknown): number | undefined {
  if (!message || typeof message !== "object") return undefined;
  const m = message as { role?: unknown; usage?: { output?: unknown } };
  if (m.role !== "assistant") return undefined;
  return typeof m.usage?.output === "number" ? m.usage.output : undefined;
}

function extractDeltaFromAssistantEvent(ev: unknown): { delta: string; partialOutput?: number } {
  if (!ev || typeof ev !== "object") return { delta: "" };
  const e = ev as { type?: unknown; delta?: unknown; partial?: unknown };
  const partialOutput = readAssistantOutputTokens(e.partial);
  if (e.type === "text_delta" || e.type === "thinking_delta" || e.type === "toolcall_delta") {
    return { delta: typeof e.delta === "string" ? e.delta : "", partialOutput };
  }
  return { delta: "", partialOutput };
}

function isFastUsageCacheHit(
  prev: CachedUsage,
  sm: unknown,
  sessionId: string,
  hasLeafId: boolean,
  leafId: string | null,
  smCount: number | undefined,
): boolean {
  return (
    hasLeafId &&
    smCount !== undefined &&
    prev.sm === sm &&
    prev.sessionId === sessionId &&
    prev.leafId === leafId &&
    prev.smCount === smCount
  );
}

function isExactEntriesCacheHit(
  prev: CachedUsage,
  sm: unknown,
  sessionId: string,
  leafId: string | null,
  entryCount: number,
  lastEntry: unknown,
): boolean {
  return (
    prev.sm === sm &&
    prev.sessionId === sessionId &&
    prev.leafId === leafId &&
    prev.entryCount === entryCount &&
    prev.lastEntry === lastEntry
  );
}

function canIncrementUsageCache(
  prev: CachedUsage,
  sm: unknown,
  sessionId: string,
  entries: ReadonlyArray<unknown>,
): boolean {
  return (
    prev.sm === sm &&
    prev.sessionId === sessionId &&
    entries.length > prev.entryCount &&
    (prev.entryCount === 0 || entries[prev.entryCount - 1] === prev.lastEntry)
  );
}

function readCachedUsageTotals(ctx: ExtensionContext, prev: CachedUsage | null): CachedUsage {
  const sm = ctx.sessionManager as FooterSessionManagerProbe;
  const sessionId = sm.getSessionId();
  const hasLeafId = typeof sm.getLeafId === "function";
  const leafId = hasLeafId ? sm.getLeafId!() : null;
  const smCount = typeof sm.getEntryCount === "function" ? sm.getEntryCount() : undefined;
  if (prev && isFastUsageCacheHit(prev, sm, sessionId, hasLeafId, leafId, smCount)) return prev;

  const entries = sm.getEntries();
  const lastEntry = entries.length > 0 ? entries[entries.length - 1] : undefined;
  if (prev && isExactEntriesCacheHit(prev, sm, sessionId, leafId, entries.length, lastEntry)) return prev;
  if (prev && canIncrementUsageCache(prev, sm, sessionId, entries)) {
    const nextTotals: FooterUsageTotals = { ...prev.totals };
    accumulateSessionUsageEntries(nextTotals, entries, prev.entryCount);
    return { sm, sessionId, leafId, smCount, entryCount: entries.length, lastEntry, totals: nextTotals };
  }
  return {
    sm,
    sessionId,
    leafId,
    smCount,
    entryCount: entries.length,
    lastEntry,
    totals: extractSessionUsageTotals(entries),
  };
}

function isContextCacheHit(
  prev: CachedContextSnapshot,
  usage: CachedUsage,
  provider: string | undefined,
  modelId: string | undefined,
): boolean {
  return (
    prev.sm === usage.sm &&
    prev.sessionId === usage.sessionId &&
    prev.leafId === usage.leafId &&
    prev.smCount === usage.smCount &&
    prev.entryCount === usage.entryCount &&
    prev.lastEntry === usage.lastEntry &&
    prev.provider === provider &&
    prev.modelId === modelId
  );
}

function readCachedContextSnapshot(
  ctx: ExtensionContext,
  usage: CachedUsage,
  model: { id?: string; provider?: string } | undefined,
  prev: CachedContextSnapshot | null,
): CachedContextSnapshot {
  if (prev && isContextCacheHit(prev, usage, model?.provider, model?.id)) return prev;
  return {
    sm: usage.sm,
    sessionId: usage.sessionId,
    leafId: usage.leafId,
    smCount: usage.smCount,
    entryCount: usage.entryCount,
    lastEntry: usage.lastEntry,
    provider: model?.provider,
    modelId: model?.id,
    virtualRoute: resolveVirtualRouteFooterInfo(ctx),
  };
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

function serializeExtensionStatuses(statuses: ReadonlyMap<string, string>): string {
  if (statuses.size === 0) return "";
  let out = "";
  for (const [k, v] of statuses) out += `${k}=${v}\0`;
  return out;
}

function buildFooterRenderKey(input: Parameters<typeof renderTeaFooterLines>[0]): string {
  const u = input.usageTotals;
  const c = input.contextUsage;
  const r = input.tokenRate;
  const vr = input.virtualRoute;
  const rateRounded = r.tokensPerSec !== null ? Math.round(r.tokensPerSec * 10) : null;
  return JSON.stringify([
    input.cwd,
    input.gitBranch,
    input.sessionName,
    input.provider,
    input.modelId,
    input.modelSupportsReasoning,
    input.thinkingLevel,
    vr?.routeId,
    vr?.physicalProvider,
    vr?.physicalModelId,
    vr?.thinkingLevel,
    vr?.pin,
    input.availableProviderCount,
    u.input,
    u.output,
    u.cacheRead,
    u.cacheWrite,
    u.cost,
    u.latestCacheHitRate,
    c?.tokens,
    c?.contextWindow,
    c?.percent,
    r.active,
    rateRounded,
    r.estimated,
    r.ttftMs,
    input.layout,
    serializeExtensionStatuses(input.extensionStatuses),
  ]);
}

function buildFooterComponent(
  pi: ExtensionAPI,
  state: FooterControllerState,
  initialCtx: ExtensionContext,
  tui: { requestRender(): void },
  theme: FooterThemeAdapter,
  footerData: FooterDataView,
): FooterComponentInstance {
  state.requestRender = () => tui.requestRender();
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
      clearRenderThrottle(state);
      state.requestRender = null;
      cachedLines = null;
      unsubBranch();
    },
    render(width: number): string[] {
      const currentCtx = state.activeCtx ?? initialCtx;
      state.cachedUsage = readCachedUsageTotals(currentCtx, state.cachedUsage);
      const sm = currentCtx.sessionManager as { getSessionName?: () => string | undefined };
      const model = currentCtx.model as { id?: string; provider?: string; reasoning?: boolean } | undefined;
      state.cachedContext = readCachedContextSnapshot(currentCtx, state.cachedUsage, model, state.cachedContext);
      const input = {
        width,
        cwd: currentCtx.cwd,
        homeDir,
        gitBranch: footerData.getGitBranch(),
        sessionName: typeof sm.getSessionName === "function" ? sm.getSessionName() : undefined,
        provider: model?.provider,
        modelId: model?.id,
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
