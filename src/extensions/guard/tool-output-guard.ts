import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { GuardrailsConfig } from "../../core/config-schema.js";
import { FileReadLedger } from "../../core/guard/read-ledger.js";
import { RunawayLoopGuard } from "../../core/guard/runaway-guard.js";
import {
  type AssistantDeltaEventLike,
  RepeatedIdenticalToolCallGuard,
  StreamDegenerateLoopGuard,
  isWatchdogDeltaEvent,
} from "../../core/guard/stream-loop-guard.js";
import { sanitizeTerminalInlineText } from "../../core/guard/terminal-sanitize.js";
import { redactHighConfidenceSecrets } from "../../core/guard/secret-redact.js";
import {
  BATCH_EDIT_TOOL_NAME,
  extractBatchEditFilePaths,
} from "../../core/guard/tool-call/batch-edit.js";
import {
  applyCustomToolOutputCap,
  redactStructuredContent,
} from "../../core/guard/tool-call/structured-redact.js";

export interface OptionalGuardsState {
  readonly readLedger: FileReadLedger;
  readonly runawayGuard: RunawayLoopGuard;
  readonly streamLoopGuard: StreamDegenerateLoopGuard;
  readonly repeatedCallGuard: RepeatedIdenticalToolCallGuard;
}

export function createOptionalGuardsState(): OptionalGuardsState {
  return {
    readLedger: new FileReadLedger(),
    runawayGuard: new RunawayLoopGuard(),
    streamLoopGuard: new StreamDegenerateLoopGuard(),
    repeatedCallGuard: new RepeatedIdenticalToolCallGuard(),
  };
}

export function resetRunLoopGuards(state: OptionalGuardsState): void {
  state.runawayGuard.reset();
  state.streamLoopGuard.resetMessage();
  state.repeatedCallGuard.reset();
}

