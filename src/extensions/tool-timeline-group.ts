import { basename } from "node:path";
import { clipRedactedPreview } from "../core/subagent-activity.js";
import { formatExpandCue } from "../core/tui/action-hint.js";
import { measureVisibleWidth, truncateAnsiToWidth } from "../core/tui-footer.js";
import { formatTurnDuration } from "./working-status-ext.js";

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
  filePath?: string;
  diffStats?: { readonly added: number; readonly removed: number };
  diffPreview?: string;
  errorTail?: readonly string[];
  outputLines?: number;
  isPartial: boolean;
  isError: boolean;
  expanded: boolean;
  invalidate?: () => void;
  groupId: number;
}

const EXPLORE_TOOLS = new Set(["read", "ls", "find", "grep"]);
const EDIT_TOOLS = new Set(["edit", "write"]);
const RUN_TOOLS = new Set(["bash", "powershell"]);
const MAX_THINKING_CACHE = 64;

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

function normalizeInlineText(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

function shortPathLabel(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) return "(file)";
  const trimmed = raw.trim().replace(/\/+$/, "");
  return basename(trimmed) || trimmed;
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
  const mcp = /^mcp__(.+?)__(.+)$/.exec(toolName);
  return mcp ? `${mcp[1]}/${mcp[2]}` : toolName;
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
  bash: (rec, name) => extractCommandLabel(rec, name),
  powershell: (rec, name) => extractCommandLabel(rec, name),
  codemode: (rec) => extractCodemodeLabel(rec),
};

export function extractToolTargetLabel(toolName: string, args: unknown): string {
  const rec = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
  const extractor = TARGET_LABEL_EXTRACTORS[toolName];
  return extractor ? extractor(rec, toolName) : extractGenericTargetLabel(rec, toolName);
}

function clipInsideParens(raw: string, maxInnerWidth: number): string {
  if (maxInnerWidth <= 0) return "";
  if (measureVisibleWidth(raw) <= maxInnerWidth) return raw;
  return truncateAnsiToWidth(raw, maxInnerWidth, "...");
}

