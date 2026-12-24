import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  canonicalizePathBestEffort,
  extractNestedShellCommand,
  parseCommandHead,
  splitShellSegments,
} from "../protected-paths.js";

const MAX_RUN_FILE_BYTES = 4 * 1024 * 1024;
const MAX_DISCOVERY_CANDIDATES = 50;
const MAX_DISCOVERY_STAT_ENTRIES = 500;
const MAX_PROMPT_PREVIEW_CHARS = 120;
const TWL_RUN_SCHEMA = "twl.run.v1";

export type WorkflowRunStatus = "active" | "completed" | "blocked" | "stopped";

export interface WorkflowActiveAttempt {
  readonly nodeId: string;
  readonly attemptId: string;
  readonly status: string;
  readonly executionMode: string;
  readonly skill?: string;
  readonly executor?: string;
  readonly readonly: boolean;
  readonly writeScope: readonly string[];
}

export interface WorkflowReadyNode {
  readonly nodeId: string;
  readonly executionMode: string;
  readonly skill?: string;
  readonly readonly: boolean;
}

export interface WorkflowPendingDecision {
  readonly id: string;
  readonly nodeId: string;
  readonly promptPreview: string;
}

export interface WorkflowNodeStats {
  readonly total: number;
  readonly done: number;
  readonly running: number;
  readonly ready: number;
  readonly waitingDecision: number;
  readonly pending: number;
}

export interface WorkflowNodeSnapshot {
  readonly nodeId: string;
  readonly status: string;
  readonly executionMode: string;
  readonly skill?: string;
  readonly readonly: boolean;
  readonly visits: number;
  readonly maxVisits?: number;
  readonly lastExecutor?: string;
}

export interface WorkflowRunSnapshot {
  readonly runPath: string;
  readonly runRef: string;
  readonly workflowId: string;
  readonly runId: string;
  readonly repoRoot: string;
  readonly runsDir: string;
  readonly status: WorkflowRunStatus;
  readonly revision: number;
  readonly finishReached: boolean;
  readonly blockReason?: string;
  readonly budget: { readonly used: number; readonly limit?: number };
  readonly nodeStats: WorkflowNodeStats;
  readonly nodes: readonly WorkflowNodeSnapshot[];
  readonly activeAttempts: readonly WorkflowActiveAttempt[];
  readonly readyNodes: readonly WorkflowReadyNode[];
  readonly pendingDecisions: readonly WorkflowPendingDecision[];
  readonly updatedAt: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isValidRunStatus(v: unknown): v is WorkflowRunStatus {
  return v === "active" || v === "completed" || v === "blocked" || v === "stopped";
}

function hasSymlinkRelativeAncestor(targetPath: string, rootBoundary: string): boolean {
  const resolvedRoot = resolve(rootBoundary);
  const resolvedTarget = resolve(targetPath);
  const rel = relative(resolvedRoot, resolvedTarget);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return true;
  const parts = rel.split(sep).filter(Boolean);
  let cur = resolvedRoot;
  for (let i = 0; i < parts.length; i += 1) {
    cur = join(cur, parts[i] ?? "");
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) return true;
    } catch {
      return true;
    }
  }
  return false;
}

function readRegularJsonNoFollow(filePath: string): Record<string, unknown> | null {
  let fd: number | undefined;
  try {
    const noFollow = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
    const nonBlock = typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0;
    fd = openSync(filePath, constants.O_RDONLY | noFollow | nonBlock);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_RUN_FILE_BYTES) return null;
    const parsed: unknown = JSON.parse(readFileSync(fd, "utf8"));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch (err) {
        void err;
      }
    }
  }
}

function formatDecisionPromptPreview(raw: unknown): string {
  const text = typeof raw === "string" ? raw : JSON.stringify(raw) ?? "";
  const compact = text.replace(/\s+/g, " ").trim();
  if (compact.length <= MAX_PROMPT_PREVIEW_CHARS) return compact;
  return `${compact.slice(0, MAX_PROMPT_PREVIEW_CHARS - 1)}…`;
}

