import { matchesKey } from "@earendil-works/pi-tui";
import { resolveListNavigationIndex } from "../action-hint.js";
import type { RewindCandidate } from "./checkpoint-index.js";

export type RewindActionId =
  | "restore_code_and_conversation"
  | "restore_conversation"
  | "restore_code"
  | "summarize";

export interface RewindActionOption {
  readonly id: RewindActionId;
  readonly label: string;
  readonly description: string;
  readonly enabled: boolean;
  readonly disabledReason?: string;
}

export type RewindPanelOutcome =
  | { readonly kind: "selected"; readonly candidate: RewindCandidate; readonly action: RewindActionId }
  | { readonly kind: "cancelled" }
  | { readonly kind: "aborted" };

export type RewindPanelPhase = "select_checkpoint" | "select_action";

export interface RewindPanelSnapshot {
  readonly phase: RewindPanelPhase;
  readonly candidates: readonly RewindCandidate[];
  readonly checkpointIndex: number;
  readonly actionIndex: number;
  readonly actions: readonly RewindActionOption[];
  readonly selectedCandidate: RewindCandidate | undefined;
  readonly readonlyActive: boolean;
  readonly readonlyReason?: "readonly" | "plan";
  readonly isGitRepo: boolean;
}

export function buildRewindActionsForCandidate(
  candidate: RewindCandidate,
  readonlyActive: boolean,
  readonlyReason: "readonly" | "plan" = "readonly",
): RewindActionOption[] {
  const hasSnapshot = Boolean(candidate.snapshot);
  const canRestoreCode = hasSnapshot && !readonlyActive;
  const codeDisabledReason = !hasSnapshot
    ? "no code snapshot for this turn"
    : readonlyActive
      ? readonlyReason === "plan"
        ? "disabled while /plan read-only is active"
        : "disabled while /readonly is ON"
      : undefined;

  if (candidate.kind === "undo") {
    return [
      {
        id: "restore_code",
        label: "Restore pre-rewind code",
        description: "Undo the last code rewind and restore workspace files only",
        enabled: canRestoreCode,
        ...(codeDisabledReason ? { disabledReason: codeDisabledReason } : {}),
      },
    ];
  }

  return [
    {
      id: "restore_code_and_conversation",
      label: "Restore code and conversation",
      description: "Rewind workspace files and chat to before this prompt",
      enabled: canRestoreCode,
      ...(codeDisabledReason ? { disabledReason: codeDisabledReason } : {}),
    },
    {
      id: "restore_conversation",
      label: "Restore conversation",
      description: "Rewind chat to before this prompt and keep current files",
      enabled: true,
    },
    {
      id: "restore_code",
      label: "Restore code",
      description: "Restore workspace files to this checkpoint and keep current chat",
      enabled: canRestoreCode,
      ...(codeDisabledReason ? { disabledReason: codeDisabledReason } : {}),
    },
    {
      id: "summarize",
      label: "Summarize from here",
      description: "Compact the branch from this prompt onward with a summary",
      enabled: true,
    },
  ];
}

function firstEnabledActionIndex(actions: readonly RewindActionOption[]): number {
  const idx = actions.findIndex((a) => a.enabled);
  return idx >= 0 ? idx : 0;
}

export class RewindPanelState {
  private readonly candidates: readonly RewindCandidate[];
  private readonly readonlyActive: boolean;
  private readonly readonlyReason: "readonly" | "plan";
  private readonly isGitRepo: boolean;
  private phase: RewindPanelPhase = "select_checkpoint";
  private checkpointIndex = 0;
  private listViewportRows = 8;
  private actionIndex = 0;
  private actions: RewindActionOption[] = [];
  private finished: RewindPanelOutcome | null = null;

  constructor(params: {
    candidates: readonly RewindCandidate[];
    readonlyActive: boolean;
    readonlyReason?: "readonly" | "plan";
    isGitRepo: boolean;
  }) {
    this.candidates = params.candidates;
    this.readonlyActive = params.readonlyActive;
    this.readonlyReason = params.readonlyReason ?? "readonly";
    this.isGitRepo = params.isGitRepo;
  }

  get snapshot(): RewindPanelSnapshot {
    const selectedCandidate = this.candidates[this.checkpointIndex];
    return {
      phase: this.phase,
      candidates: this.candidates,
      checkpointIndex: this.checkpointIndex,
      actionIndex: this.actionIndex,
      actions: this.actions,
      selectedCandidate,
      readonlyActive: this.readonlyActive,
      readonlyReason: this.readonlyReason,
      isGitRepo: this.isGitRepo,
    };
  }

  setListViewportRows(rows: number): void {
    if (Number.isFinite(rows) && rows > 0) this.listViewportRows = Math.floor(rows);
  }

