import { basename } from "node:path";
import { sanitizeTerminalInlineText } from "../../core/guard/terminal-sanitize.js";
import { clipRedactedPreview } from "../../core/guard/redacted-preview.js";
import { formatExpandCue } from "../../core/tui/action-hint.js";
import { measureVisibleWidth, truncateAnsiToWidth } from "../../core/tui/tui-primitives.js";

export type ToolGroupCategory = "explore" | "edit" | "run" | `tool:${string}`;

export interface ToolTimelineTheme {
  fg(color: string, text: string): string;
  bold(text: string): string;
}

export interface ToolGroupNode {
  readonly id: string;
  readonly toolName: string;
  readonly category: ToolGroupCategory;
  epoch: number;
  label: string;
  diffStats?: { readonly added: number; readonly removed: number };
  isPartial: boolean;
  isError: boolean;
  expanded: boolean;
  invalidate?: () => void;
  groupId: number;
}

const EXPLORE_TOOLS = new Set(["read", "ls", "find", "grep"]);
const EDIT_TOOLS = new Set(["edit", "write"]);
const RUN_TOOLS = new Set(["bash", "powershell"]);
const MAX_VISIBLE_FILE_LABELS = 3;
const FOLD_THRESHOLD_GROUPS = 5;
const FOLD_HEAD_GROUPS = 2;
const FOLD_TAIL_GROUPS = 2;

export function classifyToolCategory(toolName: string): ToolGroupCategory {
  if (EXPLORE_TOOLS.has(toolName)) return "explore";
  if (EDIT_TOOLS.has(toolName)) return "edit";
  if (RUN_TOOLS.has(toolName)) return "run";
  return `tool:${toolName}`;
}

export function countDiffLineStats(diff: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) removed += 1;
  }
  return { added, removed };
}

export function normalizeInlineText(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

function shortPathLabel(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) return "(file)";
  const trimmed = raw.trim().replace(/\/+$/, "");
  const name = basename(trimmed) || trimmed;
  return clipRedactedPreview(normalizeInlineText(name), 100) || "(file)";
}

function extractPatternLabel(rec: Record<string, unknown>, isGrep: boolean): string {
  const pattern = typeof rec.pattern === "string" ? normalizeInlineText(rec.pattern) : "";
  if (!pattern) return shortPathLabel(rec.path);
  const clipped = clipRedactedPreview(pattern, 48);
  return isGrep ? `/${clipped}/` : clipped;
}

function extractCommandLabel(rec: Record<string, unknown>, fallback: string): string {
  const cmd = typeof rec.command === "string" ? normalizeInlineText(rec.command) : "";
  return cmd ? clipRedactedPreview(cmd, 180) : fallback;
}

export function formatToolDisplayName(toolName: string): string {
  const clean = sanitizeTerminalInlineText(toolName);
  if (clean === "read_referenced_session") return "session_ref";
  const mcp = /^mcp__(.+?)__(.+)$/.exec(clean);
  return mcp ? `${mcp[1]}/${mcp[2]}` : clean;
}

function extractCodemodeLabel(rec: Record<string, unknown>): string {
  const raw = typeof rec.code === "string" ? rec.code : "";
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !line.startsWith("//"));
  return firstLine ? clipRedactedPreview(normalizeInlineText(firstLine), 80) : "script";
}

function extractGenericTargetLabel(rec: Record<string, unknown>, fallback: string): string {
  const keys = [
    "path",
    "file_path",
    "query",
    "url",
    "command",
    "pattern",
    "name",
    "skill",
    "id",
    "title",
    "repo",
    "symbol",
  ] as const;
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === "string" && val.trim()) {
      return clipRedactedPreview(normalizeInlineText(val), 100);
    }
  }
  return fallback;
}

