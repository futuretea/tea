import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  TEA_INTERACTION_CANCEL_EVENT,
  TEA_INTERACTION_REQUEST_EVENT,
  TEA_INTERACTION_RESPOND_EVENT,
  type TeaConfirmCategory,
  type TeaConfirmExternalResponse,
  type TeaInteractionCancelPayload,
  type TeaInteractionCancelReason,
  type TeaInteractionRaceResult,
  type TeaInteractionRequest,
  type TeaInteractionRequestEnvelope,
  type TeaPlanApproachOption,
  type TeaPlanReviewExternalResponse,
  type TeaQuestionExternalResponse,
  type TeaQuestionSpec,
  buildConfirmInteractionRequest,
  buildPlanReviewInteractionRequest,
  buildQuestionInteractionRequest,
  validateExternalResponse,
} from "./interaction-validation.js";
import {
  type TeaTurnOrigin,
  type TeaTurnOriginTracker,
  registerTurnOriginTracker,
} from "./turn-origin.js";

export {
  TEA_INTERACTION_CANCEL_EVENT,
  TEA_INTERACTION_REQUEST_EVENT,
  TEA_INTERACTION_RESPOND_EVENT,
  type TeaConfirmExternalResponse,
  type TeaConfirmInteractionRequest,
  type TeaInteractionCancelPayload,
  type TeaInteractionCancelReason,
  type TeaInteractionRaceResult,
  type TeaInteractionRequest,
  type TeaInteractionRequestEnvelope,
  type TeaPlanApproachOption,
  type TeaPlanReviewExternalResponse,
  type TeaPlanReviewInteractionRequest,
  type TeaQuestionAnswerResponse,
  type TeaQuestionExternalResponse,
  type TeaQuestionInteractionRequest,
  type TeaQuestionOptionSpec,
  type TeaQuestionSpec,
} from "./interaction-validation.js";

export interface TeaInteractionBridge {
  getActiveOrigin(): TeaTurnOrigin | undefined;
  enqueueOrigin(origin: TeaTurnOrigin, text: string): void;
  requestQuestion<TTui>(params: {
    readonly title?: string;
    readonly questions: readonly TeaQuestionSpec[];
    readonly origin?: TeaTurnOrigin;
    readonly signal?: AbortSignal;
    readonly canUseTui: boolean;
    readonly runTui: (signal: AbortSignal) => Promise<TTui>;
  }): Promise<TeaInteractionRaceResult<TTui, TeaQuestionExternalResponse>>;
  requestConfirm<TTui>(params: {
    readonly category: TeaConfirmCategory;
    readonly title: string;
    readonly message: string;
    readonly command?: string;
    readonly origin?: TeaTurnOrigin;
    readonly signal?: AbortSignal;
    readonly canUseTui: boolean;
    readonly runTui: (signal: AbortSignal) => Promise<TTui>;
  }): Promise<TeaInteractionRaceResult<TTui, TeaConfirmExternalResponse>>;
  requestPlanReview<TTui>(params: {
    readonly planId: string;
    readonly revision: number;
    readonly title: string;
    readonly summary?: string;
    readonly content: string;
    readonly options?: readonly TeaPlanApproachOption[];
    readonly origin?: TeaTurnOrigin;
    readonly signal?: AbortSignal;
    readonly canUseTui: boolean;
    readonly runTui: (signal: AbortSignal) => Promise<TTui>;
  }): Promise<TeaInteractionRaceResult<TTui, TeaPlanReviewExternalResponse>>;
  dispose(): void;
}

interface PendingInteractionEntry {
  readonly request: TeaInteractionRequest;
  claimCount: number;
  declinedCount: number;
  readonly claimedIds: Set<string>;
  readonly declinedIds: Set<string>;
  settled: boolean;
  onExternalResponse: (response: unknown) => void;
  onAllDeclined: () => void;
  onSessionReset: () => void;
}

