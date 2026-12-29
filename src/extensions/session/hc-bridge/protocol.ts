import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { redactHighConfidenceSecrets } from "../../../core/guard/secret-redact.js";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import { readSelectedModel } from "../branch-state.js";
import type {
  TeaConfirmInteractionRequest,
  TeaInteractionRequest,
  TeaPlanReviewInteractionRequest,
  TeaQuestionInteractionRequest,
} from "../interaction-validation.js";
import { type TeaTurnOrigin, normalizeTeaTurnOrigin } from "../turn-origin.js";
import {
  ALLOWED_THINKING_LEVELS,
  HC_BRIDGE_PROTOCOL_VERSION,
  type HcBridgeActivation,
  type HcBridgeAgentStatus,
  type HcBridgeHelloMessage,
  type HcBridgeModelInfo,
  type HcBridgeSessionMetaMessage,
  type HcThinkingLevel,
  MAX_INTERACTION_CONTENT_CHARS,
  MAX_TOOL_SUMMARY_CHARS,
  type ParsedInboundCommand,
} from "./types.js";

const TOOL_ARG_SUMMARY_KEYS = ["command", "path", "file_path", "filePath", "pattern", "query", "url", "summary"] as const;

export interface SessionMetaOverrides {
  readonly leafId?: string | null;
  readonly sessionNameOverride?: string | undefined;
  readonly hasSessionNameOverride?: boolean;
  readonly modelOverride?: ExtensionContext["model"];
  readonly thinkingLevelOverride?: string;
}

export function resolveHcBridgeActivation(env: NodeJS.ProcessEnv): HcBridgeActivation {
  const hcTerminalId = env.HC_TERMINAL_ID?.trim() || undefined;
  const explicitSock = env.TEA_HC_BRIDGE_SOCK?.trim() || undefined;
  if (!hcTerminalId && !explicitSock) return { active: false };
  if (explicitSock) {
    return {
      active: true,
      socketPath: explicitSock,
      explicitSocket: true,
      ...(hcTerminalId ? { hcTerminalId } : {}),
    };
  }
  const xdgState = env.XDG_STATE_HOME?.trim();
  const baseDir = xdgState
    ? join(xdgState, "tea-hc")
    : join(env.HOME?.trim() || homedir(), ".local", "state", "tea-hc");
  return {
    active: true,
    socketPath: join(baseDir, "bridge.sock"),
    explicitSocket: false,
    hcTerminalId,
  };
}

function safeSliceUtf16(text: string, limit: number): string {
  if (limit <= 0) return "";
  if (text.length <= limit) return text;
  const code = text.charCodeAt(limit - 1);
  const end = code >= 0xd800 && code <= 0xdbff ? limit - 1 : limit;
  return text.slice(0, end);
}

/** Always redacts high-confidence secrets BEFORE slicing or truncating (REVIEW.md Pitfall #10). */
export function redactAndTruncateMultiline(raw: string, maxChars: number): string {
  const redacted = redactHighConfidenceSecrets(raw).text;
  if (redacted.length <= maxChars) return redacted;
  return `${safeSliceUtf16(redacted, Math.max(0, maxChars - 16))}\n...[truncated]`;
}

/** Redacts BEFORE flattening newlines and truncating so multi-line truncated PEMs never leak. */
export function redactAndTruncateInline(raw: string, maxChars: number): string {
  const redacted = redactHighConfidenceSecrets(raw).text;
  const clean = sanitizeTerminalInlineText(redacted);
  if (clean.length <= maxChars) return clean;
  return `${safeSliceUtf16(clean, Math.max(0, maxChars - 3))}...`;
}

function sanitizeConfirmRequest(req: TeaConfirmInteractionRequest): TeaConfirmInteractionRequest {
  return {
    ...req,
    title: redactAndTruncateInline(req.title, 256),
    message: redactAndTruncateMultiline(req.message, 8_192),
    ...(req.command !== undefined ? { command: redactAndTruncateMultiline(req.command, 8_192) } : {}),
  };
}

function sanitizePlanReviewRequest(req: TeaPlanReviewInteractionRequest): TeaPlanReviewInteractionRequest {
  return {
    ...req,
    title: redactAndTruncateInline(req.title, 256),
    ...(req.summary !== undefined ? { summary: redactAndTruncateInline(req.summary, 512) } : {}),
    content: redactAndTruncateMultiline(req.content, MAX_INTERACTION_CONTENT_CHARS),
    ...(req.options
      ? {
          options: req.options.map((opt) => ({
            label: redactHighConfidenceSecrets(opt.label).text,
            ...(opt.description !== undefined
              ? { description: redactAndTruncateInline(opt.description, 512) }
              : {}),
          })),
        }
      : {}),
  };
}

