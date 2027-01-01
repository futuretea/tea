import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveEffectiveConfigCached } from "../../../core/config/config-cache.js";
import { resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import {
  resolveEffectivePromptSuggestionInlineMode,
  resolveEffectivePromptSuggestionMode,
} from "../../../core/config/prompt-suggestion-config.js";
import type { RouteDefinitionConfig } from "../../../core/config/routing/config.js";
import { resolveDefaultTeamProfile } from "../../../core/config/routing/team-config.js";
import type { PromptSuggestionInlineMode, PromptSuggestionSwitchMode } from "../../../core/config-schema.js";
import { scanHighConfidenceSecrets } from "../../../core/guard/secret-redact.js";
import { recordSubagentUsage } from "../../../core/guard/session/usage-bridge.js";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import {
  INLINE_DRAFT_DEBOUNCE_MS,
  INLINE_DRAFT_MAX_CALLS_PER_DRAFT,
  INLINE_DRAFT_TIMEOUT_MS,
  type InlineDraftCompletionCache,
  buildInlineDraftCompletionPrompt,
  buildInlineDraftStreamOptions,
  getSharedInlineDraftCompletionCache,
  isInlineDraftAiModelEligible,
  meetsInlineDraftAiMinLength,
  validateInlineDraftCompletion,
} from "../../../core/suggestion/inline-completion.js";
import {
  type LocalCompletionIndex,
  type RecentPromptHistoryStore,
  extractLocalCompletionIndex,
  getSharedRecentPromptHistoryStore,
  matchLocalInlineCompletion,
  shouldSkipInlineDraftCompletion,
} from "../../../core/suggestion/inline-completion-local.js";
import { type PromptSuggestionMessageLike, resolvePromptSuggestionModel } from "../../../core/suggestion/prompt-suggestion.js";
import {
  type PromptSuggestionPrefixMatch,
  isSuggestionCtxIdle,
  readSuggestionBranchEntries,
  readSuggestionSessionId,
  resolveConversationAnchor,
} from "../../../core/suggestion/suggestion-runtime.js";
import { resolveSessionTeam } from "../../router/team/session-state.js";
import { isInteractiveTuiMode } from "../../session/branch-state.js";
import {
  collectAllowedSuggestionCommands,
  collectAvailableSkillsForSuggestion,
  collectSessionStateForSuggestion,
} from "../prompt-suggestion-commands.js";
import { collectWorkspaceHintPaths } from "../voice/context-collector.js";

export interface InlineCompletionDraftMeta {
  readonly userTyped?: boolean;
}

export interface InlineCompletionControllerOptions {
  readonly debounceMs?: number;
  readonly timeoutMs?: number;
  readonly maxCallsPerDraft?: number;
  readonly historyStore?: RecentPromptHistoryStore;
  readonly aiCache?: InlineDraftCompletionCache;
  readonly collectWorkspacePaths?: (cwd: string, env: NodeJS.ProcessEnv) => Promise<string[]>;
}

interface InlineCompletionSettings {
  readonly mode: PromptSuggestionSwitchMode;
  readonly inline: PromptSuggestionInlineMode;
  readonly model?: string;
  readonly teamFastModel?: string;
  readonly routingRoutes: readonly RouteDefinitionConfig[];
}

interface CachedLocalIndexEntry {
  readonly sessionId: string;
  readonly anchor: string;
  readonly historyVersion: number;
  readonly workspaceEpoch: number;
  readonly index: LocalCompletionIndex;
}

interface ActiveAiMatch {
  readonly sessionId: string;
  readonly anchor: string;
  readonly fullText: string;
}

interface AiCompletionTask {
  readonly gen: number;
  readonly text: string;
  readonly sessionId: string;
  readonly anchor: string;
  readonly model: NonNullable<ExtensionContext["model"]>;
  readonly prompt: string;
  readonly allowedSkillNames: ReadonlySet<string>;
  readonly allowedCommands: ReadonlySet<string>;
  readonly ctx: ExtensionContext;
  readonly controller: AbortController;
  readonly timeoutTimer: ReturnType<typeof setTimeout>;
}

interface AnchorInfo {
  readonly entries: ReturnType<typeof readSuggestionBranchEntries>;
  readonly sessionId: string;
  readonly anchor: string;
}

type EligibleAiModelCheck =
  | { readonly ok: true; readonly model: NonNullable<ExtensionContext["model"]> }
  | { readonly ok: false; readonly reason: "reasoning_session_model" | "unavailable" };

export class InlineCompletionController {
  private readonly pi: ExtensionAPI;
  private readonly env: NodeJS.ProcessEnv;
  private readonly onVisibilityChange: () => void;
  private readonly isEditorMounted: () => boolean;
  private readonly getDraftText: () => string;
  private readonly hasTier0Match: (typed: string) => boolean;
  private readonly debounceMs: number;
  private readonly timeoutMs: number;
  private readonly maxCallsPerDraft: number;
  private readonly historyStore: RecentPromptHistoryStore;
  private readonly aiCache: InlineDraftCompletionCache;
  private readonly collectWorkspacePaths: (cwd: string, env: NodeJS.ProcessEnv) => Promise<string[]>;

  private activeCtx: ExtensionContext | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: AbortController | null = null;
  private gen = 0;
  private isWorking = false;
  private uiPromptActive = false;
  private disposed = false;

  private dismissedDraft: string | null = null;
  private acceptedDraft: string | null = null;
  private aiCallsInDraft = 0;
  private activeAiMatch: ActiveAiMatch | null = null;

  private workspacePaths: readonly string[] = [];
  private workspaceRefreshEpoch = 0;
  private historyVersion = 0;
  private cachedLocalIndex: CachedLocalIndexEntry | null = null;

  constructor(
    pi: ExtensionAPI,
    env: NodeJS.ProcessEnv,
    onVisibilityChange: () => void,
    isEditorMounted: () => boolean,
    getDraftText: () => string,
    hasTier0Match: (typed: string) => boolean,
    options?: InlineCompletionControllerOptions,
  ) {
    this.pi = pi;
    this.env = env;
    this.onVisibilityChange = onVisibilityChange;
    this.isEditorMounted = isEditorMounted;
    this.getDraftText = getDraftText;
    this.hasTier0Match = hasTier0Match;
    this.debounceMs = options?.debounceMs ?? INLINE_DRAFT_DEBOUNCE_MS;
    this.timeoutMs = options?.timeoutMs ?? INLINE_DRAFT_TIMEOUT_MS;
    this.maxCallsPerDraft = options?.maxCallsPerDraft ?? INLINE_DRAFT_MAX_CALLS_PER_DRAFT;
    this.historyStore = options?.historyStore ?? getSharedRecentPromptHistoryStore();
    this.aiCache = options?.aiCache ?? getSharedInlineDraftCompletionCache();
    this.collectWorkspacePaths = options?.collectWorkspacePaths ?? collectWorkspaceHintPaths;
  }

  private notify(): void { this.onVisibilityChange(); }
  private resolveScopeKey(cwd: string): string { return `${resolveTeaHome(this.env)}\0${cwd}`; }

  private readThinkingLevel(): string {
    return typeof this.pi.getThinkingLevel === "function" ? String(this.pi.getThinkingLevel() ?? "off") : "off";
  }

  private isInteractiveReady(ctx: ExtensionContext | null): ctx is ExtensionContext {
    if (!ctx?.cwd || this.disposed || this.isWorking || this.uiPromptActive) return false;
    return this.isEditorMounted() && isInteractiveTuiMode(ctx);
  }

  private readBasicInlineModes(ctx: ExtensionContext): { readonly mode: PromptSuggestionSwitchMode; readonly inline: PromptSuggestionInlineMode } {
    const promptSuggestion = resolveEffectiveConfigCached(resolveTeaHome(this.env), ctx.cwd, this.env).effective.promptSuggestion;
    return {
      mode: resolveEffectivePromptSuggestionMode(promptSuggestion, this.env).mode,
      inline: resolveEffectivePromptSuggestionInlineMode(promptSuggestion),
    };
  }

  private readSettings(ctx: ExtensionContext): InlineCompletionSettings {
    const effective = resolveEffectiveConfigCached(resolveTeaHome(this.env), ctx.cwd, this.env).effective;
    const mode = resolveEffectivePromptSuggestionMode(effective.promptSuggestion, this.env).mode;
    const inline = resolveEffectivePromptSuggestionInlineMode(effective.promptSuggestion);
    const activeSlots = ctx
      ? resolveSessionTeam(ctx, effective.team, this.env).slots
      : resolveDefaultTeamProfile(effective.team).slots;
    return { mode, inline, model: effective.promptSuggestion.model, teamFastModel: activeSlots.fast?.model, routingRoutes: effective.routing?.routes ?? [] };
  }

  private resolveEligibleAiModel(ctx: ExtensionContext, cfg: InlineCompletionSettings): EligibleAiModelCheck {
    const resolved = resolvePromptSuggestionModel({
      configuredModelRef: cfg.model,
      teamFastModelRef: cfg.teamFastModel,
      sessionModel: ctx.model,
      registry: ctx.modelRegistry,
      routingRoutes: cfg.routingRoutes,
    });
    if (!resolved.ok) return { ok: false, reason: "unavailable" };
    const gate = isInlineDraftAiModelEligible({
      model: resolved.model,
      modelSource: resolved.source,
      sessionModel: ctx.model,
      thinkingLevel: this.readThinkingLevel(),
      routingRoutes: cfg.routingRoutes,
    });
    return gate.eligible ? { ok: true, model: resolved.model } : { ok: false, reason: gate.reason };
  }

  private clearTimers(): void {
    if (this.debounceTimer !== null) { clearTimeout(this.debounceTimer); this.debounceTimer = null; }
    if (this.timeoutTimer !== null) { clearTimeout(this.timeoutTimer); this.timeoutTimer = null; }
  }

  cancelPending(): void {
    if (this.debounceTimer === null && this.inFlight === null && this.timeoutTimer === null) return;
    this.gen += 1;
    this.clearTimers();
    if (this.inFlight) { const active = this.inFlight; this.inFlight = null; active.abort(); }
  }

  cancelAndClear(): void {
    this.gen += 1;
    this.clearTimers();
    if (this.inFlight) { const active = this.inFlight; this.inFlight = null; active.abort(); }
    this.activeAiMatch = null;
    this.dismissedDraft = null;
    this.acceptedDraft = null;
    this.aiCallsInDraft = 0;
    this.notify();
  }

  private refreshWorkspacePaths(ctx: ExtensionContext | undefined): void {
    if (!ctx?.cwd || this.disposed || !isInteractiveTuiMode(ctx)) return;
    const epoch = ++this.workspaceRefreshEpoch;
    void this.collectWorkspacePaths(ctx.cwd, this.env)
      .then((paths) => {
        if (this.disposed || epoch !== this.workspaceRefreshEpoch) return;
        this.workspacePaths = paths;
        this.cachedLocalIndex = null;
      })
      .catch((err) => { void err; });
  }

  private getAnchorInfo(ctx: ExtensionContext): AnchorInfo {
    const entries = readSuggestionBranchEntries(ctx);
    const sessionId = readSuggestionSessionId(ctx);
    const anchor = resolveConversationAnchor(entries, ctx.sessionManager?.getLeafId?.()) || "empty";
    return { entries, sessionId, anchor };
  }

  private ensureLocalIndex(ctx: ExtensionContext, anchorInfo: AnchorInfo): LocalCompletionIndex {
    const { entries, sessionId, anchor } = anchorInfo;
    const cached = this.cachedLocalIndex;
    if (
      cached &&
      cached.sessionId === sessionId &&
      cached.anchor === anchor &&
      cached.historyVersion === this.historyVersion &&
      cached.workspaceEpoch === this.workspaceRefreshEpoch
    ) {
      return cached.index;
    }
    const index = extractLocalCompletionIndex(entries, {
      recentPrompts: this.historyStore.list(this.resolveScopeKey(ctx.cwd)),
      workspacePaths: this.workspacePaths,
    });
    this.cachedLocalIndex = { sessionId, anchor, historyVersion: this.historyVersion, workspaceEpoch: this.workspaceRefreshEpoch, index };
    return index;
  }

  private matchAiCacheOrActive(ctx: ExtensionContext, anchorInfo: AnchorInfo, typed: string): PromptSuggestionPrefixMatch | undefined {
    const { sessionId, anchor } = anchorInfo;
    const active = this.activeAiMatch;
    if (active && active.sessionId === sessionId && active.anchor === anchor && active.fullText.length > typed.length && active.fullText.startsWith(typed)) {
      return { fullText: active.fullText, suffix: active.fullText.slice(typed.length), index: 0, total: 1 };
    }
    return this.aiCache.matchPrefix(this.resolveScopeKey(ctx.cwd), sessionId, anchor, typed);
  }

  matchDraft(typed: string): PromptSuggestionPrefixMatch | undefined {
    const ctx = this.activeCtx;
    if (!this.isInteractiveReady(ctx)) return undefined;
    if (typed === this.dismissedDraft || typed === this.acceptedDraft || shouldSkipInlineDraftCompletion(typed)) return undefined;
    const modes = this.readBasicInlineModes(ctx);
    if (modes.mode === "off" || modes.inline === "off") return undefined;
    const anchorInfo = this.getAnchorInfo(ctx);
    const localMatch = matchLocalInlineCompletion(typed, this.ensureLocalIndex(ctx, anchorInfo));
    if (localMatch) return localMatch;
    if (modes.mode !== "on" || modes.inline !== "auto") return undefined;
    return this.matchAiCacheOrActive(ctx, anchorInfo, typed);
  }

  markAccepted(fullText: string): void {
    this.cancelPending();
    this.acceptedDraft = fullText || null;
    this.dismissedDraft = null;
    this.activeAiMatch = null;
  }

  dismiss(typed: string): boolean {
    const hadMatch = Boolean(typed && this.matchDraft(typed));
    this.cancelPending();
    this.dismissedDraft = typed || null;
    this.activeAiMatch = null;
    if (typed && this.activeCtx?.cwd) {
      const { sessionId, anchor } = this.getAnchorInfo(this.activeCtx);
      this.aiCache.retirePrefix(this.resolveScopeKey(this.activeCtx.cwd), sessionId, anchor, typed);
    }
    this.notify();
    return hadMatch;
  }

  private hasDraftSecret(text: string): boolean {
    if (scanHighConfidenceSecrets(text).length > 0) return true;
    const sanitized = sanitizeTerminalInlineText(text, { newlineReplacement: "", tabReplacement: "", collapseWhitespace: false, trim: false });
    return scanHighConfidenceSecrets(sanitized).length > 0;
  }

  private canScheduleAiDebounce(ctx: ExtensionContext, anchorInfo: AnchorInfo, text: string, meta?: InlineCompletionDraftMeta): boolean {
    if (!meta?.userTyped || !isSuggestionCtxIdle(ctx)) return false;
    if (text === this.dismissedDraft || text === this.acceptedDraft || this.aiCallsInDraft >= this.maxCallsPerDraft) return false;
    if (!meetsInlineDraftAiMinLength(text) || this.hasTier0Match(text) || this.hasDraftSecret(text)) return false;
    const cfg = this.readSettings(ctx);
    if (cfg.mode !== "on" || cfg.inline !== "auto") return false;
    if (matchLocalInlineCompletion(text, this.ensureLocalIndex(ctx, anchorInfo)) || this.matchAiCacheOrActive(ctx, anchorInfo, text)) return false;
    return this.resolveEligibleAiModel(ctx, cfg).ok;
  }

  onDraftChange(text: string, meta?: InlineCompletionDraftMeta): void {
    if (text !== this.dismissedDraft) this.dismissedDraft = null;
    if (text !== this.acceptedDraft) this.acceptedDraft = null;
    if (text.length === 0) this.aiCallsInDraft = 0;
    if (this.activeAiMatch && (!this.activeAiMatch.fullText.startsWith(text) || this.activeAiMatch.fullText.length <= text.length)) {
      this.activeAiMatch = null;
    }
    this.cancelPending();
    const ctx = this.activeCtx;
    if (!meta?.userTyped || !this.isInteractiveReady(ctx) || !isSuggestionCtxIdle(ctx)) return;
    const anchorInfo = this.getAnchorInfo(ctx);
    if (!this.canScheduleAiDebounce(ctx, anchorInfo, text, meta)) return;
    const { sessionId, anchor } = anchorInfo;
    const gen = ++this.gen;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.fireDebouncedAi(gen, text, sessionId, anchor, ctx);
    }, this.debounceMs);
    this.debounceTimer.unref?.();
  }

  private isGenerationCurrent(gen: number, text: string, sessionId: string, anchor: string, ctx: ExtensionContext): boolean {
    if (gen !== this.gen || !this.isInteractiveReady(ctx) || !isSuggestionCtxIdle(ctx)) return false;
    if (this.getDraftText() !== text || text === this.dismissedDraft || text === this.acceptedDraft) return false;
    const current = this.getAnchorInfo(ctx);
    return current.sessionId === sessionId && current.anchor === anchor;
  }

  private fireDebouncedAi(gen: number, text: string, sessionId: string, anchor: string, ctx: ExtensionContext): void {
    if (!this.isGenerationCurrent(gen, text, sessionId, anchor, ctx)) return;
    if (this.aiCallsInDraft >= this.maxCallsPerDraft || this.hasTier0Match(text)) return;
    const cfg = this.readSettings(ctx);
    if (cfg.mode !== "on" || cfg.inline !== "auto") return;
    const anchorInfo = this.getAnchorInfo(ctx);
    if (matchLocalInlineCompletion(text, this.ensureLocalIndex(ctx, anchorInfo)) || this.matchAiCacheOrActive(ctx, anchorInfo, text)) return;
    const eligible = this.resolveEligibleAiModel(ctx, cfg);
    if (!eligible.ok) return;

    const entries = anchorInfo.entries;
    const built = buildInlineDraftCompletionPrompt({
      entries,
      typed: text,
      sessionState: collectSessionStateForSuggestion(ctx, entries, this.env),
      workspacePaths: this.workspacePaths,
    });
    if (!built.ok) return;

    const availableSkills = collectAvailableSkillsForSuggestion(this.pi, ctx.cwd, this.env);
    const allowedCommands = collectAllowedSuggestionCommands(this.pi);
    const controller = new AbortController();
    this.inFlight = controller;
    this.aiCallsInDraft += 1;
    const timeoutTimer = setTimeout(() => controller.abort(), this.timeoutMs);
    timeoutTimer.unref?.();
    this.timeoutTimer = timeoutTimer;

    void this.runAiCompletion({
      gen, text, sessionId, anchor, model: eligible.model, prompt: built.prompt,
      allowedSkillNames: new Set(availableSkills.map((s) => s.name)), allowedCommands, ctx, controller, timeoutTimer,
    });
  }

  private async runAiCompletion(input: AiCompletionTask): Promise<void> {
    try {
      const stream = input.ctx.modelRegistry.streamSimple(
        input.model,
        { messages: [{ role: "user", content: input.prompt, timestamp: Date.now() }] } as Parameters<typeof input.ctx.modelRegistry.streamSimple>[1],
        buildInlineDraftStreamOptions(input.model, input.controller.signal) as Parameters<typeof input.ctx.modelRegistry.streamSimple>[2],
      );
      const message = (await stream.result()) as unknown as PromptSuggestionMessageLike & { readonly usage?: unknown };
      if (input.controller.signal.aborted || !this.isGenerationCurrent(input.gen, input.text, input.sessionId, input.anchor, input.ctx)) return;
      const cfg = this.readSettings(input.ctx);
      if (cfg.mode !== "on" || cfg.inline !== "auto") return;
      if (message.usage) {
        recordSubagentUsage(this.pi, { model: `${input.model.provider}/${input.model.id}`, usage: message.usage as Parameters<typeof recordSubagentUsage>[1]["usage"] }, "prompt-suggestion");
      }
      const verdict = validateInlineDraftCompletion(message, input.text, { allowedSkillNames: input.allowedSkillNames, allowedCommands: input.allowedCommands });
      if (!verdict.ok) return;
      this.aiCache.add(this.resolveScopeKey(input.ctx.cwd), input.sessionId, input.anchor, verdict.fullText);
      this.activeAiMatch = { sessionId: input.sessionId, anchor: input.anchor, fullText: verdict.fullText };
      this.notify();
    } catch (err) {
      if (input.controller.signal.aborted) return;
      void err;
    } finally {
      clearTimeout(input.timeoutTimer);
      if (this.timeoutTimer === input.timeoutTimer) this.timeoutTimer = null;
      if (this.inFlight === input.controller) this.inFlight = null;
    }
  }

  recordSubmittedPrompt(ctx: ExtensionContext | undefined, rawPrompt: string): void {
    if (!ctx?.cwd || !rawPrompt) return;
    if (this.historyStore.record(this.resolveScopeKey(ctx.cwd), rawPrompt)) {
      this.historyVersion += 1;
      this.cachedLocalIndex = null;
    }
  }

  onSessionStart(ctx?: ExtensionContext): void {
    this.activeCtx = ctx ?? null;
    this.disposed = false;
    this.isWorking = false;
    this.uiPromptActive = false;
    this.workspaceRefreshEpoch += 1;
    this.workspacePaths = [];
    this.cachedLocalIndex = null;
    this.cancelAndClear();
    this.refreshWorkspacePaths(ctx);
  }

  onSessionTree(ctx?: ExtensionContext): void {
    if (ctx) this.activeCtx = ctx;
    this.isWorking = false;
    this.cachedLocalIndex = null;
    this.cancelAndClear();
  }

  onSessionCompact(ctx?: ExtensionContext): void {
    if (ctx) this.activeCtx = ctx;
    this.cachedLocalIndex = null;
    this.cancelAndClear();
    this.refreshWorkspacePaths(ctx ?? this.activeCtx ?? undefined);
  }

  onBeforeAgentStart(event: { messageType?: string; prompt?: string }, ctx?: ExtensionContext): void {
    if (event.messageType === "user" && typeof event.prompt === "string" && event.prompt.trim().length > 0) {
      this.recordSubmittedPrompt(ctx ?? this.activeCtx ?? undefined, event.prompt);
    }
    this.cancelAndClear();
  }

  onInput(): void { this.cancelAndClear(); }
  onAgentStart(): void { this.isWorking = true; this.cancelAndClear(); }
  onAgentEnd(): void { this.isWorking = false; this.notify(); }

  onAgentSettled(ctx: ExtensionContext): void {
    this.activeCtx = ctx;
    this.isWorking = false;
    this.cachedLocalIndex = null;
    this.refreshWorkspacePaths(ctx);
    this.notify();
  }

  onUiPromptStart(): void { this.uiPromptActive = true; this.cancelPending(); this.notify(); }
  onUiPromptEnd(): void { this.uiPromptActive = false; this.notify(); }

  onSessionShutdown(): void {
    this.activeCtx = null;
    this.disposed = true;
    this.isWorking = false;
    this.uiPromptActive = false;
    this.workspaceRefreshEpoch += 1;
    this.workspacePaths = [];
    this.cachedLocalIndex = null;
    this.cancelAndClear();
  }

  describeStatus(ctx: ExtensionContext): string {
    const cfg = this.readSettings(ctx);
    if (cfg.mode === "off") return "off (suggestions off)";
    if (cfg.inline === "off") return "off";
    if (cfg.inline === "local") return "local (0ms history + paths/symbols)";
    if (cfg.mode === "manual") return "auto (local only in manual mode)";
    const eligible = this.resolveEligibleAiModel(ctx, cfg);
    if (eligible.ok) return "auto (local + AI)";
    if (eligible.reason === "reasoning_session_model") {
      return "auto (local only — set team.fast or /suggestions model for AI draft completion)";
    }
    return "auto (local only — no model available)";
  }
}
