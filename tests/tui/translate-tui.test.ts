import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderCodeBlockCopyBar } from "../../src/core/tui/code-copy/panel.js";
import { CODEBLOCK_COPY_ENTRY_TYPE } from "../../src/core/tui/code-copy/extract.js";
import { renderTranslateBarLines } from "../../src/core/tui/translate/bar-render.js";
import { renderTranslatePanel } from "../../src/core/tui/translate/panel-render.js";
import { TranslatePanelState } from "../../src/core/tui/translate/panel-state.js";
import { measureVisibleWidth, stripAnsi } from "../../src/core/tui/tui-primitives.js";
import { registerCodeBlockCopyExtension } from "../../src/extensions/tui/code-copy/index.js";
import {
  TRANSLATE_WIDGET_KEY,
  TeaTranslatePanel,
  registerTranslateExtension,
} from "../../src/extensions/tui/translate/index.js";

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

const PLAIN_THEME = {
  fg: (_c: string, t: string) => t,
  bold: (t: string) => t,
};

function createStreamingMock(chunks: readonly string[], options?: {
  readonly delayMs?: number;
  readonly onBeforeSettle?: () => void;
  readonly thinkingChunks?: readonly string[];
}) {
  return (model: unknown, _payload: unknown, opts?: { signal?: AbortSignal }) => {
    void model;
    const signal = opts?.signal;
    const events: Array<{ type: string; delta?: string }> = [
      ...(options?.thinkingChunks ?? []).map((delta) => ({ type: "thinking_delta", delta })),
      ...chunks.map((delta) => ({ type: "text_delta", delta })),
    ];
    let resolveResult!: (val: unknown) => void;
    const resultPromise = new Promise((res) => {
      resolveResult = res;
    });

    const iterable = {
      async *[Symbol.asyncIterator]() {
        for (const ev of events) {
          if (signal?.aborted) break;
          if (options?.delayMs) await new Promise((r) => setTimeout(r, options.delayMs));
          if (signal?.aborted) break;
          yield ev;
        }
        options?.onBeforeSettle?.();
        if (signal?.aborted) {
          resolveResult({ stopReason: "aborted", content: "" });
        } else {
          resolveResult({
            stopReason: "stop",
            content: [{ type: "text", text: chunks.join("") }],
            usage: { input: 80, output: 24, cacheRead: 0, cacheWrite: 0, totalTokens: 104, cost: { total: 0.0001 } },
          });
        }
      },
      result: () => resultPromise,
    };
    return iterable;
  };
}

