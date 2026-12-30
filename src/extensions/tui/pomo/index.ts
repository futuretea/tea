import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { TUI_POWER_BURST_EVENT } from "../../../core/config/display-config.js";
import { resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import {
  type PomodoroService,
  getSharedPomodoroService,
} from "../../../core/tui/pomo/service.js";
import {
  type PomoCompletionEvent,
  type PomoPanelTab,
  formatPomoClock,
  formatPomoPhaseLabel,
} from "../../../core/tui/pomo/types.js";
import type { FooterThemeAdapter } from "../../../core/tui/tui-primitives.js";
import { isInteractiveTuiMode } from "../../session/branch-state.js";
import {
  formatPomoCompletionNotice,
  getPomoCommandCompletions,
  handlePomoSlashCommand,
} from "./commands.js";
import { TeaPomoPanel, createPomoDockWidget, openPomoPanel } from "./panel-host.js";

export { TeaPomoPanel };

export const POMO_STATUS_KEY = "tea-pomo";
export const POMO_WIDGET_KEY = "tea-pomo-widget";

function formatCompactPomoStatusBadge(service: PomodoroService): string | undefined {
  const snap = service.getSnapshot();
  if (snap.status === "idle") return undefined;
  if (snap.status === "awaiting_next") {
    return `[✓ ${formatPomoPhaseLabel(snap.nextPhase, true)} ready · /pomo next]`;
  }
  const icon = snap.status === "paused" ? "⏸" : "◔";
  return `[${icon} ${formatPomoPhaseLabel(snap.phase, true)} ${formatPomoClock(snap.remainingMs)} · /pomo]`;
}

function defaultRingTerminalBell(): void {
  if (!process.stdout.isTTY || process.stdout.destroyed || !process.stdout.writable) return;
  process.stdout.write("\x07");
}

function invokeBellSafely(ringBell: () => void): boolean {
  try {
    ringBell();
    return true;
  } catch {
    return false;
  }
}

function syncPomoDock(
  ctx: ExtensionContext | null,
  service: PomodoroService,
  openPanel?: () => void,
): void {
  if (!ctx) return;
  const ui = ctx.ui;
  const snap = service.getSnapshot();
  const isActive = snap.status !== "idle";
  const canMountWidget = isInteractiveTuiMode(ctx) && typeof ui?.setWidget === "function";

  ui?.setStatus?.(POMO_STATUS_KEY, !canMountWidget && isActive ? formatCompactPomoStatusBadge(service) : undefined);
  if (!canMountWidget) return;

  if (!openPanel || !isActive) {
    ui.setWidget(POMO_WIDGET_KEY, undefined);
    return;
  }

  ui.setWidget(
    POMO_WIDGET_KEY,
    (tui, theme) =>
      createPomoDockWidget({
        service,
        tui,
        theme: theme as FooterThemeAdapter,
        onOpenPanel: openPanel,
      }),
    { placement: "belowEditor" },
  );
}

function clearPomoUiOnShutdown(ctx: ExtensionContext): void {
  const ui = ctx.ui as {
    setStatus?: (key: string, text: string | undefined) => void;
    setWidget?: (key: string, content: undefined) => void;
  } | undefined;
  ui?.setStatus?.(POMO_STATUS_KEY, undefined);
  if (isInteractiveTuiMode(ctx)) ui?.setWidget?.(POMO_WIDGET_KEY, undefined);
}

export interface RegisterPomoExtensionOptions {
  readonly serviceOverride?: PomodoroService;
  readonly ringBell?: () => void;
}

class PomoSessionHost {
  private readonly pi: ExtensionAPI;
  private readonly service: PomodoroService;
  private readonly ringBell: () => void;
  private activeCtx: ExtensionContext | null = null;
  private closeActivePanel: (() => void) | null = null;
  private openingPanel = false;
  private sessionEpoch = 0;
  private unsubscribeSnapshot: (() => void) | null = null;
  private unsubscribeCompletion: (() => void) | null = null;
  private dockVisible = false;

  constructor(pi: ExtensionAPI, service: PomodoroService, ringBell: () => void) {
    this.pi = pi;
    this.service = service;
    this.ringBell = ringBell;
  }

  private triggerOpenFromDock = (): void => {
    void this.openPanel();
  };

  private handleCompletion = (event: PomoCompletionEvent): void => {
    const ctx = this.activeCtx;
    if (!ctx) return;
    ctx.ui?.notify?.(formatPomoCompletionNotice(event), "info");
    if (event.bellEnabled && isInteractiveTuiMode(ctx)) {
      invokeBellSafely(this.ringBell);
    }
    if (event.completedPhase === "focus" && isInteractiveTuiMode(ctx)) {
      this.pi.events?.emit?.(TUI_POWER_BURST_EVENT, {
        kind: "pomo_complete",
        count: event.todayCompleted,
      });
    }
  };

  syncDock(forceRemount = false): void {
    const snap = this.service.getSnapshot();
    const isActive = snap.status !== "idle";
    const canMountWidget = Boolean(
      this.activeCtx && isInteractiveTuiMode(this.activeCtx) && typeof this.activeCtx.ui?.setWidget === "function",
    );
    const shouldShowWidget = isActive && !this.closeActivePanel && canMountWidget;
    if (!forceRemount && canMountWidget && shouldShowWidget && this.dockVisible) return;
    this.dockVisible = shouldShowWidget;
    syncPomoDock(this.activeCtx, this.service, isActive && !this.closeActivePanel ? this.triggerOpenFromDock : undefined);
  }

  openPanel = async (panelOptions?: { tab?: PomoPanelTab }): Promise<void> => {
    if (!this.activeCtx || this.closeActivePanel || this.openingPanel) return;
    this.openingPanel = true;
    try {
      await openPomoPanel({
        ctx: this.activeCtx,
        service: this.service,
        initialTab: panelOptions?.tab,
        getEpoch: () => this.sessionEpoch,
        setActiveCloser: (close) => {
          this.closeActivePanel = close;
          this.syncDock(true);
        },
      });
    } finally {
      this.openingPanel = false;
    }
  };

  activateCtx(ctx: ExtensionContext): void {
    this.activeCtx = ctx;
    if (!this.unsubscribeSnapshot) {
      this.unsubscribeSnapshot = this.service.subscribe(() => this.syncDock(false));
    }
    if (!this.unsubscribeCompletion) {
      this.unsubscribeCompletion = this.service.subscribeCompletion(this.handleCompletion);
    }
  }

  resetForBoundary(ctx: ExtensionContext): void {
    this.sessionEpoch += 1;
    const close = this.closeActivePanel;
    this.closeActivePanel = null;
    close?.();
    this.dockVisible = false;
    this.activateCtx(ctx);
    this.syncDock(true);
  }

  shutdown(event: unknown, ctx: ExtensionContext): void {
    this.sessionEpoch += 1;
    const close = this.closeActivePanel;
    this.closeActivePanel = null;
    close?.();
    this.unsubscribeSnapshot?.();
    this.unsubscribeSnapshot = null;
    this.unsubscribeCompletion?.();
    this.unsubscribeCompletion = null;
    this.activeCtx = null;
    this.dockVisible = false;
    clearPomoUiOnShutdown(ctx);
    if ((event as { reason?: unknown } | undefined)?.reason === "quit") this.service.dispose();
  }
}

export function registerPomoExtension(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv = process.env,
  options: RegisterPomoExtensionOptions = {},
): void {
  if (typeof pi.registerCommand !== "function") return;
  const service = options.serviceOverride ?? getSharedPomodoroService(resolveTeaHome(env));
  const host = new PomoSessionHost(pi, service, options.ringBell ?? defaultRingTerminalBell);

  pi.on("session_start", (_event, ctx) => host.resetForBoundary(ctx));
  pi.on("session_tree", (_event, ctx) => host.resetForBoundary(ctx));
  pi.on("session_shutdown", (event, ctx) => host.shutdown(event, ctx));

  const commandSpec = {
    description:
      "Background Pomodoro timer with live status strip, presets, and daily stats: /pomo [start|break|next|pause|resume|skip|reset|stop|label|preset|config|bell|stats|status]",
    getArgumentCompletions: (prefix: string) => getPomoCommandCompletions(prefix),
    async handler(args: string, ctx: ExtensionContext) {
      host.activateCtx(ctx);
      await handlePomoSlashCommand({
        rawArgs: args,
        ctx,
        service,
        openPanel: host.openPanel,
      });
    },
  };

  pi.registerCommand("pomo", commandSpec);
  pi.registerCommand("pomodoro", {
    ...commandSpec,
    description: "Alias for /pomo Pomodoro timer",
  });
}
