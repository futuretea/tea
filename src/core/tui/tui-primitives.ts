import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export type FooterThemeColor =
  | "accent"
  | "border"
  | "borderAccent"
  | "borderMuted"
  | "success"
  | "error"
  | "warning"
  | "muted"
  | "dim"
  | "text";

export interface FooterThemeAdapter {
  fg(color: FooterThemeColor, text: string): string;
  bold(text: string): string;
  getFgAnsi?(color: FooterThemeColor): string;
  readonly appearance?: string;
}

export function stripAnsi(text: string): string {
  return stripTerminalSequences(text);
}

export function measureVisibleWidth(text: string): number {
  return visibleWidth(text);
}

export function truncateAnsiToWidth(text: string, maxWidth: number, ellipsis = "…"): string {
  if (maxWidth <= 0) return "";
  if (visibleWidth(text) <= maxWidth) return text;
  if (visibleWidth(ellipsis) > maxWidth) return "";
  const clipped = truncateToWidth(text, maxWidth, ellipsis);
  return text.includes("\x1b") || ellipsis.includes("\x1b") ? clipped : stripTerminalSequences(clipped);
}

export function formatCompactTokens(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "0";
  if (count < 1000) return Math.round(count).toString();
  if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
  if (count < 10_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  return `${Math.round(count / 1_000_000)}M`;
}
