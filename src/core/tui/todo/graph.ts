import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";

export const MAX_TODO_TASKS = 30;
export const MAX_TODO_ID_CHARS = 48;
export const MAX_TODO_TITLE_CHARS = 200;
export const MAX_TODO_NOTE_CHARS = 300;

export const SAFE_TODO_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;
export const TODO_STATUSES = ["pending", "in_progress", "done", "blocked", "skipped"] as const;

export type TodoTaskStatus = (typeof TODO_STATUSES)[number];
export type TodoDerivedReadiness = "ready" | "waiting" | "active" | "blocked" | "done" | "skipped";

export interface TodoTaskInput {
  readonly id: string;
  readonly title: string;
  readonly status: TodoTaskStatus;
  readonly blockedBy?: readonly string[];
  readonly note?: string;
}

export interface TodoTaskItem {
  readonly id: string;
  readonly title: string;
  readonly status: TodoTaskStatus;
  readonly blockedBy?: readonly string[];
  readonly note?: string;
}

export interface TodoPlanRef {
  readonly planId: string;
  readonly revision: number;
}

export interface TodoBranchState {
  readonly revision: number;
  readonly tasks: readonly TodoTaskItem[];
  readonly updatedAt?: string;
  readonly planRef?: TodoPlanRef;
}

export interface TodoAnalyzedTask {
  readonly item: TodoTaskItem;
  readonly orderIndex: number;
  readonly depth: number;
  readonly readiness: TodoDerivedReadiness;
  readonly unmetDependencies: readonly string[];
}

export interface TodoGraphStats {
  readonly total: number;
  readonly done: number;
  readonly inProgress: number;
  readonly ready: number;
  readonly waiting: number;
  readonly blocked: number;
  readonly skipped: number;
  readonly remaining: number;
}

export interface TodoGraphAnalysis {
  readonly ordered: readonly TodoAnalyzedTask[];
  readonly byId: ReadonlyMap<string, TodoAnalyzedTask>;
  readonly stats: TodoGraphStats;
  readonly readyIds: readonly string[];
}

const VALID_STATUS_SET = new Set<string>(TODO_STATUSES);

function isSettledStatus(status: TodoTaskStatus): boolean {
  return status === "done" || status === "skipped";
}

function normalizeBlockedBy(
  id: string,
  rawDeps: readonly string[] | undefined,
): { ok: true; deps: string[] } | { ok: false; error: string } {
  if (!Array.isArray(rawDeps)) return { ok: true, deps: [] };
  const deps: string[] = [];
  const seenDeps = new Set<string>();
  for (const depRaw of rawDeps) {
    const dep = typeof depRaw === "string" ? depRaw.trim() : "";
    if (!dep || seenDeps.has(dep)) continue;
    if (dep === id) return { ok: false, error: `Task "${id}" cannot depend on itself.` };
    seenDeps.add(dep);
    deps.push(dep);
  }
  return { ok: true, deps };
}

function normalizeOptionalNote(rawNote: unknown): string | undefined {
  if (typeof rawNote !== "string") return undefined;
  const cleaned = sanitizeTerminalInlineText(rawNote);
  return cleaned ? cleaned.slice(0, MAX_TODO_NOTE_CHARS) : undefined;
}

function normalizeSingleTask(
  raw: TodoTaskInput,
  index: number,
): { ok: true; item: TodoTaskItem } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object") {
    return { ok: false, error: `Task #${index + 1} must be a task object.` };
  }
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!id || id.length > MAX_TODO_ID_CHARS || !SAFE_TODO_ID_RE.test(id)) {
    return {
      ok: false,
      error: `Task #${index + 1} has invalid id "${id}". Use [a-zA-Z0-9][a-zA-Z0-9._-]{0,47}.`,
    };
  }
  const rawTitle = typeof raw.title === "string" ? sanitizeTerminalInlineText(raw.title) : "";
  if (!rawTitle) {
    return { ok: false, error: `Task "${id}" requires a non-empty title.` };
  }
  if (typeof raw.status !== "string" || !VALID_STATUS_SET.has(raw.status)) {
    return {
      ok: false,
      error: `Task "${id}" has invalid status "${String(raw.status)}". Expected one of: ${TODO_STATUSES.join(", ")}.`,
    };
  }
  const depsRes = normalizeBlockedBy(id, raw.blockedBy);
  if (!depsRes.ok) return depsRes;
  const note = normalizeOptionalNote(raw.note);
  return {
    ok: true,
    item: {
      id,
      title: rawTitle.slice(0, MAX_TODO_TITLE_CHARS),
      status: raw.status,
      ...(depsRes.deps.length > 0 ? { blockedBy: depsRes.deps } : {}),
      ...(note ? { note } : {}),
    },
  };
}

