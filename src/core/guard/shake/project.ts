import { randomUUID } from "node:crypto";
import {
  SHAKE_IMAGE_PLACEHOLDER,
  computeContentFingerprint,
  computeMessageAnchorFingerprint,
  computeSlotFingerprint,
} from "./text-compact.js";
import {
  TEA_SHAKE_DELTA_ENTRY_TYPE,
  type ShakeApplyDeltaData,
  type ShakeDeltaEntryData,
  type ShakeDeltaOp,
  type ShakeMode,
  type ShakePlan,
  type ShakePlannedItem,
  type ShakeTriggerReason,
  type ShakeUndoDeltaData,
} from "./types.js";

const VALID_SHAKE_MODES = new Set<ShakeMode>(["auto", "dead", "tools", "thinking", "images"]);
const VALID_SHAKE_REASONS = new Set<ShakeTriggerReason>(["manual", "cold-resume", "threshold-tier1", "context-panel"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractTextJoined(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (isRecord(part) && part.type === "text" && typeof part.text === "string") parts.push(part.text);
  }
  return parts.join("\n");
}

function isThinkingPart(part: unknown): boolean {
  if (!isRecord(part)) return false;
  return part.type === "thinking" || part.type === "redactedThinking" || part.type === "redacted_thinking";
}

function hasStrings(obj: Record<string, unknown>, keys: readonly string[]): boolean {
  return keys.every((k) => typeof obj[k] === "string");
}

const OP_VALIDATORS: Readonly<Record<string, (raw: Record<string, unknown>) => boolean>> = {
  toolResult: (raw) =>
    hasStrings(raw, ["toolCallId", "fingerprint", "replacement"]) && (raw.level === "compact" || raw.level === "elide"),
  toolExchange: (raw) => hasStrings(raw, ["toolCallId", "toolName", "fingerprint", "note"]),
  block: (raw) =>
    hasStrings(raw, ["role", "fingerprint", "replacement"]) &&
    typeof raw.blockIndex === "number" &&
    typeof raw.start === "number" &&
    typeof raw.end === "number" &&
    raw.start >= 0 &&
    raw.end > raw.start,
  prose: (raw) =>
    hasStrings(raw, ["role", "fingerprint", "replacement"]) &&
    typeof raw.blockIndex === "number" &&
    typeof raw.start === "number" &&
    typeof raw.end === "number" &&
    raw.start >= 0 &&
    raw.end > raw.start,
  thinking: (raw) => typeof raw.fingerprint === "string",
  image: (raw) => hasStrings(raw, ["role", "fingerprint"]),
};

function isValidDeltaOp(raw: unknown): raw is ShakeDeltaOp {
  if (!isRecord(raw) || typeof raw.kind !== "string") return false;
  const check = Object.hasOwn(OP_VALIDATORS, raw.kind) ? OP_VALIDATORS[raw.kind] : undefined;
  return Boolean(check && check(raw));
}

function safeNum(raw: unknown): number {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : 0;
}

function parseApplyDeltaData(data: Record<string, unknown>, at: number): ShakeApplyDeltaData | undefined {
  if (typeof data.deltaId !== "string" || !data.deltaId.trim() || !Array.isArray(data.ops)) return undefined;
  const ops = data.ops.filter(isValidDeltaOp);
  if (ops.length === 0) return undefined;
  const mode = typeof data.mode === "string" && VALID_SHAKE_MODES.has(data.mode as ShakeMode) ? (data.mode as ShakeMode) : "auto";
  const reason =
    typeof data.reason === "string" && VALID_SHAKE_REASONS.has(data.reason as ShakeTriggerReason)
      ? (data.reason as ShakeTriggerReason)
      : "manual";
  return {
    kind: "apply",
    deltaId: data.deltaId.trim(),
    at,
    mode,
    reason,
    ops,
    tokensBefore: safeNum(data.tokensBefore),
    tokensAfter: safeNum(data.tokensAfter),
    tokensFreed: safeNum(data.tokensFreed),
    ...(typeof data.archivePath === "string" && data.archivePath ? { archivePath: data.archivePath } : {}),
  };
}

export function parseShakeDeltaEntry(raw: unknown): ShakeDeltaEntryData | undefined {
  if (!isRecord(raw) || raw.type !== "custom" || raw.customType !== TEA_SHAKE_DELTA_ENTRY_TYPE) return undefined;
  const data = raw.data;
  if (!isRecord(data) || typeof data.at !== "number" || !Number.isFinite(data.at)) return undefined;
  if (data.kind === "undo") {
    return typeof data.targetDeltaId === "string" && data.targetDeltaId.trim()
      ? { kind: "undo", at: data.at, targetDeltaId: data.targetDeltaId.trim() }
      : undefined;
  }
  return data.kind === "apply" ? parseApplyDeltaData(data, data.at) : undefined;
}

function convertPlanItemToDeltaOp(item: ShakePlannedItem): ShakeDeltaOp | undefined {
  const r = item.region;
  if (r.kind === "toolResult" && r.toolCallId) {
    return {
      kind: "toolResult",
      toolCallId: r.toolCallId,
      fingerprint: r.contentFingerprint,
      level: item.level === "compact" ? "compact" : "elide",
      replacement: item.replacement,
    };
  }
  if (r.kind === "toolExchange" && r.toolCallId) {
    return {
      kind: "toolExchange",
      toolCallId: r.toolCallId,
      toolName: r.toolName ?? "tool",
      fingerprint: r.contentFingerprint,
      note: item.replacement,
    };
  }
  if ((r.kind === "block" || r.kind === "prose") && r.blockIndex !== undefined && r.start !== undefined && r.end !== undefined) {
    return {
      kind: r.kind,
      role: r.role,
      fingerprint: r.contentFingerprint,
      blockIndex: r.blockIndex,
      start: r.start,
      end: r.end,
      replacement: item.replacement,
    };
  }
  if (r.kind === "thinking") return { kind: "thinking", fingerprint: r.contentFingerprint };
  if (r.kind === "image") {
    return {
      kind: "image",
      role: r.role,
      fingerprint: r.contentFingerprint,
      ...(r.toolCallId ? { toolCallId: r.toolCallId } : {}),
    };
  }
  return undefined;
}

export function buildShakeDeltaFromPlan(
  plan: ShakePlan,
  reason: ShakeTriggerReason,
  archivePath?: string,
  now = Date.now(),
): ShakeApplyDeltaData | null {
  if (plan.items.length === 0) return null;
  const ops: ShakeDeltaOp[] = [];
  for (const item of plan.items) {
    const op = convertPlanItemToDeltaOp(item);
    if (op) ops.push(op);
  }
  if (ops.length === 0) return null;
  return {
    kind: "apply",
    deltaId: randomUUID().slice(0, 12),
    at: now,
    mode: plan.mode,
    reason,
    ops,
    tokensBefore: plan.tokensBefore,
    tokensAfter: plan.tokensAfter,
    tokensFreed: plan.tokensFreed,
    ...(archivePath ? { archivePath } : {}),
  };
}

export function buildShakeUndoDelta(targetDeltaId: string, now = Date.now()): ShakeUndoDeltaData {
  return { kind: "undo", at: now, targetDeltaId };
}

/** Resolves the ordered list of active (non-undone) shake deltas along a branch slice. */
export function readActiveShakeDeltas(branchEntries: readonly unknown[]): ShakeApplyDeltaData[] {
  const stack: ShakeApplyDeltaData[] = [];
  for (const entry of branchEntries) {
    const parsed = parseShakeDeltaEntry(entry);
    if (!parsed) continue;
    if (parsed.kind === "apply") stack.push(parsed);
    else {
      const idx = stack.findIndex((d) => d.deltaId === parsed.targetDeltaId);
      if (idx >= 0) stack.splice(idx, 1);
    }
  }
  return stack;
}

/** Resolves active shake deltas along the active branch ending at `leafId` from a full entry tree. */
export function readActiveShakeDeltasForBranch(
  entries: readonly unknown[],
  leafId: string | null | undefined,
): ShakeApplyDeltaData[] {
  if (leafId === undefined) return readActiveShakeDeltas(entries);
  if (leafId === null || !leafId.trim()) return [];

  const byId = new Map<string, Record<string, unknown>>();
  for (const raw of entries) {
    if (isRecord(raw) && typeof raw.id === "string" && raw.id.length > 0) byId.set(raw.id, raw);
  }
  const path: unknown[] = [];
  let cursor: string | null = leafId;
  const visited = new Set<string>();
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    const entry = byId.get(cursor);
    if (!entry) break;
    path.push(entry);
    cursor = typeof entry.parentId === "string" && entry.parentId.length > 0 ? entry.parentId : null;
  }
  path.reverse();
  return readActiveShakeDeltas(path);
}

