import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  type AskUserAnswer,
  type AskUserPanelOutcome,
  formatAskUserModelResult,
  renderAskUserCallLines,
  renderAskUserResultLines,
} from "../../core/ask-user/format.js";
import { type AskUserPanelHitMap, renderAskUserPanel } from "../../core/ask-user/panel-render.js";
import { AskUserPanelState } from "../../core/ask-user/panel-state.js";
import {
  ASK_USER_PROMPT_SNIPPET,
  ASK_USER_TOOL_DESCRIPTION,
  ASK_USER_TOOL_NAME,
  AskUserParameters,
  type NormalizedAskUserRequest,
  normalizeAskUserRequest,
} from "../../core/ask-user/schema.js";
import { redactHighConfidenceSecrets } from "../../core/guard/secret-redact.js";
import {
  type TuiMouseEventLike,
  type TuiMouseResultLike,
  findMouseHit,
  isLeftClick,
  isPointerHoverOrPress,
  makeCachedLinesComponent,
} from "../../core/tui/action-hint.js";
import type { FooterThemeAdapter } from "../../core/tui/tui-primitives.js";
import { isInteractiveTuiMode } from "../session/branch-state.js";
import type {
  TeaInteractionBridge,
  TeaQuestionExternalResponse,
  TeaQuestionSpec,
} from "../session/interaction-bridge.js";

export interface AskUserPanelTui {
  requestRender(): void;
}

export class TeaAskUserPanel {
  focused = false;
  readonly capturesViewportInput = true;
  readonly state: AskUserPanelState;
  private readonly tui: AskUserPanelTui;
  private readonly theme: FooterThemeAdapter;
  private readonly onDone: (outcome: AskUserPanelOutcome) => void;
  private lastHitMap: AskUserPanelHitMap | null = null;
  private hoveredTabIndex: number | undefined = undefined;
  private closed = false;

  constructor(
    request: NormalizedAskUserRequest,
    tui: AskUserPanelTui,
    theme: FooterThemeAdapter,
    onDone: (outcome: AskUserPanelOutcome) => void,
  ) {
    this.state = new AskUserPanelState(request);
    this.tui = tui;
    this.theme = theme;
    this.onDone = onDone;
  }

  handleInput(data: string): void {
    if (this.closed) return;
    this.hoveredTabIndex = undefined;
    const outcome = this.state.handleInput(data);
    if (outcome) {
      this.closeWith(outcome);
      return;
    }
    this.tui.requestRender();
  }

  private handleHoverMouse(x: number | undefined, y: number | undefined): TuiMouseResultLike | undefined {
    const tabIdx = findMouseHit(this.lastHitMap?.tabHits ?? [], x, y);
    let changed = false;
    if (tabIdx !== this.hoveredTabIndex) {
      this.hoveredTabIndex = tabIdx;
      changed = true;
    }
    const optIdx = tabIdx === undefined && typeof y === "number" ? this.lastHitMap?.optionRowMap.get(y) : undefined;
    if (optIdx !== undefined && this.state.hoverOptionAt(optIdx)) {
      changed = true;
    }
    if (changed) {
      this.tui.requestRender();
      return { handled: true, render: true };
    }
    return tabIdx !== undefined || optIdx !== undefined ? { handled: true, render: false } : undefined;
  }

  handleMouse(event: TuiMouseEventLike): TuiMouseResultLike | undefined {
    if (this.closed) return undefined;
    if (event.type === "wheel" && event.wheelDelta) {
      this.hoveredTabIndex = undefined;
      if (this.state.scrollOptionsByDelta(event.wheelDelta)) this.tui.requestRender();
      return { handled: true };
    }
    if (isPointerHoverOrPress(event)) return this.handleHoverMouse(event.x, event.y);
    if (!isLeftClick(event)) return undefined;
    const tabIdx = findMouseHit(this.lastHitMap?.tabHits ?? [], event.x, event.y);
    if (tabIdx !== undefined) {
      this.hoveredTabIndex = undefined;
      if (this.state.selectStep(tabIdx)) this.tui.requestRender();
      return { handled: true };
    }
    const optIdx = typeof event.y === "number" ? this.lastHitMap?.optionRowMap.get(event.y) : undefined;
    if (optIdx !== undefined) {
      const outcome = this.state.activateOptionAt(optIdx);
      if (outcome) this.closeWith(outcome);
      else this.tui.requestRender();
      return { handled: true };
    }
    return undefined;
  }

  render(width: number): string[] {
    return renderAskUserPanel(this.state, width, this.theme, this.focused, {
      hoveredTabIndex: this.hoveredTabIndex,
      onHitMap: (map) => { this.lastHitMap = map; },
    });
  }

  invalidate(): void {
    // Stateless per-width rendering; nothing cached.
  }

  forceClose(outcome: AskUserPanelOutcome): void {
    this.closeWith(outcome);
  }

  private closeWith(outcome: AskUserPanelOutcome): void {
    if (this.closed) return;
    this.closed = true;
    this.onDone(outcome);
  }
}