function detectCyclePath(tasks: readonly TodoTaskItem[]): string[] | null {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const color = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];

  const visit = (id: string): string[] | null => {
    color.set(id, 1);
    stack.push(id);
    const deps = byId.get(id)?.blockedBy ?? [];
    for (const dep of deps) {
      const state = color.get(dep) ?? 0;
      if (state === 1) {
        const startIdx = stack.indexOf(dep);
        return [...stack.slice(startIdx), dep];
      }
      if (state === 0) {
        const found = visit(dep);
        if (found) return found;
      }
    }
    stack.pop();
    color.set(id, 2);
    return null;
  };

  for (const task of tasks) {
    if ((color.get(task.id) ?? 0) === 0) {
      const found = visit(task.id);
      if (found) return found;
    }
  }
  return null;
}

export function validateAndNormalizeTodoTasks(
  rawTasks: readonly TodoTaskInput[],
): { ok: true; tasks: TodoTaskItem[] } | { ok: false; error: string } {
  if (!Array.isArray(rawTasks)) {
    return { ok: false, error: "tasks must be an array." };
  }
  if (rawTasks.length > MAX_TODO_TASKS) {
    return { ok: false, error: `Too many tasks (${rawTasks.length}). Maximum allowed is ${MAX_TODO_TASKS}.` };
  }
  const normalized: TodoTaskItem[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < rawTasks.length; i += 1) {
    const res = normalizeSingleTask(rawTasks[i]!, i);
    if (!res.ok) return res;
    if (seenIds.has(res.item.id)) {
      return { ok: false, error: `Duplicate task id "${res.item.id}".` };
    }
    seenIds.add(res.item.id);
    normalized.push(res.item);
  }
  for (const task of normalized) {
    for (const dep of task.blockedBy ?? []) {
      if (!seenIds.has(dep)) {
        return { ok: false, error: `Task "${task.id}" references unknown dependency "${dep}" in blockedBy.` };
      }
    }
  }
  const cycle = detectCyclePath(normalized);
  if (cycle) {
    return { ok: false, error: `Dependency cycle detected: ${cycle.join(" -> ")}.` };
  }
  return { ok: true, tasks: normalized };
}

function buildDependencyIndex(tasks: readonly TodoTaskItem[]) {
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  const byId = new Map<string, TodoTaskItem>();
  for (const task of tasks) {
    byId.set(task.id, task);
    const deps = task.blockedBy ?? [];
    inDegree.set(task.id, deps.length);
    for (const dep of deps) {
      const list = dependents.get(dep) ?? [];
      list.push(task.id);
      dependents.set(dep, list);
    }
  }
  return { inDegree, dependents, byId };
}

function topologicalSortTasks(tasks: readonly TodoTaskItem[]): TodoTaskItem[] {
  const inputOrder = new Map(tasks.map((t, i) => [t.id, i]));
  const { inDegree, dependents, byId } = buildDependencyIndex(tasks);
  const queue = tasks.filter((t) => (inDegree.get(t.id) ?? 0) === 0).map((t) => t.id);

  const ordered: TodoTaskItem[] = [];
  while (queue.length > 0) {
    queue.sort((a, b) => (inputOrder.get(a) ?? 0) - (inputOrder.get(b) ?? 0));
    const nextId = queue.shift()!;
    const item = byId.get(nextId);
    if (item) ordered.push(item);
    for (const childId of dependents.get(nextId) ?? []) {
      const deg = (inDegree.get(childId) ?? 1) - 1;
      inDegree.set(childId, deg);
      if (deg === 0) queue.push(childId);
    }
  }
  if (ordered.length < tasks.length) {
    const seen = new Set(ordered.map((t) => t.id));
    for (const task of tasks) {
      if (!seen.has(task.id)) ordered.push(task);
    }
  }
  return ordered;
}

function deriveReadiness(status: TodoTaskStatus, unmetCount: number): TodoDerivedReadiness {
  if (status === "done") return "done";
  if (status === "skipped") return "skipped";
  if (status === "in_progress") return "active";
  if (status === "blocked") return "blocked";
  return unmetCount > 0 ? "waiting" : "ready";
}

