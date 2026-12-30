/**
 * Unified append-only session reminders extension:
 * 1. On-demand nested `AGENTS.md` / `CLAUDE.md` discovery on `tool_result`
 *    (branch-folded after compaction so `/compact` and `/tree` self-heal).
 * 2. Local date/timezone notice (`tea-date-notice`) on Turn 1, post-compaction,
 *    or midnight/timezone rollover.
 * 3. One-shot user-interruption notice (`tea-interruption-notice`) after abort.
 * 4. One-shot post-compaction active background task notice (`tea-bg-active-notice`).
 *
 * Strictly KV-cache safe: never mutates `systemPromptOptions` or returns `{ systemPrompt }`.
 */

import type { ExtensionAPI, ExtensionContext, ToolResultEvent, ToolResultEventResult } from "@earendil-works/pi-coding-agent";
import { TEA_CONTEXT_REFRESH_EVENT } from "../../../core/guard/context/context-refresh.js";
import {
  type DiscoveredNestedAgentsFile,
  NESTED_AGENTS_DISCLOSED_ENTRY_TYPE,
  NESTED_AGENTS_UPDATE_MESSAGE_TYPE,
  discoverUndisclosedNestedAgentsFiles,
  extractAccessedPathsFromToolEvent,
  foldDisclosedNestedAgentsState,
  formatNestedAgentsRefreshReminder,
  formatNestedAgentsReminder,
  inspectDisclosedNestedAgentsChanges,
  snapshotSelfKnownNestedAgentsFiles,
} from "../../../core/guard/context/nested-agents-md.js";
import {
  type DiscoveredRepoContract,
  REPO_CONTRACTS_DISCLOSED_ENTRY_TYPE,
  REPO_CONTRACTS_UPDATE_MESSAGE_TYPE,
  discoverUndisclosedRepoContracts,
  foldDisclosedRepoContractsState,
  formatRepoContractsRefreshReminder,
  formatRepoContractsReminder,
  inspectDisclosedRepoContractsChanges,
  snapshotSelfKnownRepoContracts,
} from "../../../core/guard/context/repo-contracts.js";
import {
  type ActiveBackgroundTaskSummary,
  BG_ACTIVE_NOTICE_MESSAGE_TYPE,
  DATE_NOTICE_MESSAGE_TYPE,
  type DisclosedDateState,
  INTERRUPTION_NOTICE_MESSAGE_TYPE,
  buildPostCompactionActiveBgNotice,
  buildUserInterruptionNotice,
  resolveDateTimeZoneNotice,
} from "../../../core/guard/context/session-reminders.js";
import {
  foldBranchAfterCompaction,
  getBranchEntriesAfterLatestCompaction,
  getSessionBranchEntries,
} from "../branch-state.js";

export interface SessionRemindersDeps {
  readonly getActiveBackgroundTasks?: () => readonly ActiveBackgroundTaskSummary[];
  readonly now?: () => Date;
  readonly timeZone?: () => string | undefined;
}

interface ReminderRuntime {
  pendingInterruption: boolean;
  pendingPostCompactionBg: boolean;
  pendingNestedAgentsUpdate: readonly DiscoveredNestedAgentsFile[];
  pendingRepoContractsUpdate: readonly DiscoveredRepoContract[];
}

function readDisclosedAgentsState(ctx: ExtensionContext): Map<string, string | null> {
  const entries = getBranchEntriesAfterLatestCompaction(getSessionBranchEntries(ctx));
  return foldDisclosedNestedAgentsState(entries);
}

function readDisclosedRepoContractsState(ctx: ExtensionContext) {
  const entries = getBranchEntriesAfterLatestCompaction(getSessionBranchEntries(ctx));
  return foldDisclosedRepoContractsState(entries);
}

function readLastDisclosedDate(ctx: ExtensionContext): DisclosedDateState | undefined {
  const entries = getSessionBranchEntries(ctx);
  return foldBranchAfterCompaction<DisclosedDateState | undefined>(entries, undefined, (acc, raw) => {
    if (!raw || typeof raw !== "object") return acc;
    const entry = raw as {
      type?: unknown;
      customType?: unknown;
      details?: { localDate?: unknown; timeZone?: unknown };
    };
    if (entry.type !== "custom_message" || entry.customType !== DATE_NOTICE_MESSAGE_TYPE) return acc;
    if (typeof entry.details?.localDate === "string" && typeof entry.details?.timeZone === "string") {
      return { localDate: entry.details.localDate, timeZone: entry.details.timeZone };
    }
    return acc;
  });
}

