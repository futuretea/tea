import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { isInteractiveTuiMode } from "./session/branch-state.js";
import { resolveMountedAgents } from "../core/agent-cards.js";
import { sanitizeTerminalInlineText } from "../core/guard/terminal-sanitize.js";
import {
  type PendingTeaChangelog,
  type TeaChangelogEntry,
  consumePendingTeaChangelog,
  filterTeaChangelogEntries,
  formatTeaChangelogPlainText,
  readBundledTeaChangelog,
} from "../core/config/changelog/index.js";
import {
  type TeaChangelogPanelAction,
  TeaChangelogPanelState,
  renderTeaChangelogPanel,
  renderTeaStartupChangelogLines,
} from "../core/config/changelog/render.js";
import { resolveEffectiveConfigCached } from "../core/config/config-cache.js";
import { type EffectiveEffectsState, resolveEffectiveEffectsState } from "../core/config/display-config.js";
import { resolveTeaHome } from "../core/config/paths/tea-paths.js";
import {
  type TuiMouseEventLike,
  type TuiMouseResultLike,
  makeCachedLinesComponent,
  resolvePositiveTerminalRows,
} from "../core/tui/action-hint.js";
import { type FooterThemeAdapter, truncateAnsiToWidth } from "../core/tui/tui-primitives.js";
import { WORDMARK_END, WORDMARK_MIN_WIDTH, WordmarkIntro, renderStartupWordmark } from "./tui/terminal-ux/startup-wordmark.js";

export interface StartupHeaderSnapshot {
  readonly version: string;
  readonly cwd: string;
  readonly homeDir?: string;
  readonly agentCount: number;
  readonly enabledGateCount: number;
  readonly frameIndex: number;
  readonly effects?: EffectiveEffectsState;
}

export type TeaChangelogCommandHandler = (ctx: ExtensionContext, query?: string) => boolean;

interface HeaderTuiLike {
  requestRender(): void;
  readonly terminal?: { readonly rows?: number };
}

interface ChangelogUi {
  custom?: <T>(
    factory: (
      tui: HeaderTuiLike,
      theme: FooterThemeAdapter,
      kb: unknown,
      done: (value: T) => void,
    ) => TeaChangelogPanel,
  ) => Promise<T | undefined>;
  notify?: (message: string, level?: "info" | "warning" | "error") => void;
}

let cachedTeaVersion: string | undefined;

function readTeaVersion(): string {
  if (cachedTeaVersion) return cachedTeaVersion;
  try {
    const pkgPath = new URL("../../package.json", import.meta.url);
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.trim()) {
      cachedTeaVersion = parsed.version.trim();
      return cachedTeaVersion;
    }
  } catch (err) {
    void err;
  }
  return "dev";
}

function normalizeHomeDir(homeDir: string): string {
  const trimmed = homeDir.replace(/[\\/]+$/, "");
  if (!trimmed || /^[A-Za-z]:$/.test(trimmed)) return "";
  return trimmed;
}

function shortenCwd(cwd: string, homeDir: string | undefined): string {
  if (!homeDir) return cwd;
  const normalizedHome = normalizeHomeDir(homeDir);
  if (!normalizedHome) return cwd;
  if (cwd === normalizedHome) return "~";
  if (cwd.startsWith(normalizedHome)) {
    const nextChar = cwd[normalizedHome.length];
    if (nextChar === "/" || nextChar === "\\") {
      return `~${cwd.slice(normalizedHome.length)}`;
    }
  }
  return cwd;
}

function formatWorkspaceSummary(snapshot: StartupHeaderSnapshot, theme: FooterThemeAdapter): string {
  const safeCwd = sanitizeTerminalInlineText(shortenCwd(snapshot.cwd, snapshot.homeDir));
  const parts: string[] = [theme.fg("text", safeCwd)];
  if (snapshot.agentCount > 0) {
    parts.push(theme.fg("dim", `${snapshot.agentCount} ${snapshot.agentCount === 1 ? "agent" : "agents"}`));
  }
  if (snapshot.enabledGateCount > 0) {
    parts.push(theme.fg("dim", `${snapshot.enabledGateCount} ${snapshot.enabledGateCount === 1 ? "gate" : "gates"}`));
  }
  return parts.join("  ");
}

export function renderTeaStartupHeaderLines(
  snapshot: StartupHeaderSnapshot,
  width: number,
  theme: FooterThemeAdapter,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const safeVersion = sanitizeTerminalInlineText(snapshot.version) || "dev";
  const versionTag = theme.fg("dim", `v${safeVersion}`);
  const workspaceLine = formatWorkspaceSummary(snapshot, theme);

  const compact = safeWidth < WORDMARK_MIN_WIDTH;
  const [top, bottom] = renderStartupWordmark(theme, compact, snapshot.frameIndex, snapshot.effects);
  if (compact) {
    return [truncateAnsiToWidth(` ${top} ${versionTag}  ${workspaceLine}`, safeWidth)];
  }
  return [
    truncateAnsiToWidth(` ${top} ${versionTag}`, safeWidth),
    truncateAnsiToWidth(` ${bottom} ${workspaceLine}`, safeWidth),
  ];
}

