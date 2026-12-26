import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import {
  REWIND_CHECKPOINT_ENTRY_TYPE,
  REWIND_UNDO_ENTRY_TYPE,
  type RewindCandidate,
} from "../../src/core/tui/rewind/checkpoint-index.js";
import { renderRewindPanel } from "../../src/core/tui/rewind/panel-render.js";
import { RewindPanelState } from "../../src/core/tui/rewind/panel-state.js";
import {
  type FooterThemeAdapter,
  type FooterThemeColor,
  measureVisibleWidth,
} from "../../src/core/tui-footer.js";
import { TeaPromptEditor, registerPromptEditorExtension } from "../../src/extensions/prompt-editor-ext.js";
import { TeaRewindPanel, registerRewindExtension } from "../../src/extensions/tui/rewind-ext.js";
import { renderInVirtualTerminal } from "./virtual-terminal.js";

const COLOR_CODES: Record<FooterThemeColor, string> = {
  accent: "36",
  border: "90",
  borderAccent: "36",
  borderMuted: "90",
  success: "32",
  error: "31",
  warning: "33",
  muted: "37",
  dim: "2",
  text: "0",
};

const ANSI_THEME: FooterThemeAdapter = {
  fg(color, text) {
    return `\x1b[${COLOR_CODES[color] ?? "37"}m${text}\x1b[0m`;
  },
  bold(text) {
    return `\x1b[1m${text}\x1b[0m`;
  },
};

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function initGitRepo(dir: string): void {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  writeFileSync(join(dir, "main.ts"), "export const step = 1;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
}

describe("rewind TUI panel virtual-terminal rendering", () => {
  it.each([60, 80, 100, 120, 160])("fits actions at %i×16 without moving mouse targets on hover", async (cols) => {
    const candidate: RewindCandidate = {
      kind: "turn", id: "u2", turnNumber: 2, displayPrompt: "优化缓存命中率并重构遥测显示模块".repeat(3),
      snapshot: { treeHash: "a".repeat(40), headCommit: null, repoRoot: "/repo" },
      diffStats: { filesChanged: 5, insertions: 120, deletions: 35 }, headChanged: true,
    };
    const terminal = { rows: 16 };
    let outcome: unknown;
    const panel = new TeaRewindPanel(
      { candidates: [candidate], readonlyActive: false, isGitRepo: true },
      { requestRender() {}, terminal }, ANSI_THEME, (result) => { outcome = result; },
    );
    panel.handleInput("1");
    const lines = panel.render(cols);
    expect(lines.length).toBeLessThanOrEqual(12);
    const frame = await renderInVirtualTerminal(lines, { cols, rows: 16 });
    expect(frame.wrappedRows).toEqual([]);
    const text = frame.rows.join("\n");
    expect(text).toContain("HEAD changed");
    expect(text).toContain("5 files");
    expect(text).toContain("› 1  Restore code and conversation");
    expect(text).toContain("files restore unstaged");
    expect(text).toContain("Enter confirm · Esc back");
    const y = frame.rows.findIndex((row) => row.includes("Restore code") && row.includes("3  "));
    expect(y).toBeGreaterThan(0);
    panel.handleMouse({ type: "move", x: 8, y });
    expect(panel.render(cols)[y]).toContain("› 3");
    panel.handleInput("j");
    expect(panel.render(cols)[y + 1]).toContain("› 4");
    terminal.rows = 56;
    expect(panel.render(80).join("\n")).toContain("keep current chat");
    terminal.rows = 16;
    panel.render(cols);
    panel.handleMouse({ type: "click", button: "left", x: 8, y });
    expect(outcome).toMatchObject({ kind: "selected", action: "restore_code" });
  });

  it("renders checkpoint list and action phase with zero wrapped rows at 60/80/120 cols", async () => {
    const candidates: RewindCandidate[] = [
      {
        kind: "undo",
        id: "undo:1",
        displayPrompt: "Restore pre-rewind workspace snapshot (undo last rewind)",
        timestamp: Date.now(),
        snapshot: { treeHash: "b".repeat(40), headCommit: null, repoRoot: "/repo" },
        diffStats: { filesChanged: 2, insertions: 10, deletions: 4 },
      },
      {
        kind: "turn",
        id: "u2",
        userEntryId: "u2",
        turnNumber: 2,
        displayPrompt: "优化缓存命中率并重构遥测显示模块",
        timestamp: Date.now() - 60_000,
        snapshot: { treeHash: "a".repeat(40), headCommit: "1".repeat(40), repoRoot: "/repo" },
        diffStats: { filesChanged: 5, insertions: 120, deletions: 35 },
        headChanged: true,
      },
      {
        kind: "turn",
        id: "u1",
        userEntryId: "u1",
        turnNumber: 1,
        displayPrompt: "Initial exploration",
        timestamp: Date.now() - 120_000,
      },
    ];
    const state = new RewindPanelState({ candidates, readonlyActive: false, isGitRepo: true });

    for (const cols of [60, 80, 120]) {
      const listLines = renderRewindPanel(state, cols, ANSI_THEME);
      expect(listLines.every((l) => measureVisibleWidth(l) <= cols)).toBe(true);
      const listVt = await renderInVirtualTerminal(listLines, { cols, rows: listLines.length + 2 });
      expect(listVt.wrappedRows).toEqual([]);
      expect(listVt.rows.join("\n")).toContain("Rewind · Choose a checkpoint");
    }

    // Pick turn #2 (index 1) -> action phase with HEAD warning
    state.handleInput("2");
    for (const cols of [60, 80, 120]) {
      const actionLines = renderRewindPanel(state, cols, ANSI_THEME);
      expect(actionLines.every((l) => measureVisibleWidth(l) <= cols)).toBe(true);
      const actionVt = await renderInVirtualTerminal(actionLines, { cols, rows: actionLines.length + 2 });
      expect(actionVt.wrappedRows).toEqual([]);
      expect(actionVt.rows.join("\n")).toContain("Restore code and conversation");
      expect(actionVt.rows.join("\n")).toContain("HEAD changed");
    }

    const tiny = renderRewindPanel(state, 24, ANSI_THEME);
    expect(tiny.every((l) => measureVisibleWidth(l) <= 24)).toBe(true);

    // Skips disabled actions on arrow navigation and hides Enter confirm when no action is enabled (readonly undo)
    const readonlyState = new RewindPanelState({ candidates, readonlyActive: true, isGitRepo: true });
    readonlyState.handleInput("2"); // turn #2 under readonly: actions 0 & 2 disabled, 1 & 3 enabled
    expect(readonlyState.snapshot.actions[readonlyState.snapshot.actionIndex]?.enabled).toBe(true);
    const blocked = renderRewindPanel(readonlyState, 60, ANSI_THEME, { terminalRows: 16 });
    expect(blocked.length).toBeLessThanOrEqual(12);
    expect(blocked.join("\n")).toContain("Read-only");
    expect(blocked.join("\n")).toContain("› 2");
    const firstEnabled = readonlyState.snapshot.actionIndex;
    readonlyState.handleInput("\x1b[B"); // Down skips disabled action -> lands on next enabled action
    expect(readonlyState.snapshot.actions[readonlyState.snapshot.actionIndex]?.enabled).toBe(true);
    expect(readonlyState.snapshot.actionIndex).not.toBe(firstEnabled);

    const readonlyUndoState = new RewindPanelState({ candidates: [candidates[0]!], readonlyActive: true, isGitRepo: true });
    readonlyUndoState.handleInput("\r");
    const smallUndo = renderRewindPanel(readonlyUndoState, 60, ANSI_THEME, { terminalRows: 12 }).join("\n");
    expect(smallUndo).toContain("Read-only: file restore disabled");
    expect(smallUndo).toContain("Restore pre-rewind code");
    expect(smallUndo).not.toContain("Enter");
    const undoRendered = renderRewindPanel(readonlyUndoState, 80, ANSI_THEME).join("\n");
    expect(undoRendered).not.toContain("Enter confirm");
    expect(undoRendered).toContain("Esc");
  });
});

describe("TeaPromptEditor double-Esc /rewind trigger", () => {
  it("invokes /rewind on fast double-Esc when idle and empty, and ignores slow/busy/non-empty Esc", () => {
    let clock = 1000;
    let idle = true;
    const submitted: string[] = [];
    const escCalls: number[] = [];

    const editor = new TeaPromptEditor(
      { requestRender: () => {} } as never,
      { borderColor: (s: string) => s, selectList: {} } as never,
      { matches: (data: string, action: string) => action === "app.interrupt" && data === "\x1b" } as never,
      () => ANSI_THEME,
      undefined,
      undefined,
      { isIdle: () => idle, now: () => clock },
    );
    editor.onSubmit = (text) => submitted.push(text);
    editor.onEscape = () => escCalls.push(clock);

    // 1st Esc forwards to Pi (e.g. bash mode exit), 2nd Esc within 500ms opens /rewind and does NOT forward 2nd Esc
    editor.handleInput("\x1b");
    clock += 200;
    editor.handleInput("\x1b");
    expect(submitted).toEqual(["/rewind"]);
    expect(escCalls).toEqual([1000]);

    // Slow double-Esc (>500ms) does not trigger /rewind
    clock += 1000;
    editor.handleInput("\x1b");
    clock += 600;
    editor.handleInput("\x1b");
    expect(submitted).toEqual(["/rewind"]);

    // While busy (streaming), double-Esc forwards both Escs to Pi and does not trigger /rewind
    idle = false;
    clock += 100;
    editor.handleInput("\x1b");
    clock += 100;
    editor.handleInput("\x1b");
    expect(submitted).toEqual(["/rewind"]);

    // When a ghost suggestion is visible on an empty editor, first Esc dismisses suggestion and resets double-Esc timer
    idle = true;
    let visibleSuggestion: string | undefined = "Run tests next";
    const editorWithSug = new TeaPromptEditor(
      { requestRender: () => {} } as never,
      { borderColor: (s: string) => s, selectList: {} } as never,
      { matches: (data: string, action: string) => action === "app.interrupt" && data === "\x1b" } as never,
      () => ANSI_THEME,
      undefined,
      { getVisibleSuggestion: () => visibleSuggestion, dismiss: () => { visibleSuggestion = undefined; } },
      { isIdle: () => idle, now: () => clock },
    );
    editorWithSug.onSubmit = (text) => submitted.push(text);
    clock += 1000;
    editorWithSug.handleInput("\x1b"); // dismisses suggestion
    expect(visibleSuggestion).toBeUndefined();
    clock += 100;
    editorWithSug.handleInput("\x1b"); // treated as 1st Esc on empty editor -> must NOT open /rewind
    expect(submitted).toEqual(["/rewind"]);
    clock += 100;
    editorWithSug.handleInput("\x1b"); // 2nd Esc after suggestion was dismissed -> opens /rewind
    expect(submitted).toEqual(["/rewind", "/rewind"]);
  });

  it("suppresses double-Esc when ctx.isIdle() is false (compaction) or while user !bash is running", () => {
    const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const pi = {
      on(event: string, fn: (...args: unknown[]) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      registerCommand() {},
    } as unknown as ExtensionAPI;
    registerPromptEditorExtension(pi);

    let ctxIdle = true;
    const entries: unknown[] = [];
    let installedEditor: TeaPromptEditor | undefined;
    const ctx = {
      hasUI: true,
      mode: "tui",
      isIdle: () => ctxIdle,
      sessionManager: { getEntries: () => entries },
      ui: {
        theme: ANSI_THEME,
        setWidget: () => {},
        setEditorComponent: (factory: (...args: unknown[]) => unknown) => {
          installedEditor = factory(
            { requestRender: () => {} },
            { borderColor: (s: string) => s, selectList: {} },
            { matches: (data: string, action: string) => action === "app.interrupt" && data === "\x1b" },
          ) as TeaPromptEditor;
        },
      },
    } as unknown as ExtensionContext;

    for (const fn of handlers.get("session_start") ?? []) fn({}, ctx);
    expect(installedEditor).toBeDefined();
    const submitted: string[] = [];
    installedEditor!.onSubmit = (text) => submitted.push(text);

    // 1) Compaction/preflight (ctx.isIdle() === false) suppresses double-Esc
    ctxIdle = false;
    installedEditor!.handleInput("\x1b");
    installedEditor!.handleInput("\x1b");
    expect(submitted).toEqual([]);

    // 2) Running !bash suppresses double-Esc until bashExecution entry is appended
    ctxIdle = true;
    for (const fn of handlers.get("user_bash") ?? []) fn({ command: "sleep 10" }, ctx);
    installedEditor!.handleInput("\x1b");
    installedEditor!.handleInput("\x1b");
    expect(submitted).toEqual([]);

    // Once bash finishes and appends its entry, double-Esc works again
    entries.push({ type: "message", message: { role: "bashExecution" } });
    installedEditor!.handleInput("\x1b");
    installedEditor!.handleInput("\x1b");
    expect(submitted).toEqual(["/rewind"]);
  });
});

describe("registerRewindExtension end-to-end command and checkpoint lifecycle", () => {
  function setupRewindHarness(cwd: string, teaHome: string) {
    const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const appended: Array<{ customType: string; data: unknown }> = [];
    const branchEntries: Array<Record<string, unknown>> = [];
    let rewindCmd: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> } | undefined;

    const pi = {
      on(event: string, fn: (...args: unknown[]) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      appendEntry(customType: string, data: unknown) {
        appended.push({ customType, data });
      },
      registerCommand(name: string, def: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }) {
        if (name === "rewind") rewindCmd = def;
      },
    } as unknown as ExtensionAPI;

    registerRewindExtension(pi, { ...process.env, TEA_HOME: teaHome });

    const baseCtx = {
      cwd,
      hasUI: true,
      mode: "tui",
      isIdle: () => true,
      sessionManager: {
        getBranch: () => branchEntries,
        getEntries: () => [
          ...branchEntries,
          ...appended.map((item, idx) => ({ id: `c${idx}`, type: "custom", customType: item.customType, data: item.data })),
        ],
      },
    } as unknown as ExtensionContext;

    const emit = async (event: string, payload: Record<string, unknown> = {}) => {
      const results: unknown[] = [];
      for (const fn of handlers.get(event) ?? []) results.push(await fn(payload, baseCtx));
      return results;
    };

    const recordTurn = async (id: string, userEntry: Record<string, unknown>, extraBefore: Record<string, unknown>[] = []) => {
      const beforeResults = await emit("before_agent_start");
      branchEntries.push(...extraBefore, { id, type: "message", message: userEntry });
      await emit("message_start", { message: { role: "assistant" } });
      return beforeResults;
    };

    return { handlers, appended, branchEntries, baseCtx, emit, recordTurn, runRewind: (ctx: ExtensionCommandContext) => rewindCmd!.handler("", ctx) };
  }

  it("captures checkpoints on before_agent_start, opens inline panel, and runs navigateTree before restoring files", async () => {
    const repo = makeTempDir("tea-rewind-ext-repo-");
    const teaHome = makeTempDir("tea-rewind-ext-home-");
    initGitRepo(repo);
    const h = setupRewindHarness(repo, teaHome);

    // Simulate turn 1: before_agent_start captures pre-turn snapshot, never returns systemPrompt
    const beforeResults = await h.recordTurn("user-1", {
      role: "user",
      content: `<skill name="debug" location="/tmp/SKILL.md">\ninstructions\n</skill>\n\nfix main.ts`,
      timestamp: Date.now(),
    });
    expect(beforeResults.every((r) => r === undefined)).toBe(true);
    expect(h.appended.some((e) => e.customType === REWIND_CHECKPOINT_ENTRY_TYPE)).toBe(true);

    // Mutate workspace during turn 1
    writeFileSync(join(repo, "main.ts"), "export const step = 2;\n", "utf8");

    // 1) If navigateTree is cancelled, workspace files MUST stay untouched
    await h.runRewind({
      ...h.baseCtx,
      navigateTree: async () => ({ cancelled: true }),
      ui: {
        notify: () => {},
        getEditorText: () => "",
        setEditorText: () => {},
        custom: async (factory: (...args: unknown[]) => unknown) =>
          await new Promise((resolve) => {
            const panel = factory({ requestRender: () => {} }, ANSI_THEME, {}, resolve) as TeaRewindPanel;
            panel.handleInput("1"); // pick turn 1
            panel.handleInput("1"); // restore code and conversation
          }),
      },
    } as unknown as ExtensionCommandContext);
    expect(readFileSync(join(repo, "main.ts"), "utf8")).toBe("export const step = 2;\n");

    // 2) When navigateTree succeeds, files are restored, undo snapshot is appended, and <skill> editor text is normalized
    let editorText = `<skill name="debug" location="/tmp/SKILL.md">\ninstructions\n</skill>\n\nfix main.ts`;
    let capturedOpts: unknown = "unset";
    let capturedPanel: TeaRewindPanel | undefined;
    const notifications: string[] = [];
    await h.runRewind({
      ...h.baseCtx,
      navigateTree: async () => ({ cancelled: false }),
      ui: {
        notify: (msg: string) => notifications.push(msg),
        getEditorText: () => editorText,
        setEditorText: (t: string) => { editorText = t; },
        custom: async (factory: (...args: unknown[]) => unknown, opts?: unknown) => {
          capturedOpts = opts;
          return await new Promise((resolve) => {
            const panel = factory({ requestRender: () => {} }, ANSI_THEME, {}, resolve) as TeaRewindPanel;
            capturedPanel = panel;
            panel.handleInput("1"); // pick turn 1
            panel.handleInput("1"); // restore code and conversation
          });
        },
      },
    } as unknown as ExtensionCommandContext);

    expect(capturedOpts).toBeUndefined(); // inline panel, NOT overlay: true
    expect(capturedPanel?.capturesViewportInput).toBe(true);
    expect(readFileSync(join(repo, "main.ts"), "utf8")).toBe("export const step = 1;\n");
    expect(editorText).toBe("/skill:debug fix main.ts");
    expect(h.appended.some((e) => e.customType === REWIND_UNDO_ENTRY_TYPE)).toBe(true);
    expect(notifications.some((n) => n.includes("Restored 1 file(s)"))).toBe(true);
  });

  it("preserves TUI /skill: turn labels and restores /skill: composer text for both args and argless turns", async () => {
    const repo = makeTempDir("tea-rewind-skill-repo-");
    const teaHome = makeTempDir("tea-rewind-skill-home-");
    initGitRepo(repo);
    const h = setupRewindHarness(repo, teaHome);

    await h.recordTurn(
      "u1",
      { role: "user", content: "fix main.ts", timestamp: 1000 },
      [{ id: "th1", type: "custom", customType: "tea-turn-header", data: { text: "fix main.ts", displayText: "/skill:debug fix main.ts", skillName: "debug" } }],
    );
    await h.recordTurn(
      "u2",
      { role: "user", content: "Use skill: review-code", timestamp: 2000 },
      [{ id: "th2", type: "custom", customType: "tea-turn-header", data: { text: "Use skill: review-code", displayText: "/skill:review-code", skillName: "review-code" } }],
    );

    // 1) Argless /skill:review-code (candidate #1, newest-first)
    let editorText = "Use skill: review-code";
    let renderedLabels: string[] = [];
    await h.runRewind({
      ...h.baseCtx,
      navigateTree: async () => ({ cancelled: false }),
      ui: {
        notify: () => {},
        getEditorText: () => editorText,
        setEditorText: (t: string) => { editorText = t; },
        custom: async (factory: (...args: unknown[]) => unknown) =>
          await new Promise((resolve) => {
            const panel = factory({ requestRender: () => {} }, ANSI_THEME, {}, resolve) as TeaRewindPanel;
            renderedLabels = panel.state.snapshot.candidates.map((c) => c.displayPrompt);
            panel.handleInput("1"); // u2
            panel.handleInput("2"); // restore_conversation
          }),
      },
    } as unknown as ExtensionCommandContext);
    expect(renderedLabels).toEqual(["/skill:review-code", "/skill:debug fix main.ts"]);
    expect(editorText).toBe("/skill:review-code");

    // 2) /skill:debug with args (candidate #2)
    editorText = "fix main.ts";
    await h.runRewind({
      ...h.baseCtx,
      navigateTree: async () => ({ cancelled: false }),
      ui: {
        notify: () => {},
        getEditorText: () => editorText,
        setEditorText: (t: string) => { editorText = t; },
        custom: async (factory: (...args: unknown[]) => unknown) =>
          await new Promise((resolve) => {
            const panel = factory({ requestRender: () => {} }, ANSI_THEME, {}, resolve) as TeaRewindPanel;
            panel.handleInput("2"); // u1
            panel.handleInput("2"); // restore_conversation
          }),
      },
    } as unknown as ExtensionCommandContext);
    expect(editorText).toBe("/skill:debug fix main.ts");
  });

  it("blocks file restoration under session /readonly and config guardrails.readonly", async () => {
    for (const mode of ["session", "config"] as const) {
      const repo = makeTempDir(`tea-rewind-ro-${mode}-repo-`);
      const teaHome = makeTempDir(`tea-rewind-ro-${mode}-home-`);
      initGitRepo(repo);
      if (mode === "config") {
        mkdirSync(teaHome, { recursive: true });
        writeFileSync(join(teaHome, "tea.config.json"), JSON.stringify({ guardrails: { readonly: true } }), "utf8");
      }
      const h = setupRewindHarness(repo, teaHome);
      await h.recordTurn("u1", { role: "user", content: "edit main.ts", timestamp: 1000 });
      if (mode === "session") {
        h.branchEntries.push({ id: "ro1", type: "custom", customType: "tea-readonly-mode", data: { enabled: true } });
      }
      writeFileSync(join(repo, "main.ts"), "export const step = 99;\n", "utf8");

      const notifications: string[] = [];
      let readonlyFlag = false;
      let codeActionEnabled = true;
      await h.runRewind({
        ...h.baseCtx,
        navigateTree: async () => ({ cancelled: false }),
        ui: {
          notify: (msg: string) => notifications.push(msg),
          getEditorText: () => "",
          setEditorText: () => {},
          custom: async (factory: (...args: unknown[]) => unknown) =>
            await new Promise((resolve) => {
              const panel = factory({ requestRender: () => {} }, ANSI_THEME, {}, resolve) as TeaRewindPanel;
              readonlyFlag = panel.state.snapshot.readonlyActive;
              panel.handleInput("1"); // pick u1
              codeActionEnabled = panel.state.snapshot.actions[0]?.enabled ?? true;
              // Force-return a restore_code outcome to verify applyRewindSelection defense-in-depth too
              resolve({ kind: "selected", candidate: panel.state.snapshot.candidates[0], action: "restore_code" });
            }),
        },
      } as unknown as ExtensionCommandContext);

      expect(readonlyFlag).toBe(true);
      expect(codeActionEnabled).toBe(false);
      expect(readFileSync(join(repo, "main.ts"), "utf8")).toBe("export const step = 99;\n");
      expect(notifications.some((n) => n.includes("read-only"))).toBe(true);
    }
  });

  it("rejects non-TUI mode and busy turns before mounting ctx.ui.custom, and degrades outside Git repos", async () => {
    const nonGit = makeTempDir("tea-rewind-nongit-");
    const teaHome = makeTempDir("tea-rewind-nongit-home-");
    writeFileSync(join(nonGit, "note.txt"), "stay\n", "utf8");
    const h = setupRewindHarness(nonGit, teaHome);
    await h.recordTurn("u1", { role: "user", content: "chat only", timestamp: 1000 });

    let customCalled = 0;
    const warnings: string[] = [];
    // 1) Non-TUI mode
    await h.runRewind({
      ...h.baseCtx,
      mode: "print",
      hasUI: false,
      ui: { notify: (m: string) => warnings.push(m), custom: async () => { customCalled += 1; } },
    } as unknown as ExtensionCommandContext);
    // 2) Busy turn
    await h.runRewind({
      ...h.baseCtx,
      isIdle: () => false,
      ui: { notify: (m: string) => warnings.push(m), custom: async () => { customCalled += 1; } },
    } as unknown as ExtensionCommandContext);
    expect(customCalled).toBe(0);
    expect(warnings.some((m) => m.includes("interactive TUI"))).toBe(true);
    expect(warnings.some((m) => m.includes("current response to finish"))).toBe(true);

    // 3) Non-Git repo degrades cleanly to conversation-only rewind
    let isGitRepoFlag = true;
    const navCalls: Array<{ id: string; opts: unknown }> = [];
    await h.runRewind({
      ...h.baseCtx,
      navigateTree: async (id: string, opts?: unknown) => { navCalls.push({ id, opts }); return { cancelled: false }; },
      ui: {
        notify: () => {},
        getEditorText: () => "",
        setEditorText: () => {},
        custom: async (factory: (...args: unknown[]) => unknown) =>
          await new Promise((resolve) => {
            const panel = factory({ requestRender: () => {} }, ANSI_THEME, {}, resolve) as TeaRewindPanel;
            isGitRepoFlag = panel.state.snapshot.isGitRepo;
            panel.handleInput("1");
            panel.handleInput("2"); // restore_conversation
          }),
      },
    } as unknown as ExtensionCommandContext);
    expect(isGitRepoFlag).toBe(false);
    expect(navCalls).toEqual([{ id: "u1", opts: { summarize: false } }]);
    expect(readFileSync(join(nonGit, "note.txt"), "utf8")).toBe("stay\n");
  });

  it("executes restore_conversation, restore_code + undo, summarize, and aborts open panel on session_tree/session_shutdown", async () => {
    const repo = makeTempDir("tea-rewind-actions-repo-");
    const teaHome = makeTempDir("tea-rewind-actions-home-");
    initGitRepo(repo);
    const h = setupRewindHarness(repo, teaHome);

    await h.recordTurn("u1", { role: "user", content: "first edit", timestamp: 1000 });
    writeFileSync(join(repo, "main.ts"), "export const step = 2;\n", "utf8");

    const navCalls: Array<{ id: string; opts: unknown }> = [];
    const runAction = async (key1: string, key2: string) => {
      await h.runRewind({
        ...h.baseCtx,
        navigateTree: async (id: string, opts?: unknown) => { navCalls.push({ id, opts }); return { cancelled: false }; },
        ui: {
          notify: () => {},
          getEditorText: () => "",
          setEditorText: () => {},
          custom: async (factory: (...args: unknown[]) => unknown) =>
            await new Promise((resolve) => {
              const panel = factory({ requestRender: () => {} }, ANSI_THEME, {}, resolve) as TeaRewindPanel;
              panel.handleInput(key1);
              if (key2) panel.handleInput(key2);
            }),
        },
      } as unknown as ExtensionCommandContext);
    };

    // 1) restore_conversation: navigates without touching workspace files
    await runAction("1", "2");
    expect(navCalls.at(-1)).toEqual({ id: "u1", opts: { summarize: false } });
    expect(readFileSync(join(repo, "main.ts"), "utf8")).toBe("export const step = 2;\n");

    // 2) summarize: passes summarize: true without touching workspace files
    await runAction("1", "4");
    expect(navCalls.at(-1)).toEqual({ id: "u1", opts: { summarize: true } });
    expect(readFileSync(join(repo, "main.ts"), "utf8")).toBe("export const step = 2;\n");

    // 3) restore_code: restores file without calling navigateTree, then undo restores step = 2
    const navCountBeforeCode = navCalls.length;
    await runAction("1", "3");
    expect(navCalls.length).toBe(navCountBeforeCode);
    expect(readFileSync(join(repo, "main.ts"), "utf8")).toBe("export const step = 1;\n");
    expect(h.appended.some((e) => e.customType === REWIND_UNDO_ENTRY_TYPE)).toBe(true);

    // Undo candidate is now index 1; pressing "1" selects undo, pressing "3" (or Enter) executes restore_code
    await runAction("1", "\r");
    expect(navCalls.length).toBe(navCountBeforeCode);
    expect(readFileSync(join(repo, "main.ts"), "utf8")).toBe("export const step = 2;\n");

    // 4) session_tree and session_shutdown abort an open panel without applying selection
    for (const lifecycleEvent of ["session_tree", "session_shutdown"] as const) {
      let abortedOutcome: unknown;
      const navCountBefore = navCalls.length;
      const runPromise = h.runRewind({
        ...h.baseCtx,
        navigateTree: async (id: string, opts?: unknown) => { navCalls.push({ id, opts }); return { cancelled: false }; },
        ui: {
          notify: () => {},
          getEditorText: () => "",
          setEditorText: () => {},
          custom: async (factory: (...args: unknown[]) => unknown) =>
            await new Promise((resolve) => {
              factory({ requestRender: () => {} }, ANSI_THEME, {}, (res: unknown) => {
                abortedOutcome = res;
                resolve(res);
              });
              queueMicrotask(() => { void h.emit(lifecycleEvent); });
            }),
        },
      } as unknown as ExtensionCommandContext);
      await runPromise;
      expect(abortedOutcome).toEqual({ kind: "aborted" });
      expect(navCalls.length).toBe(navCountBefore);
    }
  });

  it("keeps before_agent_start non-blocking, barriers on tool_call, and drops stale captures on session_tree", async () => {
    const repo = makeTempDir("tea-rewind-async-repo-");
    const teaHome = makeTempDir("tea-rewind-async-home-");
    initGitRepo(repo);
    const h = setupRewindHarness(repo, teaHome);

    // 1) before_agent_start MUST return synchronously (not a Promise) so prompt rendering never blocks
    const beforeHandlers = h.handlers.get("before_agent_start") ?? [];
    expect(beforeHandlers).toHaveLength(1);
    const syncReturn = beforeHandlers[0]!({}, h.baseCtx);
    expect(syncReturn).toBeUndefined();

    // 2) Even if tool_call fires immediately before message_start(assistant), it barriers on the capture
    // and binds the checkpoint before the tool runs.
    h.branchEntries.push({ id: "u-tool", type: "message", message: { role: "user", content: "edit file", timestamp: 1000 } });
    await h.emit("tool_call", { toolName: "edit" });
    expect(h.appended.filter((e) => e.customType === REWIND_CHECKPOINT_ENTRY_TYPE)).toHaveLength(1);
    // Calling message_start/turn_end/agent_end afterwards must not duplicate the checkpoint
    await h.emit("message_start", { message: { role: "assistant" } });
    await h.emit("turn_end");
    await h.emit("agent_end");
    expect(h.appended.filter((e) => e.customType === REWIND_CHECKPOINT_ENTRY_TYPE)).toHaveLength(1);

    // 3) Parallel barriers (message_start + concurrent tool_call) on one in-flight capture emit exactly 1 checkpoint
    beforeHandlers[0]!({}, h.baseCtx);
    h.branchEntries.push({ id: "u-parallel", type: "message", message: { role: "user", content: "parallel", timestamp: 1500 } });
    await Promise.all([
      h.emit("message_start", { message: { role: "assistant" } }),
      h.emit("tool_call", { toolName: "edit" }),
      h.emit("tool_call", { toolName: "write" }),
    ]);
    expect(h.appended.filter((e) => e.customType === REWIND_CHECKPOINT_ENTRY_TYPE)).toHaveLength(2);

    // 4) Switching session_tree while a capture & barrier are in flight discards the stale capture
    // and never steals a subsequent turn's snapshot
    beforeHandlers[0]!({}, h.baseCtx);
    const staleBarrier = h.emit("tool_call", { toolName: "edit" });
    await h.emit("session_tree");
    // Start a fresh turn on the new branch before staleBarrier finishes
    beforeHandlers[0]!({}, h.baseCtx);
    await staleBarrier;
    h.branchEntries.push({ id: "u-new-branch", type: "message", message: { role: "user", content: "new branch", timestamp: 2000 } });
    await h.emit("agent_end");
    const checkpointsAfterBranch = h.appended.filter((e) => e.customType === REWIND_CHECKPOINT_ENTRY_TYPE);
    expect(checkpointsAfterBranch).toHaveLength(3);
    expect((checkpointsAfterBranch.at(-1)?.data as { userEntryId?: string }).userEntryId).toBe("u-new-branch");

    // 5) Custom-triggered or aborted turn must NEVER bind a post-mutation snapshot onto an earlier unbound user turn
    h.branchEntries.push({ id: "u-unbound", type: "message", message: { role: "user", content: "unbound turn", timestamp: 3000 } });
    writeFileSync(join(repo, "main.ts"), "export const step = 777;\n", "utf8");
    // before_agent_start runs for a custom-triggered turn (no new role:"user" entry is appended)
    beforeHandlers[0]!({}, h.baseCtx);
    await h.emit("message_start", { message: { role: "assistant" } });
    await h.emit("tool_call", { toolName: "read" });
    await h.emit("agent_end");
    const finalCheckpoints = h.appended.filter((e) => e.customType === REWIND_CHECKPOINT_ENTRY_TYPE);
    expect(finalCheckpoints).toHaveLength(3);
    expect(finalCheckpoints.some((e) => (e.data as { userEntryId?: string }).userEntryId === "u-unbound")).toBe(false);
  });

  it("blocks code restoration during Plan mode planning/reviewing, re-enables in executing, and sanitizes skippedProtected notifications", async () => {
    const repo = makeTempDir("tea-rewind-plan-repo-");
    const teaHome = makeTempDir("tea-rewind-plan-home-");
    initGitRepo(repo);
    const h = setupRewindHarness(repo, teaHome);

    await h.recordTurn("u-plan", { role: "user", content: "edit main", timestamp: Date.now() });
    writeFileSync(join(repo, "main.ts"), "export const step = 99;\n", "utf8");

    // 1) Under tea-plan-state planning & reviewing: readonlyActive is true, code actions disabled,
    // and even a forced restore_code outcome is refused by defense-in-depth applyRewindSelection
    for (const phase of ["planning", "reviewing"] as const) {
      h.branchEntries.push({
        id: `plan-${phase}`,
        type: "custom",
        customType: "tea-plan-state",
        data: { phase, planId: "20261222-test-plan", revision: 1 },
      });
      const notices: string[] = [];
      let sawReadonly = false;
      let codeActionsDisabled = false;
      let convActionEnabled = false;
      await h.runRewind({
        ...h.baseCtx,
        navigateTree: async () => ({ cancelled: false }),
        ui: {
          notify: (msg: string) => notices.push(msg),
          getEditorText: () => "",
          setEditorText: () => {},
          custom: async (factory: (...args: unknown[]) => unknown) =>
            await new Promise((resolve) => {
              const panel = factory({ requestRender: () => {} }, ANSI_THEME, {}, () => {}) as TeaRewindPanel;
              sawReadonly = panel.state.snapshot.readonlyActive;
              panel.handleInput("1");
              codeActionsDisabled =
                panel.state.snapshot.actions[0]?.enabled === false &&
                panel.state.snapshot.actions[2]?.enabled === false;
              convActionEnabled = panel.state.snapshot.actions[1]?.enabled === true;
              // Force a restore_code selection directly to test defense-in-depth guard
              resolve({ kind: "selected", candidate: panel.state.snapshot.candidates[0], action: "restore_code" });
            }),
        },
      } as unknown as ExtensionCommandContext);
      expect(sawReadonly).toBe(true);
      expect(codeActionsDisabled).toBe(true);
      expect(convActionEnabled).toBe(true);
      expect(notices.some((n) => n.includes("Code restoration is unavailable"))).toBe(true);
      expect(readFileSync(join(repo, "main.ts"), "utf8")).toBe("export const step = 99;\n");
    }

    // 2) Transitioning plan phase to executing re-enables code restoration
    h.branchEntries.push({
      id: "plan-exec",
      type: "custom",
      customType: "tea-plan-state",
      data: { phase: "executing", planId: "20261222-test-plan", revision: 1, approvedRevision: 1 },
    });
    await h.runRewind({
      ...h.baseCtx,
      navigateTree: async () => ({ cancelled: false }),
      ui: {
        notify: () => {},
        getEditorText: () => "",
        setEditorText: () => {},
        custom: async (factory: (...args: unknown[]) => unknown) =>
          await new Promise((resolve) => {
            const panel = factory({ requestRender: () => {} }, ANSI_THEME, {}, resolve) as TeaRewindPanel;
            expect(panel.state.snapshot.readonlyActive).toBe(false);
            panel.handleInput("1");
            panel.handleInput("3"); // restore_code
          }),
      },
    } as unknown as ExtensionCommandContext);
    expect(readFileSync(join(repo, "main.ts"), "utf8")).toBe("export const step = 1;\n");

    // 3) Skipped protected paths containing terminal escape/BiDi characters are sanitized before ctx.ui.notify
    const evilFileName = "secret\x1b]0;pwn\x07\u202e.env";
    writeFileSync(join(repo, evilFileName), "v1\n", "utf8");
    await h.recordTurn("u-evil", { role: "user", content: "touch evil", timestamp: Date.now() + 1 });
    writeFileSync(join(repo, evilFileName), "v2\n", "utf8");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({ guardrails: { protectedPaths: [{ glob: "*.env", reason: "secret" }] } }),
      "utf8",
    );
    const skipNotices: string[] = [];
    await h.runRewind({
      ...h.baseCtx,
      navigateTree: async () => ({ cancelled: false }),
      ui: {
        notify: (msg: string) => skipNotices.push(msg),
        getEditorText: () => "",
        setEditorText: () => {},
        custom: async (factory: (...args: unknown[]) => unknown) =>
          await new Promise((resolve) => {
            const panel = factory({ requestRender: () => {} }, ANSI_THEME, {}, resolve) as TeaRewindPanel;
            const evilIdx = panel.state.snapshot.candidates.findIndex((c) => c.userEntryId === "u-evil");
            expect(evilIdx).toBeGreaterThanOrEqual(0);
            panel.handleInput(String(evilIdx + 1));
            panel.handleInput("3"); // restore_code
          }),
      },
    } as unknown as ExtensionCommandContext);
    const skipMsg = skipNotices.find((n) => n.includes("Skipped protected path(s):"));
    expect(skipMsg).toBeDefined();
    expect(skipMsg).not.toContain("\x1b]");
    expect(skipMsg).not.toMatch(/[\u202a-\u202e]/);
  });

  it("scales rewind checkpoint list with terminal height and preserves Esc on narrow 44-col panes", () => {
    const candidates: RewindCandidate[] = Array.from({ length: 24 }, (_, i) => ({
      kind: "turn",
      id: `u${i + 1}`,
      userEntryId: `u${i + 1}`,
      turnNumber: i + 1,
      displayPrompt: `Checkpoint turn ${i + 1}`,
      timestamp: Date.now() - i * 60_000,
    }));
    const state = new RewindPanelState({ candidates, readonlyActive: false, isGitRepo: true });

    const tallLines = renderRewindPanel(state, 80, ANSI_THEME, { terminalRows: 56 });
    const shortLines = renderRewindPanel(state, 80, ANSI_THEME, { terminalRows: 14 });
    expect(tallLines.length).toBeGreaterThan(18);
    expect(shortLines.length).toBeLessThanOrEqual(12);

    const narrowList = renderRewindPanel(state, 44, ANSI_THEME, { terminalRows: 24 });
    expect(narrowList.every((l) => measureVisibleWidth(l) <= 44)).toBe(true);
    expect(narrowList.at(-2) ?? "").toContain("Esc");
    expect(narrowList.at(-2) ?? "").toContain("cancel");
  });

  it("supports PageDown/Home/End, action-phase 'b' back, wheel scrolling, and left-click checkpoint/action selection", () => {
    const candidates: RewindCandidate[] = Array.from({ length: 12 }, (_, i) => ({
      kind: "turn",
      id: `u${i + 1}`,
      userEntryId: `u${i + 1}`,
      turnNumber: i + 1,
      displayPrompt: `Checkpoint turn ${i + 1}`,
      timestamp: Date.now() - i * 60_000,
    }));
    let outcome: unknown = null;
    const panel = new TeaRewindPanel(
      { candidates, readonlyActive: false, isGitRepo: true },
      { requestRender: () => {}, terminal: { rows: 24 } },
      ANSI_THEME,
      (res) => { outcome = res; },
    );

    panel.render(80);
    panel.handleInput("G");
    expect(panel.state.snapshot.checkpointIndex).toBe(11);
    panel.handleInput("g");
    expect(panel.state.snapshot.checkpointIndex).toBe(0);
    expect(panel.handleMouse({ type: "wheel", wheelDelta: 1 })).toEqual({ handled: true });
    expect(panel.state.snapshot.checkpointIndex).toBe(1);

    // Hover moves › cursor to checkpoint #3 without jumping viewport, then click enters action phase
    const listLines = panel.render(80);
    const row1 = listLines.findIndex((l) => l.includes("Checkpoint turn 1"));
    const row3 = listLines.findIndex((l) => l.includes("Checkpoint turn 3"));
    expect(row3).toBeGreaterThan(0);
    expect(panel.handleMouse({ type: "move", button: "none", x: 10, y: row3 })).toEqual({ handled: true, render: true });
    expect(panel.state.snapshot.checkpointIndex).toBe(2);
    expect(panel.render(80)[row1]).toContain("Checkpoint turn 1");
    expect(panel.handleMouse({ type: "click", button: "left", x: 10, y: row3 })).toEqual({ handled: true });
    expect(panel.state.snapshot.phase).toBe("select_action");

    // Press 'b' -> returns to checkpoint list
    panel.handleInput("b");
    expect(panel.state.snapshot.phase).toBe("select_checkpoint");

    // Re-open checkpoint #3 and click "Restore conversation" -> confirms selection
    expect(panel.handleMouse({ type: "click", button: "left", x: 10, y: row3 })).toEqual({ handled: true });
    const actionLines = panel.render(80);
    const convRow = actionLines.findIndex((l) => l.includes("Restore conversation"));
    expect(convRow).toBeGreaterThan(0);
    expect(panel.handleMouse({ type: "click", button: "left", x: 10, y: convRow })).toEqual({ handled: true });
    expect(outcome).toMatchObject({ kind: "selected", action: "restore_conversation" });
  });
});
