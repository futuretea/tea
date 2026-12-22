import { SettingsManager } from "@earendil-works/pi-coding-agent";
import type { SubagentCapability } from "../config-schema.js";

export const READONLY_SUBAGENT_TOOLS = ["read", "grep", "find", "ls"] as const;
export const SHELL_SUBAGENT_TOOLS = ["read", "grep", "find", "ls", "bash"] as const;
export const WRITE_SUBAGENT_TOOLS = ["read", "grep", "find", "ls", "edit", "write", "bash"] as const;

export const SUBAGENT_ALWAYS_EXCLUDED_TOOLS = [
  "powershell",
  "codemode",
  "tool_search",
  "mcp__*",
  "subagent",
  "parallel_readonly_subagents",
  "ask_user",
  "background_task",
  "plan_submit",
] as const;

export const READONLY_SUBAGENT_EXCLUDED_TOOLS = [
  "bash",
  "powershell",
  "edit",
  "write",
  "codemode",
  "tool_search",
  "mcp__*",
  "subagent",
  "parallel_readonly_subagents",
  "ask_user",
  "background_task",
  "plan_submit",
] as const;

const READONLY_TOOL_SET = new Set<string>(READONLY_SUBAGENT_TOOLS);

export const DEFAULT_SUBAGENT_MAX_TURNS: number | undefined = undefined;
export const HARD_MAX_SUBAGENT_TURNS: number | undefined = undefined;
export const DEFAULT_SUBAGENT_TIMEOUT_MS = 24 * 60 * 60 * 1000;
// Cap at 7 days (well below Node's 32-bit signed setTimeout limit of ~24.85 days to prevent 1ms overflow).
export const HARD_MAX_SUBAGENT_TIMEOUT_MS = 7 * 24 * 60 * 60 * 1000;
const MIN_SUBAGENT_TIMEOUT_MS = 50;

export interface SubagentBudget {
  maxTurns?: number;
  timeoutMs: number;
}

export function resolveSubagentBudget(input?: { maxTurns?: number; timeoutMs?: number }): SubagentBudget {
  let maxTurns: number | undefined = DEFAULT_SUBAGENT_MAX_TURNS;
  if (input?.maxTurns !== undefined && Number.isFinite(input.maxTurns)) {
    const floored = Math.floor(input.maxTurns);
    maxTurns = floored > 0 ? floored : undefined;
  }

  const rawTimeout = input?.timeoutMs ?? DEFAULT_SUBAGENT_TIMEOUT_MS;
  const timeoutMs = Number.isFinite(rawTimeout)
    ? Math.max(MIN_SUBAGENT_TIMEOUT_MS, Math.min(HARD_MAX_SUBAGENT_TIMEOUT_MS, Math.floor(rawTimeout)))
    : DEFAULT_SUBAGENT_TIMEOUT_MS;

  return { maxTurns, timeoutMs };
}

export function isTurnBudgetReached(turnsUsed: number, maxTurns: number | undefined): boolean {
  return maxTurns !== undefined && turnsUsed >= maxTurns;
}

export function shouldEmitFinalTurnNotice(
  emitted: boolean,
  turnsUsed: number,
  maxTurns: number | undefined,
): maxTurns is number {
  return !emitted && maxTurns !== undefined && maxTurns >= 2 && turnsUsed === maxTurns - 2;
}

export function isReadonlyToolAllowed(toolName: string): boolean {
  return READONLY_TOOL_SET.has(toolName);
}

export function resolveSubagentTools(capability: SubagentCapability): {
  tools: readonly string[];
  excludedTools: readonly string[];
} {
  if (capability === "write") {
    return {
      tools: WRITE_SUBAGENT_TOOLS,
      excludedTools: SUBAGENT_ALWAYS_EXCLUDED_TOOLS,
    };
  }
  if (capability === "shell" || capability === "readonly-shell") {
    return {
      tools: SHELL_SUBAGENT_TOOLS,
      excludedTools: ["edit", "write", ...SUBAGENT_ALWAYS_EXCLUDED_TOOLS],
    };
  }
  return {
    tools: READONLY_SUBAGENT_TOOLS,
    excludedTools: READONLY_SUBAGENT_EXCLUDED_TOOLS,
  };
}

export function createSubagentIsolationSettings(): SettingsManager {
  return SettingsManager.inMemory(
    {
      packages: [],
      extensions: [],
      skills: [],
      prompts: [],
      themes: [],
      cacheWarming: "off",
    },
    { projectTrusted: false },
  );
}

/**
 * Clamp ephemeral subagent/BTW requests to at most "short" (5m) cache retention
 * so short-lived child sessions never pay 1h ("long") cache-write surcharges when
 * PI_CACHE_RETENTION=long is enabled for the main session.
 */
export function clampEphemeralCacheRetention(optionsArg: unknown): unknown {
  if (!optionsArg || typeof optionsArg !== "object") {
    return { cacheRetention: "short" };
  }
  const opts = optionsArg as Record<string, unknown>;
  if (opts.cacheRetention === "none" || opts.cacheRetention === "short") {
    return optionsArg;
  }
  return { ...opts, cacheRetention: "short" };
}
