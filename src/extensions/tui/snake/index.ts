import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import { resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import { resolvePositiveTerminalRows } from "../../../core/tui/action-hint.js";
import { type SnakeDirection, SnakeGameEngine } from "../../../core/tui/snake/engine.js";
import { computeSnakeBoardSize, renderSnakePanel } from "../../../core/tui/snake/panel-render.js";
import { readSnakeBestScore, saveSnakeBestScore } from "../../../core/tui/snake/store.js";
import type { FooterThemeAdapter } from "../../../core/tui/tui-primitives.js";
import { isInteractiveTuiMode } from "../../session/branch-state.js";

interface SnakeTuiLike {
  requestRender(): void;
  readonly terminal?: { readonly rows?: number; readonly columns?: number };
}

interface SnakeUiLike {
  custom?: <T>(
    factory: (
      tui: SnakeTuiLike,
      theme: FooterThemeAdapter,
      kb: unknown,
      done: (value: T) => void,
    ) => TeaSnakePanel,
  ) => Promise<T | undefined>;
  notify?: (message: string, level?: "info" | "warning" | "error") => void;
}

const CHAR_TO_DIRECTION: Readonly<Record<string, SnakeDirection>> = {
  w: "up",
  W: "up",
  k: "up",
  s: "down",
  S: "down",
  j: "down",
  a: "left",
  A: "left",
  h: "left",
  d: "right",
  D: "right",
  l: "right",
};

const ARROW_KEYS: readonly SnakeDirection[] = ["up", "down", "left", "right"];

function mapInputToDirection(data: string): SnakeDirection | null {
  const mapped = CHAR_TO_DIRECTION[data];
  if (mapped) return mapped;
  for (const dir of ARROW_KEYS) {
    if (matchesKey(data, dir)) return dir;
  }
  return null;
}

function isCloseKey(data: string): boolean {
  return data === "q" || data === "Q" || matchesKey(data, "escape") || matchesKey(data, "ctrl+c");
}

function isRestartKey(data: string, ended: boolean): boolean {
  if (data === "r" || data === "R") return true;
  return ended && (data === "\r" || matchesKey(data, "enter"));
}

function isPauseKey(data: string): boolean {
  return data === " " || data === "p" || data === "P";
}

export class TeaSnakePanel {
  focused = false;
  readonly capturesViewportInput = true;
  readonly engine: SnakeGameEngine;
  private readonly tui: SnakeTuiLike;
  private readonly theme: FooterThemeAdapter;
  private readonly onDone: (finalBestScore: number) => void;
  private readonly onNewBest: (score: number) => void;
  private tickTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(params: {
    readonly bestScore: number;
    readonly tui: SnakeTuiLike;
    readonly theme: FooterThemeAdapter;
    readonly onDone: (finalBestScore: number) => void;
    readonly onNewBest: (score: number) => void;
    readonly rng?: () => number;
  }) {
    const termCols = params.tui.terminal?.columns ?? process.stdout.columns ?? 80;
    const termRows = resolvePositiveTerminalRows(params.tui.terminal?.rows, process.stdout.rows);
    const { boardW, boardH } = computeSnakeBoardSize(termCols, termRows);
    this.engine = new SnakeGameEngine({
      width: boardW,
      height: boardH,
      bestScore: params.bestScore,
      rng: params.rng,
    });
    this.tui = params.tui;
    this.theme = params.theme;
    this.onDone = params.onDone;
    this.onNewBest = params.onNewBest;
  }

  handleInput(data: string): void {
    if (this.closed) return;
    if (isCloseKey(data)) {
      this.close();
      return;
    }
    const status = this.engine.getStatus();
    if (isRestartKey(data, status === "gameover" || status === "won")) {
      this.onNewBest(this.engine.getBestScore());
      this.clearTimer();
      this.engine.reset(true);
      this.ensureTimerRunning();
      this.tui.requestRender();
      return;
    }
    if (isPauseKey(data)) {
      this.engine.togglePause();
      if (this.engine.getStatus() === "running") {
        this.ensureTimerRunning();
      } else {
        this.clearTimer();
        this.onNewBest(this.engine.getBestScore());
      }
      this.tui.requestRender();
      return;
    }
    const dir = mapInputToDirection(data);
    if (dir) {
      this.engine.queueDirection(dir);
      // Do not cancel an already-scheduled tick on directional input (prevents key-repeat freeze).
      this.ensureTimerRunning();
      this.tui.requestRender();
    }
  }

  render(width: number): string[] {
    return renderSnakePanel(this.engine, width, this.theme);
  }

  invalidate(): void {
    // Stateless per-frame rendering.
  }

  forceClose(): void {
    this.close();
  }

  private clearTimer(): void {
    if (this.tickTimer !== null) {
      clearTimeout(this.tickTimer);
      this.tickTimer = null;
    }
  }

  private ensureTimerRunning(): void {
    if (this.closed || this.tickTimer !== null || this.engine.getStatus() !== "running") return;
    const delay = this.engine.getTickIntervalMs();
    this.tickTimer = setTimeout(() => {
      this.tickTimer = null;
      if (this.closed || this.engine.getStatus() !== "running") return;
      const stepRes = this.engine.step();
      if (stepRes.ended) {
        this.onNewBest(this.engine.getBestScore());
      }
      this.tui.requestRender();
      this.ensureTimerRunning();
    }, delay);
    this.tickTimer.unref?.();
  }

  private close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearTimer();
    this.onDone(this.engine.getBestScore());
  }
}

