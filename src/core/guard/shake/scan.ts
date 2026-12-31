import {
  IMAGE_FALLBACK_TOKENS,
  type DeadWeightTrackers,
  type ToolCallMeta,
  buildDeadWeightTrackers,
  classifyToolDeadWeight,
  collectToolCalls,
  countImageBlocks,
  detectProtectedToolReason,
  estimateMessageTokens,
  extractNormalizedCommandKey,
  extractReadLineRange,
  extractTextFromMessageContent,
  extractToolTargetPath,
  hasThinkingBlocks,
  isRecord,
  makePreview,
  matchesWorkingSet,
  normalizeTargetPath,
} from "./scan-helpers.js";
import {
  computeContentFingerprint,
  computeMessageAnchorFingerprint,
  computeSlotFingerprint,
  estimateTextTokens,
  isAlreadyShakenText,
  shakeBlockRanges,
} from "./text-compact.js";
import {
  type ShakeDeadWeightReason,
  type ShakePresetConfig,
  type ShakeRegion,
  type ShakeWorkingSet,
} from "./types.js";

export { estimateMessageTokens, normalizeTargetPath };

export interface ScanBranchResult {
  readonly totalTokens: number;
  readonly regions: readonly ShakeRegion[];
  readonly protectedCount: number;
  readonly messageTokens: readonly number[];
  readonly lastUserMsgIndex: number;
  readonly lastAssistantMsgIndex: number;
}

function collectTextSlots(content: unknown): Array<{ blockIndex: number; text: string }> {
  if (typeof content === "string") return [{ blockIndex: -1, text: content }];
  if (!Array.isArray(content)) return [];
  const slots: Array<{ blockIndex: number; text: string }> = [];
  for (let bi = 0; bi < content.length; bi += 1) {
    const part = content[bi];
    if (isRecord(part) && part.type === "text" && typeof part.text === "string") {
      slots.push({ blockIndex: bi, text: part.text });
    }
  }
  return slots;
}

function scanMessageTextBlocks(args: {
  readonly msg: Record<string, unknown>;
  readonly msgIndex: number;
  readonly turnIndex: number;
  readonly role: string;
  readonly inProtectTail: boolean;
  readonly isNewestBoundary: boolean;
  readonly config: ShakePresetConfig;
  readonly workingSet?: ShakeWorkingSet;
  readonly out: ShakeRegion[];
}): void {
  const { msg, msgIndex, turnIndex, role, inProtectTail, isNewestBoundary, config, workingSet, out } = args;
  const hasThinking = role === "assistant" && hasThinkingBlocks(msg.content).count > 0;
  const boundaryGuard = isNewestBoundary ? { protectedReason: "latest user/assistant turn" } : {};

  for (const slot of collectTextSlots(msg.content)) {
    if (!slot.text || isAlreadyShakenText(slot.text)) continue;
    const fp = computeSlotFingerprint(msg, slot.text);
    const ranges = shakeBlockRanges(slot.text);
    for (const r of ranges) {
      const slice = slot.text.slice(r.start, r.end);
      const tok = estimateTextTokens(slice);
      if (tok < config.blockMinTokens) continue;
      out.push({
        id: `block:${msgIndex}:${slot.blockIndex}:${r.start}:${r.end}`,
        kind: "block",
        msgIndex,
        turnIndex,
        role,
        blockIndex: slot.blockIndex,
        start: r.start,
        end: r.end,
        tokens: tok,
        originalText: slice,
        label: `${role} code/xml block`,
        previewSummary: makePreview(slice, `${role} block`),
        isError: false,
        inProtectTail,
        ...boundaryGuard,
        workingSetHit: matchesWorkingSet(undefined, slice, workingSet),
        contentFingerprint: fp,
        hasThinking,
      });
    }
    const totalSlotTokens = estimateTextTokens(slot.text);
    if (totalSlotTokens >= config.proseMinTokens && ranges.length === 0) {
      out.push({
        id: `prose:${msgIndex}:${slot.blockIndex}`,
        kind: "prose",
        msgIndex,
        turnIndex,
        role,
        blockIndex: slot.blockIndex,
        start: 0,
        end: slot.text.length,
        tokens: totalSlotTokens,
        originalText: slot.text,
        label: `${role} long prose`,
        previewSummary: makePreview(slot.text, `${role} prose`),
        isError: false,
        inProtectTail,
        ...boundaryGuard,
        workingSetHit: matchesWorkingSet(undefined, slot.text, workingSet),
        contentFingerprint: fp,
        hasThinking,
      });
    }
  }
}

