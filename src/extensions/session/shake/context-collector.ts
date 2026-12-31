import {
  type ExtensionContext,
  type SessionEntry,
  buildSessionProjection,
  sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent";
import { extractBranchActiveWorkSnapshot } from "../../../core/config/compaction/active-work.js";
import { compactionArchiveRoot } from "../../../core/config/compaction/archive.js";
import {
  applyMonotonicToolOutputClearing,
  readLatestCompactionWatermark,
} from "../../../core/config/compaction/tool-output-clearing.js";
import { isVirtualModelLike } from "../../../core/config/routing/config.js";
import { type RouteBranchEntryLike, readLatestRouteBranchState } from "../../../core/config/routing/engine.js";
import { adjustContextUsageForShake } from "../../../core/guard/shake/context-usage.js";
import { applyShakeDeltasToMessages, readActiveShakeDeltas } from "../../../core/guard/shake/project.js";
import { normalizeTargetPath } from "../../../core/guard/shake/scan.js";
import type {
  ShakeApplyDeltaData,
  ShakeCacheContext,
  ShakeWorkingSet,
} from "../../../core/guard/shake/types.js";
import { getSessionBranchEntries, readSelectedModel } from "../branch-state.js";

const RECENT_EDIT_WINDOW_MESSAGES = 24;
const ERROR_PATH_RE = /(?:^|[\s(`'"])((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8})(?::\d+)?/g;

export interface ProjectedSessionShakeState {
  readonly branchEntries: readonly unknown[];
  readonly rawMessages: readonly unknown[];
  readonly effectiveMessages: readonly unknown[];
  readonly activeWatermark?: string;
  readonly activeDeltas: readonly ShakeApplyDeltaData[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveLeafId(ctx: ExtensionContext, branchEntries: readonly unknown[]): string | null {
  try {
    const sm = ctx.sessionManager as { getLeafId?: () => string | null } | undefined;
    if (typeof sm?.getLeafId === "function") {
      const id = sm.getLeafId();
      if (typeof id === "string" && id.trim()) return id;
    }
  } catch (err) {
    void err;
  }
  const tail = branchEntries.at(-1);
  if (isRecord(tail) && typeof tail.id === "string" && tail.id.trim()) return tail.id;
  return null;
}

function fallbackExtractMessages(branchEntries: readonly unknown[]): unknown[] {
  const out: unknown[] = [];
  for (const entry of branchEntries) {
    if (!isRecord(entry)) continue;
    try {
      for (const msg of sessionEntryToContextMessages(entry as unknown as SessionEntry)) out.push(msg);
    } catch {
      if (entry.type === "message" && isRecord(entry.message)) out.push(entry.message);
    }
  }
  return out;
}

/**
 * Builds the effective projected message array along the active session branch,
 * applying both active compaction tool-output watermarks and active shake deltas.
 */
export function projectActiveSessionMessages(
  ctx: ExtensionContext,
  options: { readonly toolOutputClearing?: boolean; readonly branchEntries?: readonly unknown[] } = {},
): ProjectedSessionShakeState {
  const branchEntries = options.branchEntries ?? getSessionBranchEntries(ctx);
  const leafId = resolveLeafId(ctx, branchEntries);
  let rawMessages: unknown[] = [];
  if (leafId && branchEntries.length > 0) {
    try {
      const projection = buildSessionProjection(branchEntries as SessionEntry[], leafId);
      rawMessages = projection.entries.flatMap((item) => item.messages);
    } catch {
      rawMessages = fallbackExtractMessages(branchEntries);
    }
  } else {
    rawMessages = fallbackExtractMessages(branchEntries);
  }

  const activeWatermark = options.toolOutputClearing === false ? undefined : readLatestCompactionWatermark(branchEntries);
  const activeDeltas = readActiveShakeDeltas(branchEntries);
  const afterWatermark = activeWatermark ? applyMonotonicToolOutputClearing(rawMessages, activeWatermark).messages : rawMessages;
  const afterShake = applyShakeDeltasToMessages(afterWatermark, activeDeltas).messages;

  return {
    branchEntries,
    rawMessages,
    effectiveMessages: afterShake,
    activeWatermark,
    activeDeltas,
  };
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const out: string[] = [];
  for (const part of content) {
    if (isRecord(part) && part.type === "text" && typeof part.text === "string") out.push(part.text);
  }
  return out.join("\n");
}

function recordAssistantToolPaths(content: readonly unknown[], activeFiles: Set<string>): void {
  for (const part of content) {
    if (!isRecord(part) || part.type !== "toolCall") continue;
    const name = typeof part.name === "string" ? part.name.toLowerCase() : "";
    if ((name !== "edit" && name !== "write" && name !== "read") || !isRecord(part.arguments)) continue;
    const p = normalizeTargetPath(part.arguments.path ?? part.arguments.file_path ?? part.arguments.file);
    if (p) activeFiles.add(p);
  }
}

function recordErrorStackPaths(content: unknown, activeFiles: Set<string>): void {
  const text = extractTextFromContent(content);
  for (const match of text.matchAll(ERROR_PATH_RE)) {
    const p = normalizeTargetPath(match[1]);
    if (p) activeFiles.add(p);
    if (activeFiles.size >= 40) break;
  }
}

function addRecentEditAndErrorFiles(messages: readonly unknown[], activeFiles: Set<string>): void {
  const startIdx = Math.max(0, messages.length - RECENT_EDIT_WINDOW_MESSAGES);
  for (let i = startIdx; i < messages.length; i += 1) {
    const msg = messages[i];
    if (!isRecord(msg)) continue;
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      recordAssistantToolPaths(msg.content, activeFiles);
    } else if (msg.role === "toolResult" && msg.isError === true) {
      recordErrorStackPaths(msg.content, activeFiles);
    }
  }
}

/**
 * Derives the current session's active working set (active plan path/id, recent edited/read files,
 * unresolved error stack paths, and the recovery archive root prefix for loop protection).
 */
export function collectShakeWorkingSet(
  branchEntries: readonly unknown[],
  effectiveMessages: readonly unknown[],
  teaHome: string,
): ShakeWorkingSet {
  const activeFiles = new Set<string>();
  const activeWork = extractBranchActiveWorkSnapshot(branchEntries);
  if (activeWork.plan?.planId) {
    activeFiles.add(activeWork.plan.planId);
    activeFiles.add(`plans/${activeWork.plan.planId}/plan.md`);
  }
  if (activeWork.workflowRunPath) {
    const norm = normalizeTargetPath(activeWork.workflowRunPath);
    if (norm) activeFiles.add(norm);
  }
  addRecentEditAndErrorFiles(effectiveMessages, activeFiles);

  return {
    activeFiles,
    archiveRootPrefix: compactionArchiveRoot(teaHome),
  };
}

function parseIsoOrNumTimestamp(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

function hasCacheUsageNumbers(usage: unknown): boolean {
  if (!isRecord(usage)) return false;
  const cacheRead = typeof usage.cacheRead === "number" ? usage.cacheRead : 0;
  const cacheWrite = typeof usage.cacheWrite === "number" ? usage.cacheWrite : 0;
  return cacheRead > 0 || cacheWrite > 0;
}

interface BranchCacheTelemetry {
  readonly lastTurnAtMs?: number;
  readonly lastProvider?: string;
  readonly lastModelId?: string;
  readonly sawAnyAssistant: boolean;
  readonly sawAnyCacheActivity: boolean;
  readonly sawCompactionAfterLastAssistant: boolean;
}

function isAnsweredAssistantMessage(entry: Record<string, unknown>): Record<string, unknown> | undefined {
  if (entry.type !== "message" || !isRecord(entry.message)) return undefined;
  const msg = entry.message;
  if (msg.role !== "assistant" || msg.stopReason === "aborted" || msg.stopReason === "error") return undefined;
  return msg;
}

function scanBranchCacheTelemetry(branchEntries: readonly unknown[]): BranchCacheTelemetry {
  let lastTurnAtMs: number | undefined;
  let lastProvider: string | undefined;
  let lastModelId: string | undefined;
  let sawAnyAssistant = false;
  let sawAnyCacheActivity = false;
  let sawCompactionAfterLastAssistant = false;

  for (let i = branchEntries.length - 1; i >= 0; i -= 1) {
    const entry = branchEntries[i];
    if (!isRecord(entry)) continue;
    if (!sawAnyAssistant && entry.type === "compaction") sawCompactionAfterLastAssistant = true;
    const msg = isAnsweredAssistantMessage(entry);
    if (!msg) continue;
    if (!sawAnyAssistant) {
      sawAnyAssistant = true;
      lastTurnAtMs = parseIsoOrNumTimestamp(msg.timestamp) ?? parseIsoOrNumTimestamp(entry.timestamp);
      lastProvider = typeof msg.provider === "string" ? msg.provider : undefined;
      lastModelId = typeof msg.model === "string" ? msg.model : undefined;
    }
    if (hasCacheUsageNumbers(msg.usage)) sawAnyCacheActivity = true;
  }
  return { lastTurnAtMs, lastProvider, lastModelId, sawAnyAssistant, sawAnyCacheActivity, sawCompactionAfterLastAssistant };
}

function isContextNearThreshold(
  ctx: ExtensionContext,
  branchEntries: readonly unknown[],
  forced?: boolean,
): boolean {
  if (forced) return true;
  if (typeof ctx.getContextUsage !== "function") return false;
  try {
    const usage = adjustContextUsageForShake(ctx.getContextUsage(), branchEntries);
    return Boolean(usage && typeof usage.percent === "number" && usage.percent >= 75);
  } catch (err) {
    void err;
    return false;
  }
}

function resolveActivePhysicalRef(
  ctx: ExtensionContext,
  branchEntries: readonly unknown[],
): { readonly provider: string; readonly id: string } | undefined {
  const active = readSelectedModel(ctx);
  if (!active || typeof active.provider !== "string" || typeof active.id !== "string") return undefined;
  if (!isVirtualModelLike(active)) return { provider: active.provider, id: active.id };
  const routeState = readLatestRouteBranchState(branchEntries as readonly RouteBranchEntryLike[], active.provider, active.id);
  const ref = routeState?.modelRef;
  if (!ref) return undefined;
  const slash = ref.indexOf("/");
  if (slash <= 0 || slash >= ref.length - 1) return undefined;
  return { provider: ref.slice(0, slash), id: ref.slice(slash + 1) };
}

/**
 * Collects prompt-cache warmth signals (last answered turn time, model switch,
 * post-compaction cold boundary, cache hit activity, and near-threshold pressure).
 */
export function collectShakeCacheContext(
  ctx: ExtensionContext,
  branchEntries: readonly unknown[],
  options: { readonly nowMs?: number; readonly nearThreshold?: boolean } = {},
): ShakeCacheContext {
  const t = scanBranchCacheTelemetry(branchEntries);
  const activePhysical = resolveActivePhysicalRef(ctx, branchEntries);
  const modelChanged = Boolean(
    activePhysical &&
      t.lastProvider &&
      t.lastModelId &&
      (activePhysical.provider !== t.lastProvider || activePhysical.id !== t.lastModelId),
  );
  return {
    ...(t.lastTurnAtMs !== undefined ? { lastTurnAtMs: t.lastTurnAtMs } : {}),
    ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
    modelChanged,
    justCompacted: t.sawCompactionAfterLastAssistant,
    hasCacheActivity: t.sawAnyAssistant ? (t.sawAnyCacheActivity ? true : undefined) : false,
    nearThreshold: isContextNearThreshold(ctx, branchEntries, options.nearThreshold),
  };
}
