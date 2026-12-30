import { homedir } from "node:os";
import { basename } from "node:path";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { canonicalizePathBestEffort } from "../../protected-paths.js";
import {
  IMAGE_TEXT_HINT_RE,
  type ImageAccumulator,
  appendTextImageRefs,
  extractTextImageReferences,
  tryAddInlineImage,
} from "./extract-image-refs.js";
import {
  type ExtractedImage,
  type ImageExtractOptions,
  MAX_EXTRACTED_IMAGES_PER_EXCHANGE,
  MAX_IMAGE_COPY_BYTES,
  type SessionImageItem,
  type SupportedImageMime,
  normalizeSupportedImageMime,
  resolveCandidateFilePath,
  sanitizeImageLabel,
  shortImageMimeLabel,
} from "./image-io.js";

export {
  type ExtractedImage,
  type ExtractedImageOrigin,
  type ExtractedImageSource,
  type ImageBarMeta,
  type ImageExtractOptions,
  type InspectedLocalImage,
  type LoadedImagePayload,
  MAX_EXTRACTED_IMAGES_PER_EXCHANGE,
  MAX_IMAGE_COPY_BYTES,
  type SessionImageItem,
  type SupportedImageMime,
  detectImageMimeFromBytes,
  inspectLocalImageFile,
  loadExtractedImagePayload,
  normalizeSupportedImageMime,
  sanitizeImageLabel,
  shortImageMimeLabel,
} from "./image-io.js";
export { extractTextImageReferences } from "./extract-image-refs.js";

interface BranchEntryLike {
  readonly id?: unknown;
  readonly type?: unknown;
  readonly timestamp?: unknown;
  readonly message?: {
    readonly role?: unknown;
    readonly content?: unknown;
    readonly toolCallId?: unknown;
    readonly toolName?: unknown;
  };
}

interface ToolCallMeta {
  readonly toolName: string;
  readonly pathArg?: string;
}

function formatToolImageLabel(toolName: string | undefined, pathArg: string | undefined, mimeType: SupportedImageMime): string {
  if (pathArg) {
    const base = sanitizeImageLabel(basename(pathArg), "");
    if (base) return base;
  }
  if (toolName) {
    const cleanTool = sanitizeTerminalInlineText(toolName);
    const shortTool = cleanTool.startsWith("mcp__") ? (cleanTool.split("__").pop() ?? cleanTool) : cleanTool;
    const ext = shortImageMimeLabel(mimeType);
    return sanitizeImageLabel(shortTool ? `${shortTool}.${ext}` : ext, ext);
  }
  return shortImageMimeLabel(mimeType);
}

function readEntryTimestamp(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string") {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function extractVisibleTextParts(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const out: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const rec = part as { type?: unknown; text?: unknown };
    if (rec.type === "text" && typeof rec.text === "string" && rec.text.trim()) out.push(rec.text);
  }
  return out.join("\n\n");
}

function hasToolCalls(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  return content.some((part) => typeof part === "object" && part !== null && (part as { type?: unknown }).type === "toolCall");
}

function isExchangeBoundary(entry: BranchEntryLike | undefined): boolean {
  if (!entry) return true;
  if (entry.type === "compaction" || entry.type === "branch_summary") return true;
  if (entry.type === "message") {
    const role = entry.message?.role;
    return role === "user" || role === "compactionSummary" || role === "branchSummary";
  }
  return false;
}

function recordToolCallMeta(content: unknown, map: Map<string, ToolCallMeta>): void {
  if (!Array.isArray(content)) return;
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const rec = part as { type?: unknown; id?: unknown; name?: unknown; arguments?: unknown };
    if (rec.type !== "toolCall" || typeof rec.id !== "string" || typeof rec.name !== "string") continue;
    const args = rec.arguments && typeof rec.arguments === "object" ? (rec.arguments as Record<string, unknown>) : undefined;
    const rawPath = typeof args?.path === "string" ? args.path : typeof args?.file_path === "string" ? args.file_path : undefined;
    map.set(rec.id, { toolName: rec.name, ...(rawPath?.trim() ? { pathArg: rawPath.trim() } : {}) });
  }
}

function resolveToolMetaContext(
  msg: NonNullable<BranchEntryLike["message"]>,
  toolMeta: ReadonlyMap<string, ToolCallMeta>,
  options: ImageExtractOptions,
): { readonly toolName?: string; readonly pathArg?: string; readonly canonicalSourcePath?: string } {
  const callId = typeof msg.toolCallId === "string" ? msg.toolCallId : undefined;
  const meta = callId ? toolMeta.get(callId) : undefined;
  const rawToolName = typeof msg.toolName === "string" ? msg.toolName.trim() : "";
  const toolName = rawToolName || meta?.toolName;
  const pathArg = meta?.pathArg;
  const resolved = pathArg ? resolveCandidateFilePath(pathArg, options.cwd, options.homeDir ?? homedir()) : null;
  const canonicalSourcePath = resolved ? canonicalizePathBestEffort(resolved) : undefined;
  return {
    ...(toolName ? { toolName } : {}),
    ...(pathArg ? { pathArg } : {}),
    ...(canonicalSourcePath ? { canonicalSourcePath } : {}),
  };
}

