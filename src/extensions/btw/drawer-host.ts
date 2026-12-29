import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BtwSideSession, BtwThreadMode } from "../../core/btw/side-session.js";
import { redactHighConfidenceSecrets } from "../../core/guard/secret-redact.js";
import type { SessionModelRuntimeCache } from "../../core/guard/session/usage-bridge.js";
import { sanitizeTerminalInlineText } from "../../core/guard/terminal-sanitize.js";
import { type TuiMouseEventLike, type TuiMouseResultLike, isLeftClick } from "../../core/tui/action-hint.js";
import { isInteractiveTuiMode } from "../session/branch-state.js";
import type { PromptEffectsState } from "../tui/terminal-ux/composer-effects-host.js";
import type { BtwMainActivityTracker } from "./main-activity.js";
import { type BtwDrawerSize, type BtwOverlayTheme, type BtwOverlayTui, TeaBtwOverlay } from "./overlay.js";
import { renderMinimizedBtwDockLines } from "./overlay-format.js";
import type { BtwSuggestionController } from "./suggestion.js";

const BTW_DOCK_WIDGET_KEY = "tea-btw-dock";
const DRAWER_RESET_COMMAND_RE = /^\/(?:btw\s+)?(?:clear|new)(?:\s+([\s\S]*))?$/i;

export function formatBtwErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return sanitizeTerminalInlineText(redactHighConfidenceSecrets(raw).text);
}

export interface PendingSessionEntry {
  readonly mode: BtwThreadMode;
  readonly gen: number;
  readonly promise: Promise<BtwSideSession>;
}

export interface BtwDrawerActions {
  readonly onSubmitQuestion: (ctx: ExtensionContext, mode: BtwThreadMode, text: string) => void;
  readonly onResetSession: (ctx: ExtensionContext, question: string) => void;
  readonly onHandoff: (ctx: ExtensionContext, summarize: boolean) => Promise<void>;
}

export interface BtwEffectsBridge {
  readonly getState: () => PromptEffectsState;
  readonly ensureLoaded: (ctx: ExtensionContext) => void;
}

export interface BtwController {
  readonly pi: ExtensionAPI;
  session: BtwSideSession | null;
  pendingSession: PendingSessionEntry | null;
  pendingQuestion: Promise<BtwSideSession> | null;
  sessionGen: number;
  drawerMountGen: number;
  overlay: TeaBtwOverlay | null;
  mounted: boolean;
  closeDone: (() => void) | null;
  openingDrawer: boolean;
  sizeMode: BtwDrawerSize;
  activeMode: BtwThreadMode;
  activeCtx: ExtensionContext | null;
  dockWidgetMounted: boolean;
  dockWidgetRender: (() => void) | null;
  readonly effects: BtwEffectsBridge;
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
    ctx.ui.setWidget?.(BTW_DOCK_WIDGET_KEY, undefined);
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
  if (typeof ctx.ui.setWidget !== "function") return;
  ctrl.dockWidgetMounted = true;
  ctx.ui.setWidget(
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
  ctrl.drawerMountGen += 1;
  ctrl.closeDone = null;
  ctrl.mounted = false;
  ctrl.openingDrawer = false;
  if (!keepOverlayInstance) {
    ctrl.suggestions.cancelAndClear();
    ctrl.overlay = null;
    overlay?.dispose();
    if (ctrl.session === null && ctrl.pendingSession === null) {
      ctrl.activeMode = "contextual";
    }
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
  ctrl.activeMode = "contextual";
  ctrl.activeCtx = null;
  ctrl.runtimeCache.clear();
}

function tryHandleDrawerCommand(text: string, ctrl: BtwController, ctx: ExtensionContext): boolean {
  const trimmed = text.trim();
  const normalized = trimmed.toLowerCase();
  if (normalized === "/exit" || normalized === "/btw exit") {
    disposeAll(ctrl);
    ctx.ui.notify("Closed BTW side session.", "info");
    return true;
  }
  const resetMatch = DRAWER_RESET_COMMAND_RE.exec(trimmed);
  if (resetMatch) {
    ctrl.actions.onResetSession(ctx, resetMatch[1]?.trim() ?? "");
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
      getEffectsState: () => ctrl.effects.getState(),
    },
    ctrl.session?.mode === mode ? ctrl.session.getExchanges() : undefined,
  );
}

function mountDrawerCustomUi(
  ctrl: BtwController,
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  existingOverlay: TeaBtwOverlay | null,
): void {
  if (ctx.signal?.aborted || !isInteractiveTuiMode(ctx) || typeof ctx.ui.custom !== "function") return;
  const mountGen = ctrl.drawerMountGen;
  ctrl.openingDrawer = true;
  clearMinimizedDockWidget(ctrl);
  let ownCloseDone: (() => void) | null = null;

  void ctx.ui
    .custom<void>((tui, theme, _keybindings, done) => {
      if (ctrl.drawerMountGen !== mountGen || ctx.signal?.aborted) {
        ctrl.openingDrawer = false;
        done(undefined);
        return { render: () => [], invalidate() {} };
      }
      const liveMode = ctrl.activeMode;
      ownCloseDone = () => done(undefined);
      ctrl.closeDone = ownCloseDone;
      ctrl.openingDrawer = false;
      ctrl.mounted = true;
      if (existingOverlay) {
        existingOverlay.setMounted(true);
        existingOverlay.setMode(liveMode);
        ctrl.overlay = existingOverlay;
        return existingOverlay;
      }
      const overlay = createDrawerComponent(ctrl, pi, ctx, liveMode, tui, theme);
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
      if (ctrl.drawerMountGen === mountGen) (ctrl.activeCtx ?? ctx).ui.notify(formatBtwErrorMessage(err), "error");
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
  ctrl.effects.ensureLoaded(ctx);
  if (ctrl.mounted && ctrl.overlay) {
    ctrl.overlay.setMode(mode);
    return;
  }
  if (ctrl.openingDrawer) return;
  mountDrawerCustomUi(ctrl, pi, ctx, ctrl.overlay);
}
