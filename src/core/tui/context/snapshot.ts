import type {
  BuildSystemPromptOptions,
  ToolInfo,
} from "@earendil-works/pi-coding-agent";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import type { ShakeCacheImpact, ShakePlan } from "../../guard/shake/types.js";
import {
  type ContextViewerItem,
  extractConversationCategories,
  makeContextViewerItem,
  safeJsonStringify,
} from "./snapshot-messages.js";
import { type SessionUsageAnalytics, analyzeSessionUsage } from "./usage-analytics.js";

export type { ContextViewerItem, SessionUsageAnalytics };

export type ContextCategoryId =
  | "system_prompt"
  | "instruction_files"
  | "skills"
  | "tools"
  | "messages"
  | "thinking"
  | "tool_io"
  | "summaries";

export interface ContextViewerCategory {
  readonly id: ContextCategoryId;
  readonly label: string;
  readonly estimatedTokens: number;
  readonly items: readonly ContextViewerItem[];
}

export interface ContextSnapshotUsage {
  readonly tokens: number | null;
  readonly contextWindow: number;
  readonly percent: number | null;
}

export interface ContextViewerShakeSnapshot {
  readonly plan: ShakePlan;
  readonly cacheImpact: ShakeCacheImpact;
  readonly activeDeltaCount: number;
  readonly cumulativeFreedTokens: number;
  readonly latestDeltaId?: string;
}

export interface ContextViewerSnapshot {
  readonly modelLabel: string;
  readonly usage?: ContextSnapshotUsage;
  readonly estimatedTotalTokens: number;
  readonly activeToolCount: number;
  readonly inactiveToolCount: number;
  readonly categories: readonly ContextViewerCategory[];
  readonly sessionUsage?: SessionUsageAnalytics;
  readonly shake?: ContextViewerShakeSnapshot;
}

export interface ContextSnapshotInput {
  readonly modelLabel?: string;
  readonly usage?: ContextSnapshotUsage;
  readonly systemPromptText?: string;
  readonly systemPromptOptions?: BuildSystemPromptOptions;
  readonly activeToolNames?: readonly string[];
  readonly allTools?: readonly ToolInfo[];
  readonly sessionMessages?: readonly unknown[];
  readonly sessionEntries?: ReadonlyArray<unknown>;
  readonly sessionUsage?: SessionUsageAnalytics;
  readonly shake?: ContextViewerShakeSnapshot;
}

const PROJECT_INSTR_RE = /<project_instructions\s+path="([^"]*)">\n?([\s\S]*?)\n?<\/project_instructions>/g;
const SKILL_TAG_RE = /<skill>\s*([\s\S]*?)\s*<\/skill>/g;
const SKILL_NAME_RE = /<name>([\s\S]*?)<\/name>/;
const SKILL_LOC_RE = /<location>([\s\S]*?)<\/location>/;
const TOP_SECTION_RE = /^<([a-z][a-z0-9_-]*)>\n([\s\S]*?)\n<\/\1>(?:\n|$)/gm;

function shortenPathLabel(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, "/");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length <= 3) return normalized;
  return `…/${parts.slice(-3).join("/")}`;
}

interface ResolvedPromptState {
  readonly sections?: Record<string, string>;
  readonly opaqueContent?: string;
}

function mergeSectionPatch(target: Record<string, string>, patch: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete target[k];
    else if (typeof v === "string") target[k] = v;
  }
}

function replaySystemSectionsFromMessages(messages: readonly unknown[]): ResolvedPromptState | null {
  let mergedSections: Record<string, string> | undefined;
  let opaqueContent: string | undefined;

  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    const rec = msg as { role?: unknown; sections?: unknown; content?: unknown };
    if (rec.role !== "system") continue;
    if (rec.sections && typeof rec.sections === "object" && !Array.isArray(rec.sections)) {
      mergedSections ??= {};
      mergeSectionPatch(mergedSections, rec.sections as Record<string, unknown>);
      opaqueContent = undefined;
    } else if (typeof rec.content === "string" && rec.content.length > 0) {
      mergedSections = undefined;
      opaqueContent = rec.content;
    }
  }

  if (mergedSections && Object.keys(mergedSections).length > 0) return { sections: mergedSections };
  return opaqueContent ? { opaqueContent } : null;
}

