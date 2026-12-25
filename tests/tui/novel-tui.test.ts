import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import {
  type FooterThemeAdapter,
  type FooterThemeColor,
  measureVisibleWidth,
  stripAnsi,
} from "../../src/core/tui-footer.js";
import { readNovelShelf, resolveNovelStatePath } from "../../src/core/tui/novel/store.js";
import { TeaNovelPanel, registerNovelExtension } from "../../src/extensions/tui/novel/index.js";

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

function createNovelHarness(teaHome: string, cwd: string, options?: { hasUI?: boolean }) {
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const commands = new Map<
    string,
    {
      handler: (args: string, ctx: ExtensionContext) => Promise<void>;
      getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string; description?: string }> | null;
    }
  >();
  const notifications: Array<{ message: string; level?: string }> = [];
  let activePanel: TeaNovelPanel | null = null;

  const pi = {
    on(event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerCommand(
      name: string,
      spec: {
        handler: (args: string, ctx: ExtensionContext) => Promise<void>;
        getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string; description?: string }> | null;
      },
    ) {
      commands.set(name, spec);
    },
  } as unknown as ExtensionAPI;

  registerNovelExtension(pi, { TEA_HOME: teaHome });

  const hasUI = options?.hasUI ?? true;
  const ctx = {
    hasUI,
    mode: hasUI ? "tui" : "print",
    cwd,
    ui: {
      notify(message: string, level?: string) {
        notifications.push({ message, level });
      },
      custom<T>(
        factory: (
          tui: { requestRender(): void; terminal: { rows: number; columns: number } },
          theme: FooterThemeAdapter,
          kb: unknown,
          done: (value: T) => void,
        ) => TeaNovelPanel,
      ): Promise<T> {
        return new Promise<T>((resolve) => {
          const panel = factory(
            {
              requestRender() {},
              terminal: { rows: 32, columns: 80 },
            },
            ANSI_THEME,
            {},
            (val) => {
              activePanel = null;
              resolve(val);
            },
          );
          activePanel = panel;
        });
      },
    },
  } as unknown as ExtensionContext;

  return {
    commands,
    notifications,
    ctx,
    getActivePanel: () => activePanel,
    emit(eventName: string) {
      for (const h of handlers.get(eventName) ?? []) h({}, ctx);
    },
  };
}