function extractActiveAttempt(
  nodeId: string,
  attempts: unknown,
  spec: { executionMode: string; skill?: string; readonly: boolean; writeScope: string[] },
): WorkflowActiveAttempt | null {
  if (!Array.isArray(attempts)) return null;
  for (let i = attempts.length - 1; i >= 0; i -= 1) {
    const att = attempts[i];
    if (!isRecord(att) || (att.status !== "prepared" && att.status !== "bound")) continue;
    const exec = isRecord(att.execution) ? att.execution : undefined;
    return {
      nodeId,
      attemptId: typeof att.id === "string" ? att.id : `${nodeId}#?`,
      status: att.status,
      executionMode: spec.executionMode,
      skill: spec.skill,
      executor: typeof exec?.body === "string" ? exec.body : undefined,
      readonly: spec.readonly,
      writeScope: spec.writeScope,
    };
  }
  return null;
}

function extractLastExecutor(attempts: unknown): string | undefined {
  if (!Array.isArray(attempts)) return undefined;
  for (let i = attempts.length - 1; i >= 0; i -= 1) {
    const att = attempts[i];
    if (!isRecord(att)) continue;
    const exec = isRecord(att.execution) ? att.execution : undefined;
    if (typeof exec?.body === "string" && exec.body.trim()) return exec.body;
  }
  return undefined;
}

function parseNodeSpecSummary(rawSpec: unknown): {
  executionMode: string;
  skill?: string;
  readonly: boolean;
  maxVisits?: number;
  writeScope: string[];
} {
  const spec = isRecord(rawSpec) ? rawSpec : {};
  const executionMode = typeof spec.execution === "string" ? spec.execution : "coordinator";
  const skill = typeof spec.skill === "string" && spec.skill.trim() ? spec.skill : undefined;
  const maxVisits = typeof spec.max_visits === "number" && Number.isFinite(spec.max_visits) ? spec.max_visits : undefined;
  const writeScope = Array.isArray(spec.write_scope)
    ? spec.write_scope.filter((s): s is string => typeof s === "string")
    : [];
  return { executionMode, skill, readonly: spec.readonly === true, maxVisits, writeScope };
}

function extractEdgeNodeTargets(rawEdges: unknown): string[] {
  if (!Array.isArray(rawEdges)) return [];
  const targets: string[] = [];
  for (const edge of rawEdges) {
    if (!isRecord(edge) || !isRecord(edge.target)) continue;
    if (edge.target.kind === "node" && typeof edge.target.node_id === "string") {
      targets.push(edge.target.node_id);
    }
  }
  return targets;
}

export function orderWorkflowNodeIds(
  entryIds: readonly string[],
  nodesMap: Readonly<Record<string, unknown>>,
  getEdges: (rawNode: unknown) => unknown,
): string[] {
  const allIds = Object.keys(nodesMap);
  const visited = new Set<string>();
  const ordered: string[] = [];
  const queue: string[] = [];

  for (const id of entryIds) {
    if (id in nodesMap && !visited.has(id)) {
      visited.add(id);
      queue.push(id);
    }
  }
  while (queue.length > 0) {
    const id = queue.shift()!;
    ordered.push(id);
    for (const nextId of extractEdgeNodeTargets(getEdges(nodesMap[id]))) {
      if (nextId in nodesMap && !visited.has(nextId)) {
        visited.add(nextId);
        queue.push(nextId);
      }
    }
  }
  for (const id of allIds) {
    if (!visited.has(id)) ordered.push(id);
  }
  return ordered;
}

function parseEntryIds(parsed: Record<string, unknown>): string[] {
  const wf = isRecord(parsed.workflow) ? parsed.workflow : undefined;
  const rawEntry = wf?.entry ?? parsed.entry;
  if (typeof rawEntry === "string" && rawEntry.trim()) return [rawEntry.trim()];
  if (Array.isArray(rawEntry)) return rawEntry.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
  return [];
}

