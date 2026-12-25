import { redactHighConfidenceSecrets } from "../../guard/secret-redact.js";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { stripSkillBlocksAndNoise } from "../routing/engine.js";
import { stripArchiveBlocks } from "./archive.js";
import {
  computeHandleShape,
  extractStandingConstraints,
  isHandleRetiredInSummary,
} from "./constraints.js";
import { type ExtractedIdentifier, MAX_IDENTIFIER_LINE_CHARS, stripActiveWorkSection } from "./identifiers.js";
import { stripPreservedUserMessagesBlocks } from "./preserved-user-messages.js";
import {
  type WorkspaceGitSnapshot,
  formatWorkspaceGitAnchorLines,
} from "./workspace-git-snapshot.js";

export { stripActiveWorkSection };

export const ACTIVE_WORK_HEADING = "## Active Work";
export const MAX_OPEN_TODOS_IN_ANCHOR = 15;
export const MAX_ORIGINAL_REQUEST_CHARS = 300;
export const MAX_HARD_FACTS_LINES = 12;
export const MAX_HARD_FACTS_CHARS = 1_500;
const MAX_PRIOR_FACT_LINE_CHARS = MAX_IDENTIFIER_LINE_CHARS + 80;

const PLAN_STATE_ENTRY_TYPE = "tea-plan-state";
const TODO_STATE_ENTRY_TYPE = "tea-todo-state";
const WORKFLOW_ACTIVE_RUN_ENTRY_TYPE = "tea-workflow-active-run";

export interface ActivePlanAnchor {
  readonly phase: "planning" | "reviewing" | "executing";
  readonly planId: string;
  readonly revision: number;
  readonly summary?: string;
}

export interface ActiveTodoItem {
  readonly id: string;
  readonly title: string;
  readonly status: "in_progress" | "blocked" | "pending";
}

export interface BranchActiveWorkSnapshot {
  readonly originalRequest?: string;
  readonly plan?: ActivePlanAnchor;
  readonly openTodos: readonly ActiveTodoItem[];
  readonly workflowRunPath?: string;
  readonly workspaceGit?: WorkspaceGitSnapshot;
  readonly priorHardFacts: readonly string[];
  readonly standingConstraints?: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function redactAndClipInline(text: string, maxChars: number): string {
  const redacted = redactHighConfidenceSecrets(text).text;
  const cleaned = sanitizeTerminalInlineText(redacted).replace(/\s+/gu, " ").trim();
  if (!cleaned) return "";
  const cps = Array.from(cleaned);
  return cps.length > maxChars ? `${cps.slice(0, maxChars - 1).join("")}…` : cleaned;
}

function sanitizeCodeSpanToken(text: string, maxChars: number): string {
  return redactAndClipInline(text, maxChars).replace(/`/g, "");
}

function nextFenceState(trimmedLine: string, activeFence: string | null): string | null {
  const match = /^(`{3,}|~{3,})(.*)$/.exec(trimmedLine);
  if (!match?.[1]) return activeFence;
  const marker = match[1];
  const rest = match[2] ?? "";
  if (!activeFence) return marker;
  if (marker[0] === activeFence[0] && marker.length >= activeFence.length && rest.trim() === "") {
    return null;
  }
  return activeFence;
}

function isActiveWorkFieldStopLine(trimmed: string, sawBlankLine: boolean): boolean {
  if (/^#{1,2}\s+/.test(trimmed) || /^---\s*$/.test(trimmed) || /^<(?:read-files|modified-files|compaction_archives|preserved_user_messages)\b/i.test(trimmed)) {
    return true;
  }
  if (!sawBlankLine) return false;
  return !trimmed.startsWith("- ") && !/^\*\*[A-Za-z][^*]*:\*\*/.test(trimmed);
}

function collectActiveWorkSectionLines(redactedSummary: string): string[] {
  const sectionLines: string[] = [];
  let activeFence: string | null = null;
  let inActiveWork = false;
  let sawBlankLine = false;
  // Do NOT pre-strip `<preserved_user_messages>` so `isActiveWorkFieldStopLine` stops
  // cleanly before `<preserved_user_messages>` instead of reading bullet-only body lines.
  for (const rawLine of stripArchiveBlocks(redactedSummary).split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!inActiveWork) {
      if (!activeFence && /^##\s+active\s+work\s*$/i.test(trimmed)) {
        inActiveWork = true;
        sawBlankLine = false;
      } else {
        activeFence = nextFenceState(trimmed, activeFence);
      }
      continue;
    }
    if (!trimmed) {
      sawBlankLine = true;
      continue;
    }
    if (isActiveWorkFieldStopLine(trimmed, sawBlankLine)) break;
    sectionLines.push(trimmed);
  }
  return sectionLines;
}

