import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sanitizeTerminalInlineText } from "../../core/guard/terminal-sanitize.js";
import { resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import {
  REWIND_CHECKPOINT_ENTRY_TYPE,
  REWIND_UNDO_ENTRY_TYPE,
  type RewindCandidate,
  buildRewindCandidates,
  findLatestUserEntryId,
} from "../../core/tui/rewind/checkpoint-index.js";
import {
  type TuiMouseEventLike,
  type TuiMouseResultLike,
  isLeftClick,
  isPointerHoverOrPress,
  resolvePositiveTerminalRows,
} from "../../core/tui/action-hint.js";
import { type RewindPanelHitMap, renderRewindPanel } from "../../core/tui/rewind/panel-render.js";
import { type RewindPanelOutcome, RewindPanelState } from "../../core/tui/rewind/panel-state.js";
import {
  type RewindDiffStats,
  type RewindSnapshot,
  captureRewindSnapshot,
  computeSnapshotDiffStats,
  resolveRewindRepoRoot,
  restoreRewindSnapshot,
} from "../../core/tui/rewind/snapshot-store.js";
import type { FooterThemeAdapter } from "../../core/tui/tui-primitives.js";
import { isEffectiveSessionReadonly, isSessionPlanReadonlyActive } from "../plan/plan-state.js";
import { getSessionBranchEntries, isInteractiveTuiMode } from "../session/branch-state.js";

export interface RewindPanelTui {
  requestRender(): void;
  readonly terminal?: { readonly rows?: number };
}

export class TeaRewindPanel {
  focused = false;
  readonly capturesViewportInput = true;
  readonly state: RewindPanelState;
  private readonly tui: RewindPanelTui;
  private readonly theme: FooterThemeAdapter;
  private readonly onDone: (outcome: RewindPanelOutcome) => void;
  private lastHitMap: RewindPanelHitMap | null = null;
  private lastWindowStart: number | undefined = undefined;
  private closed = false;

  constructor(
    params: { candidates: readonly RewindCandidate[]; readonlyActive: boolean; readonlyReason?: "readonly" | "plan"; isGitRepo: boolean },
    tui: RewindPanelTui,
    theme: FooterThemeAdapter,
    onDone: (outcome: RewindPanelOutcome) => void,
  ) {
    this.state = new RewindPanelState(params);
    this.tui = tui;
    this.theme = theme;
    this.onDone = onDone;
  }

  handleInput(data: string): void {
    if (this.closed) return;
    const outcome = this.state.handleInput(data);
    if (outcome) {
      this.closeWith(outcome);
      return;
    }
    this.tui.requestRender();
  }

  private handleHoverMouse(y: number | undefined): TuiMouseResultLike | undefined {
    if (typeof y !== "number") return undefined;
    if (this.state.snapshot.phase === "select_checkpoint") {
      const idx = this.lastHitMap?.checkpointRowMap.get(y);
      if (idx === undefined) return undefined;
      if (this.state.hoverCheckpointAt(idx)) {
        this.tui.requestRender();
        return { handled: true, render: true };
      }
      return { handled: true, render: false };
    }
    const actionIdx = this.lastHitMap?.actionRowMap.get(y);
    if (actionIdx === undefined) return undefined;
    if (this.state.hoverActionAt(actionIdx)) {
      this.tui.requestRender();
      return { handled: true, render: true };
    }
    return { handled: true, render: false };
  }

  handleMouse(event: TuiMouseEventLike): TuiMouseResultLike | undefined {
    if (this.closed) return undefined;
    if (event.type === "wheel" && event.wheelDelta) {
      if (this.state.scrollByDelta(event.wheelDelta)) this.tui.requestRender();
      return { handled: true };
    }
    if (isPointerHoverOrPress(event)) return this.handleHoverMouse(event.y);
    if (!isLeftClick(event) || typeof event.y !== "number") return undefined;
    if (this.state.snapshot.phase === "select_checkpoint") {
      const idx = this.lastHitMap?.checkpointRowMap.get(event.y);
      if (idx !== undefined && this.state.openCheckpointAt(idx)) {
        this.tui.requestRender();
        return { handled: true };
      }
      return undefined;
    }
    const actionIdx = this.lastHitMap?.actionRowMap.get(event.y);
    if (actionIdx !== undefined) {
      const outcome = this.state.activateActionAt(actionIdx);
      if (outcome) {
        this.closeWith(outcome);
        return { handled: true };
      }
    }
    return undefined;
  }

  render(width: number): string[] {
    const terminalRows = resolvePositiveTerminalRows(this.tui.terminal?.rows, process.stdout.rows);
    return renderRewindPanel(this.state, width, this.theme, {
      terminalRows,
      windowStart: this.lastWindowStart,
      onWindowStart: (start) => { this.lastWindowStart = start; },
      onHitMap: (map) => { this.lastHitMap = map; },
    });
  }

  invalidate(): void {
    // Stateless per-width rendering; nothing cached.
  }

  forceClose(outcome: RewindPanelOutcome): void {
    this.closeWith(outcome);
  }

  private closeWith(outcome: RewindPanelOutcome): void {
    if (this.closed) return;
    this.closed = true;
    this.onDone(outcome);
  }
}

function getAllSessionEntries(ctx: ExtensionContext): ReadonlyArray<unknown> {
  try {
    const sm: { getEntries?: () => ReadonlyArray<unknown> } | undefined = ctx.sessionManager;
    return typeof sm?.getEntries === "function" ? sm.getEntries() : [];
  } catch {
    return [];
  }
}

function isEffectiveReadonly(ctx: ExtensionContext, env: NodeJS.ProcessEnv): boolean {
  if (isEffectiveSessionReadonly(ctx, env)) return true;
  return resolveEffectiveConfigCached(resolveTeaHome(env), ctx.cwd, env).effective.guardrails.readonly;
}

function seedBoundUserIds(ctx: ExtensionContext, target: Set<string>): void {
  target.clear();
  for (const raw of getAllSessionEntries(ctx)) {
    const entry = raw as { type?: unknown; customType?: unknown; data?: { userEntryId?: unknown } } | undefined;
    if (entry?.type === "custom" && entry.customType === REWIND_CHECKPOINT_ENTRY_TYPE && typeof entry.data?.userEntryId === "string") {
      target.add(entry.data.userEntryId);
    }
  }
}

async function tryComputeDiffStats(params: {
  teaHome: string;
  repoRoot: string;
  fromTreeHash: string;
  toTreeHash: string;
  env: NodeJS.ProcessEnv;
}): Promise<RewindDiffStats | undefined> {
  try {
    return await computeSnapshotDiffStats(params);
  } catch {
    return undefined;
  }
}

const MAX_DIFF_CONCURRENCY = 6;
const MAX_UPFRONT_DIFF_HASHES = 12;

async function computeDiffStatsBounded(params: {
  hashes: readonly string[];
  teaHome: string;
  repoRoot: string;
  currentTreeHash: string;
  env: NodeJS.ProcessEnv;
}): Promise<Map<string, RewindDiffStats>> {
  const diffCache = new Map<string, RewindDiffStats>();
  let cursor = 0;
  const workerCount = Math.min(MAX_DIFF_CONCURRENCY, params.hashes.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < params.hashes.length) {
        const treeHash = params.hashes[cursor++]!;
        const stats = await tryComputeDiffStats({
          teaHome: params.teaHome,
          repoRoot: params.repoRoot,
          fromTreeHash: treeHash,
          toTreeHash: params.currentTreeHash,
          env: params.env,
        });
        if (stats) diffCache.set(treeHash, stats);
      }
    }),
  );
  return diffCache;
}

