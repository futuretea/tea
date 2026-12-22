import { basename } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, renderFakeCursor, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { sanitizeAskUserText } from "../../core/ask-user/schema.js";
import { resolveLocalConfigPath, resolveTeaHome } from "../../core/config-layers.js";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import { persistPromptSuggestionConfig } from "../../core/config/prompt-suggestion-config.js";
import { redactHighConfidenceSecrets } from "../../core/guardrails.js";
import { loadNameListFile } from "../../core/mounts.js";
import { recordSubagentUsage } from "../../core/subagent/usage-bridge.js";
import {
  PROMPT_SUGGESTION_TIMEOUT_MS,
  type PromptSuggestionEntryLike,
  type PromptSuggestionMessageLike,
  type PromptSuggestionSkillInfo,
  buildPromptSuggestionStreamOptions,
  buildRecentConversationPromptFromEntries,
  hasStoppedFinalAssistant,
  resolvePromptSuggestionModel,
  validatePromptSuggestion,
} from "../../core/suggestion/prompt-suggestion.js";
import { evaluateCandidateSkillFile } from "../mounts-ext.js";
import { isInteractiveTuiMode } from "../session/branch-state.js";

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const SUGGESTIONS_USAGE = "Usage: /suggestions [on | off | status]";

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
  readonly ctx: ExtensionContext;
  readonly controller: AbortController;
  readonly timeoutTimer: ReturnType<typeof setTimeout>;
}

function collectAvailableSkillsForSuggestion(
  pi: ExtensionAPI,
  cwd: string,
  env: NodeJS.ProcessEnv,
): PromptSuggestionSkillInfo[] {
  if (typeof pi.getCommands !== "function") return [];
  const skillCmds = pi.getCommands().filter((cmd) => cmd.source === "skill");
  if (skillCmds.length === 0) return [];

  const tierRules = resolveEffectiveConfigCached(resolveTeaHome(env), cwd, env).effective.mounts.skillTiers;
  const nameLists = new Map<string, Set<string>>();
  for (const rule of tierRules) {
    const fileRef = rule.match.nameListFile;
    if (fileRef && !nameLists.has(fileRef)) {
      nameLists.set(fileRef, loadNameListFile(fileRef, cwd));
    }
  }

  const out: PromptSuggestionSkillInfo[] = [];
  const seen = new Set<string>();
  for (const cmd of skillCmds) {
    const name = cmd.name.startsWith("skill:") ? cmd.name.slice("skill:".length) : cmd.name;
    if (!name || seen.has(name)) continue;
    const candidatePath = cmd.sourceInfo?.path || name;
    if (evaluateCandidateSkillFile(candidatePath, name, tierRules, nameLists).tier === "disabled") continue;
    seen.add(name);
    out.push({ name, description: cmd.description });
  }
  return out;
}

function readBranchEntries(ctx: ExtensionContext): readonly PromptSuggestionEntryLike[] {
  const raw = ctx.sessionManager.buildContextEntries?.() ?? ctx.sessionManager.getBranch();
  return raw as unknown as readonly PromptSuggestionEntryLike[];
}