function sanitizeQuestionRequest(req: TeaQuestionInteractionRequest): TeaQuestionInteractionRequest {
  return {
    ...req,
    ...(req.title !== undefined ? { title: redactAndTruncateInline(req.title, 256) } : {}),
    questions: req.questions.map((q) => ({
      ...q,
      ...(q.header !== undefined ? { header: redactAndTruncateInline(q.header, 256) } : {}),
      question: redactAndTruncateInline(q.question, 1_024),
      ...(q.description !== undefined ? { description: redactAndTruncateInline(q.description, 1_024) } : {}),
      options: q.options.map((opt) => ({
        ...opt,
        label: redactAndTruncateInline(opt.label, 256),
        ...(opt.description !== undefined ? { description: redactAndTruncateInline(opt.description, 512) } : {}),
      })),
    })),
  };
}

export function sanitizeInteractionForWire(request: TeaInteractionRequest): TeaInteractionRequest {
  if (request.kind === "confirm") return sanitizeConfirmRequest(request);
  if (request.kind === "plan_review") return sanitizePlanReviewRequest(request);
  return sanitizeQuestionRequest(request);
}

export function summarizeToolStart(toolName: string, args: unknown): string {
  if (typeof args === "string") return redactAndTruncateInline(args, MAX_TOOL_SUMMARY_CHARS);
  if (args && typeof args === "object" && !Array.isArray(args)) {
    const rec = args as Record<string, unknown>;
    for (const key of TOOL_ARG_SUMMARY_KEYS) {
      const val = rec[key];
      if (typeof val === "string" && val.trim()) return redactAndTruncateInline(val, MAX_TOOL_SUMMARY_CHARS);
    }
    try {
      const serialized = JSON.stringify(rec);
      if (serialized && serialized !== "{}") return redactAndTruncateInline(serialized, MAX_TOOL_SUMMARY_CHARS);
    } catch (err) {
      void err;
    }
  }
  return redactAndTruncateInline(toolName, MAX_TOOL_SUMMARY_CHARS);
}

export function summarizeToolOutput(result: unknown, fallbackArgs?: unknown): string {
  if (typeof result === "string") return redactAndTruncateInline(result, MAX_TOOL_SUMMARY_CHARS);
  if (result && typeof result === "object") {
    const content = (result as { content?: unknown }).content;
    if (Array.isArray(content)) {
      const textParts: string[] = [];
      for (const item of content) {
        if (item && typeof item === "object" && (item as { type?: unknown }).type === "text") {
          const t = (item as { text?: unknown }).text;
          if (typeof t === "string" && t) textParts.push(t);
        }
      }
      if (textParts.length > 0) return redactAndTruncateInline(textParts.join("\n"), MAX_TOOL_SUMMARY_CHARS);
    }
  }
  return fallbackArgs !== undefined ? summarizeToolStart("", fallbackArgs) : "";
}

export function readLeafId(ctx: ExtensionContext | null, fallbackLeafId?: string | null): string | undefined {
  const fromSm = ctx?.sessionManager?.getLeafId?.();
  if (typeof fromSm === "string" && fromSm.trim()) return fromSm.trim();
  if (typeof fallbackLeafId === "string" && fallbackLeafId.trim()) return fallbackLeafId.trim();
  return undefined;
}

function toModelInfo(model: ExtensionContext["model"]): HcBridgeModelInfo | undefined {
  if (!model) return undefined;
  if (model.provider === "unknown" && model.id === "unknown" && model.api === "unknown") return undefined;
  return { provider: String(model.provider), id: model.id, name: model.name || model.id };
}

