import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  allocateImageId,
  getCapabilities,
  getCellDimensions,
  type CellDimensions,
  type TerminalCapabilities,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { resolve } from "node:path";
import type { ProtectedPathRule } from "../../../core/config-schema.js";
import { resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import { resolveEffectiveConfigCached } from "../../../core/config/config-cache.js";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import {
  type MouseHitBox,
  type TuiMouseEventLike,
  findMouseHit,
  isLeftClick,
  resolvePositiveTerminalRows,
} from "../../../core/tui/action-hint.js";
import { detectSystemChromium, type BrowserDetectResult } from "../../../core/tui/html-view/browser-detect.js";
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
import { isInteractiveTuiMode } from "../../session/branch-state.js";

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

export interface HtmlViewHostDeps {
  readonly getCapabilities?: () => TerminalCapabilities;
  readonly getCellDimensions?: () => CellDimensions;
  readonly detectBrowser?: (env: NodeJS.ProcessEnv) => BrowserDetectResult;
  readonly createSession?: typeof createHtmlBrowserSession;
  readonly renderDeps?: HtmlPanelRenderDeps;
}

export type HtmlPanelCloseFn = (outcome: HtmlViewPanelOutcome, options?: { readonly sync?: boolean }) => void;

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
      void this.session.dispatch(commands);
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
    void session.dispatch([mapped]);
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
    void this.session.reload().then(() => {
      if (!this.closed && this.statusMessage === "Reloading…") {
        this.statusMessage = undefined;
        this.cachedRender = null;
        this.tui.requestRender();
      }
    });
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

function emitHtmlViewBlocked(
  pi: ExtensionAPI,
  data: { active: true; label: string } | { active: false },
): void {
  try {
    pi.events?.emit("herdr:blocked", data);
  } catch (err) {
    // Fail open: Herdr status notifications must never break html_view outcomes or cleanup.
    void err;
  }
}

function buildGraphicsUnsupportedMessage(
  request: NormalizedHtmlViewRequest,
  cwd: string,
): { readonly message: string; readonly filePath?: string } {
  const base =
    "Terminal inline graphics are not supported in this terminal (requires a Kitty or iTerm2 graphics-capable terminal such as Ghostty, Kitty, WezTerm, Warp, Herdr, or iTerm2).";
  if (request.source.kind === "file") {
    const absPath = resolve(cwd, request.source.filePath);
    return {
      message: `${base} Open the HTML file in an external browser instead: ${absPath}`,
      filePath: absPath,
    };
  }
  return {
    message: `${base} Save the HTML to a workspace file and open it in an external browser instead.`,
  };
}

function resolveProtectedPathsForCwd(
  cwd: string,
  env: NodeJS.ProcessEnv,
): { readonly ok: true; readonly rules: readonly ProtectedPathRule[] } | { readonly ok: false; readonly error: string } {
  try {
    const resolved = resolveEffectiveConfigCached(resolveTeaHome(env), cwd, env);
    const configErrors = resolved.errors.filter(
      (msg) => !msg.startsWith("[routing] ") && !msg.startsWith("[web] ") && !msg.startsWith("[advisor] "),
    );
    if (configErrors.length > 0) {
      return {
        ok: false,
        error: `Failed to resolve protectedPaths guardrails before opening HTML view: ${configErrors[0]}`,
      };
    }
    const rules = resolved.effective.guardrails.protectedPaths ?? [];
    return { ok: true, rules };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: `Failed to resolve protectedPaths guardrails before opening HTML view: ${detail}`,
    };
  }
}

function preflightHtmlViewOpen(
  request: NormalizedHtmlViewRequest,
  ctx: ExtensionContext,
  signal: AbortSignal | undefined,
  env: NodeJS.ProcessEnv,
  deps: HtmlViewHostDeps,
):
  | { readonly ok: true; readonly executablePath: string; readonly protectedPaths: readonly ProtectedPathRule[] }
  | { readonly ok: false; readonly outcome: HtmlViewPanelOutcome } {
  if (signal?.aborted) return { ok: false, outcome: { kind: "aborted" } };
  if (!isInteractiveTuiMode(ctx) || typeof ctx.ui?.custom !== "function") {
    return { ok: false, outcome: { kind: "ui_unavailable" } };
  }
  const caps = deps.getCapabilities ? deps.getCapabilities() : getCapabilities();
  if (!caps.images) {
    const info = buildGraphicsUnsupportedMessage(request, ctx.cwd);
    return {
      ok: false,
      outcome: {
        kind: "graphics_unsupported",
        message: info.message,
        ...(info.filePath ? { filePath: info.filePath } : {}),
      },
    };
  }
  const browser = deps.detectBrowser ? deps.detectBrowser(env) : detectSystemChromium({ env });
  if (!browser.ok) {
    return { ok: false, outcome: { kind: "browser_unavailable", message: browser.message } };
  }
  const protectedConfig = resolveProtectedPathsForCwd(ctx.cwd, env);
  if (!protectedConfig.ok && request.source.kind === "file") {
    return { ok: false, outcome: { kind: "error", message: protectedConfig.error } };
  }
  return {
    ok: true,
    executablePath: browser.executablePath,
    protectedPaths: protectedConfig.ok ? protectedConfig.rules : [],
  };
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
