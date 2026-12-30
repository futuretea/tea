import { matchesKey } from "@earendil-works/pi-tui";
import { type SubagentEffort, VALID_SUBAGENT_EFFORTS } from "../../config-schema.js";

export type EffortPulseKind = "shift" | "launch" | "blip" | "cooldown";

export interface ModelPickerEffortSnapshot {
  readonly available: readonly SubagentEffort[];
  readonly selected?: SubagentEffort;
  readonly adjustable: boolean;
  readonly optional: boolean;
  readonly untouched: boolean;
  readonly fixedLabel?: string;
  readonly pulseStartedAtMs?: number;
  readonly pulseDirection?: -1 | 1;
  readonly pulseFrom?: SubagentEffort;
  readonly pulseKind?: EffortPulseKind;
}

const EFFORT_RANK: Readonly<Record<SubagentEffort, number>> = {
  off: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
};

export function classifyEffortPulse(
  prev: SubagentEffort | undefined,
  next: SubagentEffort,
  direction: -1 | 1,
): EffortPulseKind {
  if (direction === -1) return "cooldown";
  if (next === "max") return prev === "max" ? "blip" : "launch";
  return "shift";
}

export function normalizeEffortList(levels: readonly SubagentEffort[]): SubagentEffort[] {
  const seen = new Set<SubagentEffort>();
  for (const level of levels) {
    if ((VALID_SUBAGENT_EFFORTS as readonly string[]).includes(level)) seen.add(level);
  }
  return [...seen].sort((a, b) => EFFORT_RANK[a] - EFFORT_RANK[b]);
}

export function clampEffortToAvailable(
  desired: SubagentEffort | undefined,
  available: readonly SubagentEffort[],
): SubagentEffort | undefined {
  if (available.length === 0) return undefined;
  if (desired && available.includes(desired)) return desired;
  if (!desired) return available.includes("medium") ? "medium" : available[0];
  const targetRank = EFFORT_RANK[desired];
  let bestLower: SubagentEffort | undefined;
  for (const level of available) {
    if (EFFORT_RANK[level] <= targetRank) bestLower = level;
  }
  return bestLower ?? available[0];
}

export type EffortPickerAction =
  | { readonly kind: "select"; readonly effort: SubagentEffort }
  | { readonly kind: "clear" }
  | { readonly kind: "cancel" };

export class EffortPickerState {
  readonly title: string;
  readonly available: readonly SubagentEffort[];
  readonly currentEffort?: SubagentEffort;
  readonly allowClear: boolean;
  readonly clearLabel: string;
  private selected: SubagentEffort;
  private pulseStartedAtMs?: number;
  private pulseDirection?: -1 | 1;
  private pulseFrom?: SubagentEffort;
  private pulseKind?: EffortPulseKind;

  constructor(params: {
    readonly title: string;
    readonly available: readonly SubagentEffort[];
    readonly currentEffort?: SubagentEffort;
    readonly allowClear?: boolean;
    readonly clearLabel?: string;
  }) {
    this.title = params.title;
    const normalized = normalizeEffortList(params.available);
    this.available = normalized.length > 0 ? normalized : [...VALID_SUBAGENT_EFFORTS];
    this.currentEffort = params.currentEffort;
    this.allowClear = Boolean(params.allowClear);
    this.clearLabel = params.clearLabel ?? "(clear override — inherit default)";
    this.selected = clampEffortToAvailable(params.currentEffort, this.available) ?? this.available[0]!;
  }

  get selectedEffort(): SubagentEffort {
    return this.selected;
  }

  get effortSnapshot(): ModelPickerEffortSnapshot {
    const adjustable = this.available.length > 1;
    return {
      available: this.available,
      selected: this.selected,
      adjustable,
      optional: false,
      untouched: false,
      ...(!adjustable ? { fixedLabel: `${this.selected} (fixed)` } : {}),
      ...(this.pulseStartedAtMs !== undefined ? { pulseStartedAtMs: this.pulseStartedAtMs } : {}),
      ...(this.pulseDirection !== undefined ? { pulseDirection: this.pulseDirection } : {}),
      ...(this.pulseFrom !== undefined ? { pulseFrom: this.pulseFrom } : {}),
      ...(this.pulseKind !== undefined ? { pulseKind: this.pulseKind } : {}),
    };
  }

  private recordPulse(nowMs: number, dir: -1 | 1, from: SubagentEffort, kind: EffortPulseKind): void {
    this.pulseStartedAtMs = nowMs;
    this.pulseDirection = dir;
    this.pulseFrom = from;
    this.pulseKind = kind;
  }

  step(delta: -1 | 1, nowMs = Date.now()): boolean {
    const idx = this.available.indexOf(this.selected);
    const nextIdx = Math.max(0, Math.min(this.available.length - 1, idx + delta));
    if (nextIdx === idx) {
      if (delta === 1 && this.selected === "max" && this.available.length > 1) {
        this.recordPulse(nowMs, 1, "max", "blip");
        return true;
      }
      return false;
    }
    const prev = this.selected;
    const next = this.available[nextIdx]!;
    this.selected = next;
    this.recordPulse(nowMs, delta, prev, classifyEffortPulse(prev, next, delta));
    return true;
  }

  selectLevel(level: SubagentEffort, nowMs = Date.now()): boolean {
    const nextIdx = this.available.indexOf(level);
    if (nextIdx < 0) return false;
    if (level === this.selected) {
      if (level === "max" && this.available.length > 1) {
        this.recordPulse(nowMs, 1, "max", "blip");
        return true;
      }
      return false;
    }
    const prev = this.selected;
    const prevIdx = this.available.indexOf(prev);
    const dir: -1 | 1 = nextIdx >= prevIdx ? 1 : -1;
    this.selected = level;
    this.recordPulse(nowMs, dir, prev, classifyEffortPulse(prev, level, dir));
    return true;
  }

  private handleNavigationKey(data: string, nowMs: number): void {
    if (matchesKey(data, "left") || matchesKey(data, "up") || data === "h" || data === "k") {
      this.step(-1, nowMs);
      return;
    }
    if (matchesKey(data, "right") || matchesKey(data, "down") || data === "l" || data === "j") {
      this.step(1, nowMs);
      return;
    }
    if (matchesKey(data, "home") || data === "g") {
      this.selectLevel(this.available[0]!, nowMs);
      return;
    }
    if (matchesKey(data, "end") || data === "G") {
      this.selectLevel(this.available[this.available.length - 1]!, nowMs);
      return;
    }
    if (/^[1-9]$/.test(data)) {
      const target = this.available[Number(data) - 1];
      if (target) this.selectLevel(target, nowMs);
    }
  }

  handleInput(data: string, nowMs = Date.now()): EffortPickerAction | null {
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || data === "q") return { kind: "cancel" };
    if (matchesKey(data, "enter")) return { kind: "select", effort: this.selected };
    if (this.allowClear && (data === "c" || data === "C")) return { kind: "clear" };
    this.handleNavigationKey(data, nowMs);
    return null;
  }
}
