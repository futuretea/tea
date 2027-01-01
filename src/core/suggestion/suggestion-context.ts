import { sanitizeTerminalInlineText, sanitizeTerminalMultilineText } from "../guard/terminal-sanitize.js";
import { redactHighConfidenceSecrets } from "../guard/secret-redact.js";

export type PromptSuggestionMode = "main" | "btw";

export const PROMPT_SUGGESTION_SKILLS_TOP_K = 3;
export const PROMPT_SUGGESTION_SKILLS_MIN_SCORE = 3;
export const PROMPT_SUGGESTION_SKILLS_MAX_CHARS = 480;
export const PROMPT_SUGGESTION_SKILL_DESC_MAX_CHARS = 90;

const MAX_EDITED_PATHS = 5;
const MAX_SHELL_COMMANDS = 3;
const MAX_FAILED_TOOLS = 3;
const MAX_SUBAGENTS = 3;
const MAX_PATH_CHARS = 48;
const MAX_CMD_CHARS = 60;
const MAX_SESSION_STATE_CHARS = 600;

const ASCII_TOKEN_RE = /[a-z0-9]{2,}/g;
const CJK_RUN_RE = /[\u4e00-\u9fff]{2,}/g;
const READONLY_TOOLS = new Set(["read", "grep", "find", "ls", "web_search", "web_fetch", "read_referenced_session"]);
const SKILL_QUERY_STOPWORDS = new Set([
  "the", "and", "for", "with", "from", "this", "that", "into", "over", "only", "when", "then", "also",
  "code", "file", "files", "edit", "make", "help", "task", "work", "user", "info", "data", "item", "list",
  "text", "line", "more", "some", "have", "will", "been", "were", "done", "just", "fix", "bug", "add",
  "一下", "这个", "那个", "可以", "需要", "应该", "怎么", "什么", "如何", "使用", "进行", "通过", "支持",
  "提供", "相关", "内容", "代码", "文件", "问题", "处理", "当前", "已经", "完成", "直接", "继续", "我们",
  "帮我", "一个", "没有", "不要", "修改", "更新",
]);

export interface PromptSuggestionToolCallPart {
  readonly type: string;
  readonly id?: string;
  readonly name?: string;
  readonly arguments?: unknown;
  readonly text?: string;
}

export interface PromptSuggestionNestedCallLike {
  readonly name?: string;
  readonly arguments?: unknown;
  readonly status?: string;
}

export interface PromptSuggestionContextMessageLike {
  readonly role?: string;
  readonly content?: string | readonly PromptSuggestionToolCallPart[];
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly isError?: boolean;
  readonly stopReason?: string;
  readonly errorMessage?: string;
  readonly nestedCalls?: {
    readonly calls?: readonly PromptSuggestionNestedCallLike[];
  };
}

export interface PromptSuggestionContextEntryLike {
  readonly type?: string;
  readonly customType?: string;
  readonly message?: PromptSuggestionContextMessageLike;
  readonly summary?: string;
}

/**
 * Finds the single active compaction checkpoint entry in either Pi's
 * `buildContextEntries()` output (where the newest compaction sits at index 0
 * and any later compaction inside the kept range is superseded) or a raw
 * chronological `getBranch()` slice (where the latest compaction sits last).
 */
export function findActiveCompactionEntry<T extends PromptSuggestionContextEntryLike>(
  entries: readonly T[],
): { readonly entry: T; readonly index: number } | undefined {
  if (entries.length === 0) return undefined;
  if (entries[0]?.type === "compaction") return { entry: entries[0], index: 0 };
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i]?.type === "compaction") return { entry: entries[i]!, index: i };
  }
  return undefined;
}

export interface PromptSuggestionSkillInfo {
  readonly name: string;
  readonly description?: string;
}

export interface PromptSuggestionSessionState {
  readonly planPhase?: "idle" | "planning" | "reviewing" | "executing";
  readonly readonlyMode?: boolean;
  readonly lastGateBlocked?: boolean;
  readonly activeWorkflowRun?: boolean;
  readonly lastInvokedSkills?: readonly string[];
}

export interface LastTurnActionFootprint {
  readonly editedPaths: readonly string[];
  readonly shellCommands: readonly string[];
  readonly failedTools: readonly string[];
  readonly subagents: readonly string[];
  readonly readOnly: boolean;
}

interface RecordedToolCall {
  readonly id?: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
}

interface FootprintAccumulator {
  editedPaths: string[];
  shellCommands: string[];
  failedTools: string[];
  subagents: string[];
  sawNonReadOnly: boolean;
}

interface NormalizedSkill {
  readonly name: string;
  readonly desc: string;
  readonly idx: number;
}

