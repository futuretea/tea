export const MAX_ANNOUNCED_CONTINUES = 2;
export const ANNOUNCED_NEXT_STEP_MESSAGE_TYPE = "tea-announced-next-step-nudge";

export const ANNOUNCED_NEXT_STEP_NUDGE =
  "Your previous message ended by announcing your next step, but you made no tool call so that step never ran. Carry it out now with your tools; if there is nothing left to do, say so in one sentence.";

const CN_ACT_RE =
  /^(?:我(?:这就|马上|立刻|立即|现在|先|来|去|开始|接着|继续)(?:去|来|先|开始|动手)?(?:查|看|读|搜|找|跑|测|修|改|检查|核对|排查|分析|确认|运行|打开|试|处理|定位|验证|读取|执行|查看)|让我(?:先|来|去|马上|立刻|立即|这就)?(?:查|看|读|搜|找|跑|测|修|改|检查|核对|排查|分析|确认|运行|打开|试|处理|定位|验证|读取|执行|查看)|(?:这就|马上|立刻|立即)(?:去|来|开始|动手|处理|查|看|跑|修|改|检查|排查)|我正在(?:查|看|读|跑|修|改|检|搜|拉|执|排|测|核|调)|稍等)/;

const EN_ACT_RE =
  /^(?:let me|let's|i'll|i will|i'm going to|i am going to|going to)(?: now| first| go| quickly)? (?:check|look|run|start|begin|investigate|fix|update|read|search|open|try|take|dig|inspect|review|test|write|create|add|implement|find|see|explore|examine|debug|verify|edit|modify|change|install|build|make|go|do|get|pull|fetch|analy[sz]e)\b/;

const COLON_ACTION_CUE_RE =
  /(?:我|让我|这就|马上|立刻|立即|接下来|下面|let me|let's|i'll|i will|i'm going to|i am going to|going to)/i;

const USER_PROMPT_OR_LIST_RE =
  /请提供|请确认|告诉我|请选择|请补充|如下|以下|please share|please provide|please confirm|tell me|let me know|here (?:is|are)|below (?:is|are)/i;

const SIGN_OFF_PHRASES = [
  "先到这",
  "先这样",
  "先停",
  "盯着",
  "关注",
  "留意",
  "等你",
  "等您",
  "让我知道",
  "standing by",
  "let me know",
];

const CONDITIONAL_OR_DEFERRAL_RE =
  /如果|要是|的话|是否|要不要|确认后|批准后|同意后|准备好后|后续|下一轮|\bif\b|\bwhether\b|\bwould you\b|\bshould i\b|\bwant me\b|\bonce you\b|\bwhenever\b|\bafter you\b|\bnext pr\b|\bfollow-up\b/i;

const COMPLETED_NARRATION_RE =
  /修复了|完成了|找到了|发现了|改好了|解决了|结束了|搞定了|运行完成|已经完成|already\s+(?:fixed|done|updated|checked|completed)|found the root cause/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractVisibleAssistantText(message: Record<string, unknown>): { text: string; hasToolCalls: boolean } {
  const content = message.content;
  if (typeof content === "string") return { text: content, hasToolCalls: false };
  if (!Array.isArray(content)) return { text: "", hasToolCalls: false };
  const parts: string[] = [];
  let hasToolCalls = false;
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === "toolCall") {
      hasToolCalls = true;
    } else if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return { text: parts.join("\n"), hasToolCalls };
}

export function extractAssistantVisibleText(message: unknown): string {
  if (!isRecord(message) || message.role !== "assistant") return "";
  return extractVisibleAssistantText(message).text;
}

function extractLastSentence(text: string): string {
  const body = text.replace(/[\s。．.!！…~～:：]+$/u, "");
  let cut = -1;
  for (const sep of ["\n", "。", "！", "!", "？", "?", ". "]) {
    const idx = body.lastIndexOf(sep);
    if (idx >= 0) cut = Math.max(cut, idx + sep.length - 1);
  }
  return body.slice(cut + 1).trim().toLowerCase();
}

function endsWithCodeFence(rawText: string): boolean {
  const trimmed = rawText.trimEnd();
  const lastLine = trimmed.slice(trimmed.lastIndexOf("\n") + 1).trim();
  return /^(`{3,}|~{3,})$/.test(lastLine);
}

function isExcludedSentence(sentence: string): boolean {
  return (
    !sentence ||
    CONDITIONAL_OR_DEFERRAL_RE.test(sentence) ||
    COMPLETED_NARRATION_RE.test(sentence) ||
    SIGN_OFF_PHRASES.some((s) => sentence.includes(s))
  );
}

function isActionTrailingColon(rawTrimmedEnd: string, sentence: string): boolean {
  if (!rawTrimmedEnd.endsWith(":") && !rawTrimmedEnd.endsWith("：")) return false;
  const lastLine = rawTrimmedEnd.slice(rawTrimmedEnd.lastIndexOf("\n") + 1).trim();
  if (/^#{1,6}\s+/.test(lastLine) || /^\*\*[^*]+[:：]\*\*$/.test(lastLine)) return false;
  if (USER_PROMPT_OR_LIST_RE.test(sentence)) return false;
  return COLON_ACTION_CUE_RE.test(sentence);
}

function matchesAnnouncementClause(sentence: string): boolean {
  const clauses = sentence
    .split(/[，,；;]/u)
    .map((c) => c.replace(/^[\s*_`>#-]+/u, "").trim())
    .filter(Boolean);
  for (let i = 0; i < clauses.length; i += 1) {
    const clause = clauses[i]!;
    // Skip past-tense narration clauses (e.g. "我先看了日志，然后...")
    if (/[了过]$/.test(clause) || /先[^，,；;]{1,6}了/.test(clause)) continue;
    if (CN_ACT_RE.test(clause) || EN_ACT_RE.test(clause)) return true;
  }
  return false;
}

/**
 * Returns true when an assistant message stopped (`stopReason === "stop"`) with zero tool
 * calls immediately after announcing its next action (CN/EN), excluding questions,
 * conditional offers/deferrals, completed narration, sign-offs, and code-block endings.
 */
export function isAnnouncedNextStepStop(message: unknown): boolean {
  if (!isRecord(message) || message.role !== "assistant" || message.stopReason !== "stop") return false;
  const { text: rawText, hasToolCalls } = extractVisibleAssistantText(message);
  if (hasToolCalls || !rawText.trim() || endsWithCodeFence(rawText)) return false;

  const rawTrimmedEnd = rawText.trimEnd();
  if (rawTrimmedEnd.endsWith("?") || rawTrimmedEnd.endsWith("？")) return false;

  const text = rawTrimmedEnd.replace(/[\s*_`]+$/u, "");
  if (!text || text.endsWith("?") || text.endsWith("？")) return false;

  const sentence = extractLastSentence(text);
  if (isExcludedSentence(sentence)) return false;
  if (isActionTrailingColon(rawTrimmedEnd, sentence)) return true;
  return matchesAnnouncementClause(sentence);
}
