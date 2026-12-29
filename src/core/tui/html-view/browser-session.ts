import { randomBytes } from "node:crypto";
import type { ProtectedPathRule } from "../../config-schema.js";
import { startHtmlAssetServer, type HtmlAssetServer } from "./asset-server.js";
import {
  BRIDGE_BINDING_NAME,
  HtmlInputCoalescer,
  buildHtmlFrameSnapshot,
  buildTeaBridgeBootstrapScript,
  clampHtmlViewportSize,
} from "./bridge.js";
import {
  connectCdpWebSocket,
  launchHeadlessChromium,
  type CdpTransport,
  type LaunchedChromium,
} from "./cdp-client.js";
import { HtmlCdpEventRouter } from "./cdp-events.js";
import type { CdpDispatchCommand, HtmlPagePixelSize } from "./input-mapper.js";
import type { HtmlViewSource } from "./schema.js";

export { buildTeaBridgeBootstrapScript };

const FRAME_THROTTLE_MS = 50;
const INITIAL_FALLBACK_SCREENSHOT_MS = 80;
const BROWSER_CLOSE_TIMEOUT_MS = 500;

export type HtmlFrameImageFormat = "png" | "jpeg";

export interface HtmlFrameSnapshot {
  readonly pngBase64: string;
  /** Encoded bitmap width in physical pixels (for terminal image rendering and cropping). */
  readonly widthPx: number;
  /** Encoded bitmap height in physical pixels (for terminal image rendering and cropping). */
  readonly heightPx: number;
  /** Logical CSS viewport width (for CDP mouse coordinate mapping). Defaults to widthPx. */
  readonly cssWidthPx?: number;
  /** Logical CSS viewport height (for CDP mouse coordinate mapping). Defaults to heightPx. */
  readonly cssHeightPx?: number;
}

export interface HtmlBrowserSessionCallbacks {
  readonly onFrame: (frame: HtmlFrameSnapshot) => void;
  readonly onBridgeSubmit: (data: unknown, serializedJson: string) => void;
  readonly onBridgeCancel: (reason?: string) => void;
  readonly onStatus?: (message: string) => void;
  readonly onFatalError: (message: string) => void;
}

export interface HtmlBrowserSessionDeps {
  readonly startAssetServer?: typeof startHtmlAssetServer;
  readonly launchChromium?: typeof launchHeadlessChromium;
  readonly connectCdp?: typeof connectCdpWebSocket;
}

export interface HtmlBrowserSessionOptions {
  readonly executablePath: string;
  readonly source: HtmlViewSource;
  readonly cwd: string;
  readonly protectedPaths?: readonly ProtectedPathRule[];
  readonly initialViewport: HtmlPagePixelSize;
  readonly imageFormat?: HtmlFrameImageFormat;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  readonly callbacks: HtmlBrowserSessionCallbacks;
  readonly deps?: HtmlBrowserSessionDeps;
}

export interface HtmlBrowserSession {
  readonly pageSize: HtmlPagePixelSize;
  readonly resolvedFilePath?: string;
  resize(size: HtmlPagePixelSize): Promise<void>;
  dispatch(commands: readonly CdpDispatchCommand[]): Promise<void>;
  enqueueMouseMove?(command: CdpDispatchCommand): void;
  enqueueDrag?(command: CdpDispatchCommand): void;
  enqueueWheel?(command: CdpDispatchCommand): void;
  reload(): Promise<void>;
  close(): Promise<void>;
  disposeSync(): void;
}

function raceWithTimeout(promise: Promise<unknown>, ms: number): Promise<void> {
  return new Promise<void>((done) => {
    const timer = setTimeout(done, ms);
    timer.unref?.();
    void promise.then(
      () => {
        clearTimeout(timer);
        done();
      },
      () => {
        clearTimeout(timer);
        done();
      },
    );
  });
}

