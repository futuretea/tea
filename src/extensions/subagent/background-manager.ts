import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { formatModelRef } from "../../core/agent-cards.js";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import {
  type SubagentLiveProgress,
  type SubagentRunHistoryStore,
  type SubagentStepRecord,
  type SubagentUsageTotals,
  createEmptySubagentUsage,
} from "../../core/subagent-activity.js";
import {
  type SubagentLiveController,
  type SubagentRequest,
  type SubagentResult,
  type SubagentSteerResult,
  resolveSubagentBudget,
  runSubagent,
} from "../../core/subagent-policy.js";
import type { ActiveSubagentWidgetEntry } from "../../core/subagent-render.js";
import { renderSubagentResultLines } from "../../core/subagent-render.js";
import { makeToggleableLinesComponent } from "../../core/tui/action-hint.js";
import type { FooterThemeAdapter } from "../../core/tui/tui-primitives.js";
import { type SessionModelRuntimeCache, recordSubagentUsage } from "../../core/guard/session/usage-bridge.js";
import { readSessionPlanState } from "../plan/plan-state.js";
import {
  type BgNotificationHost,
  type BgNotificationItem,
  createBgNotificationHost,
} from "../session/bg-notification-delivery.js";
import { readSessionActiveWorkflowRunPaths } from "../workflow/active-run-state.js";
import {
  createSingleActivityUpdater,
  formatSubagentOutput,
  persistRunHistory,
  syncActiveSubagentsWidget,
} from "./subagent-ui.js";

export const MAX_CONCURRENT_BACKGROUND_SUBAGENTS: number | undefined = undefined;
export const BG_SUBAGENT_RESULT_MESSAGE_TYPE = "tea-subagent-bg-result";

export interface BackgroundSubagentView {
  readonly id: string;
  readonly role: string;
  readonly capability: "readonly" | "readonly-shell";
  readonly prompt: string;
  readonly model?: string;
  readonly effort?: string;
  readonly startedAt: number;
  readonly lastActivityAt?: number;
  readonly turn: number;
  readonly maxTurns?: number;
  readonly toolCalls: number;
  readonly detail: string;
  readonly usage: SubagentUsageTotals;
  readonly steps: readonly SubagentStepRecord[];
  readonly preview?: string;
  readonly streamLines?: readonly string[];
  readonly steerable?: boolean;
}

interface ActiveBgRun {
  id: string;
  role: string;
  capability: "readonly" | "readonly-shell";
  prompt: string;
  model?: string;
  effort?: string;
  startedAt: number;
  lastActivityAt: number;
  turn: number;
  maxTurns?: number;
  toolCalls: number;
  detail: string;
  usage: SubagentUsageTotals;
  steps: SubagentStepRecord[];
  preview?: string;
  streamLines?: string[];
  controller: AbortController;
  liveController?: SubagentLiveController | null;
}

export interface BackgroundLaunchResult {
  readonly ok: true;
  readonly bgId: string;
  readonly role: string;
  readonly capability: "readonly" | "readonly-shell";
  readonly model?: string;
  readonly effort?: string;
}

export interface PromotedRunAdoptionResult {
  readonly ok: true;
  readonly bgId: string;
  readonly applyProgress: (partial: { details?: unknown }) => void;
  readonly applyDetail: (detail: string) => void;
  readonly onLiveController: NonNullable<SubagentRequest["onLiveController"]>;
}

interface BgSubagentDeliveryPayload {
  readonly bgId: string;
  readonly content: string;
  readonly result: SubagentResult;
}

interface BgSubagentBatchItem {
  readonly bgId: string;
  readonly content: string;
  readonly result: SubagentResult;
}

interface BgSubagentBatchDetails {
  readonly batch: true;
  readonly count: number;
  readonly items: ReadonlyArray<BgSubagentBatchItem>;
}

function isBgSubagentBatchDetails(value: unknown): value is BgSubagentBatchDetails {
  if (!value || typeof value !== "object") return false;
  const rec = value as Record<string, unknown>;
  return rec.batch === true && Array.isArray(rec.items);
}