function parseSectionsFromPromptText(promptText: string): Record<string, string> | null {
  const sections: Record<string, string> = {};
  TOP_SECTION_RE.lastIndex = 0;
  let firstTagIndex = -1;
  let match: RegExpExecArray | null;
  while ((match = TOP_SECTION_RE.exec(promptText)) !== null) {
    if (firstTagIndex < 0) firstTagIndex = match.index;
    const name = match[1];
    if (name && name !== "preamble") sections[name] = match[0].trimEnd();
  }
  if (firstTagIndex < 0) return null;
  const preamble = promptText.slice(0, firstTagIndex).trim();
  if (preamble) sections.preamble = preamble;
  return Object.keys(sections).length > 0 ? sections : null;
}

function buildFallbackSectionsFromOptions(options: BuildSystemPromptOptions): Record<string, string> {
  const sections: Record<string, string> = {
    preamble: options.customPrompt?.trim() || "(default system preamble)",
  };
  if (options.appendSystemPrompt?.trim()) {
    sections.addendum = `<addendum>\n${options.appendSystemPrompt.trim()}\n</addendum>`;
  }
  if (options.contextFiles?.length) {
    const blocks = options.contextFiles.map((f) => `<project_instructions path="${f.path}">\n${f.content}\n</project_instructions>`);
    sections.project_context = `<project_context>\n${blocks.join("\n\n")}\n</project_context>`;
  }
  if (options.skills?.length) {
    const visibleSkills = options.skills.filter((s) => !s.disableModelInvocation);
    if (visibleSkills.length > 0) {
      const blocks = visibleSkills.map((s) => `<skill>\n  <name>${s.name}</name>\n  <description>${s.description}</description>\n  <location>${s.filePath}</location>\n</skill>`);
      sections.skills = `<skills>\n<available_skills>\n${blocks.join("\n")}\n</available_skills>\n</skills>`;
    }
  }
  for (const [name, content] of Object.entries(options.sections ?? {})) {
    if (content && name !== "preamble") sections[name] = `<${name}>\n${content}\n</${name}>`;
  }
  return sections;
}

function resolveEffectiveSystemPrompt(input: ContextSnapshotInput): ResolvedPromptState {
  const replayed = replaySystemSectionsFromMessages(input.sessionMessages ?? []);
  if (replayed) return replayed;
  if (input.systemPromptOptions && typeof input.systemPromptOptions.forceSystemPrompt === "string") {
    return { opaqueContent: input.systemPromptOptions.forceSystemPrompt };
  }
  const raw = input.systemPromptText ?? "";
  if (raw) {
    const parsed = parseSectionsFromPromptText(raw);
    if (parsed) return { sections: parsed };
  }
  if (input.systemPromptOptions) return { sections: buildFallbackSectionsFromOptions(input.systemPromptOptions) };
  return raw ? { opaqueContent: raw } : {};
}

function parseInstructionFilesFromSection(
  projectContextSection: string | undefined,
  fallbackFiles: ReadonlyArray<{ path: string; content: string }> | undefined,
): ContextViewerItem[] {
  const items: ContextViewerItem[] = [];
  if (projectContextSection) {
    PROJECT_INSTR_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = PROJECT_INSTR_RE.exec(projectContextSection)) !== null) {
      const filePath = match[1] ?? "";
      const base = filePath.replace(/\\/g, "/").split("/").pop() || filePath || "instructions.md";
      items.push(makeContextViewerItem({ id: `instr-${items.length}`, index: items.length, label: base, sublabel: shortenPathLabel(filePath), rawText: match[0] }));
      if (match[0].length === 0) break;
    }
  }
  if (items.length === 0 && fallbackFiles?.length) {
    for (const file of fallbackFiles) {
      const base = file.path.replace(/\\/g, "/").split("/").pop() || file.path;
      items.push(makeContextViewerItem({
        id: `instr-${items.length}`, index: items.length, label: base, sublabel: shortenPathLabel(file.path),
        rawText: `<project_instructions path="${file.path}">\n${file.content}\n</project_instructions>`,
      }));
    }
  }
  return items;
}