class HtmlBrowserSessionController implements HtmlBrowserSession {
  private readonly assetServer: HtmlAssetServer;
  private readonly bridgeNonce: string;
  private readonly imageFormat: HtmlFrameImageFormat;
  private readonly callbacks: HtmlBrowserSessionCallbacks;
  private readonly eventRouter: HtmlCdpEventRouter;
  private readonly inputCoalescer: HtmlInputCoalescer;
  private chromium: LaunchedChromium | null = null;
  private cdp: CdpTransport | null = null;
  private currentSize: HtmlPagePixelSize;
  private closing = false;
  private fullyClosed = false;
  private closePromise: Promise<void> | null = null;
  private sessionId = "";
  private mainTargetId = "";
  private mainFrameId = "";
  private screencast: "waiting" | "requested" | "live" | "resizing" | "failed" = "waiting";
  private screenshot: "idle" | "pending" | "queued" = "idle";
  private lastFrameDeliveredAt = 0;
  private lastDeliveredBase64 = "";
  private pendingFrame: HtmlFrameSnapshot | null = null;
  private pendingAckId: number | null = null;
  private frameTimer: ReturnType<typeof setTimeout> | null = null;
  private fallbackTimer: ReturnType<typeof setTimeout> | null = null;
  private unsubEvent: (() => void) | null = null;
  private unsubClose: (() => void) | null = null;
  private dispatchQueue: Promise<void> = Promise.resolve();

  constructor(assetServer: HtmlAssetServer, options: HtmlBrowserSessionOptions) {
    this.assetServer = assetServer;
    this.bridgeNonce = randomBytes(16).toString("hex");
    this.imageFormat = options.imageFormat ?? "png";
    this.callbacks = options.callbacks;
    this.currentSize = clampHtmlViewportSize(options.initialViewport);
    this.eventRouter = new HtmlCdpEventRouter({
      bridgeNonce: this.bridgeNonce,
      allowedMainFramePrefix: `${this.assetServer.origin}/${this.assetServer.nonce}/`,
      imageFormat: this.imageFormat,
      callbacks: this.callbacks,
      isClosing: () => this.closing,
      getCdp: () => this.cdp,
      getSessionId: () => this.sessionId,
      getMainTargetId: () => this.mainTargetId,
      getMainFrameId: () => this.mainFrameId,
      getCurrentSize: () => this.currentSize,
      onScreencastFrame: (frame, ackId) => {
        if (this.screencast === "resizing") return this.ackScreencastFrame(ackId);
        this.screencast = "live";
        this.cancelFallbackTimer();
        this.deliverFrame(frame, ackId);
      },
      ackScreencastFrame: (ackId) => this.ackScreencastFrame(ackId),
      onMainFrameNavigated: () => {
        // Page.navigate can resolve before Chrome has attached the new active renderer.
        if (this.screencast === "waiting" || this.screencast === "failed") this.startScreencast();
      },
      onDocumentReady: () => this.scheduleFallbackScreenshot(),
    });
    this.inputCoalescer = new HtmlInputCoalescer((cmd) => {
      // Pointer events have already been coalesced. Do not replay a backlog after a slow CDP reply.
      void this.sendInput([cmd]);
    });
  }

  get pageSize(): HtmlPagePixelSize {
    return this.currentSize;
  }

  get resolvedFilePath(): string | undefined {
    return this.assetServer.resolvedFilePath;
  }

