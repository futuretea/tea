import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { type FooterThemeAdapter, measureVisibleWidth, truncateAnsiToWidth } from "../tui-primitives.js";
import {
  type ActionHintItem,
  type MouseHitBox,
  formatExpandCue,
  renderFittedActionHintsWithHits,
  renderPanelBottomRule,
  renderPanelDivider,
} from "../action-hint.js";
import type { HtmlViewToolDetails } from "./schema.js";

export interface HtmlPanelRenderState {
  readonly title: string;
  readonly opened: boolean;
  readonly statusMessage?: string;
}

export interface HtmlPanelRenderResult {
  readonly lines: string[];
  readonly footerHits: readonly MouseHitBox<string>[];
}

export interface HtmlViewResultRenderOptions {
  readonly expanded: boolean;
  readonly isPartial: boolean;
  readonly padX?: number;
  readonly expandHint?: string;
}

function clampLine(line: string, width: number): string {
  return measureVisibleWidth(line) <= width ? line : truncateAnsiToWidth(line, width, "…");
}

function buildHtmlHintItems(): ActionHintItem[] {
  return [
    { key: "Ctrl+R", label: "reload", compactKey: "C-r", priority: "secondary" },
    { key: "Esc", label: "close", priority: "primary" },
  ];
}

export function renderHtmlViewPanel(
  state: HtmlPanelRenderState,
  width: number,
  theme: FooterThemeAdapter,
): HtmlPanelRenderResult {
  const safeWidth = Math.max(1, Math.floor(width));
  const indent = safeWidth < 4 ? "" : "  ";
  const headerTitle = `HTML View · ${sanitizeTerminalInlineText(state.title)}`;
  const lines: string[] = [clampLine(renderPanelDivider(headerTitle, safeWidth, theme, "accent"), safeWidth), ""];

  const primaryLine = state.opened
    ? `${indent}${theme.fg("accent", "●")} ${theme.fg("text", "Native HTML window open")} ${theme.fg("muted", "— interact in the popup window")}`
    : `${indent}${theme.fg("muted", "Opening native HTML window…")}`;
  lines.push(clampLine(primaryLine, safeWidth));

  if (state.statusMessage) {
    const cleanStatus = sanitizeTerminalInlineText(state.statusMessage);
    if (cleanStatus) {
      lines.push(clampLine(`${indent}${theme.fg("warning", cleanStatus)}`, safeWidth));
    }
  }

  lines.push("");
  const hintRow = lines.length;
  const fitted = renderFittedActionHintsWithHits(buildHtmlHintItems(), safeWidth, theme, hintRow, indent);
  lines.push(clampLine(fitted.line, safeWidth));
  lines.push(clampLine(renderPanelBottomRule(safeWidth, theme), safeWidth));

  return {
    lines,
    footerHits: fitted.hits,
  };
}

function extractRawTitle(args: unknown): string {
  if (!args || typeof args !== "object") return "HTML View";
  const rec = args as Record<string, unknown>;
  if (typeof rec.title === "string") {
    const clean = sanitizeTerminalInlineText(rec.title).trim();
    if (clean) return clean;
  }
  if (typeof rec.file === "string") {
    const base = sanitizeTerminalInlineText(rec.file.split(/[\\/]/).filter(Boolean).at(-1) ?? "").trim();
    if (base) return base;
  }
  return "Interactive HTML";
}

export function renderHtmlViewCallLines(
  args: unknown,
  width: number,
  theme: FooterThemeAdapter,
  padX = 1,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const pad = " ".repeat(Math.max(0, padX));
  const title = extractRawTitle(args);
  const line = `${pad}${theme.fg("accent", "○")} ${theme.bold(theme.fg("text", "HTML View"))} ${theme.fg("dim", "·")} ${theme.fg("muted", title)}`;
  return [clampLine(line, safeWidth)];
}

function isHtmlViewDetails(value: unknown): value is HtmlViewToolDetails {
  if (!value || typeof value !== "object") return false;
  const rec = value as Record<string, unknown>;
  return typeof rec.status === "string" && typeof rec.title === "string";
}