function parseSafePriorHardFactLine(trimmed: string): string | undefined {
  if (!trimmed.startsWith("- ")) return undefined;
  const safeLine = redactAndClipInline(trimmed, MAX_PRIOR_FACT_LINE_CHARS);
  const handle = extractPrimaryHandleFromFactLine(safeLine);
  return handle && !/\[REDACTED/i.test(handle) ? safeLine : undefined;
}

function extractPriorActiveWorkFields(previousSummary: string | undefined): {
  originalRequest?: string;
  priorHardFacts: string[];
  priorConstraints: string[];
} {
  if (!previousSummary) return { priorHardFacts: [], priorConstraints: [] };
  // Redact full multi-line summary BEFORE splitting lines so multi-line PEM keys cannot leak.
  const redactedSummary = redactHighConfidenceSecrets(previousSummary).text;
  let section: "none" | "hardFacts" | "constraints" = "none";
  let originalRequest: string | undefined;
  const priorHardFacts: string[] = [];
  const priorConstraints: string[] = [];

  for (const trimmed of collectActiveWorkSectionLines(redactedSummary)) {
    const reqMatch = /^(?:-\s+)?\*\*Original request:\*\*\s*(.+)$/i.exec(trimmed);
    if (reqMatch?.[1]) {
      originalRequest = redactAndClipInline(reqMatch[1], MAX_ORIGINAL_REQUEST_CHARS) || undefined;
      section = "none";
      continue;
    }
    if (/^(?:-\s+)?\*\*Hard facts\b.*:\*\*$/i.test(trimmed)) {
      section = "hardFacts";
      continue;
    }
    if (/^(?:-\s+)?\*\*Constraints\b.*:\*\*$/i.test(trimmed)) {
      section = "constraints";
      continue;
    }
    if (/^(?:-\s+)?\*\*[^*]+:\*\*/.test(trimmed)) {
      section = "none";
      continue;
    }
    if (section === "hardFacts") {
      const parsed = parseSafePriorHardFactLine(trimmed);
      if (parsed) priorHardFacts.push(parsed);
    } else if (section === "constraints" && trimmed.startsWith("- ")) {
      const rule = redactAndClipInline(trimmed.slice(2), 180);
      if (rule && !/\[REDACTED/i.test(rule)) priorConstraints.push(rule);
    }
  }
  return { originalRequest, priorHardFacts, priorConstraints };
}

function findLatestCustomData(entries: readonly unknown[], customType: string): Record<string, unknown> | undefined {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const raw = entries[i];
    if (!isRecord(raw) || raw.type !== "custom" || raw.customType !== customType || !isRecord(raw.data)) continue;
    return raw.data;
  }
  return undefined;
}

function readPlanAnchor(entries: readonly unknown[]): ActivePlanAnchor | undefined {
  const raw = findLatestCustomData(entries, PLAN_STATE_ENTRY_TYPE);
  if (!raw) return undefined;
  const phase = raw.phase;
  if (phase !== "planning" && phase !== "reviewing" && phase !== "executing") return undefined;
  const planId = typeof raw.planId === "string" ? sanitizeCodeSpanToken(raw.planId, 80) : "";
  if (!planId) return undefined;
  const revision = typeof raw.revision === "number" && Number.isFinite(raw.revision) && raw.revision >= 0 ? Math.floor(raw.revision) : 0;
  const summary = typeof raw.summary === "string" ? redactAndClipInline(raw.summary, 160) || undefined : undefined;
  return { phase, planId, revision, ...(summary ? { summary } : {}) };
}

function readOpenTodos(entries: readonly unknown[]): ActiveTodoItem[] {
  const raw = findLatestCustomData(entries, TODO_STATE_ENTRY_TYPE);
  if (!raw || !Array.isArray(raw.tasks)) return [];
  const open: ActiveTodoItem[] = [];
  for (const item of raw.tasks) {
    if (!isRecord(item)) continue;
    const status = item.status;
    if (status !== "in_progress" && status !== "blocked" && status !== "pending") continue;
    const rawId = typeof item.id === "string" ? redactAndClipInline(item.id, 40) : "";
    const id = rawId || String(open.length + 1);
    const title = typeof item.title === "string" ? redactAndClipInline(item.title, 140) : "";
    if (!title) continue;
    open.push({ id, title, status });
    if (open.length >= MAX_OPEN_TODOS_IN_ANCHOR) break;
  }
  return open;
}

function readWorkflowRunPath(entries: readonly unknown[]): string | undefined {
  const raw = findLatestCustomData(entries, WORKFLOW_ACTIVE_RUN_ENTRY_TYPE);
  if (!raw || typeof raw.runPath !== "string") return undefined;
  const clipped = sanitizeCodeSpanToken(raw.runPath, 200);
  return clipped || undefined;
}

function extractUserTextFromEntry(raw: unknown): string {
  if (!isRecord(raw) || raw.type !== "message" || !isRecord(raw.message)) return "";
  const msg = raw.message;
  if (msg.role !== "user" || typeof msg.customType === "string") return "";
  let text = "";
  if (typeof msg.content === "string") {
    text = msg.content;
  } else if (Array.isArray(msg.content)) {
    text = msg.content
      .filter((b): b is { type: string; text: string } => isRecord(b) && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join(" ");
  }
  return text ? stripSkillBlocksAndNoise(text) : "";
}

function findEarliestUserRequest(entries: readonly unknown[]): string | undefined {
  for (const raw of entries) {
    const text = extractUserTextFromEntry(raw);
    const clipped = redactAndClipInline(text, MAX_ORIGINAL_REQUEST_CHARS);
    if (clipped) return clipped;
  }
  return undefined;
}

/**
 * Extracts branch-local active work state (`/plan`, `/todo`, `/workflow`, original request,
 * and prior carried-over hard facts) without importing other extensions.
 */
export function extractBranchActiveWorkSnapshot(
  branchEntries: readonly unknown[],
  previousSummary?: string,
  compactionMessages?: {
    readonly messagesToSummarize?: readonly unknown[];
    readonly turnPrefixMessages?: readonly unknown[];
    readonly workspaceGit?: WorkspaceGitSnapshot;
  },
): BranchActiveWorkSnapshot {
  const prior = extractPriorActiveWorkFields(previousSummary);
  const standingConstraints = extractStandingConstraints({
    messagesToSummarize: compactionMessages?.messagesToSummarize,
    turnPrefixMessages: compactionMessages?.turnPrefixMessages,
    priorConstraints: prior.priorConstraints,
  });
  return {
    originalRequest: prior.originalRequest ?? findEarliestUserRequest(branchEntries),
    plan: readPlanAnchor(branchEntries),
    openTodos: readOpenTodos(branchEntries),
    workflowRunPath: readWorkflowRunPath(branchEntries),
    ...(compactionMessages?.workspaceGit ? { workspaceGit: compactionMessages.workspaceGit } : {}),
    priorHardFacts: prior.priorHardFacts,
    standingConstraints,
  };
}

function extractPrimaryHandleFromFactLine(line: string): string | undefined {
  const span = /`([^`\n]+)`/.exec(line);
  if (span?.[1]) return span[1].trim();
  const url = /https?:\/\/\S+/.exec(line);
  return url?.[0];
}

function collectActiveHandleShapes(summaryBody: string, identifiers: readonly ExtractedIdentifier[]): Set<string> {
  const shapes = new Set<string>();
  for (const item of identifiers) {
    const shape = computeHandleShape(item.value);
    if (shape) shapes.add(shape);
  }
  for (const match of summaryBody.matchAll(/`([^`\n]{2,80})`/g)) {
    const token = match[1]?.trim();
    const shape = token ? computeHandleShape(token) : undefined;
    if (shape) shapes.add(shape);
  }
  return shapes;
}

