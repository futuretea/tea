import {
  getCapabilities,
  getCellDimensions,
  renderImage,
  type CellDimensions,
  type ImageProtocol,
} from "@earendil-works/pi-tui";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { type FooterThemeAdapter, measureVisibleWidth, truncateAnsiToWidth } from "../tui-primitives.js";
import {
  type ActionHintItem,
  type MouseHitBox,
  formatExpandCue,
  renderFittedActionHintsWithHits,
  renderPanelBottomRule,
  renderPanelDivider,
  resolveAdaptivePanelViewport,
} from "../action-hint.js";
import type { HtmlFrameSnapshot } from "./browser-session.js";
import type { HtmlPagePixelSize, HtmlViewportRect } from "./input-mapper.js";
import type { HtmlViewToolDetails } from "./schema.js";

const BODY_INSET = 2;
const CHROME_ROWS = 5; // divider + blank + blank + hints + bottom rule

export interface HtmlViewportLayout {
  readonly rect: HtmlViewportRect;
  readonly targetPageSize: HtmlPagePixelSize;
}

export interface HtmlPanelRenderState {
  readonly title: string;
  readonly tallMode: boolean;
  readonly frame: HtmlFrameSnapshot | null;
  readonly statusMessage?: string;
  readonly imageId: number;
  readonly terminalRows?: number;
}

export interface HtmlPanelRenderResult {
  readonly lines: string[];
  readonly layout: HtmlViewportLayout;
  readonly footerHits: readonly MouseHitBox<string>[];
}