function parseNodeDetails(
  nodesRaw: Record<string, unknown>,
  entryIds: readonly string[] = [],
): {
  nodeStats: WorkflowNodeStats;
  nodes: WorkflowNodeSnapshot[];
  activeAttempts: WorkflowActiveAttempt[];
  readyNodes: WorkflowReadyNode[];
} {
  const counts = { done: 0, running: 0, ready: 0, waiting_decision: 0, pending: 0 };
  const nodes: WorkflowNodeSnapshot[] = [];
  const activeAttempts: WorkflowActiveAttempt[] = [];
  const readyNodes: WorkflowReadyNode[] = [];
  const orderedIds = orderWorkflowNodeIds(entryIds, nodesRaw, (raw) => (isRecord(raw) && isRecord(raw.spec) ? raw.spec.edges : undefined));

  for (const nodeId of orderedIds) {
    const rawNode = nodesRaw[nodeId];
    if (!isRecord(rawNode)) continue;
    const status = typeof rawNode.status === "string" ? rawNode.status : "pending";
    if (status in counts) counts[status as keyof typeof counts] += 1;
    else counts.pending += 1;

    const spec = parseNodeSpecSummary(rawNode.spec);
    const visits = Array.isArray(rawNode.attempts)
      ? rawNode.attempts.length
      : typeof rawNode.visits === "number" && Number.isFinite(rawNode.visits)
        ? rawNode.visits
        : 0;
    const lastExecutor = extractLastExecutor(rawNode.attempts);
    nodes.push({
      nodeId,
      status,
      executionMode: spec.executionMode,
      skill: spec.skill,
      readonly: spec.readonly,
      visits,
      ...(spec.maxVisits !== undefined ? { maxVisits: spec.maxVisits } : {}),
      ...(lastExecutor ? { lastExecutor } : {}),
    });
    if (status === "ready") {
      readyNodes.push({ nodeId, executionMode: spec.executionMode, skill: spec.skill, readonly: spec.readonly });
    }
    const active = extractActiveAttempt(nodeId, rawNode.attempts, spec);
    if (active) activeAttempts.push(active);
  }

  const total = counts.done + counts.running + counts.ready + counts.waiting_decision + counts.pending;
  return {
    nodeStats: {
      total,
      done: counts.done,
      running: counts.running,
      ready: counts.ready,
      waitingDecision: counts.waiting_decision,
      pending: counts.pending,
    },
    nodes,
    activeAttempts,
    readyNodes,
  };
}

function parsePendingDecisions(decisionsRaw: unknown): WorkflowPendingDecision[] {
  if (!isRecord(decisionsRaw)) return [];
  const out: WorkflowPendingDecision[] = [];
  for (const [id, raw] of Object.entries(decisionsRaw)) {
    if (!isRecord(raw) || raw.status !== "pending") continue;
    out.push({
      id: typeof raw.id === "string" ? raw.id : id,
      nodeId: typeof raw.node_id === "string" ? raw.node_id : "unknown",
      promptPreview: formatDecisionPromptPreview(raw.prompt),
    });
  }
  return out;
}

function parseBudgetState(rawBudget: unknown): { used: number; limit?: number } {
  const budgetRaw = isRecord(rawBudget) ? rawBudget : {};
  const used = typeof budgetRaw.used === "number" && Number.isFinite(budgetRaw.used) ? budgetRaw.used : 0;
  const limit = typeof budgetRaw.limit === "number" && Number.isFinite(budgetRaw.limit) ? budgetRaw.limit : undefined;
  return limit !== undefined ? { used, limit } : { used };
}

function isValidRunEnvelope(parsed: Record<string, unknown>): boolean {
  return (
    parsed.schema_version === TWL_RUN_SCHEMA &&
    typeof parsed.workflow_id === "string" &&
    typeof parsed.run_id === "string" &&
    isValidRunStatus(parsed.status) &&
    typeof parsed.revision === "number" &&
    Number.isFinite(parsed.revision) &&
    isRecord(parsed.nodes)
  );
}