function replaceTextPartsPreservingMedia(content: unknown, replacement: string): unknown {
  if (typeof content === "string") return replacement;
  if (!Array.isArray(content)) return [{ type: "text", text: replacement }];
  const nonText = content.filter((part) => !(isRecord(part) && part.type === "text"));
  return [{ type: "text", text: replacement }, ...nonText];
}

/**
 * Strips thinking parts from an assistant message AND detaches OpenAI Responses
 * `rs_*` pairing metadata (`|fc_*`/`|ctc_*` suffixes on `toolCall.id` and `textSignature` on text parts)
 * so upstream Responses API never rejects unpaired items with HTTP 400.
 */
function stripThinkingAndResponsesPairing(
  content: readonly unknown[],
  renamedToolCallIds: Map<string, string>,
): unknown[] {
  const out: unknown[] = [];
  for (const part of content) {
    if (isThinkingPart(part)) continue;
    if (!isRecord(part)) {
      out.push(part);
      continue;
    }
    if (part.type === "text" && "textSignature" in part) {
      const cleaned = { ...part };
      delete cleaned.textSignature;
      out.push(cleaned);
      continue;
    }
    if (part.type === "toolCall" && typeof part.id === "string" && part.id.includes("|")) {
      const baseId = part.id.slice(0, part.id.indexOf("|"));
      if (baseId) {
        renamedToolCallIds.set(part.id, baseId);
        out.push({ ...part, id: baseId });
        continue;
      }
    }
    out.push(part);
  }
  return out;
}