const TARGET_LABEL_EXTRACTORS: Readonly<Record<string, (rec: Record<string, unknown>, toolName: string) => string>> = {
  read: (rec) => shortPathLabel(rec.file_path ?? rec.path),
  edit: (rec) => shortPathLabel(rec.file_path ?? rec.path),
  write: (rec) => shortPathLabel(rec.file_path ?? rec.path),
  ls: (rec) => shortPathLabel(rec.file_path ?? rec.path),
  find: (rec) => extractPatternLabel(rec, false),
  grep: (rec) => extractPatternLabel(rec, true),
  workflow_draft: (rec) =>
    clipRedactedPreview(
      normalizeInlineText(`${typeof rec.action === "string" ? rec.action : "draft"} ${typeof rec.name === "string" ? rec.name : ""}`),
      100,
    ),
  workflow_step: (rec) => {
    const action = typeof rec.action === "string" ? rec.action : "step";
    const workflow = action === "start" && typeof rec.workflow === "string" && rec.workflow.trim() ? ` ${rec.workflow.trim()}` : "";
    const node = typeof rec.nodeId === "string" && rec.nodeId ? ` ${rec.nodeId}` : "";
    const agent = typeof rec.agent === "string" && rec.agent ? ` @${rec.agent}` : "";
    return clipRedactedPreview(normalizeInlineText(`${action}${workflow}${node}${agent}`), 100);
  },
  bash: (rec, name) => extractCommandLabel(rec, name),
  powershell: (rec, name) => extractCommandLabel(rec, name),
  codemode: (rec) => extractCodemodeLabel(rec),
  lens: (rec) => {
    const action = typeof rec.action === "string" ? rec.action : "query";
    if (action === "rename") {
      const target = typeof rec.target === "string" ? rec.target.trim() : "";
      const next = typeof rec.new_name === "string" ? rec.new_name.trim() : "";
      return clipRedactedPreview(normalizeInlineText(`rename ${target}${next ? ` → ${next}` : ""}`), 100);
    }
    const subject =
      typeof rec.target === "string" && rec.target.trim()
        ? rec.target.trim()
        : typeof rec.path === "string" && rec.path.trim()
          ? rec.path.trim()
          : Array.isArray(rec.files) && rec.files.length > 0
            ? String(rec.files[0])
            : "";
    return clipRedactedPreview(normalizeInlineText(subject ? `${action} ${subject}` : action), 100);
  },
  read_referenced_session: (rec) => {
    const ref = typeof rec.ref === "string" && rec.ref.trim() ? rec.ref.trim().slice(0, 8) : "session";
    const action = typeof rec.action === "string" ? rec.action : "inspect";
    if (action === "search" && typeof rec.query === "string" && rec.query.trim()) {
      return clipRedactedPreview(normalizeInlineText(`${ref} · search "${rec.query.trim()}"`), 100);
    }
    if (action === "read_turns") {
      const start = typeof rec.startTurn === "number" ? Math.max(1, Math.floor(rec.startTurn)) : 1;
      const end = typeof rec.endTurn === "number" ? Math.max(start, Math.floor(rec.endTurn)) : start + 4;
      return clipRedactedPreview(`${ref} · turns ${start}-${end}`, 100);
    }
    return clipRedactedPreview(`${ref} · ${action}`, 100);
  },
};

export function extractToolTargetLabel(toolName: string, args: unknown): string {
  const rec = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
  const extractor = TARGET_LABEL_EXTRACTORS[toolName];
  return extractor ? extractor(rec, toolName) : extractGenericTargetLabel(rec, toolName);
}