interface BridgeRuntime {
  readonly pi: ExtensionAPI;
  readonly turnOrigin: TeaTurnOriginTracker;
  readonly pending: Map<string, PendingInteractionEntry>;
  unsubRespondBus: (() => void) | null;
}

function emitSafe(pi: ExtensionAPI, channel: string, payload: unknown): void {
  try {
    pi.events?.emit(channel, payload);
  } catch (err) {
    void err;
  }
}

function emitCancel(pi: ExtensionAPI, requestId: string, reason: TeaInteractionCancelReason): void {
  emitSafe(pi, TEA_INTERACTION_CANCEL_EVENT, {
    requestId,
    reason,
  } satisfies TeaInteractionCancelPayload);
}

function waitForMacrotask(): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 0);
    timer.unref?.();
  });
}

function runUnclaimedTui<TTui, TExternal>(
  signal: AbortSignal | undefined,
  runTui: (raceSignal: AbortSignal) => Promise<TTui>,
): Promise<TeaInteractionRaceResult<TTui, TExternal>> {
  if (signal?.aborted) return Promise.resolve({ source: "aborted" });
  const tuiController = new AbortController();
  const forwardAbort = () => tuiController.abort();
  signal?.addEventListener("abort", forwardAbort, { once: true });
  return runTui(tuiController.signal)
    .then((value): TeaInteractionRaceResult<TTui, TExternal> =>
      signal?.aborted ? { source: "aborted" } : { source: "tui", value },
    )
    .finally(() => {
      signal?.removeEventListener("abort", forwardAbort);
    });
}

function dispatchClaimPhase<TTui, TExternal>(
  pi: ExtensionAPI,
  pending: Map<string, PendingInteractionEntry>,
  request: TeaInteractionRequest,
): {
  readonly entry: PendingInteractionEntry;
  readonly syncResult: TeaInteractionRaceResult<TTui, TExternal> | null;
} {
  let syncResult: TeaInteractionRaceResult<TTui, TExternal> | null = null;
  let claimingOpen = true;

  const entry: PendingInteractionEntry = {
    request,
    claimCount: 0,
    declinedCount: 0,
    claimedIds: new Set(),
    declinedIds: new Set(),
    settled: false,
    onExternalResponse: (value) => {
      if (syncResult) return;
      entry.settled = true;
      syncResult = { source: "external", response: value as TExternal };
    },
    onAllDeclined: () => {
      // Evaluated strictly after all claim listeners finish so a later claimer is never dropped.
    },
    onSessionReset: () => {
      entry.settled = true;
      syncResult = { source: "aborted" };
    },
  };

  pending.set(request.requestId, entry);
  const envelope: TeaInteractionRequestEnvelope = {
    request,
    claim: (claimerId?: string) => {
      if (!claimingOpen || entry.settled) return false;
      if (typeof claimerId === "string" && claimerId.trim()) {
        const cleanId = claimerId.trim();
        if (entry.claimedIds.has(cleanId)) return true;
        entry.claimedIds.add(cleanId);
      }
      entry.claimCount += 1;
      return true;
    },
  };
  emitSafe(pi, TEA_INTERACTION_REQUEST_EVENT, envelope);
  claimingOpen = false;
  return { entry, syncResult };
}