function resolveOptionalTrimmed(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

function resolveSessionName(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  overrides?: SessionMetaOverrides,
): string | undefined {
  const rawName = overrides?.hasSessionNameOverride
    ? overrides.sessionNameOverride
    : (ctx.sessionManager?.getSessionName?.() ?? pi.getSessionName?.());
  return typeof rawName === "string" && rawName.trim() ? redactAndTruncateInline(rawName, 256) : undefined;
}

export function buildSessionMetaMessage(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  overrides?: SessionMetaOverrides,
): HcBridgeSessionMetaMessage {
  const sm = ctx.sessionManager;
  const sessionId = sm?.getSessionId?.() ?? "";
  const sessionFile = resolveOptionalTrimmed(sm?.getSessionFile?.());
  const sessionName = resolveSessionName(pi, ctx, overrides);
  const leafId = readLeafId(ctx, overrides?.leafId);
  const model = toModelInfo(overrides?.modelOverride ?? readSelectedModel(ctx));
  const thinkingLevel = overrides?.thinkingLevelOverride ?? pi.getThinkingLevel?.() ?? ctx.thinkingLevel ?? "off";
  return {
    type: "session_meta",
    sessionId,
    ...(sessionFile ? { sessionFile } : {}),
    ...(sessionName ? { sessionName } : {}),
    cwd: ctx.cwd,
    ...(leafId ? { leafId } : {}),
    ...(model ? { model } : {}),
    thinkingLevel,
  };
}

export function buildHelloMessage(params: {
  readonly pi: ExtensionAPI;
  readonly ctx: ExtensionContext;
  readonly pid: number;
  readonly hcTerminalId?: string;
  readonly status: HcBridgeAgentStatus;
  readonly pendingInteractions: readonly TeaInteractionRequest[];
}): HcBridgeHelloMessage {
  const meta = buildSessionMetaMessage(params.pi, params.ctx);
  return {
    type: "hello",
    protocol: HC_BRIDGE_PROTOCOL_VERSION,
    ...(params.hcTerminalId ? { hcTerminalId: params.hcTerminalId } : {}),
    pid: params.pid,
    cwd: meta.cwd,
    sessionId: meta.sessionId,
    ...(meta.sessionFile ? { sessionFile: meta.sessionFile } : {}),
    ...(meta.sessionName ? { sessionName: meta.sessionName } : {}),
    ...(meta.leafId ? { leafId: meta.leafId } : {}),
    ...(meta.model ? { model: meta.model } : {}),
    thinkingLevel: meta.thinkingLevel,
    status: params.status,
    pendingInteractions: params.pendingInteractions,
  };
}

function readNonEmptyString(val: unknown): string | undefined {
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
}

function parsePromptCommand(id: string, rec: Record<string, unknown>): ParsedInboundCommand {
  if (typeof rec.text !== "string" || rec.text.length === 0) return { ok: false, id, error: "Invalid prompt text" };
  let deliverAs: "steer" | "followUp" | undefined;
  if (rec.deliverAs !== undefined) {
    if (rec.deliverAs !== "steer" && rec.deliverAs !== "followUp") {
      return { ok: false, id, error: "Invalid deliverAs mode" };
    }
    deliverAs = rec.deliverAs;
  }
  let origin: TeaTurnOrigin | undefined;
  if (rec.origin !== undefined && rec.origin !== null) {
    origin = normalizeTeaTurnOrigin(rec.origin);
    if (!origin) return { ok: false, id, error: "Invalid prompt origin" };
  }
  return {
    ok: true,
    command: {
      type: "prompt",
      id,
      text: rec.text,
      ...(deliverAs ? { deliverAs } : {}),
      ...(origin ? { origin } : {}),
    },
  };
}

function parseInteractionRespondCommand(id: string, rec: Record<string, unknown>): ParsedInboundCommand {
  const requestId = readNonEmptyString(rec.requestId);
  if (!requestId || !rec.response || typeof rec.response !== "object" || Array.isArray(rec.response)) {
    return { ok: false, id, error: "Invalid interaction_respond payload" };
  }
  return {
    ok: true,
    command: { type: "interaction_respond", id, requestId, response: rec.response as Record<string, unknown> },
  };
}

function parseSetModelCommand(id: string, rec: Record<string, unknown>): ParsedInboundCommand {
  const provider = readNonEmptyString(rec.provider);
  const modelId = readNonEmptyString(rec.modelId);
  if (!provider || !modelId) return { ok: false, id, error: "Missing provider or modelId" };
  return { ok: true, command: { type: "set_model", id, provider, modelId } };
}

function parseSetThinkingCommand(id: string, rec: Record<string, unknown>): ParsedInboundCommand {
  if (typeof rec.level !== "string" || !ALLOWED_THINKING_LEVELS.has(rec.level)) {
    return { ok: false, id, error: "Invalid thinking level" };
  }
  return { ok: true, command: { type: "set_thinking", id, level: rec.level as HcThinkingLevel } };
}

export function parseInboundCommand(line: string): ParsedInboundCommand {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch (err) {
    void err;
    return { ok: false, error: "Malformed JSON frame" };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Command payload must be an object" };
  }
  const rec = raw as Record<string, unknown>;
  const id = readNonEmptyString(rec.id);
  if (!id) return { ok: false, error: "Missing command id" };
  switch (rec.type) {
    case "prompt":
      return parsePromptCommand(id, rec);
    case "interaction_respond":
      return parseInteractionRespondCommand(id, rec);
    case "list_models":
      return { ok: true, command: { type: "list_models", id } };
    case "abort":
      return { ok: true, command: { type: "abort", id } };
    case "set_model":
      return parseSetModelCommand(id, rec);
    case "set_thinking":
      return parseSetThinkingCommand(id, rec);
    default:
      return { ok: false, id, error: `Unsupported command type: ${String(rec.type)}` };
  }
}