describe("Novel TUI extension", () => {
  it("opens a txt novel directly, navigates TOC with search, saves progress, and restores on reopen", async () => {
    const dir = makeTempDir("tea-novel-tui-");
    const teaHome = join(dir, "tea-home");
    const bookPath = join(dir, "青茶记.txt");
    writeFileSync(
      bookPath,
      [
        "第一章 山雨",
        "微雨落入青瓷杯。",
        "第二章 煮茶",
        "炭火轻响，茶香渐浓。",
        "第三章 远行",
        "天明之后再出发。",
      ].join("\n"),
      "utf8",
    );

    const h = createNovelHarness(teaHome, dir);
    const runPromise = h.commands.get("novel")!.handler(bookPath, h.ctx);
    const panel = h.getActivePanel();
    expect(panel).not.toBeNull();
    expect(panel!.capturesViewportInput).toBe(true);
    expect(panel!.state.view).toBe("reader");

    // Verify rendered width & chapter title
    const readerLines = panel!.render(72);
    expect(stripAnsi(readerLines.join("\n"))).toContain("第一章 山雨");
    for (const line of readerLines) {
      expect(measureVisibleWidth(line)).toBeLessThanOrEqual(72);
    }

    // Open TOC via 't', search for "远行", jump via Enter
    panel!.handleInput("t");
    expect(panel!.state.view).toBe("toc");
    const tocLines = panel!.render(72);
    expect(stripAnsi(tocLines.join("\n"))).toContain("第三章 远行");

    panel!.handleInput("/");
    panel!.handleInput("远行");
    expect(panel!.state.getFilteredChapters().map((c) => c.title)).toEqual(["第三章 远行"]);
    panel!.handleInput("\r");
    expect(panel!.state.view).toBe("reader");
    expect(panel!.state.chapterIndex).toBe(2);

    // Close and verify progress persisted to novel-state.json
    panel!.handleInput("q");
    await runPromise;

    const shelf = readNovelShelf(teaHome);
    expect(shelf.length).toBe(1);
    expect(shelf[0]?.chapterIndex).toBe(2);
    expect(shelf[0]?.chapterTitle).toBe("第三章 远行");

    // Reopen without args -> bookshelf lists saved book, Enter reopens at saved chapter 2
    const reopenPromise = h.commands.get("novel")!.handler("", h.ctx);
    const shelfPanel = h.getActivePanel();
    expect(shelfPanel!.state.view).toBe("bookshelf");
    expect(stripAnsi(shelfPanel!.render(72).join("\n"))).toContain("青茶记");

    shelfPanel!.handleInput("\r");
    expect(shelfPanel!.state.view).toBe("reader");
    expect(shelfPanel!.state.chapterIndex).toBe(2);

    h.emit("session_shutdown");
    await reopenPromise;
    expect(h.getActivePanel()).toBeNull();
  });

  it("supports bracketed paste path input, removes active book without resurrecting it, and sanitizes open errors", async () => {
    const dir = makeTempDir("tea-novel-path-");
    const teaHome = join(dir, "tea-home");
    const bookPath = join(dir, "demo.txt");
    writeFileSync(bookPath, "Chapter 1 Intro\nHello world.", "utf8");

    const h = createNovelHarness(teaHome, dir);

    // Unsanitized ANSI sequence in missing file path must be stripped in ui.notify
    await h.commands.get("novel")!.handler("\x1b[31mmissing.txt\x1b[0m", h.ctx);
    expect(h.notifications[0]?.message).toContain("missing.txt");
    expect(h.notifications[0]?.message).not.toContain("\x1b");

    const runPromise = h.commands.get("novel")!.handler("", h.ctx);
    const panel = h.getActivePanel()!;
    expect(panel.state.view).toBe("bookshelf");

    // Open via bracketed paste
    panel.handleInput("o");
    expect(panel.state.pathInputActive).toBe(true);
    panel.handleInput("\x1b[200~demo.txt\x1b[201~");
    panel.handleInput("\r");

    expect(panel.state.view).toBe("reader");
    expect(panel.state.novel?.title).toBe("demo");

    // Go back to bookshelf, delete the currently open book, then close via Ctrl+C -> must NOT resurrect it
    panel.handleInput("b");
    expect(panel.state.view).toBe("bookshelf");
    panel.handleInput("d");
    expect(panel.state.shelf).toEqual([]);
    panel.handleInput("\x03");
    await runPromise;

    expect(readNovelShelf(teaHome)).toEqual([]);
  });

  it("warns outside interactive TUI mode", async () => {
    const dir = makeTempDir("tea-novel-non-tui-");
    const h = createNovelHarness(dir, dir, { hasUI: false });
    await h.commands.get("novel")!.handler("", h.ctx);
    expect(h.notifications[0]?.message).toContain("interactive TUI");
  });

  it("clamps every novel view within width 1..60, supports arrow navigation during TOC search, and filters unsafe shelf paths from autocomplete", async () => {
    const dir = makeTempDir("tea-novel-narrow-");
    const teaHome = join(dir, "tea-home");
    mkdirSync(teaHome, { recursive: true });
    const bookPath = join(dir, "saga.txt");
    const chapters = Array.from({ length: 18 }, (_, i) => `第${i + 1}章 旅程 ${i + 1}\n内容段落 ${i + 1}\n`).join("\n");
    writeFileSync(bookPath, chapters, "utf8");

    // Seed shelf with both a safe path and an ANSI/BiDi-injected path
    writeFileSync(
      resolveNovelStatePath(teaHome),
      JSON.stringify({
        books: [
          { path: bookPath, title: "saga", chapterIndex: 0, chapterTitle: "第1章", lineOffset: 0, totalChapters: 18, percent: 0, updatedAt: "" },
          { path: "/tmp/evil\x1b[31m.txt", title: "evil", chapterIndex: 0, chapterTitle: "", lineOffset: 0, totalChapters: 1, percent: 0, updatedAt: "" },
        ],
      }),
      "utf8",
    );

    const h = createNovelHarness(teaHome, dir);
    const completions = h.commands.get("novel")!.getArgumentCompletions?.("") ?? [];
    expect(completions.some((c) => c.value === bookPath)).toBe(true);
    expect(completions.some((c) => c.value.includes("\x1b"))).toBe(false);

    // Narrow-width checks across empty bookshelf, path prompt, reader, TOC overflow, and TOC zero-match
    const emptyHome = join(dir, "empty-home");
    const hEmpty = createNovelHarness(emptyHome, dir);
    const emptyPromise = hEmpty.commands.get("novel")!.handler("", hEmpty.ctx);
    const emptyPanel = hEmpty.getActivePanel()!;
    for (const w of [1, 8, 16, 30, 50, 55, 60]) {
      for (const line of emptyPanel.render(w)) expect(measureVisibleWidth(line)).toBeLessThanOrEqual(w);
    }
    emptyPanel.handleInput("o");
    for (const w of [1, 8, 16, 30, 50, 55, 60]) {
      for (const line of emptyPanel.render(w)) expect(measureVisibleWidth(line)).toBeLessThanOrEqual(w);
    }
    emptyPanel.handleInput("\x1b");
    emptyPanel.handleInput("q");
    await emptyPromise;

    // Open book, enter TOC search mode, navigate matches with Down arrow without leaving search, and jump
    const runPromise = h.commands.get("novel")!.handler(bookPath, h.ctx);
    const panel = h.getActivePanel()!;
    for (const w of [1, 8, 16, 30, 50, 55, 60]) {
      for (const line of panel.render(w)) expect(measureVisibleWidth(line)).toBeLessThanOrEqual(w);
    }
    panel.handleInput("t");
    for (const w of [1, 8, 16, 30, 50, 55, 60]) {
      for (const line of panel.render(w)) expect(measureVisibleWidth(line)).toBeLessThanOrEqual(w);
    }
    panel.handleInput("/");
    panel.handleInput("1");
    panel.handleInput("\x1b[B"); // Down arrow while tocSearchActive === true
    panel.handleInput("\r");
    expect(panel.state.view).toBe("reader");
    expect(panel.state.chapterIndex).toBe(9); // "第10章 旅程 10" is the 2nd chapter matching "1"

    // Zero-match TOC search stays within narrow widths
    panel.handleInput("t");
    panel.handleInput("/");
    panel.handleInput("zzzz-nomatch");
    for (const w of [1, 8, 16, 30, 50]) {
      for (const line of panel.render(w)) expect(measureVisibleWidth(line)).toBeLessThanOrEqual(w);
    }
    panel.handleInput("\x03");
    await runPromise;
  });

  it("keeps long path input tail and caret visible at 40/50/80 cols, preserves draft on error, and clears transient errors on navigation", async () => {
    const dir = makeTempDir("tea-novel-path-input-");
    const teaHome = join(dir, "tea-home");
    const bookPath = join(dir, "book.txt");
    writeFileSync(bookPath, "第一章 开篇\n第一行\n第二行\n第三行\n第四行\n", "utf8");

    const h = createNovelHarness(teaHome, dir);
    const runPromise = h.commands.get("novel")!.handler(bookPath, h.ctx);
    const panel = h.getActivePanel()!;

    panel.handleInput("o");
    const longPath = "/very/deep/nested/workspace/directory/structure/my-long-novel-filename-final.txt";
    panel.handleInput(longPath);

    for (const width of [40, 50, 80]) {
      const lines = panel.render(width);
      const plain = stripAnsi(lines.join("\n"));
      expect(plain).toContain("final.txt▏");
      for (const line of lines) expect(measureVisibleWidth(line)).toBeLessThanOrEqual(width);
    }

    // Submitting a nonexistent path keeps pathInputActive=true with draft intact and shows error
    panel.handleInput("\r");
    expect(panel.state.pathInputActive).toBe(true);
    expect(panel.state.pathInput).toBe(longPath);
    expect(panel.state.errorMessage).toBeTruthy();

    // Esc cancels path input and clears error; also verify transient reader error clears on navigation
    panel.handleInput("\x1b");
    expect(panel.state.pathInputActive).toBe(false);
    expect(panel.state.errorMessage).toBeNull();

    panel.state.errorMessage = "Transient error";
    panel.handleInput("j");
    expect(panel.state.errorMessage).toBeNull();

    panel.handleInput("q");
    await runPromise;
  });

  it("honors pre-aborted and mid-open ctx.signal aborts in /novel", async () => {
    const dir = makeTempDir("tea-novel-abort-");
    const teaHome = join(dir, "tea-home");

    const preAc = new AbortController();
    preAc.abort();
    const hPre = createNovelHarness(teaHome, dir);
    (hPre.ctx as unknown as { signal: AbortSignal }).signal = preAc.signal;
    await hPre.commands.get("novel")!.handler("", hPre.ctx);
    expect(hPre.getActivePanel()).toBeNull();

    const midAc = new AbortController();
    const hMid = createNovelHarness(teaHome, dir);
    (hMid.ctx as unknown as { signal: AbortSignal }).signal = midAc.signal;
    const runPromise = hMid.commands.get("novel")!.handler("", hMid.ctx);
    expect(hMid.getActivePanel()).not.toBeNull();
    midAc.abort();
    await runPromise;
    expect(hMid.getActivePanel()).toBeNull();
  });
});
