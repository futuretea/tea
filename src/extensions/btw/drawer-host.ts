import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BtwSideSession, BtwThreadMode } from "../../core/btw/side-session.js";
import { redactHighConfidenceSecrets } from "../../core/guard/secret-redact.js";
import type { SessionModelRuntimeCache } from "../../core/guard/session/usage-bridge.js";
import { sanitizeTerminalInlineText } from "../../core/guard/terminal-sanitize.js";
import { type TuiMouseEventLike, type TuiMouseResultLike, isLeftClick } from "../../core/tui/action-hint.js";
import { isInteractiveTuiMode } from "../session/branch-state.js";
import type { BtwMainActivityTracker } from "./main-activity.js";
import { type BtwDrawerSize, type BtwOverlayTheme, type BtwOverlayTui, TeaBtwOverlay } from "./overlay.js";
import { renderMinimizedBtwDockLines } from "./overlay-format.js";
import type { BtwSuggestionController } from "./suggestion.js";

const BTW_DOCK_WIDGET_KEY = "tea-btw-dock";

export function formatBtwErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return sanitizeTerminalInlineText(redactHighConfidenceSecrets(raw).text);
}

interface UiWithDrawer {
  custom?: <T>(
    factory: (tui: BtwOverlayTui, theme: BtwOverlayTheme, keybindings: unknown, done: (v: T) => void) => TeaBtwOverlay,
  ) => Promise<T>;
  setWidget?: (
    key: string,
    content:
      | ((tui: { requestRender(): void }, theme: BtwOverlayTheme) => {
          render(width: number): string[];
          invalidate(): void;
          handleMouse?(event: TuiMouseEventLike): TuiMouseResultLike | undefined;
          dispose?(): void;
        })
      | undefined,
    options?: { placement?: "aboveEditor" | "belowEditor" },
  ) => void;
}

export interface PendingSessionEntry {
  readonly mode: BtwThreadMode;
  readonly gen: number;
  readonly promise: Promise<BtwSideSession>;
}

export interface BtwDrawerActions {
  readonly onSubmitQuestion: (ctx: ExtensionContext, mode: BtwThreadMode, text: string) => void;
  readonly onHandoff: (ctx: ExtensionContext, summarize: boolean) => Promise<void>;
}

export interface BtwController {
  readonly pi: ExtensionAPI;
  session: BtwSideSession | null;
  pendingSession: PendingSessionEntry | null;
  pendingQuestion: Promise<BtwSideSession> | null;
  sessionGen: number;
  overlay: TeaBtwOverlay | null;
  mounted: boolean;
  closeDone: (() => void) | null;
  openingDrawer: boolean;
  sizeMode: BtwDrawerSize;
  activeMode: BtwThreadMode;
  activeCtx: ExtensionContext | null;
  dockWidgetMounted: boolean;
  dockWidgetRender: (() => void) | null;
  readonly suggestions: BtwSuggestionController;
  readonly runtimeCache: SessionModelRuntimeCache;
  readonly mainActivity: BtwMainActivityTracker;
  readonly actions: BtwDrawerActions;
}

export function isBtwBusy(ctrl: BtwController): boolean {
  return ctrl.pendingQuestion !== null || Boolean(ctrl.session?.isBusy());
}

function resolveMetaLabel(ctrl: BtwController, pi: ExtensionAPI): string {
  const modelId = ctrl.session ? ctrl.session.modelId : ctrl.activeCtx?.model?.id;
  const level = ctrl.session?.thinkingLevel ?? pi.getThinkingLevel?.();
  return [modelId, level && level !== "off" ? level : undefined].filter(Boolean).join(" · ");
}

export function clearMinimizedDockWidget(ctrl: BtwController): void {
  const ctx = ctrl.activeCtx;
  if (ctrl.dockWidgetMounted && ctx && isInteractiveTuiMode(ctx)) {
    const ui = ctx.ui as unknown as UiWithDrawer;
    ui.setWidget?.(BTW_DOCK_WIDGET_KEY, undefined);
  }
  ctrl.dockWidgetMounted = false;
  ctrl.dockWidgetRender = null;
}

export function syncMinimizedDockWidget(ctrl: BtwController): void {
  const ctx = ctrl.activeCtx;
  const shouldShow = !ctrl.mounted && !ctrl.openingDrawer && (isBtwBusy(ctrl) || ctrl.overlay !== null);
  if (!shouldShow || !ctx || !isInteractiveTuiMode(ctx)) {
    clearMinimizedDockWidget(ctrl);
    return;
  }
  if (ctrl.dockWidgetMounted) {
    ctrl.dockWidgetRender?.();
    return;
  }
  const ui = ctx.ui as unknown as UiWithDrawer;
  if (typeof ui.setWidget !== "function") return;
  ctrl.dockWidgetMounted = true;
  ui.setWidget(
    BTW_DOCK_WIDGET_KEY,
    (tui, theme) => {
      ctrl.dockWidgetRender = () => tui.requestRender();
      return {
        render: (width: number) =>
          renderMinimizedBtwDockLines(
            {
              activeMode: ctrl.activeMode,
              busy: isBtwBusy(ctrl),
              turns: ctrl.session?.getExchanges().length ?? 0,
              hasDraft: Boolean(ctrl.overlay?.hasDraft()),
            },
            width,
            theme,
          ),
        handleMouse: (event: TuiMouseEventLike) => {
          if (!isLeftClick(event) || event.y !== 0 || ctrl.mounted || ctrl.openingDrawer) return undefined;
          const liveCtx = ctrl.activeCtx;
          if (!liveCtx) return undefined;
          ensureDrawerOpen(ctrl, ctrl.pi, liveCtx, ctrl.activeMode);
          return { handled: true };
        },
        invalidate() {},
        dispose: () => {
          ctrl.dockWidgetRender = null;
          ctrl.dockWidgetMounted = false;
        },
      };
    },
    { placement: "belowEditor" },
  );
}

