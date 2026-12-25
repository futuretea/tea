import { sanitizeTerminalInlineText, sanitizeTerminalMultilineText } from "../../guard/terminal-sanitize.js";
import { redactHighConfidenceSecrets } from "../../guard/secret-redact.js";
import { estimateSkillPromptTokens } from "../../mounts.js";

export interface ContextViewerItem {
  readonly id: string;
  readonly index: number;
  readonly label: string;
  readonly sublabel?: string;
  readonly estimatedTokens: number;
  readonly charCount: number;
  readonly detailText: string;
  readonly truncated: boolean;
}

const MAX_ITEM_DETAIL_CHARS = 32_000;
const IMAGE_BLOCK_TOKEN_ESTIMATE = 1_000;

function sanitizeDetailBody(raw: string): { text: string; truncated: boolean } {
  const redacted = redactHighConfidenceSecrets(raw).text;
  const sanitized = sanitizeTerminalMultilineText(redacted, { tabReplacement: "  " });
  if (sanitized.length <= MAX_ITEM_DETAIL_CHARS) {
    return { text: sanitized, truncated: false };
  }
  const omitted = sanitized.length - MAX_ITEM_DETAIL_CHARS;
  return {
    text: `${sanitized.slice(0, MAX_ITEM_DETAIL_CHARS)}\n\n… (${omitted.toLocaleString("en-US")} chars truncated in viewer)`,
    truncated: true,
  };
}

export function makeContextViewerItem(params: {
  id: string;
  index: number;
  label: string;
  sublabel?: string;
  rawText: string;
  extraTokens?: number;
}): ContextViewerItem {
  const safeLabel = sanitizeTerminalInlineText(params.label) || "(untitled)";
  const safeSublabel = params.sublabel ? sanitizeTerminalInlineText(params.sublabel) : undefined;
  const { text, truncated } = sanitizeDetailBody(params.rawText);
  const estimatedTokens = estimateSkillPromptTokens(params.rawText) + (params.extraTokens ?? 0);
  return {
    id: params.id,
    index: params.index,
    label: safeLabel,
    ...(safeSublabel ? { sublabel: safeSublabel } : {}),
    estimatedTokens,
    charCount: params.rawText.length,
    detailText: text,
    truncated,
  };
}

export function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function extractContentSummary(content: unknown): { text: string; imageCount: number } {
  if (typeof content === "string") return { text: content, imageCount: 0 };
  if (!Array.isArray(content)) return { text: "", imageCount: 0 };
  const parts: string[] = [];
  let imageCount = 0;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as { type?: unknown; text?: unknown; mimeType?: unknown; data?: unknown };
    if (b.type === "text" && typeof b.text === "string") {
      parts.push(b.text);
    } else if (b.type === "image") {
      imageCount += 1;
      const mime = typeof b.mimeType === "string" ? b.mimeType : "image";
      const chars = typeof b.data === "string" ? b.data.length : 0;
      parts.push(`[${mime}${chars > 0 ? ` · ${chars.toLocaleString("en-US")} b64 chars` : ""}]`);
    }
  }
  return { text: parts.join("\n"), imageCount };
}

function previewFirstLine(raw: string, maxChars = 64): string {
  const clean = sanitizeTerminalInlineText(redactHighConfidenceSecrets(raw).text);
  if (!clean) return "(empty)";
  return clean.length > maxChars ? `${clean.slice(0, maxChars - 1)}…` : clean;
}

interface ConversationBuckets {
  messageItems: ContextViewerItem[];
  thinkingItems: ContextViewerItem[];
  toolIoItems: ContextViewerItem[];
  summaryItems: ContextViewerItem[];
  turnNum: number;
}

function appendAssistantThinkingBlock(
  block: Record<string, unknown>,
  thinkParts: string[],
): number {
  const thinkingText = typeof block.thinking === "string" ? block.thinking : "";
  const sig = typeof block.thinkingSignature === "string" ? block.thinkingSignature : "";
  if (thinkingText) thinkParts.push(thinkingText);
  if (!sig) return 0;
  thinkParts.push(`[thinking signature · ${sig.length.toLocaleString("en-US")} chars]`);
  return estimateSkillPromptTokens(sig);
}

function appendAssistantToolCallBlock(
  block: Record<string, unknown>,
  toolIoItems: ContextViewerItem[],
): void {
  const name = typeof block.name === "string" ? block.name : "tool";
  const argJson = safeJsonStringify(block.arguments ?? {});
  toolIoItems.push(
    makeContextViewerItem({
      id: `tool-call-${toolIoItems.length}`,
      index: toolIoItems.length,
      label: `${name} call`,
      sublabel: previewFirstLine(argJson),
      rawText: argJson,
    }),
  );
}

