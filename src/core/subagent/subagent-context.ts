/**
 * Subagent global rules resolution and on-demand workspace-scoped context
 * lazy disclosure (`AGENTS.md`/`CLAUDE.md`, `REVIEW.md`, `CONTRACT.md`).
 *
 * Prompt-cache discipline:
 * - User global rules (Layer 2-3 `mounts.rules` + `<TEA_HOME>/{AGENTS,CLAUDE}.md`)
 *   render FIRST in subagent `appendSections` so parallel and repeated subagents
 *   share an identical cached prefix before role-specific instructions.
 * - Workspace `AGENTS.md`, `REVIEW.md`, and `CONTRACT.md` stay strictly out of
 *   the static system prompt (`noContextFiles: true`) and disclose lazily via
 *   append-only `<system-reminder>` blocks on `tool_result` with in-memory
 *   deduplication carried across same-session `resume`.
 */

import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  discoverUndisclosedNestedAgentsFiles,
  extractAccessedPathsFromToolEvent,
  formatNestedAgentsReminder,
} from "../guard/context/nested-agents-md.js";
import {
  discoverUndisclosedRepoContracts,
  formatRepoContractsReminder,
} from "../guard/context/repo-contracts.js";

const AGENT_DIR_RULE_FILENAMES = ["AGENTS.md", "CLAUDE.md"] as const;
const MAX_AGENT_DIR_RULE_BYTES = 64 * 1024;

export interface SubagentGlobalRule {
  readonly path: string;
  readonly content: string;
}

const SUBAGENT_GLOBAL_RULES_PREAMBLE =
  "You are running as an isolated, non-nested subagent. Follow these global safety, engineering, restraint, evidence, and language rules as your baseline; for any delegation, user-prompting, or memory/handoff clauses intended for the main coordinator, report back to the parent agent instead of delegating or asking the user directly.";

function safeRealpath(target: string): string | null {
  try {
    return realpathSync(target);
  } catch {
    return null;
  }
}

function readAgentDirRuleFile(filePath: string): SubagentGlobalRule | null {
  const canonical = safeRealpath(filePath);
  if (!canonical) return null;
  let fd: number | undefined;
  try {
    if (!lstatSync(canonical).isFile()) return null;
    const nonBlock = typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0;
    const noFollow = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
    fd = openSync(canonical, constants.O_RDONLY | nonBlock | noFollow);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size === 0) return null;
    const toRead = Math.min(st.size, MAX_AGENT_DIR_RULE_BYTES);
    const buf = Buffer.allocUnsafe(toRead);
    const bytesRead = readSync(fd, buf, 0, toRead, 0);
    if (bytesRead <= 0) return null;
    const content = new StringDecoder("utf8").write(buf.subarray(0, bytesRead)).trim();
    return content ? { path: canonical, content } : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch (err) { void err; }
    }
  }
}

/**
 * Collects trusted user global rules for isolated subagents from Layer 2-3
 * mounted rules plus `<TEA_HOME>/{AGENTS,CLAUDE}.md`, deduplicated by realpath.
 * Never reads project-local `<cwd>/AGENTS.md` (which discloses lazily on access).
 */
export function resolveSubagentGlobalRules(
  mountedRules: ReadonlyArray<SubagentGlobalRule>,
  teaHome: string,
  cwd: string,
): SubagentGlobalRule[] {
  const out: SubagentGlobalRule[] = [];
  const seen = new Set<string>();

  for (const rule of mountedRules) {
    const content = rule.content.trim();
    if (!content) continue;
    const key = safeRealpath(rule.path) ?? resolve(rule.path);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ path: rule.path, content });
  }

  const canonicalTeaHome = safeRealpath(teaHome) ?? resolve(teaHome);
  const canonicalCwd = safeRealpath(cwd) ?? resolve(cwd);
  if (canonicalTeaHome !== canonicalCwd) {
    for (const filename of AGENT_DIR_RULE_FILENAMES) {
      const candidate = join(canonicalTeaHome, filename);
      const loaded = readAgentDirRuleFile(candidate);
      if (!loaded || seen.has(loaded.path)) continue;
      seen.add(loaded.path);
      out.push(loaded);
    }
  }

  return out;
}

/**
 * Formats the deterministic global-rules section placed FIRST in subagent
 * `appendSections` to maximize cross-subagent provider prompt-cache reuse.
 */
export function formatSubagentGlobalRulesSection(
  globalRules: ReadonlyArray<SubagentGlobalRule> | undefined,
): string | null {
  if (!globalRules || globalRules.length === 0) return null;
  const blocks = globalRules
    .map((rule) => {
      const trimmed = rule.content.trim();
      return trimmed ? `## ${rule.path}\n\n${trimmed}` : "";
    })
    .filter(Boolean);
  if (blocks.length === 0) return null;
  return `# Global User Rules (Subagent Scope)\n\n${SUBAGENT_GLOBAL_RULES_PREAMBLE}\n\n${blocks.join("\n\n---\n\n")}`;
}