interface ToolResultContext {
  readonly msg: Record<string, unknown>;
  readonly msgIndex: number;
  readonly turnIndex: number;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly targetPath?: string;
  readonly cmdKey?: string;
  readonly rawText: string;
  readonly textTokens: number;
  readonly imageCount: number;
  readonly alreadyShaken: boolean;
  readonly isError: boolean;
  readonly protectedReason?: string;
  readonly deadWeightReason?: ShakeDeadWeightReason;
  readonly inProtectTail: boolean;
  readonly wsHit: boolean;
  readonly fp: string;
  readonly meta?: ToolCallMeta;
}

function pushToolImageRegion(c: ToolResultContext, out: ShakeRegion[]): void {
  if (c.imageCount <= 0 || c.protectedReason) return;
  out.push({
    id: `image:${c.msgIndex}:${c.toolCallId}`,
    kind: "image",
    msgIndex: c.msgIndex,
    turnIndex: c.turnIndex,
    role: "toolResult",
    toolCallId: c.toolCallId,
    toolName: c.toolName,
    tokens: c.imageCount * IMAGE_FALLBACK_TOKENS,
    blockCount: c.imageCount,
    originalText: "",
    label: `${c.toolName} image (${c.imageCount})`,
    previewSummary: `${c.imageCount} image block(s) in ${c.toolName}`,
    isError: c.isError,
    inProtectTail: c.inProtectTail,
    workingSetHit: c.wsHit,
    contentFingerprint: computeMessageAnchorFingerprint(c.msg, "toolResult", "image", c.rawText),
  });
}

function pushToolTextRegion(c: ToolResultContext, config: ShakePresetConfig, out: ShakeRegion[]): void {
  if (c.alreadyShaken || c.textTokens < config.toolResultMinTokens) return;
  out.push({
    id: `toolResult:${c.toolCallId}`,
    kind: "toolResult",
    msgIndex: c.msgIndex,
    turnIndex: c.turnIndex,
    role: "toolResult",
    toolCallId: c.toolCallId,
    toolName: c.toolName,
    ...(c.targetPath ? { targetPath: c.targetPath } : {}),
    ...(c.cmdKey ? { commandSummary: c.cmdKey } : {}),
    tokens: c.textTokens,
    originalText: c.rawText,
    label: c.targetPath ? `${c.toolName} ${c.targetPath}` : c.toolName,
    previewSummary: c.targetPath ? `${c.toolName}: ${c.targetPath}` : makePreview(c.rawText, c.toolName),
    isError: c.isError,
    ...(c.deadWeightReason ? { deadWeightReason: c.deadWeightReason } : {}),
    inProtectTail: c.inProtectTail,
    ...(c.protectedReason ? { protectedReason: c.protectedReason } : {}),
    workingSetHit: c.wsHit,
    contentFingerprint: c.fp,
  });
}

function pushToolExchangeRegion(
  c: ToolResultContext,
  config: ShakePresetConfig,
  lastUserMsgIndex: number,
  out: ShakeRegion[],
): void {
  const meta = c.meta;
  // Pi 1.12.0 codemode uses grammar-constrained sampling requiring string `arguments.code`; never collapse to `{}`.
  if (!meta || c.protectedReason || c.alreadyShaken || c.toolName.toLowerCase() === "codemode") return;
  // Never rewrite an active-turn assistant message after the latest user turn (preserves signed thinking blocks).
  if (lastUserMsgIndex >= 0 && meta.assistantMsgIndex > lastUserMsgIndex) return;
  const eligibleByArg = meta.largestStringArgTokens >= config.toolCallArgMinTokens || config.targetTokens !== undefined;
  const exchangeTokens = meta.totalCallTokens + c.textTokens;
  if (!eligibleByArg || exchangeTokens < config.toolCallArgMinTokens) return;

  out.push({
    id: `toolExchange:${c.toolCallId}`,
    kind: "toolExchange",
    msgIndex: c.msgIndex,
    assistantMsgIndex: meta.assistantMsgIndex,
    turnIndex: c.turnIndex,
    role: "toolResult",
    toolCallId: c.toolCallId,
    toolName: c.toolName,
    ...(c.targetPath ? { targetPath: c.targetPath } : {}),
    ...(c.cmdKey ? { commandSummary: c.cmdKey } : {}),
    tokens: exchangeTokens,
    callTokens: meta.totalCallTokens,
    resultTokens: c.textTokens,
    originalText: `Tool call: ${c.toolName} (call ${c.toolCallId})\nArguments:\n${meta.serializedArgs}\n\nTool result:\n${c.rawText}`,
    label: c.targetPath ? `${c.toolName} call (${c.targetPath})` : `${c.toolName} call+result`,
    previewSummary: c.targetPath
      ? `${c.toolName} call: ${c.targetPath}`
      : `${c.toolName} (~${meta.totalCallTokens} call + ~${c.textTokens} result)`,
    isError: c.isError,
    ...(c.deadWeightReason ? { deadWeightReason: c.deadWeightReason } : {}),
    inProtectTail: c.inProtectTail,
    workingSetHit: c.wsHit,
    contentFingerprint: c.fp,
    hasThinking: meta.assistantHasThinking,
  });
}