export function analyzeTodoGraph(tasks: readonly TodoTaskItem[]): TodoGraphAnalysis {
  const sorted = topologicalSortTasks(tasks);
  const statusById = new Map(sorted.map((t) => [t.id, t.status]));
  const depthById = new Map<string, number>();
  const ordered: TodoAnalyzedTask[] = [];
  const byId = new Map<string, TodoAnalyzedTask>();
  const readyIds: string[] = [];

  let done = 0;
  let inProgress = 0;
  let ready = 0;
  let waiting = 0;
  let blocked = 0;
  let skipped = 0;

  for (let i = 0; i < sorted.length; i += 1) {
    const item = sorted[i]!;
    const deps = item.blockedBy ?? [];
    let maxDepDepth = -1;
    const unmet: string[] = [];
    for (const dep of deps) {
      const depDepth = depthById.get(dep);
      if (depDepth !== undefined && depDepth > maxDepDepth) maxDepDepth = depDepth;
      const depStatus = statusById.get(dep);
      if (depStatus && !isSettledStatus(depStatus)) unmet.push(dep);
    }
    const depth = maxDepDepth + 1;
    depthById.set(item.id, depth);
    const readiness = deriveReadiness(item.status, unmet.length);
    if (readiness === "done") done += 1;
    else if (readiness === "skipped") skipped += 1;
    else if (readiness === "active") inProgress += 1;
    else if (readiness === "blocked") blocked += 1;
    else if (readiness === "ready") {
      ready += 1;
      readyIds.push(item.id);
    } else {
      waiting += 1;
    }
    const analyzed: TodoAnalyzedTask = {
      item,
      orderIndex: i,
      depth,
      readiness,
      unmetDependencies: unmet,
    };
    ordered.push(analyzed);
    byId.set(item.id, analyzed);
  }

  return {
    ordered,
    byId,
    readyIds,
    stats: {
      total: sorted.length,
      done,
      inProgress,
      ready,
      waiting,
      blocked,
      skipped,
      remaining: sorted.length - done - skipped,
    },
  };
}

function formatPlainStatusTag(entry: TodoAnalyzedTask): string {
  if (entry.readiness === "done") return "[done]";
  if (entry.readiness === "skipped") return "[skipped]";
  if (entry.readiness === "active") return "[in_progress]";
  if (entry.readiness === "blocked") return "[blocked]";
  if (entry.readiness === "waiting") return "[waiting]";
  return "[ready]";
}

export function formatTodoPlainText(state: TodoBranchState): string {
  if (state.tasks.length === 0) return "Todo list is empty.";
  const analysis = analyzeTodoGraph(state.tasks);
  const { stats } = analysis;
  const planTag = state.planRef ? ` · Plan rev ${state.planRef.revision}` : "";
  const lines: string[] = [
    `Todo (${stats.done}/${stats.total} done, ${stats.remaining} remaining${planTag}):`,
  ];
  for (const entry of analysis.ordered) {
    const deps = entry.item.blockedBy?.length ? ` <- ${entry.item.blockedBy.join(", ")}` : "";
    const note = entry.item.note ? ` (${entry.item.note})` : "";
    lines.push(`- ${formatPlainStatusTag(entry)} ${entry.item.id}: ${entry.item.title}${deps}${note}`);
  }
  return lines.join("\n");
}

export function formatTodoToolSummary(state: TodoBranchState): string {
  if (state.tasks.length === 0) return "Cleared session todo list.";
  const analysis = analyzeTodoGraph(state.tasks);
  const { stats, readyIds } = analysis;
  const active = analysis.ordered.filter((e) => e.readiness === "active").map((e) => e.item.id);
  const parts = [
    `Updated todo graph (rev ${state.revision}): ${stats.done}/${stats.total} done`,
    `${stats.remaining} remaining`,
  ];
  if (active.length > 0) parts.push(`in_progress: ${active.join(", ")}`);
  if (readyIds.length > 0) parts.push(`ready: ${readyIds.join(", ")}`);
  if (stats.blocked > 0) parts.push(`blocked: ${stats.blocked}`);
  const summary = `${parts.join(" · ")}.`;

  if (stats.remaining > 0 && active.length === 0 && readyIds.length > 0) {
    return `${summary} Hint: mark the task you are actively working on as in_progress.`;
  }
  if (active.length > 1) {
    return `${summary} Hint: keep only one task in_progress at a time unless running independent parallel work.`;
  }
  if (stats.remaining === 1 && active.length === 1) {
    return `${summary} Hint: last open task — mark it done before concluding, or keep it in_progress with a note if blocked.`;
  }
  return summary;
}