async function enrichCandidatesWithDiffs(params: {
  candidates: RewindCandidate[];
  repoRoot: string | null;
  policyBaseCwd: string;
  teaHome: string;
  protectedPaths: ReturnType<typeof resolveEffectiveConfigCached>["effective"]["guardrails"]["protectedPaths"];
  env: NodeJS.ProcessEnv;
}): Promise<RewindCandidate[]> {
  if (!params.repoRoot) return params.candidates;
  let current: RewindSnapshot | null = null;
  try {
    current = await captureRewindSnapshot({
      teaHome: params.teaHome,
      repoRoot: params.repoRoot,
      protectedPaths: params.protectedPaths,
      policyBaseCwd: params.policyBaseCwd,
      env: params.env,
    });
  } catch {
    return params.candidates;
  }

  const uniqueHashes = [
    ...new Set<string>(params.candidates.map((c) => c.snapshot?.treeHash).filter((h): h is string => Boolean(h))),
  ].slice(0, MAX_UPFRONT_DIFF_HASHES);
  const diffCache = await computeDiffStatsBounded({
    hashes: uniqueHashes,
    teaHome: params.teaHome,
    repoRoot: params.repoRoot,
    currentTreeHash: current.treeHash,
    env: params.env,
  });

  const enriched: RewindCandidate[] = [];
  for (const c of params.candidates) {
    const stats = c.snapshot ? diffCache.get(c.snapshot.treeHash) : undefined;
    if (c.kind === "undo" && stats && stats.filesChanged === 0) continue;
    const headChanged = Boolean(c.snapshot?.headCommit && current.headCommit && c.snapshot.headCommit !== current.headCommit);
    enriched.push({ ...c, ...(stats ? { diffStats: stats } : {}), ...(headChanged ? { headChanged: true } : {}) });
  }
  return enriched;
}