function handleToolResultNestedAgents(
  pi: ExtensionAPI,
  event: ToolResultEvent,
  ctx: ExtensionContext,
): ToolResultEventResult | undefined {
  if (event.isError || !ctx.cwd) return undefined;
  const { accessedPaths, selfKnownAgentsPaths, selfKnownContractPaths, bareRootListing } =
    extractAccessedPathsFromToolEvent({ toolName: event.toolName, input: event.input, cwd: ctx.cwd });
  if (accessedPaths.length === 0 && selfKnownAgentsPaths.length === 0 && selfKnownContractPaths.length === 0) {
    return undefined;
  }

  const disclosedState = readDisclosedAgentsState(ctx);
  const discoveredAgents = discoverUndisclosedNestedAgentsFiles({
    accessedPaths,
    cwd: ctx.cwd,
    disclosedCanonicalPaths: new Set(disclosedState.keys()),
    selfKnownCanonicalPaths: new Set(selfKnownAgentsPaths),
  });
  const selfKnownAgentRecords = snapshotSelfKnownNestedAgentsFiles(selfKnownAgentsPaths, ctx.cwd).filter(
    (rec) => disclosedState.get(rec.path) !== rec.hash,
  );
  const agentFilesToRecord = [
    ...selfKnownAgentRecords,
    ...discoveredAgents.map((d) => ({ path: d.canonicalPath, hash: d.hash })),
  ];
  if (agentFilesToRecord.length > 0 && typeof pi.appendEntry === "function") {
    pi.appendEntry(NESTED_AGENTS_DISCLOSED_ENTRY_TYPE, {
      paths: agentFilesToRecord.map((f) => f.path),
      files: agentFilesToRecord,
    });
  }

  const disclosedContracts = readDisclosedRepoContractsState(ctx);
  const discoveredContracts = bareRootListing
    ? []
    : discoverUndisclosedRepoContracts({
        accessedPaths,
        cwd: ctx.cwd,
        disclosedCanonicalPaths: new Set(disclosedContracts.keys()),
        selfKnownCanonicalPaths: new Set(selfKnownContractPaths),
      });
  const selfKnownContractRecords = snapshotSelfKnownRepoContracts(selfKnownContractPaths, ctx.cwd).filter(
    (rec) => disclosedContracts.get(rec.path)?.hash !== rec.hash,
  );
  const contractFilesToRecord = [
    ...selfKnownContractRecords,
    ...discoveredContracts.map((d) => ({ path: d.canonicalPath, hash: d.hash, kind: d.kind })),
  ];
  if (contractFilesToRecord.length > 0 && typeof pi.appendEntry === "function") {
    pi.appendEntry(REPO_CONTRACTS_DISCLOSED_ENTRY_TYPE, { files: contractFilesToRecord });
  }

  const reminders = [
    formatNestedAgentsReminder(discoveredAgents),
    formatRepoContractsReminder(discoveredContracts),
  ].filter(Boolean);
  if (reminders.length === 0) return undefined;

  const existing = Array.isArray(event.content) ? [...event.content] : [];
  const nextContent = [...existing, { type: "text" as const, text: reminders.join("\n\n") }];
  const structured = (event as { structuredContent?: unknown }).structuredContent;
  return structured !== undefined
    ? ({ content: nextContent, structuredContent: structured } as ToolResultEventResult)
    : { content: nextContent };
}