export function sanitizeSuggestionText(raw: string): string {
  return sanitizeTerminalInlineText(raw, {
    newlineReplacement: "",
    tabReplacement: "",
    collapseWhitespace: false,
    trim: true,
  });
}

function sanitizeAndRedactField(raw: string, maxChars: number): string {
  const multiline = sanitizeTerminalMultilineText(raw);
  const redacted = redactHighConfidenceSecrets(multiline).text;
  const clean = sanitizeTerminalInlineText(redacted);
  const finalText = redactHighConfidenceSecrets(clean).text;
  if (finalText.length <= maxChars) return finalText;
  return `${finalText.slice(0, Math.max(1, maxChars - 1))}…`;
}

function pushUniqueBounded(target: string[], value: string, limit: number): boolean {
  if (!value || target.length >= limit || target.includes(value)) return false;
  target.push(value);
  return true;
}

function readArgsRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

function collectFinalTurnSlice(
  entries: readonly PromptSuggestionContextEntryLike[],
): readonly PromptSuggestionContextEntryLike[] {
  let start = 0;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry?.type === "message" && entry.message?.role === "user") {
      start = i + 1;
      break;
    }
  }
  return entries.slice(start);
}

interface RecordedNestedCall {
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly isError: boolean;
}

function extractRecordedNestedCalls(
  rawCalls: readonly PromptSuggestionNestedCallLike[] | undefined,
): RecordedNestedCall[] {
  if (!Array.isArray(rawCalls) || rawCalls.length === 0) return [];
  const nested: RecordedNestedCall[] = [];
  for (const item of rawCalls) {
    if (typeof item?.name !== "string" || !item.name.trim()) continue;
    nested.push({
      name: item.name.trim(),
      args: readArgsRecord(item.arguments),
      isError: item.status === "error",
    });
  }
  return nested;
}

function collectToolCallsAndErrors(slice: readonly PromptSuggestionContextEntryLike[]): {
  calls: RecordedToolCall[];
  errorById: Map<string, boolean>;
  nestedById: Map<string, RecordedNestedCall[]>;
} {
  const calls: RecordedToolCall[] = [];
  const errorById = new Map<string, boolean>();
  const nestedById = new Map<string, RecordedNestedCall[]>();
  for (const entry of slice) {
    if (entry?.type !== "message" || !entry.message) continue;
    const msg = entry.message;
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part?.type === "toolCall" && typeof part.name === "string" && part.name.trim()) {
          calls.push({
            id: typeof part.id === "string" ? part.id : undefined,
            name: part.name.trim(),
            args: readArgsRecord(part.arguments),
          });
        }
      }
    } else if (msg.role === "toolResult" && typeof msg.toolCallId === "string") {
      errorById.set(msg.toolCallId, Boolean(msg.isError));
      const nested = extractRecordedNestedCalls(msg.nestedCalls?.calls);
      if (nested.length > 0) nestedById.set(msg.toolCallId, nested);
    }
  }
  return { calls, errorById, nestedById };
}

function recordEditCall(call: RecordedToolCall, isError: boolean, acc: FootprintAccumulator): void {
  const rawPath =
    typeof call.args.path === "string"
      ? call.args.path
      : typeof call.args.file_path === "string"
        ? call.args.file_path
        : "";
  if (rawPath.trim()) pushUniqueBounded(acc.editedPaths, sanitizeAndRedactField(rawPath, MAX_PATH_CHARS), MAX_EDITED_PATHS);
  if (isError) pushUniqueBounded(acc.failedTools, sanitizeSuggestionText(call.name), MAX_FAILED_TOOLS);
}

function recordShellCall(call: RecordedToolCall, isError: boolean, acc: FootprintAccumulator): void {
  const rawCmd = typeof call.args.command === "string" ? call.args.command : "";
  const redactedCmd = redactHighConfidenceSecrets(sanitizeTerminalMultilineText(rawCmd)).text;
  const firstLine = redactedCmd.split(/\r?\n/u).find((line) => line.trim().length > 0) ?? "";
  const cleanCmd = sanitizeAndRedactField(firstLine, MAX_CMD_CHARS);
  const recorded = cleanCmd
    ? pushUniqueBounded(acc.shellCommands, `${cleanCmd} (${isError ? "failed" : "ok"})`, MAX_SHELL_COMMANDS)
    : false;
  if (isError && !recorded) {
    pushUniqueBounded(acc.failedTools, sanitizeSuggestionText(call.name), MAX_FAILED_TOOLS);
  }
}

function recordSubagentCall(call: RecordedToolCall, isError: boolean, acc: FootprintAccumulator): void {
  const agentArg = typeof call.args.agent === "string" ? call.args.agent.trim() : "";
  const role =
    call.name === "parallel_readonly_subagents"
      ? "parallel-readonly"
      : agentArg
        ? `@${sanitizeAndRedactField(agentArg, 24)}`
        : "@default";
  pushUniqueBounded(acc.subagents, role, MAX_SUBAGENTS);
  if (isError) pushUniqueBounded(acc.failedTools, sanitizeSuggestionText(call.name), MAX_FAILED_TOOLS);
}