function normalizePrefilledSkillEditor(ctx: ExtensionCommandContext, candidate: RewindCandidate): void {
  if (!candidate.pairedSkillText && !candidate.displayPrompt.startsWith("/skill:")) return;
  const currentText = ctx.ui.getEditorText?.() ?? "";
  if (
    currentText.startsWith("<skill name=") ||
    (candidate.pairedSkillText !== undefined && currentText.trim() === candidate.pairedSkillText.trim())
  ) {
    ctx.ui.setEditorText(candidate.displayPrompt);
  }
}

async function executeCodeRestore(params: {
  pi: ExtensionAPI;
  ctx: ExtensionCommandContext;
  env: NodeJS.ProcessEnv;
  repoRoot: string;
  targetTreeHash: string;
}): Promise<void> {
  const teaHome = resolveTeaHome(params.env);
  const { effective } = resolveEffectiveConfigCached(teaHome, params.ctx.cwd, params.env);
  const restored = await restoreRewindSnapshot({
    teaHome,
    repoRoot: params.repoRoot,
    targetTreeHash: params.targetTreeHash,
    protectedPaths: effective.guardrails.protectedPaths,
    policyBaseCwd: params.ctx.cwd,
    env: params.env,
  });
  params.pi.appendEntry(REWIND_UNDO_ENTRY_TYPE, restored.preRewindSnapshot);
  if ((restored.changedFiles > 0 || restored.removedFiles > 0) && typeof params.pi.events?.emit === "function") {
    params.pi.events.emit("tea:workspace-rewound", {
      cwd: params.ctx.cwd,
      repoRoot: params.repoRoot,
    });
  }
  const summary =
    restored.changedFiles === 0 && restored.removedFiles === 0
      ? "Workspace already matched the selected checkpoint."
      : `Restored ${restored.changedFiles} file(s), removed ${restored.removedFiles} file(s). Run /rewind to undo.`;
  params.ctx.ui.notify(summary, "info");
  if (restored.skippedProtected.length > 0) {
    const safeSkipped = restored.skippedProtected.map((p) => sanitizeTerminalInlineText(p)).filter(Boolean);
    params.ctx.ui.notify(`Skipped protected path(s): ${safeSkipped.join(", ")}`, "warning");
  }
}