function appendAssistantBlocks(msg: Record<string, unknown>, buckets: ConversationBuckets): void {
  const blocks = Array.isArray(msg.content) ? msg.content : [];
  const textParts: string[] = [];
  const thinkParts: string[] = [];
  let opaqueSignatureTokens = 0;

  for (const part of blocks) {
    if (!part || typeof part !== "object") continue;
    const b = part as Record<string, unknown>;
    if (b.type === "text" && typeof b.text === "string" && b.text.length > 0) textParts.push(b.text);
    else if (b.type === "thinking") opaqueSignatureTokens += appendAssistantThinkingBlock(b, thinkParts);
    else if (b.type === "toolCall") appendAssistantToolCallBlock(b, buckets.toolIoItems);
  }

  const labelNum = Math.max(1, buckets.turnNum);
  if (textParts.length > 0) {
    const joined = textParts.join("\n");
    buckets.messageItems.push(makeContextViewerItem({
      id: `msg-asst-${buckets.messageItems.length}`, index: buckets.messageItems.length,
      label: `Assistant #${labelNum}`, sublabel: previewFirstLine(joined), rawText: joined,
    }));
  }
  if (thinkParts.length > 0) {
    const joined = thinkParts.join("\n\n");
    buckets.thinkingItems.push(makeContextViewerItem({
      id: `think-${buckets.thinkingItems.length}`, index: buckets.thinkingItems.length,
      label: `Thinking #${labelNum}`, sublabel: previewFirstLine(joined), rawText: joined, extraTokens: opaqueSignatureTokens,
    }));
  }
}

function appendSimpleRoleMessage(role: string, msg: Record<string, unknown>, buckets: ConversationBuckets): void {
  if (role === "user") {
    buckets.turnNum += 1;
    const { text, imageCount } = extractContentSummary(msg.content);
    buckets.messageItems.push(
      makeContextViewerItem({
        id: `msg-user-${buckets.messageItems.length}`,
        index: buckets.messageItems.length,
        label: `User #${buckets.turnNum}`,
        sublabel: previewFirstLine(text),
        rawText: text,
        extraTokens: imageCount * IMAGE_BLOCK_TOKEN_ESTIMATE,
      }),
    );
    return;
  }
  if (role === "custom") {
    const customType = typeof msg.customType === "string" ? msg.customType : "custom";
    const { text, imageCount } = extractContentSummary(msg.content);
    buckets.messageItems.push(
      makeContextViewerItem({
        id: `msg-custom-${buckets.messageItems.length}`,
        index: buckets.messageItems.length,
        label: `Notice (${customType})`,
        sublabel: previewFirstLine(text),
        rawText: text,
        extraTokens: imageCount * IMAGE_BLOCK_TOKEN_ESTIMATE,
      }),
    );
    return;
  }
  if (role === "bashExecution") {
    if (msg.excludeFromContext === true) return;
    const command = typeof msg.command === "string" ? msg.command : "";
    const output = typeof msg.output === "string" ? msg.output : "";
    buckets.toolIoItems.push(
      makeContextViewerItem({
        id: `tool-bash-${buckets.toolIoItems.length}`,
        index: buckets.toolIoItems.length,
        label: "!bash",
        sublabel: previewFirstLine(command),
        rawText: `$ ${command}\n${output}`.trim(),
      }),
    );
  }
}

function appendResultOrSummaryMessage(role: string, msg: Record<string, unknown>, buckets: ConversationBuckets): void {
  if (role === "compactionSummary" || role === "branchSummary") {
    const summary = typeof msg.summary === "string" ? msg.summary : "";
    buckets.summaryItems.push(
      makeContextViewerItem({
        id: `sum-${buckets.summaryItems.length}`,
        index: buckets.summaryItems.length,
        label: role === "compactionSummary" ? "Compaction summary" : "Branch summary",
        sublabel: previewFirstLine(summary),
        rawText: summary,
      }),
    );
    return;
  }
  if (role === "toolResult") {
    const toolName = typeof msg.toolName === "string" ? msg.toolName : "tool";
    const isError = msg.isError === true;
    const { text, imageCount } = extractContentSummary(msg.content);
    buckets.toolIoItems.push(
      makeContextViewerItem({
        id: `tool-res-${buckets.toolIoItems.length}`,
        index: buckets.toolIoItems.length,
        label: `${toolName} result${isError ? " (error)" : ""}`,
        sublabel: previewFirstLine(text),
        rawText: text,
        extraTokens: imageCount * IMAGE_BLOCK_TOKEN_ESTIMATE,
      }),
    );
  }
}

export function extractConversationCategories(messages: readonly unknown[]): {
  messageItems: ContextViewerItem[];
  thinkingItems: ContextViewerItem[];
  toolIoItems: ContextViewerItem[];
  summaryItems: ContextViewerItem[];
} {
  const buckets: ConversationBuckets = {
    messageItems: [],
    thinkingItems: [],
    toolIoItems: [],
    summaryItems: [],
    turnNum: 0,
  };
  for (const raw of messages) {
    if (!raw || typeof raw !== "object") continue;
    const msg = raw as Record<string, unknown>;
    const role = typeof msg.role === "string" ? msg.role : "";
    if (!role || role === "system") continue;
    if (role === "assistant") appendAssistantBlocks(msg, buckets);
    else if (role === "user" || role === "custom" || role === "bashExecution") appendSimpleRoleMessage(role, msg, buckets);
    else appendResultOrSummaryMessage(role, msg, buckets);
  }
  return {
    messageItems: buckets.messageItems,
    thinkingItems: buckets.thinkingItems,
    toolIoItems: buckets.toolIoItems,
    summaryItems: buckets.summaryItems,
  };
}