function createTranslateHarness(options?: {
  readonly initialDraft?: string;
  readonly hasUI?: boolean;
  readonly mode?: string;
  readonly branchEntries?: unknown[];
  readonly chunks?: readonly string[];
  readonly thinkingChunks?: readonly string[];
  readonly delayMs?: number;
  readonly editDuringTranslate?: string;
  readonly configJson?: Record<string, unknown>;
}) {
  const teaHome = makeTempDir("tea-tr-tui-home-");
  const cwd = makeTempDir("tea-tr-tui-cwd-");
  if (options?.configJson) {
    writeFileSync(join(teaHome, "tea.local.json"), JSON.stringify(options.configJson), "utf8");
  }
  const env = { ...process.env, TEA_HOME: teaHome };

  let editorText = options?.initialDraft ?? "";
  let terminalInputHandler: ((data: string) => { consume?: boolean; data?: string } | undefined) | null = null;
  const widgets = new Map<string, unknown>();
  const notifications: Array<{ message: string; level: string }> = [];
  const shortcuts = new Map<string, (ctx: ExtensionContext) => void>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }>();
  const eventHandlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const entryRenderers = new Map<string, (entry: unknown, opts: unknown, theme: unknown) => unknown>();
  const usageCalls: unknown[] = [];
  const copiedTexts: string[] = [];
  let mountedPanel: TeaTranslatePanel | null = null;
  let closeMountedPanel: ((res: unknown) => void) | null = null;
  let renderCount = 0;

  const sessionModel = { provider: "openai", id: "gpt-4o-mini", reasoning: false };
  const streamFn = vi.fn(
    createStreamingMock(options?.chunks ?? ["Hello ", "world!"], {
      delayMs: options?.delayMs,
      thinkingChunks: options?.thinkingChunks,
      onBeforeSettle: () => {
        if (options?.editDuringTranslate !== undefined) {
          editorText = options.editDuringTranslate;
        }
      },
    }),
  );

  class MockModelRegistry {
    private readonly runtime = { ok: true };
    streamSimple(model: unknown, payload: unknown, opts?: { signal?: AbortSignal }) {
      if (!this.runtime.ok) throw new Error("detached this");
      return streamFn(model, payload, opts);
    }
    getAll() {
      if (!this.runtime.ok) throw new Error("detached this");
      return [sessionModel];
    }
    hasConfiguredAuth() {
      if (!this.runtime.ok) throw new Error("detached this");
      return true;
    }
  }
  const modelRegistry = new MockModelRegistry();

  const pi = {
    registerShortcut: (key: string, def: { handler: (ctx: ExtensionContext) => void }) => {
      shortcuts.set(key, def.handler);
    },
    registerCommand: (name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }) => {
      commands.set(name, def);
    },
    registerEntryRenderer: (customType: string, fn: (entry: unknown, opts: unknown, theme: unknown) => unknown) => {
      entryRenderers.set(customType, fn);
    },
    appendEntry: () => {},
    on: (event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) => {
      const list = eventHandlers.get(event) ?? [];
      list.push(fn);
      eventHandlers.set(event, list);
    },
    getSettings: () => ({}),
    appendUsage: (rec: unknown) => usageCalls.push(rec),
  } as unknown as ExtensionAPI;

  const ctx = {
    cwd,
    hasUI: options?.hasUI ?? true,
    mode: options?.mode ?? "tui",
    model: sessionModel,
    modelRegistry,
    sessionManager: {
      getBranch: () => options?.branchEntries ?? [],
      buildContextEntries: () => [],
    },
    ui: {
      getEditorText: () => editorText,
      setEditorText: (next: string) => { editorText = next; },
      notify: (message: string, level = "info") => notifications.push({ message, level }),
      setWidget: (key: string, factory: unknown) => {
        if (factory === undefined) widgets.delete(key);
        else widgets.set(key, factory);
      },
      onTerminalInput: (fn: (data: string) => { consume?: boolean; data?: string } | undefined) => {
        terminalInputHandler = fn;
        return () => { if (terminalInputHandler === fn) terminalInputHandler = null; };
      },
      custom: async <T>(
        factory: (tui: { requestRender(): void; terminal?: { rows?: number } }, theme: typeof PLAIN_THEME, kb: unknown, done: (res: T) => void) => TeaTranslatePanel,
      ): Promise<T> => {
        return new Promise<T>((resolve) => {
          closeMountedPanel = (res: unknown) => {
            mountedPanel = null;
            closeMountedPanel = null;
            resolve(res as T);
          };
          mountedPanel = factory(
            { requestRender: () => { renderCount += 1; }, terminal: { rows: 30 } },
            PLAIN_THEME,
            {},
            (res) => closeMountedPanel?.(res),
          );
        });
      },
    },
  } as unknown as ExtensionContext;

  const handle = registerTranslateExtension(pi, env, {
    copyFn: (text) => { copiedTexts.push(text); },
  });

  const emit = async (event: string, payload?: unknown) => {
    for (const fn of eventHandlers.get(event) ?? []) {
      await fn(payload, ctx);
    }
  };

  return {
    pi,
    ctx,
    env,
    handle,
    shortcuts,
    commands,
    widgets,
    notifications,
    usageCalls,
    copiedTexts,
    entryRenderers,
    streamFn,
    emit,
    getEditorText: () => editorText,
    setEditorText: (v: string) => { editorText = v; },
    getMountedPanel: () => mountedPanel,
    getRenderCount: () => renderCount,
    sendTerminalInput: (data: string) => terminalInputHandler?.(data),
  };
}

