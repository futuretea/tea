import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { GuardrailsConfig } from "../../core/config-schema.js";
import { FileReadLedger } from "../../core/guard/read-ledger.js";
import { RunawayLoopGuard } from "../../core/guard/runaway-guard.js";
import { sanitizeTerminalInlineText } from "../../core/guard/terminal-sanitize.js";
import { redactHighConfidenceSecrets } from "../../core/guard/secret-redact.js";

export interface OptionalGuardsState {
  readonly readLedger: FileReadLedger;
  readonly runawayGuard: RunawayLoopGuard;
}

export function createOptionalGuardsState(): OptionalGuardsState {
  return {
    readLedger: new FileReadLedger(),
    runawayGuard: new RunawayLoopGuard(),
  };
}

function readPathFromInput(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const rec = input as Record<string, unknown>;
  if (typeof rec.path === "string") return rec.path;
  return typeof rec.file_path === "string" ? rec.file_path : "";
}

export function evaluateOptionalPreWriteGuard(
  event: { toolName: string; input?: unknown },
  guardrails: GuardrailsConfig,
  ctx: ExtensionContext,
  state: OptionalGuardsState,
): { block: true; reason: string } | undefined {
  const mode = guardrails.staleWriteCheck ?? "off";
  if (mode === "off" || (event.toolName !== "write" && event.toolName !== "edit")) return undefined;
  const targetPath = readPathFromInput(event.input);
  if (!targetPath) return undefined;

  const check = state.readLedger.checkBeforeWrite(targetPath, ctx.cwd);
  if (check.status === "ok") return undefined;

  const safePath = sanitizeTerminalInlineText(targetPath);
  const detail =
    check.status === "unread"
      ? `File "${safePath}" has not been read in this session yet.`
      : `File "${safePath}" changed on disk since it was last read in this session.`;
  if (mode === "block") {
    return {
      block: true,
      reason: `[guard-stale-write] ${detail} Read the latest file contents before modifying it.`,
    };
  }
  ctx.ui.notify(`[guard-stale-write] Warning: ${detail}`, "warning");
  return undefined;
}

interface TextPartLike {
  type: string;
  text?: string;
}

function redactContentBlocks(
  content: ReadonlyArray<TextPartLike> | undefined,
): { changed: boolean; next: TextPartLike[] } {
  if (!Array.isArray(content)) return { changed: false, next: [] };
  let changed = false;
  const next = content.map((part) => {
    if (part.type !== "text" || typeof part.text !== "string") return part;
    const redacted = redactHighConfidenceSecrets(part.text);
    if (redacted.matchedRuleIds.length === 0) return part;
    changed = true;
    return { ...part, text: redacted.text };
  });
  return { changed, next };
}

function recordStaleLedgerIfApplicable(
  event: { toolName: string; input?: unknown; isError?: boolean },
  guardrails: GuardrailsConfig,
  ctx: ExtensionContext,
  state: OptionalGuardsState,
): void {
  if ((guardrails.staleWriteCheck ?? "off") === "off" || event.isError) return;
  if (event.toolName !== "read" && event.toolName !== "write" && event.toolName !== "edit") return;
  const path = readPathFromInput(event.input);
  if (path) state.readLedger.recordRead(path, ctx.cwd);
}

export function applyOptionalPostToolGuards(
  event: { toolName: string; input?: unknown; isError?: boolean; content?: ReadonlyArray<TextPartLike>; parentToolCallId?: string },
  guardrails: GuardrailsConfig,
  ctx: ExtensionContext,
  state: OptionalGuardsState,
  canSuggestAdvisor?: () => boolean,
): { content: TextPartLike[] } | undefined {
  recordStaleLedgerIfApplicable(event, guardrails, ctx, state);

  const redactEnabled = guardrails.redactToolOutput === true;
  const runawayEnabled = guardrails.runawayGuard?.enabled === true && !event.parentToolCallId;
  if (!redactEnabled && !runawayEnabled) return undefined;

  let modified = false;
  let content: ReadonlyArray<TextPartLike> = Array.isArray(event.content) ? event.content : [];

  if (redactEnabled) {
    const redacted = redactContentBlocks(content);
    if (redacted.changed) {
      content = redacted.next;
      modified = true;
    }
  }

  if (runawayEnabled) {
    const rawHint = state.runawayGuard.observe(
      { toolName: event.toolName, input: event.input, isError: Boolean(event.isError) },
      guardrails.runawayGuard!.threshold,
    );
    if (rawHint) {
      const hint =
        event.toolName !== "advisor" && canSuggestAdvisor?.() && rawHint.endsWith("</tea-runaway-hint>")
          ? `${rawHint.slice(0, -"</tea-runaway-hint>".length)} Consider consulting the "advisor" tool for a fresh perspective.</tea-runaway-hint>`
          : rawHint;
      content = [...content, { type: "text", text: hint }];
      modified = true;
    }
  }

  return modified ? { content: content as TextPartLike[] } : undefined;
}