  async start(options: HtmlBrowserSessionOptions): Promise<void> {
    const launchBrowser = options.deps?.launchChromium ?? launchHeadlessChromium;
    const connectCdp = options.deps?.connectCdp ?? connectCdpWebSocket;
    const onAbort = () => {
      void this.close();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      if (options.signal?.aborted || this.closing) {
        throw new Error("HTML view session aborted during startup.");
      }
      const launched = await launchBrowser({
        executablePath: options.executablePath,
        ...(options.env ? { env: options.env } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        ...(this.currentSize.deviceScaleFactor ? { deviceScaleFactor: this.currentSize.deviceScaleFactor } : {}),
        windowSize: { widthPx: this.currentSize.widthPx, heightPx: this.currentSize.heightPx },
      });
      if (options.signal?.aborted || this.closing) {
        await launched.dispose().catch(() => {});
        throw new Error("HTML view session aborted during startup.");
      }
      this.chromium = launched;
      const connectedCdp = await connectCdp(launched.wsEndpoint);
      if (options.signal?.aborted || this.closing) {
        await connectedCdp.close().catch(() => {});
        throw new Error("HTML view session aborted during startup.");
      }
      this.cdp = connectedCdp;
      this.unsubEvent = this.cdp.onEvent((event) => this.eventRouter.handleEvent(event));
      this.unsubClose = this.cdp.onClose((reason) => {
        if (!this.closing && !this.eventRouter.isBridgeSettled()) this.callbacks.onFatalError(reason);
      });
      await this.configureTargetAndNavigate(options.signal);
    } catch (err) {
      await this.close();
      throw err;
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
    }
  }

  async resize(size: HtmlPagePixelSize): Promise<void> {
    if (this.closing || !this.cdp || !this.sessionId) return;
    const cdp = this.cdp;
    const next = clampHtmlViewportSize(size);
    await this.applyViewport(cdp, next);
    if (this.closing) return;
    this.currentSize = next;
    this.clearPendingFrame(true);
    this.lastDeliveredBase64 = "";
    this.cancelFallbackTimer();
    // Chrome rejects a second start while the old bitmap size limits are active.
    if (this.screencast === "waiting") {
      this.scheduleFallbackScreenshot();
    } else if (this.screencast === "failed") {
      this.startScreencast();
    } else {
      this.screencast = "resizing";
      try {
        await cdp.send("Page.stopScreencast", {}, this.sessionId);
      } finally {
        if (next === this.currentSize && !this.closing) this.startScreencast();
      }
    }
  }

  enqueueMouseMove(command: CdpDispatchCommand): void {
    if (!this.closing) this.inputCoalescer.enqueueMove(command);
  }

  enqueueDrag(command: CdpDispatchCommand): void {
    if (!this.closing) this.inputCoalescer.enqueueDrag(command);
  }

  enqueueWheel(command: CdpDispatchCommand): void {
    if (!this.closing) {
      this.inputCoalescer.clearPendingMove();
      this.inputCoalescer.enqueueWheel(command);
    }
  }

  dispatch(commands: readonly CdpDispatchCommand[]): Promise<void> {
    if (this.closing || !this.cdp || !this.sessionId || commands.length === 0) {
      return Promise.resolve();
    }
    this.inputCoalescer.clearPendingMove();
    const batch = [...commands];
    this.dispatchQueue = this.dispatchQueue.then(() => this.sendInput(batch));
    return this.dispatchQueue;
  }

  private async sendInput(batch: readonly CdpDispatchCommand[]): Promise<void> {
    const cdp = this.cdp;
    if (this.closing || !cdp || !this.sessionId) return;
    await Promise.all(batch.map((cmd) => cdp.send(cmd.method, cmd.params, this.sessionId).catch(() => {})));
    this.captureFallbackScreenshot();
  }

  async reload(): Promise<void> {
    if (this.closing || !this.cdp || !this.sessionId) return;
    await this.cdp.send("Page.reload", { ignoreCache: true }, this.sessionId).catch(() => {});
  }

  close(): Promise<void> {
    if (this.fullyClosed) return Promise.resolve();
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.cleanupTimers();
    this.unsubEvent?.();
    this.unsubEvent = null;
    this.unsubClose?.();
    this.unsubClose = null;

    this.closePromise = (async () => {
      const activeCdp = this.cdp;
      this.cdp = null;
      if (activeCdp) {
        await raceWithTimeout(activeCdp.send("Browser.close"), BROWSER_CLOSE_TIMEOUT_MS);
        await activeCdp.close().catch(() => {});
      }
      const activeChromium = this.chromium;
      if (activeChromium) {
        await activeChromium.dispose().catch(() => {});
        this.chromium = null;
      }
      await this.assetServer.close().catch(() => {});
      this.fullyClosed = true;
    })();
    return this.closePromise;
  }

  disposeSync(): void {
    if (this.fullyClosed) return;
    this.closing = true;
    this.fullyClosed = true;
    this.cleanupTimers();
    this.unsubEvent?.();
    this.unsubClose?.();
    const activeCdp = this.cdp;
    this.cdp = null;
    if (activeCdp) void activeCdp.close().catch(() => {});
    this.chromium?.disposeSync();
    this.chromium = null;
    void this.assetServer.close().catch(() => {});
  }

  private async resolveOrCreatePageTarget(cdp: CdpTransport): Promise<string> {
    const existing = await cdp
      .send<{ targetInfos?: Array<{ targetId?: string; type?: string }> }>("Target.getTargets")
      .catch(() => ({ targetInfos: undefined }));
    const reused = existing.targetInfos?.find((t) => t.type === "page" && typeof t.targetId === "string");
    if (reused?.targetId) return reused.targetId;
    const created = await cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
    return created.targetId;
  }

  private async configureTargetAndNavigate(signal?: AbortSignal): Promise<void> {
    const cdp = this.cdp!;
    const [, , targetId] = await Promise.all([
      cdp.send("Browser.setDownloadBehavior", { behavior: "deny" }).catch(() => {}),
      cdp.send("Target.setDiscoverTargets", { discover: true }).catch(() => {}),
      this.resolveOrCreatePageTarget(cdp),
    ]);
    this.mainTargetId = targetId;

    const attached = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId: this.mainTargetId,
      flatten: true,
    });
    this.sessionId = attached.sessionId;

