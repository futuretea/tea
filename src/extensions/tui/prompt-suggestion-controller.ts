import { convertToLlm, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sanitizeTerminalInlineText } from "../../core/guard/terminal-sanitize.js";
import { resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import { resolveEffectivePromptSuggestionMode } from "../../core/config/prompt-suggestion-config.js";
import { type RouteDefinitionConfig, isVirtualModelLike } from "../../core/config/routing/config.js";
import type { PromptSuggestionSwitchMode } from "../../core/config-schema.js";
import { redactHighConfidenceSecrets } from "../../core/guard/secret-redact.js";
import { recordSubagentUsage } from "../../core/guard/session/usage-bridge.js";
import {
  PROMPT_SUGGESTION_TIMEOUT_MS,
  type PromptSuggestionEntryLike,
  buildRecentConversationPromptFromEntries,
  hasStoppedFinalAssistant,
  resolvePromptSuggestionModel,
  validatePromptSuggestions,
} from "../../core/suggestion/prompt-suggestion.js";
import {
  type SamePrefixSuggestionPlan,
  resolveSamePrefixSuggestionPlan,
} from "../../core/suggestion/same-prefix-suggestion.js";
import {
  type GhostThemeLike,
  type InlineGhostLineOptions,
  ModeACacheMissTracker,
  type PromptSuggestionPrefixMatch,
  type PromptSuggestionResultCache,
  executeDualModeSuggestionRequest,
  formatGhostPlaceholderLine,
  formatInlineGhostLine,
  getSharedPromptSuggestionCache,
  isSuggestionCtxIdle,
  matchPrefixSuggestionInList,
  readSuggestionBranchEntries,
  readSuggestionSessionId,
  resolveConversationAnchor,
  resolveGhostSuggestionBadges,
} from "../../core/suggestion/suggestion-runtime.js";
import { isInteractiveTuiMode } from "../session/branch-state.js";
import { resolveSessionTeam } from "../router/team/session-state.js";
import { resolveDefaultTeamProfile } from "../../core/config/routing/team-config.js";
import type { WireSnapshotReader } from "../session/wire-snapshot-hub.js";
import {
  collectAllowedSuggestionCommands,
  collectAvailableSkillsForSuggestion,
  collectSessionStateForSuggestion,
  registerSuggestionsCommand,
} from "./prompt-suggestion-commands.js";

export {
  formatGhostPlaceholderLine,
  formatInlineGhostLine,
  registerSuggestionsCommand,
  resolveGhostSuggestionBadges,
  type GhostThemeLike,
  type InlineGhostLineOptions,
  type PromptSuggestionPrefixMatch,
};

export interface PromptSuggestionEditorBridge {
  getVisibleSuggestion(): string | undefined;
  getVisibleSuggestions?(): readonly string[];
  matchPrefixSuggestion?(typed: string): PromptSuggestionPrefixMatch | undefined;
  getLoadingPlaceholder?(): string | undefined;
  shouldShowOffHint?(): boolean;
  markAccepted?(typed?: string, fullText?: string): void;
  triggerManual?(): boolean;
  dismiss?(typed?: string): void;
  onDraftChange?(text: string, meta?: { readonly userTyped?: boolean }): void;
}

interface GenerationInput {
  readonly gen: number;
  readonly sessionId: string;
  readonly anchor: string;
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

export class PromptSuggestionController implements PromptSuggestionEditorBridge {
  private readonly pi: ExtensionAPI;
  private readonly env: NodeJS.ProcessEnv;
  private readonly onVisibilityChange: () => void;
  private readonly isEditorMounted: () => boolean;
  private readonly isDraftEmpty: () => boolean;
  private readonly wireSnapshotReader?: WireSnapshotReader;
  private readonly resultCache: PromptSuggestionResultCache;
  private readonly modeACacheTracker = new ModeACacheMissTracker();
  private activeCtx: ExtensionContext | null = null;
  private activeSuggestions: readonly string[] = [];
  private activeCacheCoord: { readonly scopeKey: string; readonly sessionId: string; readonly anchor: string } | null = null;
  private manualLoading = false;
  private inFlight: AbortController | null = null;
  private scheduledTimer: ReturnType<typeof setTimeout> | null = null;
  private timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private gen = 0;
  private isWorking = false;
  private uiPromptActive = false;
  private lastRunWasUserDriven = false;
  private lastModelError: string | undefined = undefined;
  private consecutiveDismissals = 0;
  private autoSnoozed = false;
  private shownAutoTurnCount = 0;
  private showOffHintEligible = false;
  private disposed = false;

  constructor(
    pi: ExtensionAPI,
    env: NodeJS.ProcessEnv,
    onVisibilityChange: () => void,
    isEditorMounted: () => boolean = () => true,
    isDraftEmpty: () => boolean = () => true,
    wireSnapshotReader?: WireSnapshotReader,
    resultCache: PromptSuggestionResultCache = getSharedPromptSuggestionCache(),
  ) {
    this.pi = pi;
    this.env = env;
    this.onVisibilityChange = onVisibilityChange;
    this.isEditorMounted = isEditorMounted;
    this.isDraftEmpty = isDraftEmpty;
    this.wireSnapshotReader = wireSnapshotReader;
    this.resultCache = resultCache;
  }

  getVisibleSuggestion(): string | undefined { return this.getVisibleSuggestions()[0]; }
  getVisibleSuggestions(): readonly string[] { return this.disposed || this.isWorking || this.uiPromptActive ? [] : this.activeSuggestions; }
  matchPrefixSuggestion(typed: string): PromptSuggestionPrefixMatch | undefined { return matchPrefixSuggestionInList(this.getVisibleSuggestions(), typed); }
  getLoadingPlaceholder(): string | undefined { return this.disposed || this.isWorking || this.uiPromptActive || !this.manualLoading ? undefined : "Suggesting…"; }

  getLastModelError(): string | undefined { return this.lastModelError; }
  clearLastModelError(): void { this.lastModelError = undefined; }
  resetDismissBackoff(): void { this.consecutiveDismissals = 0; this.autoSnoozed = false; }
  isAutoSnoozed(): boolean { return this.autoSnoozed; }
  markAccepted(): void { this.resetDismissBackoff(); this.showOffHintEligible = false; }
  shouldShowOffHint(): boolean { return this.showOffHintEligible; }
  private notify(): void { this.onVisibilityChange(); }

  private resetSessionTracking(): void {
    this.lastRunWasUserDriven = false;
    this.consecutiveDismissals = 0;
    this.autoSnoozed = false;
    this.shownAutoTurnCount = 0;
    this.showOffHintEligible = false;
  }

  private clearTimers(): void {
    if (this.scheduledTimer !== null) { clearTimeout(this.scheduledTimer); this.scheduledTimer = null; }
    if (this.timeoutTimer !== null) { clearTimeout(this.timeoutTimer); this.timeoutTimer = null; }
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
    this.activeSuggestions = [];
    this.activeCacheCoord = null;
    this.notify();
  }

  private resolveScopeKey(cwd: string): string { return `${resolveTeaHome(this.env)}\0${cwd}`; }

  private tryRestoreCached(ctx: ExtensionContext | undefined): void {
    if (!ctx?.cwd || this.disposed || this.isWorking || this.uiPromptActive || !isInteractiveTuiMode(ctx)) return;
    if (!isSuggestionCtxIdle(ctx) || !this.isDraftEmpty() || this.autoSnoozed || this.readSuggestionSettings(ctx.cwd).mode !== "on") return;
    const entries = readSuggestionBranchEntries(ctx);
    const sessionId = readSuggestionSessionId(ctx);
    const anchor = resolveConversationAnchor(entries, ctx.sessionManager?.getLeafId?.());
    const scopeKey = this.resolveScopeKey(ctx.cwd);
    const cached = this.resultCache.get(scopeKey, sessionId, anchor);
    if (!cached || cached.length === 0) return;
    this.activeSuggestions = cached;
    this.activeCacheCoord = { scopeKey, sessionId, anchor };
    this.notify();
  }

  private retireActiveCache(): void {
    if (this.activeCacheCoord) {
      this.resultCache.retire(this.activeCacheCoord.scopeKey, this.activeCacheCoord.sessionId, this.activeCacheCoord.anchor);
    }
    if (!this.activeCtx?.cwd) return;
    const entries = readSuggestionBranchEntries(this.activeCtx);
    const anchor = resolveConversationAnchor(entries, this.activeCtx.sessionManager?.getLeafId?.());
    this.resultCache.retire(this.resolveScopeKey(this.activeCtx.cwd), readSuggestionSessionId(this.activeCtx), anchor);
  }

  onDraftChange(text: string): void { if (text.length > 0) this.abortPendingGeneration(); }

  onSessionStart(ctx?: ExtensionContext): void {
    this.activeCtx = ctx ?? null;
    this.disposed = false;
    this.isWorking = false;
    this.uiPromptActive = false;
    this.lastModelError = undefined;
    this.resetSessionTracking();
    this.modeACacheTracker.reset();
    this.cancelAndClear();
    this.tryRestoreCached(ctx);
  }

  onSessionTree(ctx?: ExtensionContext): void {
    if (ctx) this.activeCtx = ctx;
    this.isWorking = false;
    this.resetSessionTracking();
    this.cancelAndClear();
    this.tryRestoreCached(ctx ?? this.activeCtx ?? undefined);
  }

  onSessionCompact(ctx?: ExtensionContext): void {
    if (ctx) this.activeCtx = ctx;
    this.modeACacheTracker.reset();
    this.cancelAndClear();
  }

  onSessionShutdown(): void {
    this.activeCtx = null;
    this.disposed = true;
    this.isWorking = false;
    this.uiPromptActive = false;
    this.resetSessionTracking();
    this.modeACacheTracker.reset();
    this.cancelAndClear();
  }

  onUiPromptStart(): void { this.uiPromptActive = true; this.notify(); }
  onUiPromptEnd(): void { this.uiPromptActive = false; this.notify(); }

  onInput(): void {
    if (this.activeSuggestions.length > 0) this.consecutiveDismissals = 0;
    this.cancelAndClear();
  }

  dismiss(): void {
    const hadVisible = this.activeSuggestions.length > 0;
    this.retireActiveCache();
    this.cancelAndClear();
    if (!hadVisible) return;
    this.showOffHintEligible = false;
    this.consecutiveDismissals += 1;
    if (this.consecutiveDismissals >= 2 && !this.autoSnoozed && this.activeCtx?.cwd && this.readSuggestionSettings(this.activeCtx.cwd).mode === "on") {
      this.autoSnoozed = true;
      this.activeCtx.ui?.notify?.("Auto prompt suggestions paused for this session (Tab×2 triggers manually; run /suggestions manual or /suggestions off to save).", "info");
    }
  }

  onBeforeAgentStart(event: { messageType?: string; prompt?: string }): void {
    const isUser = event.messageType === "user" && typeof event.prompt === "string" && event.prompt.trim().length > 0;
    if (isUser) {
      if (this.activeSuggestions.length > 0) this.consecutiveDismissals = 0;
      this.retireActiveCache();
    }
    this.cancelAndClear();
    this.lastRunWasUserDriven = isUser;
  }

  onAgentStart(): void { this.isWorking = true; this.cancelAndClear(); }
  onAgentEnd(): void { this.isWorking = false; this.notify(); }

  private readSuggestionSettings(cwd: string, ctx?: ExtensionContext): {
    mode: PromptSuggestionSwitchMode;
    source: "env" | "config";
    model?: string;
    teamFastModel?: string;
    routingRoutes: readonly RouteDefinitionConfig[];
  } {
    const teaHome = resolveTeaHome(this.env);
    const effective = resolveEffectiveConfigCached(teaHome, cwd, this.env).effective;
    const resolved = resolveEffectivePromptSuggestionMode(effective.promptSuggestion, this.env);
    const targetCtx = ctx ?? this.activeCtx;
    const activeSlots = targetCtx
      ? resolveSessionTeam(targetCtx, effective.team, this.env).slots
      : resolveDefaultTeamProfile(effective.team).slots;
    return {
      mode: resolved.mode,
      source: resolved.source,
      model: effective.promptSuggestion.model,
      teamFastModel: activeSlots.fast?.model,
      routingRoutes: effective.routing?.routes ?? [],
    };
  }

  private isStillCurrent(gen: number, sessionId: string, anchor: string, ctx: ExtensionContext): boolean {
    if (this.disposed || gen !== this.gen || this.isWorking || this.uiPromptActive) return false;
    if (!this.isEditorMounted() || !this.isDraftEmpty() || !isSuggestionCtxIdle(ctx)) return false;
    if (readSuggestionSessionId(ctx) !== sessionId) return false;
    const currentAnchor = resolveConversationAnchor(readSuggestionBranchEntries(ctx), ctx.sessionManager?.getLeafId?.());
    return currentAnchor === anchor;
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
    readonly anchor: string;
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

    const modelKey = `${args.model.provider}/${args.model.id}`;
    const thinkingLevel =
      typeof this.pi.getThinkingLevel === "function" ? String(this.pi.getThinkingLevel() ?? "off") : "off";
    const samePrefix = this.modeACacheTracker.isBypassed(modelKey)
      ? { ok: false as const, reason: "mode_a_cache_miss_bypass" }
      : resolveSamePrefixSuggestionPlan({
          snapshot: this.wireSnapshotReader?.getSnapshot(),
          modelSource: args.modelSource,
          sessionModel: args.ctx.model,
          targetModel: args.model,
          sessionId: args.sessionId,
          thinkingLevel,
          sessionState,
          availableSkills,
          allowedCommands,
          queryText: recent.skillQuery,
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
      anchor: args.anchor,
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
    readonly anchor: string;
    readonly model: NonNullable<ExtensionContext["model"]>;
    readonly modelSource: "configured" | "session";
    readonly ctx: ExtensionContext;
  }): void {
    // Yield one macrotask so later agent_settled listeners (e.g. /goal continuations)
    // can enqueue work before we scan skill tiers, assemble context, or spend a model call.
    this.scheduledTimer = setTimeout(() => {
      this.scheduledTimer = null;
      if (!this.isStillCurrent(args.gen, args.sessionId, args.anchor, args.ctx)) return;
      if (this.autoSnoozed || this.readSuggestionSettings(args.ctx.cwd).mode !== "on") return;

      const entries = readSuggestionBranchEntries(args.ctx);
      if (!hasStoppedFinalAssistant(entries)) return;
      this.launchGeneration({ ...args, manual: false, entries });
    }, 0);
    this.scheduledTimer.unref?.();
  }

  private canTriggerManual(ctx: ExtensionContext | null): ctx is ExtensionContext {
    if (!ctx || this.disposed || this.isWorking || this.uiPromptActive) return false;
    return this.isEditorMounted() && this.isDraftEmpty() && isInteractiveTuiMode(ctx) && isSuggestionCtxIdle(ctx);
  }

  triggerManual(ctxOverride?: ExtensionContext): boolean {
    const ctx = ctxOverride ?? this.activeCtx;
    if (!this.canTriggerManual(ctx)) return false;
    const cfg = this.readSuggestionSettings(ctx.cwd, ctx);
    if (cfg.mode === "off") return false;
    this.resetDismissBackoff();
    if (this.inFlight) {
      if (!this.manualLoading) { this.manualLoading = true; this.notify(); }
      return true;
    }
    const resolved = resolvePromptSuggestionModel({
      configuredModelRef: cfg.model,
      teamFastModelRef: cfg.teamFastModel,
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

    const entries = readSuggestionBranchEntries(ctx);
    const anchor = resolveConversationAnchor(entries, ctx.sessionManager?.getLeafId?.());
    this.cancelAndClear();
    const started = this.launchGeneration({
      gen: this.gen,
      sessionId: readSuggestionSessionId(ctx),
      anchor,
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
    if (!this.canScheduleSettled(event, ctx, wasUserDriven) || this.autoSnoozed) { this.notify(); return; }
    const cfg = this.readSuggestionSettings(ctx.cwd, ctx);
    if (cfg.mode !== "on") { this.notify(); return; }
    const entries = readSuggestionBranchEntries(ctx);
    if (!hasStoppedFinalAssistant(entries)) { this.notify(); return; }

    const resolved = resolvePromptSuggestionModel({
      configuredModelRef: cfg.model,
      teamFastModelRef: cfg.teamFastModel,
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

    const anchor = resolveConversationAnchor(entries, ctx.sessionManager?.getLeafId?.());
    this.cancelAndClear();
    this.scheduleDeferredGeneration({
      gen: this.gen,
      sessionId: readSuggestionSessionId(ctx),
      anchor,
      model: resolved.model,
      modelSource: resolved.source,
      ctx,
    });
  }

  private async requestSuggestionMessage(input: GenerationInput) {
    return executeDualModeSuggestionRequest({
      model: input.model,
      samePrefixPlan: input.samePrefixPlan,
      prompt: input.prompt,
      latestUserText: input.latestUserText,
      allowedSkillNames: input.allowedSkillNames,
      allowedCommands: input.allowedCommands,
      signal: input.controller.signal,
      modeACacheTracker: this.modeACacheTracker,
      callStream: async (messages, options) => {
        const stream = input.ctx.modelRegistry.streamSimple(
          input.model,
          { messages: convertToLlm(messages as Parameters<typeof convertToLlm>[0]) },
          options as Parameters<typeof input.ctx.modelRegistry.streamSimple>[2],
        );
        return (await stream.result()) as unknown as import("../../core/suggestion/prompt-suggestion.js").PromptSuggestionMessageLike & {
          readonly usage?: unknown;
        };
      },
    });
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
      if (input.controller.signal.aborted || !this.isStillCurrent(input.gen, input.sessionId, input.anchor, input.ctx)) return;
      const wasManual = input.manual || this.manualLoading;
      const settings = this.readSuggestionSettings(input.ctx.cwd);
      if (settings.mode === "off" || (!wasManual && (settings.mode !== "on" || this.autoSnoozed))) return;

      this.recordUsages(input.model, response.usages);
      const verdict = validatePromptSuggestions(response.message, input.latestUserText, {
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
      const scopeKey = this.resolveScopeKey(input.ctx.cwd);
      this.manualLoading = false;
      if (!wasManual) {
        this.shownAutoTurnCount += 1;
        this.showOffHintEligible = this.shownAutoTurnCount === 1 && settings.source === "config";
      } else {
        this.showOffHintEligible = false;
      }
      this.activeSuggestions = verdict.texts;
      this.activeCacheCoord = { scopeKey, sessionId: input.sessionId, anchor: input.anchor };
      this.resultCache.set(scopeKey, input.sessionId, input.anchor, verdict.texts);
      this.notify();
    } catch (err) {
      this.handleGenerationError(input, err);
    } finally {
      this.finishGeneration(input.controller, input.timeoutTimer);
    }
  }
}