async function runSnakePanelSession(params: {
  readonly ui: SnakeUiLike;
  readonly ctx: ExtensionContext;
  readonly env: NodeJS.ProcessEnv;
  readonly startEpoch: number;
  readonly getEpoch: () => number;
  readonly setActiveCloser: (closer: (() => void) | null, expected?: (() => void) | null) => void;
}): Promise<void> {
  const { ui, ctx, env, startEpoch, getEpoch, setActiveCloser } = params;
  const owned: { close: (() => void) | null } = { close: null };
  const onAbort = () => owned.close?.();
  ctx.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const teaHome = resolveTeaHome(env);
    const initialBest = readSnakeBestScore(teaHome);
    let persistedBest = initialBest;
    let persistQueue: Promise<void> = Promise.resolve();
    const enqueueBestPersist = (score: number) => {
      if (score <= persistedBest) return;
      persistQueue = persistQueue
        .then(async () => {
          if (score <= persistedBest) return;
          const saved = await saveSnakeBestScore(teaHome, score);
          persistedBest = Math.max(persistedBest, saved);
        })
        .catch(() => {});
    };

    if (ctx.signal?.aborted || getEpoch() !== startEpoch) return;
    const finalBest = await ui.custom!<number>((tui, theme, _kb, done) => {
      const panel = new TeaSnakePanel({
        bestScore: initialBest,
        tui,
        theme,
        onDone: done,
        onNewBest: enqueueBestPersist,
      });
      if (getEpoch() !== startEpoch || ctx.signal?.aborted) {
        queueMicrotask(() => panel.forceClose());
        return panel;
      }
      const closer = () => panel.forceClose();
      owned.close = closer;
      setActiveCloser(closer);
      return panel;
    });
    await persistQueue;
    if (typeof finalBest === "number" && finalBest > persistedBest) {
      await saveSnakeBestScore(teaHome, finalBest).catch(() => {});
    }
  } finally {
    ctx.signal?.removeEventListener("abort", onAbort);
    owned.close?.();
    if (owned.close) setActiveCloser(null, owned.close);
  }
}

export function registerSnakeExtension(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  if (typeof pi.registerCommand !== "function") return;
  let activeCloser: (() => void) | null = null;
  let opening = false;
  let sessionEpoch = 0;

  const closeActive = () => {
    sessionEpoch += 1;
    activeCloser?.();
    activeCloser = null;
  };

  pi.on("session_start", () => closeActive());
  pi.on("session_tree", () => closeActive());
  pi.on("session_compact", () => closeActive());
  pi.on("session_shutdown", () => closeActive());

  pi.registerCommand("snake", {
    description: "Play Snake inside an inline TUI panel",
    handler: async (_args, ctx: ExtensionContext) => {
      if (ctx.signal?.aborted) return;
      const ui = ctx.ui as SnakeUiLike | undefined;
      if (!isInteractiveTuiMode(ctx) || typeof ui?.custom !== "function") {
        ui?.notify?.("/snake requires interactive TUI mode.", "warning");
        return;
      }
      if (opening || activeCloser) return;
      opening = true;
      try {
        await runSnakePanelSession({
          ui,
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
