import { randomBytes } from "node:crypto";
import type { ProtectedPathRule } from "../../config-schema.js";
import { startHtmlAssetServer, type HtmlAssetServer } from "./asset-server.js";
import {
  BRIDGE_BINDING_NAME,
  HtmlInputCoalescer,
  buildHtmlFrameSnapshot,
  buildTeaBridgeBootstrapScript,
  clampHtmlViewportSize,
  parseBridgePayload,
} from "./bridge.js";
import {
  connectCdpWebSocket,
  launchHeadlessChromium,
  type CdpEventEnvelope,
  type CdpTransport,
  type LaunchedChromium,
} from "./cdp-client.js";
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

function isAllowedSubframeUrl(url: string): boolean {
  const lower = url.toLowerCase();
  return (
    lower === "about:blank" ||
    lower.startsWith("http://") ||
    lower.startsWith("https://") ||
    lower.startsWith("data:")
  );
}

function raceWithTimeout(promise: Promise<unknown>, ms: number): Promise<void> {
  return new Promise<void>((done) => {
    const timer = setTimeout(done, ms);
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
  private readonly mainExecutionContextIds = new Set<number>();
  private readonly inputCoalescer: HtmlInputCoalescer;
  private chromium: LaunchedChromium | null = null;
  private cdp: CdpTransport | null = null;
  private currentSize: HtmlPagePixelSize;
  private closing = false;
  private fullyClosed = false;
  private closePromise: Promise<void> | null = null;
  private bridgeSettled = false;
  private sessionId = "";
  private mainTargetId = "";
  private mainFrameId = "";
  private screencastCount = 0;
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
    this.inputCoalescer = new HtmlInputCoalescer((cmd) => {
      if (this.closing || !this.cdp || !this.sessionId) return;
      void this.cdp.send(cmd.method, cmd.params, this.sessionId).catch(() => {});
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
      this.unsubEvent = this.cdp.onEvent((event) => this.handleCdpEvent(event));
      this.unsubClose = this.cdp.onClose((reason) => {
        if (!this.closing && !this.bridgeSettled) this.callbacks.onFatalError(reason);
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
    this.currentSize = clampHtmlViewportSize(size);
    await this.applyViewportAndScreencast();
    if (this.screencastCount === 0) this.captureFallbackScreenshot();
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
    this.dispatchQueue = this.dispatchQueue.then(async () => {
      if (this.closing || !this.cdp || !this.sessionId) return;
      const cdp = this.cdp;
      const sid = this.sessionId;
      await Promise.all(batch.map((cmd) => cdp.send(cmd.method, cmd.params, sid).catch(() => {})));
      if (this.screencastCount === 0) this.captureFallbackScreenshot();
    });
    return this.dispatchQueue;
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

    const { widthPx, heightPx } = this.currentSize;
    const dpr = this.currentSize.deviceScaleFactor ?? 1;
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
      cdp.send(
        "Emulation.setDeviceMetricsOverride",
        { width: widthPx, height: heightPx, deviceScaleFactor: dpr, mobile: false },
        this.sessionId,
      ),
    ]);
    if (signal?.aborted || this.closing) {
      throw new Error("HTML view session aborted during startup.");
    }

    await cdp.send("Page.navigate", { url: this.assetServer.entryUrl }, this.sessionId);
    if (signal?.aborted || this.closing) return;

    await this.startScreencast(cdp, this.currentSize);
    if (signal?.aborted || this.closing) return;

    this.fallbackTimer = setTimeout(() => {
      this.fallbackTimer = null;
      if (this.screencastCount === 0) this.captureFallbackScreenshot();
    }, INITIAL_FALLBACK_SCREENSHOT_MS);
  }

  private startScreencast(cdp: CdpTransport, size: HtmlPagePixelSize): Promise<unknown> {
    const dpr = size.deviceScaleFactor ?? 1;
    const params: Record<string, unknown> = {
      format: this.imageFormat,
      everyNthFrame: 1,
      maxWidth: Math.round(size.widthPx * dpr),
      maxHeight: Math.round(size.heightPx * dpr),
      ...(this.imageFormat === "jpeg" ? { quality: 82 } : {}),
    };
    return cdp.send("Page.startScreencast", params, this.sessionId).catch(() => {});
  }

  private async applyViewportAndScreencast(): Promise<void> {
    if (this.closing || !this.cdp || !this.sessionId) return;
    const { widthPx, heightPx } = this.currentSize;
    const dpr = this.currentSize.deviceScaleFactor ?? 1;
    await this.cdp.send(
      "Emulation.setDeviceMetricsOverride",
      { width: widthPx, height: heightPx, deviceScaleFactor: dpr, mobile: false },
      this.sessionId,
    );
    await this.startScreencast(this.cdp, this.currentSize);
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
  }

  private captureFallbackScreenshot(): void {
    if (this.closing || !this.cdp || !this.sessionId) return;
    const params: Record<string, unknown> = {
      format: this.imageFormat,
      ...(this.imageFormat === "jpeg" ? { quality: 82 } : {}),
    };
    void this.cdp
      .send<{ data?: string }>("Page.captureScreenshot", params, this.sessionId)
      .then((res) => {
        if (this.closing || typeof res.data !== "string" || !res.data) return;
        this.deliverFrame(buildHtmlFrameSnapshot(res.data, this.imageFormat, this.currentSize));
      })
      .catch(() => {});
  }

  private handleBridgePayload(rawPayload: string): void {
    if (this.closing || this.bridgeSettled) return;
    const outcome = parseBridgePayload(rawPayload, this.bridgeNonce);
    if (outcome.kind === "error") {
      this.callbacks.onStatus?.(outcome.message);
      return;
    }
    if (outcome.kind === "cancel") {
      this.bridgeSettled = true;
      this.callbacks.onBridgeCancel(outcome.reason);
      return;
    }
    if (outcome.kind === "submit") {
      this.bridgeSettled = true;
      this.callbacks.onBridgeSubmit(outcome.data, outcome.serializedJson);
    }
  }

  private handleExecutionContextCreated(params: Record<string, unknown>): void {
    const ctx = params.context as {
      id?: number;
      auxData?: { isDefault?: boolean; frameId?: string };
    } | undefined;
    if (
      typeof ctx?.id === "number" &&
      ctx.auxData?.isDefault === true &&
      this.mainFrameId &&
      ctx.auxData.frameId === this.mainFrameId
    ) {
      this.mainExecutionContextIds.add(ctx.id);
    }
  }

  private handleFetchRequestPaused(params: Record<string, unknown>): void {
    const requestId = typeof params.requestId === "string" ? params.requestId : "";
    if (!requestId || !this.cdp) return;
    const req = params.request as { url?: string } | undefined;
    const url = typeof req?.url === "string" ? req.url : "";
    const frameId = typeof params.frameId === "string" ? params.frameId : "";
    const isMainFrame = !this.mainFrameId || !frameId || frameId === this.mainFrameId;
    const allowedPrefix = `${this.assetServer.origin}/${this.assetServer.nonce}/`;
    const allowed = isMainFrame ? url.startsWith(allowedPrefix) : isAllowedSubframeUrl(url);
    if (allowed) {
      void this.cdp.send("Fetch.continueRequest", { requestId }, this.sessionId).catch(() => {});
      return;
    }
    this.callbacks.onStatus?.("Blocked navigation outside local HTML view");
    void this.cdp
      .send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, this.sessionId)
      .catch(() => {});
  }

  private handleScreencastFrame(params: Record<string, unknown>): void {
    const data = typeof params.data === "string" ? params.data : "";
    const ackId = typeof params.sessionId === "number" ? params.sessionId : undefined;
    if (!data) {
      this.ackScreencastFrame(ackId);
      return;
    }
    this.screencastCount += 1;
    const meta = params.metadata as { deviceWidth?: number; deviceHeight?: number } | undefined;
    this.deliverFrame(buildHtmlFrameSnapshot(data, this.imageFormat, this.currentSize, meta), ackId);
  }

  private handleTargetCreated(params: Record<string, unknown>): void {
    const info = params.targetInfo as { targetId?: string; type?: string } | undefined;
    if (info?.type === "page" && info.targetId && this.mainTargetId && info.targetId !== this.mainTargetId) {
      void this.cdp?.send("Target.closeTarget", { targetId: info.targetId }).catch(() => {});
    }
  }

  private handleBindingCalled(params: Record<string, unknown>): void {
    if (params.name !== BRIDGE_BINDING_NAME || typeof params.payload !== "string") return;
    if (typeof params.executionContextId !== "number" || !this.mainExecutionContextIds.has(params.executionContextId)) {
      return;
    }
    this.handleBridgePayload(params.payload);
  }

  private handleRuntimeEvent(event: CdpEventEnvelope): boolean {
    if (event.method === "Runtime.executionContextCreated") {
      this.handleExecutionContextCreated(event.params);
      return true;
    }
    if (event.method === "Runtime.executionContextDestroyed") {
      if (typeof event.params.executionContextId === "number") {
        this.mainExecutionContextIds.delete(event.params.executionContextId);
      }
      return true;
    }
    if (event.method === "Runtime.executionContextsCleared") {
      this.mainExecutionContextIds.clear();
      return true;
    }
    if (event.method === "Runtime.bindingCalled") {
      this.handleBindingCalled(event.params);
      return true;
    }
    return false;
  }

  private handleCdpEvent(event: CdpEventEnvelope): void {
    if (this.closing || !this.cdp) return;
    if (event.method === "Target.targetCreated") {
      this.handleTargetCreated(event.params);
      return;
    }
    if (event.sessionId && this.sessionId && event.sessionId !== this.sessionId) return;
    if (this.handleRuntimeEvent(event)) return;

    switch (event.method) {
      case "Page.javascriptDialogOpening":
        void this.cdp.send("Page.handleJavaScriptDialog", { accept: false }, this.sessionId).catch(() => {});
        return;
      case "Fetch.requestPaused":
        this.handleFetchRequestPaused(event.params);
        return;
      case "Page.screencastFrame":
        this.handleScreencastFrame(event.params);
        return;
      case "Page.domContentEventFired":
      case "Page.loadEventFired":
        if (this.screencastCount === 0) this.captureFallbackScreenshot();
        return;
      default:
        return;
    }
  }
}

export async function createHtmlBrowserSession(options: HtmlBrowserSessionOptions): Promise<HtmlBrowserSession> {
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
