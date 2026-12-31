import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import type { ProtectedPathRule } from "../../../core/config-schema.js";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import {
  type MouseHitBox,
  type TuiMouseEventLike,
  findMouseHit,
  isLeftClick,
} from "../../../core/tui/action-hint.js";
import type { TeaHtmlNativeDaemon } from "../../../core/tui/html-view/native-daemon.js";
import {
  createHtmlNativeSession,
  type HtmlNativeSession,
} from "../../../core/tui/html-view/native-session.js";
import { renderHtmlViewPanel } from "../../../core/tui/html-view/panel-render.js";
import type { HtmlViewPanelOutcome, NormalizedHtmlViewRequest } from "../../../core/tui/html-view/schema.js";
import type { FooterThemeAdapter } from "../../../core/tui/tui-primitives.js";
import {
  type HtmlPanelCloseFn,
  type HtmlViewHostDeps,
  emitHtmlViewBlocked,
  preflightHtmlViewOpen,
} from "./panel-preflight.js";

export type { HtmlPanelCloseFn, HtmlViewHostDeps };

export interface HtmlViewPanelTui {
  requestRender(): void;
  readonly terminal?: {
    readonly columns?: number;
    readonly rows?: number;
  };
}

interface CachedPanelRender {
  readonly width: number;
  readonly opened: boolean;
  readonly statusMessage: string | undefined;
  readonly lines: string[];
  readonly footerHits: readonly MouseHitBox<string>[];
}

export class TeaHtmlViewPanel {
  focused = false;
  readonly capturesViewportInput = true;

  private readonly request: NormalizedHtmlViewRequest;
  private readonly tui: HtmlViewPanelTui;
  private readonly theme: FooterThemeAdapter;
  private readonly onDone: (outcome: HtmlViewPanelOutcome) => void;
  private readonly launchAbort = new AbortController();

  private opened = false;
  private statusMessage: string | undefined;
  private lastFooterHits: readonly MouseHitBox<string>[] = [];
  private cachedRender: CachedPanelRender | null = null;
  private session: HtmlNativeSession | null = null;
  private closed = false;
  private readonly onProcessExit: () => void;

  constructor(
    request: NormalizedHtmlViewRequest,
    daemon: TeaHtmlNativeDaemon,
    cwd: string,
    protectedPaths: readonly ProtectedPathRule[],
    tui: HtmlViewPanelTui,
    theme: FooterThemeAdapter,
    onDone: (outcome: HtmlViewPanelOutcome) => void,
    deps: HtmlViewHostDeps = {},
  ) {
    this.request = request;
    this.tui = tui;
    this.theme = theme;
    this.onDone = onDone;

    this.onProcessExit = () => {
      this.launchAbort.abort();
      this.session?.disposeSync();
    };
    process.once("exit", this.onProcessExit);
    this.startNativeSession(daemon, cwd, protectedPaths, deps);
  }

  private startNativeSession(
    daemon: TeaHtmlNativeDaemon,
    cwd: string,
    protectedPaths: readonly ProtectedPathRule[],
    deps: HtmlViewHostDeps,
  ): void {
    const createSessionFn = deps.createSession ?? createHtmlNativeSession;
    void createSessionFn({
      daemon,
      source: this.request.source,
      title: this.request.title,
      cwd,
      protectedPaths,
      signal: this.launchAbort.signal,
      callbacks: {
        onOpened: () => {
          if (this.closed) return;
          this.opened = true;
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
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
      this.closeWith({ kind: "cancelled" });
      return;
    }
    if (matchesKey(data, "ctrl+r")) {
      this.triggerReload();
    }
  }

  handleMouse(event: TuiMouseEventLike): TuiMouseEventResult | undefined {
    if (this.closed) return undefined;
    const footerHit = findMouseHit(this.lastFooterHits, event.x, event.y);
    if (footerHit === undefined) return undefined;
    if (event.type === "press" && event.button === "left") {
      return { handled: true, render: false };
    }
    if (isLeftClick(event)) {
      if (footerHit === "Esc") {
        this.closeWith({ kind: "cancelled" });
        return { handled: true };
      }
      if (footerHit === "Ctrl+R" || footerHit === "C-r") {
        this.triggerReload();
        return { handled: true };
      }
    }
    return undefined;
  }

  render(width: number): string[] {
    const cached = this.cachedRender;
    if (
      cached &&
      cached.width === width &&
      cached.opened === this.opened &&
      cached.statusMessage === this.statusMessage
    ) {
      this.lastFooterHits = cached.footerHits;
      return cached.lines;
    }

    const rendered = renderHtmlViewPanel(
      {
        title: this.request.title,
        opened: this.opened,
        ...(this.statusMessage ? { statusMessage: this.statusMessage } : {}),
      },
      width,
      this.theme,
    );
    this.lastFooterHits = rendered.footerHits;
    this.cachedRender = {
      width,
      opened: this.opened,
      statusMessage: this.statusMessage,
      lines: rendered.lines,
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
    this.launchAbort.abort();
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
  getDaemon: (executablePath: string, env: NodeJS.ProcessEnv) => TeaHtmlNativeDaemon,
  onPanelOpen: (close: HtmlPanelCloseFn) => void,
  onPanelClose: () => void,
  deps: HtmlViewHostDeps = {},
  isStale?: () => boolean,
): Promise<HtmlViewPanelOutcome> {
  if (isStale?.()) return { kind: "aborted" };
  const preflight = preflightHtmlViewOpen(request, ctx, signal, env, deps);
  if (!preflight.ok) return preflight.outcome;

  const daemon = getDaemon(preflight.executablePath, env);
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
          daemon,
          ctx.cwd,
          preflight.protectedPaths,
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
