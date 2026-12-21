import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveTeaHome } from "../../core/config-layers.js";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import {
  REWIND_CHECKPOINT_ENTRY_TYPE,
  REWIND_UNDO_ENTRY_TYPE,
  type RewindCandidate,
  buildRewindCandidates,
  findLatestUserEntryId,
} from "../../core/tui/rewind-checkpoint-index.js";
import { renderRewindPanel } from "../../core/tui/rewind-panel-render.js";
import { type RewindPanelOutcome, RewindPanelState } from "../../core/tui/rewind-panel-state.js";
import {
  type RewindDiffStats,
  type RewindSnapshot,
  captureRewindSnapshot,
  computeSnapshotDiffStats,
  resolveRewindRepoRoot,
  restoreRewindSnapshot,
} from "../../core/tui/rewind-snapshot-store.js";
import type { FooterThemeAdapter } from "../../core/tui-footer.js";
import {
  getSessionBranchEntries,
  isInteractiveTuiMode,
  readSessionReadonlyMode,
} from "../session/branch-state.js";

export interface RewindPanelTui {
  requestRender(): void;
}

export class TeaRewindPanel {
  focused = false;
  readonly capturesViewportInput = true;
  readonly state: RewindPanelState;
  private readonly tui: RewindPanelTui;
  private readonly theme: FooterThemeAdapter;
  private readonly onDone: (outcome: RewindPanelOutcome) => void;
  private closed = false;

  constructor(
    params: { candidates: readonly RewindCandidate[]; readonlyActive: boolean; isGitRepo: boolean },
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

  render(width: number): string[] {
    return renderRewindPanel(this.state, width, this.theme);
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
    const sm = ctx.sessionManager as unknown as { getEntries?: () => ReadonlyArray<unknown> } | undefined;
    return typeof sm?.getEntries === "function" ? sm.getEntries() : [];
  } catch {
    return [];
  }
}

function isEffectiveReadonly(ctx: ExtensionContext, env: NodeJS.ProcessEnv): boolean {
  if (readSessionReadonlyMode(ctx)) return true;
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

  const diffCache = new Map<string, RewindDiffStats>();
  const uniqueHashes = new Set<string>(
    params.candidates.map((c) => c.snapshot?.treeHash).filter((h): h is string => Boolean(h)),
  );
  await Promise.all(
    [...uniqueHashes].map(async (treeHash) => {
      const stats = await tryComputeDiffStats({
        teaHome: params.teaHome,
        repoRoot: params.repoRoot!,
        fromTreeHash: treeHash,
        toTreeHash: current!.treeHash,
        env: params.env,
      });
      if (stats) diffCache.set(treeHash, stats);
    }),
  );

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
  if (!candidate.displayPrompt.startsWith("/skill:")) return;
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
  const summary =
    restored.changedFiles === 0 && restored.removedFiles === 0
      ? "Workspace already matched the selected checkpoint."
      : `Restored ${restored.changedFiles} file(s), removed ${restored.removedFiles} file(s). Run /rewind to undo.`;
  params.ctx.ui.notify(summary, "info");
  if (restored.skippedProtected.length > 0) {
    params.ctx.ui.notify(`Skipped protected path(s): ${restored.skippedProtected.join(", ")}`, "warning");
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

async function handleRewindCommand(params: {
  pi: ExtensionAPI;
  env: NodeJS.ProcessEnv;
  ctx: ExtensionCommandContext;
  getEpoch: () => number;
  setActiveCloser: (close: ((outcome: RewindPanelOutcome) => void) | null) => void;
}): Promise<void> {
  const { pi, env, ctx, getEpoch, setActiveCloser } = params;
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
  if (getEpoch() !== startEpoch) return;
  const readonlyActive = isEffectiveReadonly(ctx, env);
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
  if (getEpoch() !== startEpoch) return;

  let outcome: RewindPanelOutcome | undefined;
  try {
    outcome = await ctx.ui.custom<RewindPanelOutcome>((tui, theme, _kb, done) => {
      const panel = new TeaRewindPanel(
        { candidates, readonlyActive, isGitRepo: repoRoot !== null },
        tui,
        theme as FooterThemeAdapter,
        (res) => done(res),
      );
      setActiveCloser((res) => panel.forceClose(res));
      return panel;
    });
  } finally {
    setActiveCloser(null);
  }

  if (getEpoch() === startEpoch && outcome?.kind === "selected") {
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

export function registerRewindExtension(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  let pendingSnapshot: RewindSnapshot | null = null;
  let sessionEpoch = 0;
  const boundUserEntryIds = new Set<string>();
  let closeActivePanel: ((outcome: RewindPanelOutcome) => void) | null = null;

  const resetPending = (ctx?: ExtensionContext) => {
    sessionEpoch += 1;
    pendingSnapshot = null;
    if (ctx) seedBoundUserIds(ctx, boundUserEntryIds);
    const close = closeActivePanel;
    closeActivePanel = null;
    close?.({ kind: "aborted" });
  };

  const bindPendingSnapshot = (ctx: ExtensionContext) => {
    if (!pendingSnapshot) return;
    const latestUserId = findLatestUserEntryId(getSessionBranchEntries(ctx));
    if (!latestUserId || boundUserEntryIds.has(latestUserId)) return;
    boundUserEntryIds.add(latestUserId);
    const snap = pendingSnapshot;
    pendingSnapshot = null;
    pi.appendEntry(REWIND_CHECKPOINT_ENTRY_TYPE, {
      userEntryId: latestUserId,
      treeHash: snap.treeHash,
      headCommit: snap.headCommit,
      repoRoot: snap.repoRoot,
      capturedAt: snap.capturedAt,
    });
  };

  pi.on("session_start", (_event, ctx) => resetPending(ctx));
  pi.on("session_tree", (_event, ctx) => resetPending(ctx));
  pi.on("session_shutdown", () => { resetPending(); boundUserEntryIds.clear(); });

  pi.on("before_agent_start", async (_event, ctx) => {
    const startEpoch = sessionEpoch;
    pendingSnapshot = null;
    const snap = await capturePendingTurnSnapshot(ctx, env);
    if (sessionEpoch === startEpoch) pendingSnapshot = snap;
  });

  pi.on("message_start", (event, ctx) => {
    if ((event as { message?: { role?: unknown } })?.message?.role === "assistant") bindPendingSnapshot(ctx);
  });
  pi.on("tool_call", (_event, ctx) => bindPendingSnapshot(ctx));
  pi.on("turn_end", (_event, ctx) => bindPendingSnapshot(ctx));
  pi.on("agent_end", (_event, ctx) => { bindPendingSnapshot(ctx); pendingSnapshot = null; });

  pi.registerCommand("rewind", {
    description: "Rewind conversation and/or workspace files to a previous turn checkpoint",
    async handler(_args, ctx) {
      await handleRewindCommand({
        pi,
        env,
        ctx,
        getEpoch: () => sessionEpoch,
        setActiveCloser: (fn) => { closeActivePanel = fn; },
      });
    },
  });
}