function refreshDisclosedNestedAgents(
  pi: ExtensionAPI,
  ctx: ExtensionContext | undefined,
  runtime: ReminderRuntime,
): void {
  if (!ctx?.cwd) return;
  const disclosedState = readDisclosedAgentsState(ctx);
  if (disclosedState.size === 0) {
    runtime.pendingNestedAgentsUpdate = [];
  } else {
    const inspected = inspectDisclosedNestedAgentsChanges({ cwd: ctx.cwd, disclosedState });
    const pathsToClear = [
      ...inspected.removed.map((item) => item.canonicalPath),
      ...inspected.deferredResetPaths,
    ];
    if (pathsToClear.length > 0 && typeof pi.appendEntry === "function") {
      pi.appendEntry(NESTED_AGENTS_DISCLOSED_ENTRY_TYPE, { removedPaths: pathsToClear });
    }
    runtime.pendingNestedAgentsUpdate = inspected.updated;
  }

  const disclosedContracts = readDisclosedRepoContractsState(ctx);
  if (disclosedContracts.size === 0) {
    runtime.pendingRepoContractsUpdate = [];
  } else {
    const inspected = inspectDisclosedRepoContractsChanges({ cwd: ctx.cwd, disclosedState: disclosedContracts });
    const pathsToClear = [
      ...inspected.removed.map((item) => item.canonicalPath),
      ...inspected.deferredResetPaths,
    ];
    if (pathsToClear.length > 0 && typeof pi.appendEntry === "function") {
      pi.appendEntry(REPO_CONTRACTS_DISCLOSED_ENTRY_TYPE, { removedPaths: pathsToClear });
    }
    runtime.pendingRepoContractsUpdate = inspected.updated;
  }
}

function consumePendingNestedAgentsNotice(pi: ExtensionAPI, runtime: ReminderRuntime): string | null {
  if (runtime.pendingNestedAgentsUpdate.length === 0) return null;
  const updatedFiles = runtime.pendingNestedAgentsUpdate;
  runtime.pendingNestedAgentsUpdate = [];
  const nestedReminder = formatNestedAgentsRefreshReminder(updatedFiles);
  if (!nestedReminder) return null;
  if (typeof pi.appendEntry === "function") {
    pi.appendEntry(NESTED_AGENTS_DISCLOSED_ENTRY_TYPE, {
      paths: updatedFiles.map((f) => f.canonicalPath),
      files: updatedFiles.map((f) => ({ path: f.canonicalPath, hash: f.hash })),
    });
  }
  return nestedReminder;
}

function consumePendingRepoContractsNotice(pi: ExtensionAPI, runtime: ReminderRuntime): string | null {
  if (runtime.pendingRepoContractsUpdate.length === 0) return null;
  const updatedContracts = runtime.pendingRepoContractsUpdate;
  runtime.pendingRepoContractsUpdate = [];
  const contractsReminder = formatRepoContractsRefreshReminder(updatedContracts);
  if (!contractsReminder) return null;
  if (typeof pi.appendEntry === "function") {
    pi.appendEntry(REPO_CONTRACTS_DISCLOSED_ENTRY_TYPE, {
      files: updatedContracts.map((f) => ({ path: f.canonicalPath, hash: f.hash, kind: f.kind })),
    });
  }
  return contractsReminder;
}

function consumePendingBgNotice(runtime: ReminderRuntime, deps: SessionRemindersDeps): string | null {
  if (!runtime.pendingPostCompactionBg) return null;
  runtime.pendingPostCompactionBg = false;
  return buildPostCompactionActiveBgNotice(deps.getActiveBackgroundTasks?.() ?? []);
}

function buildBeforeAgentStartReminders(
  pi: ExtensionAPI,
  runtime: ReminderRuntime,
  ctx: ExtensionContext,
  deps: SessionRemindersDeps,
): { customType: string; content: string; display: false; details?: Record<string, unknown> } | undefined {
  const parts: string[] = [];
  let primaryCustomType: string | undefined;
  let primaryDetails: Record<string, unknown> | undefined;

  const pushPart = (customType: string, content: string | null | undefined, details?: Record<string, unknown>): void => {
    if (!content) return;
    parts.push(content);
    if (!primaryCustomType) primaryCustomType = customType;
    if (details && !primaryDetails) primaryDetails = details;
  };

  const dateNotice = resolveDateTimeZoneNotice({
    lastDisclosed: readLastDisclosedDate(ctx),
    now: deps.now?.() ?? new Date(),
    timeZone: deps.timeZone?.(),
  });
  pushPart(DATE_NOTICE_MESSAGE_TYPE, dateNotice?.content, dateNotice ? { ...dateNotice.details } : undefined);
  pushPart(NESTED_AGENTS_UPDATE_MESSAGE_TYPE, consumePendingNestedAgentsNotice(pi, runtime));
  pushPart(REPO_CONTRACTS_UPDATE_MESSAGE_TYPE, consumePendingRepoContractsNotice(pi, runtime));
  if (runtime.pendingInterruption) {
    runtime.pendingInterruption = false;
    pushPart(INTERRUPTION_NOTICE_MESSAGE_TYPE, buildUserInterruptionNotice());
  }
  pushPart(BG_ACTIVE_NOTICE_MESSAGE_TYPE, consumePendingBgNotice(runtime, deps));

  if (parts.length === 0) return undefined;
  return {
    customType: primaryCustomType ?? DATE_NOTICE_MESSAGE_TYPE,
    content: parts.join("\n\n"),
    display: false,
    ...(primaryDetails ? { details: primaryDetails } : {}),
  };
}

