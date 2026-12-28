import { SettingsManager } from "@earendil-works/pi-coding-agent";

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
  "html_view",
  "background_task",
  "plan_submit",
  "advisor",
  "todo_write",
  "read_referenced_session",
  "lens",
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
  "html_view",
  "background_task",
  "plan_submit",
  "advisor",
  "todo_write",
  "read_referenced_session",
  "lens",
] as const;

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