function readOptionalString(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

export function readWorkflowRunSnapshot(
  runPath: string,
  options?: { rootBoundary?: string },
): WorkflowRunSnapshot | null {
  const absPath = resolve(runPath);
  if (options?.rootBoundary && hasSymlinkRelativeAncestor(absPath, options.rootBoundary)) {
    return null;
  }
  const parsed = readRegularJsonNoFollow(absPath);
  if (!parsed || !isValidRunEnvelope(parsed)) return null;

  const { nodeStats, nodes, activeAttempts, readyNodes } = parseNodeDetails(
    parsed.nodes as Record<string, unknown>,
    parseEntryIds(parsed),
  );
  return {
    runPath: canonicalizePathBestEffort(absPath),
    runRef: readOptionalString(parsed.run_ref, absPath),
    workflowId: parsed.workflow_id as string,
    runId: parsed.run_id as string,
    repoRoot: readOptionalString(parsed.repo_root),
    runsDir: readOptionalString(parsed.runs_dir),
    status: parsed.status as WorkflowRunStatus,
    revision: parsed.revision as number,
    finishReached: parsed.finish_reached === true,
    blockReason: typeof parsed.block_reason === "string" ? parsed.block_reason : undefined,
    budget: parseBudgetState(parsed.budget),
    nodeStats,
    nodes,
    activeAttempts,
    readyNodes,
    pendingDecisions: parsePendingDecisions(parsed.decisions),
    updatedAt: readOptionalString(parsed.updated_at),
  };
}

function isRealDir(dirPath: string): boolean {
  try {
    const st = lstatSync(dirPath);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

export interface WorkflowRunDiscoveryCacheEntry {
  readonly statKey: string;
  readonly snapshot: WorkflowRunSnapshot | null;
}

function collectRunFileCandidates(runsRoot: string): Array<{ filePath: string; mtimeMs: number; statKey: string }> {
  const candidates: Array<{ filePath: string; mtimeMs: number; statKey: string }> = [];
  let wfDirs: string[];
  try {
    wfDirs = readdirSync(runsRoot);
  } catch {
    return [];
  }
  for (const wfName of wfDirs) {
    if (candidates.length >= MAX_DISCOVERY_STAT_ENTRIES) break;
    const wfDir = join(runsRoot, wfName);
    if (!isRealDir(wfDir)) continue;
    let runDirs: string[];
    try {
      runDirs = readdirSync(wfDir);
    } catch {
      continue;
    }
    for (const runName of runDirs) {
      if (candidates.length >= MAX_DISCOVERY_STAT_ENTRIES) break;
      const runDir = join(wfDir, runName);
      if (!isRealDir(runDir)) continue;
      const filePath = join(runDir, "run.json");
      try {
        const st = lstatSync(filePath);
        if (st.isFile() && !st.isSymbolicLink()) {
          candidates.push({ filePath, mtimeMs: st.mtimeMs, statKey: `${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${st.size}` });
        }
      } catch (err) {
        void err;
      }
    }
  }
  return candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function readSnapshotCached(
  filePath: string, statKey: string, root: string, cache?: Map<string, WorkflowRunDiscoveryCacheEntry>,
): WorkflowRunSnapshot | null {
  const hit = cache?.get(filePath);
  if (hit && hit.statKey === statKey) return hit.snapshot;
  const snap = readWorkflowRunSnapshot(filePath, { rootBoundary: root });
  cache?.set(filePath, { statKey, snapshot: snap });
  return snap;
}

export function discoverActiveWorkflowRuns(
  cwd: string, options?: { maxRuns?: number; includeBlocked?: boolean; cache?: Map<string, WorkflowRunDiscoveryCacheEntry> },
): WorkflowRunSnapshot[] {
  const root = resolve(cwd);
  const dotDir = join(root, ".tea-workflow");
  const runsRoot = join(dotDir, "runs");
  const cache = options?.cache;
  if (!isRealDir(dotDir) || !isRealDir(runsRoot)) { cache?.clear(); return []; }
  const candidates = collectRunFileCandidates(runsRoot).slice(0, Math.min(options?.maxRuns ?? MAX_DISCOVERY_CANDIDATES, MAX_DISCOVERY_CANDIDATES));
  const includeBlocked = Boolean(options?.includeBlocked);
  const seenPaths = cache ? new Set<string>() : undefined;
  const active: WorkflowRunSnapshot[] = [];
  for (const { filePath, statKey } of candidates) {
    seenPaths?.add(filePath);
    const snap = readSnapshotCached(filePath, statKey, root, cache);
    if (snap && (snap.status === "active" || (includeBlocked && snap.status === "blocked"))) active.push(snap);
  }
  if (cache && seenPaths) for (const key of cache.keys()) if (!seenPaths.has(key)) cache.delete(key);
  return active.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function extractWorkflowInvocationArgs(
  head: { bin: string; args: string[] },
  customBinName?: string,
): string[] | null {
  if (head.bin === "tea-workflow" || head.bin === "tea-workflow.exe") return head.args;
  if (customBinName && head.bin === customBinName) return head.args;
  if ((head.bin === "tea" || head.bin === "tea.exe") && head.args[0] === "workflow") {
    return head.args.slice(1);
  }
  return null;
}

function parseRunAndRootFlags(args: readonly string[]): { runArgs: string[]; repoRoot?: string } {
  const runArgs: string[] = [];
  let repoRoot: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--run" && args[i + 1]) {
      runArgs.push(args[++i] ?? "");
    } else if (arg.startsWith("--run=") && arg.length > 6) {
      runArgs.push(arg.slice(6));
    } else if (arg === "--repo-root" && args[i + 1]) {
      repoRoot = args[++i];
    } else if (arg.startsWith("--repo-root=") && arg.length > 12) {
      repoRoot = arg.slice(12);
    }
  }
  return { runArgs, repoRoot };
}

function tryExtractRunRefFromJson(raw: string): string | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed) && typeof parsed.run_ref === "string" && parsed.run_ref.trim()) {
      return parsed.run_ref.trim();
    }
  } catch (err) {
    void err;
  }
  return null;
}