function firstResultText(result: { content: ReadonlyArray<{ type: string; text?: string }> }): string {
  const hit = result.content.find((part) => part.type === "text" && typeof part.text === "string");
  return hit?.text ?? "";
}

function buildAskUserBlockedMessage(request: NormalizedAskUserRequest): string {
  if (request.title) return request.title;
  const first = request.questions[0]?.question;
  if (!first) return "Answer question";
  return request.questions.length > 1 ? `${first} (+${request.questions.length - 1} more)` : first;
}

function emitAskUserBlocked(
  pi: ExtensionAPI,
  data: { active: true; label: string } | { active: false },
): void {
  try {
    pi.events?.emit("herdr:blocked", data);
  } catch {
    // Fail open: Herdr status notifications must never break ask_user outcomes or cleanup.
    return;
  }
}

async function openAskUserInlinePanel(
  pi: ExtensionAPI,
  request: NormalizedAskUserRequest,
  ctx: ExtensionContext,
  signal: AbortSignal | undefined,
  onPanelOpen: (close: (outcome: AskUserPanelOutcome) => void) => void,
  onPanelClose: (close: ((outcome: AskUserPanelOutcome) => void) | null) => void,
): Promise<AskUserPanelOutcome> {
  if (signal?.aborted) return { kind: "aborted" };
  let closeActive: ((outcome: AskUserPanelOutcome) => void) | null = null;
  let opened = false;
  const onAbort = () => {
    closeActive?.({ kind: "aborted" });
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const outcome = await ctx.ui.custom<AskUserPanelOutcome>(
      (tui, theme, _kb, done) => {
        const panel = new TeaAskUserPanel(request, tui, theme as FooterThemeAdapter, (res) => {
          done(res);
        });
        closeActive = (res) => panel.forceClose(res);
        opened = true;
        emitAskUserBlocked(pi, { active: true, label: buildAskUserBlockedMessage(request) });
        onPanelOpen(closeActive);
        if (signal?.aborted) panel.forceClose({ kind: "aborted" });
        return panel;
      },
      { blocked: { kind: "question", message: buildAskUserBlockedMessage(request) } },
    );
    return outcome ?? { kind: "cancelled" };
  } finally {
    const closing = closeActive;
    if (opened) emitAskUserBlocked(pi, { active: false });
    signal?.removeEventListener("abort", onAbort);
    closeActive = null;
    onPanelClose(closing);
  }
}

function createAskUserCallComponent(
  args: unknown,
  theme: unknown,
  context: { state?: Record<string, unknown>; outputPad?: number },
) {
  const state = context.state;
  if (state) state.__teaHasAskUserResult = false;
  return makeCachedLinesComponent(
    (width) =>
      state?.__teaHasAskUserResult
        ? []
        : renderAskUserCallLines(args, width, theme as FooterThemeAdapter, context.outputPad),
    () => (state?.__teaHasAskUserResult ? 1 : 0),
  );
}

function createAskUserResultComponent(
  result: { content: ReadonlyArray<{ type: string; text?: string }>; details?: unknown },
  options: { expanded: boolean; isPartial: boolean },
  theme: unknown,
  context: { state?: Record<string, unknown>; outputPad?: number; keyHint?: (id: string, desc: string) => string },
) {
  if (context.state) context.state.__teaHasAskUserResult = true;
  const expandHint = typeof context.keyHint === "function" ? context.keyHint("app.tools.expand", "to expand") : undefined;
  return makeCachedLinesComponent((width) =>
    renderAskUserResultLines(result.details, firstResultText(result), width, theme as FooterThemeAdapter, {
      expanded: options.expanded,
      isPartial: options.isPartial,
      padX: context.outputPad,
      ...(expandHint ? { expandHint } : {}),
    }),
  );
}

const ASK_USER_TEXT_KEYS = new Set(["title", "header", "question", "description", "label"]);

function redactAskUserRawValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactAskUserRawValue);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (ASK_USER_TEXT_KEYS.has(k) && typeof v === "string") {
      out[k] = redactHighConfidenceSecrets(v).text;
    } else {
      out[k] = redactAskUserRawValue(v);
    }
  }
  return out;
}

function buildRedactedBridgeAskRequest(rawParams: unknown, fallback: NormalizedAskUserRequest): NormalizedAskUserRequest {
  const normalized = normalizeAskUserRequest(redactAskUserRawValue(rawParams));
  return normalized.ok ? normalized.request : fallback;
}

function toBridgeQuestionSpecs(request: NormalizedAskUserRequest): readonly TeaQuestionSpec[] {
  return request.questions.map((q) => ({
    id: q.id,
    ...(q.header ? { header: q.header } : {}),
    question: q.question,
    ...(q.description ? { description: q.description } : {}),
    selectionMode: q.selectionMode,
    options: q.options.map((opt) => ({
      id: opt.id,
      label: opt.label,
      ...(opt.description ? { description: opt.description } : {}),
      recommended: opt.recommended,
    })),
  }));
}