function appendToolResultImages(
  acc: ImageAccumulator,
  msg: NonNullable<BranchEntryLike["message"]>,
  toolMeta: ReadonlyMap<string, ToolCallMeta>,
  options: ImageExtractOptions,
): void {
  if (!Array.isArray(msg.content) || acc.items.length >= acc.maxImages) return;
  const ctx = resolveToolMetaContext(msg, toolMeta, options);
  for (const part of msg.content) {
    if (acc.items.length >= acc.maxImages) break;
    if (!part || typeof part !== "object") continue;
    const rec = part as { type?: unknown; data?: unknown; mimeType?: unknown };
    if (rec.type !== "image" || typeof rec.data !== "string") continue;
    const mime = normalizeSupportedImageMime(rec.mimeType) ?? "image/png";
    tryAddInlineImage(acc, {
      data: rec.data,
      label: formatToolImageLabel(ctx.toolName, ctx.pathArg, mime),
      origin: "tool",
      toolName: ctx.toolName,
      canonicalSourcePath: ctx.canonicalSourcePath,
    });
  }
}

function extractImagesFromSlice(
  entries: readonly BranchEntryLike[],
  extraAssistantContent: unknown,
  options: ImageExtractOptions,
): ExtractedImage[] {
  const acc: ImageAccumulator = {
    items: [],
    seenPaths: new Set(),
    seenInline: new Set(),
    maxImages: options.maxImages ?? MAX_EXTRACTED_IMAGES_PER_EXCHANGE,
    maxBytes: options.maxBytes ?? MAX_IMAGE_COPY_BYTES,
  };
  const toolMeta = new Map<string, ToolCallMeta>();
  const assistantTexts: string[] = [];

  for (const entry of entries) {
    if (entry.type !== "message" || !entry.message) continue;
    if (entry.message.role === "assistant") {
      recordToolCallMeta(entry.message.content, toolMeta);
      const text = extractVisibleTextParts(entry.message.content);
      if (text) assistantTexts.push(text);
    } else if (entry.message.role === "toolResult") {
      appendToolResultImages(acc, entry.message, toolMeta, options);
    }
  }
  if (extraAssistantContent !== undefined) {
    const extraText = extractVisibleTextParts(extraAssistantContent);
    if (extraText) assistantTexts.push(extraText);
  }
  for (const text of assistantTexts) appendTextImageRefs(acc, text, options);
  return acc.items;
}

function findExchangeStart(branchEntries: ReadonlyArray<unknown>, endInclusive: number): number {
  let start = endInclusive;
  for (let i = endInclusive - 1; i >= 0; i -= 1) {
    const item = branchEntries[i] as BranchEntryLike | undefined;
    if (isExchangeBoundary(item)) break;
    if (item?.type === "message" && item.message?.role === "assistant" && !hasToolCalls(item.message.content)) break;
    start = i;
  }
  return start;
}

function findOwningAssistantIndex(
  branchEntries: ReadonlyArray<unknown>,
  entryId: string | undefined,
  messageId?: string,
): number {
  if (messageId) {
    for (let i = branchEntries.length - 1; i >= 0; i -= 1) {
      const item = branchEntries[i] as BranchEntryLike | undefined;
      if (item?.id === messageId && item.type === "message" && item.message?.role === "assistant") return i;
    }
  }
  if (!entryId) return -1;
  let entryIdx = -1;
  for (let i = branchEntries.length - 1; i >= 0; i -= 1) {
    if ((branchEntries[i] as BranchEntryLike | undefined)?.id === entryId) {
      entryIdx = i;
      break;
    }
  }
  if (entryIdx <= 0) return -1;
  for (let i = entryIdx - 1; i >= 0; i -= 1) {
    const item = branchEntries[i] as BranchEntryLike | undefined;
    if (item?.type !== "message") continue;
    if (item.message?.role === "assistant") return i;
    if (item.message?.role === "user") break;
  }
  return -1;
}

function findMatchingAssistantIndex(
  branchEntries: ReadonlyArray<unknown>,
  messageId: string | undefined,
  assistantMessage: unknown,
): number {
  const byId = messageId ? findOwningAssistantIndex(branchEntries, undefined, messageId) : -1;
  if (byId >= 0) return byId;
  if (assistantMessage && branchEntries.length > 0) {
    const last = branchEntries[branchEntries.length - 1] as BranchEntryLike | undefined;
    if (last?.type === "message" && last.message === assistantMessage) return branchEntries.length - 1;
  }
  return -1;
}

