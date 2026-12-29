import { getJpegDimensions, getPngDimensions } from "@earendil-works/pi-tui";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import type { CdpDispatchCommand, HtmlPagePixelSize } from "./input-mapper.js";
import { sanitizeCancelReason, validateSubmitPayload } from "./schema.js";

export const BRIDGE_BINDING_NAME = "__teaBridgeInternal";

export type BridgePayloadOutcome =
  | { readonly kind: "ignore" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "cancel"; readonly reason?: string }
  | { readonly kind: "submit"; readonly data: unknown; readonly serializedJson: string };

/**
 * Installs a frozen `window.tea` bridge ONLY on the top-level document, capturing
 * `JSON.stringify` and the raw CDP binding at bootstrap time before page scripts run.
 */
export function buildTeaBridgeBootstrapScript(bridgeNonce: string): string {
  const encodedNonce = JSON.stringify(bridgeNonce);
  return `(() => {
    const rawSend = globalThis.${BRIDGE_BINDING_NAME};
    try { delete globalThis.${BRIDGE_BINDING_NAME}; } catch {}
    let isTop = false;
    try { isTop = globalThis.window === globalThis.top; } catch { isTop = false; }
    if (!isTop) return;
    const safeStringify = JSON.stringify;
    const nonce = ${encodedNonce};
    const tea = Object.freeze({
      submit(data) {
        if (typeof rawSend !== "function") return;
        let payload;
        try {
          payload = safeStringify({ nonce, action: "submit", data: data === undefined ? null : data });
        } catch {
          rawSend(safeStringify({ nonce, action: "error", error: "window.tea.submit(data) requires JSON-serializable data." }));
          return;
        }
        rawSend(payload);
      },
      cancel(reason) {
        if (typeof rawSend !== "function") return;
        rawSend(safeStringify({
          nonce,
          action: "cancel",
          reason: typeof reason === "string" ? reason : undefined,
        }));
      },
    });
    Object.defineProperty(globalThis, "tea", {
      value: tea,
      writable: false,
      enumerable: true,
      configurable: false,
    });
  })();`;
}