    const [, frameTree] = await Promise.all([
      cdp.send("Page.enable", {}, this.sessionId),
      cdp.send<{ frameTree?: { frame?: { id?: string } } }>("Page.getFrameTree", {}, this.sessionId),
    ]);
    this.mainFrameId = frameTree.frameTree?.frame?.id ?? "";

    await Promise.all([
      cdp.send("Runtime.enable", {}, this.sessionId),
      cdp.send("Page.setInterceptFileChooserDialog", { enabled: true }, this.sessionId).catch(() => {}),
      cdp.send("Runtime.addBinding", { name: BRIDGE_BINDING_NAME }, this.sessionId),
      cdp.send(
        "Page.addScriptToEvaluateOnNewDocument",
        { source: buildTeaBridgeBootstrapScript(this.bridgeNonce) },
        this.sessionId,
      ),
      cdp.send(
        "Fetch.enable",
        { patterns: [{ resourceType: "Document", requestStage: "Request" }] },
        this.sessionId,
      ),
      this.applyViewport(cdp, this.currentSize),
    ]);
    if (signal?.aborted || this.closing) {
      throw new Error("HTML view session aborted during startup.");
    }

    await cdp.send("Page.navigate", { url: this.assetServer.entryUrl }, this.sessionId);
    if (signal?.aborted || this.closing) return;