function applyToolExchangeCollapseToAssistant(
  msg: Record<string, unknown>,
  collapsedIds: ReadonlySet<string>,
  renamedToolCallIds: Map<string, string>,
): { msg: Record<string, unknown>; changed: boolean } {
  if (msg.role !== "assistant" || !Array.isArray(msg.content)) return { msg, changed: false };
  let changed = false;
  const nextContent: unknown[] = [];
  for (const part of msg.content) {
    if (isRecord(part) && part.type === "toolCall" && typeof part.id === "string" && collapsedIds.has(part.id.trim())) {
      changed = true;
      const stub: Record<string, unknown> = { ...part, arguments: {} };
      delete stub.rawBlock;
      delete stub.thoughtSignature;
      nextContent.push(stub);
      continue;
    }
    nextContent.push(part);
  }
  if (!changed) return { msg, changed: false };
  return { msg: { ...msg, content: stripThinkingAndResponsesPairing(nextContent, renamedToolCallIds) }, changed: true };
}

function spliceTextSlot(
  msg: Record<string, unknown>,
  text: string,
  slotOps: readonly Extract<ShakeDeltaOp, { kind: "block" | "prose" }>[],
): { text: string; changed: boolean } {
  const fp = computeSlotFingerprint(msg, text);
  const matching = slotOps.filter((o) => o.fingerprint === fp).sort((a, b) => b.start - a.start);
  let next = text;
  let changed = false;
  for (const op of matching) {
    if (op.start >= 0 && op.end <= next.length && op.end > op.start) {
      next = next.slice(0, op.start) + op.replacement + next.slice(op.end);
      changed = true;
    }
  }
  return { text: next, changed };
}

function applyTextSplicesToArrayContent(
  msg: Record<string, unknown>,
  content: readonly unknown[],
  bySlot: ReadonlyMap<number, readonly Extract<ShakeDeltaOp, { kind: "block" | "prose" }>[]>,
  role: string,
  renamedToolCallIds: Map<string, string>,
): { content: unknown[]; changed: boolean } {
  const cloned = content.slice();
  let changed = false;
  for (const [bi, slotOps] of bySlot) {
    const part = cloned[bi];
    if (!isRecord(part) || part.type !== "text" || typeof part.text !== "string") continue;
    const spliced = spliceTextSlot(msg, part.text, slotOps);
    if (spliced.changed) {
      cloned[bi] = { ...part, text: spliced.text };
      changed = true;
    }
  }
  if (!changed) return { content: cloned, changed: false };
  return {
    content: role === "assistant" ? stripThinkingAndResponsesPairing(cloned, renamedToolCallIds) : cloned,
    changed: true,
  };
}

function applyTextSplicesToMessage(
  msg: Record<string, unknown>,
  ops: readonly Extract<ShakeDeltaOp, { kind: "block" | "prose" }>[],
  renamedToolCallIds: Map<string, string>,
): { msg: Record<string, unknown>; changed: boolean } {
  const bySlot = new Map<number, Array<Extract<ShakeDeltaOp, { kind: "block" | "prose" }>>>();
  for (const op of ops) {
    const list = bySlot.get(op.blockIndex);
    if (list) list.push(op);
    else bySlot.set(op.blockIndex, [op]);
  }
  if (typeof msg.content === "string") {
    const slotOps = bySlot.get(-1);
    if (!slotOps) return { msg, changed: false };
    const spliced = spliceTextSlot(msg, msg.content, slotOps);
    return spliced.changed ? { msg: { ...msg, content: spliced.text }, changed: true } : { msg, changed: false };
  }
  if (!Array.isArray(msg.content)) return { msg, changed: false };
  const role = typeof msg.role === "string" ? msg.role : "";
  const arr = applyTextSplicesToArrayContent(msg, msg.content, bySlot, role, renamedToolCallIds);
  return arr.changed ? { msg: { ...msg, content: arr.content }, changed: true } : { msg, changed: false };
}