function renderSubmittedResultLines(
  details: HtmlViewToolDetails,
  title: string,
  safeWidth: number,
  pad: string,
  theme: FooterThemeAdapter,
  options: HtmlViewResultRenderOptions,
): string[] {
  const cue = options.expanded ? "" : formatExpandCue(options.expandHint ?? "ctrl+o to expand", theme);
  const hint = cue ? ` ${cue}` : "";
  const header = `${pad}${theme.fg("success", "●")} ${theme.bold(theme.fg("text", "HTML View"))} ${theme.fg("dim", "·")} ${theme.fg("muted", title)} ${theme.fg("dim", "· submitted")}${hint}`;
  if (!options.expanded) {
    const compactPreview = sanitizeTerminalInlineText(JSON.stringify(details.data ?? null) ?? "");
    const body = `${pad}  ${theme.fg("dim", "└─")} ${theme.fg("text", compactPreview)}`;
    return [clampLine(header, safeWidth), clampLine(body, safeWidth)];
  }
  const prettyLines = (JSON.stringify(details.data ?? null, null, 2) ?? "").split("\n").slice(0, 24);
  return [
    clampLine(header, safeWidth),
    ...prettyLines.map((row, idx) => {
      const prefix = idx === prettyLines.length - 1 ? "└─" : "├─";
      return clampLine(`${pad}  ${theme.fg("dim", prefix)} ${theme.fg("text", sanitizeTerminalInlineText(row))}`, safeWidth);
    }),
  ];
}

function resolveNonSubmittedStatusBadge(details: HtmlViewToolDetails): {
  readonly label: string;
  readonly dotColor: "error" | "warning" | "dim";
} {
  switch (details.status) {
    case "cancelled":
      return {
        label: details.reason ? `cancelled: ${sanitizeTerminalInlineText(details.reason)}` : "cancelled",
        dotColor: "dim",
      };
    case "helper_unavailable":
      return { label: "tea-html not found", dotColor: "warning" };
    case "gui_unavailable":
      return { label: "desktop GUI unavailable", dotColor: "warning" };
    case "ui_unavailable":
      return { label: "interactive UI unavailable", dotColor: "warning" };
    case "aborted":
      return { label: "aborted", dotColor: "dim" };
    default:
      return { label: `error: ${sanitizeTerminalInlineText(details.message ?? "failed")}`, dotColor: "error" };
  }
}

export function renderHtmlViewResultLines(
  details: unknown,
  fallbackText: string,
  width: number,
  theme: FooterThemeAdapter,
  options: HtmlViewResultRenderOptions,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const pad = " ".repeat(Math.max(0, options.padX ?? 1));
  if (options.isPartial) {
    return [
      clampLine(
        `${pad}${theme.fg("accent", "○")} ${theme.bold(theme.fg("text", "HTML View"))} ${theme.fg("muted", "Waiting for user interaction…")}`,
        safeWidth,
      ),
    ];
  }
  if (!isHtmlViewDetails(details)) {
    const clean = sanitizeTerminalInlineText(fallbackText) || "(no result)";
    return [
      clampLine(
        `${pad}${theme.fg("muted", "●")} ${theme.bold(theme.fg("text", "HTML View"))} ${theme.fg("muted", clean)}`,
        safeWidth,
      ),
    ];
  }

  const title = sanitizeTerminalInlineText(details.title);
  if (details.status === "submitted") {
    return renderSubmittedResultLines(details, title, safeWidth, pad, theme, options);
  }
  const badge = resolveNonSubmittedStatusBadge(details);
  const line = `${pad}${theme.fg(badge.dotColor, "●")} ${theme.bold(theme.fg("text", "HTML View"))} ${theme.fg("dim", "·")} ${theme.fg("muted", title)} ${theme.fg("dim", `(${badge.label})`)}`;
  return [clampLine(line, safeWidth)];
}