function scanToolResultRegions(args: {
  readonly msg: Record<string, unknown>;
  readonly msgIndex: number;
  readonly turnIndex: number;
  readonly inProtectTail: boolean;
  readonly lastUserMsgIndex: number;
  readonly toolCalls: ReadonlyMap<string, ToolCallMeta>;
  readonly trackers: DeadWeightTrackers;
  readonly config: ShakePresetConfig;
  readonly workingSet?: ShakeWorkingSet;
  readonly out: ShakeRegion[];
}): boolean {
  const { msg, msgIndex, turnIndex, inProtectTail, lastUserMsgIndex, toolCalls, trackers, config, workingSet, out } = args;
  const toolCallId = typeof msg.toolCallId === "string" ? msg.toolCallId.trim() : "";
  if (!toolCallId) return false;
  const meta = toolCalls.get(toolCallId);
  const toolName = (typeof msg.toolName === "string" ? msg.toolName : meta?.name ?? "tool").trim() || "tool";
  const targetPath = extractToolTargetPath(toolName, meta?.args);
  const cmdKey = extractNormalizedCommandKey(toolName, meta?.args);
  const isError = msg.isError === true;
  const protectedReason = detectProtectedToolReason(toolName, targetPath, workingSet);
  const rawText = extractTextFromMessageContent(msg.content);

  const ctx: ToolResultContext = {
    msg,
    msgIndex,
    turnIndex,
    toolCallId,
    toolName,
    targetPath,
    cmdKey,
    rawText,
    textTokens: estimateTextTokens(rawText),
    imageCount: countImageBlocks(msg.content),
    alreadyShaken: isAlreadyShakenText(rawText),
    isError,
    protectedReason,
    deadWeightReason: protectedReason
      ? undefined
      : classifyToolDeadWeight({
          msgIndex,
          toolName,
          targetPath,
          readRange: extractReadLineRange(meta?.args),
          cmdKey,
          isError,
          trackers,
        }),
    inProtectTail,
    wsHit: matchesWorkingSet(targetPath, rawText, workingSet),
    fp: computeContentFingerprint(rawText),
    meta,
  };

  pushToolImageRegion(ctx, out);
  pushToolTextRegion(ctx, config, out);
  pushToolExchangeRegion(ctx, config, lastUserMsgIndex, out);
  return Boolean(protectedReason);
}

