export { formatCompactThinkingLine } from "./tui/thinking-preview.js";
export {
  type ToolBulletRenderOptions,
  type ToolGroupCategory,
  type ToolGroupNode,
  type ToolRailPosition,
  type ToolTimelineTheme,
  classifyToolCategory,
  countDiffLineStats,
  extractToolTargetLabel,
  formatEpochToolLines,
  formatFoldedActionsLine,
  formatGroupedToolBulletLine,
  formatToolDisplayName,
} from "./tui/tool-timeline-format.js";
import { type ToolGroupNode, classifyToolCategory } from "./tui/tool-timeline-format.js";

const MAX_THINKING_CACHE = 64;
const THINKING_KEY_PREFIX_LEN = 96;

function isWhitespaceChar(raw: string, index: number): boolean {
  const code = raw.charCodeAt(index);
  if (code <= 32) return code === 32 || (code >= 9 && code <= 13);
  return code >= 160 && /\s/.test(raw[index]!);
}

function normalizeInlinePrefix(raw: string, maxLen: number): string {
  let out = "";
  let pendingSpace = false;
  for (let i = 0; i < raw.length; i += 1) {
    if (isWhitespaceChar(raw, i)) {
      if (out.length > 0) pendingSpace = true;
      continue;
    }
    if (pendingSpace) {
      out += " ";
      pendingSpace = false;
      if (out.length >= maxLen) break;
    }
    out += raw[i]!;
    if (out.length >= maxLen) break;
  }
  return out;
}

function addToIndexList(map: Map<number, ToolGroupNode[]>, key: number, node: ToolGroupNode): void {
  const list = map.get(key);
  if (list) list.push(node);
  else map.set(key, [node]);
}

function removeFromIndexList(map: Map<number, ToolGroupNode[]>, key: number, node: ToolGroupNode): void {
  const list = map.get(key);
  if (!list) return;
  const idx = list.indexOf(node);
  if (idx >= 0) list.splice(idx, 1);
  if (list.length === 0) map.delete(key);
}

function adjustEpochCount(map: Map<number, number>, epoch: number, delta: number): void {
  if (delta === 0) return;
  const next = (map.get(epoch) ?? 0) + delta;
  if (next > 0) map.set(epoch, next);
  else map.delete(epoch);
}

export class ToolTimelineGroupTracker {
  private readonly nodes: ToolGroupNode[] = [];
  private readonly byId = new Map<string, ToolGroupNode>();
  private readonly nodesByEpoch = new Map<number, ToolGroupNode[]>();
  private readonly nodesByGroup = new Map<number, ToolGroupNode[]>();
  private readonly partialCountByEpoch = new Map<number, number>();
  private readonly expandedCountByEpoch = new Map<number, number>();
  private readonly manualEpochOverride = new Map<number, boolean>();
  private readonly epochRevisions = new Map<number, number>();
  private readonly thinkingDurations = new Map<string, number>();
  private resetVersion = 0;
  private epoch = 0;
  private nextGroupId = 1;
  private historyPositions?: ReadonlyMap<string, number>;
  private messageStart = 0;

  private touchEpoch(epoch: number): void {
    this.epochRevisions.set(epoch, (this.epochRevisions.get(epoch) ?? 0) + 1);
  }

  getEpochRenderKey(id: string, blinkFilled: boolean): string {
    const node = this.byId.get(id);
    if (!node) return `${this.resetVersion}:-1`;
    const rev = this.epochRevisions.get(node.epoch) ?? 0;
    const partial = (this.partialCountByEpoch.get(node.epoch) ?? 0) > 0;
    return partial ? `${this.resetVersion}:${node.epoch}:${rev}:${blinkFilled ? 1 : 0}` : `${this.resetVersion}:${node.epoch}:${rev}`;
  }

  reset(historyPositions?: ReadonlyMap<string, number>, keepRendered = false): void {
    const rendered = keepRendered ? this.nodes.filter((node) => historyPositions?.has(node.id)) : [];
    this.nodes.length = 0;
    this.byId.clear();
    this.nodesByEpoch.clear();
    this.nodesByGroup.clear();
    this.partialCountByEpoch.clear();
    this.expandedCountByEpoch.clear();
    this.manualEpochOverride.clear();
    this.epochRevisions.clear();
    this.thinkingDurations.clear();
    this.resetVersion += 1;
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
    const affected = [...this.getEpochNodes(first.epoch)];
    const oldEpoch = first.epoch;
    this.bumpEpoch();
    const groupId = this.nextGroupId++;
    for (let i = this.messageStart; i < this.nodes.length; i += 1) {
      const node = this.nodes[i]!;
      const prevEpoch = node.epoch;
      removeFromIndexList(this.nodesByEpoch, prevEpoch, node);
      if (node.isPartial) adjustEpochCount(this.partialCountByEpoch, prevEpoch, -1);
      if (node.expanded) adjustEpochCount(this.expandedCountByEpoch, prevEpoch, -1);
      node.epoch = prevEpoch + 1;
      addToIndexList(this.nodesByEpoch, node.epoch, node);
      if (node.isPartial) adjustEpochCount(this.partialCountByEpoch, node.epoch, 1);
      if (node.expanded) adjustEpochCount(this.expandedCountByEpoch, node.epoch, 1);
      this.touchEpoch(node.epoch);
      if (node.groupId === previous.groupId) {
        removeFromIndexList(this.nodesByGroup, node.groupId, node);
        node.groupId = groupId;
        addToIndexList(this.nodesByGroup, groupId, node);
      }
    }
    const oldOverride = this.manualEpochOverride.get(oldEpoch);
    if (oldOverride !== undefined) this.manualEpochOverride.set(oldEpoch + 1, oldOverride);
    this.touchEpoch(oldEpoch);
    this.scheduleInvalidate(affected);
  }

