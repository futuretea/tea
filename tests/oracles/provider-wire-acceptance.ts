/**
 * Provider wire-acceptance oracles for Anthropic, OpenAI, Google, and strict
 * toolCall/toolResult message pairing. Catches real HTTP-400 protocol regressions
 * on outbound transcripts in integration tests before production.
 */

export interface WireValidationProblem {
  readonly code: string;
  readonly message: string;
  readonly path?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function collectToolCallIds(msg: Record<string, unknown>): string[] {
  if (!Array.isArray(msg.content)) return [];
  const ids: string[] = [];
  for (const part of msg.content) {
    if (isRecord(part) && part.type === "toolCall" && typeof part.id === "string" && part.id) {
      ids.push(part.id);
    }
  }
  return ids;
}

function hasAnyVisibleOrStructuredContent(msg: Record<string, unknown>): boolean {
  if (typeof msg.content === "string") return msg.content.trim().length > 0;
  if (!Array.isArray(msg.content)) return false;
  for (const part of msg.content) {
    if (!isRecord(part)) continue;
    if (part.type === "text" && typeof part.text === "string" && part.text.trim().length > 0) return true;
    if (part.type === "toolCall" || part.type === "image" || part.type === "thinking") return true;
  }
  return false;
}

/**
 * Validates strict tool_call / tool_result adjacency, orphan detection, duplicate
 * tool_result detection, and non-empty message content across a Pi transcript.
 */
export function validateMessagePairing(
  messages: readonly unknown[],
  options?: { readonly strictAlternation?: boolean },
): WireValidationProblem[] {
  const problems: WireValidationProblem[] = [];
  const seenToolResultIds = new Set<string>();
  let pendingCallIds = new Set<string>();
  let prevNonSystemRole: string | undefined;

  for (let i = 0; i < messages.length; i += 1) {
    const raw = messages[i];
    if (!isRecord(raw) || typeof raw.role !== "string") {
      problems.push({ code: "invalid_message", message: "Message is not an object with string role", path: `messages[${i}]` });
      continue;
    }
    const role = raw.role;
    if (role === "system") continue;

    if (role === "toolResult") {
      const id = typeof raw.toolCallId === "string" ? raw.toolCallId : "";
      if (!id) {
        problems.push({ code: "missing_tool_call_id", message: "toolResult missing toolCallId", path: `messages[${i}]` });
      } else if (seenToolResultIds.has(id)) {
        problems.push({ code: "duplicate_tool_result", message: `Duplicate toolResult for ${id}`, path: `messages[${i}]` });
      } else if (!pendingCallIds.has(id)) {
        problems.push({ code: "orphan_tool_result", message: `Orphan toolResult ${id} with no pending assistant toolCall`, path: `messages[${i}]` });
      } else {
        pendingCallIds.delete(id);
        seenToolResultIds.add(id);
      }
      prevNonSystemRole = options?.strictAlternation ? "user" : "toolResult";
      continue;
    }

    if (pendingCallIds.size > 0) {
      problems.push({
        code: "unanswered_tool_calls",
        message: `Unanswered toolCall(s) before ${role}: ${[...pendingCallIds].join(", ")}`,
        path: `messages[${i}]`,
      });
      pendingCallIds = new Set();
    }

    if (!hasAnyVisibleOrStructuredContent(raw)) {
      problems.push({ code: "empty_message", message: `Empty ${role} message`, path: `messages[${i}]` });
    }

    if (options?.strictAlternation && role === "user" && prevNonSystemRole === "user") {
      problems.push({
        code: "consecutive_user_turns",
        message: "Consecutive user-equivalent turns violate strict alternation",
        path: `messages[${i}]`,
      });
    }

    if (role === "assistant") {
      for (const id of collectToolCallIds(raw)) pendingCallIds.add(id);
    }
    prevNonSystemRole = role;
  }

  if (pendingCallIds.size > 0) {
    problems.push({
      code: "trailing_unanswered_tool_calls",
      message: `Trailing unanswered toolCall(s): ${[...pendingCallIds].join(", ")}`,
    });
  }

  return problems;
}

/**
 * Validates Anthropic-specific outbound wire constraints:
 * - <= 4 cache_control breakpoints across system/tools/messages
 * - no cache_control attached directly to thinking blocks
 * - non-whitespace text blocks
 * - strict tool_use/tool_result pairing
 * - unique tool names with no root oneOf/allOf/anyOf
 */
export function validateAnthropicPayload(payload: {
  readonly system?: unknown;
  readonly tools?: readonly unknown[];
  readonly messages: readonly unknown[];
  readonly previousThinkingPrefixKey?: string;
  readonly currentPrefixKey?: string;
}): WireValidationProblem[] {
  const problems = validateMessagePairing(payload.messages);
  let cacheBreakpoints = 0;

  const inspectBlocks = (blocks: readonly unknown[], basePath: string): void => {
    for (let i = 0; i < blocks.length; i += 1) {
      const b = blocks[i];
      if (!isRecord(b)) continue;
      if (b.cache_control !== undefined) {
        cacheBreakpoints += 1;
        if (b.type === "thinking" || b.type === "redacted_thinking") {
          problems.push({
            code: "anthropic_thinking_cache_control",
            message: "Anthropic forbids cache_control on thinking blocks",
            path: `${basePath}[${i}]`,
          });
        }
      }
      if (b.type === "text" && typeof b.text === "string" && b.text.trim().length === 0) {
        problems.push({
          code: "anthropic_empty_text_block",
          message: "Anthropic rejects whitespace-only text content blocks",
          path: `${basePath}[${i}]`,
        });
      }
    }
  };

  if (Array.isArray(payload.system)) inspectBlocks(payload.system, "system");
  const seenTools = new Set<string>();
  for (let i = 0; i < (payload.tools ?? []).length; i += 1) {
    const tool = payload.tools![i];
    if (!isRecord(tool)) continue;
    if (tool.cache_control !== undefined) cacheBreakpoints += 1;
    if (typeof tool.name === "string") {
      if (seenTools.has(tool.name)) {
        problems.push({ code: "anthropic_duplicate_tool", message: `Duplicate tool name: ${tool.name}`, path: `tools[${i}]` });
      }
      seenTools.add(tool.name);
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(tool.name)) {
        problems.push({ code: "anthropic_invalid_tool_name", message: `Invalid tool name: ${tool.name}`, path: `tools[${i}]` });
      }
    }
    const schema = isRecord(tool.input_schema) ? tool.input_schema : isRecord(tool.parameters) ? tool.parameters : undefined;
    if (schema && ("oneOf" in schema || "allOf" in schema || "anyOf" in schema)) {
      problems.push({
        code: "anthropic_root_combinator",
        message: `Tool ${String(tool.name)} uses unsupported root oneOf/allOf/anyOf schema`,
        path: `tools[${i}]`,
      });
    }
  }