export function handleStreamLoopWatchdogUpdate(
  event: { assistantMessageEvent?: AssistantDeltaEventLike },
  enabled: boolean,
  ctx: ExtensionContext,
  state: OptionalGuardsState,
): void {
  if (!enabled || !isWatchdogDeltaEvent(event.assistantMessageEvent)) return;
  const trip = state.streamLoopGuard.observeDelta(event.assistantMessageEvent);
  if (!trip) return;
  if (ctx.hasUI) ctx.ui.notify(sanitizeTerminalInlineText(trip.message), "warning");
  if (typeof ctx.abort === "function") ctx.abort();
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
  if (mode === "off") return undefined;
  const targetPaths =
    event.toolName === BATCH_EDIT_TOOL_NAME
      ? extractBatchEditFilePaths(event.input)
      : event.toolName === "write" || event.toolName === "edit"
        ? [readPathFromInput(event.input)].filter(Boolean)
        : [];
  if (targetPaths.length === 0) return undefined;

  for (const targetPath of targetPaths) {
    const check = state.readLedger.checkBeforeWrite(targetPath, ctx.cwd);
    if (check.status === "ok") continue;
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
  }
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

function recordMutatedFilesInLedger(details: unknown, cwd: string, state: OptionalGuardsState): void {
  const mutatedFiles = (details as { mutatedFiles?: unknown } | undefined)?.mutatedFiles;
  if (!Array.isArray(mutatedFiles)) return;
  for (const file of mutatedFiles) {
    if (typeof file === "string" && file.trim()) state.readLedger.recordRead(file, cwd);
  }
}

function recordStaleLedgerIfApplicable(
  event: { toolName: string; input?: unknown; isError?: boolean; details?: unknown },
  guardrails: GuardrailsConfig,
  ctx: ExtensionContext,
  state: OptionalGuardsState,
): void {
  if ((guardrails.staleWriteCheck ?? "off") === "off") return;
  if (event.toolName === BATCH_EDIT_TOOL_NAME) {
    // Even on partial write error, refresh ledger for every file actually written to disk.
    recordMutatedFilesInLedger(event.details, ctx.cwd, state);
    return;
  }
  if (event.isError) return;
  if (event.toolName === "lens") {
    recordMutatedFilesInLedger(event.details, ctx.cwd, state);
    return;
  }
  if (event.toolName !== "read" && event.toolName !== "write" && event.toolName !== "edit") return;
  const path = readPathFromInput(event.input);
  if (path) state.readLedger.recordRead(path, ctx.cwd);
}

function evaluateHardRepeatedToolCall(
  event: { toolName: string; input?: unknown; isError?: boolean },
  content: ReadonlyArray<TextPartLike>,
  ctx: ExtensionContext,
  state: OptionalGuardsState,
): { readonly aborted: boolean; readonly nudgeText?: string } {
  const verdict = state.repeatedCallGuard.observeProgressive({
    toolName: event.toolName,
    input: event.input,
    isError: Boolean(event.isError),
    output: content,
  });
  if (verdict.kind === "abort") {
    if (ctx.hasUI) ctx.ui.notify(sanitizeTerminalInlineText(verdict.message), "warning");
    if (typeof ctx.abort === "function") ctx.abort();
    return { aborted: true };
  }
  if (verdict.kind === "nudge") {
    return { aborted: false, nudgeText: verdict.text };
  }
  return { aborted: false };
}

function buildRunawayHintText(
  event: { toolName: string; input?: unknown; isError?: boolean },
  threshold: number,
  state: OptionalGuardsState,
  canSuggestAdvisor?: () => boolean,
): string | null {
  const rawHint = state.runawayGuard.observe(
    { toolName: event.toolName, input: event.input, isError: Boolean(event.isError) },
    threshold,
  );
  if (!rawHint) return null;
  if (event.toolName !== "advisor" && canSuggestAdvisor?.() && rawHint.endsWith("</tea-runaway-hint>")) {
    return `${rawHint.slice(0, -"</tea-runaway-hint>".length)} Consider consulting the "advisor" tool for a fresh perspective.</tea-runaway-hint>`;
  }
  return rawHint;
}

function transformContentAndStructured(params: {
  readonly toolName: string;
  readonly content: ReadonlyArray<TextPartLike>;
  readonly structuredContent: unknown;
  readonly hasStructured: boolean;
  readonly redactEnabled: boolean;
  readonly outputCapBytes: number;
}): { modified: boolean; content: ReadonlyArray<TextPartLike>; structuredContent: unknown } {
  let modified = false;
  let content = params.content;
  let structuredContent = params.structuredContent;

  if (params.redactEnabled) {
    const redacted = redactContentBlocks(content);
    if (redacted.changed) { content = redacted.next; modified = true; }
    if (params.hasStructured) {
      const redactedStructured = redactStructuredContent(structuredContent);
      if (redactedStructured.changed) { structuredContent = redactedStructured.value; modified = true; }
    }
  }
  if (params.outputCapBytes > 0) {
    const capped = applyCustomToolOutputCap({
      toolName: params.toolName,
      content,
      structuredContent: params.hasStructured ? structuredContent : undefined,
      capBytes: params.outputCapBytes,
    });
    if (capped.changed) {
      content = capped.content;
      if (params.hasStructured) structuredContent = capped.structuredContent;
      modified = true;
    }
  }
  return { modified, content, structuredContent };
}

function buildPostToolGuardResult(
  modified: boolean,
  content: ReadonlyArray<TextPartLike>,
  hasStructured: boolean,
  structuredContent: unknown,
): { content: TextPartLike[]; structuredContent?: unknown } | undefined {
  if (!modified) return undefined;
  return hasStructured
    ? { content: content as TextPartLike[], structuredContent }
    : { content: content as TextPartLike[] };
}

function resolvePostToolFlags(guardrails: GuardrailsConfig, parentToolCallId: string | undefined) {
  const redactEnabled = guardrails.redactToolOutput === true;
  const outputCapBytes = typeof guardrails.toolOutputCapBytes === "number" && guardrails.toolOutputCapBytes > 0
    ? guardrails.toolOutputCapBytes
    : 0;
  const runawayEnabled = guardrails.runawayGuard?.enabled === true && !parentToolCallId;
  const hardLoopEnabled = guardrails.streamLoopGuard !== false && !parentToolCallId;
  const anyActive = redactEnabled || outputCapBytes > 0 || runawayEnabled || hardLoopEnabled;
  return { redactEnabled, outputCapBytes, runawayEnabled, hardLoopEnabled, anyActive };
}

export function applyOptionalPostToolGuards(
  event: {
    toolName: string;
    input?: unknown;
    isError?: boolean;
    details?: unknown;
    content?: ReadonlyArray<TextPartLike>;
    structuredContent?: unknown;
    parentToolCallId?: string;
  },
  guardrails: GuardrailsConfig,
  ctx: ExtensionContext,
  state: OptionalGuardsState,
  canSuggestAdvisor?: () => boolean,
): { content: TextPartLike[]; structuredContent?: unknown } | undefined {
  recordStaleLedgerIfApplicable(event, guardrails, ctx, state);
  const flags = resolvePostToolFlags(guardrails, event.parentToolCallId);
  if (!flags.anyActive) return undefined;

  const hasStructured = event.structuredContent !== undefined;
  const transformed = transformContentAndStructured({
    toolName: event.toolName,
    content: Array.isArray(event.content) ? event.content : [],
    structuredContent: event.structuredContent,
    hasStructured,
    redactEnabled: flags.redactEnabled,
    outputCapBytes: flags.outputCapBytes,
  });
  let { modified, content } = transformed;
  const { structuredContent } = transformed;

  if (flags.hardLoopEnabled) {
    const loopVerdict = evaluateHardRepeatedToolCall(event, content, ctx, state);
    if (loopVerdict.aborted) {
      return buildPostToolGuardResult(modified, content, hasStructured, structuredContent);
    }
    if (loopVerdict.nudgeText) {
      content = [...content, { type: "text", text: loopVerdict.nudgeText }];
      modified = true;
    }
  }
  if (flags.runawayEnabled) {
    const hint = buildRunawayHintText(event, guardrails.runawayGuard!.threshold, state, canSuggestAdvisor);
    if (hint) {
      content = [...content, { type: "text", text: hint }];
      modified = true;
    }
  }
  return buildPostToolGuardResult(modified, content, hasStructured, structuredContent);
}