export interface SubagentLazyContextHook {
  onToolResult(toolName: string, input: unknown, isError: boolean, toolCallId?: string): string | null;
  reset(): void;
  getDisclosedPaths(survivingMessages?: ReadonlyArray<unknown>): string[];
}

function collectSurvivingToolResultIds(messages: ReadonlyArray<unknown>): Set<string> {
  const ids = new Set<string>();
  for (const raw of messages) {
    if (!raw || typeof raw !== "object") continue;
    const msg = raw as { role?: unknown; toolCallId?: unknown };
    if (msg.role === "toolResult" && typeof msg.toolCallId === "string" && msg.toolCallId) {
      ids.add(msg.toolCallId);
    }
  }
  return ids;
}

function recordTrackedPaths(
  disclosed: Set<string>,
  pathsByToolCallId: Map<string, string[]>,
  untrackedDisclosed: Set<string>,
  paths: readonly string[],
  toolCallId?: string,
): void {
  if (paths.length === 0) return;
  for (const p of paths) disclosed.add(p);
  if (toolCallId) {
    const prev = pathsByToolCallId.get(toolCallId) ?? [];
    pathsByToolCallId.set(toolCallId, [...prev, ...paths]);
    return;
  }
  for (const p of paths) untrackedDisclosed.add(p);
}

function filterSurvivingDisclosedPaths(
  persistedBaseline: ReadonlySet<string>,
  untrackedDisclosed: ReadonlySet<string>,
  pathsByToolCallId: ReadonlyMap<string, readonly string[]>,
  survivingMessages: ReadonlyArray<unknown>,
): string[] {
  const survivingIds = collectSurvivingToolResultIds(survivingMessages);
  const out = new Set<string>([...persistedBaseline, ...untrackedDisclosed]);
  for (const [callId, paths] of pathsByToolCallId.entries()) {
    if (!survivingIds.has(callId)) continue;
    for (const p of paths) out.add(p);
  }
  return [...out].sort();
}

/**
 * Per-subagent in-memory tracker for lazy workspace-scoped disclosure of
 * `AGENTS.md`/`CLAUDE.md` (inclusive of root), `REVIEW.md` (inline), and
 * `CONTRACT.md` (compact outline pointer) on completed tool accesses.
 * Resets on `session_compact` and filters persisted resume paths by surviving
 * `toolResult` IDs so dropped trailing tool turns re-disclose cleanly on resume.
 */
export function createSubagentLazyContextHook(
  cwd: string,
  initialDisclosedPaths?: readonly string[],
): SubagentLazyContextHook {
  const persistedBaseline = new Set<string>(initialDisclosedPaths ?? []);
  const disclosed = new Set<string>(persistedBaseline);
  const pathsByToolCallId = new Map<string, string[]>();
  const untrackedDisclosed = new Set<string>();

  return {
    onToolResult(toolName, input, isError, toolCallId) {
      if (isError || !cwd) return null;
      const { accessedPaths, selfKnownAgentsPaths, selfKnownContractPaths, bareRootListing } =
        extractAccessedPathsFromToolEvent({ toolName, input, cwd });
      recordTrackedPaths(disclosed, pathsByToolCallId, untrackedDisclosed, [...selfKnownAgentsPaths, ...selfKnownContractPaths], toolCallId);
      if (bareRootListing || accessedPaths.length === 0) return null;

      const agentsFiles = discoverUndisclosedNestedAgentsFiles({
        accessedPaths,
        cwd,
        disclosedCanonicalPaths: disclosed,
        selfKnownCanonicalPaths: new Set(selfKnownAgentsPaths),
        includeRoot: true,
      });
      const repoContracts = discoverUndisclosedRepoContracts({
        accessedPaths,
        cwd,
        disclosedCanonicalPaths: disclosed,
        selfKnownCanonicalPaths: new Set(selfKnownContractPaths),
      });
      recordTrackedPaths(
        disclosed,
        pathsByToolCallId,
        untrackedDisclosed,
        [...agentsFiles.map((f) => f.canonicalPath), ...repoContracts.map((f) => f.canonicalPath)],
        toolCallId,
      );

      const notices = [formatNestedAgentsReminder(agentsFiles), formatRepoContractsReminder(repoContracts)].filter(Boolean);
      return notices.length > 0 ? notices.join("\n\n") : null;
    },
    reset() {
      persistedBaseline.clear();
      disclosed.clear();
      pathsByToolCallId.clear();
      untrackedDisclosed.clear();
    },
    getDisclosedPaths(survivingMessages) {
      return survivingMessages
        ? filterSurvivingDisclosedPaths(persistedBaseline, untrackedDisclosed, pathsByToolCallId, survivingMessages)
        : [...disclosed].sort();
    },
  };
}