function createRefreshEventSubscriber(
  pi: ExtensionAPI,
  getActiveCtx: () => ExtensionContext | undefined,
  runtime: ReminderRuntime,
): { ensure: () => void; dispose: () => void } {
  let unsubscribe: (() => void) | undefined;
  return {
    ensure: () => {
      if (unsubscribe || typeof pi.events?.on !== "function") return;
      const off = pi.events.on(TEA_CONTEXT_REFRESH_EVENT, (payload) => {
        const eventCtx = (payload as { ctx?: ExtensionContext } | undefined)?.ctx;
        refreshDisclosedNestedAgents(pi, eventCtx ?? getActiveCtx(), runtime);
      });
      if (typeof off === "function") unsubscribe = off;
    },
    dispose: () => {
      unsubscribe?.();
      unsubscribe = undefined;
    },
  };
}

export function registerSessionRemindersExtension(
  pi: ExtensionAPI,
  _env: NodeJS.ProcessEnv = process.env,
  deps: SessionRemindersDeps = {},
): void {
  const runtime: ReminderRuntime = {
    pendingInterruption: false,
    pendingPostCompactionBg: false,
    pendingNestedAgentsUpdate: [],
    pendingRepoContractsUpdate: [],
  };
  let activeCtx: ExtensionContext | undefined;
  const refreshSub = createRefreshEventSubscriber(pi, () => activeCtx, runtime);
  const reset = (): void => {
    runtime.pendingInterruption = false;
    runtime.pendingPostCompactionBg = false;
    runtime.pendingNestedAgentsUpdate = [];
    runtime.pendingRepoContractsUpdate = [];
  };

  refreshSub.ensure();
  pi.on("session_start", (event, ctx) => {
    reset();
    activeCtx = ctx;
    refreshSub.ensure();
    if ((event as { reason?: unknown } | undefined)?.reason === "reload") {
      refreshDisclosedNestedAgents(pi, ctx, runtime);
    }
  });
  pi.on("session_tree", (_event, ctx) => { reset(); activeCtx = ctx; });
  pi.on("session_shutdown", () => { reset(); activeCtx = undefined; refreshSub.dispose(); });
  pi.on("session_compact", () => {
    runtime.pendingInterruption = false;
    runtime.pendingNestedAgentsUpdate = [];
    runtime.pendingRepoContractsUpdate = [];
    runtime.pendingPostCompactionBg = (deps.getActiveBackgroundTasks?.().length ?? 0) > 0;
  });
  pi.on("turn_end", (event) => {
    const msg = (event as { message?: { role?: unknown; stopReason?: unknown } } | undefined)?.message;
    if (msg?.role === "assistant" && msg.stopReason === "aborted") runtime.pendingInterruption = true;
  });
  pi.on("agent_settled", (event) => {
    if ((event as { aborted?: unknown } | undefined)?.aborted === true) runtime.pendingInterruption = true;
  });
  pi.on("tool_result", (event, ctx) => { activeCtx = ctx; return handleToolResultNestedAgents(pi, event, ctx); });
  pi.on("before_agent_start", (event, ctx) => {
    activeCtx = ctx;
    const typed = event as { messageType?: unknown } | undefined;
    if (typed?.messageType && typed.messageType !== "user") return undefined;
    const message = buildBeforeAgentStartReminders(pi, runtime, ctx, deps);
    return message ? { message } : undefined;
  });
}