export function parseBridgePayload(rawPayload: string, expectedNonce: string): BridgePayloadOutcome {
  let raw: unknown;
  try {
    raw = JSON.parse(rawPayload);
  } catch {
    return { kind: "ignore" };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { kind: "ignore" };
  const parsed = raw as Record<string, unknown>;
  if (parsed.nonce !== expectedNonce) return { kind: "ignore" };

  if (parsed.action === "error") {
    const message =
      typeof parsed.error === "string"
        ? sanitizeTerminalInlineText(parsed.error)
        : "Invalid window.tea payload.";
    return { kind: "error", message };
  }
  if (parsed.action === "cancel") {
    const reason = sanitizeCancelReason(parsed.reason);
    return reason ? { kind: "cancel", reason } : { kind: "cancel" };
  }
  if (parsed.action === "submit") {
    const validated = validateSubmitPayload(parsed.data);
    if (!validated.ok) return { kind: "error", message: validated.error };
    return { kind: "submit", data: validated.data, serializedJson: validated.serializedJson };
  }
  return { kind: "ignore" };
}

/**
 * Coalesces pointer and scroll CDP inputs so passive hover sweeps never flood
 * full-frame terminal image uploads, while active drags and wheel scrolls stay smooth.
 */
export class HtmlInputCoalescer {
  private readonly hoverDebounceMs: number;
  private readonly dragThrottleMs: number;
  private readonly wheelMs: number;
  private readonly sendCommand: (cmd: CdpDispatchCommand) => void;
  private pendingHover: CdpDispatchCommand | null = null;
  private hoverTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingDrag: CdpDispatchCommand | null = null;
  private dragTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingWheel: { readonly command: CdpDispatchCommand; deltaY: number } | null = null;
  private wheelTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    sendCommand: (cmd: CdpDispatchCommand) => void,
    options: {
      readonly moveMs?: number;
      readonly dragMs?: number;
      readonly wheelMs?: number;
    } = {},
  ) {
    this.sendCommand = sendCommand;
    this.hoverDebounceMs = options.moveMs ?? 120;
    this.dragThrottleMs = options.dragMs ?? 45;
    this.wheelMs = options.wheelMs ?? 32;
  }

  /**
   * Trailing-edge debounce for passive pointer moves (no button held): avoids triggering
   * dozens of full-frame PNG uploads while sweeping the cursor across rows to click a target.
   */
  enqueueMove(command: CdpDispatchCommand): void {
    this.pendingHover = command;
    if (this.hoverTimer) clearTimeout(this.hoverTimer);
    this.hoverTimer = setTimeout(() => {
      this.hoverTimer = null;
      const latest = this.pendingHover;
      this.pendingHover = null;
      if (latest) this.sendCommand(latest);
    }, this.hoverDebounceMs);
  }

  /** Coalesced throttle for active pointer drags (button held, e.g. sliders or selection). */
  enqueueDrag(command: CdpDispatchCommand): void {
    this.pendingDrag = command;
    if (this.dragTimer) return;
    this.dragTimer = setTimeout(() => {
      this.dragTimer = null;
      const latest = this.pendingDrag;
      this.pendingDrag = null;
      if (latest) this.sendCommand(latest);
    }, this.dragThrottleMs);
  }

  enqueueWheel(command: CdpDispatchCommand): void {
    const deltaY = typeof command.params.deltaY === "number" ? command.params.deltaY : 0;
    this.pendingWheel = this.pendingWheel
      ? { command, deltaY: this.pendingWheel.deltaY + deltaY }
      : { command, deltaY };
    if (this.wheelTimer) return;
    this.wheelTimer = setTimeout(() => {
      this.wheelTimer = null;
      const pending = this.pendingWheel;
      this.pendingWheel = null;
      if (pending) {
        this.sendCommand({
          method: pending.command.method,
          params: { ...pending.command.params, deltaY: pending.deltaY },
        });
      }
    }, this.wheelMs);
  }

  clearPendingMove(): void {
    this.pendingHover = null;
    if (this.hoverTimer) {
      clearTimeout(this.hoverTimer);
      this.hoverTimer = null;
    }
    this.pendingDrag = null;
    if (this.dragTimer) {
      clearTimeout(this.dragTimer);
      this.dragTimer = null;
    }
  }

  dispose(): void {
    this.clearPendingMove();
    this.pendingWheel = null;
    if (this.wheelTimer) {
      clearTimeout(this.wheelTimer);
      this.wheelTimer = null;
    }
  }
}

export function clampHtmlViewportSize(size: HtmlPagePixelSize): HtmlPagePixelSize {
  const rawDpr = size.deviceScaleFactor;
  const deviceScaleFactor =
    typeof rawDpr === "number" && Number.isFinite(rawDpr)
      ? Math.max(1, Math.min(3, Math.round(rawDpr * 100) / 100))
      : 1;
  return {
    widthPx: Math.max(320, Math.round(size.widthPx)),
    heightPx: Math.max(180, Math.round(size.heightPx)),
    deviceScaleFactor,
  };
}

export function buildHtmlFrameSnapshot(
  base64Data: string,
  imageFormat: "png" | "jpeg",
  viewport: HtmlPagePixelSize,
  meta?: { readonly deviceWidth?: number; readonly deviceHeight?: number },
): {
  readonly pngBase64: string;
  readonly widthPx: number;
  readonly heightPx: number;
  readonly cssWidthPx: number;
  readonly cssHeightPx: number;
} {
  const dpr = viewport.deviceScaleFactor ?? 1;
  // PNG's IHDR dimensions end at byte 24. Avoid decoding the entire CDP bitmap just to read them.
  const decoded = imageFormat === "png" ? getPngDimensions(base64Data.slice(0, 32)) : getJpegDimensions(base64Data);
  const widthPx =
    decoded?.widthPx ??
    (typeof meta?.deviceWidth === "number" && meta.deviceWidth > 0
      ? meta.deviceWidth
      : Math.round(viewport.widthPx * dpr));
  const heightPx =
    decoded?.heightPx ??
    (typeof meta?.deviceHeight === "number" && meta.deviceHeight > 0
      ? meta.deviceHeight
      : Math.round(viewport.heightPx * dpr));
  return {
    pngBase64: base64Data,
    widthPx,
    heightPx,
    cssWidthPx: viewport.widthPx,
    cssHeightPx: viewport.heightPx,
  };
}
