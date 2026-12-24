import { decodePrintableKey, matchesKey } from "@earendil-works/pi-tui";
import type { TuiMouseEventLike } from "../action-hint.js";

export interface HtmlViewportRect {
  readonly originX: number;
  readonly originY: number;
  readonly cols: number;
  readonly rows: number;
}

export interface HtmlPagePixelSize {
  readonly widthPx: number;
  readonly heightPx: number;
  readonly deviceScaleFactor?: number;
}

export interface CdpDispatchCommand {
  readonly method: string;
  readonly params: Record<string, unknown>;
}

export type ReservedPanelAction = "cancel" | "toggle_height" | "reload";

/**
 * Reserved terminal-control keys that are never forwarded to the embedded webpage ([P2]).
 */
export function resolveReservedPanelAction(data: string): ReservedPanelAction | undefined {
  if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) return "cancel";
  if (matchesKey(data, "shift+tab")) return "toggle_height";
  if (matchesKey(data, "ctrl+r")) return "reload";
  return undefined;
}

function cdpMouseButton(button: string | undefined): "left" | "middle" | "right" | "none" {
  if (button === "left" || button === "middle" || button === "right") return button;
  return "none";
}

function cdpMouseButtonsMask(button: string | undefined): number {
  if (button === "left") return 1;
  if (button === "right") return 2;
  if (button === "middle") return 4;
  return 0;
}

function cdpModifierFlags(event: TuiMouseEventLike & { shift?: boolean; alt?: boolean; ctrl?: boolean }): number {
  let mask = 0;
  if (event.alt) mask |= 1;
  if (event.ctrl) mask |= 2;
  if (event.shift) mask |= 8;
  return mask;
}

export function mapCellToCssPoint(
  x: number,
  y: number,
  rect: HtmlViewportRect,
  pageSize: HtmlPagePixelSize,
  clampToViewport = false,
): { readonly cssX: number; readonly cssY: number } | undefined {
  if (rect.cols <= 0 || rect.rows <= 0 || pageSize.widthPx <= 0 || pageSize.heightPx <= 0) {
    return undefined;
  }
  let localCol = x - rect.originX;
  let localRow = y - rect.originY;
  if (clampToViewport) {
    localCol = Math.max(0, Math.min(rect.cols - 1, localCol));
    localRow = Math.max(0, Math.min(rect.rows - 1, localRow));
  } else if (localCol < 0 || localCol >= rect.cols || localRow < 0 || localRow >= rect.rows) {
    return undefined;
  }
  const cssX = Math.max(
    0,
    Math.min(pageSize.widthPx - 1, Math.round((localCol + 0.5) * (pageSize.widthPx / rect.cols))),
  );
  const cssY = Math.max(
    0,
    Math.min(pageSize.heightPx - 1, Math.round((localRow + 0.5) * (pageSize.heightPx / rect.rows))),
  );
  return { cssX, cssY };
}

function buildWheelMouseCommand(
  event: TuiMouseEventLike,
  pt: { readonly cssX: number; readonly cssY: number },
  modifiers: number,
): CdpDispatchCommand | null {
  const delta = typeof event.wheelDelta === "number" && Number.isFinite(event.wheelDelta) ? event.wheelDelta : 0;
  if (delta === 0) return null;
  return {
    method: "Input.dispatchMouseEvent",
    params: {
      type: "mouseWheel",
      x: pt.cssX,
      y: pt.cssY,
      deltaX: 0,
      deltaY: Math.round(delta * 60),
      modifiers,
    },
  };
}

function buildPointerMouseCommand(
  event: TuiMouseEventLike,
  pt: { readonly cssX: number; readonly cssY: number },
  modifiers: number,
): CdpDispatchCommand | undefined {
  const button = cdpMouseButton(event.button);
  if (event.type === "press") {
    return {
      method: "Input.dispatchMouseEvent",
      params: {
        type: "mousePressed",
        x: pt.cssX,
        y: pt.cssY,
        button,
        buttons: cdpMouseButtonsMask(event.button),
        clickCount: 1,
        modifiers,
      },
    };
  }
  if (event.type === "release") {
    return {
      method: "Input.dispatchMouseEvent",
      params: {
        type: "mouseReleased",
        x: pt.cssX,
        y: pt.cssY,
        button,
        buttons: 0,
        clickCount: 1,
        modifiers,
      },
    };
  }
  if (event.type === "move" || event.type === "drag") {
    return {
      method: "Input.dispatchMouseEvent",
      params: {
        type: "mouseMoved",
        x: pt.cssX,
        y: pt.cssY,
        button: event.type === "drag" ? button : "none",
        buttons: event.type === "drag" ? cdpMouseButtonsMask(event.button) || 1 : 0,
        modifiers,
      },
    };
  }
  return undefined;
}