function shouldKeepPriorFactHandle(
  handle: string | undefined,
  summaryBody: string,
  previousSummary: string | undefined,
  seenHandles: ReadonlySet<string>,
  activeNewShapes: ReadonlySet<string>,
): handle is string {
  if (!handle || seenHandles.has(handle) || summaryBody.includes(handle)) return false;
  if (previousSummary && isHandleRetiredInSummary(previousSummary, handle)) return false;
  const shape = computeHandleShape(handle);
  return !(shape && activeNewShapes.has(shape));
}

function boundHardFactCandidates(candidates: readonly { handle: string; line: string }[]): string[] {
  const boundedReversed: string[] = [];
  let usedChars = 0;
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    if (boundedReversed.length >= MAX_HARD_FACTS_LINES) break;
    const line = candidates[i]!.line;
    const addChars = line.length + (boundedReversed.length > 0 ? 1 : 0);
    if (usedChars + addChars > MAX_HARD_FACTS_CHARS) continue;
    boundedReversed.push(line);
    usedChars += addChars;
  }
  return boundedReversed.reverse();
}

function stripMechanicalSummaryForRetirement(previousSummary: string | undefined): string | undefined {
  if (!previousSummary) return undefined;
  return stripPreservedUserMessagesBlocks(stripActiveWorkSection(stripArchiveBlocks(previousSummary)));
}

/**
 * Collects high-signal handles absent verbatim from `summaryBody` (and not already
 * anchored as the active planId/workflowRunPath), capped strictly to
 * MAX_HARD_FACTS_LINES and MAX_HARD_FACTS_CHARS.
 */
