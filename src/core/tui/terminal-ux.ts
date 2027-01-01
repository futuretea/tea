import { CURSOR_MARKER, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

/**
 * Pure terminal & prompt-editor micro-UX helpers:
 * 1. `PasteBurstDetector` — suppresses accidental Enter submit during non-bracketed pastes.
 * 2. `normalizeCapsLockedCtrl` — fixes Kitty CSI-u Caps Lock + Ctrl uppercase codepoints
 *    (preserving `:event` release/repeat types and flag-4 alternate/base keys).
 * 3. `evaluateTmuxExtendedKeys` — startup diagnostic for tmux CSI-u key forwarding.
 * 4. `evaluateIdleCacheHint` — resume hint when idle session prompt cache likely expired.
 * 5. `resolveSlashCommandSyntaxHint` — live argument syntax hints for Tea slash commands.
 */

const PASTE_BURST_CHAR_THRESHOLD = 8;
export const PASTE_BURST_CHAR_INTERVAL_MS = 8;
const PASTE_BURST_HOLD_MS = 120;

const KITTY_SHIFT_BIT = 1;
const KITTY_CTRL_BIT = 4;
const KITTY_CAPS_LOCK_BIT = 64;
// Matches Kitty CSI-u: ESC [ <cp>(:<shifted>)?(:<base>)? ; <mod>(:<event>)? u
const KITTY_CSI_U_RE = /^\x1b\[(\d+)((?::\d*)*);(\d+)(:\d+)?u$/;

export const DEFAULT_IDLE_CACHE_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_IDLE_CACHE_MIN_TOKENS = 20_000;

const SLASH_COMMAND_SYNTAX: Readonly<Record<string, string>> = {
  model: "/model [query]",
  plan: "/plan [start|show|approve|revise|export|status|exit|<prompt>]",
  btw: "/btw [question|ask|clear|new|tangent|inject|summarize|exit]",
  agents: "/agents [bg|steer|resume|stop|model|effort|history]",
  tasks: "/tasks [run <cmd>|list|logs <id>|stop <id|all>|clear]",
  bg: "/bg [run <cmd>|list|logs <id>|stop <id|all>|clear]",
  todo: "/todo [export [name]|clear]",
  rewind: "/rewind",
  novel: "/novel [<path>|list]",
  fm: "/fm [play|pause|stop|next|prev|vol <0-100>|search <q>|add <url>|status]",
  pomo: "/pomo [start|break|next|pause|resume|skip|reset|stop|label|preset|config|bell|stats|status]",
  pomodoro: "/pomodoro [start|break|next|pause|resume|skip|reset|stop|label|preset|config|bell|stats|status]",
  polish: "/polish [light|struct|raw|status|model [provider/model|reset]] [text]",
  voice: "/voice [setup|start|stop|cancel|status|preset|hold|model|url|key-env|lang|style|auto-polish|dict]",
  tr: "/tr [<lang> <text>|draft|raw|reply [n]|model|lang|style|glossary|history|status]",
  translate: "/translate [<lang> <text>|draft|raw|reply [n]|model|lang|style|glossary|history|status]",
  ref: "/ref [query|<id> [prompt]|list|remove <id>|clear|help]",
  wf: "/wf [run|list|new|status|stop]",
  gate: '/gate [run|status|bypass --once "<reason>"|bypass clear]',
  code: "/code [number|all]",
  image: "/image [number|latest]",
  suggestions: "/suggestions [on|manual|off|inline [auto|local|off]|status|model <ref|reset>]",
  readonly: "/readonly [on|off|status]",
  effort: "/effort [<level>|status|help]",
  context: "/context [usage]",
  refresh: "/refresh [status|help]",
  reload: "/reload",
  compact: "/compact [instructions]",
  changelog: "/changelog [version]",
  ride: "/ride [on|off|status]",
  dive: "/dive [on|off|status]",
  pulse: "/pulse [on|off|status]",
  effects: "/effects [on|off|subtle|power [jade|fireworks|flames|magic]|status]",
};

function isPlainPrintableText(data: string): boolean {
  if (!data || data.includes("\x1b")) return false;
  for (let i = 0; i < data.length; i += 1) {
    const code = data.charCodeAt(i);
    if (code < 32 || code === 127) return false;
  }
  return true;
}

/**
 * Heuristic detector for terminals lacking bracketed paste: after `>= 8` rapid
 * printable characters arriving at `<= 8ms` intervals, treats bare Enter within
 * `120ms` as a newline instead of submitting a partial paste.
 */
export class PasteBurstDetector {
  private readonly now: () => number;
  private burstCount = 0;
  private lastCharAt = 0;
  private burstUntilMs = 0;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  reset(): void {
    this.burstCount = 0;
    this.lastCharAt = 0;
    this.burstUntilMs = 0;
  }

  isBurstActive(): boolean {
    return this.now() <= this.burstUntilMs;
  }

  observe(data: string): "normal" | "newline" {
    const t = this.now();
    if (data === "\r" || data === "\n") {
      if (t <= this.burstUntilMs) {
        this.burstUntilMs = t + PASTE_BURST_HOLD_MS;
        return "newline";
      }
      this.reset();
      return "normal";
    }
    if (!isPlainPrintableText(data)) {
      this.reset();
      return "normal";
    }
    if (data.length >= PASTE_BURST_CHAR_THRESHOLD) {
      this.burstCount = data.length;
      this.lastCharAt = t;
      this.burstUntilMs = t + PASTE_BURST_HOLD_MS;
      return "normal";
    }
    if (this.lastCharAt > 0 && t - this.lastCharAt <= PASTE_BURST_CHAR_INTERVAL_MS) {
      this.burstCount += data.length;
    } else {
      this.burstCount = data.length;
    }
    this.lastCharAt = t;
    if (this.burstCount >= PASTE_BURST_CHAR_THRESHOLD) {
      this.burstUntilMs = t + PASTE_BURST_HOLD_MS;
    }
    return "normal";
  }
}

/**
 * Fixes Kitty CSI-u shortcuts when Caps Lock is active (without Shift):
 * `@earendil-works/pi-tui`'s `keys.js` only lowercases `65..90` when `shift` is set,
 * causing `Ctrl+C`/`Ctrl+L`/`Ctrl+O`/`Ctrl+\` with Caps Lock ON to fail silently.
 * Preserves `:event` suffixes (`:1` press, `:2` repeat, `:3` release) and handles
 * Kitty flag-4 alternate/base key subfields (`\x1b[67::99;69u`, `\x1b[67:67:99;69:3u`).
 */
export function normalizeCapsLockedCtrl(data: string): string {
  if (!data.startsWith("\x1b[") || !data.endsWith("u")) return data;
  const match = KITTY_CSI_U_RE.exec(data);
  if (!match?.[1] || !match[3]) return data;
  const cp = Number(match[1]);
  const keySubfields = match[2] ?? "";
  const rawMod = Number(match[3]);
  const eventSuffix = match[4] ?? "";
  if (!Number.isInteger(cp) || !Number.isInteger(rawMod) || rawMod < 1) return data;
  const bits = rawMod - 1;
  const isUpperAscii = cp >= 65 && cp <= 90;
  const hasCtrl = (bits & KITTY_CTRL_BIT) !== 0;
  const hasCapsLock = (bits & KITTY_CAPS_LOCK_BIT) !== 0;
  const hasShift = (bits & KITTY_SHIFT_BIT) !== 0;
  if (!isUpperAscii || !hasCtrl || !hasCapsLock || hasShift) return data;
  const normalizedMod = (bits & ~KITTY_CAPS_LOCK_BIT) + 1;
  return `\x1b[${cp + 32}${keySubfields};${normalizedMod}${eventSuffix}u`;
}

/**
 * Evaluates `tmux show -gv extended-keys` and `extended-keys-format` outputs and
 * returns an actionable diagnostic when CSI-u key forwarding is misconfigured.
 */
export function evaluateTmuxExtendedKeys(
  extendedKeysRaw: string,
  formatRaw: string,
): string | undefined {
  const extendedKeys = extendedKeysRaw.trim().toLowerCase();
  const format = formatRaw.trim().toLowerCase();
  const keysOk = extendedKeys === "on" || extendedKeys === "always";
  const formatBad = format === "xterm";
  if (keysOk && !formatBad) return undefined;
  return 'tmux extended-keys is not set to CSI-u (Shift+Enter / Shift+Tab may fail). Add `set -g extended-keys on` and `set -g extended-keys-format csi-u` to ~/.tmux.conf.';
}

/**
 * Evaluates whether a resumed session has been idle long enough with a large
 * context that its provider prompt cache has likely expired.
 */
export function evaluateIdleCacheHint(args: {
  readonly lastAssistantAtMs?: number;
  readonly nowMs?: number;
  readonly contextTokens?: number;
  readonly ttlMs?: number;
  readonly minTokens?: number;
}): string | undefined {
  const { lastAssistantAtMs, contextTokens } = args;
  if (typeof lastAssistantAtMs !== "number" || !Number.isFinite(lastAssistantAtMs) || lastAssistantAtMs <= 0) {
    return undefined;
  }
  if (typeof contextTokens !== "number" || !Number.isFinite(contextTokens)) return undefined;
  const ttlMs = args.ttlMs ?? DEFAULT_IDLE_CACHE_TTL_MS;
  const minTokens = args.minTokens ?? DEFAULT_IDLE_CACHE_MIN_TOKENS;
  if (contextTokens < minTokens) return undefined;
  const idleMs = (args.nowMs ?? Date.now()) - lastAssistantAtMs;
  if (idleMs < ttlMs) return undefined;
  const idleMinutes = Math.max(1, Math.round(idleMs / 60_000));
  const tokLabel = `${Math.round(contextTokens / 1_000)}k`;
  return `Resumed session was idle for ${idleMinutes}m (~${tokLabel} tokens) — provider prompt cache likely expired. Continue, run /compact first, or start /new.`;
}

/**
 * Returns a concise argument syntax hint for a built-in Tea slash command draft.
 */
export function resolveSlashCommandSyntaxHint(draft: string): string | undefined {
  const trimmed = draft.trimStart();
  if (!trimmed.startsWith("/") || trimmed.startsWith("/skill:")) return undefined;
  const match = /^\/([a-z][a-z0-9_-]*)(?:\s|$)/iu.exec(trimmed);
  if (!match?.[1]) return undefined;
  return SLASH_COMMAND_SYNTAX[match[1].toLowerCase()];
}

export const TYPING_PULSE_BRIGHT_MS = 130;
export const TYPING_PULSE_TOTAL_MS = 260;
export const TYPING_SWEEP_TOTAL_MS = 200;
export const TYPING_SWEEP_FRAME_MS = 40;
export const WORKING_GLINT_PERIOD_MS = 2600;
export const WORKING_GLINT_FRAME_MS = 85;
const WORKING_GLINT_START_RATIO = 0.14;
const WORKING_GLINT_END_RATIO = 0.72;
const MIN_TYPING_FRAME_DELAY_MS = 16;

export type TypingEffectSnapshot =
  | { readonly kind: "pulse"; readonly intensity: "bright" | "soft"; readonly cursorCol: number }
  | { readonly kind: "sweep"; readonly progress: number }
  | { readonly kind: "glint"; readonly progress: number };

/**
 * Evaluates the cyclic workspace-activity hairline glint in `[0, 1]` while active,
 * or `null` during the quiet rest portion of each 2.6s breathing cycle.
 */
export function evaluateWorkingGlintProgress(nowMs: number, startedAtMs: number): number | null {
  const elapsed = Math.max(0, nowMs - startedAtMs);
  const phase = (elapsed % WORKING_GLINT_PERIOD_MS) / WORKING_GLINT_PERIOD_MS;
  if (phase < WORKING_GLINT_START_RATIO || phase > WORKING_GLINT_END_RATIO) return null;
  const raw = (phase - WORKING_GLINT_START_RATIO) / (WORKING_GLINT_END_RATIO - WORKING_GLINT_START_RATIO);
  return raw * raw * (3 - 2 * raw);
}

/**
 * Returns the next frame delay for the working hairline glint, sleeping across
 * the quiet portion of the cycle so idle frames do zero work.
 */
export function getNextWorkingGlintDelayMs(nowMs: number, startedAtMs: number): number {
  const elapsed = Math.max(0, nowMs - startedAtMs);
  const into = elapsed % WORKING_GLINT_PERIOD_MS;
  const startMs = Math.round(WORKING_GLINT_PERIOD_MS * WORKING_GLINT_START_RATIO);
  const endMs = Math.round(WORKING_GLINT_PERIOD_MS * WORKING_GLINT_END_RATIO);
  if (into < startMs) return Math.max(MIN_TYPING_FRAME_DELAY_MS, startMs - into);
  if (into > endMs) return Math.max(MIN_TYPING_FRAME_DELAY_MS, WORKING_GLINT_PERIOD_MS - into + startMs);
  return Math.min(WORKING_GLINT_FRAME_MS, Math.max(MIN_TYPING_FRAME_DELAY_MS, endMs - into + 1));
}

export interface TypingBorderTheme {
  fg(color: string, text: string): string;
  bold(text: string): string;
}

/**
 * Tracks transient composer micro-effects (keystroke prompt/border pulse and
 * submit hairline sweep) without holding timers internally.
 */
export class TypingEffectTracker {
  private pulseStartedAtMs = 0;
  private pulseUntilMs = 0;
  private pulseCol = 0;
  private sweepStartedAtMs = 0;
  private sweepUntilMs = 0;

  triggerKeystroke(cursorCol: number, nowMs: number): void {
    this.sweepStartedAtMs = 0;
    this.sweepUntilMs = 0;
    this.pulseStartedAtMs = nowMs;
    this.pulseUntilMs = nowMs + TYPING_PULSE_TOTAL_MS;
    this.pulseCol = Math.max(0, Math.floor(cursorCol));
  }

  triggerSubmitSweep(nowMs: number): void {
    this.pulseStartedAtMs = 0;
    this.pulseUntilMs = 0;
    this.sweepStartedAtMs = nowMs;
    this.sweepUntilMs = nowMs + TYPING_SWEEP_TOTAL_MS;
  }

  reset(): void {
    this.pulseStartedAtMs = 0;
    this.pulseUntilMs = 0;
    this.pulseCol = 0;
    this.sweepStartedAtMs = 0;
    this.sweepUntilMs = 0;
  }

  getSnapshot(nowMs: number): TypingEffectSnapshot | null {
    if (nowMs < this.sweepUntilMs) {
      const progress = Math.max(0, Math.min(1, (nowMs - this.sweepStartedAtMs) / TYPING_SWEEP_TOTAL_MS));
      return { kind: "sweep", progress };
    }
    if (nowMs < this.pulseUntilMs) {
      const intensity = nowMs - this.pulseStartedAtMs < TYPING_PULSE_BRIGHT_MS ? "bright" : "soft";
      return { kind: "pulse", intensity, cursorCol: this.pulseCol };
    }
    return null;
  }

  getNextFrameDelayMs(nowMs: number): number | null {
    if (nowMs < this.sweepUntilMs) {
      return Math.min(TYPING_SWEEP_FRAME_MS, Math.max(MIN_TYPING_FRAME_DELAY_MS, this.sweepUntilMs - nowMs));
    }
    if (nowMs < this.pulseUntilMs) {
      const midMs = this.pulseStartedAtMs + TYPING_PULSE_BRIGHT_MS;
      if (nowMs < midMs) return Math.max(MIN_TYPING_FRAME_DELAY_MS, midMs - nowMs);
      return Math.max(MIN_TYPING_FRAME_DELAY_MS, this.pulseUntilMs - nowMs);
    }
    return null;
  }
}

type HairlineTier = 0 | 1 | 2 | 3;

function resolvePulseHairlineTier(
  index: number,
  totalChars: number,
  snapshot: Extract<TypingEffectSnapshot, { kind: "pulse" }>,
): HairlineTier {
  const center = Math.max(1, Math.min(totalChars - 2, snapshot.cursorCol));
  const dist = Math.abs(index - center);
  if (snapshot.intensity === "bright") {
    return dist <= 1 ? 3 : dist <= 3 ? 2 : dist <= 5 ? 1 : 0;
  }
  return dist <= 1 ? 2 : dist <= 3 ? 1 : 0;
}

function resolveGlintHairlineTier(index: number, totalChars: number, progress: number): HairlineTier {
  const span = Math.max(1, totalChars - 3);
  const dist = Math.abs(index - (1 + progress * span));
  return dist <= 1.2 ? 3 : dist <= 3.2 ? 2 : dist <= 5.5 ? 1 : 0;
}

function resolveSweepHairlineTier(index: number, totalChars: number, progress: number): HairlineTier {
  const span = Math.max(1, totalChars - 3);
  const delta = 1 + Math.round(progress * span) - index;
  if (delta < 0) return 0;
  return delta <= 2 ? 3 : delta <= 5 ? 2 : delta <= 8 ? 1 : 0;
}

function resolveHairlineTier(index: number, totalChars: number, snapshot: TypingEffectSnapshot): HairlineTier {
  if (snapshot.kind === "pulse") return resolvePulseHairlineTier(index, totalChars, snapshot);
  if (snapshot.kind === "glint") return resolveGlintHairlineTier(index, totalChars, snapshot.progress);
  return resolveSweepHairlineTier(index, totalChars, snapshot.progress);
}

function styleHairlineRun(
  text: string,
  tier: HairlineTier,
  baseColor: "borderMuted" | "warning" | "accent",
  theme: TypingBorderTheme,
): string {
  if (tier === 0) return theme.fg(baseColor, text);
  if (baseColor === "borderMuted") {
    if (tier === 3) return theme.bold(theme.fg("accent", text));
    if (tier === 2) return theme.fg("accent", text);
    return theme.fg("border", text);
  }
  return tier === 3 ? theme.bold(theme.fg(baseColor, text)) : theme.fg(baseColor, text);
}

export function resolveTypingPromptStyle(params: {
  readonly baseColor: "dim" | "warning" | "accent";
  readonly focused: boolean;
  readonly snapshot: TypingEffectSnapshot | null;
}): { readonly color: "dim" | "warning" | "accent" | "text"; readonly bold: boolean } {
  const { baseColor, focused, snapshot } = params;
  if (baseColor !== "dim" || !snapshot || snapshot.kind === "glint") {
    return { color: baseColor, bold: focused || baseColor !== "dim" };
  }
  if (snapshot.kind === "sweep" || snapshot.intensity === "bright") {
    return { color: "accent", bold: true };
  }
  return { color: "text", bold: false };
}

export function computeComposerCursorBorderColumn(params: {
  readonly visualCol: number;
  readonly renderWidth: number;
  readonly gutterWidth: number;
  readonly paddingX: number;
  readonly minBorderInsetWidth: number;
  readonly lineBeforeCursor?: string;
}): number {
  const { visualCol, renderWidth, gutterWidth, paddingX, minBorderInsetWidth, lineBeforeCursor } = params;
  const inset = renderWidth >= minBorderInsetWidth || renderWidth === 0 ? 1 : 0;
  const innerWidth = renderWidth > 0 ? Math.max(1, renderWidth - gutterWidth) : 0;
  const maxPad = innerWidth > 0 ? Math.max(0, Math.floor((innerWidth - 1) / 2)) : Math.max(0, paddingX);
  const safePad = Math.min(Math.max(0, paddingX), maxPad);
  const contentWidth = innerWidth > 0 ? Math.max(1, innerWidth - safePad * 2) : 0;
  const layoutWidth = contentWidth > 0 ? Math.max(1, contentWidth - (safePad ? 0 : 1)) : 0;

  let lineCol = visualCol;
  if (layoutWidth > 0) {
    if (lineBeforeCursor !== undefined && lineBeforeCursor.length > 0) {
      const wrapped = wrapTextWithAnsi(lineBeforeCursor, layoutWidth);
      const last = wrapped[wrapped.length - 1] ?? "";
      lineCol = visibleWidth(last);
    } else if (visualCol > layoutWidth) {
      lineCol = ((visualCol - 1) % layoutWidth) + 1;
    }
  }
  return Math.max(1, gutterWidth + safePad + lineCol - inset);
}

/**
 * Finds the exact visual border column aligned to `CURSOR_MARKER` in rendered
 * editor lines so word-wrapped, exact-width, and CJK lines never drift.
 */
export function extractCursorMarkerBorderColumn(
  renderedLines: readonly string[],
  endExclusive: number,
  gutterWidth: number,
  inset: number,
): number | undefined {
  const limit = Math.min(renderedLines.length, endExclusive);
  for (let i = 1; i < limit; i += 1) {
    const line = renderedLines[i];
    if (!line) continue;
    const markerIdx = line.indexOf(CURSOR_MARKER);
    if (markerIdx >= 0) {
      const prefixWidth = visibleWidth(line.slice(0, markerIdx));
      return Math.max(1, gutterWidth + prefixWidth - inset);
    }
  }
  return undefined;
}

/**
 * Applies a subtle theme-aware glow or sweep onto `─` hairline cells while
 * preserving exact border characters (`╶`, `─`, `╴`, and `↑ N more` labels)
 * and semantic colors for `/cmd` (`accent`) and `!bash` (`warning`).
 */
export function renderAnimatedTopBorderHairline(params: {
  readonly plainBorder: string;
  readonly baseColor: "borderMuted" | "warning" | "accent";
  readonly snapshot: TypingEffectSnapshot | null;
  readonly theme: TypingBorderTheme;
}): string {
  const { plainBorder, baseColor, snapshot, theme } = params;
  if (!snapshot) return theme.fg(baseColor, plainBorder);
  if (snapshot.kind === "glint" && baseColor !== "borderMuted") return theme.fg(baseColor, plainBorder);
  const chars = Array.from(plainBorder);
  if (chars.length < 6) return theme.fg(baseColor, plainBorder);

  let out = "";
  let runStart = 0;
  let runTier: HairlineTier = chars[0] === "─" ? resolveHairlineTier(0, chars.length, snapshot) : 0;

  for (let i = 1; i <= chars.length; i += 1) {
    const nextTier: HairlineTier =
      i < chars.length && chars[i] === "─" ? resolveHairlineTier(i, chars.length, snapshot) : 0;
    if (i === chars.length || nextTier !== runTier) {
      out += styleHairlineRun(chars.slice(runStart, i).join(""), runTier, baseColor, theme);
      runStart = i;
      runTier = nextTier;
    }
  }
  return out;
}
