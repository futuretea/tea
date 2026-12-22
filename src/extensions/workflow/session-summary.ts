import { isAbsolute, relative, resolve, sep } from "node:path";
import { type ExtensionContext, parseSkillBlock } from "@earendil-works/pi-coding-agent";
import { TURN_HEADER_ENTRY_TYPE } from "../prompt-editor-ext.js";
import { getSessionBranchEntries } from "../session/branch-state.js";
import {
  SKILL_INVOCATION_MESSAGE_TYPE,
  extractSkillMentionNames,
  splitLeadingSkillBlocks,
} from "../session/skill-invocation.js";

const MAX_BRANCH_ENTRIES = 80;
const MAX_EDITED_DIRS = 10;

export interface SessionWorkflowSummary {
  readonly userTurnCount: number;
  readonly skillsUsed: readonly string[];
  readonly subagentsUsed: readonly string[];
  readonly editedDirs: readonly string[];
  readonly hadReworkLoop: boolean;
}

function topLevelDirOf(rawPath: string, cwd: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  const abs = isAbsolute(trimmed) ? resolve(trimmed) : resolve(cwd, trimmed);
  const rel = relative(resolve(cwd), abs);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  const first = rel.split(sep)[0];
  return first || ".";
}

function recordToolUse(
  name: string,
  args: Record<string, unknown>,
  cwd: string,
  state: {
    subagents: Set<string>;
    editedDirs: Set<string>;
    sawEdit: boolean;
    sawReviewAfterEdit: boolean;
    hadReworkLoop: boolean;
  },
): void {
  if (name === "write" || name === "edit") {
    const rawPath = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : "";
    const dir = topLevelDirOf(rawPath, cwd);
    if (dir && state.editedDirs.size < MAX_EDITED_DIRS) state.editedDirs.add(dir);
    if (state.sawReviewAfterEdit) state.hadReworkLoop = true;
    state.sawEdit = true;
    return;
  }
  if (name === "subagent") {
    const agent = typeof args.agent === "string" && args.agent.trim() ? args.agent.trim() : "default";
    state.subagents.add(agent);
    if (state.sawEdit) state.sawReviewAfterEdit = true;
    return;
  }
  if (name === "parallel_readonly_subagents") {
    state.subagents.add("parallel-readonly");
    if (state.sawEdit) state.sawReviewAfterEdit = true;
  }
}

function scanAssistantContent(
  content: unknown,
  cwd: string,
  state: {
    subagents: Set<string>;
    editedDirs: Set<string>;
    sawEdit: boolean;
    sawReviewAfterEdit: boolean;
    hadReworkLoop: boolean;
  },
): void {
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as { type?: unknown; name?: unknown; arguments?: unknown };
    if (b.type === "toolCall" && typeof b.name === "string") {
      const args = b.arguments && typeof b.arguments === "object" && !Array.isArray(b.arguments)
        ? (b.arguments as Record<string, unknown>)
        : {};
      recordToolUse(b.name, args, cwd, state);
    }
  }
}

function extractTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (part): part is { type?: unknown; text?: unknown } =>
        Boolean(part && typeof part === "object" && (part as { type?: unknown }).type === "text"),
    )
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .join("");
}

function extractSkillNamesFromText(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const names = new Set<string>();
  const { blocks, trailingText } = splitLeadingSkillBlocks(trimmed);
  for (const b of blocks) {
    if (b.name) names.add(b.name);
  }
  if (blocks.length === 0) {
    const parsed = parseSkillBlock(trimmed);
    if (parsed?.name?.trim()) names.add(parsed.name.trim());
  }
  // Only scan user-authored trailing text (never expanded SKILL.md bodies) for /skill: mentions.
  for (const name of extractSkillMentionNames(blocks.length > 0 ? trailingText : trimmed)) names.add(name);
  return [...names];
}

interface SummaryScanState {
  userTurnCount: number;
  readonly skills: Set<string>;
  readonly subagents: Set<string>;
  readonly editedDirs: Set<string>;
  sawEdit: boolean;
  sawReviewAfterEdit: boolean;
  hadReworkLoop: boolean;
}

