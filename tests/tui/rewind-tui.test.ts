import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import {
  REWIND_CHECKPOINT_ENTRY_TYPE,
  REWIND_UNDO_ENTRY_TYPE,
  type RewindCandidate,
} from "../../src/core/tui/rewind-checkpoint-index.js";
import { renderRewindPanel } from "../../src/core/tui/rewind-panel-render.js";
import { RewindPanelState } from "../../src/core/tui/rewind-panel-state.js";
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
  it("captures checkpoints on before_agent_start, opens inline panel, and runs navigateTree before restoring files", async () => {
    const repo = makeTempDir("tea-rewind-ext-repo-");
    const teaHome = makeTempDir("tea-rewind-ext-home-");
    initGitRepo(repo);

    const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const appended: Array<{ customType: string; data: unknown }> = [];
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

    const env = { ...process.env, TEA_HOME: teaHome };
    registerRewindExtension(pi, env);
    expect(rewindCmd).toBeDefined();

    const branchEntries: Array<Record<string, unknown>> = [];
    const baseCtx = {
      cwd: repo,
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

    // Simulate turn 1: before_agent_start captures pre-turn snapshot, never returns systemPrompt
    for (const fn of handlers.get("before_agent_start") ?? []) {
      const ret = await fn({}, baseCtx);
      expect(ret).toBeUndefined();
    }
    branchEntries.push({
      id: "user-1",
      type: "message",
      message: {
        role: "user",
        content: `<skill name="debug" location="/tmp/SKILL.md">\ninstructions\n</skill>\n\nfix main.ts`,
        timestamp: Date.now(),
      },
    });
    for (const fn of handlers.get("message_start") ?? []) {
      await fn({ message: { role: "assistant" } }, baseCtx);
    }
    expect(appended.some((e) => e.customType === REWIND_CHECKPOINT_ENTRY_TYPE)).toBe(true);

    // Mutate workspace during turn 1
    writeFileSync(join(repo, "main.ts"), "export const step = 2;\n", "utf8");

    // 1) If navigateTree is cancelled, workspace files MUST stay untouched
    const cancelNavCtx = {
      ...baseCtx,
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
    } as unknown as ExtensionCommandContext;
    await rewindCmd!.handler("", cancelNavCtx);
    expect(readFileSync(join(repo, "main.ts"), "utf8")).toBe("export const step = 2;\n");

    // 2) When navigateTree succeeds, files are restored, undo snapshot is appended, and <skill> editor text is normalized
    let editorText = `<skill name="debug" location="/tmp/SKILL.md">\ninstructions\n</skill>\n\nfix main.ts`;
    let capturedOpts: unknown = "unset";
    let capturedPanel: TeaRewindPanel | undefined;
    const notifications: string[] = [];
    const okCtx = {
      ...baseCtx,
      navigateTree: async () => ({ cancelled: false }),
      ui: {
        notify: (msg: string) => notifications.push(msg),
        getEditorText: () => editorText,
        setEditorText: (t: string) => {
          editorText = t;
        },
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
    } as unknown as ExtensionCommandContext;

    await rewindCmd!.handler("", okCtx);
    expect(capturedOpts).toBeUndefined(); // inline panel, NOT overlay: true
    expect(capturedPanel?.capturesViewportInput).toBe(true);
    expect(readFileSync(join(repo, "main.ts"), "utf8")).toBe("export const step = 1;\n");
    expect(editorText).toBe("/skill:debug fix main.ts");
    expect(appended.some((e) => e.customType === REWIND_UNDO_ENTRY_TYPE)).toBe(true);
    expect(notifications.some((n) => n.includes("Restored 1 file(s)"))).toBe(true);
  });
});
