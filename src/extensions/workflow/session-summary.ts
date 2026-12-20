import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getSessionBranchEntries } from "../session/branch-state.js";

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

export function extractSessionWorkflowSummary(ctx: ExtensionContext): SessionWorkflowSummary {
  const all = getSessionBranchEntries(ctx);
  const recent = all.length > MAX_BRANCH_ENTRIES ? all.slice(all.length - MAX_BRANCH_ENTRIES) : all;

  let userTurnCount = 0;
  const skills = new Set<string>();
  const state = {
    subagents: new Set<string>(),
    editedDirs: new Set<string>(),
    sawEdit: false,
    sawReviewAfterEdit: false,
    hadReworkLoop: false,
  };

  for (const raw of recent) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as {
      type?: unknown;
      customType?: unknown;
      data?: { name?: unknown };
      message?: { role?: unknown; content?: unknown };
    };
    if (entry.type === "custom" && entry.customType === "tea-skill-invocation" && typeof entry.data?.name === "string") {
      skills.add(entry.data.name);
      continue;
    }
    if (entry.type !== "message" || !entry.message) continue;
    if (entry.message.role === "user") {
      userTurnCount += 1;
      if (typeof entry.message.content === "string") {
        const m = /^\/skill:([A-Za-z0-9._-]+)/.exec(entry.message.content.trim());
        if (m?.[1]) skills.add(m[1]);
      }
    } else if (entry.message.role === "assistant") {
      scanAssistantContent(entry.message.content, ctx.cwd, state);
    }
  }

  return {
    userTurnCount,
    skillsUsed: [...skills],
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