interface BranchEntryLike {
  readonly type?: unknown;
  readonly customType?: unknown;
  readonly display?: unknown;
  readonly content?: unknown;
  readonly details?: { readonly name?: unknown; readonly names?: unknown };
  readonly data?: { readonly skillName?: unknown; readonly skillNames?: unknown };
  readonly message?: { readonly role?: unknown; readonly content?: unknown };
}

function addStringNames(raw: unknown, target: Set<string>): number {
  if (!Array.isArray(raw)) return 0;
  let added = 0;
  for (const item of raw) {
    if (typeof item === "string" && item.trim()) {
      target.add(item.trim());
      added += 1;
    }
  }
  return added;
}

function recordCustomEntry(entry: BranchEntryLike, state: SummaryScanState): void {
  if (entry.type === "custom_message" && entry.customType === SKILL_INVOCATION_MESSAGE_TYPE) {
    const addedFromNames = addStringNames(entry.details?.names, state.skills);
    const detailName = typeof entry.details?.name === "string" ? entry.details.name.trim() : "";
    if (detailName) state.skills.add(detailName);
    if (addedFromNames === 0 && !detailName) {
      for (const b of splitLeadingSkillBlocks(extractTextContent(entry.content)).blocks) {
        if (b.name) state.skills.add(b.name);
      }
    }
    if (entry.display === true) state.userTurnCount += 1;
    return;
  }
  if (entry.type === "custom" && entry.customType === TURN_HEADER_ENTRY_TYPE) {
    addStringNames(entry.data?.skillNames, state.skills);
    const skillName = typeof entry.data?.skillName === "string" ? entry.data.skillName.trim() : "";
    if (skillName) state.skills.add(skillName);
  }
}

function recordMessageEntry(entry: BranchEntryLike, cwd: string, state: SummaryScanState): void {
  const message = entry.message;
  if (!message) return;
  if (message.role === "user") {
    state.userTurnCount += 1;
    for (const name of extractSkillNamesFromText(extractTextContent(message.content))) state.skills.add(name);
    return;
  }
  if (message.role === "assistant") {
    scanAssistantContent(message.content, cwd, state);
  }
}

export function extractSessionWorkflowSummary(ctx: ExtensionContext): SessionWorkflowSummary {
  const all = getSessionBranchEntries(ctx);
  const recent = all.length > MAX_BRANCH_ENTRIES ? all.slice(all.length - MAX_BRANCH_ENTRIES) : all;

  const state: SummaryScanState = {
    userTurnCount: 0,
    skills: new Set<string>(),
    subagents: new Set<string>(),
    editedDirs: new Set<string>(),
    sawEdit: false,
    sawReviewAfterEdit: false,
    hadReworkLoop: false,
  };

  for (const raw of recent) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as BranchEntryLike;
    if (entry.type === "message") {
      recordMessageEntry(entry, ctx.cwd, state);
    } else {
      recordCustomEntry(entry, state);
    }
  }

  return {
    userTurnCount: state.userTurnCount,
    skillsUsed: [...state.skills],
    subagentsUsed: [...state.subagents],
    editedDirs: [...state.editedDirs],
    hadReworkLoop: state.hadReworkLoop,
  };
}

export function formatSessionWorkflowSummary(summary: SessionWorkflowSummary): string {
  const lines = [
    `- User turns analyzed: ${summary.userTurnCount}`,
    `- Skills invoked: ${summary.skillsUsed.length > 0 ? summary.skillsUsed.join(", ") : "(none)"}`,
    `- Subagent roles dispatched: ${summary.subagentsUsed.length > 0 ? summary.subagentsUsed.map((s) => `@${s}`).join(", ") : "(none)"}`,
    `- Edited top-level paths: ${summary.editedDirs.length > 0 ? summary.editedDirs.join(", ") : "(none)"}`,
    `- Edit -> Review -> Edit rework loop observed: ${summary.hadReworkLoop ? "yes" : "no"}`,
  ];
  return lines.join("\n");
}
