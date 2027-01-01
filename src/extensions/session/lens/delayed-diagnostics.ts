import type {
  AgentBeforeSettleEvent,
  BoundaryResult,
  ExtensionAPI,
  ExtensionContext,
  ToolResultEvent,
  ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";
import type { TeaLensClient } from "../../../core/config/lens/client.js";
import { isSupportedLensFilePath } from "../../../core/config/lens/env.js";
import {
  LENS_DELAYED_DIAGNOSTICS_MESSAGE_TYPE,
  LENS_UNVERIFIED_MESSAGE_TYPE,
  type LensDelayedDeliveryPayload,
  LensEditVerificationTracker,
  type LensPostEditOutcome,
  POST_EDIT_LENS_FOLLOWUP_WAIT_MS,
  POST_EDIT_LENS_WAIT_MS,
  canonicalizeLensFilePath,
  evaluateLensPostEditDiagnostics,
  formatDelayedLensDeliveryMessage,
  formatUnverifiedLensSettlementNotice,
} from "../../../core/config/lens/post-edit.js";
import { extractEditedFilePath } from "../../../core/config/lens/tools.js";
import { type BgNotificationHost, createBgNotificationHost } from "../bg-notification-delivery.js";

export interface DelayedLensDiagnosticsOptions {
  readonly pi: ExtensionAPI;
  readonly getSessionId: () => string;
  readonly getBranchKey: () => string;
  readonly getSessionEpoch: () => number;
  readonly getSessionSignal: () => AbortSignal;
  readonly getActiveCtx: () => ExtensionContext | null;
  readonly isActiveAndUnpaused: () => boolean;
  readonly onDiagnosticsObserved: (errorCount: number, backend?: string) => void;
  readonly fastWaitMs?: number;
  readonly followUpWaitMs?: number;
}

export interface DelayedLensDiagnosticsController {
  readonly tracker: LensEditVerificationTracker;
  handleToolResult(
    event: ToolResultEvent,
    ctx: ExtensionContext,
    client: TeaLensClient,
  ): Promise<ToolResultEventResult | undefined> | undefined;
  handleBeforeSettle(event: Pick<AgentBeforeSettleEvent, "outcome" | "entries" | "continue">): BoundaryResult | undefined;
  resetBranch(): void;
  resetSession(): void;
  dispose(): void;
}

function combineSignals(a: AbortSignal, b?: AbortSignal): AbortSignal {
  if (!b) return a;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([a, b]);
  return a.aborted ? a : b;
}

function extractEditedFilePathsFromEvent(event: ToolResultEvent): string[] {
  if (event.toolName === "edit" || event.toolName === "write") {
    if (event.isError) return [];
    const single = extractEditedFilePath(event.input);
    return single ? [single] : [];
  }
  if (event.toolName === "batch_edit" || event.toolName === "lens") {
    const mutated = (event.details as { mutatedFiles?: unknown } | undefined)?.mutatedFiles;
    if (!Array.isArray(mutated)) return [];
    return mutated.filter((p): p is string => typeof p === "string" && p.trim().length > 0);
  }
  return [];
}

function isFollowUpScopeStillValid(
  options: DelayedLensDiagnosticsOptions,
  epoch: number,
  branchKey: string,
): boolean {
  return options.getSessionEpoch() === epoch && options.getBranchKey() === branchKey && options.isActiveAndUnpaused();
}

function scheduleAsyncFollowUpCheck(params: {
  readonly options: DelayedLensDiagnosticsOptions;
  readonly tracker: LensEditVerificationTracker;
  readonly host: BgNotificationHost<LensDelayedDeliveryPayload>;
  readonly client: TeaLensClient;
  readonly cwd: string;
  readonly sessionId: string;
  readonly branchKey: string;
  readonly epoch: number;
  readonly scopeKey: string;
  readonly filePath: string;
  readonly editVersion: number;
}): void {
  const { options, tracker, host, client, cwd, sessionId, branchKey, epoch, scopeKey, filePath, editVersion } = params;
  const followSignal = tracker.tryStartFollowUp(scopeKey, editVersion, options.getSessionSignal());
  if (!followSignal) return;

  void evaluateLensPostEditDiagnostics({
    client,
    cwd,
    sessionId,
    filePath,
    waitMs: options.followUpWaitMs ?? POST_EDIT_LENS_FOLLOWUP_WAIT_MS,
    signal: followSignal,
    onDiagnosticsObserved: (errorCount, backend) => {
      if (options.getSessionEpoch() !== epoch || !tracker.isCurrent(scopeKey, editVersion)) return;
      options.onDiagnosticsObserved(errorCount, backend);
    },
  })
    .then((outcome: LensPostEditOutcome) => {
      if (!isFollowUpScopeStillValid(options, epoch, branchKey)) return;
      const recorded = tracker.recordOutcome(scopeKey, editVersion, outcome);
      if (!recorded.accepted || !recorded.shouldDeliver || !recorded.block) return;
      const deliveryKey = `${scopeKey}\0v${editVersion}`;
      host.notifyReady(
        deliveryKey,
        {
          filePath,
          editVersion,
          block: recorded.block,
          errorCount: outcome.errorCount ?? outcome.introducedCount ?? 0,
          ...(outcome.backend ? { backend: outcome.backend } : {}),
        },
        options.getActiveCtx(),
      );
    })
    .catch(() => {
      if (options.getSessionEpoch() !== epoch || options.getBranchKey() !== branchKey) return;
      tracker.recordOutcome(scopeKey, editVersion, {
        status: "unavailable",
        filePath,
        block: null,
        reason: "delayed tea-lens follow-up failed",
      });
    });
}

async function runSingleFilePostEditCheck(params: {
  readonly options: DelayedLensDiagnosticsOptions;
  readonly tracker: LensEditVerificationTracker;
  readonly host: BgNotificationHost<LensDelayedDeliveryPayload>;
  readonly client: TeaLensClient;
  readonly ctx: ExtensionContext;
  readonly rawPath: string;
}): Promise<string | null> {
  const { options, tracker, host, client, ctx, rawPath } = params;
  const sessionId = options.getSessionId();
  const branchKey = options.getBranchKey();
  const epoch = options.getSessionEpoch();
  const absPath = canonicalizeLensFilePath(ctx.cwd, rawPath);
  const { scopeKey, editVersion } = tracker.recordEdit(sessionId, branchKey, absPath);
  if (editVersion > 1) {
    host.markConsumed(`${scopeKey}\0v${editVersion - 1}`);
  }
  const signal = combineSignals(options.getSessionSignal(), ctx.signal);

  const outcome = await evaluateLensPostEditDiagnostics({
    client,
    cwd: ctx.cwd,
    sessionId,
    filePath: absPath,
    waitMs: options.fastWaitMs ?? POST_EDIT_LENS_WAIT_MS,
    signal,
    onDiagnosticsObserved: (errorCount, backend) => {
      if (options.getSessionEpoch() !== epoch || !tracker.isCurrent(scopeKey, editVersion) || signal.aborted) return;
      options.onDiagnosticsObserved(errorCount, backend);
    },
  });

  if (options.getSessionEpoch() !== epoch || options.getBranchKey() !== branchKey || signal.aborted || !options.isActiveAndUnpaused()) {
    return null;
  }
  const recorded = tracker.recordOutcome(scopeKey, editVersion, outcome);
  if (!recorded.accepted) return null;

  if (outcome.status === "delayed") {
    scheduleAsyncFollowUpCheck({
      options,
      tracker,
      host,
      client,
      cwd: ctx.cwd,
      sessionId,
      branchKey,
      epoch,
      scopeKey,
      filePath: absPath,
      editVersion,
    });
    return null;
  }
  return recorded.shouldDeliver ? recorded.block : null;
}

export function createDelayedLensDiagnosticsController(
  options: DelayedLensDiagnosticsOptions,
): DelayedLensDiagnosticsController {
  const tracker = new LensEditVerificationTracker();
  const host = createBgNotificationHost<LensDelayedDeliveryPayload>({
    pi: options.pi,
    customType: LENS_DELAYED_DIAGNOSTICS_MESSAGE_TYPE,
    manageSessionLifecycle: false,
    measureItemChars: (item) => item.payload.block.length + item.payload.filePath.length + 32,
    buildMessage: (items) => ({
      content: formatDelayedLensDeliveryMessage(items.map((item) => item.payload)),
      details: {
        files: items.map((item) => ({
          filePath: item.payload.filePath,
          editVersion: item.payload.editVersion,
          errorCount: item.payload.errorCount,
        })),
      },
    }),
  });

  return {
    tracker,
    handleToolResult(event, ctx, client) {
      if (!options.isActiveAndUnpaused() || options.getSessionSignal().aborted) return undefined;
      const supportedPaths = extractEditedFilePathsFromEvent(event).filter((p) => isSupportedLensFilePath(p));
      if (supportedPaths.length === 0) return undefined;
      const uniquePaths = [...new Set(supportedPaths.map((p) => canonicalizeLensFilePath(ctx.cwd, p)))];
      const epoch = options.getSessionEpoch();

      return (async () => {
        const blocks: string[] = [];
        for (const filePath of uniquePaths) {
          const block = await runSingleFilePostEditCheck({ options, tracker, host, client, ctx, rawPath: filePath });
          if (block) blocks.push(block);
        }
        if (options.getSessionEpoch() !== epoch || blocks.length === 0) return undefined;
        const existing = Array.isArray(event.content) ? event.content : [];
        const structured = (event as { structuredContent?: unknown }).structuredContent;
        return {
          content: [...existing, { type: "text", text: blocks.join("\n") }],
          ...(structured !== undefined ? { structuredContent: structured } : {}),
        } as ToolResultEventResult;
      })();
    },
    handleBeforeSettle(event) {
      if (!options.isActiveAndUnpaused() || event.outcome !== "completed" || event.continue === true) return undefined;
      const unverified = tracker.consumeUnverifiedForScope(options.getSessionId(), options.getBranchKey());
      if (unverified.length === 0) return undefined;
      const baseEntries = Array.isArray(event.entries) ? event.entries : [];
      return {
        entries: [
          ...baseEntries,
          {
            type: "custom_message",
            customType: LENS_UNVERIFIED_MESSAGE_TYPE,
            content: formatUnverifiedLensSettlementNotice(unverified),
            display: true,
            details: { unverified },
          },
        ],
      };
    },
    resetBranch() {
      tracker.invalidateBranch(options.getSessionId(), options.getBranchKey());
      host.reset();
    },
    resetSession() {
      tracker.clear();
      host.activate();
      host.reset();
    },
    dispose() {
      tracker.clear();
      host.dispose();
    },
  };
}
