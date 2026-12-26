export type AssistantTextPhase = "commentary" | "final_answer";

export interface ClassifiedAssistantText {
  readonly allText: string;
  readonly finalAnswerText?: string;
  readonly commentaryText?: string;
  readonly unphasedText?: string;
  readonly hasToolCalls: boolean;
  readonly hasExplicitFinalAnswer: boolean;
  readonly isCommentaryOnly: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parses OpenAI Responses `phase` encoded by `@earendil-works/pi-ai` in
 * `TextContent.textSignature` (`{"v":1,"id":"...","phase":"commentary"|"final_answer"}`).
 */
export function parseTextSignaturePhase(signature: unknown): AssistantTextPhase | undefined {
  if (typeof signature !== "string" || !signature.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(signature) as { v?: unknown; phase?: unknown };
    if (parsed?.v !== 1) return undefined;
    if (parsed.phase === "commentary" || parsed.phase === "final_answer") {
      return parsed.phase;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

interface ContentBuckets {
  readonly allParts: string[];
  readonly finalParts: string[];
  readonly commentaryParts: string[];
  readonly unphasedParts: string[];
  hasToolCalls: boolean;
}

const EMPTY_CLASSIFIED: ClassifiedAssistantText = {
  allText: "",
  hasToolCalls: false,
  hasExplicitFinalAnswer: false,
  isCommentaryOnly: false,
};

function recordAssistantBlock(block: unknown, buckets: ContentBuckets): void {
  if (!isRecord(block)) return;
  if (block.type === "toolCall") {
    buckets.hasToolCalls = true;
    return;
  }
  if (block.type !== "text" || typeof block.text !== "string") return;
  buckets.allParts.push(block.text);
  if (!block.text.trim()) return;
  const phase = parseTextSignaturePhase(block.textSignature);
  if (phase === "final_answer") buckets.finalParts.push(block.text);
  else if (phase === "commentary") buckets.commentaryParts.push(block.text);
  else buckets.unphasedParts.push(block.text);
}

function joinNonEmpty(parts: readonly string[]): string | undefined {
  return parts.length > 0 ? parts.join("\n").trim() : undefined;
}

export function classifyAssistantMessageText(message: unknown): ClassifiedAssistantText {
  if (!isRecord(message)) return EMPTY_CLASSIFIED;
  const content = message.content;
  if (typeof content === "string") {
    const trimmed = content.trim();
    return { ...EMPTY_CLASSIFIED, allText: content, ...(trimmed ? { unphasedText: trimmed } : {}) };
  }
  if (!Array.isArray(content)) return EMPTY_CLASSIFIED;

  const buckets: ContentBuckets = {
    allParts: [],
    finalParts: [],
    commentaryParts: [],
    unphasedParts: [],
    hasToolCalls: false,
  };
  for (const block of content) recordAssistantBlock(block, buckets);

  const finalAnswerText = joinNonEmpty(buckets.finalParts);
  const commentaryText = joinNonEmpty(buckets.commentaryParts);
  const unphasedText = joinNonEmpty(buckets.unphasedParts);
  const hasExplicitFinalAnswer = Boolean(finalAnswerText);
  const isCommentaryOnly =
    !buckets.hasToolCalls && Boolean(commentaryText) && !hasExplicitFinalAnswer && !unphasedText;

  return {
    allText: buckets.allParts.join("\n"),
    ...(finalAnswerText ? { finalAnswerText } : {}),
    ...(commentaryText ? { commentaryText } : {}),
    ...(unphasedText ? { unphasedText } : {}),
    hasToolCalls: buckets.hasToolCalls,
    hasExplicitFinalAnswer,
    isCommentaryOnly,
  };
}
