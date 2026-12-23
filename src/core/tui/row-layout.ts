import { visibleWidth as measureVisibleWidth } from "@earendil-works/pi-tui";
import { truncateAnsiToWidth } from "./turn-telemetry.js";

export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0ms";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const tenths = Math.round(ms / 100);
  if (tenths < 600) return `${(tenths / 10).toFixed(1)}s`;
  const totalSec = Math.round(ms / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}m${secs.toString().padStart(2, "0")}s`;
}

export function alignRow(left: string, right: string, width: number, minGap = 2): string {
  const safeWidth = Math.max(1, Math.floor(width));
  const leftW = measureVisibleWidth(left);
  const rightW = measureVisibleWidth(right);
  if (rightW === 0) return truncateAnsiToWidth(left, safeWidth);
  if (leftW === 0) {
    return rightW <= safeWidth ? `${" ".repeat(safeWidth - rightW)}${right}` : truncateAnsiToWidth(right, safeWidth);
  }
  if (leftW + minGap + rightW <= safeWidth) {
    return `${left}${" ".repeat(safeWidth - leftW - rightW)}${right}`;
  }
  if (rightW + minGap < safeWidth) {
    const clippedLeft = truncateAnsiToWidth(left, safeWidth - rightW - minGap);
    const pad = Math.max(minGap, safeWidth - measureVisibleWidth(clippedLeft) - rightW);
    return `${clippedLeft}${" ".repeat(pad)}${right}`;
  }
  return truncateAnsiToWidth(left, safeWidth);
}

export function alignRowWithDroppableHint(left: string, rightHint: string, width: number, minGap = 2): string {
  const safeWidth = Math.max(1, Math.floor(width));
  const leftW = measureVisibleWidth(left);
  const rightW = measureVisibleWidth(rightHint);
  if (rightW > 0 && leftW + minGap + rightW <= safeWidth) {
    return `${left}${" ".repeat(safeWidth - leftW - rightW)}${rightHint}`;
  }
  return truncateAnsiToWidth(left, safeWidth);
}
