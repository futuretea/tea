/**
 * Interactive TUI terminal-UX extension:
 * 1. Global Kitty CSI-u Caps Lock + Ctrl normalizer via `ctx.ui.onTerminalInput`
 *    (`{ data }`) covering Pi global shortcuts, inline panels, and prompt editor.
 * 2. Startup async `tmux extended-keys` CSI-u diagnostic (once per process,
 *    failing silent on tmux errors/timeouts).
 * 3. Non-blocking idle prompt-cache TTL expiry hint on session resume.
 */

import { execFile } from "node:child_process";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { adjustContextUsageForShake } from "../../../core/guard/shake/context-usage.js";
import { scrubSubprocessEnv } from "../../../core/guard/subprocess-env.js";
import {
  evaluateIdleCacheHint,
  evaluateTmuxExtendedKeys,
  normalizeCapsLockedCtrl,
} from "../../../core/tui/terminal-ux.js";
import { getSessionBranchEntries, isInteractiveTuiMode } from "../../session/branch-state.js";
import { registerEffectsCommand } from "./effects-command.js";

const TMUX_CHECK_TIMEOUT_MS = 2_000;

export interface TerminalUxDeps {
  readonly now?: () => number;
  readonly queryTmuxOption?: (option: string) => Promise<string | null>;
}

function defaultQueryTmuxOption(option: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      "tmux",
      ["show", "-gv", option],
      {
        shell: false,
        timeout: TMUX_CHECK_TIMEOUT_MS,
        maxBuffer: 8 * 1024,
        env: scrubSubprocessEnv(env),
      },
      (err, stdout) => {
        if (err) {
          resolve(null);
          return;
        }
        resolve(String(stdout ?? "").trim());
      },
    );
  });
}

function findLatestAssistantTimestampMs(entries: readonly unknown[]): number | undefined {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const raw = entries[i];
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as { type?: unknown; message?: { role?: unknown; timestamp?: unknown }; timestamp?: unknown };
    if (rec.type !== "message" || rec.message?.role !== "assistant") continue;
    if (typeof rec.message.timestamp === "number" && Number.isFinite(rec.message.timestamp)) {
      return rec.message.timestamp;
    }
    if (typeof rec.timestamp === "string") {
      const parsed = Date.parse(rec.timestamp);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function readResumedContextTokens(ctx: ExtensionContext, branchEntries: readonly unknown[]): number | undefined {
  try {
    const raw = typeof ctx.getContextUsage === "function" ? ctx.getContextUsage() : undefined;
    const usage = adjustContextUsageForShake(raw, branchEntries);
    if (usage && typeof usage.tokens === "number" && Number.isFinite(usage.tokens)) {
      return usage.tokens;
    }
  } catch (err) {
    void err;
  }
  return undefined;
}

interface TerminalUxState {
  activeCtx: ExtensionContext | null;
  tmuxChecked: boolean;
  unsubTerminalInput: (() => void) | null;
}

function cleanupTerminalUxState(state: TerminalUxState): void {
  state.unsubTerminalInput?.();
  state.unsubTerminalInput = null;
  state.activeCtx = null;
}

function attachGlobalCapsCtrlNormalizer(state: TerminalUxState, ctx: ExtensionContext): void {
  const ui = ctx.ui as {
    onTerminalInput?: (handler: (data: string) => { consume?: boolean; data?: string } | undefined) => () => void;
  } | undefined;
  if (typeof ui?.onTerminalInput !== "function") return;
  state.unsubTerminalInput = ui.onTerminalInput((data: string) => {
    const normalized = normalizeCapsLockedCtrl(data);
    return normalized !== data ? { data: normalized } : undefined;
  });
}

function runStartupDiagnostics(params: {
  readonly state: TerminalUxState;
  readonly ctx: ExtensionContext;
  readonly inTmux: boolean;
  readonly now: () => number;
  readonly queryTmux: (opt: string) => Promise<string | null>;
}): void {
  const { state, ctx, inTmux, now, queryTmux } = params;
  if (inTmux && !state.tmuxChecked) {
    state.tmuxChecked = true;
    void Promise.all([queryTmux("extended-keys"), queryTmux("extended-keys-format")]).then(([keys, fmt]) => {
      if (state.activeCtx !== ctx || keys === null) return;
      const warning = evaluateTmuxExtendedKeys(keys, fmt ?? "");
      if (warning) ctx.ui?.notify?.(warning, "info");
    });
  }
  const entries = getSessionBranchEntries(ctx);
  if (entries.length < 2) return;
  const hint = evaluateIdleCacheHint({
    lastAssistantAtMs: findLatestAssistantTimestampMs(entries),
    nowMs: now(),
    contextTokens: readResumedContextTokens(ctx, entries),
  });
  if (hint) ctx.ui?.notify?.(hint, "info");
}

export function registerTerminalUxExtension(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv = process.env,
  deps: TerminalUxDeps = {},
): void {
  const now = deps.now ?? Date.now;
  const queryTmux = deps.queryTmuxOption ?? ((opt: string) => defaultQueryTmuxOption(opt, env));
  const inTmux = Boolean(env.TMUX?.trim());
  const state: TerminalUxState = { activeCtx: null, tmuxChecked: false, unsubTerminalInput: null };

  registerEffectsCommand(pi, env);

  pi.on("session_start", (_event, ctx) => {
    cleanupTerminalUxState(state);
    if (!isInteractiveTuiMode(ctx)) return;
    state.activeCtx = ctx;
    attachGlobalCapsCtrlNormalizer(state, ctx);
    runStartupDiagnostics({ state, ctx, inTmux, now, queryTmux });
  });

  pi.on("session_tree", (_event, ctx) => {
    if (!isInteractiveTuiMode(ctx)) cleanupTerminalUxState(state);
    else state.activeCtx = ctx;
  });

  pi.on("session_shutdown", () => cleanupTerminalUxState(state));
}