  scrollByDelta(delta: number): boolean {
    if (this.finished || delta === 0) return false;
    const step: -1 | 1 = delta > 0 ? 1 : -1;
    if (this.phase === "select_checkpoint") {
      if (this.candidates.length === 0) return false;
      const next = Math.max(0, Math.min(this.candidates.length - 1, this.checkpointIndex + step));
      const changed = next !== this.checkpointIndex;
      this.checkpointIndex = next;
      return changed;
    }
    if (this.actions.length === 0) return false;
    const prev = this.actionIndex;
    this.moveEnabledAction(step);
    return this.actionIndex !== prev;
  }

  hoverCheckpointAt(index: number): boolean {
    if (this.finished || this.phase !== "select_checkpoint" || index < 0 || index >= this.candidates.length) {
      return false;
    }
    if (this.checkpointIndex === index) return false;
    this.checkpointIndex = index;
    return true;
  }

  hoverActionAt(index: number): boolean {
    if (this.finished || this.phase !== "select_action") return false;
    const picked = this.actions[index];
    if (!picked?.enabled || this.actionIndex === index) return false;
    this.actionIndex = index;
    return true;
  }

  openCheckpointAt(index: number): boolean {
    if (this.finished || this.phase !== "select_checkpoint" || index < 0 || index >= this.candidates.length) {
      return false;
    }
    this.checkpointIndex = index;
    this.enterActionPhase();
    return true;
  }

  activateActionAt(index: number): RewindPanelOutcome | null {
    if (this.finished || this.phase !== "select_action") return null;
    const picked = this.actions[index];
    if (!picked?.enabled) return null;
    this.actionIndex = index;
    return this.commitAction(picked.id);
  }

  handleInput(data: string): RewindPanelOutcome | null {
    if (this.finished) return this.finished;
    if (matchesKey(data, "ctrl+c")) return this.finish({ kind: "cancelled" });
    if (this.candidates.length === 0) {
      return matchesKey(data, "escape") || matchesKey(data, "enter") || data === "q" ? this.finish({ kind: "cancelled" }) : null;
    }
    return this.phase === "select_checkpoint" ? this.handleCheckpointInput(data) : this.handleActionInput(data);
  }

  private finish(outcome: RewindPanelOutcome): RewindPanelOutcome {
    this.finished = outcome;
    return outcome;
  }

  private enterActionPhase(): void {
    const candidate = this.candidates[this.checkpointIndex];
    if (!candidate) return;
    this.actions = buildRewindActionsForCandidate(candidate, this.readonlyActive, this.readonlyReason);
    this.actionIndex = firstEnabledActionIndex(this.actions);
    this.phase = "select_action";
  }

  private handleCheckpointInput(data: string): RewindPanelOutcome | null {
    const total = this.candidates.length;
    const navIdx = resolveListNavigationIndex(data, this.checkpointIndex, total, Math.max(1, this.listViewportRows - 1));
    if (navIdx !== undefined) {
      this.checkpointIndex = navIdx;
      return null;
    }
    if (/^[1-9]$/.test(data)) {
      const idx = Number(data) - 1;
      if (idx < total) {
        this.checkpointIndex = idx;
        this.enterActionPhase();
      }
      return null;
    }
    if (matchesKey(data, "enter") || matchesKey(data, "right")) {
      this.enterActionPhase();
      return null;
    }
    if (matchesKey(data, "escape") || data === "q") return this.finish({ kind: "cancelled" });
    return null;
  }

  private moveEnabledAction(delta: -1 | 1): void {
    const total = this.actions.length;
    if (total === 0) return;
    let idx = this.actionIndex;
    for (let step = 0; step < total; step += 1) {
      idx = (idx + delta + total) % total;
      if (this.actions[idx]?.enabled) {
        this.actionIndex = idx;
        return;
      }
    }
  }

  private handleActionInput(data: string): RewindPanelOutcome | null {
    const total = this.actions.length;
    if (data === "q") return this.finish({ kind: "cancelled" });
    if (matchesKey(data, "escape") || matchesKey(data, "left") || data === "b") {
      this.phase = "select_checkpoint";
      return null;
    }
    if ((matchesKey(data, "up") || data === "k") && total > 0) {
      this.moveEnabledAction(-1);
      return null;
    }
    if ((matchesKey(data, "down") || data === "j") && total > 0) {
      this.moveEnabledAction(1);
      return null;
    }
    if (/^[1-9]$/.test(data)) {
      const idx = Number(data) - 1;
      const picked = this.actions[idx];
      if (picked?.enabled) {
        this.actionIndex = idx;
        return this.commitAction(picked.id);
      }
      return null;
    }
    if (matchesKey(data, "enter")) {
      const picked = this.actions[this.actionIndex];
      if (picked?.enabled) return this.commitAction(picked.id);
      return null;
    }
    return null;
  }

  private commitAction(action: RewindActionId): RewindPanelOutcome | null {
    const candidate = this.candidates[this.checkpointIndex];
    if (!candidate) return this.finish({ kind: "cancelled" });
    return this.finish({ kind: "selected", candidate, action });
  }
}