async function applyRewindSelection(params: {
  pi: ExtensionAPI;
  ctx: ExtensionCommandContext;
  env: NodeJS.ProcessEnv;
  outcome: Extract<RewindPanelOutcome, { kind: "selected" }>;
  repoRoot: string | null;
  readonlyActive: boolean;
}): Promise<void> {
  const { candidate, action } = params.outcome;
  const wantsCode = action === "restore_code" || action === "restore_code_and_conversation";
  const wantsChat = action !== "restore_code";

  if (wantsCode && (params.readonlyActive || !params.repoRoot || !candidate.snapshot)) {
    params.ctx.ui.notify("Code restoration is unavailable (read-only mode or missing snapshot).", "warning");
    return;
  }
  if (wantsChat && candidate.userEntryId) {
    const nav = await params.ctx.navigateTree(candidate.userEntryId, { summarize: action === "summarize" });
    if (nav.cancelled) {
      params.ctx.ui.notify("Rewind cancelled; workspace files were not modified.", "info");
      return;
    }
    normalizePrefilledSkillEditor(params.ctx, candidate);
  }
  if (wantsCode && params.repoRoot && candidate.snapshot) {
    await executeCodeRestore({
      pi: params.pi,
      ctx: params.ctx,
      env: params.env,
      repoRoot: params.repoRoot,
      targetTreeHash: candidate.snapshot.treeHash,
    });
  }
}

async function mountRewindPanelCustom(params: {
  ctx: ExtensionCommandContext;
  candidates: readonly RewindCandidate[];
  readonlyActive: boolean;
  readonlyReason: "readonly" | "plan";
  isGitRepo: boolean;
  signal: AbortSignal | undefined;
  startEpoch: number;
  getEpoch: () => number;
  setActiveCloser: (close: ((outcome: RewindPanelOutcome) => void) | null) => void;
  clearActiveCloser: (close: (outcome: RewindPanelOutcome) => void) => void;
}): Promise<RewindPanelOutcome | undefined> {
  const { ctx, candidates, readonlyActive, readonlyReason, isGitRepo, signal, startEpoch, getEpoch, setActiveCloser, clearActiveCloser } = params;
  let ownCloser: ((res: RewindPanelOutcome) => void) | null = null;
  const onAbort = () => ownCloser?.({ kind: "aborted" });
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    return await ctx.ui.custom<RewindPanelOutcome>((tui, theme, _kb, done) => {
      const panel = new TeaRewindPanel(
        { candidates, readonlyActive, readonlyReason, isGitRepo },
        tui,
        theme as FooterThemeAdapter,
        (res) => done(res),
      );
      ownCloser = (res) => panel.forceClose(res);
      if (signal?.aborted || getEpoch() !== startEpoch) panel.forceClose({ kind: "aborted" });
      else setActiveCloser(ownCloser);
      return panel;
    });
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (ownCloser) clearActiveCloser(ownCloser);
  }
}