function extractRunRefsFromOutput(outputText: string): string[] {
  const refs: string[] = [];
  const trimmed = outputText.trim();
  if (!trimmed) return refs;

  const direct = tryExtractRunRefFromJson(trimmed);
  if (direct) {
    refs.push(direct);
  } else {
    for (let idx = trimmed.indexOf("{"); idx >= 0; idx = trimmed.indexOf("{", idx + 1)) {
      if (idx > 0 && trimmed[idx - 1] !== "\n" && trimmed[idx - 1] !== "\r") continue;
      const found = tryExtractRunRefFromJson(trimmed.slice(idx));
      if (found) {
        refs.push(found);
        break;
      }
    }
  }

  const plainMatch = /^run_ref:\s*(.+)$/m.exec(trimmed);
  if (plainMatch?.[1]?.trim()) refs.push(plainMatch[1].trim());
  return refs;
}

interface ScannedCommandHints {
  matched: boolean;
  candidates: Array<{ raw: string; baseDir: string }>;
  lastBaseDir: string;
}

function scanCommandForWorkflowHints(
  command: string,
  initialCwd: string,
  customBinName: string | undefined,
  depth = 0,
): ScannedCommandHints {
  const result: ScannedCommandHints = { matched: false, candidates: [], lastBaseDir: initialCwd };
  if (depth > 3) return result;
  let currentCwd = initialCwd;

  for (const segment of splitShellSegments(command)) {
    const head = parseCommandHead(segment);
    if (!head) continue;
    if (head.bin === "cd" && head.args[0] && !head.args[0].startsWith("-")) {
      currentCwd = isAbsolute(head.args[0]) ? resolve(head.args[0]) : resolve(currentCwd, head.args[0]);
      continue;
    }
    const nested = extractNestedShellCommand(head.bin, head.args);
    if (nested) {
      const sub = scanCommandForWorkflowHints(nested, currentCwd, customBinName, depth + 1);
      if (sub.matched) {
        result.matched = true;
        result.candidates.push(...sub.candidates);
        result.lastBaseDir = sub.lastBaseDir;
      }
      continue;
    }
    const wfArgs = extractWorkflowInvocationArgs(head, customBinName);
    if (!wfArgs) continue;
    result.matched = true;
    const parsed = parseRunAndRootFlags(wfArgs);
    const segBase = parsed.repoRoot ? resolve(currentCwd, parsed.repoRoot) : currentCwd;
    result.lastBaseDir = segBase;
    for (const runArg of parsed.runArgs) {
      result.candidates.push({ raw: runArg, baseDir: segBase });
    }
  }
  return result;
}

export function extractWorkflowRunHintsFromBash(
  command: string,
  outputText: string,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const customOverride = env.TEA_WORKFLOW_BIN?.trim();
  const customBinName = customOverride ? basename(customOverride).toLowerCase() : undefined;
  const scanned = scanCommandForWorkflowHints(command, resolve(cwd), customBinName);
  if (!scanned.matched) return [];

  for (const ref of extractRunRefsFromOutput(outputText)) {
    scanned.candidates.push({ raw: ref, baseDir: scanned.lastBaseDir });
  }

  const seen = new Set<string>();
  const verified: string[] = [];
  for (const { raw, baseDir } of scanned.candidates) {
    const resolved = isAbsolute(raw) ? resolve(raw) : resolve(baseDir, raw);
    const snap = readWorkflowRunSnapshot(resolved);
    if (snap && !seen.has(snap.runPath)) {
      seen.add(snap.runPath);
      verified.push(snap.runPath);
    }
  }
  return verified;
}