export class PromptSuggestionController implements PromptSuggestionEditorBridge {
  private readonly pi: ExtensionAPI;
  private readonly env: NodeJS.ProcessEnv;
  private readonly onVisibilityChange: (visible: boolean) => void;
  private readonly isEditorMounted: () => boolean;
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
    onVisibilityChange: (visible: boolean) => void,
    isEditorMounted: () => boolean = () => true,
  ) {
    this.pi = pi;
    this.env = env;
    this.onVisibilityChange = onVisibilityChange;
    this.isEditorMounted = isEditorMounted;
  }

  getVisibleSuggestion(): string | undefined {
    if (this.disposed || this.isWorking || this.uiPromptActive) return undefined;
    return this.activeSuggestion ?? undefined;
  }

  getLastModelError(): string | undefined {
    return this.lastModelError;
  }

  private notify(): void {
    this.onVisibilityChange(this.getVisibleSuggestion() !== undefined);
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

  private isEnabledForCwd(cwd: string): { enabled: boolean; model?: string } {
    const teaHome = resolveTeaHome(this.env);
    return resolveEffectiveConfigCached(teaHome, cwd, this.env).effective.promptSuggestion;
  }

  private isStillCurrent(gen: number, sessionId: string, leafId: string | null | undefined, ctx: ExtensionContext): boolean {
    if (this.disposed || gen !== this.gen || this.isWorking || this.uiPromptActive) return false;
    if (!this.isEditorMounted()) return false;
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
    if (!this.isEditorMounted() || !isInteractiveTuiMode(ctx)) return false;
    return !ctx.hasPendingMessages();
  }

  private scheduleDeferredGeneration(args: {
    readonly gen: number;
    readonly sessionId: string;
    readonly leafId: string | null | undefined;
    readonly model: NonNullable<ExtensionContext["model"]>;
    readonly prompt: string;
    readonly latestUserText: string;
    readonly allowedSkillNames: ReadonlySet<string>;
    readonly ctx: ExtensionContext;
  }): void {
    // Yield one macrotask so later agent_settled listeners (e.g. /goal continuations)
    // can enqueue work before we spend a background model call.
    this.scheduledTimer = setTimeout(() => {
      this.scheduledTimer = null;
      if (!this.isStillCurrent(args.gen, args.sessionId, args.leafId, args.ctx)) return;
      if (!this.isEnabledForCwd(args.ctx.cwd).enabled) return;

      const controller = new AbortController();
      this.inFlight = controller;
      const timeoutTimer = setTimeout(() => controller.abort(), PROMPT_SUGGESTION_TIMEOUT_MS);
      timeoutTimer.unref?.();
      this.timeoutTimer = timeoutTimer;

      void this.runGeneration({ ...args, controller, timeoutTimer });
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

    const availableSkills = collectAvailableSkillsForSuggestion(this.pi, ctx.cwd, this.env);
    const recent = buildRecentConversationPromptFromEntries(entries, { availableSkills });
    if (!recent.hasContext) {
      this.notify();
      return;
    }

    const resolved = resolvePromptSuggestionModel({
      configuredModelRef: cfg.model,
      sessionModel: ctx.model,
      registry: ctx.modelRegistry,
    });
    if (!resolved.ok) {
      this.lastModelError = resolved.configured ? resolved.error : undefined;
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
      prompt: recent.prompt,
      latestUserText: recent.latestUserText,
      allowedSkillNames: new Set(availableSkills.map((skill) => skill.name)),
      ctx,
    });
  }

  private async runGeneration(input: GenerationInput): Promise<void> {
    const { gen, sessionId, leafId, model, prompt, latestUserText, allowedSkillNames, ctx, controller, timeoutTimer } = input;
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
        { allowedSkillNames },
      );
      if (!verdict.ok) return;

      this.activeSuggestion = verdict.text;
      this.notify();
    } catch (err) {
      // Optional background suggestion must never disrupt the main session;
      // record non-abort failures for `/suggestions status` inspection.
      if (!controller.signal.aborted && gen === this.gen) {
        const rawErr = err instanceof Error ? err.message : String(err);
        this.lastModelError = sanitizeAskUserText(redactHighConfidenceSecrets(rawErr).text);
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

function formatSuggestionStatus(
  cfg: { enabled: boolean; model?: string },
  ctx: ExtensionContext,
  lastModelError: string | undefined,
): { message: string; level: "info" | "warning" } {
  const modelLabel = cfg.model
    ? cfg.model
    : ctx.model
      ? `current session model (${ctx.model.provider}/${ctx.model.id})`
      : "current session model";
  if (cfg.enabled && lastModelError) {
    const safeError = sanitizeAskUserText(redactHighConfidenceSecrets(lastModelError).text);
    return {
      level: "warning",
      message: `Next-message suggestions: on · model: ${modelLabel} · skipped: ${safeError}`,
    };
  }
  return {
    level: "info",
    message: cfg.enabled
      ? `Next-message suggestions: on · model: ${modelLabel} · Tab accepts · /suggestions off to disable`
      : `Next-message suggestions: off · model: ${modelLabel} · /suggestions on to enable`,
  };
}

export function registerSuggestionsCommand(
  pi: ExtensionAPI,
  controller: PromptSuggestionController,
  env: NodeJS.ProcessEnv,
): void {
  pi.registerCommand("suggestions", {
    description: "Toggle or inspect next-message input suggestions (/suggestions [on|off|status])",
    getArgumentCompletions(prefix: string) {
      const normalized = prefix.trim().toLowerCase();
      const matches = [
        { value: "on", label: "on", description: "Enable next-message suggestions (saved to tea.local.json)" },
        { value: "off", label: "off", description: "Disable next-message suggestions (saved to tea.local.json)" },
        { value: "status", label: "status", description: "Show current input suggestion status and model" },
      ].filter((item) => item.value.startsWith(normalized));
      return matches.length > 0 ? matches : null;
    },
    async handler(args, ctx) {
      const action = args.trim().toLowerCase();
      const teaHome = resolveTeaHome(env);
      if (!action || action === "status") {
        const cfg = resolveEffectiveConfigCached(teaHome, ctx.cwd, env).effective.promptSuggestion;
        const status = formatSuggestionStatus(cfg, ctx, controller.getLastModelError());
        ctx.ui.notify(status.message, status.level);
        return;
      }
      if (action !== "on" && action !== "off") {
        ctx.ui.notify(SUGGESTIONS_USAGE, "warning");
        return;
      }
      const enabled = action === "on";
      const localPath = resolveLocalConfigPath(teaHome);
      const saved = await persistPromptSuggestionConfig(localPath, "local", { enabled });
      if (!saved.ok) {
        ctx.ui.notify(`Failed to save suggestion setting: ${saved.error}`, "error");
        return;
      }
      if (!enabled) controller.cancelAndClear();
      ctx.ui.notify(
        enabled
          ? `Next-message suggestions enabled (saved to ${basename(saved.configPath)}).`
          : `Next-message suggestions disabled (saved to ${basename(saved.configPath)}).`,
        "info",
      );
    },
  });
}