  for (let i = 0; i < payload.messages.length; i += 1) {
    const msg = payload.messages[i];
    if (isRecord(msg) && Array.isArray(msg.content)) {
      inspectBlocks(msg.content, `messages[${i}].content`);
    }
  }

  if (cacheBreakpoints > 4) {
    problems.push({
      code: "anthropic_too_many_cache_breakpoints",
      message: `Anthropic allows at most 4 cache_control breakpoints, found ${cacheBreakpoints}`,
    });
  }

  if (
    payload.previousThinkingPrefixKey &&
    payload.currentPrefixKey &&
    payload.previousThinkingPrefixKey !== payload.currentPrefixKey
  ) {
    problems.push({
      code: "anthropic_thinking_prefix_mutated",
      message: "Prefix mutated after signed thinking block was emitted",
    });
  }

  return problems;
}

/**
 * Validates OpenAI wire constraints: pairing + toolCall id length (1..64) + plain-object arguments.
 */
export function validateOpenAiPayload(payload: { readonly messages: readonly unknown[] }): WireValidationProblem[] {
  const problems = validateMessagePairing(payload.messages);
  for (let i = 0; i < payload.messages.length; i += 1) {
    const msg = payload.messages[i];
    if (!isRecord(msg) || msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
    for (let j = 0; j < msg.content.length; j += 1) {
      const part = msg.content[j];
      if (!isRecord(part) || part.type !== "toolCall") continue;
      if (typeof part.id !== "string" || part.id.length < 1 || part.id.length > 64) {
        problems.push({
          code: "openai_invalid_call_id",
          message: `OpenAI call_id must be 1..64 chars (got ${String(part.id).length})`,
          path: `messages[${i}].content[${j}]`,
        });
      }
      if (!isRecord(part.arguments)) {
        problems.push({
          code: "openai_non_object_tool_args",
          message: "toolCall.arguments must be a plain JSON object",
          path: `messages[${i}].content[${j}]`,
        });
      }
    }
  }
  return problems;
}

/**
 * Validates Google Gemini wire constraints: strict alternation (no consecutive user turns,
 * including toolResult-as-user), pairing, and thinkingLevel vs thinkingBudget mutual exclusion.
 */
export function validateGooglePayload(payload: {
  readonly messages: readonly unknown[];
  readonly thinkingConfig?: { readonly thinkingLevel?: unknown; readonly thinkingBudget?: unknown };
}): WireValidationProblem[] {
  const problems = validateMessagePairing(payload.messages, { strictAlternation: true });
  if (
    payload.thinkingConfig &&
    payload.thinkingConfig.thinkingLevel !== undefined &&
    payload.thinkingConfig.thinkingBudget !== undefined
  ) {
    problems.push({
      code: "google_conflicting_thinking_config",
      message: "Google rejects setting both thinkingLevel and thinkingBudget simultaneously",
    });
  }
  return problems;
}
