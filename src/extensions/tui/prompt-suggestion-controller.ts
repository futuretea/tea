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
import { isInteractiveTuiMode } from "../session/branch-state.js";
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
  readonly prompt: string;
  readonly latestUserText: string;
  readonly allowedSkillNames: ReadonlySet<string>;
  readonly allowedCommands: ReadonlySet<string>;
  readonly ctx: ExtensionContext;
  readonly controller: AbortController;
  readonly timeoutTimer: ReturnType<typeof setTimeout>;
}

function readBranchEntries(ctx: ExtensionContext): readonly PromptSuggestionEntryLike[] {
  const raw = ctx.sessionManager.buildContextEntries?.() ?? ctx.sessionManager.getBranch();
  return raw as unknown as readonly PromptSuggestionEntryLike[];
}

export class PromptSuggestionController implements PromptSuggestionEditorBridge {
  private readonly pi: ExtensionAPI;
  private readonly env: NodeJS.ProcessEnv;
  private readonly onVisibilityChange: () => void;
  private readonly isEditorMounted: () => boolean;
  private readonly isDraftEmpty: () => boolean;
  private activeSuggestion: string | null = null;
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
  ) {
    this.pi = pi;
    this.env = env;
    this.onVisibilityChange = onVisibilityChange;
    this.isEditorMounted = isEditorMounted;
    this.isDraftEmpty = isDraftEmpty;
  }

  getVisibleSuggestion(): string | undefined {
    if (this.disposed || this.isWorking || this.uiPromptActive) return undefined;
    return this.activeSuggestion ?? undefined;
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
    if (this.scheduledTimer === null && this.inFlight === null) return;
    this.gen += 1;
    this.clearTimers();
    if (this.inFlight) {
      const active = this.inFlight;
      this.inFlight = null;
      active.abort();
    }
  }

  cancelAndClear(): void {
    this.gen += 1;
    this.clearTimers();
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

  onSessionStart(): void {
    this.disposed = false;
    this.isWorking = false;
    this.uiPromptActive = false;
    this.lastRunWasUserDriven = false;
    this.lastModelError = undefined;
    this.cancelAndClear();
  }

  onSessionTree(): void {
    this.lastRunWasUserDriven = false;
    this.cancelAndClear();
  }

  onSessionShutdown(): void {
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
    const currentSessionId = ctx.sessionManager.getSessionId?.() ?? "";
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

  private scheduleDeferredGeneration(args: {
    readonly gen: number;
    readonly sessionId: string;
    readonly leafId: string | null | undefined;
    readonly model: NonNullable<ExtensionContext["model"]>;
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
      const availableSkills = collectAvailableSkillsForSuggestion(this.pi, args.ctx.cwd, this.env);
      const allowedCommands = collectAllowedSuggestionCommands(this.pi);
      const sessionState = collectSessionStateForSuggestion(args.ctx, entries, this.env);
      const recent = buildRecentConversationPromptFromEntries(entries, {
        mode: "main",
        availableSkills,
        sessionState,
        allowedCommands,
      });
      if (!recent.hasContext) return;

      const controller = new AbortController();
      this.inFlight = controller;
      const timeoutTimer = setTimeout(() => controller.abort(), PROMPT_SUGGESTION_TIMEOUT_MS);
      timeoutTimer.unref?.();
      this.timeoutTimer = timeoutTimer;

      void this.runGeneration({
        ...args,
        prompt: recent.prompt,
        latestUserText: recent.latestUserText,
        allowedSkillNames: new Set(availableSkills.map((skill) => skill.name)),
        allowedCommands,
        controller,
        timeoutTimer,
      });
    }, 0);
    this.scheduledTimer.unref?.();
  }

  onAgentSettled(event: { aborted?: boolean }, ctx: ExtensionContext): void {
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
    this.scheduleDeferredGeneration({
      gen: this.gen,
      sessionId: ctx.sessionManager.getSessionId?.() ?? "",
      leafId: ctx.sessionManager.getLeafId?.(),
      model: resolved.model,
      ctx,
    });
  }

  private async runGeneration(input: GenerationInput): Promise<void> {
    const {
      gen,
      sessionId,
      leafId,
      model,
      prompt,
      latestUserText,
      allowedSkillNames,
      allowedCommands,
      ctx,
      controller,
      timeoutTimer,
    } = input;
    try {
      const stream = ctx.modelRegistry.streamSimple(
        model,
        {
          messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
        },
        buildPromptSuggestionStreamOptions(model, controller.signal),
      );
      const message = await stream.result();

      // Verify staleness BEFORE appendUsage: Pi's SessionManager.appendUsage() advances
      // leafId, and stale/branch-switched runs must not append usage to another branch.
      if (controller.signal.aborted || !this.isStillCurrent(gen, sessionId, leafId, ctx)) return;
      if (!this.isEnabledForCwd(ctx.cwd).enabled) return;

      recordSubagentUsage(
        this.pi,
        {
          model: `${model.provider}/${model.id}`,
          usage: message.usage,
        },
        "prompt-suggestion",
      );

      const verdict = validatePromptSuggestion(
        message as unknown as PromptSuggestionMessageLike,
        latestUserText,
        { allowedSkillNames, allowedCommands },
      );
      if (!verdict.ok) return;

      this.activeSuggestion = verdict.text;
      this.notify();
    } catch (err) {
      // Optional background suggestion must never disrupt the main session;
      // record non-abort failures for `/suggestions status` inspection.
      if (!controller.signal.aborted && gen === this.gen) {
        const rawErr = err instanceof Error ? err.message : String(err);
        this.lastModelError = sanitizeTerminalInlineText(redactHighConfidenceSecrets(rawErr).text);
      }
    } finally {
      clearTimeout(timeoutTimer);
      if (this.timeoutTimer === timeoutTimer) {
        this.timeoutTimer = null;
      }
      if (this.inFlight === controller) {
        this.inFlight = null;
      }
    }
  }
}
