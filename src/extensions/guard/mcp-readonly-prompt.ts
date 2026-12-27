import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { redactHighConfidenceSecrets } from "../../core/guard/secret-redact.js";
import { sanitizeTerminalInlineText, sanitizeTerminalMultilineText } from "../../core/guard/terminal-sanitize.js";
import type { McpReadonlyPromptMeta } from "../../core/guard/tool-call/mcp-readonly-guard.js";
import type { TeaInteractionBridge } from "../session/interaction-bridge.js";

const MAX_ARGS_PREVIEW_CHARS = 400;

export interface McpReadonlyPromptResolution {
  readonly approved: boolean;
  readonly blocked?: { readonly block: true; readonly reason: string };
}

function formatRedactedArgsPreview(input: Record<string, unknown> | undefined): string {
  let serialized = "{}";
  try {
    serialized = JSON.stringify(input ?? {}, null, 2);
  } catch {
    serialized = "[unserializable arguments]";
  }
  // Redact secrets BEFORE truncation so partial tokens/PEM blocks are never leaked.
  const redacted = redactHighConfidenceSecrets(serialized).text;
  const sanitized = sanitizeTerminalMultilineText(redacted, { tabReplacement: " " });
  if (sanitized.length <= MAX_ARGS_PREVIEW_CHARS) return sanitized;
  return `${sanitized.slice(0, MAX_ARGS_PREVIEW_CHARS)}… (truncated)`;
}

export function buildMcpReadonlyConfirmMessage(
  toolName: string,
  input: Record<string, unknown> | undefined,
  meta: McpReadonlyPromptMeta,
): string {
  const safeTool = sanitizeTerminalInlineText(toolName);
  const modeLabel = meta.mode === "plan" ? "Plan mode (read-only)" : "Read-only mode";
  const reasonLabel =
    meta.reasonKind === "destructive"
      ? "Tool declares destructiveHint: true"
      : "Tool omits readOnlyHint (side effects unknown)";
  const argsPreview = formatRedactedArgsPreview(input);
  return [
    `MCP tool: ${safeTool}`,
    `Mode: ${modeLabel}`,
    `Reason: ${reasonLabel}`,
    `Arguments:\n${argsPreview}`,
    "",
    "Allow this MCP tool call once?",
  ].join("\n");
}

/**
 * Interactive confirmation for `guard-mcp-readonly-prompt` hits in the main session.
 * Races TUI confirmation with `interactionBridge` (`category: "mcp-readonly-prompt"`)
 * and fails closed without terminating the session whenever interactive UI is unavailable.
 */
export async function resolveMcpReadonlyPrompt(params: {
  readonly toolName: string;
  readonly input: Record<string, unknown> | undefined;
  readonly reason: string;
  readonly meta: McpReadonlyPromptMeta;
  readonly ctx: ExtensionContext;
  readonly interactionBridge?: TeaInteractionBridge;
}): Promise<McpReadonlyPromptResolution> {
  const { toolName, input, reason, meta, ctx, interactionBridge } = params;
  const confirmTitle = "Allow MCP tool in read-only mode?";
  const confirmMessage = buildMcpReadonlyConfirmMessage(toolName, input, meta);
  const canUseTui = Boolean(ctx.hasUI && typeof ctx.ui?.confirm === "function");

  let approved = false;
  if (interactionBridge) {
    const raced = await interactionBridge.requestConfirm({
      category: "mcp-readonly-prompt",
      title: confirmTitle,
      message: confirmMessage,
      command: toolName,
      signal: ctx.signal,
      canUseTui,
      runTui: (raceSignal) =>
        ctx.ui.confirm(confirmTitle, confirmMessage, { blockedKind: "permission", signal: raceSignal }),
    });
    approved =
      (raced.source === "tui" && raced.value === true) ||
      (raced.source === "external" && raced.response.kind === "approved");
  } else if (canUseTui) {
    approved = Boolean(
      await ctx.ui.confirm(confirmTitle, confirmMessage, { blockedKind: "permission", signal: ctx.signal }),
    );
  }

  if (approved) return { approved: true };
  return { approved: false, blocked: { block: true, reason } };
}
