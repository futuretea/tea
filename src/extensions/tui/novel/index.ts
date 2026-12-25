import { statSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import { hasUnsafeTerminalChars, sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import {
  type TuiMouseEventLike,
  type TuiMouseResultLike,
  isLeftClick,
  isPointerHoverOrPress,
  resolvePositiveTerminalRows,
} from "../../../core/tui/action-hint.js";
import { type ParsedNovel, loadNovelFile } from "../../../core/tui/novel/parser.js";
import {
  type NovelPanelHitMap,
  computeNovelBodyRows,
  computeNovelContentWidth,
  renderNovelPanel,
} from "../../../core/tui/novel/panel-render.js";
import { NovelPanelState } from "../../../core/tui/novel/panel-state.js";
import {
  type NovelShelfEntry,
  readNovelShelf,
  removeNovelShelfEntry,
  resolveNovelStatePath,
  resolveUserNovelPath,
  saveNovelProgress,
} from "../../../core/tui/novel/store.js";
import type { FooterThemeAdapter } from "../../../core/tui/tui-primitives.js";
import { isInteractiveTuiMode } from "../../session/branch-state.js";

interface NovelTuiLike {
  requestRender(): void;
  readonly terminal?: { readonly rows?: number; readonly columns?: number };
}

interface NovelUiLike {
  custom?: <T>(
    factory: (
      tui: NovelTuiLike,
      theme: FooterThemeAdapter,
      kb: unknown,
      done: (value: T) => void,
    ) => TeaNovelPanel,
  ) => Promise<T | undefined>;
  notify?: (message: string, level?: "info" | "warning" | "error") => void;
}

interface InitialNovelPayload {
  readonly novel: ParsedNovel;
  readonly chapterIndex: number;
  readonly lineOffset: number;
}

export class TeaNovelPanel {
  focused = false;
  readonly capturesViewportInput = true;
  readonly state: NovelPanelState;
  private readonly teaHome: string;
  private readonly cwd: string;
  private readonly tui: NovelTuiLike;
  private readonly theme: FooterThemeAdapter;
  private readonly onDone: (snapshot: NovelShelfEntry | null) => void;
  private lastHitMap: NovelPanelHitMap | null = null;
  private lastWindowStart: number | undefined = undefined;
  private lastWidth = 80;
  private persistQueue: Promise<unknown> = Promise.resolve();
  private closed = false;

  constructor(params: {
    readonly teaHome: string;
    readonly cwd: string;
    readonly shelf: readonly NovelShelfEntry[];
    readonly initialNovel?: InitialNovelPayload;
    readonly tui: NovelTuiLike;
    readonly theme: FooterThemeAdapter;
    readonly onDone: (snapshot: NovelShelfEntry | null) => void;
  }) {
    this.teaHome = params.teaHome;
    this.cwd = params.cwd;
    this.state = new NovelPanelState(params.shelf, params.initialNovel);
    this.tui = params.tui;
    this.theme = params.theme;
    this.onDone = params.onDone;
  }

  handleInput(data: string): void {
    if (this.closed) return;
    const terminalRows = resolvePositiveTerminalRows(this.tui.terminal?.rows, process.stdout.rows);
    const bodyRows = computeNovelBodyRows(terminalRows);
    const contentWidth = computeNovelContentWidth(this.lastWidth);
    const prevView = this.state.view;
    const action = this.state.handleInput(data, bodyRows, contentWidth);
    if (this.state.view !== prevView) this.lastWindowStart = undefined;

    if (action?.kind === "close") {
      this.close();
      return;
    }
    if (action?.kind === "save_progress") this.persistCurrentProgress();
    else if (action?.kind === "open_path") this.openBookByPath(action.rawPath);
    else if (action?.kind === "remove_shelf") this.removeShelfItem(action.path);
    this.tui.requestRender();
  }

  private handleWheel(wheelDelta: number): TuiMouseResultLike | undefined {
    const step = wheelDelta > 0 ? 1 : -1;
    if (this.state.view === "reader") {
      const terminalRows = resolvePositiveTerminalRows(this.tui.terminal?.rows, process.stdout.rows);
      if (this.state.scrollReader(step * 3, computeNovelBodyRows(terminalRows), computeNovelContentWidth(this.lastWidth))) {
        this.tui.requestRender();
      }
      return { handled: true };
    }
    if (this.state.view === "bookshelf") {
      const maxIdx = Math.max(0, this.state.shelf.length - 1);
      const next = Math.max(0, Math.min(maxIdx, this.state.shelfCursor + step));
      if (next !== this.state.shelfCursor) {
        this.state.shelfCursor = next;
        this.tui.requestRender();
      }
      return { handled: true };
    }
    const maxToc = Math.max(0, this.state.getFilteredChapters().length - 1);
    const nextToc = Math.max(0, Math.min(maxToc, this.state.tocCursor + step));
    if (nextToc !== this.state.tocCursor) {
      this.state.tocCursor = nextToc;
      this.tui.requestRender();
    }
    return { handled: true };
  }

  private handleHoverRow(idx: number): TuiMouseResultLike {
    if (this.state.view === "bookshelf" && idx !== this.state.shelfCursor) {
      this.state.shelfCursor = idx;
      this.tui.requestRender();
      return { handled: true, render: true };
    }
    if (this.state.view === "toc" && idx !== this.state.tocCursor) {
      this.state.tocCursor = idx;
      this.tui.requestRender();
      return { handled: true, render: true };
    }
    return { handled: true, render: false };
  }

  private handleClickRow(idx: number): TuiMouseResultLike | undefined {
    if (this.state.view === "bookshelf") {
      const entry = this.state.shelf[idx];
      if (!entry) return undefined;
      this.openBookByPath(entry.path);
      this.tui.requestRender();
      return { handled: true, render: true };
    }
    if (this.state.view === "toc") {
      const picked = this.state.getFilteredChapters()[idx];
      if (!picked) return undefined;
      this.state.jumpToChapter(picked.index);
      this.lastWindowStart = undefined;
      this.persistCurrentProgress();
      this.tui.requestRender();
      return { handled: true, render: true };
    }
    return undefined;
  }

  handleMouse(event: TuiMouseEventLike): TuiMouseResultLike | undefined {
    if (this.closed || this.state.pathInputActive) return undefined;
    if (event.type === "wheel" && event.wheelDelta) return this.handleWheel(event.wheelDelta);
    if (typeof event.y !== "number") return undefined;
    const idx = this.lastHitMap?.rowMap.get(event.y);
    if (idx === undefined) return undefined;
    if (isPointerHoverOrPress(event)) return this.handleHoverRow(idx);
    if (isLeftClick(event)) return this.handleClickRow(idx);
    return undefined;
  }

  render(width: number): string[] {
    this.lastWidth = Math.max(1, Math.floor(width));
    const terminalRows = resolvePositiveTerminalRows(this.tui.terminal?.rows, process.stdout.rows);
    return renderNovelPanel(this.state, width, this.theme, {
      terminalRows,
      windowStart: this.lastWindowStart,
      onWindowStart: (start) => { this.lastWindowStart = start; },
      onHitMap: (map) => { this.lastHitMap = map; },
    });
  }

  invalidate(): void {
    // Stateless per-width rendering; wrapped cache lives on NovelPanelState.
  }

  forceClose(): void {
    this.close();
  }

  flushPersistence(): Promise<void> {
    return this.persistQueue.then(() => undefined);
  }

  private enqueuePersist(op: () => Promise<unknown>): void {
    this.persistQueue = this.persistQueue.then(op).catch(() => {});
  }

  private openBookByPath(rawPath: string): void {
    const resolved = resolveUserNovelPath(rawPath, this.cwd);
    if (!resolved) {
      this.state.errorMessage = "Please provide a valid .txt file path.";
      return;
    }
    const loaded = loadNovelFile(resolved);
    if (!loaded.ok) {
      this.state.errorMessage = loaded.error;
      return;
    }
    const saved = this.state.shelf.find((entry) => entry.path === resolved);
    this.state.setNovel(loaded.novel, saved?.chapterIndex ?? 0, saved?.lineOffset ?? 0);
    this.state.getWrappedLines(computeNovelContentWidth(this.lastWidth));
    this.lastWindowStart = undefined;
    this.persistCurrentProgress();
  }

  private persistCurrentProgress(): void {
    const snap = this.state.buildProgressSnapshot();
    if (!snap) return;
    const merged = [snap, ...this.state.shelf.filter((item) => item.path !== snap.path)];
    this.state.setShelf(merged);
    this.enqueuePersist(() => saveNovelProgress(this.teaHome, snap));
  }

  private removeShelfItem(targetPath: string): void {
    if (this.state.novel?.filePath === targetPath) {
      this.state.clearNovel();
    }
    this.state.setShelf(this.state.shelf.filter((item) => item.path !== targetPath));
    this.enqueuePersist(() => removeNovelShelfEntry(this.teaHome, targetPath));
  }

  private close(): void {
    if (this.closed) return;
    this.closed = true;
    const snap = this.state.buildProgressSnapshot();
    this.onDone(snap);
  }
}

interface ShelfCompletionCache {
  statePath: string;
  sig: string;
  entries: NovelShelfEntry[];
}

function readNovelShelfCached(teaHome: string, cache: ShelfCompletionCache): NovelShelfEntry[] {
  const statePath = resolveNovelStatePath(teaHome);
  let sig = "missing";
  try {
    const st = statSync(statePath);
    sig = `${st.ino}:${st.mtimeMs}:${st.size}`;
  } catch {
    sig = "missing";
  }
  if (cache.statePath === statePath && cache.sig === sig) return cache.entries;
  const entries = readNovelShelf(teaHome);
  cache.statePath = statePath;
  cache.sig = sig;
  cache.entries = entries;
  return entries;
}

function buildNovelArgumentCompletions(env: NodeJS.ProcessEnv, prefix: string, cache: ShelfCompletionCache) {
  const shelf = readNovelShelfCached(resolveTeaHome(env), cache).filter((b) => !hasUnsafeTerminalChars(b.path));
  const items = [
    { value: "list", label: "list", description: "Open recent novel bookshelf" },
    ...shelf.map((b) => ({
      value: b.path,
      label: b.title,
      description: `${b.percent}% · ${b.chapterTitle || `Ch ${b.chapterIndex + 1}`}`,
    })),
  ];
  const q = prefix.trim().toLowerCase();
  if (!q) return items;
  return items.filter((item) => item.value.toLowerCase().includes(q) || item.label.toLowerCase().includes(q));
}

function loadInitialNovelArg(
  args: string,
  cwd: string,
  shelf: readonly NovelShelfEntry[],
): { readonly ok: true; readonly initialNovel?: InitialNovelPayload } | { readonly ok: false; readonly error: string } {
  const trimmed = args.trim();
  if (!trimmed || trimmed.toLowerCase() === "list") return { ok: true };
  const resolved = resolveUserNovelPath(trimmed, cwd);
  const loaded = loadNovelFile(resolved);
  if (!loaded.ok) return { ok: false, error: sanitizeTerminalInlineText(loaded.error) };
  const saved = shelf.find((entry) => entry.path === resolved);
  return {
    ok: true,
    initialNovel: {
      novel: loaded.novel,
      chapterIndex: saved?.chapterIndex ?? 0,
      lineOffset: saved?.lineOffset ?? 0,
    },
  };
}

async function runNovelPanelSession(params: {
  readonly ui: NovelUiLike;
  readonly args: string;
  readonly ctx: ExtensionContext;
  readonly env: NodeJS.ProcessEnv;
  readonly startEpoch: number;
  readonly getEpoch: () => number;
  readonly setActiveCloser: (closer: (() => void) | null, expected?: (() => void) | null) => void;
}): Promise<void> {
  const { ui, args, ctx, env, startEpoch, getEpoch, setActiveCloser } = params;
  const owned: { close: (() => void) | null; flush: (() => Promise<void>) | null } = {
    close: null,
    flush: null,
  };
  const onAbort = () => owned.close?.();
  ctx.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const teaHome = resolveTeaHome(env);
    const cwd = ctx.cwd || process.cwd();
    const shelf = readNovelShelf(teaHome);
    const loaded = loadInitialNovelArg(args, cwd, shelf);
    if (!loaded.ok) {
      ui.notify?.(loaded.error, "error");
      return;
    }
    if (ctx.signal?.aborted || getEpoch() !== startEpoch) return;
    const finalSnap = await ui.custom!<NovelShelfEntry | null>((tui, theme, _kb, done) => {
      const panel = new TeaNovelPanel({
        teaHome,
        cwd,
        shelf,
        initialNovel: loaded.initialNovel,
        tui,
        theme,
        onDone: done,
      });
      if (getEpoch() !== startEpoch || ctx.signal?.aborted) {
        queueMicrotask(() => panel.forceClose());
        return panel;
      }
      const closer = () => panel.forceClose();
      owned.close = closer;
      owned.flush = () => panel.flushPersistence();
      setActiveCloser(closer);
      return panel;
    });
    await owned.flush?.();
    if (finalSnap) {
      await saveNovelProgress(teaHome, finalSnap).catch(() => {});
    }
  } finally {
    ctx.signal?.removeEventListener("abort", onAbort);
    owned.close?.();
    if (owned.close) setActiveCloser(null, owned.close);
  }
}

export function registerNovelExtension(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  if (typeof pi.registerCommand !== "function") return;
  let activeCloser: (() => void) | null = null;
  let opening = false;
  let sessionEpoch = 0;
  const completionCache: ShelfCompletionCache = { statePath: "", sig: "", entries: [] };

  const closeActive = () => {
    sessionEpoch += 1;
    activeCloser?.();
    activeCloser = null;
  };

  pi.on("session_start", () => closeActive());
  pi.on("session_tree", () => closeActive());
  pi.on("session_compact", () => closeActive());
  pi.on("session_shutdown", () => closeActive());

  pi.registerCommand("novel", {
    description: "Read local .txt novels with chapter TOC & saved progress: /novel [<path> | list]",
    getArgumentCompletions: (prefix) => buildNovelArgumentCompletions(env, prefix, completionCache),
    handler: async (args: string, ctx: ExtensionContext) => {
      if (ctx.signal?.aborted) return;
      const ui = ctx.ui as NovelUiLike | undefined;
      if (!isInteractiveTuiMode(ctx) || typeof ui?.custom !== "function") {
        ui?.notify?.("/novel requires interactive TUI mode.", "warning");
        return;
      }
      if (opening || activeCloser) return;
      opening = true;
      try {
        await runNovelPanelSession({
          ui,
          args,
          ctx,
          env,
          startEpoch: sessionEpoch,
          getEpoch: () => sessionEpoch,
          setActiveCloser: (closer, expected) => {
            if (expected !== undefined && activeCloser !== expected) return;
            activeCloser = closer;
          },
        });
      } finally {
        opening = false;
      }
    },
  });
}