export function extractImagesForTurnEnd(
  branchEntries: ReadonlyArray<unknown>,
  assistantContent: unknown,
  messageId: string | undefined,
  options: ImageExtractOptions,
  assistantMessage?: unknown,
): ExtractedImage[] {
  const existingIdx = findMatchingAssistantIndex(branchEntries, messageId, assistantMessage);
  if (existingIdx >= 0) {
    const start = findExchangeStart(branchEntries, existingIdx);
    return extractImagesFromSlice(branchEntries.slice(start, existingIdx + 1) as BranchEntryLike[], undefined, options);
  }
  if (branchEntries.length === 0) {
    return extractTextImageReferences(extractVisibleTextParts(assistantContent), options);
  }
  let start = branchEntries.length;
  for (let i = branchEntries.length - 1; i >= 0; i -= 1) {
    const item = branchEntries[i] as BranchEntryLike | undefined;
    if (isExchangeBoundary(item)) break;
    if (item?.type === "message" && item.message?.role === "assistant" && !hasToolCalls(item.message.content)) break;
    start = i;
  }
  return extractImagesFromSlice(branchEntries.slice(start) as BranchEntryLike[], assistantContent, options);
}

export function extractImagesForCopyEntry(
  branchEntries: ReadonlyArray<unknown>,
  entryId: string | undefined,
  messageId: string | undefined,
  options: ImageExtractOptions,
): ExtractedImage[] {
  const assistantIdx = findOwningAssistantIndex(branchEntries, entryId, messageId);
  if (assistantIdx < 0) return [];
  const start = findExchangeStart(branchEntries, assistantIdx);
  return extractImagesFromSlice(branchEntries.slice(start, assistantIdx + 1) as BranchEntryLike[], undefined, options);
}

export function collectSessionImages(
  branchEntries: ReadonlyArray<unknown>,
  options: ImageExtractOptions,
  maxExchanges = 20,
): SessionImageItem[] {
  const out: SessionImageItem[] = [];
  let exchangeCount = 0;
  let cursor = branchEntries.length - 1;

  while (cursor >= 0 && exchangeCount < maxExchanges) {
    const item = branchEntries[cursor] as BranchEntryLike | undefined;
    if (item?.type !== "message" || (item.message?.role !== "assistant" && item.message?.role !== "toolResult")) {
      cursor -= 1;
      continue;
    }
    const endIdx = cursor;
    const startIdx = findExchangeStart(branchEntries, endIdx);
    const images = extractImagesFromSlice(branchEntries.slice(startIdx, endIdx + 1) as BranchEntryLike[], undefined, options);
    if (images.length > 0) {
      const messageIndex = exchangeCount;
      const messageId = typeof item.id === "string" ? item.id : undefined;
      const timestamp = readEntryTimestamp(item.timestamp);
      for (const img of images) {
        out.push({
          ...img,
          messageIndex,
          ...(messageId ? { messageId } : {}),
          ...(timestamp !== undefined ? { timestamp } : {}),
        });
      }
      exchangeCount += 1;
    }
    cursor = startIdx - 1;
  }
  return out;
}

function toolResultHasImageBlock(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  return content.some((p) => typeof p === "object" && p !== null && (p as { type?: unknown }).type === "image");
}

function classifyPotentialImageEntry(entry: BranchEntryLike | undefined): "stop" | "found" | "continue" {
  if (isExchangeBoundary(entry)) return "stop";
  if (entry?.type !== "message" || !entry.message) return "continue";
  if (entry.message.role === "assistant") {
    if (!hasToolCalls(entry.message.content)) return "stop";
    const priorText = extractVisibleTextParts(entry.message.content);
    return priorText && IMAGE_TEXT_HINT_RE.test(priorText) ? "found" : "continue";
  }
  if (entry.message.role === "toolResult" && toolResultHasImageBlock(entry.message.content)) {
    return "found";
  }
  return "continue";
}

export function hasPotentialImagesForTurnEnd(
  branchEntries: ReadonlyArray<unknown>,
  text: string,
  messageId?: string,
  assistantMessage?: unknown,
): boolean {
  if (text && IMAGE_TEXT_HINT_RE.test(text)) return true;
  const existingIdx = findMatchingAssistantIndex(branchEntries, messageId, assistantMessage);
  const startFrom = existingIdx >= 0 ? existingIdx - 1 : branchEntries.length - 1;
  for (let i = startFrom; i >= 0; i -= 1) {
    const status = classifyPotentialImageEntry(branchEntries[i] as BranchEntryLike | undefined);
    if (status === "found") return true;
    if (status === "stop") break;
  }
  return false;
}