function awaitClaimedRace<TTui, TExternal>(params: {
  readonly pi: ExtensionAPI;
  readonly pending: Map<string, PendingInteractionEntry>;
  readonly entry: PendingInteractionEntry;
  readonly signal?: AbortSignal;
  readonly canUseTui: boolean;
  readonly runTui: (signal: AbortSignal) => Promise<TTui>;
}): Promise<TeaInteractionRaceResult<TTui, TExternal>> {
  const { pi, pending, entry, signal, canUseTui, runTui } = params;
  const requestId = entry.request.requestId;

  if (signal?.aborted) {
    entry.settled = true;
    pending.delete(requestId);
    emitCancel(pi, requestId, "aborted");
    return Promise.resolve({ source: "aborted" });
  }

  return new Promise<TeaInteractionRaceResult<TTui, TExternal>>((resolve, reject) => {
    const tuiController = new AbortController();
    let settled = false;
    let tuiPromise: Promise<void> | null = null;

    const cleanup = () => {
      settled = true;
      entry.settled = true;
      pending.delete(requestId);
      signal?.removeEventListener("abort", onParentAbort);
    };

    const finish = (
      result: TeaInteractionRaceResult<TTui, TExternal>,
      cancelReason?: TeaInteractionCancelReason,
    ) => {
      if (settled) return;
      cleanup();
      if (!tuiController.signal.aborted && result.source !== "tui") tuiController.abort();
      if (cancelReason) emitCancel(pi, requestId, cancelReason);
      if (tuiPromise && result.source !== "tui") {
        // Drain full microtask queue (Pi UI teardown + herdr:blocked finally) without hanging on non-aborting mocks.
        void Promise.race([tuiPromise, waitForMacrotask()]).then(() => resolve(result));
        return;
      }
      resolve(result);
    };

    const onParentAbort = () => finish({ source: "aborted" }, "aborted");
    entry.onExternalResponse = (value) =>
      finish({ source: "external", response: value as TExternal }, "resolved_by_external");
    entry.onAllDeclined = () => {
      if (!canUseTui) finish({ source: "unclaimed" });
    };
    entry.onSessionReset = () => finish({ source: "aborted" }, "session_reset");
    signal?.addEventListener("abort", onParentAbort, { once: true });

    if (!canUseTui) return;
    tuiPromise = runTui(tuiController.signal).then(
      (value) => {
        if (settled) return;
        finish(
          signal?.aborted ? { source: "aborted" } : { source: "tui", value },
          signal?.aborted ? "aborted" : "resolved_by_tui",
        );
      },
      (err) => {
        if (settled) return;
        cleanup();
        emitCancel(pi, requestId, "aborted");
        reject(err);
      },
    );
  });
}

function recordDecline(entry: PendingInteractionEntry, rec: Record<string, unknown>): boolean {
  if (entry.claimCount === 0) return false;
  const rawClaimerId = typeof rec.claimerId === "string" ? rec.claimerId.trim() : "";
  if (rawClaimerId) {
    if (entry.claimedIds.size > 0 && !entry.claimedIds.has(rawClaimerId)) return false;
    if (entry.declinedIds.has(rawClaimerId)) return false;
    entry.declinedIds.add(rawClaimerId);
  }
  entry.declinedCount += 1;
  return entry.declinedCount >= entry.claimCount;
}

function handleBusRespondEvent(
  pending: Map<string, PendingInteractionEntry>,
  raw: unknown,
): void {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.requestId !== "string") return;
  const entry = pending.get(rec.requestId);
  if (!entry || entry.settled) return;
  const validated = validateExternalResponse(entry.request, rec);
  if (!validated) return;
  if (validated.kind === "declined") {
    if (recordDecline(entry, rec)) entry.onAllDeclined();
    return;
  }
  entry.onExternalResponse(validated.value);
}

function ensureRespondSubscribed(rt: BridgeRuntime): void {
  if (rt.unsubRespondBus || typeof rt.pi.events?.on !== "function") return;
  rt.unsubRespondBus = rt.pi.events.on(TEA_INTERACTION_RESPOND_EVENT, (raw) =>
    handleBusRespondEvent(rt.pending, raw),
  );
}

function unsubscribeRespond(rt: BridgeRuntime): void {
  const unsub = rt.unsubRespondBus;
  rt.unsubRespondBus = null;
  try {
    unsub?.();
  } catch (err) {
    void err;
  }
}

function resetAllPending(rt: BridgeRuntime): void {
  const entries = [...rt.pending.values()];
  rt.pending.clear();
  for (const entry of entries) entry.onSessionReset();
}