export function formatTodoResumeNotice(state: TodoBranchState): string {
  const analysis = analyzeTodoGraph(state.tasks);
  const { stats, readyIds } = analysis;
  const planLine = state.planRef ? ` (linked to Plan rev ${state.planRef.revision})` : "";
  const lines: string[] = [
    `[tea-todo] Restored active session task graph (rev ${state.revision}${planLine}: ${stats.done}/${stats.total} done, ${stats.remaining} remaining).`,
    "Continue tracking progress with todo_write as you complete or adjust tasks:",
  ];
  for (const entry of analysis.ordered) {
    const deps = entry.item.blockedBy?.length ? ` [blockedBy: ${entry.item.blockedBy.join(", ")}]` : "";
    const note = entry.item.note ? ` — ${entry.item.note}` : "";
    lines.push(`- ${formatPlainStatusTag(entry)} ${entry.item.id}: ${entry.item.title}${deps}${note}`);
  }
  if (readyIds.length > 0) {
    lines.push(`Ready next: ${readyIds.join(", ")}`);
  }
  return lines.join("\n");
}

const RESERVED_TWL_NODE_IDS = new Set([
  "finish",
  "pause",
  "block",
  "entry",
  "facts",
  "outputs",
  "executors",
  "workflow",
  "node",
  "fanout",
  "join",
  "request",
  "meta",
  "run",
  "self",
  "upstream",
  "on",
  "when",
  "cost",
  "true",
  "false",
]);

function toTwlIdentifier(rawId: string, used: Set<string>, index: number): string {
  let base = rawId
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!base || !/^[a-z]/.test(base) || RESERVED_TWL_NODE_IDS.has(base)) {
    base = `step_${base || String(index + 1)}`;
  }
  base = base.slice(0, 48);
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate) || RESERVED_TWL_NODE_IDS.has(candidate)) {
    candidate = `${base.slice(0, 42)}_${suffix}`;
    suffix += 1;
  }
  used.add(candidate);
  return candidate;
}

function escapeTwlString(text: string): string {
  return sanitizeTerminalInlineText(text)
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"');
}

export interface TodoTwlExportResult {
  readonly ok: true;
  readonly twlContent: string;
  readonly nodeIds: readonly string[];
  readonly skippedCount: number;
}

export function buildTwlFromTodoTasks(
  tasks: readonly TodoTaskItem[],
  options: { readonly workflowName: string; readonly planRef?: TodoPlanRef },
): TodoTwlExportResult | { readonly ok: false; readonly error: string } {
  const analysis = analyzeTodoGraph(tasks);
  const included = analysis.ordered.filter((entry) => entry.item.status !== "skipped");
  const skippedCount = analysis.ordered.length - included.length;
  if (included.length === 0) {
    return { ok: false, error: "No non-skipped tasks available to export to TWL." };
  }

  const usedIds = new Set<string>();
  const mapped = included.map((entry, idx) => ({
    entry,
    nodeId: toTwlIdentifier(entry.item.id, usedIds, idx),
  }));

  const lines: string[] = [
    `# Exported from Tea session todo graph (${included.length} steps${options.planRef ? `, Plan rev ${options.planRef.revision}` : ""}).`,
    "# Note: TWL executes nodes via sequential transitions; original blockedBy dependencies are linearized in topological order.",
    "# You can customize skill names, add delegated review nodes, or tighten write_scope before running /wf.",
    `workflow "${escapeTwlString(options.workflowName)}" {`,
    '  runs_dir = ".tea-workflow/runs"',
    `  entry    = ${mapped[0]!.nodeId}`,
    "",
    "  request {",
    "    types {",
    "      goal: string",
    "    }",
    "  }",
  ];

  for (let i = 0; i < mapped.length; i += 1) {
    const { entry, nodeId } = mapped[i]!;
    const nextNodeId = mapped[i + 1]?.nodeId;
    const deps = entry.item.blockedBy ?? [];
    const goalParts = [entry.item.title];
    if (deps.length > 0) goalParts.push(`(depends on: ${deps.join(", ")})`);
    if (entry.item.note) goalParts.push(`Note: ${entry.item.note}`);

    lines.push("");
    if (deps.length > 0) {
      lines.push(`  # Original todo "${escapeTwlString(entry.item.id)}" blockedBy: ${deps.map(escapeTwlString).join(", ")}`);
    }
    lines.push(`  node ${nodeId} {`);
    lines.push('    execution   = "coordinator"');
    lines.push('    skill       = "using-tea-stack"');
    lines.push(`    goal        = "${escapeTwlString(goalParts.join(" "))}"`);
    lines.push("    write_scope = request.scope");
    lines.push(`    on "ok"             -> ${nextNodeId ?? "finish"}`);
    lines.push('    on "needs_decision" -> pause');
    lines.push(`    on "failed"         -> block("${nodeId}_failed")`);
    lines.push("  }");
  }

  lines.push("}");
  lines.push("");

  return {
    ok: true,
    twlContent: lines.join("\n"),
    nodeIds: mapped.map((m) => m.nodeId),
    skippedCount,
  };
}