function parseSkillsFromSection(
  skillsSection: string | undefined,
  fallbackSkills: ReadonlyArray<{ name: string; description: string; filePath: string }> | undefined,
): ContextViewerItem[] {
  const items: ContextViewerItem[] = [];
  if (skillsSection) {
    SKILL_TAG_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = SKILL_TAG_RE.exec(skillsSection)) !== null) {
      const inner = match[1] ?? "";
      const name = SKILL_NAME_RE.exec(inner)?.[1]?.trim() || `skill-${items.length + 1}`;
      const loc = SKILL_LOC_RE.exec(inner)?.[1]?.trim();
      items.push(makeContextViewerItem({ id: `skill-${items.length}`, index: items.length, label: name, sublabel: loc ? shortenPathLabel(loc) : undefined, rawText: match[0] }));
    }
  }
  if (items.length === 0 && fallbackSkills?.length) {
    for (const skill of fallbackSkills) {
      items.push(makeContextViewerItem({
        id: `skill-${items.length}`, index: items.length, label: skill.name, sublabel: shortenPathLabel(skill.filePath),
        rawText: `<skill>\n  <name>${skill.name}</name>\n  <description>${skill.description}</description>\n  <location>${skill.filePath}</location>\n</skill>`,
      }));
    }
  }
  return items;
}

function extractPromptCategories(
  promptState: ResolvedPromptState,
): { systemItems: ContextViewerItem[]; instructionItems: ContextViewerItem[]; skillItems: ContextViewerItem[] } {
  if (promptState.opaqueContent !== undefined) {
    const systemItems = promptState.opaqueContent
      ? [makeContextViewerItem({ id: "sys-opaque", index: 0, label: "System prompt (unstructured)", rawText: promptState.opaqueContent })]
      : [];
    return { systemItems, instructionItems: [], skillItems: [] };
  }

  const sections = promptState.sections ?? {};
  const instructionItems = parseInstructionFilesFromSection(sections.project_context, undefined);
  const skillItems = parseSkillsFromSection(sections.skills, undefined);

  const systemItems: ContextViewerItem[] = [];
  for (const [name, content] of Object.entries(sections)) {
    if (!content) continue;
    if (name === "project_context" && instructionItems.length > 0) continue;
    if (name === "skills" && skillItems.length > 0) continue;
    systemItems.push(makeContextViewerItem({
      id: `sys-${name}`, index: systemItems.length, label: name === "preamble" ? "preamble" : `<${name}>`, rawText: content,
    }));
  }
  return { systemItems, instructionItems, skillItems };
}

function extractToolItems(input: ContextSnapshotInput): { items: ContextViewerItem[]; activeCount: number; inactiveCount: number } {
  const allTools = input.allTools ?? [];
  const hiddenSet = new Set(input.systemPromptOptions?.hiddenTools ?? []);
  const activeSet = new Set(
    (input.activeToolNames ?? input.systemPromptOptions?.selectedTools ?? allTools.map((t) => t.name)).filter((name) => !hiddenSet.has(name)),
  );
  const byName = new Map(allTools.map((t) => [t.name, t]));
  const items: ContextViewerItem[] = [];

  for (const name of activeSet) {
    const info = byName.get(name);
    const schemaPayload = info
      ? safeJsonStringify({ name: info.name, description: info.description, parameters: info.parameters, ...(info.outputSchema ? { outputSchema: info.outputSchema } : {}) })
      : JSON.stringify({ name });
    items.push(makeContextViewerItem({
      id: `tool-${name}`, index: items.length, label: name, sublabel: info?.sourceInfo?.source ? `${info.sourceInfo.source}` : undefined, rawText: schemaPayload,
    }));
  }

  return { items, activeCount: items.length, inactiveCount: Math.max(0, allTools.length - items.length) };
}

function sumCategoryTokens(items: readonly ContextViewerItem[]): number {
  let total = 0;
  for (const item of items) total += item.estimatedTokens;
  return total;
}