function runInteractionRace<TTui, TExternal>(
  rt: BridgeRuntime,
  params: {
    readonly request: TeaInteractionRequest;
    readonly signal?: AbortSignal;
    readonly canUseTui: boolean;
    readonly runTui: (signal: AbortSignal) => Promise<TTui>;
  },
): Promise<TeaInteractionRaceResult<TTui, TExternal>> {
  if (params.signal?.aborted) return Promise.resolve({ source: "aborted" });
  ensureRespondSubscribed(rt);
  const claimed = dispatchClaimPhase<TTui, TExternal>(rt.pi, rt.pending, params.request);
  if (claimed.syncResult) {
    rt.pending.delete(params.request.requestId);
    if (claimed.syncResult.source === "external" && claimed.entry.claimCount > 0) {
      emitCancel(rt.pi, params.request.requestId, "resolved_by_external");
    }
    return Promise.resolve(claimed.syncResult);
  }
  if (params.signal?.aborted) {
    claimed.entry.settled = true;
    rt.pending.delete(params.request.requestId);
    if (claimed.entry.claimCount > 0) emitCancel(rt.pi, params.request.requestId, "aborted");
    return Promise.resolve({ source: "aborted" });
  }
  if (claimed.entry.claimCount === 0 || claimed.entry.declinedCount >= claimed.entry.claimCount) {
    rt.pending.delete(params.request.requestId);
    return params.canUseTui
      ? runUnclaimedTui(params.signal, params.runTui)
      : Promise.resolve({ source: "unclaimed" });
  }
  return awaitClaimedRace({
    pi: rt.pi,
    pending: rt.pending,
    entry: claimed.entry,
    signal: params.signal,
    canUseTui: params.canUseTui,
    runTui: params.runTui,
  });
}

export function registerInteractionBridgeExtension(
  pi: ExtensionAPI,
  options?: { readonly now?: () => number },
): TeaInteractionBridge {
  const rt: BridgeRuntime = {
    pi,
    turnOrigin: registerTurnOriginTracker(pi, options),
    pending: new Map(),
    unsubRespondBus: null,
  };

  ensureRespondSubscribed(rt);
  pi.on("session_start", () => {
    resetAllPending(rt);
    ensureRespondSubscribed(rt);
  });
  pi.on("session_tree", () => resetAllPending(rt));
  pi.on("session_shutdown", () => {
    resetAllPending(rt);
    unsubscribeRespond(rt);
  });

  return {
    getActiveOrigin: () => rt.turnOrigin.getActiveOrigin(),
    enqueueOrigin: (origin, text) => rt.turnOrigin.enqueueOrigin(origin, text),

    requestQuestion(params) {
      const origin = params.origin ?? rt.turnOrigin.getActiveOrigin();
      return runInteractionRace(rt, {
        request: buildQuestionInteractionRequest({
          ...(params.title ? { title: params.title } : {}),
          questions: params.questions,
          ...(origin ? { origin } : {}),
        }),
        signal: params.signal,
        canUseTui: params.canUseTui,
        runTui: params.runTui,
      });
    },

    requestConfirm(params) {
      const origin = params.origin ?? rt.turnOrigin.getActiveOrigin();
      return runInteractionRace(rt, {
        request: buildConfirmInteractionRequest({
          category: params.category,
          title: params.title,
          message: params.message,
          ...(params.command ? { command: params.command } : {}),
          ...(origin ? { origin } : {}),
        }),
        signal: params.signal,
        canUseTui: params.canUseTui,
        runTui: params.runTui,
      });
    },

    requestPlanReview(params) {
      const origin = params.origin ?? rt.turnOrigin.getActiveOrigin();
      const request = buildPlanReviewInteractionRequest({
        planId: params.planId,
        revision: params.revision,
        title: params.title,
        ...(params.summary ? { summary: params.summary } : {}),
        content: params.content,
        ...(params.options ? { options: params.options } : {}),
        ...(origin ? { origin } : {}),
      });
      return runInteractionRace(rt, { request, signal: params.signal, canUseTui: params.canUseTui, runTui: params.runTui });
    },

    dispose() {
      resetAllPending(rt);
      unsubscribeRespond(rt);
      rt.turnOrigin.dispose();
    },
  };
}
