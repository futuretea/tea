import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, renderFakeCursor, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { sanitizeTerminalInlineText } from "../../core/guard/terminal-sanitize.js";
import { resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import { type RouteDefinitionConfig, isVirtualModelLike } from "../../core/config/routing/config.js";
import { redactHighConfidenceSecrets } from "../../core/guard/secret-redact.js";
import { recordSubagentUsage } from "../../core/guard/session/usage-bridge.js";
import {
  PROMPT_SUGGESTION_TIMEOUT_MS,
  type PromptSuggestionEntryLike,
  type PromptSuggestionMessageLike,
  buildPromptSuggestionStreamOptions,
  buildRecentConversationPromptFromEntries,
  hasStoppedFinalAssistant,
  resolvePromptSuggestionModel,
  validatePromptSuggestion,
} from "../../core/suggestion/prompt-suggestion.js";
import {
  type SamePrefixSuggestionPlan,
  buildSamePrefixSuggestionStreamOptions,
  resolveSamePrefixSuggestionPlan,
} from "../../core/suggestion/same-prefix-suggestion.js";
import { isInteractiveTuiMode } from "../session/branch-state.js";
import type { WireSnapshotReader } from "../session/wire-snapshot-hub.js";
import {
  collectAllowedSuggestionCommands,
  collectAvailableSkillsForSuggestion,
  collectSessionStateForSuggestion,
  registerSuggestionsCommand,
} from "./prompt-suggestion-commands.js";

export { registerSuggestionsCommand };

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export interface PromptSuggestionEditorBridge {
  getVisibleSuggestion(): string | undefined;
  getLoadingPlaceholder?(): string | undefined;
  triggerManual?(): boolean;
  dismiss?(): void;
}

export interface GhostThemeLike {
  fg(color: string, text: string): string;
}

export function formatGhostPlaceholderLine(
  suggestion: string,
  innerWidth: number,
  paddingX: number,
  focused: boolean,
  theme?: GhostThemeLike,
): string {
  const safeWidth = Math.max(1, Math.floor(innerWidth));
  const maxPadding = Math.max(0, Math.floor((safeWidth - 1) / 2));
  const clampedPad = Math.min(Math.max(0, paddingX), maxPadding);
  const contentWidth = Math.max(1, safeWidth - clampedPad * 2);
  const fitted = truncateToWidth(suggestion, contentWidth, "…");
  const firstGrapheme = graphemeSegmenter.segment(fitted)[Symbol.iterator]().next().value?.segment ?? "";
  const rest = fitted.slice(firstGrapheme.length);
  const marker = focused ? CURSOR_MARKER : "";
  const dim = (text: string) => (theme && text ? theme.fg("dim", text) : text);
  const displayText = firstGrapheme
    ? `${marker}${renderFakeCursor(dim(firstGrapheme))}${dim(rest)}`
    : `${marker}${renderFakeCursor(" ")}`;
  const visible = firstGrapheme ? visibleWidth(fitted) : 1;
  const padRight = " ".repeat(Math.max(0, contentWidth - visible));
  const lrPad = " ".repeat(clampedPad);
  return `${lrPad}${displayText}${padRight}${lrPad}`;
}

interface GenerationInput {
  readonly gen: number;
  readonly sessionId: string;
  readonly leafId: string | null | undefined;
  readonly model: NonNullable<ExtensionContext["model"]>;
  readonly manual: boolean;
  readonly samePrefixPlan?: SamePrefixSuggestionPlan;
  readonly prompt: string;
  readonly latestUserText: string;
  readonly allowedSkillNames: ReadonlySet<string>;
  readonly allowedCommands: ReadonlySet<string>;
  readonly ctx: ExtensionContext;
  readonly controller: AbortController;
  readonly timeoutTimer: ReturnType<typeof setTimeout>;
}

function readBranchEntries(ctx: ExtensionContext): readonly PromptSuggestionEntryLike[] {
  return ctx.sessionManager.buildContextEntries?.() ?? ctx.sessionManager.getBranch();
}

export class PromptSuggestionController implements PromptSuggestionEditorBridge {
  private readonly pi: ExtensionAPI;
  private readonly env: NodeJS.ProcessEnv;
  private readonly onVisibilityChange: () => void;
  private readonly isEditorMounted: () => boolean;
  private readonly isDraftEmpty: () => boolean;
  private readonly wireSnapshotReader?: WireSnapshotReader;
  private activeCtx: ExtensionContext | null = null;
  private activeSuggestion: string | null = null;
  private manualLoading = false;
  private inFlight: AbortController | null = null;
  private scheduledTimer: ReturnType<typeof setTimeout> | null = null;
  private timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private gen = 0;
  private isWorking = false;
  private uiPromptActive = false;
  private lastRunWasUserDriven = false;
  private lastModelError: string | undefined = undefined;
  private disposed = false;

  constructor(
    pi: ExtensionAPI,
    env: NodeJS.ProcessEnv,
    onVisibilityChange: () => void,
    isEditorMounted: () => boolean = () => true,
    isDraftEmpty: () => boolean = () => true,
    wireSnapshotReader?: WireSnapshotReader,
  ) {
    this.pi = pi;
    this.env = env;
    this.onVisibilityChange = onVisibilityChange;
    this.isEditorMounted = isEditorMounted;
    this.isDraftEmpty = isDraftEmpty;
    this.wireSnapshotReader = wireSnapshotReader;
  }

  getVisibleSuggestion(): string | undefined {
    if (this.disposed || this.isWorking || this.uiPromptActive) return undefined;
    return this.activeSuggestion ?? undefined;
  }

  getLoadingPlaceholder(): string | undefined {
    if (this.disposed || this.isWorking || this.uiPromptActive || !this.manualLoading) return undefined;
    return "Suggesting…";
  }

  getLastModelError(): string | undefined {
    return this.lastModelError;
  }

  clearLastModelError(): void {
    this.lastModelError = undefined;
  }

  private notify(): void {
    this.onVisibilityChange();
  }

  private clearTimers(): void {
    if (this.scheduledTimer !== null) {
      clearTimeout(this.scheduledTimer);
      this.scheduledTimer = null;
    }
    if (this.timeoutTimer !== null) {
      clearTimeout(this.timeoutTimer);
      this.timeoutTimer = null;
    }
  }

  private abortPendingGeneration(): void {
    const wasLoading = this.manualLoading;
    this.manualLoading = false;
    if (this.scheduledTimer === null && this.inFlight === null) {
      if (wasLoading) this.notify();
      return;
    }
    this.gen += 1;
    this.clearTimers();
    if (this.inFlight) {
      const active = this.inFlight;
      this.inFlight = null;
      active.abort();
    }
    if (wasLoading) this.notify();
  }

  cancelAndClear(): void {
    this.gen += 1;
    this.clearTimers();
    this.manualLoading = false;
    if (this.inFlight) {
      const active = this.inFlight;
      this.inFlight = null;
      active.abort();
    }
    this.activeSuggestion = null;
    this.notify();
  }

  onDraftChange(text: string): void {
    if (text.length > 0) this.abortPendingGeneration();
  }

  onSessionStart(ctx?: ExtensionContext): void {
    this.activeCtx = ctx ?? null;
    this.disposed = false;
    this.isWorking = false;
    this.uiPromptActive = false;
    this.lastRunWasUserDriven = false;
    this.lastModelError = undefined;
    this.cancelAndClear();
  }

  onSessionTree(ctx?: ExtensionContext): void {
    if (ctx) this.activeCtx = ctx;
    this.lastRunWasUserDriven = false;
    this.cancelAndClear();
  }

  onSessionShutdown(): void {
    this.activeCtx = null;
    this.disposed = true;
    this.isWorking = false;
    this.uiPromptActive = false;
    this.lastRunWasUserDriven = false;
    this.cancelAndClear();
  }

  onUiPromptStart(): void {
    this.uiPromptActive = true;
    this.notify();
  }

  onUiPromptEnd(): void {
    this.uiPromptActive = false;
    this.notify();
  }

  onInput(): void {
    this.cancelAndClear();
  }

  dismiss(): void {
    this.cancelAndClear();
  }

  onBeforeAgentStart(event: { messageType?: string; prompt?: string }): void {
    this.cancelAndClear();
    this.lastRunWasUserDriven =
      event.messageType === "user" && typeof event.prompt === "string" && event.prompt.trim().length > 0;
  }

  onAgentStart(): void {
    this.isWorking = true;
    this.cancelAndClear();
  }

  onAgentEnd(): void {
    this.isWorking = false;
    this.notify();
  }

  private isEnabledForCwd(cwd: string): {
    enabled: boolean;
    model?: string;
    routingRoutes: readonly RouteDefinitionConfig[];
  } {
    const teaHome = resolveTeaHome(this.env);
    const effective = resolveEffectiveConfigCached(teaHome, cwd, this.env).effective;
    return { ...effective.promptSuggestion, routingRoutes: effective.routing?.routes ?? [] };
  }

  private isStillCurrent(gen: number, sessionId: string, leafId: string | null | undefined, ctx: ExtensionContext): boolean {
    if (this.disposed || gen !== this.gen || this.isWorking || this.uiPromptActive) return false;
    if (!this.isEditorMounted() || !this.isDraftEmpty()) return false;
    if (!ctx.isIdle() || ctx.hasPendingMessages()) return false;
    const rawCurrentId = ctx.sessionManager.getSessionId?.() ?? "";
    const currentSessionId = rawCurrentId.trim() || "unknown";
    const currentLeafId = ctx.sessionManager.getLeafId?.();
    return currentSessionId === sessionId && currentLeafId === leafId;
  }

  private canScheduleSettled(
    event: { aborted?: boolean },
    ctx: ExtensionContext,
    wasUserDriven: boolean,
  ): boolean {
    if (this.disposed || event.aborted || !wasUserDriven || this.uiPromptActive) return false;
    if (!this.isEditorMounted() || !this.isDraftEmpty() || !isInteractiveTuiMode(ctx)) return false;
    return !ctx.hasPendingMessages();
  }

  private launchGeneration(args: {
    readonly gen: number;
    readonly sessionId: string;
    readonly leafId: string | null | undefined;
    readonly model: NonNullable<ExtensionContext["model"]>;
    readonly modelSource: "configured" | "session";
    readonly manual: boolean;
    readonly entries: readonly PromptSuggestionEntryLike[];
    readonly ctx: ExtensionContext;
  }): boolean {
    const availableSkills = collectAvailableSkillsForSuggestion(this.pi, args.ctx.cwd, this.env);
    const allowedCommands = collectAllowedSuggestionCommands(this.pi);
    const sessionState = collectSessionStateForSuggestion(args.ctx, args.entries, this.env);
    const recent = buildRecentConversationPromptFromEntries(args.entries, {
      mode: "main",
      availableSkills,
      sessionState,
      allowedCommands,
    });
    if (!recent.hasContext) return false;

    const thinkingLevel =
      typeof this.pi.getThinkingLevel === "function" ? String(this.pi.getThinkingLevel() ?? "off") : "off";
    const samePrefix = resolveSamePrefixSuggestionPlan({
      snapshot: this.wireSnapshotReader?.getSnapshot(),
      modelSource: args.modelSource,
      sessionModel: args.ctx.model,
      targetModel: args.model,
      sessionId: args.sessionId,
      thinkingLevel,
      sessionState,
      availableSkills,
      allowedCommands,
      queryText: recent.latestUserText,
    });

    const controller = new AbortController();
    this.inFlight = controller;
    if (args.manual) {
      this.manualLoading = true;
      this.notify();
    }
    const timeoutTimer = setTimeout(() => controller.abort(), PROMPT_SUGGESTION_TIMEOUT_MS);
    timeoutTimer.unref?.();
    this.timeoutTimer = timeoutTimer;

    void this.runGeneration({
      gen: args.gen,
      sessionId: args.sessionId,
      leafId: args.leafId,
      model: args.model,
      manual: args.manual,
      ...(samePrefix.ok ? { samePrefixPlan: samePrefix.plan } : {}),
      prompt: recent.prompt,
      latestUserText: recent.latestUserText,
      allowedSkillNames: new Set(availableSkills.map((skill) => skill.name)),
      allowedCommands,
      ctx: args.ctx,
      controller,
      timeoutTimer,
    });
    return true;
  }

  private scheduleDeferredGeneration(args: {
    readonly gen: number;
    readonly sessionId: string;
    readonly leafId: string | null | undefined;
    readonly model: NonNullable<ExtensionContext["model"]>;
    readonly modelSource: "configured" | "session";
    readonly ctx: ExtensionContext;
  }): void {
    // Yield one macrotask so later agent_settled listeners (e.g. /goal continuations)
    // can enqueue work before we scan skill tiers, assemble context, or spend a model call.
    this.scheduledTimer = setTimeout(() => {
      this.scheduledTimer = null;
      if (!this.isStillCurrent(args.gen, args.sessionId, args.leafId, args.ctx)) return;
      if (!this.isEnabledForCwd(args.ctx.cwd).enabled) return;

      const entries = readBranchEntries(args.ctx);
      if (!hasStoppedFinalAssistant(entries)) return;
      this.launchGeneration({ ...args, manual: false, entries });
    }, 0);
    this.scheduledTimer.unref?.();
  }

  private canTriggerManual(ctx: ExtensionContext | null): ctx is ExtensionContext {
    if (!ctx || this.disposed || this.isWorking || this.uiPromptActive) return false;
    return this.isEditorMounted() && this.isDraftEmpty() && isInteractiveTuiMode(ctx) && ctx.isIdle() && !ctx.hasPendingMessages();
  }

  triggerManual(ctxOverride?: ExtensionContext): boolean {
    const ctx = ctxOverride ?? this.activeCtx;
    if (!this.canTriggerManual(ctx)) return false;
    if (this.inFlight) {
      if (!this.manualLoading) { this.manualLoading = true; this.notify(); }
      return true;
    }

    const cfg = this.isEnabledForCwd(ctx.cwd);
    const resolved = resolvePromptSuggestionModel({
      configuredModelRef: cfg.model,
      sessionModel: ctx.model,
      registry: ctx.modelRegistry,
      routingRoutes: cfg.routingRoutes,
    });
    if (!resolved.ok) {
      const safeErr = sanitizeTerminalInlineText(redactHighConfidenceSecrets(resolved.error).text);
      this.lastModelError = resolved.configured || isVirtualModelLike(ctx.model) ? safeErr : undefined;
      ctx.ui?.notify?.(`Prompt suggestion unavailable: ${safeErr}`, "warning");
      return false;
    }
    this.lastModelError = undefined;

    const entries = readBranchEntries(ctx);
    this.cancelAndClear();
    const started = this.launchGeneration({
      gen: this.gen,
      sessionId: (ctx.sessionManager.getSessionId?.() ?? "").trim() || "unknown",
      leafId: ctx.sessionManager.getLeafId?.(),
      model: resolved.model,
      modelSource: resolved.source,
      manual: true,
      entries,
      ctx,
    });
    if (!started) ctx.ui?.notify?.("No conversation context yet for prompt suggestions.", "info");
    return started;
  }

  onAgentSettled(event: { aborted?: boolean }, ctx: ExtensionContext): void {
    this.activeCtx = ctx;
    this.isWorking = false;
    const wasUserDriven = this.lastRunWasUserDriven;
    this.lastRunWasUserDriven = false;
    if (!this.canScheduleSettled(event, ctx, wasUserDriven)) {
      this.notify();
      return;
    }

    const cfg = this.isEnabledForCwd(ctx.cwd);
    if (!cfg.enabled) {
      this.notify();
      return;
    }

    const entries = readBranchEntries(ctx);
    if (!hasStoppedFinalAssistant(entries)) {
      this.notify();
      return;
    }

    const resolved = resolvePromptSuggestionModel({
      configuredModelRef: cfg.model,
      sessionModel: ctx.model,
      registry: ctx.modelRegistry,
      routingRoutes: cfg.routingRoutes,
    });
    if (!resolved.ok) {
      this.lastModelError = resolved.configured || isVirtualModelLike(ctx.model) ? resolved.error : undefined;
      this.notify();
      return;
    }
    this.lastModelError = undefined;

    this.cancelAndClear();
    const rawSessionId = ctx.sessionManager.getSessionId?.() ?? "";
    const normalizedSessionId = rawSessionId.trim() || "unknown";
    this.scheduleDeferredGeneration({
      gen: this.gen,
      sessionId: normalizedSessionId,
      leafId: ctx.sessionManager.getLeafId?.(),
      model: resolved.model,
      modelSource: resolved.source,
      ctx,
    });
  }

  private async requestSuggestionMessage(
    input: GenerationInput,
  ): Promise<{ readonly message: PromptSuggestionMessageLike; readonly usages: readonly unknown[] } | null> {
    const { model, samePrefixPlan, prompt, latestUserText, allowedSkillNames, allowedCommands, ctx, controller } = input;
    const usages: unknown[] = [];
    if (samePrefixPlan) {
      try {
        const stream = ctx.modelRegistry.streamSimple(
          model,
          {
            messages: [
              ...samePrefixPlan.prefixMessages,
              { role: "user", content: samePrefixPlan.instructionText, timestamp: Date.now() },
            ] as Parameters<typeof ctx.modelRegistry.streamSimple>[1]["messages"],
          },
          buildSamePrefixSuggestionStreamOptions(
            model,
            samePrefixPlan.sessionId,
            samePrefixPlan.thinkingLevel,
            controller.signal,
          ) as Parameters<typeof ctx.modelRegistry.streamSimple>[2],
        );
        const msg = await stream.result();
        if (msg.usage) usages.push(msg.usage);
        if (controller.signal.aborted || msg.stopReason === "aborted") return null;
        const verdict = validatePromptSuggestion(msg, latestUserText, { allowedSkillNames, allowedCommands });
        if (verdict.ok || verdict.abstained) {
          return { message: msg, usages };
        }
      } catch (err) {
        if (controller.signal.aborted) return null;
        void err;
      }
    }
    if (controller.signal.aborted) return null;
    const fallbackStream = ctx.modelRegistry.streamSimple(
      model,
      {
        messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
      },
      buildPromptSuggestionStreamOptions(model, controller.signal),
    );
    const fallbackMsg = await fallbackStream.result();
    if (fallbackMsg.usage) usages.push(fallbackMsg.usage);
    return { message: fallbackMsg, usages };
  }

  private recordUsages(model: GenerationInput["model"], usages: readonly unknown[]): void {
    const modelRef = `${model.provider}/${model.id}`;
    for (const usage of usages) {
      recordSubagentUsage(
        this.pi,
        { model: modelRef, usage: usage as Parameters<typeof recordSubagentUsage>[1]["usage"] },
        "prompt-suggestion",
      );
    }
  }

  private handleGenerationError(input: GenerationInput, err: unknown): void {
    if (input.controller.signal.aborted || input.gen !== this.gen) return;
    const rawErr = err instanceof Error ? err.message : String(err);
    const safeErr = sanitizeTerminalInlineText(redactHighConfidenceSecrets(rawErr).text);
    this.lastModelError = safeErr;
    if (input.manual || this.manualLoading) {
      input.ctx.ui?.notify?.(`Prompt suggestion failed: ${safeErr}`, "warning");
    }
  }

  private finishGeneration(controller: AbortController, timeoutTimer: ReturnType<typeof setTimeout>): void {
    clearTimeout(timeoutTimer);
    if (this.timeoutTimer === timeoutTimer) this.timeoutTimer = null;
    if (this.inFlight !== controller) return;
    this.inFlight = null;
    if (this.manualLoading) {
      this.manualLoading = false;
      this.notify();
    }
  }

  private async runGeneration(input: GenerationInput): Promise<void> {
    try {
      const response = await this.requestSuggestionMessage(input);
      if (!response) return;
      // Verify staleness BEFORE appendUsage: Pi's SessionManager.appendUsage() advances
      // leafId, and stale/branch-switched runs must not append usage to another branch.
      if (input.controller.signal.aborted || !this.isStillCurrent(input.gen, input.sessionId, input.leafId, input.ctx)) return;
      const wasManual = input.manual || this.manualLoading;
      if (!wasManual && !this.isEnabledForCwd(input.ctx.cwd).enabled) return;

      this.recordUsages(input.model, response.usages);
      const verdict = validatePromptSuggestion(response.message, input.latestUserText, {
        allowedSkillNames: input.allowedSkillNames,
        allowedCommands: input.allowedCommands,
      });
      if (!verdict.ok) {
        if (wasManual) {
          this.manualLoading = false;
          this.notify();
          input.ctx.ui?.notify?.("No next-step suggestion for the current turn.", "info");
        }
        return;
      }
      this.manualLoading = false;
      this.activeSuggestion = verdict.text;
      this.notify();
    } catch (err) {
      this.handleGenerationError(input, err);
    } finally {
      this.finishGeneration(input.controller, input.timeoutTimer);
    }
  }
}