export class TeaChangelogPanel {
  focused = false;
  readonly capturesViewportInput = true;
  readonly state: TeaChangelogPanelState;
  private readonly tui: HeaderTuiLike;
  private readonly theme: FooterThemeAdapter;
  private readonly onDone: (action: TeaChangelogPanelAction) => void;
  private closed = false;

  constructor(
    entries: readonly TeaChangelogEntry[],
    query: string | undefined,
    tui: HeaderTuiLike,
    theme: FooterThemeAdapter,
    onDone: (action: TeaChangelogPanelAction) => void,
  ) {
    this.state = new TeaChangelogPanelState(entries, query);
    this.tui = tui;
    this.theme = theme;
    this.onDone = onDone;
  }

  handleInput(data: string): void {
    if (this.closed) return;
    const action = this.state.handleInput(data);
    if (action) {
      this.closeWith(action);
      return;
    }
    this.tui.requestRender();
  }

  handleMouse(event: TuiMouseEventLike): TuiMouseResultLike | undefined {
    if (this.closed) return undefined;
    if (event.type === "wheel" && event.wheelDelta) {
      if (this.state.scrollBy(event.wheelDelta)) this.tui.requestRender();
      return { handled: true };
    }
    return undefined;
  }

  render(width: number): string[] {
    const terminalRows = resolvePositiveTerminalRows(this.tui.terminal?.rows, process.stdout.rows);
    return renderTeaChangelogPanel(this.state, width, this.theme, { terminalRows });
  }

  invalidate(): void {
    // Stateless per-width rendering; nothing cached.
  }

  forceClose(): void {
    this.closeWith({ kind: "close" });
  }

  private closeWith(action: TeaChangelogPanelAction): void {
    if (this.closed) return;
    this.closed = true;
    this.onDone(action);
  }
}

function collectStartupSnapshot(cwd: string, env: NodeJS.ProcessEnv): Omit<StartupHeaderSnapshot, "frameIndex"> {
  const homeDir = env.HOME || env.USERPROFILE || homedir();
  let agentCount = 0;
  let enabledGateCount = 0;
  let effects: EffectiveEffectsState | undefined;
  try {
    const teaHome = resolveTeaHome(env);
    const { effective } = resolveEffectiveConfigCached(teaHome, cwd, env);
    effects = resolveEffectiveEffectsState(effective.display, env);
    enabledGateCount = effective.gates.filter((g) => g.enabled).length;
    agentCount = resolveMountedAgents(
      effective.mounts.agents ?? [],
      effective.subagents,
      cwd,
      homeDir,
      effective.mounts.packs,
    ).agents.length;
  } catch {
    agentCount = 0;
    enabledGateCount = 0;
  }
  return {
    version: readTeaVersion(),
    cwd,
    homeDir,
    agentCount,
    enabledGateCount,
    effects,
  };
}

function hasSessionMessages(ctx: ExtensionContext): boolean {
  const sm = ctx.sessionManager as
    | { getBranch?: () => ReadonlyArray<{ type?: string }>; getEntries?: () => ReadonlyArray<{ type?: string }> }
    | undefined;
  const entries = sm?.getBranch?.() ?? sm?.getEntries?.() ?? [];
  return entries.some((entry) => entry.type === "message");
}

function readCollapseChangelogSetting(pi: ExtensionAPI): boolean {
  const raw = (pi.getSettings?.() as { collapseChangelog?: unknown } | undefined)?.collapseChangelog;
  return raw === true;
}

async function openTeaChangelogPanel(
  ctx: ExtensionContext,
  query: string | undefined,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return;
  const ui = ctx.ui as ChangelogUi | undefined;
  if (!ui) return;
  const entries = filterTeaChangelogEntries(readBundledTeaChangelog(), query);
  if (!isInteractiveTuiMode(ctx) || typeof ui.custom !== "function") {
    ui.notify?.(formatTeaChangelogPlainText(entries, query), "info");
    return;
  }
  let panelRef: TeaChangelogPanel | null = null;
  const onAbort = () => panelRef?.forceClose();
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    await ui.custom<TeaChangelogPanelAction>((tui, theme, _kb, done) => {
      const panel = new TeaChangelogPanel(entries, query, tui, theme, done);
      panelRef = panel;
      if (signal.aborted) panel.forceClose();
      return panel;
    });
  } finally {
    signal.removeEventListener("abort", onAbort);
    panelRef = null;
  }
}

