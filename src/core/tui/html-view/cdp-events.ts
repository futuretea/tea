import {
  BRIDGE_BINDING_NAME,
  buildHtmlFrameSnapshot,
  parseBridgePayload,
} from "./bridge.js";
import type { CdpEventEnvelope, CdpTransport } from "./cdp-client.js";
import type { HtmlPagePixelSize } from "./input-mapper.js";

export interface HtmlCdpFrameSnapshot {
  readonly pngBase64: string;
  readonly widthPx: number;
  readonly heightPx: number;
  readonly cssWidthPx: number;
  readonly cssHeightPx: number;
}

export interface HtmlCdpEventCallbacks {
  readonly onBridgeSubmit: (data: unknown, serializedJson: string) => void;
  readonly onBridgeCancel: (reason?: string) => void;
  readonly onStatus?: (message: string) => void;
}

export interface HtmlCdpEventHost {
  readonly bridgeNonce: string;
  readonly allowedMainFramePrefix: string;
  readonly imageFormat: "png" | "jpeg";
  readonly callbacks: HtmlCdpEventCallbacks;
  isClosing(): boolean;
  getCdp(): CdpTransport | null;
  getSessionId(): string;
  getMainTargetId(): string;
  getMainFrameId(): string;
  getCurrentSize(): HtmlPagePixelSize;
  onScreencastFrame(frame: HtmlCdpFrameSnapshot, ackId?: number): void;
  ackScreencastFrame(ackId: number | null | undefined): void;
  onMainFrameNavigated(): void;
  onDocumentReady(): void;
}

export function isAllowedSubframeUrl(url: string): boolean {
  const lower = url.toLowerCase();
  return (
    lower === "about:blank" ||
    lower.startsWith("http://") ||
    lower.startsWith("https://") ||
    lower.startsWith("data:")
  );
}

/**
 * Routes CDP runtime, navigation-confinement, dialog, popup-blocking, and
 * screencast events for a single HtmlBrowserSession.
 */
export class HtmlCdpEventRouter {
  private readonly host: HtmlCdpEventHost;
  private readonly mainExecutionContextIds = new Set<number>();
  private bridgeSettled = false;

  constructor(host: HtmlCdpEventHost) {
    this.host = host;
  }

  isBridgeSettled(): boolean {
    return this.bridgeSettled;
  }

  handleEvent(event: CdpEventEnvelope): void {
    const cdp = this.host.getCdp();
    if (this.host.isClosing() || !cdp) return;
    if (event.method === "Target.targetCreated") {
      this.handleTargetCreated(cdp, event.params);
      return;
    }
    const sessionId = this.host.getSessionId();
    if (event.sessionId && sessionId && event.sessionId !== sessionId) return;
    if (this.handleRuntimeEvent(event)) return;

    switch (event.method) {
      case "Page.javascriptDialogOpening":
        void cdp.send("Page.handleJavaScriptDialog", { accept: false }, sessionId).catch(() => {});
        return;
      case "Fetch.requestPaused":
        this.handleFetchRequestPaused(cdp, sessionId, event.params);
        return;
      case "Page.screencastFrame":
        this.handleScreencastFrame(event.params);
        return;
      case "Page.frameNavigated":
        this.handleFrameNavigated(event.params);
        return;
      case "Page.domContentEventFired":
      case "Page.loadEventFired":
        this.host.onDocumentReady();
        return;
      default:
        return;
    }
  }

  private handleBridgePayload(rawPayload: string): void {
    if (this.host.isClosing() || this.bridgeSettled) return;
    const outcome = parseBridgePayload(rawPayload, this.host.bridgeNonce);
    if (outcome.kind === "error") {
      this.host.callbacks.onStatus?.(outcome.message);
      return;
    }
    if (outcome.kind === "cancel") {
      this.bridgeSettled = true;
      this.host.callbacks.onBridgeCancel(outcome.reason);
      return;
    }
    if (outcome.kind === "submit") {
      this.bridgeSettled = true;
      this.host.callbacks.onBridgeSubmit(outcome.data, outcome.serializedJson);
    }
  }

  private handleExecutionContextCreated(params: Record<string, unknown>): void {
    const ctx = params.context as {
      id?: number;
      auxData?: { isDefault?: boolean; frameId?: string };
    } | undefined;
    const mainFrameId = this.host.getMainFrameId();
    if (
      typeof ctx?.id === "number" &&
      ctx.auxData?.isDefault === true &&
      mainFrameId &&
      ctx.auxData.frameId === mainFrameId
    ) {
      this.mainExecutionContextIds.add(ctx.id);
    }
  }

  private handleFetchRequestPaused(cdp: CdpTransport, sessionId: string, params: Record<string, unknown>): void {
    const requestId = typeof params.requestId === "string" ? params.requestId : "";
    if (!requestId) return;
    const req = params.request as { url?: string } | undefined;
    const url = typeof req?.url === "string" ? req.url : "";
    const frameId = typeof params.frameId === "string" ? params.frameId : "";
    const mainFrameId = this.host.getMainFrameId();
    const isMainFrame = !mainFrameId || !frameId || frameId === mainFrameId;
    const allowed = isMainFrame ? url.startsWith(this.host.allowedMainFramePrefix) : isAllowedSubframeUrl(url);
    if (allowed) {
      void cdp.send("Fetch.continueRequest", { requestId }, sessionId).catch(() => {});
      return;
    }
    this.host.callbacks.onStatus?.("Blocked navigation outside local HTML view");
    void cdp
      .send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, sessionId)
      .catch(() => {});
  }

  private handleFrameNavigated(params: Record<string, unknown>): void {
    const frame = params.frame as { id?: string; url?: string } | undefined;
    if (frame?.id === this.host.getMainFrameId() && frame.url?.startsWith(this.host.allowedMainFramePrefix)) {
      this.host.onMainFrameNavigated();
    }
  }

  private handleScreencastFrame(params: Record<string, unknown>): void {
    const data = typeof params.data === "string" ? params.data : "";
    const ackId = typeof params.sessionId === "number" ? params.sessionId : undefined;
    if (!data) {
      this.host.ackScreencastFrame(ackId);
      return;
    }
    const meta = params.metadata as { deviceWidth?: number; deviceHeight?: number } | undefined;
    this.host.onScreencastFrame(
      buildHtmlFrameSnapshot(data, this.host.imageFormat, this.host.getCurrentSize(), meta),
      ackId,
    );
  }

  private handleTargetCreated(cdp: CdpTransport, params: Record<string, unknown>): void {
    const info = params.targetInfo as { targetId?: string; type?: string } | undefined;
    const mainTargetId = this.host.getMainTargetId();
    if (info?.type === "page" && info.targetId && mainTargetId && info.targetId !== mainTargetId) {
      void cdp.send("Target.closeTarget", { targetId: info.targetId }).catch(() => {});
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
}