function recordFootprintCall(call: RecordedToolCall, isError: boolean, acc: FootprintAccumulator): void {
  if (!READONLY_TOOLS.has(call.name)) acc.sawNonReadOnly = true;
  if (call.name === "write" || call.name === "edit") return recordEditCall(call, isError, acc);
  if (call.name === "bash" || call.name === "powershell") return recordShellCall(call, isError, acc);
  if (call.name === "subagent" || call.name === "parallel_readonly_subagents") return recordSubagentCall(call, isError, acc);
  if (isError) pushUniqueBounded(acc.failedTools, sanitizeSuggestionText(call.name), MAX_FAILED_TOOLS);
}

export function extractLastTurnActionFootprint(
  entries: readonly PromptSuggestionContextEntryLike[],
): LastTurnActionFootprint | undefined {
  const slice = collectFinalTurnSlice(entries);
  const { calls, errorById, nestedById } = collectToolCallsAndErrors(slice);
  if (calls.length === 0) return undefined;

  const acc: FootprintAccumulator = {
    editedPaths: [],
    shellCommands: [],
    failedTools: [],
    subagents: [],
    sawNonReadOnly: false,
  };
  for (const call of calls) {
    const isError = call.id ? Boolean(errorById.get(call.id)) : false;
    const nested = call.name === "codemode" && call.id ? nestedById.get(call.id) : undefined;
    if (nested && nested.length > 0) {
      let anyNestedErr = false;
      for (const sub of nested) {
        if (sub.isError) anyNestedErr = true;
        recordFootprintCall({ name: sub.name, args: sub.args }, sub.isError, acc);
      }
      if (isError && !anyNestedErr) {
        pushUniqueBounded(acc.failedTools, sanitizeSuggestionText(call.name), MAX_FAILED_TOOLS);
      }
      continue;
    }
    recordFootprintCall(call, isError, acc);
  }

  return {
    editedPaths: acc.editedPaths,
    shellCommands: acc.shellCommands,
    failedTools: acc.failedTools,
    subagents: acc.subagents,
    readOnly: !acc.sawNonReadOnly,
  };
}

function formatPlanPhaseLine(phase: PromptSuggestionSessionState["planPhase"]): string | undefined {
  if (phase === "planning") return "- plan_phase: planning (workspace is read-only; editing managed plan only)";
  if (phase === "reviewing") {
    return "- plan_phase: reviewing (workspace is read-only pending approval; prefer /plan approve or revision feedback)";
  }
  if (phase === "executing") return "- plan_phase: executing (approved plan in progress)";
  return undefined;
}

function collectSessionStateLines(sessionState: PromptSuggestionSessionState | undefined): string[] {
  if (!sessionState) return [];
  const lines: string[] = [];
  const planLine = formatPlanPhaseLine(sessionState.planPhase);
  if (planLine) lines.push(planLine);
  if (sessionState.readonlyMode) {
    lines.push("- readonly_mode: on (workspace edits are blocked; prefer read-only actions or /readonly off)");
  }
  if (sessionState.lastGateBlocked) {
    lines.push("- last_gate: blocked (settlement gate failed; fix failures or inspect via /gate)");
  }
  if (sessionState.activeWorkflowRun) {
    lines.push("- workflow: active run tracked (/wf)");
  }
  const cleanSkills = (sessionState.lastInvokedSkills ?? [])
    .map((s) => sanitizeSuggestionText(s).replace(/\s+/g, ""))
    .filter(Boolean)
    .slice(0, 3);
  if (cleanSkills.length > 0) lines.push(`- last_skill: ${cleanSkills.join(", ")}`);
  return lines;
}

function collectFootprintLines(footprint: LastTurnActionFootprint | undefined): string[] {
  if (!footprint) return [];
  const lines: string[] = [];
  if (footprint.editedPaths.length > 0) lines.push(`- edited_files: ${footprint.editedPaths.join(", ")}`);
  if (footprint.shellCommands.length > 0) lines.push(`- shell: ${footprint.shellCommands.join("; ")}`);
  if (footprint.failedTools.length > 0) lines.push(`- failed_tools: ${footprint.failedTools.join(", ")}`);
  if (footprint.subagents.length > 0) lines.push(`- subagents: ${footprint.subagents.join(", ")}`);
  if (footprint.readOnly && lines.length === 0) lines.push("- last_turn_tools: read-only inspection");
  return lines;
}