type StartupNotes = PendingTeaChangelog & { readonly collapsed: boolean };

function canAnimateStartup(ctx: ExtensionContext, freshStart: boolean, effects?: EffectiveEffectsState): boolean {
  // A CLI resume also reports "startup". An empty branch can have a whole conversation on a sibling.
  return freshStart && !!effects?.enabled && !ctx.sessionManager?.getEntries?.().some(entry => entry.type === "message");
}

function createHeaderComponent(
  tui: TUI, theme: FooterThemeAdapter, base: Omit<StartupHeaderSnapshot, "frameIndex">,
  intro: WordmarkIntro | undefined, getNotes: () => StartupNotes | undefined,
) {
  const rows = () => resolvePositiveTerminalRows(tui.terminal?.rows, process.stdout.rows);
  // A changing logo must not reformat the release notes on every frame.
  const notes = makeCachedLinesComponent(width => {
    const pending = getNotes();
    return pending ? renderTeaStartupChangelogLines({ ...pending, width, terminalRows: rows(), theme }) : [];
  }, () => rows() ?? 0);
  // Pi's regular renderer clears scrollback if a changed header is above the viewport.
  const frame = () => tui.mode === "fullscreen" && intro ? intro.frameIndex : WORDMARK_END;
  const repaint = () => tui.requestRender();
  return makeCachedLinesComponent(
    width => {
      if (tui.mode !== "fullscreen") intro?.finish();
      else intro?.start(width < WORDMARK_MIN_WIDTH || base.effects?.mode === "subtle", repaint);
      const lines = renderTeaStartupHeaderLines({ ...base, frameIndex: frame() }, width, theme);
      return getNotes() ? [...lines, ...notes.render(width)] : lines;
    },
    () => getNotes() ? `${frame()}:${rows()}` : frame(),
    () => notes.invalidate(),
  );
}

function installStartupHeader(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  isCurrentEpoch: () => boolean,
  freshStart: boolean,
): WordmarkIntro | undefined {
  if (!isInteractiveTuiMode(ctx) || typeof ctx.ui.setHeader !== "function") return;
  const base = collectStartupSnapshot(ctx.cwd, env);
  const hasHistory = hasSessionMessages(ctx);
  const intro = !hasHistory && canAnimateStartup(ctx, freshStart, base.effects) ? new WordmarkIntro(pi) : undefined;
  let whatsNew: StartupNotes | undefined;
  let disposed = false;
  let refreshHeader: (() => void) | undefined;

  ctx.ui.setHeader((tui, theme) => {
    const comp = createHeaderComponent(tui, theme, base, intro, () => whatsNew);
    refreshHeader = () => {
      comp.invalidate();
      tui.requestRender();
    };
    return {
      ...comp,
      dispose() {
        disposed = true;
        intro?.finish();
        refreshHeader = undefined;
      },
    };
  });

  if (hasHistory) return;
  const teaHome = resolveTeaHome(env);
  void consumePendingTeaChangelog({ teaHome })
    .then((pending) => {
      if (!pending || disposed || !isCurrentEpoch()) return;
      whatsNew = { ...pending, collapsed: readCollapseChangelogSetting(pi) };
      refreshHeader?.();
    })
    .catch(() => undefined);
  return intro;
}

export function registerStartupHeaderExtension(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv = process.env,
): TeaChangelogCommandHandler {
  let sessionEpoch = 0;
  let intro: WordmarkIntro | undefined;
  let activePanelAbort: AbortController | null = null;

  const cancelActivePanel = () => {
    activePanelAbort?.abort();
    activePanelAbort = null;
  };

  pi.on("session_start", ({ reason = "startup" }, ctx) => {
    sessionEpoch += 1;
    const epoch = sessionEpoch;
    cancelActivePanel();
    intro?.finish();
    intro = installStartupHeader(pi, ctx, env, () => sessionEpoch === epoch, reason === "startup" || reason === "new");
  });
  pi.on("session_tree", () => {
    intro?.finish(true);
    cancelActivePanel();
  });
  pi.on("session_shutdown", () => {
    sessionEpoch += 1;
    intro?.finish();
    cancelActivePanel();
  });

  return (ctx, query) => {
    if (!isInteractiveTuiMode(ctx)) return false;
    cancelActivePanel();
    const ac = new AbortController();
    activePanelAbort = ac;
    void openTeaChangelogPanel(ctx, query, ac.signal)
      .catch((err) => {
        const msg = sanitizeTerminalInlineText(err instanceof Error ? err.message : String(err));
        (ctx.ui as ChangelogUi | undefined)?.notify?.(`Failed to open changelog: ${msg}`, "warning");
      })
      .finally(() => {
        if (activePanelAbort === ac) activePanelAbort = null;
      });
    return true;
  };
}