export function buildContextViewerSnapshot(input: ContextSnapshotInput): ContextViewerSnapshot {
  const promptState = resolveEffectiveSystemPrompt(input);
  const { systemItems, instructionItems, skillItems } = extractPromptCategories(promptState);
  const tools = extractToolItems(input);
  const conv = extractConversationCategories(input.sessionMessages ?? []);

  const categories: ContextViewerCategory[] = [
    { id: "system_prompt", label: "System Prompt", estimatedTokens: sumCategoryTokens(systemItems), items: systemItems },
    { id: "instruction_files", label: "Instruction Files", estimatedTokens: sumCategoryTokens(instructionItems), items: instructionItems },
    { id: "skills", label: "Skills", estimatedTokens: sumCategoryTokens(skillItems), items: skillItems },
    { id: "tools", label: "Tools", estimatedTokens: sumCategoryTokens(tools.items), items: tools.items },
    { id: "messages", label: "Messages", estimatedTokens: sumCategoryTokens(conv.messageItems), items: conv.messageItems },
    { id: "thinking", label: "Thinking", estimatedTokens: sumCategoryTokens(conv.thinkingItems), items: conv.thinkingItems },
    { id: "tool_io", label: "Tool Calls & Outputs", estimatedTokens: sumCategoryTokens(conv.toolIoItems), items: conv.toolIoItems },
    ...(conv.summaryItems.length > 0
      ? [{ id: "summaries" as const, label: "Summaries", estimatedTokens: sumCategoryTokens(conv.summaryItems), items: conv.summaryItems }]
      : []),
  ];

  const estimatedTotalTokens = categories.reduce((acc, cat) => acc + cat.estimatedTokens, 0);
  const modelLabel = sanitizeTerminalInlineText(input.modelLabel ?? "") || "(no model)";
  const sessionUsage = input.sessionUsage ?? (input.sessionEntries ? analyzeSessionUsage(input.sessionEntries) : undefined);
  return {
    modelLabel,
    ...(input.usage ? { usage: input.usage } : {}),
    estimatedTotalTokens,
    activeToolCount: tools.activeCount,
    inactiveToolCount: tools.inactiveCount,
    categories,
    ...(sessionUsage ? { sessionUsage } : {}),
    ...(input.shake ? { shake: input.shake } : {}),
  };
}

export function formatContextSnapshotPlainText(snapshot: ContextViewerSnapshot): string {
  const usageLine =
    snapshot.usage && snapshot.usage.tokens !== null && snapshot.usage.contextWindow > 0
      ? `${snapshot.usage.tokens.toLocaleString("en-US")} / ${snapshot.usage.contextWindow.toLocaleString("en-US")} tokens (${(snapshot.usage.percent ?? (snapshot.usage.tokens / snapshot.usage.contextWindow) * 100).toFixed(1)}%)`
      : `~${snapshot.estimatedTotalTokens.toLocaleString("en-US")} estimated tokens`;
  const denom = Math.max(1, snapshot.estimatedTotalTokens);
  const rows = snapshot.categories.map((cat) => {
    const pct = ((cat.estimatedTokens / denom) * 100).toFixed(1);
    return `- ${cat.label} (${cat.items.length}): ~${cat.estimatedTokens.toLocaleString("en-US")} tok (${pct}%)`;
  });
  const toolNote =
    snapshot.inactiveToolCount > 0
      ? `Active tools: ${snapshot.activeToolCount} (${snapshot.inactiveToolCount} inactive/deferred)`
      : `Active tools: ${snapshot.activeToolCount}`;
  const lines = [
    `[context] ${snapshot.modelLabel} · ${usageLine}`,
    toolNote,
    ...rows,
  ];
  const su = snapshot.sessionUsage;
  if (su && su.totals.totalTokens > 0) {
    const hitPart =
      su.cumulativeCacheHitRate !== undefined
        ? ` · cache ${su.cumulativeCacheHitRate.toFixed(1)}%${su.steadyCacheHitRate !== undefined ? ` (steady ${su.steadyCacheHitRate.toFixed(1)}%)` : ""}`
        : "";
    const costPart = su.totals.cost > 0 ? ` · $${su.totals.cost.toFixed(4)}` : "";
    const splitPart =
      su.totals.cost > 0 && (su.subagentRequests > 0 || su.auxiliaryRequests > 0)
        ? ` [main $${su.mainTotals.cost.toFixed(4)}, subagents $${su.subagentTotals.cost.toFixed(4)}, auxiliary $${su.auxiliaryTotals.cost.toFixed(4)}]`
        : "";
    lines.push(
      `Session usage: ${su.totals.totalTokens.toLocaleString("en-US")} tok (prompt ${su.totals.promptTokens.toLocaleString("en-US")}, out ${su.totals.output.toLocaleString("en-US")}${hitPart}${costPart})${splitPart}`,
    );
  }
  lines.push("Note: category & item tokens are local CJK-aware estimates.");
  return lines.join("\n");
}
