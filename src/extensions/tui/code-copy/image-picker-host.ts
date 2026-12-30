import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ProtectedPathRule } from "../../../core/config-schema.js";
import { resolveEffectiveConfigCached } from "../../../core/config/config-cache.js";
import { resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import {
  type TuiMouseEventLike,
  type TuiMouseResultLike,
  isLeftClick,
  isPointerHoverOrPress,
  resolvePositiveTerminalRows,
} from "../../../core/tui/action-hint.js";
import type { ImageCopyFn } from "../../../core/tui/code-copy/clipboard-image.js";
import {
  type ExtractedImage,
  type ImageExtractOptions,
  type SessionImageItem,
  collectSessionImages,
  loadExtractedImagePayload,
  shortImageMimeLabel,
} from "../../../core/tui/code-copy/extract-images.js";
import {
  type ImagePickerAction,
  type ImagePickerHitMap,
  ImagePickerState,
  renderImagePicker,
} from "../../../core/tui/code-copy/image-panel.js";
import type { FooterThemeAdapter } from "../../../core/tui/tui-primitives.js";
import { getSessionBranchEntries, isInteractiveTuiMode } from "../../session/branch-state.js";

interface ImagePickerTuiLike {
  requestRender(): void;
  readonly terminal?: { readonly rows?: number };
}

interface ImagePickerUiLike {
  custom?: <T>(
    factory: (
      tui: ImagePickerTuiLike,
      theme: FooterThemeAdapter,
      kb: unknown,
      done: (value: T) => void,
    ) => TeaImagePickerPanel,
  ) => Promise<T | undefined>;
  select?: (title: string, options: string[]) => Promise<string | undefined>;
  notify?: (message: string, level?: "info" | "warning" | "error") => void;
}

export class TeaImagePickerPanel {
  focused = false;
  readonly capturesViewportInput = true;
  readonly state: ImagePickerState;
  private readonly tui: ImagePickerTuiLike;
  private readonly theme: FooterThemeAdapter;
  private readonly onDone: (action: ImagePickerAction) => void;
  private lastHitMap: ImagePickerHitMap | null = null;
  private lastWindowStart: number | undefined = undefined;
  private closed = false;

  constructor(
    images: readonly SessionImageItem[],
    title: string,
    tui: ImagePickerTuiLike,
    theme: FooterThemeAdapter,
    onDone: (action: ImagePickerAction) => void,
  ) {
    this.state = new ImagePickerState(images, title);
    this.tui = tui;
    this.theme = theme;
    this.onDone = onDone;
  }

  handleInput(data: string): void {
    if (this.closed) return;
    const action = this.state.handleInput(data);
    if (action) {
      this.closeWith(action);
      return;
    }
    this.tui.requestRender();
  }

  handleMouse(event: TuiMouseEventLike): TuiMouseResultLike | undefined {
    if (this.closed) return undefined;
    if (event.type === "wheel" && event.wheelDelta) {
      if (this.state.scrollByDelta(event.wheelDelta)) this.tui.requestRender();
      return { handled: true };
    }
    if (typeof event.y !== "number") return undefined;
    const rowIdx = this.lastHitMap?.rowMap.get(event.y);
    if (rowIdx === undefined) return undefined;
    if (isPointerHoverOrPress(event)) {
      if (this.state.hoverRow(rowIdx)) {
        this.tui.requestRender();
        return { handled: true, render: true };
      }
      return { handled: true, render: false };
    }
    if (isLeftClick(event)) {
      const action = this.state.activateRow(rowIdx);
      if (action) {
        this.closeWith(action);
        return { handled: true };
      }
    }
    return undefined;
  }

  render(width: number): string[] {
    const terminalRows = resolvePositiveTerminalRows(this.tui.terminal?.rows, process.stdout.rows);
    return renderImagePicker(this.state, width, this.theme, {
      terminalRows,
      windowStart: this.lastWindowStart,
      onWindowStart: (start) => { this.lastWindowStart = start; },
      onHitMap: (map) => { this.lastHitMap = map; },
    });
  }

  invalidate(): void {
    // Stateless per-width rendering; nothing cached.
  }

  forceClose(): void {
    this.closeWith({ kind: "cancel" });
  }

  private closeWith(action: ImagePickerAction): void {
    if (this.closed) return;
    this.closed = true;
    this.onDone(action);
  }
}

export type ProtectedPathsResolution =
  | { readonly ok: true; readonly rules: readonly ProtectedPathRule[] }
  | { readonly ok: false; readonly error: string };

export function resolveImageCwd(ctx: ExtensionContext | null | undefined): string {
  const raw = (ctx as { cwd?: unknown } | null | undefined)?.cwd;
  return typeof raw === "string" && raw.trim() ? raw : process.cwd();
}

export function resolveProtectedPathsForImageCopy(
  cwd: string,
  env: NodeJS.ProcessEnv,
): ProtectedPathsResolution {
  try {
    const resolved = resolveEffectiveConfigCached(resolveTeaHome(env), cwd, env);
    const configErrors = resolved.errors.filter(
      (msg) => !msg.startsWith("[routing] ") && !msg.startsWith("[web] ") && !msg.startsWith("[advisor] "),
    );
    if (configErrors.length > 0) {
      return { ok: false, error: `Failed to resolve protectedPaths guardrails: ${configErrors[0]}` };
    }
    return { ok: true, rules: resolved.effective.guardrails.protectedPaths ?? [] };
  } catch (err) {
    return {
      ok: false,
      error: `Failed to resolve protectedPaths guardrails: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function buildImageExtractOptions(
  ctx: ExtensionContext | null | undefined,
  env: NodeJS.ProcessEnv,
): ImageExtractOptions {
  const cwd = resolveImageCwd(ctx);
  const protectedConfig = resolveProtectedPathsForImageCopy(cwd, env);
  // Fail closed for local file paths if guardrail config cannot be resolved:
  // a catch-all rule blocks disk reads while inline tool/data-URL images remain available.
  const protectedPaths: readonly ProtectedPathRule[] = protectedConfig.ok
    ? protectedConfig.rules
    : [{ glob: "**", reason: protectedConfig.error, sourceLayer: "default" }];
  return { cwd, protectedPaths };
}

function formatImageSizeShort(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export async function copyExtractedImage(
  image: ExtractedImage,
  copyImageFn: ImageCopyFn,
  ctx: ExtensionContext | null | undefined,
  env: NodeJS.ProcessEnv,
): Promise<{ readonly mimeType: string; readonly bytesLen: number }> {
  const cwd = resolveImageCwd(ctx);
  let protectedPaths: readonly ProtectedPathRule[] = [];
  if (image.source.kind === "file") {
    const resolved = resolveProtectedPathsForImageCopy(cwd, env);
    if (!resolved.ok) throw new Error(resolved.error);
    protectedPaths = resolved.rules;
  }
  const loaded = loadExtractedImagePayload(image, { cwd, protectedPaths });
  if (!loaded.ok) throw new Error(loaded.error);
  await copyImageFn({ bytes: loaded.bytes, mimeType: loaded.mimeType });
  return { mimeType: loaded.mimeType, bytesLen: loaded.bytes.length };
}

export async function copyExtractedImageWithNotice(
  image: ExtractedImage,
  copyImageFn: ImageCopyFn,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  const ui = ctx.ui as ImagePickerUiLike | undefined;
  try {
    const res = await copyExtractedImage(image, copyImageFn, ctx, env);
    const fmt = shortImageMimeLabel(res.mimeType).toUpperCase();
    ui?.notify?.(`Copied image ${image.label} (${fmt}, ${formatImageSizeShort(res.bytesLen)}) to clipboard.`, "info");
    return true;
  } catch (err) {
    const msg = sanitizeTerminalInlineText(err instanceof Error ? err.message : String(err)) || "Unknown error.";
    ui?.notify?.(`Copy image failed: ${msg}`, "error");
    return false;
  }
}

export function toSessionImageItems(images: readonly ExtractedImage[]): SessionImageItem[] {
  return images.map((img) => ({ ...img, messageIndex: 0 }));
}

async function openFallbackSelectImagePicker(
  ui: ImagePickerUiLike,
  images: readonly SessionImageItem[],
  title: string,
): Promise<ImagePickerAction> {
  if (typeof ui.select !== "function" || images.length === 0) return { kind: "cancel" };
  const options = images.map((img, i) => {
    const fmt = shortImageMimeLabel(img.mimeType).toUpperCase();
    const dims = img.widthPx && img.heightPx ? ` ${img.widthPx}×${img.heightPx}` : "";
    return `#${i + 1} ${img.label} (${fmt}${dims})`;
  });
  const chosen = await ui.select(title, options);
  if (!chosen) return { kind: "cancel" };
  const idx = options.indexOf(chosen);
  const picked = idx >= 0 ? images[idx] : undefined;
  return picked ? { kind: "copy_one", image: picked } : { kind: "cancel" };
}

export async function openImagePickerPanel(params: {
  readonly ctx: ExtensionContext;
  readonly images: readonly SessionImageItem[];
  readonly title: string;
  readonly copyImageFn: ImageCopyFn;
  readonly env: NodeJS.ProcessEnv;
  readonly setActiveCloser: (close: () => void) => void;
  readonly clearActiveCloser: (close: () => void) => void;
}): Promise<void> {
  const { ctx, images, title, copyImageFn, env, setActiveCloser, clearActiveCloser } = params;
  const ui = ctx.ui as ImagePickerUiLike | undefined;
  if (!ui) return;
  if (images.length === 0) {
    ui.notify?.("No images in recent assistant replies.", "info");
    return;
  }
  let action: ImagePickerAction | undefined;
  if (!isInteractiveTuiMode(ctx) || typeof ui.custom !== "function") {
    action = await openFallbackSelectImagePicker(ui, images, title);
  } else {
    let ownedCloser: (() => void) | null = null;
    try {
      action = await ui.custom<ImagePickerAction>((tui, theme, _kb, done) => {
        const panel = new TeaImagePickerPanel(images, title, tui, theme, done);
        const closer = () => panel.forceClose();
        ownedCloser = closer;
        setActiveCloser(closer);
        return panel;
      });
    } finally {
      if (ownedCloser) clearActiveCloser(ownedCloser);
    }
  }
  if (!action || action.kind === "cancel") return;
  await copyExtractedImageWithNotice(action.image, copyImageFn, ctx, env);
}

export async function handleImageSlashCommand(params: {
  readonly args: string;
  readonly ctx: ExtensionContext;
  readonly copyImageFn: ImageCopyFn;
  readonly env: NodeJS.ProcessEnv;
  readonly hasActivePanel: () => boolean;
  readonly setActiveCloser: (close: () => void) => void;
  readonly clearActiveCloser: (close: () => void) => void;
}): Promise<void> {
  const { args, ctx, copyImageFn, env, hasActivePanel, setActiveCloser, clearActiveCloser } = params;
  const ui = ctx.ui as ImagePickerUiLike | undefined;
  const trimmed = args.trim().toLowerCase();
  const images = collectSessionImages(getSessionBranchEntries(ctx), buildImageExtractOptions(ctx, env));
  if (images.length === 0) {
    ui?.notify?.("No images in recent assistant replies.", "info");
    return;
  }
  const latestMsgIndex = images[0]!.messageIndex;
  const latestImages = images.filter((img) => img.messageIndex === latestMsgIndex);

  if (trimmed === "latest") {
    await copyExtractedImageWithNotice(latestImages[0]!, copyImageFn, ctx, env);
    return;
  }
  if (/^\d+$/.test(trimmed)) {
    const idx = Number(trimmed) - 1;
    const picked = latestImages[idx] ?? images[idx];
    if (!picked) {
      const scope =
        images.length > latestImages.length
          ? `${latestImages.length} in latest reply, ${images.length} total`
          : `${latestImages.length} available`;
      ui?.notify?.(`Image #${trimmed} not found (${scope}).`, "warning");
      return;
    }
    await copyExtractedImageWithNotice(picked, copyImageFn, ctx, env);
    return;
  }
  if (trimmed.length > 0) {
    ui?.notify?.("Usage: /image [number | latest]", "warning");
    return;
  }
  if (hasActivePanel()) return;
  await openImagePickerPanel({
    ctx,
    images,
    title: "Reply Images",
    copyImageFn,
    env,
    setActiveCloser,
    clearActiveCloser,
  });
}
