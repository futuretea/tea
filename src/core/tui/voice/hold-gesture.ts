import { isKeyRelease, isKeyRepeat, matchesKey } from "@earendil-works/pi-tui";

/** Consecutive fast + steady Space repeat intervals needed in non-Kitty terminals. */
export const SPACE_HOLD_MECHANICAL_RUN = 2;
/** Max gap (ms) between two Space presses to count as OS auto-repeat. */
export const SPACE_REPEAT_MAX_GAP_MS = 120;
/** Max OS initial delay (ms) between keydown and first key auto-repeat. */
export const SPACE_INITIAL_REPEAT_MAX_GAP_MS = 1050;
/** Absolute jitter tolerance (ms) between consecutive repeat intervals. */
export const SPACE_REPEAT_JITTER_MS = 18;
/** Relative jitter tolerance as a ratio of the smaller repeat interval. */
export const SPACE_REPEAT_JITTER_RATIO = 0.35;
/** Idle window (ms) after the last repeat that counts as key release. */
export const SPACE_HOLD_RELEASE_MS = 250;
/** Extra slack (ms) when a timer fires late due to an event-loop stall. */
export const SPACE_HOLD_STALL_SLACK_MS = 100;

const KITTY_SPACE_RE = /^\x1b\[32(?:;1(?::([123]))?)?u$/;
const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

export type SpaceKeyEventKind = "press" | "repeat" | "release";

export interface SpaceHoldGestureCallbacks {
  readonly canTrigger: () => boolean;
  readonly getEditorText: () => string;
  readonly setEditorText: (next: string) => void;
  readonly onStart: () => boolean;
  readonly onEnd: (mode: "polish" | "raw") => void;
  readonly onCancel: () => void;
}

export function classifySpaceKeyEvent(data: string): SpaceKeyEventKind | null {
  if (!data || data.includes(PASTE_START) || data.includes(PASTE_END)) return null;
  if (data === " ") return "press";
  const kittyMatch = KITTY_SPACE_RE.exec(data);
  if (kittyMatch) {
    if (kittyMatch[1] === "2") return "repeat";
    if (kittyMatch[1] === "3") return "release";
    return "press";
  }
  if (!data.startsWith("\x1b[") || !data.endsWith("u")) return null;
  if (!matchesKey(data, "space")) return null;
  if (isKeyRelease(data)) return "release";
  if (isKeyRepeat(data)) return "repeat";
  return "press";
}

/**
 * Removes exactly `typedSpaces` candidate spaces inserted during a Space-hold
 * detection run without disturbing edits elsewhere in the draft.
 */
export function rollbackHoldSpaces(
  preHoldDraft: string,
  currentDraft: string,
  typedSpaces: number,
): string | undefined {
  if (typedSpaces <= 0) return undefined;
  const spaces = " ".repeat(typedSpaces);
  if (currentDraft.length === preHoldDraft.length + typedSpaces) {
    let prefix = 0;
    while (prefix < preHoldDraft.length && preHoldDraft[prefix] === currentDraft[prefix]) {
      prefix += 1;
    }
    if (
      currentDraft.slice(prefix, prefix + typedSpaces) === spaces
      && currentDraft.slice(prefix + typedSpaces) === preHoldDraft.slice(prefix)
    ) {
      return preHoldDraft;
    }
  }
  if (currentDraft.endsWith(spaces)) {
    return currentDraft.slice(0, currentDraft.length - typedSpaces);
  }
  return undefined;
}

/**
 * Universal terminal Push-to-Talk detector on Space:
 * - Kitty CSI-u terminals with event-type reporting trigger on the first key
 *   repeat (`:2u`) and stop immediately on key release (`:3u`).
 * - Standard terminals detect OS key auto-repeat via steady fast cadence
 *   (adapted from oh-my-pi's `SpaceHoldGesture`), rolling back the candidate
 *   spaces typed during detection before starting recording.
 */
export class SpaceHoldGesture {
  private readonly callbacks: SpaceHoldGestureCallbacks;
  private readonly now: () => number;
  private active = false;
  private suppressed = false;
  private inBracketedPaste = false;
  private preHoldDraft = "";
  private prevPressDraft = "";
  private prevPrevPressDraft: string | undefined;
  private typedSpaces = 0;
  private steady = 0;
  private lastAt: number | undefined;
  private prevGap: number | undefined;
  private releaseTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(callbacks: SpaceHoldGestureCallbacks, now: () => number = () => performance.now()) {
    this.callbacks = callbacks;
    this.now = now;
  }

  isActive(): boolean {
    return this.active;
  }

  /** Clears active hold state without firing `onEnd` (used when recording stops externally). */
  reset(): void {
    this.active = false;
    this.suppressed = false;
    this.inBracketedPaste = false;
    this.clearReleaseTimer();
    this.resetRun();
  }

  dispose(): void {
    this.reset();
  }

  handleTerminalInput(data: string): { consume?: boolean } | undefined {
    if (this.trackBracketedPaste(data)) {
      if (this.active) this.endHold("polish");
      else { this.clearSuppressed(); this.resetRun(); }
      return undefined;
    }

    const spaceKind = classifySpaceKeyEvent(data);
    if (this.active) {
      return this.handleActiveHoldInput(data, spaceKind);
    }
    if (this.suppressed) {
      return this.handleSuppressedHoldInput(spaceKind);
    }

    if (!this.callbacks.canTrigger()) {
      this.resetRun();
      return undefined;
    }

    if (!spaceKind || spaceKind === "release") {
      this.resetRun();
      return undefined;
    }

    if (spaceKind === "repeat") {
      // Kitty protocol already waited the OS repeat delay before emitting `:2u`.
      return this.engageHold();
    }

    return this.observePlainSpacePress();
  }

  private trackBracketedPaste(data: string): boolean {
    const startIdx = data.lastIndexOf(PASTE_START);
    const endIdx = data.lastIndexOf(PASTE_END);
    if (startIdx >= 0 || endIdx >= 0) {
      this.inBracketedPaste = startIdx > endIdx;
      return true;
    }
    return this.inBracketedPaste;
  }

  private clearSuppressed(): void {
    if (!this.suppressed) return;
    this.suppressed = false;
    this.clearReleaseTimer();
  }

  private handleSuppressedHoldInput(spaceKind: SpaceKeyEventKind | null): { consume?: boolean } | undefined {
    if (spaceKind === "press" || spaceKind === "repeat") {
      this.armSuppressedReleaseTimer();
      return { consume: true };
    }
    this.clearSuppressed();
    this.resetRun();
    return spaceKind === "release" ? { consume: true } : undefined;
  }

  private handleActiveHoldInput(
    data: string,
    spaceKind: SpaceKeyEventKind | null,
  ): { consume?: boolean } {
    if (spaceKind === "release") {
      this.endHold("polish");
      return { consume: true };
    }
    if (spaceKind === "press" || spaceKind === "repeat") {
      this.armReleaseTimer();
      return { consume: true };
    }
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
      this.active = false;
      this.clearReleaseTimer();
      this.resetRun();
      this.callbacks.onCancel();
      return { consume: true };
    }
    if (data === "r" || data === "R") {
      this.endHold("raw");
      return { consume: true };
    }
    this.endHold("polish");
    return { consume: true };
  }

  private observePlainSpacePress(): { consume?: boolean } | undefined {
    const t = this.now();
    const prevAt = this.lastAt;
    this.lastAt = t;

    const currentDraft = this.callbacks.getEditorText();
    if (prevAt === undefined) {
      this.preHoldDraft = currentDraft;
      this.prevPressDraft = currentDraft;
      this.prevPrevPressDraft = undefined;
      this.typedSpaces = 1;
      this.steady = 0;
      this.prevGap = undefined;
      return undefined;
    }

    const gap = t - prevAt;
    const prevGap = this.prevGap;
    this.prevGap = gap;

    if (gap > SPACE_REPEAT_MAX_GAP_MS) {
      this.steady = 0;
      this.preHoldDraft = currentDraft;
      this.typedSpaces = 1;
      this.prevPrevPressDraft = this.prevPressDraft;
      this.prevPressDraft = currentDraft;
      return undefined;
    }

    if (prevGap === undefined) {
      this.steady = 0;
      this.typedSpaces += 1;
      this.prevPrevPressDraft = this.prevPressDraft;
      this.prevPressDraft = currentDraft;
      return undefined;
    }

    if (prevGap > SPACE_REPEAT_MAX_GAP_MS) {
      this.steady = 0;
      if (prevGap <= SPACE_INITIAL_REPEAT_MAX_GAP_MS && this.prevPrevPressDraft !== undefined) {
        // Include the keydown space that preceded the OS initial key-repeat delay.
        this.preHoldDraft = this.prevPrevPressDraft;
        this.typedSpaces = 3;
      } else {
        this.preHoldDraft = this.prevPressDraft;
        this.typedSpaces = 2;
      }
      this.prevPrevPressDraft = this.prevPressDraft;
      this.prevPressDraft = currentDraft;
      return undefined;
    }

    const tolerance = Math.max(SPACE_REPEAT_JITTER_MS, Math.min(gap, prevGap) * SPACE_REPEAT_JITTER_RATIO);
    if (Math.abs(gap - prevGap) <= tolerance) {
      this.steady += 1;
      if (this.steady >= SPACE_HOLD_MECHANICAL_RUN) {
        return this.engageHold();
      }
    } else {
      // Still within fast auto-repeat cadence, just jittery: keep candidate start intact.
      this.steady = 0;
    }
    this.typedSpaces += 1;
    this.prevPrevPressDraft = this.prevPressDraft;
    this.prevPressDraft = currentDraft;
    return undefined;
  }

  private engageHold(): { consume?: boolean } {
    const rollbackTarget = rollbackHoldSpaces(
      this.preHoldDraft,
      this.callbacks.getEditorText(),
      this.typedSpaces,
    );
    if (rollbackTarget !== undefined) {
      this.callbacks.setEditorText(rollbackTarget);
    }
    this.resetRun();
    this.active = true;
    const started = this.callbacks.onStart();
    if (!started) {
      this.active = false;
      this.suppressed = true;
      this.armSuppressedReleaseTimer();
      return { consume: true };
    }
    // Arm release timer AFTER onStart returns so sync recorder spawn never trips release.
    if (this.active) this.armReleaseTimer();
    return { consume: true };
  }

  private endHold(mode: "polish" | "raw"): void {
    if (!this.active) return;
    this.active = false;
    this.clearReleaseTimer();
    this.resetRun();
    this.callbacks.onEnd(mode);
  }

  private armSuppressedReleaseTimer(): void {
    this.clearReleaseTimer();
    this.releaseTimer = setTimeout(() => {
      this.releaseTimer = null;
      this.suppressed = false;
    }, SPACE_HOLD_RELEASE_MS);
    this.releaseTimer.unref?.();
  }

  private armReleaseTimer(): void {
    this.clearReleaseTimer();
    const armedAt = this.now();
    this.releaseTimer = setTimeout(() => {
      this.releaseTimer = null;
      if (!this.active) return;
      if (this.now() - armedAt > SPACE_HOLD_RELEASE_MS + SPACE_HOLD_STALL_SLACK_MS) {
        this.armReleaseTimer();
      } else {
        this.endHold("polish");
      }
    }, SPACE_HOLD_RELEASE_MS);
    this.releaseTimer.unref?.();
  }

  private clearReleaseTimer(): void {
    if (this.releaseTimer !== null) {
      clearTimeout(this.releaseTimer);
      this.releaseTimer = null;
    }
  }

  private resetRun(): void {
    this.preHoldDraft = "";
    this.prevPressDraft = "";
    this.prevPrevPressDraft = undefined;
    this.typedSpaces = 0;
    this.steady = 0;
    this.lastAt = undefined;
    this.prevGap = undefined;
  }
}