function buildBgSubagentDeliveryMessage(items: ReadonlyArray<BgNotificationItem<BgSubagentDeliveryPayload>>): {
  content: string;
  details: Record<string, unknown>;
} {
  if (items.length === 1) {
    const only = items[0]!;
    return {
      content: only.payload.content,
      details: { ...only.payload.result },
    };
  }
  return {
    content: items.map((item) => item.payload.content).join("\n\n"),
    details: {
      batch: true,
      count: items.length,
      items: items.map((item) => ({
        bgId: item.payload.bgId,
        content: item.payload.content,
        result: item.payload.result,
      })),
    },
  };
}

export function registerBackgroundSubagentRenderer(pi: ExtensionAPI): void {
  if (typeof pi.registerMessageRenderer !== "function") return;
  pi.registerMessageRenderer(BG_SUBAGENT_RESULT_MESSAGE_TYPE, (message, options, theme) => {
    const contentText = typeof message.content === "string" ? message.content : "";
    const keyHintFn = (options as { keyHint?: (binding: string, desc: string) => string } | undefined)?.keyHint;
    const expandHint = typeof keyHintFn === "function" ? keyHintFn("app.tools.expand", "to expand") : undefined;
    return makeToggleableLinesComponent(options.expanded, (width, isExpanded) => {
      if (isBgSubagentBatchDetails(message.details)) {
        const lines: string[] = [];
        for (let i = 0; i < message.details.items.length; i += 1) {
          const item = message.details.items[i]!;
          if (i > 0) lines.push("");
          lines.push(
            ...renderSubagentResultLines(
              { content: [{ type: "text", text: item.content }], details: item.result },
              { expanded: isExpanded, isPartial: false, padX: 1, ...(expandHint ? { expandHint } : {}) },
              width,
              theme as FooterThemeAdapter,
            ),
          );
        }
        return lines;
      }
      return renderSubagentResultLines(
        { content: [{ type: "text", text: contentText }], details: message.details },
        { expanded: isExpanded, isPartial: false, padX: 1, ...(expandHint ? { expandHint } : {}) },
        width,
        theme as FooterThemeAdapter,
      );
    });
  });
}

export function createBackgroundLivePolicyResolver(
  agentDir: string,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
): NonNullable<SubagentRequest["resolvePolicy"]> {
  return () => {
    const { effective } = resolveEffectiveConfigCached(agentDir, ctx.cwd, env);
    const planPhase = effective.bundledExtensions.plan !== false ? readSessionPlanState(ctx).phase : "idle";
    return {
      guardrails: effective.guardrails,
      readonlyModeEnabled: true,
      planMode:
        planPhase === "planning" || planPhase === "reviewing"
          ? { active: true, allowPlanFileWrite: false, teaHome: agentDir }
          : undefined,
      activeWorkflowRunPaths: readSessionActiveWorkflowRunPaths(ctx),
    };
  };
}

function notifyUiSafe(ctx: ExtensionContext | null, message: string): boolean {
  try {
    ctx?.ui?.notify?.(message, "info");
    return true;
  } catch {
    return false;
  }
}

export class BackgroundSubagentManager {
  private readonly running = new Map<string, ActiveBgRun>();
  private readonly completedHistoryIds = new Map<string, string>();
  private readonly runIdToBgId = new Map<string, string>();
  private nextSeq = 0;
  private sessionEpoch = 0;
  private onChange?: () => void;
  private attachedPi?: ExtensionAPI;
  private deliveryHost?: BgNotificationHost<BgSubagentDeliveryPayload>;

  private readonly onWorkspaceMutated?: () => void;
  private readonly runSubagentImpl: typeof runSubagent;

  constructor(
    private readonly activeRuns: Map<string, ActiveSubagentWidgetEntry>,
    options?: { pi?: ExtensionAPI; onWorkspaceMutated?: () => void; runSubagentImpl?: typeof runSubagent },
  ) {
    this.onWorkspaceMutated = options?.onWorkspaceMutated;
    this.runSubagentImpl = options?.runSubagentImpl ?? runSubagent;
    if (options?.pi) this.attachExtension(options.pi);
  }