export function formatSessionStateBlock(
  sessionState: PromptSuggestionSessionState | undefined,
  footprint: LastTurnActionFootprint | undefined,
): string {
  const lines = [...collectSessionStateLines(sessionState), ...collectFootprintLines(footprint)];
  if (lines.length === 0) return "";
  const bounded: string[] = [];
  let total = 0;
  for (const line of lines) {
    if (total + line.length + 1 > MAX_SESSION_STATE_CHARS) break;
    bounded.push(line);
    total += line.length + 1;
  }
  return bounded.length > 0 ? `<session_state>\n${bounded.join("\n")}\n</session_state>` : "";
}

function tokenizeQuery(text: string): Set<string> {
  const tokens = new Set<string>();
  const lower = text.toLowerCase();
  for (const match of lower.matchAll(ASCII_TOKEN_RE)) {
    if (!SKILL_QUERY_STOPWORDS.has(match[0])) tokens.add(match[0]);
  }
  for (const match of lower.matchAll(CJK_RUN_RE)) {
    const run = match[0];
    for (let i = 0; i <= run.length - 2; i += 1) {
      const gram = run.slice(i, i + 2);
      if (!SKILL_QUERY_STOPWORDS.has(gram)) tokens.add(gram);
    }
  }
  return tokens;
}

function matchesExactSkillName(queryLower: string, lowerName: string): boolean {
  if (queryLower.includes(`/skill:${lowerName}`)) return true;
  if (lowerName.length < 3 || SKILL_QUERY_STOPWORDS.has(lowerName)) return false;
  const escaped = lowerName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, "u").test(queryLower);
}

function scoreSkill(
  skill: NormalizedSkill,
  queryLower: string,
  queryTokens: ReadonlySet<string>,
  lastSkills: ReadonlySet<string>,
): number {
  let score = 0;
  const lowerName = skill.name.toLowerCase();
  if (matchesExactSkillName(queryLower, lowerName)) score += 6;
  for (const seg of lowerName.split(/[-_/:]+/u)) {
    if (seg.length >= 3 && !SKILL_QUERY_STOPWORDS.has(seg) && queryTokens.has(seg)) score += 3;
  }
  if (skill.desc) {
    let descHits = 0;
    for (const token of tokenizeQuery(skill.desc)) {
      if (queryTokens.has(token)) {
        descHits += 1;
        if (descHits >= 4) break;
      }
    }
    score += descHits;
  }
  if (lastSkills.has(skill.name)) score -= 3;
  return score;
}

function normalizeAndDedupeSkills(skills: readonly PromptSuggestionSkillInfo[]): NormalizedSkill[] {
  const deduped: NormalizedSkill[] = [];
  const seen = new Set<string>();
  for (const skill of skills) {
    const name = sanitizeSuggestionText(skill.name).replace(/\s+/g, "");
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const rawDesc = skill.description ? sanitizeSuggestionText(skill.description.replace(/\s+/g, " ")) : "";
    const desc =
      rawDesc.length > PROMPT_SUGGESTION_SKILL_DESC_MAX_CHARS
        ? `${rawDesc.slice(0, PROMPT_SUGGESTION_SKILL_DESC_MAX_CHARS - 1)}…`
        : rawDesc;
    deduped.push({ name, desc, idx: deduped.length });
  }
  return deduped;
}

export function rankSkillsForSuggestion(
  skills: readonly PromptSuggestionSkillInfo[] | undefined,
  queryText: string,
  options?: { readonly lastInvokedSkills?: readonly string[] },
): string {
  if (!skills || skills.length === 0) return "";
  const deduped = normalizeAndDedupeSkills(skills);
  if (deduped.length === 0) return "";
  const trimmedQuery = queryText.trim();
  if (!trimmedQuery) return "";

  const queryLower = trimmedQuery.toLowerCase();
  const queryTokens = tokenizeQuery(trimmedQuery);
  const lastSkills = new Set(options?.lastInvokedSkills ?? []);
  const ordered = deduped
    .map((item) => ({ item, score: scoreSkill(item, queryLower, queryTokens, lastSkills) }))
    .filter((entry) => entry.score >= PROMPT_SUGGESTION_SKILLS_MIN_SCORE)
    .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.item.idx - b.item.idx))
    .slice(0, PROMPT_SUGGESTION_SKILLS_TOP_K)
    .map((entry) => entry.item);

  if (ordered.length === 0) return "";

  const lines: string[] = [];
  let totalChars = 0;
  for (const item of ordered) {
    const line = item.desc ? `- /skill:${item.name}: ${item.desc}` : `- /skill:${item.name}`;
    if (totalChars + line.length + 1 > PROMPT_SUGGESTION_SKILLS_MAX_CHARS) break;
    lines.push(line);
    totalChars += line.length + 1;
  }
  return lines.length > 0 ? `<available_skills>\n${lines.join("\n")}\n</available_skills>` : "";
}