async function handleRewindCommand(params: {
  pi: ExtensionAPI;
  env: NodeJS.ProcessEnv;
  ctx: ExtensionCommandContext;
  getEpoch: () => number;
  setActiveCloser: (close: ((outcome: RewindPanelOutcome) => void) | null) => void;
  clearActiveCloser: (close: (outcome: RewindPanelOutcome) => void) => void;
}): Promise<void> {
  const { pi, env, ctx, getEpoch, setActiveCloser, clearActiveCloser } = params;
  const signal = ctx.signal;
  if (signal?.aborted) return;
  if (!isInteractiveTuiMode(ctx) || typeof ctx.ui?.custom !== "function") {
    ctx.ui?.notify?.("/rewind requires interactive TUI mode.", "warning");
    return;
  }
  if (typeof ctx.isIdle === "function" && !ctx.isIdle()) {
    ctx.ui.notify("Wait for the current response to finish before rewinding.", "warning");
    return;
  }

  const startEpoch = getEpoch();
  const teaHome = resolveTeaHome(env);
  const { effective } = resolveEffectiveConfigCached(teaHome, ctx.cwd, env);
  const repoRoot = await resolveRewindRepoRoot(ctx.cwd, env);
  if (signal?.aborted || getEpoch() !== startEpoch) return;
  const readonlyActive = isEffectiveReadonly(ctx, env);
  const readonlyReason: "readonly" | "plan" = isSessionPlanReadonlyActive(ctx, env) ? "plan" : "readonly";
  const rawCandidates = buildRewindCandidates({
    branchEntries: getSessionBranchEntries(ctx),
    allEntries: getAllSessionEntries(ctx),
    currentRepoRoot: repoRoot,
  });
  if (rawCandidates.length === 0) {
    ctx.ui.notify("No previous turns to rewind yet in this session.", "info");
    return;
  }

  const candidates = await enrichCandidatesWithDiffs({
    candidates: rawCandidates,
    repoRoot,
    policyBaseCwd: ctx.cwd,
    teaHome,
    protectedPaths: effective.guardrails.protectedPaths,
    env,
  });
  if (signal?.aborted || getEpoch() !== startEpoch) return;

  const outcome = await mountRewindPanelCustom({
    ctx,
    candidates,
    readonlyActive,
    readonlyReason,
    isGitRepo: repoRoot !== null,
    signal,
    startEpoch,
    getEpoch,
    setActiveCloser,
    clearActiveCloser,
  });
  if (!signal?.aborted && getEpoch() === startEpoch && outcome?.kind === "selected") {
    await applyRewindSelection({ pi, ctx, env, outcome, repoRoot, readonlyActive });
  }
}

async function capturePendingTurnSnapshot(ctx: ExtensionContext, env: NodeJS.ProcessEnv): Promise<RewindSnapshot | null> {
  const repoRoot = await resolveRewindRepoRoot(ctx.cwd, env);
  if (!repoRoot) return null;
  const teaHome = resolveTeaHome(env);
  const { effective } = resolveEffectiveConfigCached(teaHome, ctx.cwd, env);
  try {
    return await captureRewindSnapshot({
      teaHome,
      repoRoot,
      protectedPaths: effective.guardrails.protectedPaths,
      policyBaseCwd: ctx.cwd,
      env,
    });
  } catch {
    return null;
  }
}

interface PendingTurnSnapshot {
  readonly snapshot: RewindSnapshot;
  readonly baselineUserId: string | null;
}

interface PendingSnapshotCapture {
  readonly token: number;
  readonly baselineUserId: string | null;
  readonly promise: Promise<RewindSnapshot | null>;
}

