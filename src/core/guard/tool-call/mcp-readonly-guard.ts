export interface ToolGuardAnnotations {
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
}

export type McpReadonlySource = "session" | "config" | "subagent" | "btw-readonly";

export interface McpReadonlyPromptMeta {
  readonly toolName: string;
  readonly mode: "readonly" | "plan";
  readonly reasonKind: "destructive" | "unannotated";
  readonly readonlySource?: McpReadonlySource;
}

export type McpReadonlyToolDecision =
  | {
      readonly action: "block";
      readonly ruleId: "guard-readonly" | "guard-plan-readonly";
      readonly reason: string;
    }
  | {
      readonly action: "block";
      readonly ruleId: "guard-mcp-readonly-prompt";
      readonly reason: string;
      readonly mcpReadonlyPrompt: McpReadonlyPromptMeta;
    };

function formatHardBlockReason(
  toolName: string,
  mode: "readonly" | "plan",
  readonlySource: McpReadonlySource | undefined,
): string {
  if (mode === "plan") {
    return `[guard-plan-readonly] Blocked mutating MCP tool "${toolName}" (readOnlyHint=false) while Plan mode is active.`;
  }
  if (readonlySource === "subagent") {
    return `[guard-readonly] Blocked mutating MCP tool "${toolName}" in a read-only subagent. Delegate to a writable subagent or request mutations in the parent session.`;
  }
  if (readonlySource === "btw-readonly") {
    return `[guard-readonly] Blocked mutating MCP tool "${toolName}" in a read-only /btw side session. Close /btw or start a writable session to allow mutations.`;
  }
  if (readonlySource === "config") {
    return `[guard-readonly] Blocked mutating MCP tool "${toolName}" while read-only mode is enabled by configuration (guardrails.readonly). Update tea.config.json/tea.local.json to allow mutations.`;
  }
  return `[guard-readonly] Blocked mutating MCP tool "${toolName}" while read-only mode is enabled. Run /readonly off to allow mutations.`;
}

function formatPromptBlockReason(meta: McpReadonlyPromptMeta): string {
  const detail =
    meta.reasonKind === "destructive"
      ? `declares destructiveHint=true`
      : `does not declare readOnlyHint=true`;
  if (meta.mode === "plan") {
    return `[guard-mcp-readonly-prompt] Blocked MCP tool "${meta.toolName}" (${detail}) while Plan mode is active. Confirm interactively once or exit Plan mode.`;
  }
  if (meta.readonlySource === "subagent") {
    return `[guard-mcp-readonly-prompt] Blocked MCP tool "${meta.toolName}" (${detail}) in a read-only subagent (fail-closed; interactive confirmation unavailable).`;
  }
  if (meta.readonlySource === "btw-readonly") {
    return `[guard-mcp-readonly-prompt] Blocked MCP tool "${meta.toolName}" (${detail}) in a read-only /btw side session (fail-closed; interactive confirmation unavailable).`;
  }
  if (meta.readonlySource === "config") {
    return `[guard-mcp-readonly-prompt] Blocked MCP tool "${meta.toolName}" (${detail}) while read-only mode is enabled by configuration (guardrails.readonly). Confirm interactively once or update config.`;
  }
  return `[guard-mcp-readonly-prompt] Blocked MCP tool "${meta.toolName}" (${detail}) while read-only mode is enabled. Confirm interactively once or run /readonly off.`;
}

/**
 * Evaluates MCP (`mcp__*`) tool calls under `/readonly`, `/plan`, `/btw-readonly`,
 * and `readonly-shell` subagents:
 * - `readOnlyHint === false` -> hard block (no prompt override)
 * - `destructiveHint === true` -> promptable block (fail-closed if non-interactive)
 * - `readOnlyHint === true` (and `destructiveHint !== true`) -> allow
 * - unannotated (`readOnlyHint === undefined`) -> promptable block (fail-closed if non-interactive)
 * Non-`mcp__*` tools return `null` so existing built-in/non-MCP policy is unchanged.
 */
export function evaluateMcpReadonlyToolPolicy(args: {
  readonly toolName: string;
  readonly annotations?: ToolGuardAnnotations;
  readonly mode: "readonly" | "plan";
  readonly readonlySource?: McpReadonlySource;
}): McpReadonlyToolDecision | null {
  const { toolName, annotations, mode, readonlySource } = args;
  if (!toolName.startsWith("mcp__")) return null;

  if (annotations?.readOnlyHint === false) {
    return {
      action: "block",
      ruleId: mode === "plan" ? "guard-plan-readonly" : "guard-readonly",
      reason: formatHardBlockReason(toolName, mode, readonlySource),
    };
  }

  if (annotations?.destructiveHint === true) {
    const meta: McpReadonlyPromptMeta = {
      toolName,
      mode,
      reasonKind: "destructive",
      ...(readonlySource ? { readonlySource } : {}),
    };
    return {
      action: "block",
      ruleId: "guard-mcp-readonly-prompt",
      reason: formatPromptBlockReason(meta),
      mcpReadonlyPrompt: meta,
    };
  }

  if (annotations?.readOnlyHint === true) {
    return null;
  }

  const meta: McpReadonlyPromptMeta = {
    toolName,
    mode,
    reasonKind: "unannotated",
    ...(readonlySource ? { readonlySource } : {}),
  };
  return {
    action: "block",
    ruleId: "guard-mcp-readonly-prompt",
    reason: formatPromptBlockReason(meta),
    mcpReadonlyPrompt: meta,
  };
}