    this.scheduleFallbackScreenshot();
  }

  private applyViewport(cdp: CdpTransport, size: HtmlPagePixelSize): Promise<unknown> {
    return cdp.send(
      "Emulation.setDeviceMetricsOverride",
      { width: size.widthPx, height: size.heightPx, deviceScaleFactor: size.deviceScaleFactor ?? 1, mobile: false },
      this.sessionId,
    );
  }

  private startScreencast(): void {
    if (this.closing || !this.cdp) return;
    this.screencast = "requested";
    this.scheduleFallbackScreenshot();
    const size = this.currentSize;
    const dpr = size.deviceScaleFactor ?? 1;
    const params: Record<string, unknown> = {
      format: this.imageFormat,
      everyNthFrame: 1,
      // Let Chromium keep the latest paint while our terminal frame throttle holds the ACK.
      maxFramesInFlight: 1,
      sendLastFrame: true,
      maxWidth: Math.round(size.widthPx * dpr),
      maxHeight: Math.round(size.heightPx * dpr),
      ...(this.imageFormat === "jpeg" ? { quality: 82 } : {}),
    };
    void this.cdp.send("Page.startScreencast", params, this.sessionId).catch(() => {
      if (this.closing || size !== this.currentSize || this.screencast !== "requested") return;
      this.screencast = "failed";
      this.captureFallbackScreenshot();
    });
  }

  private scheduleFallbackScreenshot(): void {
    if (this.closing || this.screencast === "live" || this.fallbackTimer) return;
    this.fallbackTimer = setTimeout(() => {
      this.fallbackTimer = null;
      this.captureFallbackScreenshot();
    }, INITIAL_FALLBACK_SCREENSHOT_MS);
    this.fallbackTimer.unref?.();
  }

  private clearPendingFrame(ackPending: boolean): void {
    if (this.frameTimer) {
      clearTimeout(this.frameTimer);
      this.frameTimer = null;
    }
    if (ackPending && this.pendingAckId !== null) this.ackScreencastFrame(this.pendingAckId);
    this.pendingFrame = null;
    this.pendingAckId = null;
  }

  private cleanupTimers(): void {
    this.inputCoalescer.dispose();
    this.clearPendingFrame(false);
    this.cancelFallbackTimer();
  }

  private cancelFallbackTimer(): void {
    if (this.fallbackTimer) {
      clearTimeout(this.fallbackTimer);
      this.fallbackTimer = null;
    }
  }

  private ackScreencastFrame(ackId: number | null | undefined): void {
    if (ackId === null || ackId === undefined || this.closing || !this.cdp || !this.sessionId) return;
    void this.cdp.send("Page.screencastFrameAck", { sessionId: ackId }, this.sessionId).catch(() => {});
  }

  private deliverFrame(frame: HtmlFrameSnapshot, ackId?: number): void {
    if (this.closing) return;
    if (frame.pngBase64 === this.lastDeliveredBase64) {
      this.clearPendingFrame(true);
      this.ackScreencastFrame(ackId);
      return;
    }
    const now = Date.now();
    const elapsed = now - this.lastFrameDeliveredAt;
    if (elapsed >= FRAME_THROTTLE_MS && !this.frameTimer) {
      this.lastFrameDeliveredAt = now;
      this.lastDeliveredBase64 = frame.pngBase64;
      this.callbacks.onFrame(frame);
      this.ackScreencastFrame(ackId);
      return;
    }
    if (this.pendingAckId !== null) this.ackScreencastFrame(this.pendingAckId);
    this.pendingFrame = frame;
    this.pendingAckId = ackId ?? null;
    if (this.frameTimer) return;
    this.frameTimer = setTimeout(() => {
      const latest = this.pendingFrame;
      const latestAck = this.pendingAckId;
      this.clearPendingFrame(false);
      if (this.closing || !latest) return;
      this.lastFrameDeliveredAt = Date.now();
      this.lastDeliveredBase64 = latest.pngBase64;
      this.callbacks.onFrame(latest);
      this.ackScreencastFrame(latestAck);
    }, Math.max(4, FRAME_THROTTLE_MS - elapsed));
    this.frameTimer.unref?.();
  }

  private captureFallbackScreenshot(): void {
    if (this.closing || !this.cdp || !this.sessionId || this.screencast === "live" || this.screencast === "resizing") return;
    this.cancelFallbackTimer();
    // Keep one capture in flight and one trailing refresh for any intervening inputs.
    if (this.screenshot !== "idle") {
      this.screenshot = "queued";
      return;
    }
    this.screenshot = "pending";
    void this.readScreenshot(this.cdp, this.currentSize).finally(() => {
      const refresh = this.screenshot === "queued";
      this.screenshot = "idle";
      if (refresh) this.captureFallbackScreenshot();
    });
  }

  private async readScreenshot(cdp: CdpTransport, size: HtmlPagePixelSize): Promise<void> {
    const params = {
      format: this.imageFormat,
      ...(this.imageFormat === "jpeg" ? { quality: 82 } : {}),
    };
    const isCurrent = () => !this.closing && size === this.currentSize && this.screencast !== "live";
    try {
      const { data } = await cdp.send<{ data?: string }>("Page.captureScreenshot", params, this.sessionId);
      if (isCurrent() && typeof data === "string" && data) {
        this.deliverFrame(buildHtmlFrameSnapshot(data, this.imageFormat, size));
      }
    } catch {
      if (isCurrent()) this.callbacks.onStatus?.("Could not capture HTML frame.");
    }
  }
}

export async function createHtmlBrowserSession(options: HtmlBrowserSessionOptions): Promise<HtmlBrowserSession> {
  if (options.signal?.aborted) {
    throw new Error("HTML view session aborted before startup.");
  }
  const startServer = options.deps?.startAssetServer ?? startHtmlAssetServer;
  const assetServer = await startServer({
    source: options.source,
    cwd: options.cwd,
    ...(options.protectedPaths ? { protectedPaths: options.protectedPaths } : {}),
  });
  const controller = new HtmlBrowserSessionController(assetServer, options);
  await controller.start(options);
  return controller;
}