function stripImagesFromContent(content: unknown): { content: unknown; changed: boolean } {
  if (!Array.isArray(content)) return { content, changed: false };
  let changed = false;
  const next = content.map((part) => {
    if (isRecord(part) && part.type === "image") {
      changed = true;
      return { type: "text", text: SHAKE_IMAGE_PLACEHOLDER };
    }
    return part;
  });
  return { content: changed ? next : content, changed };
}

interface IndexedDeltaOps {
  readonly trByCallId: Map<string, Extract<ShakeDeltaOp, { kind: "toolResult" }>>;
  readonly exByCallId: Map<string, Extract<ShakeDeltaOp, { kind: "toolExchange" }>>;
  readonly collapsedIds: Set<string>;
  readonly spliceByRole: Map<string, Array<Extract<ShakeDeltaOp, { kind: "block" | "prose" }>>>;
  readonly thinkingFps: Set<string>;
  readonly imageByCallId: Set<string>;
  readonly imageByRoleFp: Set<string>;
}

function indexDeltaOps(ops: readonly ShakeDeltaOp[]): IndexedDeltaOps {
  const trByCallId = new Map<string, Extract<ShakeDeltaOp, { kind: "toolResult" }>>();
  const exByCallId = new Map<string, Extract<ShakeDeltaOp, { kind: "toolExchange" }>>();
  const spliceByRole = new Map<string, Array<Extract<ShakeDeltaOp, { kind: "block" | "prose" }>>>();
  const thinkingFps = new Set<string>();
  const imageByCallId = new Set<string>();
  const imageByRoleFp = new Set<string>();

  for (const op of ops) {
    if (op.kind === "toolResult") trByCallId.set(op.toolCallId, op);
    else if (op.kind === "toolExchange") exByCallId.set(op.toolCallId, op);
    else if (op.kind === "block" || op.kind === "prose") {
      const list = spliceByRole.get(op.role);
      if (list) list.push(op);
      else spliceByRole.set(op.role, [op]);
    } else if (op.kind === "thinking") thinkingFps.add(op.fingerprint);
    else if (op.kind === "image") {
      if (op.toolCallId) imageByCallId.add(op.toolCallId);
      else imageByRoleFp.add(`${op.role}:${op.fingerprint}`);
    }
  }
  return { trByCallId, exByCallId, collapsedIds: new Set(exByCallId.keys()), spliceByRole, thinkingFps, imageByCallId, imageByRoleFp };
}

function applyDeltaToToolResultMessage(
  raw: Record<string, unknown>,
  idx: IndexedDeltaOps,
): { msg: Record<string, unknown>; changed: boolean } {
  let cur = raw;
  let changed = false;
  const callId = typeof cur.toolCallId === "string" ? cur.toolCallId.trim() : "";
  const exOp = callId ? idx.exByCallId.get(callId) : undefined;
  if (exOp) {
    cur = { ...cur, content: typeof cur.content === "string" ? exOp.note : [{ type: "text", text: exOp.note }] };
    changed = true;
  } else {
    const trOp = callId ? idx.trByCallId.get(callId) : undefined;
    if (trOp && computeContentFingerprint(extractTextJoined(cur.content)) === trOp.fingerprint) {
      cur = { ...cur, content: replaceTextPartsPreservingMedia(cur.content, trOp.replacement) };
      changed = true;
    }
  }
  if (callId && idx.imageByCallId.has(callId)) {
    const stripped = stripImagesFromContent(cur.content);
    if (stripped.changed) {
      cur = { ...cur, content: stripped.content };
      changed = true;
    }
  }
  return { msg: cur, changed };
}

function stripMatchedThinking(
  rawPreMut: Record<string, unknown>,
  cur: Record<string, unknown>,
  thinkingFps: ReadonlySet<string>,
  renamedToolCallIds: Map<string, string>,
): { msg: Record<string, unknown>; changed: boolean } {
  if (cur.role !== "assistant" || thinkingFps.size === 0 || !Array.isArray(cur.content)) return { msg: cur, changed: false };
  if (!cur.content.some(isThinkingPart)) return { msg: cur, changed: false };
  const fp = computeMessageAnchorFingerprint(rawPreMut, "assistant", "thinking", extractTextJoined(rawPreMut.content));
  if (!thinkingFps.has(fp)) return { msg: cur, changed: false };
  return { msg: { ...cur, content: stripThinkingAndResponsesPairing(cur.content, renamedToolCallIds) }, changed: true };
}