function mapExternalQuestionResponse(
  request: NormalizedAskUserRequest,
  response: TeaQuestionExternalResponse,
): AskUserPanelOutcome {
  if (response.kind === "cancelled") return { kind: "cancelled" };
  const questionById = new Map(request.questions.map((q) => [q.id, q]));
  const answers: AskUserAnswer[] = [];
  for (const item of response.answers) {
    const q = questionById.get(item.questionId);
    if (!q) continue;
    const optionLabelById = new Map(q.options.map((opt) => [opt.id, opt.label]));
    const selectedLabels = item.selectedOptionIds
      .map((id) => optionLabelById.get(id))
      .filter((label): label is string => typeof label === "string");
    answers.push({
      questionId: q.id,
      ...(q.header ? { header: q.header } : {}),
      question: q.question,
      selectedOptionIds: [...item.selectedOptionIds],
      selectedLabels,
      ...(item.otherText ? { customText: item.otherText } : {}),
    });
  }
  return { kind: "submitted", answers };
}

async function resolveAskUserOutcome(params: {
  pi: ExtensionAPI;
  request: NormalizedAskUserRequest;
  rawParams: unknown;
  ctx: ExtensionContext;
  signal: AbortSignal | undefined;
  interactionBridge?: TeaInteractionBridge;
  getEpoch: () => number;
  setClosePanel: (close: (outcome: AskUserPanelOutcome) => void) => void;
  clearClosePanel: (close: ((outcome: AskUserPanelOutcome) => void) | null) => void;
}): Promise<AskUserPanelOutcome | { readonly kind: "ui_unavailable" }> {
  const { pi, request, rawParams, ctx, signal, interactionBridge, getEpoch, setClosePanel, clearClosePanel } = params;
  const canUseTui = isInteractiveTuiMode(ctx) && typeof ctx.ui?.custom === "function";
  const startEpoch = getEpoch();
  const runTui = (raceSignal: AbortSignal | undefined) =>
    openAskUserInlinePanel(
      pi,
      request,
      ctx,
      raceSignal,
      (close) => setClosePanel(close),
      (closing) => clearClosePanel(closing),
    );

  if (interactionBridge) {
    const bridgeRequest = buildRedactedBridgeAskRequest(rawParams, request);
    const raced = await interactionBridge.requestQuestion({
      ...(bridgeRequest.title ? { title: bridgeRequest.title } : {}),
      questions: toBridgeQuestionSpecs(bridgeRequest),
      signal,
      canUseTui,
      runTui,
    });
    if (getEpoch() !== startEpoch || raced.source === "aborted") return { kind: "aborted" };
    if (raced.source === "unclaimed") return { kind: "ui_unavailable" };
    if (raced.source === "external") return mapExternalQuestionResponse(request, raced.response);
    return raced.value;
  }
  if (!canUseTui) return { kind: "ui_unavailable" };
  const outcome = await runTui(signal);
  return getEpoch() !== startEpoch ? { kind: "aborted" } : outcome;
}

export function registerAskUserExtension(
  pi: ExtensionAPI,
  options?: { readonly interactionBridge?: TeaInteractionBridge },
): void {
  const interactionBridge = options?.interactionBridge;
  let closeRunningPanel: ((outcome: AskUserPanelOutcome) => void) | null = null;
  let sessionEpoch = 0;

  const abortRunningPanel = () => {
    sessionEpoch += 1;
    const close = closeRunningPanel;
    closeRunningPanel = null;
    close?.({ kind: "aborted" });
  };

  pi.on("session_start", abortRunningPanel);
  pi.on("session_tree", abortRunningPanel);
  pi.on("session_shutdown", abortRunningPanel);

  pi.registerTool({
    name: ASK_USER_TOOL_NAME,
    label: "Ask User",
    description: ASK_USER_TOOL_DESCRIPTION,
    promptSnippet: ASK_USER_PROMPT_SNIPPET,
    parameters: AskUserParameters,
    exposure: "model-only",
    executionMode: "sequential",
    renderShell: "self",
    renderCall: (args, theme, context) =>
      createAskUserCallComponent(args, theme, context as { state?: Record<string, unknown>; outputPad?: number }),
    renderResult: (result, options, theme, context) =>
      createAskUserResultComponent(
        result,
        options,
        theme,
        context as { state?: Record<string, unknown>; outputPad?: number; keyHint?: (id: string, desc: string) => string },
      ),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const normalized = normalizeAskUserRequest(params);
      if (!normalized.ok) {
        throw new Error(normalized.error);
      }
      if (signal?.aborted) {
        const formatted = formatAskUserModelResult(normalized.request, { kind: "aborted" });
        return { content: [{ type: "text", text: formatted.text }], details: formatted.details };
      }
      const effectiveOutcome = await resolveAskUserOutcome({
        pi,
        request: normalized.request,
        rawParams: params,
        ctx,
        signal,
        interactionBridge,
        getEpoch: () => sessionEpoch,
        setClosePanel: (close) => {
          closeRunningPanel = close;
        },
        clearClosePanel: (closing) => {
          if (closing && closeRunningPanel === closing) closeRunningPanel = null;
        },
      });
      const formatted = formatAskUserModelResult(normalized.request, effectiveOutcome);
      return {
        content: [{ type: "text", text: formatted.text }],
        details: formatted.details,
      };
    },
  });
}
