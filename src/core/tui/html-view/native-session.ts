import { randomBytes } from "node:crypto";
import type { ProtectedPathRule } from "../../config-schema.js";
import { startHtmlAssetServer, type HtmlAssetServer } from "./asset-server.js";
import { TeaHtmlNativeDaemon, type TeaHtmlWindowCallbacks } from "./native-daemon.js";
import type { HtmlViewSource } from "./schema.js";

export interface HtmlNativeSessionCallbacks {
  readonly onOpened?: () => void;
  readonly onBridgeSubmit: (data: unknown, serializedJson: string) => void;
  readonly onBridgeCancel: (reason?: string) => void;
  readonly onStatus?: (message: string) => void;
  readonly onFatalError: (message: string) => void;
}

export interface HtmlNativeSessionDeps {
  readonly startAssetServer?: typeof startHtmlAssetServer;
}

export interface HtmlNativeSessionOptions {
  readonly daemon: Pick<TeaHtmlNativeDaemon, "openWindow" | "reloadWindow" | "closeWindow">;
  readonly source: HtmlViewSource;
  readonly title: string;
  readonly cwd: string;
  readonly protectedPaths?: readonly ProtectedPathRule[];
  readonly width?: number;
  readonly height?: number;
  readonly signal?: AbortSignal;
  readonly callbacks: HtmlNativeSessionCallbacks;
  readonly deps?: HtmlNativeSessionDeps;
}

export interface HtmlNativeSession {
  readonly resolvedFilePath?: string;
  reload(): Promise<void>;
  close(): Promise<void>;
  disposeSync(): void;
}

class HtmlNativeSessionController implements HtmlNativeSession {
  private readonly daemon: HtmlNativeSessionOptions["daemon"];
  private readonly assetServer: HtmlAssetServer;
  private readonly sessionId: string;
  private readonly callbacks: HtmlNativeSessionCallbacks;
  private closed = false;
  private closePromise: Promise<void> | null = null;

  constructor(
    daemon: HtmlNativeSessionOptions["daemon"],
    assetServer: HtmlAssetServer,
    sessionId: string,
    callbacks: HtmlNativeSessionCallbacks,
  ) {
    this.daemon = daemon;
    this.assetServer = assetServer;
    this.sessionId = sessionId;
    this.callbacks = callbacks;
  }

  get resolvedFilePath(): string | undefined {
    return this.assetServer.resolvedFilePath;
  }

  buildWindowCallbacks(): TeaHtmlWindowCallbacks {
    return {
      onOpened: () => {
        if (!this.closed) this.callbacks.onOpened?.();
      },
      onSubmit: (data, serializedJson) => {
        if (!this.markSettled()) return;
        this.callbacks.onBridgeSubmit(data, serializedJson);
      },
      onCancel: (reason) => {
        if (!this.markSettled()) return;
        this.callbacks.onBridgeCancel(reason);
      },
      onClosed: () => {
        if (!this.markSettled()) return;
        this.callbacks.onBridgeCancel();
      },
      onStatus: (message) => {
        if (!this.closed) this.callbacks.onStatus?.(message);
      },
      onFatalError: (message) => {
        if (!this.markSettled()) return;
        this.callbacks.onFatalError(message);
      },
    };
  }

  async reload(): Promise<void> {
    if (!this.closed) this.daemon.reloadWindow(this.sessionId);
  }

  close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      this.daemon.closeWindow(this.sessionId);
    }
    return this.cleanupAssetServer();
  }

  disposeSync(): void {
    if (!this.closed) {
      this.closed = true;
      this.daemon.closeWindow(this.sessionId);
    }
    void this.cleanupAssetServer();
  }

  private markSettled(): boolean {
    if (this.closed) return false;
    this.closed = true;
    void this.cleanupAssetServer();
    return true;
  }

  private cleanupAssetServer(): Promise<void> {
    if (!this.closePromise) {
      this.closePromise = this.assetServer.close().catch(() => {});
    }
    return this.closePromise;
  }
}

/**
 * Pairs `@futuretea/tea`'s confined loopback `asset-server.ts` (enforcing `protectedPaths`,
 * `O_NOFOLLOW`, and `Host` checks) with a fresh ephemeral native WebView window managed by
 * the session-scoped `TeaHtmlNativeDaemon`.
 */
export async function createHtmlNativeSession(options: HtmlNativeSessionOptions): Promise<HtmlNativeSession> {
  if (options.signal?.aborted) {
    throw new Error("HTML view session aborted before startup.");
  }

  const startServer = options.deps?.startAssetServer ?? startHtmlAssetServer;
  const assetServer = await startServer({
    source: options.source,
    cwd: options.cwd,
    ...(options.protectedPaths ? { protectedPaths: options.protectedPaths } : {}),
  });

  const sessionId = randomBytes(8).toString("hex");
  const bridgeNonce = randomBytes(16).toString("hex");
  const controller = new HtmlNativeSessionController(options.daemon, assetServer, sessionId, options.callbacks);

  const onAbort = () => {
    void controller.close();
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    await options.daemon.openWindow(
      {
        id: sessionId,
        url: assetServer.entryUrl,
        prefix: `${assetServer.origin}/${assetServer.nonce}/`,
        nonce: bridgeNonce,
        title: options.title,
        ...(options.width ? { width: options.width } : {}),
        ...(options.height ? { height: options.height } : {}),
      },
      controller.buildWindowCallbacks(),
      options.signal,
    );
  } catch (err) {
    await controller.close();
    throw err;
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
  }

  return controller;
}