function stripMatchedImages(
  rawPreMut: Record<string, unknown>,
  cur: Record<string, unknown>,
  role: string,
  imageByRoleFp: ReadonlySet<string>,
): { msg: Record<string, unknown>; changed: boolean } {
  if (imageByRoleFp.size === 0 || !Array.isArray(cur.content)) return { msg: cur, changed: false };
  if (!cur.content.some((p) => isRecord(p) && p.type === "image")) return { msg: cur, changed: false };
  const fp = computeMessageAnchorFingerprint(rawPreMut, role, "image", extractTextJoined(rawPreMut.content));
  if (!imageByRoleFp.has(`${role}:${fp}`)) return { msg: cur, changed: false };
  const stripped = stripImagesFromContent(cur.content);
  return stripped.changed ? { msg: { ...cur, content: stripped.content }, changed: true } : { msg: cur, changed: false };
}

function applyDeltaToRegularMessage(
  raw: Record<string, unknown>,
  idx: IndexedDeltaOps,
  renamedToolCallIds: Map<string, string>,
): { msg: Record<string, unknown>; changed: boolean } {
  let cur = raw;
  let changed = false;
  const role = typeof cur.role === "string" ? cur.role : "";

  if (role === "assistant" && idx.collapsedIds.size > 0) {
    const col = applyToolExchangeCollapseToAssistant(cur, idx.collapsedIds, renamedToolCallIds);
    if (col.changed) { cur = col.msg; changed = true; }
  }
  const roleSplices = idx.spliceByRole.get(role);
  if (roleSplices && roleSplices.length > 0) {
    const spliced = applyTextSplicesToMessage(cur, roleSplices, renamedToolCallIds);
    if (spliced.changed) { cur = spliced.msg; changed = true; }
  }
  const th = stripMatchedThinking(raw, cur, idx.thinkingFps, renamedToolCallIds);
  if (th.changed) { cur = th.msg; changed = true; }
  const im = stripMatchedImages(raw, cur, role, idx.imageByRoleFp);
  if (im.changed) { cur = im.msg; changed = true; }
  return { msg: cur, changed };
}

function remapRenamedToolResults<T>(messages: T[], renamedToolCallIds: ReadonlyMap<string, string>): T[] {
  if (renamedToolCallIds.size === 0) return messages;
  return messages.map((msg) => {
    if (!isRecord(msg) || msg.role !== "toolResult" || typeof msg.toolCallId !== "string") return msg;
    const mapped = renamedToolCallIds.get(msg.toolCallId);
    return mapped ? ({ ...msg, toolCallId: mapped } as T) : msg;
  });
}

function applySingleDeltaPass<T>(
  messages: readonly T[],
  delta: ShakeApplyDeltaData,
): { readonly messages: T[]; readonly appliedCount: number } {
  const idx = indexDeltaOps(delta.ops);
  const renamedToolCallIds = new Map<string, string>();
  let appliedCount = 0;
  const next = messages.map((rawMsg) => {
    if (!isRecord(rawMsg) || typeof rawMsg.role !== "string") return rawMsg;
    const res =
      rawMsg.role === "toolResult"
        ? applyDeltaToToolResultMessage(rawMsg, idx)
        : applyDeltaToRegularMessage(rawMsg, idx, renamedToolCallIds);
    if (res.changed) appliedCount += 1;
    return (res.changed ? res.msg : rawMsg) as T;
  });
  if (appliedCount === 0) return { messages: messages as T[], appliedCount: 0 };
  return { messages: remapRenamedToolResults(next, renamedToolCallIds), appliedCount };
}

/**
 * Non-destructively projects a sequence of active shake deltas onto a message array.
 * Leaves original message objects untouched and returns the original array reference on no-op.
 */
export function applyShakeDeltasToMessages<T>(
  messages: readonly T[],
  activeDeltas: readonly ShakeApplyDeltaData[],
): { readonly messages: T[]; readonly appliedCount: number } {
  if (messages.length === 0 || activeDeltas.length === 0) {
    return { messages: messages as T[], appliedCount: 0 };
  }
  let current: readonly T[] = messages;
  let totalApplied = 0;
  for (const delta of activeDeltas) {
    const pass = applySingleDeltaPass(current, delta);
    current = pass.messages;
    totalApplied += pass.appliedCount;
  }
  return { messages: current as T[], appliedCount: totalApplied };
}