export function findMissingHardFactLines(args: {
  readonly summaryBody: string;
  readonly identifiers: readonly ExtractedIdentifier[];
  readonly priorHardFacts: readonly string[];
  readonly previousSummary?: string;
  readonly excludeHandles?: readonly string[];
}): string[] {
  const candidates: Array<{ handle: string; line: string }> = [];
  const seenHandles = new Set<string>(args.excludeHandles ?? []);
  const activeNewShapes = collectActiveHandleShapes(args.summaryBody, args.identifiers);
  const retirementSource = stripMechanicalSummaryForRetirement(args.previousSummary);

  for (const rawLine of args.priorHardFacts) {
    const handle = extractPrimaryHandleFromFactLine(rawLine);
    if (!shouldKeepPriorFactHandle(handle, args.summaryBody, retirementSource, seenHandles, activeNewShapes)) continue;
    seenHandles.add(handle);
    candidates.push({ handle, line: rawLine });
  }
  for (const item of args.identifiers) {
    if (seenHandles.has(item.value) || args.summaryBody.includes(item.value)) continue;
    if (retirementSource && isHandleRetiredInSummary(retirementSource, item.value)) continue;
    seenHandles.add(item.value);
    candidates.push({ handle: item.value, line: `- \`${item.value}\` — ${item.line}` });
  }
  return boundHardFactCandidates(candidates);
}

function buildActiveWorkLines(
  snapshot: BranchActiveWorkSnapshot,
  missingFacts: readonly string[],
): string[] {
  const lines: string[] = [];
  if (snapshot.originalRequest) {
    lines.push(`- **Original request:** ${snapshot.originalRequest}`);
  }
  if (snapshot.plan) {
    const summaryPart = snapshot.plan.summary ? ` — ${snapshot.plan.summary}` : "";
    lines.push(`- **Active plan:** \`${snapshot.plan.planId}\` (phase: \`${snapshot.plan.phase}\`, rev ${snapshot.plan.revision})${summaryPart}`);
  }
  if (snapshot.workflowRunPath) {
    lines.push(`- **Active workflow run:** \`${snapshot.workflowRunPath}\``);
  }
  if (snapshot.workspaceGit) {
    lines.push(...formatWorkspaceGitAnchorLines(snapshot.workspaceGit));
  }
  if (snapshot.openTodos.length > 0) {
    lines.push("- **Open todos:**");
    for (const task of snapshot.openTodos) {
      lines.push(`  - [${task.status}] (${task.id}) ${task.title}`);
    }
  }
  if (snapshot.standingConstraints && snapshot.standingConstraints.length > 0) {
    lines.push("- **Constraints:**");
    for (const rule of snapshot.standingConstraints) {
      lines.push(`  - ${rule}`);
    }
  }
  if (missingFacts.length > 0) {
    lines.push("- **Hard facts (verbatim):**");
    for (const fact of missingFacts) {
      lines.push(`  ${fact}`);
    }
  }
  return lines;
}

/**
 * Prepends a deterministic, bounded `## Active Work` anchor ahead of Pi's compaction summary,
 * replacing any prior `## Active Work` block. Returns `summary` unchanged when there is nothing
 * active or missing to record.
 */
export function applyActiveWorkAnchor(
  summary: string,
  input: {
    readonly snapshot: BranchActiveWorkSnapshot;
    readonly identifiers: readonly ExtractedIdentifier[];
    readonly previousSummary?: string;
    readonly preservedUserMessagesBlock?: string;
  },
): string {
  const body = stripPreservedUserMessagesBlocks(stripActiveWorkSection(summary));
  const excludeHandles: string[] = [];
  if (input.snapshot.plan?.planId) excludeHandles.push(input.snapshot.plan.planId);
  if (input.snapshot.workflowRunPath) excludeHandles.push(input.snapshot.workflowRunPath);
  const missingFacts = findMissingHardFactLines({
    summaryBody: body,
    identifiers: input.identifiers,
    priorHardFacts: input.snapshot.priorHardFacts,
    previousSummary: input.previousSummary,
    excludeHandles,
  });
  const sectionLines = buildActiveWorkLines(input.snapshot, missingFacts);
  const preservedBlock = input.preservedUserMessagesBlock?.trim() ?? "";
  if (sectionLines.length === 0 && !preservedBlock) return summary;

  const blocks: string[] = [];
  if (sectionLines.length > 0) blocks.push(`${ACTIVE_WORK_HEADING}\n${sectionLines.join("\n")}`);
  if (preservedBlock) blocks.push(preservedBlock);
  if (body) blocks.push(body);
  return blocks.join("\n\n");
}