function createPendingSnapshotCoordinator(pi: ExtensionAPI, env: NodeJS.ProcessEnv) {
  let pendingSnapshot: PendingTurnSnapshot | null = null;
  let pendingCapture: PendingSnapshotCapture | null = null;
  let captureToken = 0;
  const boundUserEntryIds = new Set<string>();

  const bindPendingSnapshot = (ctx: ExtensionContext) => {
    if (!pendingSnapshot) return;
    const latestUserId = findLatestUserEntryId(getSessionBranchEntries(ctx));
    // Only bind to a user message created AFTER this turn's before_agent_start so aborted
    // _prepareRun turns or custom-triggered runs never misbind onto an earlier unbound turn.
    if (!latestUserId || latestUserId === pendingSnapshot.baselineUserId || boundUserEntryIds.has(latestUserId)) return;
    boundUserEntryIds.add(latestUserId);
    const { snapshot: snap } = pendingSnapshot;
    pendingSnapshot = null;
    pi.appendEntry(REWIND_CHECKPOINT_ENTRY_TYPE, {
      userEntryId: latestUserId,
      treeHash: snap.treeHash,
      headCommit: snap.headCommit,
      repoRoot: snap.repoRoot,
      capturedAt: snap.capturedAt,
    });
  };

  const settleAndBind = async (ctx: ExtensionContext) => {
    const active = pendingCapture;
    if (active) {
      const snap = await active.promise;
      if (captureToken !== active.token) return;
      if (pendingCapture === active) {
        pendingCapture = null;
        pendingSnapshot = snap ? { snapshot: snap, baselineUserId: active.baselineUserId } : null;
      }
    }
    bindPendingSnapshot(ctx);
  };

  return {
    reset(ctx?: ExtensionContext) {
      captureToken += 1;
      pendingSnapshot = null;
      pendingCapture = null;
      if (ctx) seedBoundUserIds(ctx, boundUserEntryIds);
    },
    clearAll() {
      captureToken += 1;
      pendingSnapshot = null;
      pendingCapture = null;
      boundUserEntryIds.clear();
    },
    startCapture(ctx: ExtensionContext) {
      // Launch pre-turn snapshot asynchronously so user message rendering and LLM submission
      // never block on Git I/O; tool_call/message_start/turn_end/agent_end barrier on it before mutations.
      captureToken += 1;
      const token = captureToken;
      const baselineUserId = findLatestUserEntryId(getSessionBranchEntries(ctx));
      pendingSnapshot = null;
      const promise = capturePendingTurnSnapshot(ctx, env).catch(() => null);
      const capture: PendingSnapshotCapture = { token, baselineUserId, promise };
      pendingCapture = capture;
      void promise.then((snap) => {
        if (captureToken !== token || pendingCapture !== capture) return;
        pendingCapture = null;
        pendingSnapshot = snap ? { snapshot: snap, baselineUserId } : null;
      });
    },
    settleAndBind,
    async settleAndFinishTurn(ctx: ExtensionContext) {
      const token = captureToken;
      await settleAndBind(ctx);
      if (captureToken === token) {
        pendingSnapshot = null;
        pendingCapture = null;
      }
    },
  };
}

export function registerRewindExtension(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  const snapshots = createPendingSnapshotCoordinator(pi, env);
  let sessionEpoch = 0;
  let panelOpen = false;
  let closeActivePanel: ((outcome: RewindPanelOutcome) => void) | null = null;

  const resetPending = (ctx?: ExtensionContext) => {
    sessionEpoch += 1;
    snapshots.reset(ctx);
    const close = closeActivePanel;
    closeActivePanel = null;
    close?.({ kind: "aborted" });
  };

  pi.on("session_start", (_event, ctx) => resetPending(ctx));
  pi.on("session_tree", (_event, ctx) => resetPending(ctx));
  pi.on("session_shutdown", () => { resetPending(); snapshots.clearAll(); });
  pi.on("before_agent_start", (_event, ctx) => snapshots.startCapture(ctx));
  pi.on("message_start", async (event, ctx) => {
    if ((event as { message?: { role?: unknown } })?.message?.role === "assistant") {
      await snapshots.settleAndBind(ctx);
    }
  });
  pi.on("tool_call", async (_event, ctx) => snapshots.settleAndBind(ctx));
  pi.on("turn_end", async (_event, ctx) => snapshots.settleAndBind(ctx));
  pi.on("agent_end", async (_event, ctx) => snapshots.settleAndFinishTurn(ctx));

  pi.registerCommand("rewind", {
    description: "Rewind conversation and/or workspace files to a previous turn checkpoint",
    async handler(_args, ctx) {
      if (panelOpen) return;
      panelOpen = true;
      try {
        if (typeof ctx.isIdle !== "function" || ctx.isIdle()) {
          await snapshots.settleAndBind(ctx);
        }
        await handleRewindCommand({
          pi,
          env,
          ctx,
          getEpoch: () => sessionEpoch,
          setActiveCloser: (fn) => { closeActivePanel = fn; },
          clearActiveCloser: (fn) => { if (closeActivePanel === fn) closeActivePanel = null; },
        });
      } finally {
        panelOpen = false;
      }
    },
  });
}