function scanNonToolMessageMetaRegions(args: {
  readonly msg: Record<string, unknown>;
  readonly msgIndex: number;
  readonly turnIndex: number;
  readonly role: string;
  readonly inProtectTail: boolean;
  readonly isActiveTurnProtected: boolean;
  readonly out: ShakeRegion[];
}): boolean {
  const { msg, msgIndex, turnIndex, role, inProtectTail, isActiveTurnProtected, out } = args;
  const visibleText = extractTextFromMessageContent(msg.content);
  let sawProtected = false;
  if (role === "assistant") {
    const think = hasThinkingBlocks(msg.content);
    if (think.count > 0) {
      if (isActiveTurnProtected) sawProtected = true;
      out.push({
        id: `thinking:${msgIndex}`,
        kind: "thinking",
        msgIndex,
        turnIndex,
        role: "assistant",
        tokens: think.tokens,
        blockCount: think.count,
        originalText: "",
        label: `assistant thinking (${think.count})`,
        previewSummary: `${think.count} thinking block(s) (~${think.tokens} tok)`,
        isError: false,
        inProtectTail,
        ...(isActiveTurnProtected ? { protectedReason: "active turn thinking" } : {}),
        workingSetHit: false,
        contentFingerprint: computeMessageAnchorFingerprint(msg, "assistant", "thinking", visibleText),
        hasThinking: true,
      });
    }
  }
  const imgCount = countImageBlocks(msg.content);
  if (imgCount > 0 && !isActiveTurnProtected) {
    out.push({
      id: `image:${msgIndex}`,
      kind: "image",
      msgIndex,
      turnIndex,
      role,
      tokens: imgCount * IMAGE_FALLBACK_TOKENS,
      blockCount: imgCount,
      originalText: "",
      label: `${role} image (${imgCount})`,
      previewSummary: `${imgCount} image block(s) in ${role}`,
      isError: false,
      inProtectTail,
      workingSetHit: false,
      contentFingerprint: computeMessageAnchorFingerprint(msg, role, "image", visibleText),
    });
  }
  return sawProtected;
}

function computeBranchBoundaries(messages: readonly unknown[], messageTokens: readonly number[], protectTokens: number) {
  let lastUserMsgIndex = -1;
  let lastAssistantMsgIndex = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    const role = isRecord(m) ? m.role : undefined;
    if (lastUserMsgIndex < 0 && role === "user") lastUserMsgIndex = i;
    if (lastAssistantMsgIndex < 0 && role === "assistant") lastAssistantMsgIndex = i;
    if (lastUserMsgIndex >= 0 && lastAssistantMsgIndex >= 0) break;
  }
  let tailAcc = 0;
  let protectStartIdx = messages.length;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (tailAcc >= protectTokens) break;
    tailAcc += messageTokens[i]!;
    protectStartIdx = i;
  }
  return { lastUserMsgIndex, lastAssistantMsgIndex, protectStartIdx };
}

/**
 * Scans a projected message array and classifies all candidate shake regions,
 * dead-weight signals, working-set protections, and recent-tail boundaries.
 */
export function scanShakeRegions(
  messages: readonly unknown[],
  config: ShakePresetConfig,
  workingSet?: ShakeWorkingSet,
): ScanBranchResult {
  const messageTokens = messages.map((m) => estimateMessageTokens(m));
  const totalTokens = messageTokens.reduce((sum, n) => sum + n, 0);
  const { lastUserMsgIndex, lastAssistantMsgIndex, protectStartIdx } = computeBranchBoundaries(
    messages,
    messageTokens,
    config.protectTokens,
  );
  const toolCalls = collectToolCalls(messages);
  const trackers = buildDeadWeightTrackers(messages, toolCalls);
  const regions: ShakeRegion[] = [];
  let protectedCount = 0;
  let turnIndex = 0;

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (!isRecord(msg) || typeof msg.role !== "string") continue;
    if (msg.role === "user") turnIndex += 1;
    if (msg.role === "system") continue;

    const inProtectTail = i >= protectStartIdx;
    const isNewestBoundary = i === lastUserMsgIndex || i === lastAssistantMsgIndex;
    const isActiveTurnProtected = isNewestBoundary || (lastUserMsgIndex >= 0 && i > lastUserMsgIndex);
    if (msg.role === "toolResult") {
      if (scanToolResultRegions({ msg, msgIndex: i, turnIndex, inProtectTail, lastUserMsgIndex, toolCalls, trackers, config, workingSet, out: regions })) {
        protectedCount += 1;
      }
      continue;
    }

    if (scanNonToolMessageMetaRegions({ msg, msgIndex: i, turnIndex, role: msg.role, inProtectTail, isActiveTurnProtected, out: regions })) {
      protectedCount += 1;
    }
    if (msg.role === "user" || msg.role === "assistant") {
      scanMessageTextBlocks({ msg, msgIndex: i, turnIndex, role: msg.role, inProtectTail, isNewestBoundary: isActiveTurnProtected, config, workingSet, out: regions });
    }
  }

  return { totalTokens, regions, protectedCount, messageTokens, lastUserMsgIndex, lastAssistantMsgIndex };
}
