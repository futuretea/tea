/**
 * Implicit deferred-tool auto-activation on `message_end` (`toolResult`).
 * When a model directly invokes a registered-but-inactive `deferred` or `codemode`
 * tool and Pi responds with `"Tool <name> not found"` (e.g. when `codemode` is inactive),
 * activates it monotonically for subsequent turns and rewrites the error so the model
 * retries immediately instead of abandoning or improvising.
 *
 * When `codemode` is active in Pi 1.11.0+, Pi's `codemode.directCallError` replies with
 * `"Tool <name> is not available as a direct tool call: call it from a codemode script..."`
 * instead of `"Tool <name> not found"`; this guard intentionally leaves those script-only
 * redirects untouched so codemode tools are not promoted into direct declarations.
 *
 * Security boundary: strictly restricted to `exposure === "deferred" || exposure === "codemode"`.
 * Never activates `hidden` tools or `direct` `defaultActive: false` tools such as
 * `read_referenced_session`, `web_search`, or `web_fetch`.
 */

export interface RegisteredToolExposureInfo {
  readonly name: string;
  readonly exposure?: string;
}

const TOOL_NOT_FOUND_RE = /^Tool\s+([^\s]+)\s+not found$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractSingleText(content: unknown): string | undefined {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content) || content.length !== 1) return undefined;
  const first = content[0];
  if (isPlainObject(first) && first.type === "text" && typeof first.text === "string") {
    return first.text.trim();
  }
  return undefined;
}

export function isAutoActivatableExposure(exposure: string | undefined): boolean {
  return exposure === "deferred" || exposure === "codemode";
}

export interface DeferredToolActivationResult<TMessage> {
  readonly toolName: string;
  readonly rewrittenMessage: TMessage;
}

export function planDeferredToolAutoActivation<TMessage extends Record<string, unknown>>(
  message: TMessage,
  allTools: readonly RegisteredToolExposureInfo[],
  activeToolNames: ReadonlySet<string>,
): DeferredToolActivationResult<TMessage> | undefined {
  if (message.role !== "toolResult" || message.isError !== true) return undefined;
  const text = extractSingleText(message.content);
  if (!text) return undefined;

  const match = TOOL_NOT_FOUND_RE.exec(text);
  const missingName = match?.[1];
  if (!missingName || activeToolNames.has(missingName)) return undefined;
  // Require strict toolName equality so untrusted error output from another active tool cannot spoof activation.
  if (message.toolName !== missingName) return undefined;

  const candidate = allTools.find((t) => t.name === missingName);
  if (!candidate || !isAutoActivatableExposure(candidate.exposure)) return undefined;

  const guidance = `Tool '${missingName}' was not loaded yet; it has been activated for this session. Call '${missingName}' again with the same arguments.`;
  const nextContent = typeof message.content === "string" ? guidance : [{ type: "text", text: guidance }];
  return {
    toolName: missingName,
    rewrittenMessage: { ...message, content: nextContent },
  };
}