function buildUniqueLabelsSummary(labels: readonly string[]): { uniqueCount: number; preview: string } {
  const counts = new Map<string, number>();
  for (const label of labels) {
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const entries = Array.from(counts.entries());
  const parts = entries.map(([label, count]) => (count > 1 ? `${label} ×${count}` : label));
  return { uniqueCount: entries.length, preview: parts.join(", ") };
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
    const outSuffix =
      !anyPartial && typeof last.outputLines === "number" && last.outputLines > 0
        ? ` · ${last.outputLines} ${last.outputLines === 1 ? "line" : "lines"}`
        : undefined;
    return { action: anyPartial ? "Running" : "Ran", rawDetail: last.label, ...(outSuffix ? { repeatSuffix: outSuffix } : {}) };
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
  return { action: verb, rawDetail: `+${count - 1} · ${last.label}` };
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

function buildGroupHeaderAndDetail(nodes: readonly ToolGroupNode[], anyPartial: boolean): {
  action: string;
  rawDetail: string;
  repeatSuffix?: string;
  diffStats?: { readonly added: number; readonly removed: number };
} {
  const last = nodes[nodes.length - 1]!;
  if (last.category === "run") return buildRunGroupSummary(nodes, anyPartial);
  if (last.category === "edit") return buildEditGroupSummary(nodes, anyPartial);
  if (last.category === "explore") return buildExploreGroupSummary(nodes, anyPartial);

  const count = nodes.length;
  const toolLabel = formatToolDisplayName(last.toolName);
  const prefix = anyPartial ? "Running" : "Ran";
  const action = count > 1 ? `${prefix} ${toolLabel} ×${count}` : `${prefix} ${toolLabel}`;
  const rawDetail = last.label === toolLabel || last.label === last.toolName ? "" : last.label;
  return { action, rawDetail };
}

function formatDiffStatsSuffix(diffStats: { readonly added: number; readonly removed: number }, theme: ToolTimelineTheme): { plain: string; styled: string } {
  const plain = ` +${diffStats.added} -${diffStats.removed}`;
  const styled = ` ${theme.fg("success", `+${diffStats.added}`)} ${theme.fg("error", `-${diffStats.removed}`)}`;
  return { plain, styled };
}

export type ToolRailPosition = "only" | "first" | "middle" | "last";

function formatRailPrefix(pad: string, rail: ToolRailPosition | undefined, theme: ToolTimelineTheme): { plain: string; styled: string } {
  if (!rail || rail === "only") return { plain: pad, styled: pad };
  const glyph = rail === "last" ? "└ " : "├ ";
  return { plain: `${pad}${glyph}`, styled: `${pad}${theme.fg("dim", glyph)}` };
}

function formatFailedToolBulletLine(
  last: ToolGroupNode,
  safeWidth: number,
  prefix: { plain: string; styled: string },
  theme: ToolTimelineTheme,
  showExpandHint = true,
  expandHint = "ctrl+o to expand",
): string {
  const failVerb =
    last.category === "run"
      ? "Ran"
      : last.category === "edit"
        ? "Edited"
        : last.category === "explore"
          ? "Explored"
          : `Ran ${formatToolDisplayName(last.toolName)}`;
  const dot = theme.fg("error", "●");
  const headPlain = `${prefix.plain}● ${failVerb}`;
  const headStyled = `${prefix.styled}${dot} ${theme.fg("toolTitle", failVerb)}`;
  const cue = showExpandHint ? formatExpandCue(expandHint, theme) : "";
  const tailPlain = showExpandHint && expandHint ? ` failed (${expandHint})` : " failed";
  const tailStyled = cue ? ` ${theme.fg("error", "failed")} ${cue}` : ` ${theme.fg("error", "failed")}`;
  const innerBudget = safeWidth - measureVisibleWidth(headPlain) - measureVisibleWidth(tailPlain) - 3;
  if (innerBudget >= 6 && last.label) {
    const clipped = clipInsideParens(last.label, innerBudget);
    return `${headStyled} ${theme.fg("dim", `(${clipped})`)}${tailStyled}`;
  }
  return truncateAnsiToWidth(`${headStyled}${tailStyled}`, safeWidth);
}

export interface ToolBulletRenderOptions {
  readonly runningFilled?: boolean;
  readonly showExpandHint?: boolean;
  readonly expandHint?: string;
  readonly rail?: ToolRailPosition;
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
  const prefix = formatRailPrefix(pad, options.rail, theme);
  const last = nodes[nodes.length - 1]!;
  if (last.isError) return formatFailedToolBulletLine(last, safeWidth, prefix, theme, options.showExpandHint, options.expandHint);

  const anyPartial = nodes.some((n) => n.isPartial);
  const { action, rawDetail, repeatSuffix, diffStats } = buildGroupHeaderAndDetail(nodes, anyPartial);
  const runningGlyph = options.runningFilled ? theme.fg("warning", "●") : theme.fg("dim", "○");
  const dot = anyPartial ? runningGlyph : theme.fg("success", "●");
  const headPlain = `${prefix.plain}${anyPartial && !options.runningFilled ? "○" : "●"} ${action}`;
  const headStyled = `${prefix.styled}${dot} ${theme.fg("toolTitle", action)}`;

  if (!rawDetail && !diffStats) {
    return truncateAnsiToWidth(headStyled, safeWidth);
  }

  const stats = diffStats ? formatDiffStatsSuffix(diffStats, theme) : undefined;
  const fixedSuffixLen = (repeatSuffix ? measureVisibleWidth(repeatSuffix) : 0) + (stats ? stats.plain.length : 0);
  const innerBudget = safeWidth - measureVisibleWidth(headPlain) - 3 - fixedSuffixLen;
  if (innerBudget < 4) {
    return truncateAnsiToWidth(`${headStyled}${stats ? stats.styled : ""}`, safeWidth);
  }

  const detailText = repeatSuffix
    ? `${clipInsideParens(rawDetail, innerBudget)}${repeatSuffix}`
    : clipInsideParens(rawDetail, innerBudget);
  const parens = `${theme.fg("dim", `(${detailText}`)}${stats ? stats.styled : ""}${theme.fg("dim", ")")}`;
  return `${headStyled} ${parens}`;
}

function buildStreamingThinkingTail(markdown: string, safeWidth: number, maxLines = 3): string[] {
  const cleanedLines = markdown
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => normalizeInlineText(line.replace(/^[#>*`\-\s]+/, "")))
    .filter((line) => line.length > 0);
  if (cleanedLines.length === 0) return [];
  const lineBudget = Math.max(12, safeWidth - 4);
  return cleanedLines.slice(-maxLines).map((line) => `│ ${clipInsideParens(line, lineBudget)}`);
}

export function formatCompactThinkingLine(
  markdown: string,
  options: { isStreaming: boolean; durationMs?: number; availableWidth: number },
): string {
  const durationLabel =
    typeof options.durationMs === "number" && options.durationMs >= 1000
      ? ` for ${formatTurnDuration(options.durationMs)}`
      : "";
  const header = options.isStreaming ? `○ Thinking${durationLabel}` : `○ Thought${durationLabel}`;
  const safeWidth = Math.max(24, Math.floor(options.availableWidth));

  if (options.isStreaming) {
    const tail = buildStreamingThinkingTail(markdown, safeWidth, 3);
    return tail.length > 0 ? [header, ...tail].join("  \n") : header;
  }

  const flat = normalizeInlineText(markdown.replace(/^[#>*`\-\s]+/gm, " "));
  if (!flat) return header;
  const innerBudget = safeWidth - measureVisibleWidth(header) - 3;
  if (innerBudget < 10) return header;
  return `${header} (${clipInsideParens(flat, innerBudget)})`;
}

export class ToolTimelineGroupTracker {
  private readonly nodes: ToolGroupNode[] = [];
  private readonly byId = new Map<string, ToolGroupNode>();
  private readonly thinkingDurations = new Map<string, number>();
  private epoch = 0;
  private nextGroupId = 1;
  private historyPositions?: ReadonlyMap<string, number>;
  private messageStart = 0;

  reset(historyPositions?: ReadonlyMap<string, number>, keepRendered = false): void {
    const rendered = keepRendered ? this.nodes.filter((node) => historyPositions?.has(node.id)) : [];
    this.nodes.length = 0;
    this.byId.clear();
    this.thinkingDurations.clear();
    this.epoch = 0;
    this.nextGroupId = 1;
    this.historyPositions = historyPositions;
    for (const node of rendered) this.upsert(node);
    this.messageStart = this.nodes.length;
  }

  bumpEpoch(): void {
    this.epoch += 1;
  }

  startAssistantMessage(): void {
    this.messageStart = this.nodes.length;
  }

  separateNarration(): void {
    // Pi places the assistant text before all its calls, even when it streams last.
    const first = this.nodes[this.messageStart];
    if (!first) return this.bumpEpoch();
    const previous = this.nodes[this.messageStart - 1];
    if (!previous || previous.epoch !== first.epoch) return;
    const affected = this.getEpochNodes(first.epoch);
    this.bumpEpoch();
    const groupId = this.nextGroupId++;
    for (const node of this.nodes.slice(this.messageStart)) {
      node.epoch++;
      if (node.groupId === previous.groupId) node.groupId = groupId;
    }
    this.scheduleInvalidate(affected);
  }

  recordThinkingDuration(markdown: string, durationMs: number): void {
    const key = normalizeInlineText(markdown).slice(0, 96);
    if (!key) return;
    if (this.thinkingDurations.size >= MAX_THINKING_CACHE) {
      const oldest = this.thinkingDurations.keys().next().value;
      if (oldest !== undefined) this.thinkingDurations.delete(oldest);
    }
    this.thinkingDurations.set(key, Math.max(0, durationMs));
  }

  lookupThinkingDuration(markdown: string): number | undefined {
    const key = normalizeInlineText(markdown).slice(0, 96);
    return key ? this.thinkingDurations.get(key) : undefined;
  }

  private scheduleInvalidate(targets: ReadonlyArray<ToolGroupNode>, excludeId?: string): void {
    const pending = targets.filter((node) => node.id !== excludeId && node.invalidate);
    if (!pending.length) return;
    queueMicrotask(() => {
      for (const node of pending) {
        if (this.byId.get(node.id) === node) node.invalidate?.();
      }
    });
  }

  invalidateAll(): void {
    this.scheduleInvalidate(this.nodes);
  }

  getEpochNodes(epoch: number): ToolGroupNode[] {
    return this.nodes.filter((n) => n.epoch === epoch);
  }

  getLeaderGroups(id: string): ToolGroupNode[][] {
    const current = this.byId.get(id);
    if (!current) return [];
    const members = this.getEpochNodes(current.epoch);
    if (members.at(-1) !== current) return [];
    const groups: ToolGroupNode[][] = [];
    for (const node of members) {
      const last = groups.at(-1);
      if (last && last[0]?.groupId === node.groupId) last.push(node);
      else groups.push([node]);
    }
    return groups;
  }

  getGroupMembers(groupId: number): ToolGroupNode[] {
    return this.nodes.filter((n) => n.groupId === groupId);
  }

  getGroupMembersForId(id: string): ToolGroupNode[] {
    const node = this.byId.get(id);
    return node ? this.getGroupMembers(node.groupId) : [];
  }

  hasPartialNodes(): boolean {
    return this.nodes.some((n) => n.isPartial);
  }

  invalidatePartialLeaders(): void {
    const partialEpochs = new Set(this.nodes.filter((n) => n.isPartial).map((n) => n.epoch));
    for (const epoch of partialEpochs) {
      const members = this.getEpochNodes(epoch);
      const leader = members[members.length - 1];
      leader?.invalidate?.();
    }
  }

  isEpochExpanded(id: string): boolean {
    const node = this.byId.get(id);
    if (!node) return false;
    return this.getEpochNodes(node.epoch).some((n) => n.expanded);
  }

  isGroupLeader(id: string): boolean {
    const node = this.byId.get(id);
    if (!node) return true;
    const members = this.getGroupMembers(node.groupId);
    return members.length === 0 || members[members.length - 1]?.id === id;
  }

  isGroupExpanded(id: string): boolean {
    const node = this.byId.get(id);
    if (!node) return false;
    return this.getGroupMembers(node.groupId).some((n) => n.expanded);
  }

  private updateExistingNode(
    existing: ToolGroupNode,
    input: {
      label?: string;
      filePath?: string;
      isPartial: boolean;
      isError: boolean;
      expanded: boolean;
      invalidate?: () => void;
      diffStats?: { readonly added: number; readonly removed: number };
      diffPreview?: string;
      errorTail?: readonly string[];
      outputLines?: number;
    },
  ): ToolGroupNode {
    const prevExpanded = existing.expanded;
    const prevError = existing.isError;
    if (input.label !== undefined) existing.label = input.label;
    if (input.filePath !== undefined) existing.filePath = input.filePath;
    existing.isPartial = input.isPartial;
    existing.isError = input.isError;
    existing.expanded = input.expanded;
    if (input.invalidate) existing.invalidate = input.invalidate;
    if (input.diffStats) existing.diffStats = input.diffStats;
    if (input.diffPreview !== undefined) existing.diffPreview = input.diffPreview;
    if (input.errorTail !== undefined) existing.errorTail = input.errorTail;
    if (input.outputLines !== undefined) existing.outputLines = input.outputLines;

    if (!prevError && existing.isError) {
      const oldSiblings = this.getGroupMembers(existing.groupId).filter((n) => n.id !== existing.id);
      if (oldSiblings.length > 0) existing.groupId = this.nextGroupId++;
    }
    const epochNodes = this.getEpochNodes(existing.epoch);
    if (prevExpanded !== existing.expanded) {
      this.scheduleInvalidate(epochNodes, existing.id);
    } else {
      const leader = epochNodes[epochNodes.length - 1];
      if (leader && leader.id !== existing.id) this.scheduleInvalidate([leader]);
    }
    return existing;
  }

  upsert(input: {
    id: string;
    toolName: string;
    label?: string;
    filePath?: string;
    isPartial: boolean;
    isError: boolean;
    expanded: boolean;
    invalidate?: () => void;
    diffStats?: { readonly added: number; readonly removed: number };
    diffPreview?: string;
    errorTail?: readonly string[];
    outputLines?: number;
  }): ToolGroupNode {
    const existing = this.byId.get(input.id);
    if (existing) return this.updateExistingNode(existing, input);

    const category = classifyToolCategory(input.toolName);
    const prev = this.nodes.at(-1);
    const prevPosition = prev && this.historyPositions?.get(prev.id);
    const position = this.historyPositions?.get(input.id);
    if (prevPosition !== undefined && position !== prevPosition + 1) this.bumpEpoch();
    const epoch = this.epoch;
    const sameEpoch = prev !== undefined && prev.epoch === epoch;
    const canJoinPrev = sameEpoch && prev.category === category && !prev.isError && !input.isError;
    const groupId = canJoinPrev ? prev.groupId : this.nextGroupId++;

    const created: ToolGroupNode = {
      id: input.id,
      toolName: input.toolName,
      category,
      epoch,
      label: input.label ?? input.toolName,
      filePath: input.filePath,
      diffStats: input.diffStats,
      diffPreview: input.diffPreview,
      errorTail: input.errorTail,
      outputLines: input.outputLines,
      isPartial: input.isPartial,
      isError: input.isError,
      expanded: input.expanded,
      invalidate: input.invalidate,
      groupId,
    };
    this.nodes.push(created);
    this.byId.set(created.id, created);

    if (sameEpoch) this.scheduleInvalidate([prev]);
    return created;
  }
}
