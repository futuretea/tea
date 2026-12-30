import { matchesKey } from "@earendil-works/pi-tui";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { type FooterThemeAdapter, measureVisibleWidth, truncateAnsiToWidth } from "../tui-primitives.js";
import {
  type ActionHintItem,
  computeBoundedListWindow,
  renderFittedActionHints,
  renderPanelBottomRule,
  renderPanelDivider,
  resolveAdaptivePanelViewport,
  resolveListNavigationIndex,
} from "../action-hint.js";
import { type ExtractedImageOrigin, type SessionImageItem, shortImageMimeLabel } from "./image-io.js";

const DEFAULT_IMAGE_LIST_ROWS = 6;
const DEFAULT_IMAGE_DETAIL_ROWS = 4;

function clamp(line: string, width: number): string {
  return measureVisibleWidth(line) <= width ? line : truncateAnsiToWidth(line, width, "");
}

function formatByteSize(bytes: number | undefined): string | undefined {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return undefined;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatOriginTag(origin: ExtractedImageOrigin, toolName?: string): string {
  if (origin === "tool") {
    const clean = toolName ? sanitizeTerminalInlineText(toolName) : "";
    const short = clean.startsWith("mcp__") ? (clean.split("__").pop() ?? clean) : clean;
    return short ? `tool:${short}` : "tool";
  }
  if (origin === "data-url") return "inline";
  if (origin === "markdown") return "markdown";
  return "file";
}

function formatOriginDescription(image: SessionImageItem): string {
  if (image.origin === "tool") {
    const clean = image.toolName ? sanitizeTerminalInlineText(image.toolName) : "";
    return clean ? `Tool result (${clean})` : "Tool result image";
  }
  if (image.origin === "data-url") return "Inline base64 data URL in reply";
  if (image.origin === "markdown") return "Markdown image reference in reply";
  return "Local image path in reply";
}

export type ImagePickerAction =
  | { readonly kind: "copy_one"; readonly image: SessionImageItem }
  | { readonly kind: "cancel" };

export interface ImagePickerSnapshot {
  readonly title: string;
  readonly images: readonly SessionImageItem[];
  readonly selectedIndex: number;
  readonly selectedImage: SessionImageItem | undefined;
}

export interface ImagePickerHitMap {
  readonly rowMap: ReadonlyMap<number, number>;
}

export interface ImagePickerRenderOptions {
  readonly terminalRows?: number;
  readonly windowStart?: number;
  readonly onWindowStart?: (start: number) => void;
  readonly onHitMap?: (map: ImagePickerHitMap) => void;
}

export class ImagePickerState {
  private readonly title: string;
  private readonly images: readonly SessionImageItem[];
  readonly latestImages: readonly SessionImageItem[];
  private selectedIndex = 0;
  private listViewportRows = DEFAULT_IMAGE_LIST_ROWS;

  constructor(images: readonly SessionImageItem[], title = "Reply Images") {
    this.title = title;
    this.images = images;
    const latest = images[0]?.messageIndex;
    this.latestImages = images.filter((img) => img.messageIndex === latest);
  }

  get snapshot(): ImagePickerSnapshot {
    return {
      title: this.title,
      images: this.images,
      selectedIndex: this.selectedIndex,
      selectedImage: this.images[this.selectedIndex],
    };
  }

  setListViewportRows(rows: number): void {
    if (Number.isFinite(rows) && rows > 0) this.listViewportRows = Math.floor(rows);
  }

  hoverRow(index: number): boolean {
    if (index < 0 || index >= this.images.length || this.selectedIndex === index) return false;
    this.selectedIndex = index;
    return true;
  }

  scrollByDelta(delta: number): boolean {
    if (this.images.length === 0 || delta === 0) return false;
    const next = Math.max(0, Math.min(this.images.length - 1, this.selectedIndex + (delta > 0 ? 1 : -1)));
    if (next === this.selectedIndex) return false;
    this.selectedIndex = next;
    return true;
  }

  activateRow(index: number): ImagePickerAction | null {
    const picked = this.images[index];
    if (!picked) return null;
    this.selectedIndex = index;
    return { kind: "copy_one", image: picked };
  }

  handleInput(data: string): ImagePickerAction | null {
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || data === "q") {
      return { kind: "cancel" };
    }
    if (this.images.length === 0) {
      return matchesKey(data, "enter") ? { kind: "cancel" } : null;
    }
    const nav = resolveListNavigationIndex(
      data,
      this.selectedIndex,
      this.images.length,
      Math.max(1, this.listViewportRows - 1),
    );
    if (nav !== undefined) {
      this.selectedIndex = nav;
      return null;
    }
    if (/^[1-9]$/.test(data)) {
      const idx = Number(data) - 1;
      const picked = this.images[idx];
      if (picked) {
        this.selectedIndex = idx;
        return { kind: "copy_one", image: picked };
      }
      return null;
    }
    if (matchesKey(data, "enter")) {
      const picked = this.images[this.selectedIndex];
      return picked ? { kind: "copy_one", image: picked } : null;
    }
    return null;
  }
}

