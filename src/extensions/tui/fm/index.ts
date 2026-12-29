import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import { searchRadioBrowserStations } from "../../../core/tui/fm/radio-browser.js";
import { type FmRadioService, getSharedFmRadioService } from "../../../core/tui/fm/service.js";
import type { FmPanelTab } from "../../../core/tui/fm/types.js";
import type { FooterThemeAdapter } from "../../../core/tui/tui-primitives.js";
import { isInteractiveTuiMode } from "../../session/branch-state.js";
import { getFmCommandCompletions, handleFmSlashCommand } from "./commands.js";
import { TeaFmPanel, createFmDockWidget, openFmPanel } from "./panel-host.js";

export { TeaFmPanel };

export const FM_STATUS_KEY = "tea-fm";
export const FM_WIDGET_KEY = "tea-fm-widget";

function formatCompactFmStatusBadge(service: FmRadioService): string | undefined {
  const snap = service.getSnapshot();
  if (!snap.station || snap.status === "stopped") return undefined;
  const name = sanitizeTerminalInlineText(snap.station.name);
  const icon = snap.status === "paused" ? "⏸" : snap.status === "error" ? "!" : "♫";
  return `[${icon} ${name} · /fm]`;
}

function syncFmDock(
  ctx: ExtensionContext | null,
  service: FmRadioService,
  openPanel?: () => void,
): void {
  if (!ctx) return;
  const ui = ctx.ui;
  const snap = service.getSnapshot();
  const isActive = Boolean(snap.station && snap.status !== "stopped");
  const canMountWidget = isInteractiveTuiMode(ctx) && typeof ui?.setWidget === "function";

  ui?.setStatus?.(FM_STATUS_KEY, !canMountWidget && isActive ? formatCompactFmStatusBadge(service) : undefined);
  if (!canMountWidget) return;

  if (!openPanel || !isActive) {
    ui.setWidget(FM_WIDGET_KEY, undefined);
    return;
  }

  ui.setWidget(
    FM_WIDGET_KEY,
    (tui, theme) =>
      createFmDockWidget({
        service,
        tui,
        theme: theme as FooterThemeAdapter,
        onOpenPanel: openPanel,
      }),
    { placement: "belowEditor" },
  );
}

function clearFmUiOnShutdown(ctx: ExtensionContext): void {
  const ui = ctx.ui as {
    setStatus?: (key: string, text: string | undefined) => void;
    setWidget?: (key: string, content: undefined) => void;
  } | undefined;
  ui?.setStatus?.(FM_STATUS_KEY, undefined);
  if (isInteractiveTuiMode(ctx)) ui?.setWidget?.(FM_WIDGET_KEY, undefined);
}

export interface RegisterFmExtensionOptions {
  readonly serviceOverride?: FmRadioService;
  readonly searchFn?: typeof searchRadioBrowserStations;
}

class FmSessionHost {
  private readonly service: FmRadioService;
  private readonly env: NodeJS.ProcessEnv;
  private readonly searchFn?: typeof searchRadioBrowserStations;
  private activeCtx: ExtensionContext | null = null;
  private closeActivePanel: (() => void) | null = null;
  private openingPanel = false;
  private sessionEpoch = 0;
  private unsubscribeService: (() => void) | null = null;
  private dockVisible = false;

  constructor(
    service: FmRadioService,
    env: NodeJS.ProcessEnv,
    searchFn?: typeof searchRadioBrowserStations,
  ) {
    this.service = service;
    this.env = env;
    this.searchFn = searchFn;
  }

  private triggerOpenFromDock = (): void => {
    void this.openPanel();
  };

  syncDock(forceRemount = false): void {
    const snap = this.service.getSnapshot();
    const isActive = Boolean(snap.station && snap.status !== "stopped");
    const canMountWidget = Boolean(
      this.activeCtx && isInteractiveTuiMode(this.activeCtx) && typeof this.activeCtx.ui?.setWidget === "function",
    );
    const shouldShowWidget = isActive && !this.closeActivePanel && canMountWidget;
    if (!forceRemount && canMountWidget && shouldShowWidget && this.dockVisible) return;
    this.dockVisible = shouldShowWidget;
    syncFmDock(this.activeCtx, this.service, isActive && !this.closeActivePanel ? this.triggerOpenFromDock : undefined);
  }

  openPanel = async (panelOptions?: { tab?: FmPanelTab; searchQuery?: string }): Promise<void> => {
    if (!this.activeCtx || this.closeActivePanel || this.openingPanel) return;
    this.openingPanel = true;
    try {
      await openFmPanel({
        ctx: this.activeCtx,
        service: this.service,
        env: this.env,
        initialTab: panelOptions?.tab,
        initialSearchQuery: panelOptions?.searchQuery,
        searchFn: this.searchFn,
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
    if (this.unsubscribeService) return;
    this.unsubscribeService = this.service.subscribe(() => this.syncDock(false));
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
    this.unsubscribeService?.();
    this.unsubscribeService = null;
    this.activeCtx = null;
    this.dockVisible = false;
    clearFmUiOnShutdown(ctx);
    if ((event as { reason?: unknown } | undefined)?.reason === "quit") this.service.dispose();
  }
}

export function registerFmExtension(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv = process.env,
  options: RegisterFmExtensionOptions = {},
): void {
  const service = options.serviceOverride ?? getSharedFmRadioService(resolveTeaHome(env), env);
  const host = new FmSessionHost(service, env, options.searchFn);

  pi.on("session_start", (_event, ctx) => host.resetForBoundary(ctx));
  pi.on("session_tree", (_event, ctx) => host.resetForBoundary(ctx));
  pi.on("session_shutdown", (event, ctx) => host.shutdown(event, ctx));

  pi.registerCommand("fm", {
    description:
      "Listen to internet radio in the background: /fm [play|pause|resume|stop|next|prev|vol <0-100>|mute|search <q>|add <url>|fav|status]",
    getArgumentCompletions: (prefix: string) => getFmCommandCompletions(prefix),
    async handler(args: string, ctx: ExtensionContext) {
      host.activateCtx(ctx);
      await handleFmSlashCommand({
        rawArgs: args,
        ctx,
        service,
        env,
        openPanel: host.openPanel,
        searchFn: options.searchFn,
      });
    },
  });
}