  attachExtension(pi: ExtensionAPI): void {
    if (this.attachedPi === pi && this.deliveryHost) {
      this.deliveryHost.activate();
      return;
    }
    this.deliveryHost?.dispose();
    this.attachedPi = pi;
    this.deliveryHost = createBgNotificationHost<BgSubagentDeliveryPayload>({
      pi,
      customType: BG_SUBAGENT_RESULT_MESSAGE_TYPE,
      manageSessionLifecycle: false,
      measureItemChars: (item) => item.payload.content.length,
      buildMessage: (items) => buildBgSubagentDeliveryMessage(items),
      onDeliveryError: (items, _err, ctx) => {
        for (const item of items) {
          notifyUiSafe(ctx, `Background subagent ${item.payload.bgId} finished (${item.payload.result.status}).`);
        }
      },
    });
  }

  markConsumedByRunId(runId: string | undefined): void {
    if (!runId) return;
    const bgId = this.runIdToBgId.get(runId);
    if (bgId) this.deliveryHost?.markConsumed(bgId);
  }

  setOnChange(listener: (() => void) | undefined): void {
    this.onChange = listener;
  }

  getCompletedHistoryIdMap(): Readonly<Record<string, string>> {
    return Object.fromEntries(this.completedHistoryIds);
  }

  private recordCompletedHistoryId(bgId: string, runId: string | undefined): void {
    if (!runId) return;
    this.completedHistoryIds.set(bgId, runId);
    this.runIdToBgId.set(runId, bgId);
    if (this.completedHistoryIds.size > 32) {
      const oldest = this.completedHistoryIds.keys().next().value;
      if (oldest !== undefined) {
        const oldestRunId = this.completedHistoryIds.get(oldest);
        this.completedHistoryIds.delete(oldest);
        if (oldestRunId) this.runIdToBgId.delete(oldestRunId);
      }
    }
  }

  resetSession(): void {
    this.sessionEpoch += 1;
    this.completedHistoryIds.clear();
    this.runIdToBgId.clear();
    this.deliveryHost?.activate();
    this.deliveryHost?.reset();
    this.abortAll();
  }

  disposeSession(): void {
    this.sessionEpoch += 1;
    this.completedHistoryIds.clear();
    this.runIdToBgId.clear();
    this.deliveryHost?.dispose();
    this.abortAll();
  }

  abortAll(): void {
    for (const [id, entry] of this.running) {
      entry.controller.abort();
      this.activeRuns.delete(`bg:${id}`);
    }
    this.running.clear();
    this.onChange?.();
  }