function renderPickerImageRow(
  image: SessionImageItem,
  rowIndex: number,
  focused: boolean,
  hasMultipleExchanges: boolean,
  width: number,
  theme: FooterThemeAdapter,
): string {
  const cursor = focused ? theme.bold(theme.fg("accent", "›")) : " ";
  const num = rowIndex < 9 ? String(rowIndex + 1) : "·";
  const numStyled = focused ? theme.bold(theme.fg("accent", num)) : theme.fg("dim", num);
  const labelStyled = focused ? theme.bold(theme.fg("accent", image.label)) : theme.fg("text", image.label);
  const fmt = shortImageMimeLabel(image.mimeType).toUpperCase();
  const dims = image.widthPx && image.heightPx ? ` · ${image.widthPx}×${image.heightPx}` : "";
  const msgTag = hasMultipleExchanges && image.messageIndex > 0 ? ` · -${image.messageIndex}msg` : "";
  const head = ` ${cursor} ${numStyled}  ${labelStyled}  ${theme.fg("dim", `${fmt}${dims}${msgTag}`)}`;
  const originTag = formatOriginTag(image.origin, image.toolName);
  const remaining = width - measureVisibleWidth(head) - 2;
  if (remaining < originTag.length) return clamp(head, width);
  return clamp(`${head}  ${theme.fg(focused ? "muted" : "dim", originTag)}`, width);
}

function renderSelectedImageDetails(
  image: SessionImageItem | undefined,
  maxLines: number,
  width: number,
  theme: FooterThemeAdapter,
): string[] {
  if (!image || maxLines < 2) return [];
  const rule = `  ${theme.fg("borderMuted", "─".repeat(Math.max(1, width - 4)))}`;
  const out: string[] = [clamp(rule, width)];
  const budget = maxLines - 1;
  const metaParts: string[] = [formatOriginDescription(image), image.mimeType];
  if (image.widthPx && image.heightPx) metaParts.push(`${image.widthPx}×${image.heightPx}`);
  const sizeLabel =
    image.source.kind === "file"
      ? formatByteSize(image.source.sizeBytes)
      : formatByteSize(Math.floor((image.source.data.length * 3) / 4));
  if (sizeLabel) metaParts.push(sizeLabel);
  out.push(clamp(`  ${theme.fg("muted", metaParts.join(" · "))}`, width));

  if (budget >= 2 && image.source.kind === "file") {
    const safePath = sanitizeTerminalInlineText(image.source.resolvedPath);
    out.push(clamp(`  ${theme.fg("dim", `Path: ${safePath}`)}`, width));
  }
  return out;
}

export function renderImagePicker(
  state: ImagePickerState,
  width: number,
  theme: FooterThemeAdapter,
  options?: ImagePickerRenderOptions,
): string[] {
  const safeWidth = Math.max(0, Math.floor(width));
  if (safeWidth === 0) return [];
  const snap = state.snapshot;
  const title = snap.images.length > 0 ? `${snap.title} (${snap.images.length})` : snap.title;
  const lines: string[] = [renderPanelDivider(title, safeWidth, theme), ""];
  const rowMap = new Map<number, number>();

  if (snap.images.length === 0) {
    options?.onHitMap?.({ rowMap });
    lines.push(
      clamp(`  ${theme.fg("muted", "No images in recent assistant replies.")}`, safeWidth),
      "",
      renderFittedActionHints([{ key: "Esc", label: "close", priority: "primary" }], safeWidth, theme),
      renderPanelBottomRule(safeWidth, theme),
    );
    return lines;
  }

  const totalBodyBudget = resolveAdaptivePanelViewport({
    terminalRows: options?.terminalRows,
    chromeRows: 5,
    ratio: 0.65,
    minRows: 4,
    maxRows: 20,
    defaultRows: DEFAULT_IMAGE_LIST_ROWS + DEFAULT_IMAGE_DETAIL_ROWS,
  });
  const detailReserve = totalBodyBudget >= 5 ? 3 : totalBodyBudget >= 3 ? 2 : 0;
  const listMax = Math.max(1, Math.min(snap.images.length, totalBodyBudget - detailReserve));
  const detailMax = Math.max(0, totalBodyBudget - listMax);
  state.setListViewportRows(listMax);

  const hasMultipleExchanges = state.latestImages.length < snap.images.length;
  const win = computeBoundedListWindow(snap.images.length, snap.selectedIndex, listMax, options?.windowStart);
  options?.onWindowStart?.(win.start);
  if (win.start > 0) lines.push(clamp(`  ${theme.fg("dim", `… ${win.start} above`)}`, safeWidth));
  for (let i = win.start; i < win.end; i += 1) {
    rowMap.set(lines.length, i);
    lines.push(renderPickerImageRow(snap.images[i]!, i, i === snap.selectedIndex, hasMultipleExchanges, safeWidth, theme));
  }
  if (win.end < snap.images.length) {
    lines.push(clamp(`  ${theme.fg("dim", `… ${snap.images.length - win.end} below`)}`, safeWidth));
  }
  options?.onHitMap?.({ rowMap });

  if (detailMax >= 2) {
    lines.push(...renderSelectedImageDetails(snap.selectedImage, detailMax, safeWidth, theme));
  }

  const maxKey = Math.min(9, snap.images.length);
  const hints: ActionHintItem[] = [
    { key: "↑↓", label: "move", priority: "optional" },
    ...(maxKey > 1 ? [{ key: `1-${maxKey}`, label: "copy", priority: "optional" as const }] : []),
    { key: "Enter", label: "copy image", priority: "primary" },
    { key: "Esc", label: "close", priority: "primary" },
  ];
  lines.push("", renderFittedActionHints(hints, safeWidth, theme), renderPanelBottomRule(safeWidth, theme));
  return lines;
}
