import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BtwExchange } from "../../core/btw/side-session.js";
import { resolveTeaHome } from "../../core/config-layers.js";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import { recordSubagentUsage } from "../../core/subagent/usage-bridge.js";
import {
  PROMPT_SUGGESTION_TIMEOUT_MS,
  type PromptSuggestionEntryLike,
  type PromptSuggestionMessageLike,
  buildPromptSuggestionStreamOptions,
  buildRecentConversationPromptFromEntries,
  resolvePromptSuggestionModel,
  validatePromptSuggestion,
} from "../../core/suggestion/prompt-suggestion.js";
import { isInteractiveTuiMode } from "../session/branch-state.js";

function exchangesToEntries(exchanges: readonly BtwExchange[]): PromptSuggestionEntryLike[] {
  const entries: PromptSuggestionEntryLike[] = [];
  for (const exchange of exchanges) {
    entries.push(
      { type: "message", message: { role: "user", content: exchange.user } },
      { type: "message", message: { role: "assistant", content: exchange.assistant, stopReason: "stop" } },
    );
  }
  return entries;
}

export interface ScheduleBtwSuggestionArgs {
  readonly ctx: ExtensionContext;
  readonly exchanges: readonly BtwExchange[];
  readonly sessionModel?: ExtensionContext["model"];
  readonly isStillValid: () => boolean;
}

export class BtwSuggestionController {
  private readonly pi: ExtensionAPI;
  private readonly env: NodeJS.ProcessEnv;
  private readonly onChange: (suggestion: string | null) => void;
  private activeSuggestion: string | null = null;
  private lastModelError: string | undefined = undefined;
  private inFlight: AbortController | null = null;
  private timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private gen = 0;

  constructor(
    pi: ExtensionAPI,
    env: NodeJS.ProcessEnv,
    onChange: (suggestion: string | null) => void,
  ) {
    this.pi = pi;
    this.env = env;
    this.onChange = onChange;
  }

  getSuggestion(cwd?: string): string | null {
    if (!this.activeSuggestion) return null;
    if (cwd && !this.readConfig(cwd).enabled) {
      this.activeSuggestion = null;
      return null;
    }
    return this.activeSuggestion;
  }

  getLastModelError(): string | undefined {
    return this.lastModelError;
  }

  cancelAndClear(): void {
    this.gen += 1;
    this.lastModelError = undefined;
    if (this.timeoutTimer !== null) {
      clearTimeout(this.timeoutTimer);
      this.timeoutTimer = null;
    }
    if (this.inFlight) {
      const controller = this.inFlight;
      this.inFlight = null;
      controller.abort();
    }
    if (this.activeSuggestion !== null) {
      this.activeSuggestion = null;
      this.onChange(null);
    }
  }

  private readConfig(cwd: string): { enabled: boolean; model?: string } {
    return resolveEffectiveConfigCached(resolveTeaHome(this.env), cwd, this.env).effective.promptSuggestion;
  }

  scheduleAfterTurn(args: ScheduleBtwSuggestionArgs): void {
    this.cancelAndClear();
    const { ctx, exchanges, isStillValid } = args;
    if (!isInteractiveTuiMode(ctx) || exchanges.length === 0 || !isStillValid()) return;
    if (!ctx.modelRegistry || typeof ctx.modelRegistry.streamSimple !== "function") return;

    const cfg = this.readConfig(ctx.cwd);
    if (!cfg.enabled) return;

    const recent = buildRecentConversationPromptFromEntries(exchangesToEntries(exchanges));
    if (!recent.hasContext) return;

    const resolved = resolvePromptSuggestionModel({
      configuredModelRef: cfg.model,
      sessionModel: args.sessionModel ?? ctx.model,
      registry: ctx.modelRegistry,
    });
    if (!resolved.ok) return;

    const gen = this.gen;
    const controller = new AbortController();
    this.inFlight = controller;
    const timeoutTimer = setTimeout(() => controller.abort(), PROMPT_SUGGESTION_TIMEOUT_MS);
    timeoutTimer.unref?.();
    this.timeoutTimer = timeoutTimer;

    void this.runGeneration({
      gen,
      ctx,
      model: resolved.model,
      prompt: recent.prompt,
      latestUserText: recent.latestUserText,
      isStillValid,
      controller,
      timeoutTimer,
    });
  }

  private isStillCurrent(controller: AbortController, gen: number, isStillValid: () => boolean): boolean {
    return !controller.signal.aborted && gen === this.gen && isStillValid();
  }

  private async runGeneration(input: {
    readonly gen: number;
    readonly ctx: ExtensionContext;
    readonly model: NonNullable<ExtensionContext["model"]>;
    readonly prompt: string;
    readonly latestUserText: string;
    readonly isStillValid: () => boolean;
    readonly controller: AbortController;
    readonly timeoutTimer: ReturnType<typeof setTimeout>;
  }): Promise<void> {
    const { gen, ctx, model, prompt, latestUserText, isStillValid, controller, timeoutTimer } = input;
    try {
      const stream = ctx.modelRegistry.streamSimple(
        model,
        { messages: [{ role: "user", content: prompt, timestamp: Date.now() }] },
        buildPromptSuggestionStreamOptions(model, controller.signal),
      );
      const message = await stream.result();
      if (!this.isStillCurrent(controller, gen, isStillValid)) return;
      if (!this.readConfig(ctx.cwd).enabled) return;

      recordSubagentUsage(
        this.pi,
        { model: `${model.provider}/${model.id}`, usage: message.usage },
        "prompt-suggestion",
      );

      const verdict = validatePromptSuggestion(
        message as unknown as PromptSuggestionMessageLike,
        latestUserText,
      );
      if (!verdict.ok || !this.isStillCurrent(controller, gen, isStillValid)) return;

      this.activeSuggestion = verdict.text;
      this.onChange(verdict.text);
    } catch (err) {
      // Optional background suggestion must never disrupt BTW side conversations.
      if (!controller.signal.aborted && gen === this.gen) {
        this.lastModelError = err instanceof Error ? err.message : String(err);
      }
    } finally {
      clearTimeout(timeoutTimer);
      if (this.timeoutTimer === timeoutTimer) this.timeoutTimer = null;
      if (this.inFlight === controller) this.inFlight = null;
    }
  }
}