export function closeDrawer(ctrl: BtwController, keepOverlayInstance = false): void {
  const done = ctrl.closeDone;
  const overlay = ctrl.overlay;
  ctrl.closeDone = null;
  ctrl.mounted = false;
  ctrl.openingDrawer = false;
  if (!keepOverlayInstance) {
    ctrl.suggestions.cancelAndClear();
    ctrl.overlay = null;
    overlay?.dispose();
  } else {
    overlay?.setMounted(false);
  }
  done?.();
  syncMinimizedDockWidget(ctrl);
}

export function disposeAll(ctrl: BtwController): void {
  ctrl.sessionGen += 1;
  ctrl.pendingSession = null;
  ctrl.pendingQuestion = null;
  ctrl.suggestions.cancelAndClear();
  closeDrawer(ctrl);
  clearMinimizedDockWidget(ctrl);
  ctrl.session?.dispose();
  ctrl.session = null;
  ctrl.activeCtx = null;
  ctrl.runtimeCache.clear();
}

function tryHandleDrawerCommand(text: string, ctrl: BtwController, ctx: ExtensionContext): boolean {
  const normalized = text.trim().toLowerCase();
  if (normalized === "/clear" || normalized === "/btw clear") {
    disposeAll(ctrl);
    ctx.ui.notify("Cleared BTW side conversation.", "info");
    return true;
  }
  if (normalized === "/inject" || normalized === "/btw inject") {
    void ctrl.actions.onHandoff(ctx, false);
    return true;
  }
  if (normalized === "/summarize" || normalized === "/btw summarize") {
    void ctrl.actions.onHandoff(ctx, true);
    return true;
  }
  return false;
}

function createDrawerComponent(
  ctrl: BtwController,
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  mode: BtwThreadMode,
  tui: BtwOverlayTui,
  theme: BtwOverlayTheme,
): TeaBtwOverlay {
  return new TeaBtwOverlay(
    tui,
    theme,
    mode,
    {
      onSubmit: (text) => {
        const liveCtx = ctrl.activeCtx ?? ctx;
        if (tryHandleDrawerCommand(text, ctrl, liveCtx)) return;
        ctrl.actions.onSubmitQuestion(liveCtx, ctrl.activeMode, text);
      },
      onAbortOrClose: () => {
        if (ctrl.pendingQuestion) {
          ctrl.pendingQuestion = null;
          tui.requestRender();
        } else if (ctrl.session?.isBusy()) {
          void ctrl.session.abort().catch(() => undefined);
        } else {
          const hasActiveThread = Boolean(ctrl.session && ctrl.session.getExchanges().length > 0);
          closeDrawer(ctrl, hasActiveThread);
        }
      },
      onUnfocus: () => closeDrawer(ctrl, true),
      onToggleSize: () => {
        ctrl.sizeMode = ctrl.sizeMode === "compact" ? "expanded" : "compact";
        tui.requestRender();
      },
      getSizeMode: () => ctrl.sizeMode,
      getMetaLabel: () => resolveMetaLabel(ctrl, pi),
      isBusy: () => isBtwBusy(ctrl),
      getSuggestion: () => ctrl.suggestions.getSuggestion((ctrl.activeCtx ?? ctx).cwd),
      onDismissSuggestion: () => ctrl.suggestions.cancelAndClear(),
    },
    ctrl.session?.mode === mode ? ctrl.session.getExchanges() : undefined,
  );
}

function mountDrawerCustomUi(
  ctrl: BtwController,
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  mode: BtwThreadMode,
  existingOverlay: TeaBtwOverlay | null,
): void {
  const ui = ctx.ui as unknown as UiWithDrawer;
  if (ctx.signal?.aborted || !isInteractiveTuiMode(ctx) || typeof ui.custom !== "function") return;
  const mountGen = ctrl.sessionGen;
  ctrl.openingDrawer = true;
  clearMinimizedDockWidget(ctrl);
  let ownCloseDone: (() => void) | null = null;

  void ui
    .custom<void>((tui, theme, _keybindings, done) => {
      if (ctrl.sessionGen !== mountGen || ctx.signal?.aborted) {
        ctrl.openingDrawer = false;
        done(undefined);
        return { render: () => [], invalidate() {} } as unknown as TeaBtwOverlay;
      }
      ownCloseDone = () => done(undefined);
      ctrl.closeDone = ownCloseDone;
      ctrl.openingDrawer = false;
      ctrl.mounted = true;
      if (existingOverlay) {
        existingOverlay.setMounted(true);
        existingOverlay.setMode(mode);
        ctrl.overlay = existingOverlay;
        return existingOverlay;
      }
      const overlay = createDrawerComponent(ctrl, pi, ctx, mode, tui, theme);
      ctrl.overlay = overlay;
      return overlay;
    })
    .catch((err) => {
      ctrl.openingDrawer = false;
      if (ownCloseDone && ctrl.closeDone === ownCloseDone) {
        ctrl.closeDone = null;
        ctrl.mounted = false;
      }
      syncMinimizedDockWidget(ctrl);
      ctx.ui.notify(formatBtwErrorMessage(err), "error");
    });
}

export function ensureDrawerOpen(
  ctrl: BtwController,
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  mode: BtwThreadMode,
): void {
  ctrl.activeCtx = ctx;
  ctrl.activeMode = mode;
  if (ctrl.mounted && ctrl.overlay) {
    ctrl.overlay.setMode(mode);
    return;
  }
  if (ctrl.openingDrawer) return;
  mountDrawerCustomUi(ctrl, pi, ctx, mode, ctrl.overlay);
}
