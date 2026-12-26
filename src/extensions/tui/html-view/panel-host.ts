import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { allocateImageId, getCellDimensions, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import type { ProtectedPathRule } from "../../../core/config-schema.js";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import {
  type MouseHitBox,
  type TuiMouseEventLike,
  findMouseHit,
  isLeftClick,
  resolvePositiveTerminalRows,
} from "../../../core/tui/action-hint.js";
import {
  createHtmlBrowserSession,
  type HtmlBrowserSession,
  type HtmlFrameSnapshot,
} from "../../../core/tui/html-view/browser-session.js";
import {
  type HtmlPagePixelSize,
  mapMouseEventToCdp,
  mapTerminalKeyToCdpEvents,
  resolveReservedPanelAction,
} from "../../../core/tui/html-view/input-mapper.js";
import {
  type HtmlPanelRenderDeps,
  type HtmlViewportLayout,
  computeHtmlViewportLayout,
  renderHtmlViewPanel,
} from "../../../core/tui/html-view/panel-render.js";
import type { HtmlViewPanelOutcome, NormalizedHtmlViewRequest } from "../../../core/tui/html-view/schema.js";
import type { FooterThemeAdapter } from "../../../core/tui/tui-primitives.js";
import {
  type HtmlPanelCloseFn,
  type HtmlViewHostDeps,
  emitHtmlViewBlocked,
  preflightHtmlViewOpen,
} from "./panel-preflight.js";

export type { HtmlPanelCloseFn, HtmlViewHostDeps };

const RESIZE_DEBOUNCE_MS = 60;

function viewportNeedsResize(a: HtmlPagePixelSize, b: HtmlPagePixelSize): boolean {
  return (
    Math.abs(a.widthPx - b.widthPx) >= 8 ||
    Math.abs(a.heightPx - b.heightPx) >= 8 ||
    (a.deviceScaleFactor ?? 1) !== (b.deviceScaleFactor ?? 1)
  );
}

export interface HtmlViewPanelTui {
  requestRender(): void;
  readonly terminal?: {
    readonly columns?: number;
    readonly rows?: number;
  };
}

interface CachedPanelRender {
  readonly width: number;
  readonly terminalRows: number | undefined;
  readonly tallMode: boolean;
  readonly frame: HtmlFrameSnapshot | null;
  readonly statusMessage: string | undefined;
  readonly lines: string[];
  readonly layout: HtmlViewportLayout;
  readonly footerHits: readonly MouseHitBox<string>[];
}

export class TeaHtmlViewPanel {
  focused = false;
  readonly capturesViewportInput = true;

  private readonly request: NormalizedHtmlViewRequest;
  private readonly tui: HtmlViewPanelTui;
  private readonly theme: FooterThemeAdapter;
  private readonly onDone: (outcome: HtmlViewPanelOutcome) => void;
  private readonly renderDeps: HtmlPanelRenderDeps;
  private readonly imageId = allocateImageId();
  private readonly launchAbort = new AbortController();

  private tallMode = false;
  private frame: HtmlFrameSnapshot | null = null;
  private statusMessage: string | undefined = "Starting local Chromium session…";
  private lastLayout: HtmlViewportLayout;
  private lastRequestedPageSize: HtmlPagePixelSize;
  private lastFooterHits: readonly MouseHitBox<string>[] = [];
  private cachedRender: CachedPanelRender | null = null;
  private pointerCaptured = false;
  private session: HtmlBrowserSession | null = null;
  private resizeTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private readonly onProcessExit: () => void;

  constructor(
    request: NormalizedHtmlViewRequest,
    executablePath: string,
    cwd: string,
    protectedPaths: readonly ProtectedPathRule[],
    env: NodeJS.ProcessEnv,
    tui: HtmlViewPanelTui,
    theme: FooterThemeAdapter,
    onDone: (outcome: HtmlViewPanelOutcome) => void,
    deps: HtmlViewHostDeps = {},
  ) {
    this.request = request;
    this.tui = tui;
    this.theme = theme;
    this.onDone = onDone;
    this.renderDeps = deps.renderDeps ?? {};

    const initialCols = tui.terminal?.columns ?? 100;
    const initialRows = resolvePositiveTerminalRows(tui.terminal?.rows);
    const cellDims = deps.getCellDimensions?.() ?? getCellDimensions();
    this.lastLayout = computeHtmlViewportLayout(initialCols, initialRows, this.tallMode, cellDims);
    this.lastRequestedPageSize = this.lastLayout.targetPageSize;

    this.onProcessExit = () => {
      this.launchAbort.abort();
      this.session?.disposeSync();
    };
    process.once("exit", this.onProcessExit);
    this.startBrowserSession(executablePath, cwd, protectedPaths, env, deps);
  }

  private startBrowserSession(
    executablePath: string,
    cwd: string,
    protectedPaths: readonly ProtectedPathRule[],
    env: NodeJS.ProcessEnv,
    deps: HtmlViewHostDeps,
  ): void {
    const createSessionFn = deps.createSession ?? createHtmlBrowserSession;
    void createSessionFn({
      executablePath,
      source: this.request.source,
      cwd,
      protectedPaths,
      initialViewport: this.lastLayout.targetPageSize,
      imageFormat: "png",
      env,
      signal: this.launchAbort.signal,
      callbacks: {
        onFrame: (nextFrame) => {
          if (this.closed) return;
          this.frame = nextFrame;
          if (this.statusMessage === "Starting local Chromium session…") {
            this.statusMessage = undefined;
          }
          this.cachedRender = null;
          this.tui.requestRender();
        },
        onBridgeSubmit: (data, serializedJson) => {
          this.closeWith({ kind: "submitted", data, serializedJson });
        },
        onBridgeCancel: (reason) => {
          this.closeWith(reason ? { kind: "cancelled", reason } : { kind: "cancelled" });
        },
        onStatus: (message) => {
          if (this.closed) return;
          this.statusMessage = sanitizeTerminalInlineText(message);
          this.cachedRender = null;
          this.tui.requestRender();
        },
        onFatalError: (message) => {
          this.closeWith({ kind: "error", message: sanitizeTerminalInlineText(message) });
        },
      },
    }).then(
      (session) => {
        if (this.closed) {
          this.session = session;
          this.closeActiveSession(false);
          return;
        }
        this.session = session;
        if (viewportNeedsResize(this.lastRequestedPageSize, session.pageSize)) {
          void session.resize(this.lastRequestedPageSize).catch(() => {});
        }
      },
      (err) => {
        process.removeListener("exit", this.onProcessExit);
        if (this.closed) return;
        const message = err instanceof Error ? err.message : String(err);
        this.closeWith({ kind: "error", message: sanitizeTerminalInlineText(message) });
      },
    );
  }

  handleInput(data: string): void {
    if (this.closed) return;
    const reserved = resolveReservedPanelAction(data);
    if (reserved === "cancel") {
      this.closeWith({ kind: "cancelled" });
      return;
    }
    if (reserved === "toggle_height") {
      this.toggleHeight();
      return;
    }
    if (reserved === "reload") {
      this.triggerReload();
      return;
    }
    const commands = mapTerminalKeyToCdpEvents(data);
    if (commands.length > 0 && this.session) {
      this.clearTransientWarningStatus();
      void this.session.dispatch(commands).catch(() => {});
    }
  }

  handleMouse(event: TuiMouseEventLike): TuiMouseEventResult | undefined {
    if (this.closed) return undefined;
    const footerHit = findMouseHit(this.lastFooterHits, event.x, event.y);
    if (footerHit !== undefined) {
      if (event.type === "press" && event.button === "left") {
        return { handled: true, render: false };
      }
      if (isLeftClick(event)) {
        return this.activateFooterHit(footerHit);
      }
    }

    const clamp = this.pointerCaptured && (event.type === "drag" || event.type === "release");
    const mapped = mapMouseEventToCdp(
      event as TuiMouseEventLike & { shift?: boolean; alt?: boolean; ctrl?: boolean },
      this.lastLayout.rect,
      this.lastLayout.targetPageSize,
      { clampToViewport: clamp },
    );
    if (event.type === "release") this.pointerCaptured = false;
    if (mapped === undefined) return undefined;
    if (mapped === null) return { handled: true, render: false };

    if (event.type === "press") {
      this.pointerCaptured = true;
      this.clearTransientWarningStatus();
    }
    this.forwardViewportMouse(event.type, mapped);
    return {
      handled: true,
      render: false,
      ...(event.type === "press" ? { focus: true, capture: true } : {}),
    };
  }

  private forwardViewportMouse(type: string | undefined, mapped: { readonly method: string; readonly params: Record<string, unknown> }): void {
    const session = this.session;
    if (!session) return;
    if (type === "drag" && session.enqueueDrag) {
      session.enqueueDrag(mapped);
      return;
    }
    if (type === "move" && session.enqueueMouseMove) {
      session.enqueueMouseMove(mapped);
      return;
    }
    if (type === "wheel" && session.enqueueWheel) {
      session.enqueueWheel(mapped);
      return;
    }
    void session.dispatch([mapped]).catch(() => {});
  }

  render(width: number): string[] {
    const terminalRows = resolvePositiveTerminalRows(this.tui.terminal?.rows);
    const cellDims = this.renderDeps.cellDimensions ?? getCellDimensions();
    const desired = computeHtmlViewportLayout(width, terminalRows, this.tallMode, cellDims);
    if (!this.closed && viewportNeedsResize(desired.targetPageSize, this.lastRequestedPageSize)) {
      this.lastRequestedPageSize = desired.targetPageSize;
      this.scheduleResize(desired.targetPageSize);
    }

    const cached = this.cachedRender;
    if (
      cached &&
      cached.width === width &&
      cached.terminalRows === terminalRows &&
      cached.tallMode === this.tallMode &&
      cached.frame === this.frame &&
      cached.statusMessage === this.statusMessage
    ) {
      this.lastLayout = cached.layout;
      this.lastFooterHits = cached.footerHits;
      return cached.lines;
    }

    const rendered = renderHtmlViewPanel(
      {
        title: this.request.title,
        tallMode: this.tallMode,
        frame: this.frame,
        ...(this.statusMessage ? { statusMessage: this.statusMessage } : {}),
        imageId: this.imageId,
        ...(terminalRows !== undefined ? { terminalRows } : {}),
      },
      width,
      this.theme,
      this.renderDeps,
    );
    this.lastLayout = rendered.layout;
    this.lastFooterHits = rendered.footerHits;
    this.cachedRender = {
      width,
      terminalRows,
      tallMode: this.tallMode,
      frame: this.frame,
      statusMessage: this.statusMessage,
      lines: rendered.lines,
      layout: rendered.layout,
      footerHits: rendered.footerHits,
    };
    return rendered.lines;
  }

  invalidate(): void {
    this.cachedRender = null;
  }

  forceClose(outcome: HtmlViewPanelOutcome, options?: { readonly sync?: boolean }): void {
    this.closeWith(outcome, options?.sync === true);
  }

  private activateFooterHit(hitKey: string): TuiMouseEventResult {
    if (hitKey === "Esc") {
      this.closeWith({ kind: "cancelled" });
      return { handled: true };
    }
    if (hitKey === "Shift+Tab" || hitKey === "S-Tab") {
      this.toggleHeight();
      return { handled: true, render: true };
    }
    if (hitKey === "Ctrl+R" || hitKey === "C-r") {
      this.triggerReload();
      return { handled: true };
    }
    return { handled: true, render: false };
  }

  private toggleHeight(): void {
    this.tallMode = !this.tallMode;
    this.cachedRender = null;
    const cols = this.tui.terminal?.columns ?? this.lastLayout.rect.cols + 4;
    const rows = resolvePositiveTerminalRows(this.tui.terminal?.rows);
    const cellDims = this.renderDeps.cellDimensions ?? getCellDimensions();
    const next = computeHtmlViewportLayout(cols, rows, this.tallMode, cellDims);
    this.lastRequestedPageSize = next.targetPageSize;
    this.scheduleResize(next.targetPageSize);
    this.tui.requestRender();
  }

  private clearTransientWarningStatus(): void {
    if (
      this.statusMessage &&
      this.statusMessage !== "Starting local Chromium session…" &&
      this.statusMessage !== "Reloading…"
    ) {
      this.statusMessage = undefined;
      this.cachedRender = null;
      this.tui.requestRender();
    }
  }

  private triggerReload(): void {
    if (!this.session) return;
    this.statusMessage = "Reloading…";
    this.cachedRender = null;
    this.tui.requestRender();
    void this.session.reload().then(
      () => {
        if (!this.closed && this.statusMessage === "Reloading…") {
          this.statusMessage = undefined;
          this.cachedRender = null;
          this.tui.requestRender();
        }
      },
      (err) => {
        if (this.closed) return;
        const message = err instanceof Error ? err.message : String(err);
        this.statusMessage = sanitizeTerminalInlineText(`Reload failed: ${message}`);
        this.cachedRender = null;
        this.tui.requestRender();
      },
    );
  }

  private scheduleResize(size: HtmlPagePixelSize): void {
    if (this.closed) return;
    if (this.resizeTimer) clearTimeout(this.resizeTimer);
    this.resizeTimer = setTimeout(() => {
      this.resizeTimer = null;
      if (this.closed || !this.session) return;
      void this.session.resize(size).catch(() => {});
    }, RESIZE_DEBOUNCE_MS);
  }

  private closeActiveSession(sync: boolean): void {
    const active = this.session;
    this.session = null;
    if (!active) return;
    if (sync) {
      active.disposeSync();
      process.removeListener("exit", this.onProcessExit);
      return;
    }
    void active.close().finally(() => {
      process.removeListener("exit", this.onProcessExit);
    });
  }

  private closeWith(outcome: HtmlViewPanelOutcome, sync = false): void {
    if (this.closed) {
      if (sync && this.session) this.closeActiveSession(true);
      return;
    }
    this.closed = true;
    this.pointerCaptured = false;
    this.launchAbort.abort();
    if (this.resizeTimer) {
      clearTimeout(this.resizeTimer);
      this.resizeTimer = null;
    }
    if (this.session) {
      this.closeActiveSession(sync);
    } else {
      process.removeListener("exit", this.onProcessExit);
    }
    this.onDone(outcome);
  }
}

export async function openHtmlViewInlinePanel(
  pi: ExtensionAPI,
  request: NormalizedHtmlViewRequest,
  ctx: ExtensionContext,
  signal: AbortSignal | undefined,
  env: NodeJS.ProcessEnv,
  onPanelOpen: (close: HtmlPanelCloseFn) => void,
  onPanelClose: () => void,
  deps: HtmlViewHostDeps = {},
  isStale?: () => boolean,
): Promise<HtmlViewPanelOutcome> {
  if (isStale?.()) return { kind: "aborted" };
  const preflight = preflightHtmlViewOpen(request, ctx, signal, env, deps);
  if (!preflight.ok) return preflight.outcome;

  const activeCloseRef: { fn: HtmlPanelCloseFn | null } = { fn: null };
  let opened = false;
  const onAbort = () => {
    activeCloseRef.fn?.({ kind: "aborted" });
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const outcome = await ctx.ui.custom<HtmlViewPanelOutcome>(
      (tui, theme, _kb, done) => {
        if (signal?.aborted || isStale?.()) {
          done({ kind: "aborted" });
          return { render: () => [], invalidate: () => {} };
        }
        const panel = new TeaHtmlViewPanel(
          request,
          preflight.executablePath,
          ctx.cwd,
          preflight.protectedPaths,
          env,
          tui as HtmlViewPanelTui,
          theme as FooterThemeAdapter,
          (res) => {
            done(res);
          },
          deps,
        );
        const closeFn: HtmlPanelCloseFn = (res, opts) => panel.forceClose(res, opts);
        activeCloseRef.fn = closeFn;
        opened = true;
        emitHtmlViewBlocked(pi, { active: true, label: request.title });
        onPanelOpen(closeFn);
        return panel;
      },
      { blocked: { kind: "question", message: request.title } },
    );
    return outcome ?? { kind: "cancelled" };
  } finally {
    activeCloseRef.fn?.({ kind: "aborted" });
    if (opened) emitHtmlViewBlocked(pi, { active: false });
    signal?.removeEventListener("abort", onAbort);
    activeCloseRef.fn = null;
    onPanelClose();
  }
}