/**
 * Maps a `pi-tui` cell-coordinate mouse event into a CDP `Input.dispatchMouseEvent` command.
 * Returns `null` for synthetic `"click"` events (already covered by `"press"` + `"release"`)
 * and `undefined` when outside the image viewport.
 */
export function mapMouseEventToCdp(
  event: TuiMouseEventLike & { shift?: boolean; alt?: boolean; ctrl?: boolean },
  rect: HtmlViewportRect,
  pageSize: HtmlPagePixelSize,
  options?: { readonly clampToViewport?: boolean },
): CdpDispatchCommand | null | undefined {
  if (typeof event.x !== "number" || typeof event.y !== "number") return undefined;
  const pt = mapCellToCssPoint(event.x, event.y, rect, pageSize, options?.clampToViewport === true);
  if (!pt) return undefined;
  if (event.type === "click") return null;

  const modifiers = cdpModifierFlags(event);
  if (event.type === "wheel") return buildWheelMouseCommand(event, pt, modifiers);
  return buildPointerMouseCommand(event, pt, modifiers);
}

interface SpecialKeySpec {
  readonly key: string;
  readonly code: string;
  readonly windowsVirtualKeyCode: number;
  readonly text?: string;
}

const SPECIAL_KEYS: ReadonlyArray<readonly [string, SpecialKeySpec]> = [
  ["enter", { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" }],
  ["tab", { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 }],
  ["backspace", { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 }],
  ["delete", { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 }],
  ["up", { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 }],
  ["down", { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 }],
  ["left", { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 }],
  ["right", { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 }],
  ["home", { key: "Home", code: "Home", windowsVirtualKeyCode: 36 }],
  ["end", { key: "End", code: "End", windowsVirtualKeyCode: 35 }],
  ["pageUp", { key: "PageUp", code: "PageUp", windowsVirtualKeyCode: 33 }],
  ["pageDown", { key: "PageDown", code: "PageDown", windowsVirtualKeyCode: 34 }],
  ["space", { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " }],
];

const CTRL_EDIT_KEYS: ReadonlyArray<readonly [string, string, string, number]> = [
  ["ctrl+a", "a", "KeyA", 65],
  ["ctrl+z", "z", "KeyZ", 90],
  ["ctrl+x", "x", "KeyX", 88],
  ["ctrl+v", "v", "KeyV", 86],
];

function stripBracketedPaste(data: string): string {
  return data.replace(/^\x1b\[200~/, "").replace(/\x1b\[201~$/, "");
}

function isControlOnlyText(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) return false;
  }
  return true;
}

/**
 * Translates terminal key sequences into CDP `Input.dispatchKeyEvent` / `Input.insertText` commands.
 * Reserved terminal keys (`Esc`, `Ctrl+C`, `Shift+Tab`, `Ctrl+R`) must be filtered before calling.
 */
export function mapTerminalKeyToCdpEvents(data: string): readonly CdpDispatchCommand[] {
  if (!data) return [];

  for (const [keyId, spec] of SPECIAL_KEYS) {
    if (matchesKey(data, keyId as Parameters<typeof matchesKey>[1])) {
      const base = {
        key: spec.key,
        code: spec.code,
        windowsVirtualKeyCode: spec.windowsVirtualKeyCode,
        nativeVirtualKeyCode: spec.windowsVirtualKeyCode,
      };
      if (spec.text) {
        return [
          { method: "Input.dispatchKeyEvent", params: { ...base, type: "keyDown", text: spec.text } },
          { method: "Input.dispatchKeyEvent", params: { ...base, type: "keyUp" } },
        ];
      }
      return [
        { method: "Input.dispatchKeyEvent", params: { ...base, type: "rawKeyDown" } },
        { method: "Input.dispatchKeyEvent", params: { ...base, type: "keyUp" } },
      ];
    }
  }

  for (const [keyId, key, code, vk] of CTRL_EDIT_KEYS) {
    if (matchesKey(data, keyId as Parameters<typeof matchesKey>[1])) {
      const base = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers: 2 };
      return [
        { method: "Input.dispatchKeyEvent", params: { ...base, type: "rawKeyDown" } },
        { method: "Input.dispatchKeyEvent", params: { ...base, type: "keyUp" } },
      ];
    }
  }

  const decodedPrintable = decodePrintableKey(data);
  if (decodedPrintable) {
    return [{ method: "Input.insertText", params: { text: decodedPrintable } }];
  }

  const cleaned = stripBracketedPaste(data);
  if (!cleaned || cleaned.startsWith("\x1b") || isControlOnlyText(cleaned)) {
    return [];
  }
  return [{ method: "Input.insertText", params: { text: cleaned } }];
}