describe("translate TUI: draft translation, lossless toggle, streaming panel, and [tr] reply chip", () => {
  it("translates editor draft in place without auto-submitting, records usage, and toggles losslessly with /tr raw", async () => {
    const h = createTranslateHarness({
      initialDraft: "请帮我修复构建失败的问题",
      chunks: ["Please help me ", "fix the build failure."],
    });
    await h.emit("session_start");

    expect(h.shortcuts.has("ctrl+'")).toBe(true);
    expect(h.shortcuts.has("f6")).toBe(true);
    expect(h.shortcuts.has("f7")).toBe(true);
    expect(h.commands.has("tr")).toBe(true);
    expect(h.commands.has("translate")).toBe(true);

    const ok = await h.handle.controller.translateDraft(h.ctx);
    expect(ok).toBe(true);
    expect(h.getEditorText()).toBe("Please help me fix the build failure.");
    expect(h.usageCalls).toHaveLength(1);
    expect(h.widgets.has(TRANSLATE_WIDGET_KEY)).toBe(true);
    expect(h.handle.controller.getBarState()).toMatchObject({ kind: "preview", showing: "translated" });

    // Lossless toggle back to original and re-toggle to translated
    expect(h.handle.controller.toggleRawDraft(h.ctx)).toBe(true);
    expect(h.getEditorText()).toBe("请帮我修复构建失败的问题");
    expect(h.handle.controller.toggleRawDraft(h.ctx)).toBe(true);
    expect(h.getEditorText()).toBe("Please help me fix the build failure.");

    // Submitting clears bar and toggle state
    await h.emit("before_agent_start");
    expect(h.widgets.has(TRANSLATE_WIDGET_KEY)).toBe(false);
    await h.emit("session_shutdown");
  });

  it("never overwrites concurrent manual edits made while draft translation is in flight", async () => {
    const h = createTranslateHarness({
      initialDraft: "请帮我看看这个问题",
      chunks: ["Please check this issue"],
      delayMs: 10,
      editDuringTranslate: "请帮我看看这个问题，顺便补充单测",
    });
    await h.emit("session_start");

    const ok = await h.handle.controller.translateDraft(h.ctx);
    expect(ok).toBe(false);
    expect(h.getEditorText()).toBe("请帮我看看这个问题，顺便补充单测");
    expect(h.handle.controller.getBarState().kind).toBe("idle");
    await h.emit("session_shutdown");
  });

  it("streams text_delta while ignoring thinking_delta in TeaTranslatePanel, copies, inserts, toggles view, and tracks in-memory history", async () => {
    const h = createTranslateHarness({
      chunks: ["这是", "翻译结果。"],
      thinkingChunks: ["internal thought that must not appear"],
      delayMs: 5,
    });
    await h.emit("session_start");

    const openPromise = h.commands.get("tr")!.handler("Hello from terminal", h.ctx);
    // Wait for stream completion
    await new Promise((r) => setTimeout(r, 60));
    const panel = h.getMountedPanel()!;
    expect(panel).toBeTruthy();
    expect(panel.capturesViewportInput).toBe(true);
    expect(panel.state.status).toBe("done");
    expect(panel.state.translatedText).toBe("这是翻译结果。");
    expect(panel.state.translatedText).not.toContain("internal thought");

    // Copy translation (y)
    panel.handleInput("y");
    await new Promise((r) => setTimeout(r, 5));
    expect(h.copiedTexts).toEqual(["这是翻译结果。"]);

    // Toggle compare view (v) and verify rendered output shows both Original and Translation
    panel.handleInput("v");
    const renderedCompare = panel.render(100).map((l) => stripAnsi(l)).join("\n");
    expect(renderedCompare).toContain("Original");
    expect(renderedCompare).toContain("Hello from terminal");
    expect(renderedCompare).toContain("这是翻译结果。");

    // Switch to History tab and verify entry recorded
    panel.handleInput("\t");
    expect(panel.state.tab).toBe("history");
    expect(panel.state.historyEntries).toHaveLength(1);

    // Insert translation into editor (i) closes panel and sets editor without auto-sending
    panel.handleInput("i");
    await openPromise;
    expect(h.getEditorText()).toBe("这是翻译结果。");
    await h.emit("session_shutdown");
  });

  it("supports /tr reply and [tr] chip on assistant reply action bar, and hides [tr] when disabled", async () => {
    const branch = [
      { id: "a1", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Older reply." }] } },
      { id: "a2", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Latest reply." }] } },
    ];
    const h = createTranslateHarness({
      branchEntries: branch,
      chunks: ["最新回复。"],
      delayMs: 2,
    });
    registerCodeBlockCopyExtension(h.pi, () => {}, undefined, undefined, h.env, {
      isEnabled: (c) => h.handle.isEnabled(c),
      onTranslate: (c, args) => h.handle.translateReplyText(c, args),
    });
    await h.emit("session_start");

    // Render copy bar with [tr] chip enabled
    const barRes = renderCodeBlockCopyBar({
      blocks: [],
      width: 80,
      showCopyReply: true,
      showTranslateReply: true,
      theme: PLAIN_THEME,
    });
    expect(stripAnsi(barRes.lines[0]!)).toBe(" [copy]  [tr]");
    const trHit = barRes.hits.find((hit) => hit.value.kind === "translate")!;
    expect(trHit).toBeTruthy();

    // Clicking [tr] on entry renderer opens translate panel for that exact reply
    const renderer = h.entryRenderers.get(CODEBLOCK_COPY_ENTRY_TYPE)!;
    const comp = renderer(
      { id: "c2", data: { count: 0, langs: [], lineCounts: [], messageId: "a2", copyReply: true } },
      {},
      PLAIN_THEME,
    ) as {
      render(w: number): string[];
      handleMouse(ev: { type: string; button: string; x: number; y: number }): unknown;
    };
    const barLines = comp.render(80);
    expect(stripAnsi(barLines[0]!)).toContain("[tr]");
    const clickX = stripAnsi(barLines[0]!).indexOf("[tr]") + 1;
    comp.handleMouse({ type: "click", button: "left", x: clickX, y: 0 });
    await new Promise((r) => setTimeout(r, 30));

    const panel = h.getMountedPanel()!;
    expect(panel).toBeTruthy();
    expect(panel.state.origin).toBe("reply");
    expect(panel.state.sourceText).toBe("Latest reply.");
    expect(panel.state.replyIndex).toBe(0);

    // Cycle to older reply with '['
    panel.handleInput("[");
    await new Promise((r) => setTimeout(r, 30));
    expect(panel.state.replyIndex).toBe(1);
    expect(panel.state.sourceText).toBe("Older reply.");

    panel.handleInput("q");
    await h.emit("session_shutdown");

    // When translate.enabled = false, shortcuts and [tr] chip stay disabled
    const disabled = createTranslateHarness({ configJson: { translate: { enabled: false } } });
    expect(disabled.shortcuts.size).toBe(0);
    expect(disabled.handle.isEnabled(disabled.ctx)).toBe(false);
  });

  it("falls back to headless notification outside interactive TUI and stays width-bounded across repository widths", async () => {
    const headless = createTranslateHarness({
      hasUI: false,
      mode: "print",
      chunks: ["无头模式译文"],
    });
    await headless.commands.get("tr")!.handler("Headless input", headless.ctx);
    expect(headless.notifications.some((n) => n.message === "无头模式译文")).toBe(true);

    // Width & short-viewport bounds check across 40, 60, 80, 100, 120, 160 cols
    const state = new TranslatePanelState({
      primaryLang: "zh",
      secondaryLang: "en",
      style: "technical",
      modelLabel: "openai/gpt-4o-mini",
      initialMode: "browse",
      initialSourceText: "Long source line with identifiers like `resolveEffectiveConfigCached`.",
    });
    state.beginStream({ sourceLang: "en", targetLang: "zh", modelRef: "openai/gpt-4o-mini" });
    state.completeStream("这是一段很长的中文翻译文本，包含 `resolveEffectiveConfigCached` 和多行内容。\n第二行内容用于测试滚动与宽度边界。");

    for (const width of [40, 60, 80, 100, 120, 160]) {
      const lines = renderTranslatePanel(state, width, PLAIN_THEME, { terminalRows: 24 });
      expect(lines.length).toBeGreaterThan(0);
      expect(lines.every((l) => measureVisibleWidth(l) <= width)).toBe(true);

      const barLines = renderTranslateBarLines(
        { kind: "preview", showing: "translated", sourceLang: "zh", targetLang: "en", canToggle: true, toggleKeyLabel: "F7" },
        width,
        PLAIN_THEME,
      );
      expect(barLines.every((l) => measureVisibleWidth(l) <= width)).toBe(true);
    }

    const shortLines = renderTranslatePanel(state, 80, PLAIN_THEME, { terminalRows: 8 });
    expect(shortLines.length).toBeLessThanOrEqual(12);
  });

  it("preserves CURSOR_MARKER & cursor scrolling, decodes Kitty CSI-u keys, and keeps direction visible at 80/60 cols", () => {
    const state = new TranslatePanelState({
      primaryLang: "zh",
      secondaryLang: "en",
      style: "technical",
      modelLabel: "anthropic/claude-sonnet-4-5",
      initialMode: "compose",
      initialSourceText: "line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8",
    });
    // Move cursor to very beginning (line 1) and verify CURSOR_MARKER survives sanitization & line1 stays visible
    state.cursor = 0;
    const composeLines = renderTranslatePanel(state, 80, PLAIN_THEME, { terminalRows: 12, focused: true });
    const joinedCompose = composeLines.join("\n");
    expect(joinedCompose).toContain(CURSOR_MARKER);
    expect(stripAnsi(joinedCompose)).toContain("line1");

    // Kitty CSI-u uppercase 'A' (\x1b[65;2u) decodes cleanly into compose buffer
    state.sourceText = "";
    state.cursor = 0;
    state.handleInput("\x1b[65;2u");
    expect(state.sourceText).toBe("A");

    // 80-col and 60-col tab bars progressively drop model/style so direction stays visible
    const browseState = new TranslatePanelState({
      primaryLang: "zh",
      secondaryLang: "en",
      style: "technical",
      modelLabel: "anthropic/claude-sonnet-4-5",
      initialMode: "browse",
      initialSourceText: "Hello",
    });
    browseState.beginStream({ sourceLang: "en", targetLang: "zh", modelRef: "anthropic/claude-sonnet-4-5" });
    browseState.completeStream("你好");

    const tab80 = stripAnsi(renderTranslatePanel(browseState, 80, PLAIN_THEME, { terminalRows: 24 })[1]!);
    expect(tab80).toContain("Auto (EN → ZH)");
    const tab60 = stripAnsi(renderTranslatePanel(browseState, 60, PLAIN_THEME, { terminalRows: 24 })[1]!);
    expect(tab60).toMatch(/Auto \(EN → ZH\)|EN→ZH/);

    // Narrow translating bar never emits broken 2-char "Es" fragment
    const narrowBar = stripAnsi(
      renderTranslateBarLines(
        { kind: "translating", sourceLang: "zh", targetLang: "en", startedAtMs: 0 },
        40,
        PLAIN_THEME,
        { nowMs: 500 },
      )[0]!,
    );
    expect(narrowBar).not.toMatch(/\bEs$/);
  });

  it("handles /tr raw & /tr draft inline text, avoids hijacking English prose, cancels draft on submit, and guards re-entrant panels & history abort", async () => {
    const h = createTranslateHarness({
      initialDraft: "检查一下日志",
      chunks: ["Check the logs."],
      delayMs: 15,
    });
    await h.emit("session_start");

    // 1. Draft translation followed by clearing editor + typing `/tr raw` (simulating Pi editor submit)
    expect(await h.handle.controller.translateDraft(h.ctx)).toBe(true);
    expect(h.getEditorText()).toBe("Check the logs.");
    h.setEditorText("/");
    h.sendTerminalInput("/");
    h.setEditorText("");
    await h.emit("input", { text: "/tr raw" });
    await h.commands.get("tr")!.handler("raw", h.ctx);
    expect(h.getEditorText()).toBe("检查一下日志");

    // 2. `/tr draft en 请检查构建` translates inline text straight into editor as lossless draft pair
    h.setEditorText("");
    await h.commands.get("tr")!.handler("draft en 请检查构建", h.ctx);
    expect(h.getEditorText()).toBe("Check the logs.");
    expect(h.handle.controller.toggleRawDraft(h.ctx)).toBe(true);
    expect(h.getEditorText()).toBe("请检查构建");

    // 3. Natural-language sentences starting with subcommand words translate instead of hijacking
    for (const phrase of ["help me fix this", "status code 503", "raw pointer", "last commit broke CI", "reply to customer"]) {
      const p = h.commands.get("tr")!.handler(phrase, h.ctx);
      await new Promise((r) => setTimeout(r, 40));
      const panel = h.getMountedPanel()!;
      expect(panel).toBeTruthy();
      expect(panel.state.sourceText).toBe(phrase);
      panel.handleInput("q");
      await p;
    }

    // 4. Re-entrant openPanel does not let Panel #1's finally wipe Panel #2's active handle
    const p1 = h.handle.controller.openPanel(h.ctx, { initialMode: "compose" });
    const panel1 = h.getMountedPanel()!;
    expect(panel1).toBeTruthy();
    const p2 = h.handle.controller.openPanel(h.ctx, { initialMode: "compose" });
    await p1; // Panel #1 finishes & runs finally
    const panel2 = h.getMountedPanel()!;
    expect(panel2).toBeTruthy();
    expect(panel2).not.toBe(panel1);
    await h.emit("session_shutdown");
    await p2; // session_shutdown MUST still close Panel #2
    expect(h.getMountedPanel()).toBeNull();

    // 5. Loading a History entry mid-stream aborts the old stream so stale deltas never overwrite it
    await h.emit("session_start");
    const slow = createTranslateHarness({ chunks: ["Stale ", "stream ", "overwrite"], delayMs: 35 });
    await slow.emit("session_start");
    slow.handle.controller.history.push({
      sourceText: "old src",
      translatedText: "旧译文",
      sourceLang: "en",
      targetLang: "zh",
      style: "technical",
      modelRef: "openai/gpt-4o-mini",
      origin: "panel",
      timestamp: 1,
    });
    const pSlow = slow.commands.get("tr")!.handler("New slow text", slow.ctx);
    const slowPanel = slow.getMountedPanel()!;
    slowPanel.handleInput("\t"); // History tab while stream is in flight
    slowPanel.handleInput("\r"); // Enter loads history entry and must abort in-flight stream
    expect(slowPanel.state.translatedText).toBe("旧译文");
    await new Promise((r) => setTimeout(r, 140));
    expect(slowPanel.state.translatedText).toBe("旧译文");
    slowPanel.handleInput("q");
    await pSlow;

    // 6. Submitting prompt cancels an in-flight draft translation
    slow.setEditorText("进行中的草稿");
    const draftPromise = slow.handle.controller.translateDraft(slow.ctx);
    expect(slow.handle.controller.getBarState().kind).toBe("translating");
    await slow.emit("before_agent_start");
    expect(await draftPromise).toBe(false);
    expect(slow.handle.controller.getBarState().kind).toBe("idle");

    // 7. Pre-aborted ctx.signal exits openPanel immediately without mounting
    const preAborted = new AbortController();
    preAborted.abort();
    const abortedCtx = { ...slow.ctx, signal: preAborted.signal } as ExtensionContext;
    await slow.handle.controller.openPanel(abortedCtx, { initialMode: "compose" });
    expect(slow.getMountedPanel()).toBeNull();
    await slow.emit("session_shutdown");
  });
});
