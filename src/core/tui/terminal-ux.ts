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
const PASTE_BURST_CHAR_INTERVAL_MS = 8;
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
  btw: "/btw [question|ask|new|tangent|inject|summarize|clear]",
  agents: "/agents [bg|steer|resume|stop|model|effort|history]",
  tasks: "/tasks [run <cmd>|list|logs <id>|stop <id|all>|clear]",
  bg: "/bg [run <cmd>|list|logs <id>|stop <id|all>|clear]",
  todo: "/todo [export [name]|clear]",
  rewind: "/rewind",
  novel: "/novel [<path>|list]",
  ref: "/ref [query|<id> [prompt]|list|remove <id>|clear|help]",
  wf: "/wf [run|list|new|status|stop]",
  gate: '/gate [run|status|bypass --once "<reason>"|bypass clear]',
  code: "/code [number|all]",
  suggestions: "/suggestions [on|off|status|model <ref|reset>]",
  readonly: "/readonly [on|off|status]",
  effort: "/effort [<level>|status|help]",
  context: "/context",
  compact: "/compact [instructions]",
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