function buildUniqueLabelsSummary(labels: readonly string[]): { uniqueCount: number; preview: string } {
  const counts = new Map<string, number>();
  for (const label of labels) {
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const entries = Array.from(counts.entries());
  if (entries.length <= MAX_VISIBLE_FILE_LABELS) {
    const parts = entries.map(([label, count]) => (count > 1 ? `${label} ×${count}` : label));
    return { uniqueCount: entries.length, preview: parts.join(", ") };
  }
  const head = entries.slice(0, MAX_VISIBLE_FILE_LABELS).map(([label]) => label);
  return { uniqueCount: entries.length, preview: `${head.join(", ")}, +${entries.length - MAX_VISIBLE_FILE_LABELS}` };
}

function sharedCommandPrefix(commands: readonly string[]): string | undefined {
  if (commands.length < 2) return undefined;
  const first = commands[0] ?? "";
  let prefixLen = first.length;
  for (let i = 1; i < commands.length; i += 1) {
    const cur = commands[i] ?? "";
    const limit = Math.min(prefixLen, cur.length);
    let j = 0;
    while (j < limit && first[j] === cur[j]) j += 1;
    prefixLen = j;
    if (prefixLen < 12) return undefined;
  }
  const prefix = first.slice(0, Math.min(prefixLen, 24)).trimEnd();
  return prefix.length >= 12 ? prefix : undefined;
}

function buildRunGroupSummary(
  nodes: readonly ToolGroupNode[],
  anyPartial: boolean,
): { action: string; rawDetail: string; repeatSuffix?: string } {
  const last = nodes[nodes.length - 1]!;
  const count = nodes.length;
  if (count === 1) {
    return { action: anyPartial ? "Running" : "Ran", rawDetail: last.label };
  }
  const labels = nodes.map((n) => n.label);
  const verb = anyPartial ? `Running ${count} commands` : `Ran ${count} commands`;
  if (labels.every((l) => l === labels[0]) && last.label) {
    return { action: verb, rawDetail: last.label, repeatSuffix: ` ×${count}` };
  }
  const shared = sharedCommandPrefix(labels);
  if (shared) {
    return { action: verb, rawDetail: shared, repeatSuffix: `... ×${count}` };
  }
  return last.label
    ? { action: verb, rawDetail: last.label, repeatSuffix: `, +${count - 1}` }
    : { action: verb, rawDetail: "" };
}

function buildEditGroupSummary(
  nodes: readonly ToolGroupNode[],
  anyPartial: boolean,
): { action: string; rawDetail: string; diffStats?: { readonly added: number; readonly removed: number } } {
  const last = nodes[nodes.length - 1]!;
  const { uniqueCount, preview } = buildUniqueLabelsSummary(nodes.map((n) => n.label));
  const noun = uniqueCount === 1 ? "file" : "files";
  const verb = anyPartial ? `Editing ${uniqueCount} ${noun}` : `Edited ${uniqueCount} ${noun}`;
  return { action: verb, rawDetail: preview, diffStats: nodes.length === 1 ? last.diffStats : undefined };
}

function buildExploreGroupSummary(
  nodes: readonly ToolGroupNode[],
  anyPartial: boolean,
): { action: string; rawDetail: string } {
  const last = nodes[nodes.length - 1]!;
  const count = nodes.length;
  const { uniqueCount, preview } = buildUniqueLabelsSummary(nodes.map((n) => n.label));
  if (nodes.every((n) => n.toolName === "read")) {
    const noun = uniqueCount === 1 ? "file" : "files";
    return { action: `${anyPartial ? "Exploring" : "Explored"} ${uniqueCount} ${noun}`, rawDetail: preview };
  }
  if (count === 1 && last.toolName === "grep") return { action: anyPartial ? "Searching" : "Searched", rawDetail: last.label };
  if (count === 1 && last.toolName === "find") return { action: anyPartial ? "Finding" : "Found", rawDetail: last.label };
  const noun = count === 1 ? "item" : "items";
  return { action: `${anyPartial ? "Exploring" : "Explored"} ${count} ${noun}`, rawDetail: preview };
}

const CUSTOM_TOOL_VERBS: Readonly<Record<string, readonly [string, string]>> = {
  web_search: ["Searching web", "Searched web"],
  web_fetch: ["Fetching", "Fetched"],
};

function buildCustomToolGroupSummary(
  last: ToolGroupNode,
  count: number,
  anyPartial: boolean,
): { action: string; rawDetail: string } {
  const customVerbs = CUSTOM_TOOL_VERBS[last.toolName];
  if (customVerbs) {
    const verb = anyPartial ? customVerbs[0] : customVerbs[1];
    return { action: count > 1 ? `${verb} ×${count}` : verb, rawDetail: last.label === last.toolName ? "" : last.label };
  }
  const toolLabel = formatToolDisplayName(last.toolName);
  const prefix = anyPartial ? "Running" : "Ran";
  const action = count > 1 ? `${prefix} ${toolLabel} ×${count}` : `${prefix} ${toolLabel}`;
  const rawDetail = last.label === toolLabel || last.label === last.toolName ? "" : last.label;
  return { action, rawDetail };
}

function buildGroupHeaderAndDetail(nodes: readonly ToolGroupNode[], anyPartial: boolean): {
  action: string;
  rawDetail: string;
  repeatSuffix?: string;
  diffStats?: { readonly added: number; readonly removed: number };
} {
  const last = nodes[nodes.length - 1]!;
  if (last.isError) return { action: failedAction(last), rawDetail: last.label };
  if (last.category === "run") return buildRunGroupSummary(nodes, anyPartial);
  if (last.category === "edit") return buildEditGroupSummary(nodes, anyPartial);
  if (last.category === "explore") return buildExploreGroupSummary(nodes, anyPartial);
  return buildCustomToolGroupSummary(last, nodes.length, anyPartial);
}

function failedAction(node: ToolGroupNode): string {
  if (node.category === "run") return "Ran";
  if (node.category === "edit") return "Edited";
  if (node.category === "explore") return "Explored";
  return CUSTOM_TOOL_VERBS[node.toolName]?.[1] ?? `Ran ${formatToolDisplayName(node.toolName)}`;
}

export interface ToolBulletRenderOptions {
  readonly runningFilled?: boolean;
  readonly showExpandHint?: boolean;
  readonly expandHint?: string;
}

function fitExpandCue(label: string, budget: number, theme: ToolTimelineTheme): string {
  if (budget <= 0) return "";
  const full = formatExpandCue(label, theme);
  if (!full) return "";
  if (measureVisibleWidth(full) + 1 <= budget) return ` ${full}`;
  const key = sanitizeTerminalInlineText(label).replace(/ to expand$/i, "");
  const short = formatExpandCue(key, theme);
  return short && measureVisibleWidth(short) + 1 <= budget ? ` ${short}` : "";
}

function formatBulletDot(failed: boolean, running: boolean, filled: boolean | undefined, theme: ToolTimelineTheme): string {
  if (failed) return theme.fg("error", "●");
  if (!running) return theme.fg("success", "●");
  return filled ? theme.fg("warning", "●") : theme.fg("dim", "○");
}

export function formatGroupedToolBulletLine(
  nodes: readonly ToolGroupNode[],
  width: number,
  padX: number,
  theme: ToolTimelineTheme,
  options: ToolBulletRenderOptions = {},
): string {
  const safeWidth = Math.max(1, Math.floor(width));
  const pad = " ".repeat(Math.max(0, padX));
  const last = nodes[nodes.length - 1]!;
  const running = !last.isError && nodes.some((n) => n.isPartial);
  const { action, rawDetail, repeatSuffix = "", diffStats } = buildGroupHeaderAndDetail(nodes, running);
  const dot = formatBulletDot(last.isError, running, options.runningFilled, theme);
  const head = `${pad}${dot} ${theme.fg("toolTitle", action)}`;
  const failure = last.isError ? ` ${theme.bold(theme.fg("error", "failed"))}` : "";
  const stats = diffStats ? ` ${theme.fg("success", `+${diffStats.added}`)} ${theme.fg("error", `-${diffStats.removed}`)}` : "";
  const space = safeWidth - measureVisibleWidth(head + stats + failure);
  if (space < 0) {
    if (!failure) return truncateAnsiToWidth(head + stats, safeWidth);
    const headWidth = safeWidth - measureVisibleWidth(failure);
    return headWidth > 0 ? truncateAnsiToWidth(head, headWidth) + failure : truncateAnsiToWidth(head, safeWidth);
  }

  // Leave a readable target before spending columns on an optional shortcut.
  const overhead = 3 + measureVisibleWidth(repeatSuffix); // space and parentheses
  const targetWidth = measureVisibleWidth(rawDetail);
  const reserve = rawDetail ? overhead + Math.min(20, targetWidth) : 0;
  const showCue = !running && (options.showExpandHint ?? last.isError);
  const cue = showCue ? fitExpandCue(options.expandHint ?? "ctrl+o to expand", space - reserve, theme) : "";
  const budget = space - overhead - measureVisibleWidth(cue);
  if (!rawDetail || budget < Math.min(2, targetWidth)) return head + stats + failure + cue;
  const target = truncateAnsiToWidth(rawDetail, budget);
  const detail = theme.fg("dim", "(") + theme.fg("muted", target + repeatSuffix);
  return `${head} ${detail}${stats}${theme.fg("dim", ")")}${failure}${cue}`;
}

function summarizeFoldedActions(middleGroups: readonly (readonly ToolGroupNode[])[]) {
  const counts = {
    explore: { noun: "read", total: 0, failed: 0 },
    edit: { noun: "edit", total: 0, failed: 0 },
    run: { noun: "command", total: 0, failed: 0 },
    other: { noun: "tool", total: 0, failed: 0 },
  };
  let total = 0;
  for (const group of middleGroups) {
    for (const node of group) {
      total += 1;
      const key = node.category === "explore" || node.category === "edit" || node.category === "run" ? node.category : "other";
      counts[key].total += 1;
      if (node.isError) counts[key].failed += 1;
    }
  }
  const parts: { label: string; failed: number }[] = [];
  let failures = 0;
  for (const bucket of Object.values(counts)) {
    if (!bucket.total) continue;
    failures += bucket.failed;
    const count = `${bucket.total} ${bucket.noun}${bucket.total === 1 ? "" : "s"}`;
    const label = bucket.failed ? `${count}: ${bucket.failed} failed` : count;
    parts.push({ label, failed: bucket.failed });
  }
  return { total, failures, parts };
}

export function formatFoldedActionsLine(
  middleGroups: readonly (readonly ToolGroupNode[])[],
  width: number,
  padX: number,
  theme: ToolTimelineTheme,
): string {
  const safeWidth = Math.max(1, Math.floor(width));
  const pad = " ".repeat(Math.max(0, padX));
  const { total, failures, parts } = summarizeFoldedActions(middleGroups);
  const noun = total === 1 ? "action" : "actions";
  const lead = `… ${total} more ${noun}`;
  const details = parts.map(({ label, failed }) => theme.fg(failed ? "error" : "dim", label));
  const body = details.length ? theme.fg("dim", " (") + details.join(theme.fg("dim", ", ")) + theme.fg("dim", ")") : "";
  const summary = pad + theme.fg("dim", lead) + body + theme.fg("dim", " …");
  if (!failures || measureVisibleWidth(summary) <= safeWidth) return truncateAnsiToWidth(summary, safeWidth);
  const failed = theme.fg("error", `${failures} failed`);
  const compact = `${pad}${theme.fg("dim", lead)} · ${failed}`;
  return measureVisibleWidth(compact) <= safeWidth ? compact : truncateAnsiToWidth(pad + failed, safeWidth);
}

export function formatEpochToolLines(
  groups: readonly (readonly ToolGroupNode[])[],
  width: number,
  padX: number,
  theme: ToolTimelineTheme,
  options: { readonly runningFilled?: boolean; readonly showExpandHint?: boolean; readonly expandHint?: string } = {},
): string[] {
  if (groups.length === 0) return [];
  const allowExpandHint = options.showExpandHint !== false;
  const renderBullet = (members: readonly ToolGroupNode[], isLast: boolean) =>
    formatGroupedToolBulletLine(members, width, padX, theme, {
      runningFilled: options.runningFilled,
      showExpandHint: allowExpandHint && (isLast || Boolean(members[members.length - 1]?.isError)),
      ...(options.expandHint ? { expandHint: options.expandHint } : {}),
    });

  if (groups.length <= FOLD_THRESHOLD_GROUPS) {
    return groups.map((members, idx) => renderBullet(members, idx === groups.length - 1));
  }
  const head = groups.slice(0, FOLD_HEAD_GROUPS);
  const middle = groups.slice(FOLD_HEAD_GROUPS, groups.length - FOLD_TAIL_GROUPS);
  const tail = groups.slice(groups.length - FOLD_TAIL_GROUPS);
  return [
    ...head.map((members) => renderBullet(members, false)),
    formatFoldedActionsLine(middle, width, padX, theme),
    ...tail.map((members, idx) => renderBullet(members, idx === tail.length - 1)),
  ];
}