export interface HtmlPanelRenderDeps {
  readonly protocol?: ImageProtocol;
  readonly cellDimensions?: CellDimensions;
  readonly renderImageFn?: typeof renderImage;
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

const MAX_HIDPI_PHYSICAL_PIXELS = 2_400_000;

export function resolveHtmlDeviceScaleFactor(
  cellDims: CellDimensions,
  platform: NodeJS.Platform = process.platform,
): number {
  if (cellDims.widthPx >= 14 || cellDims.heightPx >= 28) return 2;
  if (platform === "darwin") return 2;
  return 1;
}

export function computeHtmlViewportLayout(
  panelWidth: number,
  terminalRows: number | undefined,
  tallMode: boolean,
  cellDims: CellDimensions = getCellDimensions(),
  platform: NodeJS.Platform = process.platform,
): HtmlViewportLayout {
  const safeWidth = Math.max(1, Math.floor(panelWidth));
  const inset = safeWidth < 6 ? 0 : BODY_INSET;
  const cols = Math.max(1, safeWidth - inset * 2);
  const rows = resolveAdaptivePanelViewport({
    ...(terminalRows !== undefined ? { terminalRows } : {}),
    chromeRows: CHROME_ROWS,
    ratio: tallMode ? 0.8 : 0.58,
    minRows: 8,
    maxRows: tallMode ? 48 : 30,
    defaultRows: tallMode ? 28 : 18,
  });
  const physicalCellReported = cellDims.widthPx >= 14 || cellDims.heightPx >= 28;
  const baseDpr = resolveHtmlDeviceScaleFactor(cellDims, platform);
  const rawWidthPx = cols * Math.max(1, cellDims.widthPx);
  const rawHeightPx = rows * Math.max(1, cellDims.heightPx);
  const cssDivisor = physicalCellReported ? baseDpr : 1;
  const widthPx = Math.max(320, Math.round(rawWidthPx / cssDivisor));
  const heightPx = Math.max(180, Math.round(rawHeightPx / cssDivisor));
  const deviceScaleFactor =
    baseDpr > 1 && widthPx * heightPx * baseDpr * baseDpr > MAX_HIDPI_PHYSICAL_PIXELS ? 1.5 : baseDpr;
  return {
    rect: {
      originX: inset,
      originY: 2, // row 0 = divider, row 1 = blank line
      cols,
      rows,
    },
    targetPageSize: { widthPx, heightPx, deviceScaleFactor },
  };
}

function buildImageBodyLines(
  frame: HtmlFrameSnapshot,
  layout: HtmlViewportLayout,
  imageId: number,
  protocol: ImageProtocol,
  renderImageFn: typeof renderImage,
): { readonly lines: string[]; readonly renderedCols: number; readonly renderedRows: number } | null {
  if (!protocol) return null;
  const rendered = renderImageFn(
    frame.pngBase64,
    { widthPx: frame.widthPx, heightPx: frame.heightPx },
    {
      maxWidthCells: layout.rect.cols,
      maxHeightCells: layout.rect.rows,
      imageId: protocol === "kitty" ? imageId : undefined,
      moveCursor: false,
    },
  );
  if (!rendered) return null;

  const indent = " ".repeat(layout.rect.originX);
  const reservedRows = Math.max(layout.rect.rows, rendered.rows);
  const lines: string[] = [];

  if (protocol === "kitty") {
    lines.push(`${indent}${rendered.sequence}`);
    for (let i = 1; i < reservedRows; i += 1) {
      lines.push("");
    }
  } else {
    const imgRows = Math.max(1, rendered.rows);
    for (let i = 0; i < imgRows - 1; i += 1) {
      lines.push("");
    }
    const moveUp = imgRows > 1 ? `\x1b[${imgRows - 1}A` : "";
    lines.push(`${indent}${moveUp}${rendered.sequence}`);
    for (let i = imgRows; i < reservedRows; i += 1) {
      lines.push("");
    }
  }

  return {
    lines,
    renderedCols: Math.max(1, rendered.columns),
    renderedRows: Math.max(1, rendered.rows),
  };
}

function buildPlaceholderBodyLines(
  message: string,
  width: number,
  rows: number,
  inset: number,
  theme: FooterThemeAdapter,
): string[] {
  const safeRows = Math.max(1, rows);
  const midRow = Math.floor(safeRows / 2);
  const safeMessage = sanitizeTerminalInlineText(message);
  const lines: string[] = [];
  for (let i = 0; i < safeRows; i += 1) {
    if (i === midRow) {
      lines.push(clampLine(`${" ".repeat(inset)}${theme.fg("muted", safeMessage)}`, width));
    } else {
      lines.push("");
    }
  }
  return lines;
}

function resolveHtmlStatusPlacement(
  state: HtmlPanelRenderState,
  safeWidth: number,
  theme: FooterThemeAdapter,
): { readonly separatorLine: string; readonly footerIndent: string } {
  const baseIndent = safeWidth < 4 ? "" : "  ";
  if (!state.statusMessage || !state.frame) {
    return { separatorLine: "", footerIndent: baseIndent };
  }
  const cleanStatus = sanitizeTerminalInlineText(state.statusMessage);
  if (!cleanStatus) return { separatorLine: "", footerIndent: baseIndent };
  const candidatePrefix = `  ${theme.fg("warning", cleanStatus)}  ${theme.fg("dim", "·")} `;
  if (measureVisibleWidth(candidatePrefix) + 12 <= safeWidth) {
    return { separatorLine: "", footerIndent: candidatePrefix };
  }
  return {
    separatorLine: clampLine(`${baseIndent}${theme.fg("warning", cleanStatus)}`, safeWidth),
    footerIndent: baseIndent,
  };
}

function buildHtmlHintItems(tallMode: boolean): ActionHintItem[] {
  return [
    { key: "Click/Type", label: "interact", priority: "secondary" },
    { key: "Wheel", label: "scroll", priority: "optional" },
    { key: "Shift+Tab", label: tallMode ? "compact" : "tall", compactKey: "S-Tab", priority: "secondary" },
    { key: "Ctrl+R", label: "reload", compactKey: "C-r", priority: "optional" },
    { key: "Esc", label: "close", priority: "primary" },
  ];
}

export function renderHtmlViewPanel(
  state: HtmlPanelRenderState,
  width: number,
  theme: FooterThemeAdapter,
  deps: HtmlPanelRenderDeps = {},
): HtmlPanelRenderResult {
  const safeWidth = Math.max(1, Math.floor(width));
  const protocol = deps.protocol !== undefined ? deps.protocol : getCapabilities().images;
  const cellDims = deps.cellDimensions ?? getCellDimensions();
  const renderImageFn = deps.renderImageFn ?? renderImage;

  const baseLayout = computeHtmlViewportLayout(safeWidth, state.terminalRows, state.tallMode, cellDims);
  const headerTitle = `HTML View · ${sanitizeTerminalInlineText(state.title)}`;
  const lines: string[] = [clampLine(renderPanelDivider(headerTitle, safeWidth, theme, "accent"), safeWidth), ""];

  let effectiveLayout = baseLayout;
  const imageBlock =
    state.frame && protocol ? buildImageBodyLines(state.frame, baseLayout, state.imageId, protocol, renderImageFn) : null;
  if (imageBlock && state.frame) {
    lines.push(...imageBlock.lines);
    effectiveLayout = {
      rect: { ...baseLayout.rect, cols: imageBlock.renderedCols, rows: imageBlock.renderedRows },
      targetPageSize: {
        widthPx: state.frame.cssWidthPx ?? state.frame.widthPx,
        heightPx: state.frame.cssHeightPx ?? state.frame.heightPx,
        ...(baseLayout.targetPageSize.deviceScaleFactor !== undefined
          ? { deviceScaleFactor: baseLayout.targetPageSize.deviceScaleFactor }
          : {}),
      },
    };
  } else {
    const placeholder =
      state.frame && protocol ? "Rendering HTML frame…" : state.statusMessage || "Starting local Chromium session…";
    lines.push(...buildPlaceholderBodyLines(placeholder, safeWidth, baseLayout.rect.rows, baseLayout.rect.originX, theme));
  }

  const statusPlacement = resolveHtmlStatusPlacement(state, safeWidth, theme);
  lines.push(statusPlacement.separatorLine);

  const hintRow = lines.length;
  const fitted = renderFittedActionHintsWithHits(
    buildHtmlHintItems(state.tallMode),
    safeWidth,
    theme,
    hintRow,
    statusPlacement.footerIndent,
  );
  lines.push(clampLine(fitted.line, safeWidth));
  lines.push(clampLine(renderPanelBottomRule(safeWidth, theme), safeWidth));

  return {
    lines,
    layout: effectiveLayout,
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
    case "graphics_unsupported":
      return { label: "terminal graphics unsupported", dotColor: "warning" };
    case "browser_unavailable":
      return { label: "Chromium not found", dotColor: "warning" };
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