  stop(rawId: string): boolean {
    const id = rawId.trim().replace(/^#/, "");
    const entry = this.running.get(id);
    if (!entry) return false;
    this.deliveryHost?.markConsumed(id);
    entry.controller.abort();
    return true;
  }

  hasRunning(rawId: string): boolean {
    const id = rawId.trim().replace(/^#/, "");
    return this.running.has(id);
  }

  async steer(rawId: string, text: string): Promise<SubagentSteerResult> {
    const id = rawId.trim().replace(/^#/, "");
    const entry = this.running.get(id);
    if (!entry) return { ok: false, error: `Background subagent #${id} is not running.` };
    if (entry.liveController === null) {
      return { ok: false, error: `Background subagent #${id} is no longer accepting steering.` };
    }
    if (!entry.liveController) {
      return { ok: false, error: `Background subagent #${id} is still initializing; retry in a moment.` };
    }
    return entry.liveController.steer(text);
  }

  listRunning(): BackgroundSubagentView[] {
    return [...this.running.values()].map((r) => ({
      id: r.id,
      role: r.role,
      capability: r.capability,
      prompt: r.prompt,
      model: r.model,
      effort: r.effort,
      startedAt: r.startedAt,
      lastActivityAt: r.lastActivityAt,
      turn: r.turn,
      maxTurns: r.maxTurns,
      toolCalls: r.toolCalls,
      detail: r.detail,
      usage: { ...r.usage },
      steps: r.steps.map((s) => ({ ...s })),
      ...(r.preview ? { preview: r.preview } : {}),
      ...(r.streamLines ? { streamLines: [...r.streamLines] } : {}),
      steerable: Boolean(r.liveController),
    }));
  }

  private applyProgressSnapshot(entry: ActiveBgRun, startEpoch: number, partial: { details?: unknown }): void {
    if (this.sessionEpoch !== startEpoch || !this.running.has(entry.id)) return;
    const details = partial.details as Partial<SubagentLiveProgress> | undefined;
    if (details?.kind !== "subagent_progress") return;
    entry.turn = details.turn ?? entry.turn;
    entry.maxTurns = details.maxTurns;
    entry.toolCalls = details.toolCalls ?? entry.toolCalls;
    if (details.usage) entry.usage = { ...details.usage };
    if (Array.isArray(details.steps)) entry.steps = details.steps.map((s) => ({ ...s }));
    entry.preview = details.preview;
    entry.streamLines = Array.isArray(details.streamLines) ? [...details.streamLines] : undefined;
    entry.lastActivityAt = Date.now();
    this.onChange?.();
  }

  private applyDetailUpdate(entry: ActiveBgRun, widgetKey: string, startEpoch: number, ctx: ExtensionContext, detail: string): void {
    if (this.sessionEpoch !== startEpoch || !this.running.has(entry.id)) return;
    entry.detail = detail;
    entry.lastActivityAt = Date.now();
    this.activeRuns.set(widgetKey, { id: widgetKey, dashboardRunId: entry.id, role: `@${entry.role} [${entry.id}]`, model: entry.model, detail, startedAt: entry.startedAt });
    syncActiveSubagentsWidget(ctx, this.activeRuns);
  }

  private buildActivityHandler(
    entry: ActiveBgRun,
    widgetKey: string,
    startEpoch: number,
    ctx: ExtensionContext,
  ): NonNullable<SubagentRequest["onActivity"]> {
    const updater = createSingleActivityUpdater({
      toolLabel: "subagent",
      role: entry.role,
      capability: entry.capability,
      model: entry.model,
      effort: entry.effort,
      maxTurns: entry.maxTurns,
      startedAt: entry.startedAt,
      onUpdate: (partial) => this.applyProgressSnapshot(entry, startEpoch, partial),
      onDetailChange: (detail) => this.applyDetailUpdate(entry, widgetKey, startEpoch, ctx, detail),
    });
    return (event) => {
      entry.turn = event.turn;
      entry.maxTurns = event.maxTurns;
      updater(event);
    };
  }

  private bindLiveController(entry: ActiveBgRun, startEpoch: number): NonNullable<SubagentRequest["onLiveController"]> {
    return (liveCtrl) => {
      if (this.sessionEpoch !== startEpoch || !this.running.has(entry.id)) return;
      entry.liveController = liveCtrl;
      this.onChange?.();
    };
  }

  private registerActiveBgRun(params: {
    capability: "readonly" | "readonly-shell";
    request: SubagentRequest;
    startedAt: number;
    lastActivityAt?: number;
    controller: AbortController;
    detail: string;
    turn: number;
    maxTurns?: number;
    toolCalls: number;
    usage: SubagentUsageTotals;
    steps: SubagentStepRecord[];
    preview?: string;
    streamLines?: string[];
    liveController?: SubagentLiveController | null;
    ctx: ExtensionContext;
  }): { entry: ActiveBgRun; widgetKey: string; startEpoch: number; onActivity: NonNullable<SubagentRequest["onActivity"]>; onLiveController: NonNullable<SubagentRequest["onLiveController"]> } {
    const bgId = `sa-${++this.nextSeq}`;
    const role = params.request.agentName ?? "subagent";
    const model = formatModelRef(params.request.model);
    const startEpoch = this.sessionEpoch;
    const widgetKey = `bg:${bgId}`;
    const entry: ActiveBgRun = {
      id: bgId, role, capability: params.capability, prompt: params.request.prompt, model, effort: params.request.thinkingLevel,
      startedAt: params.startedAt, lastActivityAt: params.lastActivityAt ?? params.startedAt, turn: params.turn, maxTurns: params.maxTurns, toolCalls: params.toolCalls, detail: params.detail,
      usage: { ...params.usage }, steps: params.steps.map((s) => ({ ...s })), controller: params.controller,
      ...(params.preview ? { preview: params.preview } : {}),
      ...(params.streamLines ? { streamLines: [...params.streamLines] } : {}),
      ...(params.liveController !== undefined ? { liveController: params.liveController } : {}),
    };
    this.running.set(bgId, entry);
    this.activeRuns.set(widgetKey, { id: widgetKey, dashboardRunId: bgId, role: `@${role} [${bgId}]`, model, detail: entry.detail, startedAt: params.startedAt });
    syncActiveSubagentsWidget(params.ctx, this.activeRuns);
    this.onChange?.();
    return {
      entry, widgetKey, startEpoch,
      onActivity: this.buildActivityHandler(entry, widgetKey, startEpoch, params.ctx),
      onLiveController: this.bindLiveController(entry, startEpoch),
    };
  }

  launch(args: {
    request: SubagentRequest; skipped: Array<{ name: string; reason: string }>;
    resumedId?: string; resumeMessages?: ReadonlyArray<unknown>; resumeSessionId?: string;
    ctx: ExtensionContext; pi: ExtensionAPI; env?: NodeJS.ProcessEnv;
    historyStore: SubagentRunHistoryStore; runtimeCache: SessionModelRuntimeCache;
  }): BackgroundLaunchResult | { readonly ok: false; readonly errorText: string } {
    const capability = args.request.capability ?? "readonly";
    if (capability !== "readonly" && capability !== "readonly-shell") {
      return { ok: false, errorText: `[subagent] background: true only supports readonly and readonly-shell roles (got "${capability}"). Run mutating subagents in foreground.` };
    }
    this.attachExtension(args.pi);
    const controller = new AbortController();
    const reg = this.registerActiveBgRun({
      capability, request: args.request, startedAt: Date.now(), controller,
      detail: args.resumedId ? `resuming #${args.resumedId}` : "starting",
      turn: 1, maxTurns: resolveSubagentBudget({ maxTurns: args.request.maxTurns }).maxTurns,
      toolCalls: 0, usage: createEmptySubagentUsage(), steps: [], ctx: args.ctx,
    });
    const resolvePolicy = args.request.resolvePolicy ?? createBackgroundLivePolicyResolver(args.request.agentDir, args.ctx, args.env ?? process.env);
    const runRequest: SubagentRequest = {
      ...args.request, capability, readonlyModeEnabled: true, resolvePolicy, signal: controller.signal,
      onActivity: reg.onActivity, onLiveController: reg.onLiveController,
    };
    const runPromise = args.runtimeCache
      .get(runRequest.agentDir)
      .catch(() => undefined)
      .then((modelRuntime) => this.runSubagentImpl({ ...runRequest, modelRuntime, resumeMessages: args.resumeMessages, resumeSessionId: args.resumeSessionId }));
    void this.awaitAndFinalizeRun({
      entry: reg.entry, widgetKey: reg.widgetKey, startEpoch: reg.startEpoch, runPromise, request: runRequest,
      skipped: args.skipped, resumedId: args.resumedId, ctx: args.ctx, pi: args.pi, historyStore: args.historyStore,
    });
    return { ok: true, bgId: reg.entry.id, role: reg.entry.role, capability, model: reg.entry.model, effort: reg.entry.effort };
  }

  adoptPromoted(args: {
    runPromise: Promise<SubagentResult>; controller: AbortController;
    snapshot: { readonly turn: number; readonly maxTurns?: number; readonly toolCalls: number; readonly detail: string; readonly usage: SubagentUsageTotals; readonly steps: SubagentStepRecord[]; readonly preview?: string; readonly streamLines?: string[]; readonly lastActivityAt?: number; readonly liveController?: SubagentLiveController | null };
    request: SubagentRequest; skipped: Array<{ name: string; reason: string }>;
    resumedId?: string; startedAt: number; ctx: ExtensionContext; pi: ExtensionAPI; historyStore: SubagentRunHistoryStore;
  }): PromotedRunAdoptionResult | { readonly ok: false } {
    const capability = args.request.capability ?? "readonly";
    if (capability !== "readonly" && capability !== "readonly-shell") return { ok: false };
    this.attachExtension(args.pi);
    const reg = this.registerActiveBgRun({
      capability, request: args.request, startedAt: args.startedAt, controller: args.controller,
      ...args.snapshot, ctx: args.ctx,
    });
    void this.awaitAndFinalizeRun({
      entry: reg.entry, widgetKey: reg.widgetKey, startEpoch: reg.startEpoch, runPromise: args.runPromise, request: args.request,
      skipped: args.skipped, resumedId: args.resumedId, ctx: args.ctx, pi: args.pi, historyStore: args.historyStore,
    });
    return {
      ok: true,
      bgId: reg.entry.id,
      applyProgress: (partial) => this.applyProgressSnapshot(reg.entry, reg.startEpoch, partial),
      applyDetail: (detail) => this.applyDetailUpdate(reg.entry, reg.widgetKey, reg.startEpoch, args.ctx, detail),
      onLiveController: reg.onLiveController,
    };
  }

  private async awaitAndFinalizeRun(params: {
    entry: ActiveBgRun;
    widgetKey: string;
    startEpoch: number;
    runPromise: Promise<SubagentResult>;
    request: SubagentRequest;
    skipped: Array<{ name: string; reason: string }>;
    resumedId?: string;
    ctx: ExtensionContext;
    pi: ExtensionAPI;
    historyStore: SubagentRunHistoryStore;
  }): Promise<void> {
    let publicResult: SubagentResult | undefined;
    try {
      const raw = await params.runPromise;
      if (this.sessionEpoch !== params.startEpoch) return;
      if (raw.mutated) this.onWorkspaceMutated?.();
      publicResult = persistRunHistory(params.historyStore, raw, {
        prompt: params.request.prompt,
        cwd: params.ctx.cwd,
        resumedId: params.resumedId,
      });
      this.recordCompletedHistoryId(params.entry.id, publicResult.runId);
      recordSubagentUsage(params.pi, publicResult, "subagent");
    } catch (err) {
      if (this.sessionEpoch !== params.startEpoch) return;
      const message = err instanceof Error ? err.message : String(err);
      publicResult = {
        status: "error",
        summary: "",
        error: message,
        turnsUsed: params.entry.turn,
        durationMs: Math.max(0, Date.now() - params.entry.startedAt),
        toolsAllowed: [],
        capability: params.entry.capability,
        agent: params.request.agentName,
        model: params.entry.model,
        effort: params.entry.effort,
        loadedSkills: [],
        mutated: false,
      };
    } finally {
      this.running.delete(params.entry.id);
      this.activeRuns.delete(params.widgetKey);
      if (this.sessionEpoch === params.startEpoch) {
        syncActiveSubagentsWidget(params.ctx, this.activeRuns);
        this.onChange?.();
      }
    }

    if (!publicResult || this.sessionEpoch !== params.startEpoch) return;
    if (params.entry.controller.signal.aborted) {
      this.deliveryHost?.markConsumed(params.entry.id);
      notifyUiSafe(params.ctx, `Background subagent #${params.entry.id} stopped.`);
      return;
    }
    const output = formatSubagentOutput("subagent", publicResult, params.skipped);
    const content = `[background ${params.entry.id} finished]\n${output}`;
    this.deliveryHost?.notifyReady(
      params.entry.id,
      { bgId: params.entry.id, content, result: publicResult },
      params.ctx,
      Date.now(),
    );
  }
}