  recordThinkingDuration(markdown: string, durationMs: number): void {
    const key = normalizeInlinePrefix(markdown, THINKING_KEY_PREFIX_LEN);
    if (!key) return;
    if (this.thinkingDurations.size >= MAX_THINKING_CACHE) {
      const oldest = this.thinkingDurations.keys().next().value;
      if (oldest !== undefined) this.thinkingDurations.delete(oldest);
    }
    this.thinkingDurations.set(key, Math.max(0, durationMs));
  }

  lookupThinkingDuration(markdown: string): number | undefined {
    const key = normalizeInlinePrefix(markdown, THINKING_KEY_PREFIX_LEN);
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
    return this.nodesByEpoch.get(epoch) ?? [];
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
    return this.nodesByGroup.get(groupId) ?? [];
  }

  getGroupMembersForId(id: string): ToolGroupNode[] {
    const node = this.byId.get(id);
    return node ? this.getGroupMembers(node.groupId) : [];
  }

  hasPartialNodes(): boolean {
    return this.partialCountByEpoch.size > 0;
  }

  invalidatePartialLeaders(): void {
    for (const epoch of [...this.partialCountByEpoch.keys()]) {
      const members = this.getEpochNodes(epoch);
      const leader = members[members.length - 1];
      leader?.invalidate?.();
    }
  }

  isEpochExpanded(id: string): boolean {
    const node = this.byId.get(id);
    if (!node) return false;
    const override = this.manualEpochOverride.get(node.epoch);
    if (override !== undefined) return override;
    return (this.expandedCountByEpoch.get(node.epoch) ?? 0) > 0;
  }

  toggleEpochManualExpand(id: string): boolean {
    const node = this.byId.get(id);
    if (!node) return false;
    const nextExpanded = !this.isEpochExpanded(id);
    this.manualEpochOverride.set(node.epoch, nextExpanded);
    this.touchEpoch(node.epoch);
    this.scheduleInvalidate(this.getEpochNodes(node.epoch));
    return nextExpanded;
  }

  isGroupLeader(id: string): boolean {
    const node = this.byId.get(id);
    if (!node) return true;
    const members = this.getGroupMembers(node.groupId);
    return members.length === 0 || members[members.length - 1]?.id === id;
  }

  private updateExistingNode(
    existing: ToolGroupNode,
    input: {
      label?: string;
      isPartial: boolean;
      isError: boolean;
      expanded: boolean;
      invalidate?: () => void;
      diffStats?: { readonly added: number; readonly removed: number };
    },
  ): ToolGroupNode {
    const prevExpanded = existing.expanded;
    const prevPartial = existing.isPartial;
    const prevError = existing.isError;
    if (input.label !== undefined) existing.label = input.label;
    existing.isPartial = input.isPartial;
    existing.isError = input.isError;
    existing.expanded = input.expanded;
    if (input.invalidate) existing.invalidate = input.invalidate;
    if (input.diffStats) existing.diffStats = input.diffStats;

    if (prevPartial !== existing.isPartial) {
      adjustEpochCount(this.partialCountByEpoch, existing.epoch, existing.isPartial ? 1 : -1);
    }
    if (prevExpanded !== existing.expanded) {
      adjustEpochCount(this.expandedCountByEpoch, existing.epoch, existing.expanded ? 1 : -1);
      this.manualEpochOverride.delete(existing.epoch);
    }
    if (!prevError && existing.isError) {
      const oldMembers = this.getGroupMembers(existing.groupId);
      if (oldMembers.length > 1) {
        removeFromIndexList(this.nodesByGroup, existing.groupId, existing);
        existing.groupId = this.nextGroupId++;
        addToIndexList(this.nodesByGroup, existing.groupId, existing);
      }
    }
    this.touchEpoch(existing.epoch);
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
    isPartial: boolean;
    isError: boolean;
    expanded: boolean;
    invalidate?: () => void;
    diffStats?: { readonly added: number; readonly removed: number };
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
      diffStats: input.diffStats,
      isPartial: input.isPartial,
      isError: input.isError,
      expanded: input.expanded,
      invalidate: input.invalidate,
      groupId,
    };
    this.nodes.push(created);
    this.byId.set(created.id, created);
    addToIndexList(this.nodesByEpoch, epoch, created);
    addToIndexList(this.nodesByGroup, groupId, created);
    if (created.isPartial) adjustEpochCount(this.partialCountByEpoch, epoch, 1);
    if (created.expanded) adjustEpochCount(this.expandedCountByEpoch, epoch, 1);
    this.touchEpoch(epoch);

    if (sameEpoch) this.scheduleInvalidate([prev]);
    return created;
  }
}
