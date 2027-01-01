import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings, stripTerminalSequences } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  INLINE_DRAFT_DEBOUNCE_MS,
  INLINE_DRAFT_MAX_CALLS_PER_DRAFT,
  getSharedInlineDraftCompletionCache,
} from "../../src/core/suggestion/inline-completion.js";
import { getSharedRecentPromptHistoryStore } from "../../src/core/suggestion/inline-completion-local.js";
import { getSharedPromptSuggestionCache } from "../../src/core/suggestion/suggestion-runtime.js";
import { type TeaPromptEditor, registerPromptEditorExtension } from "../../src/extensions/prompt-editor-ext.js";
import { InlineCompletionController } from "../../src/extensions/tui/suggestion/inline-completion-controller.js";
import { renderInVirtualTerminal } from "./virtual-terminal.js";

const COLOR_CODES: Record<string, string> = {
  accent: "36",
  borderMuted: "90",
  warning: "33",
  dim: "2",
  text: "0",
};

const ANSI_THEME = {
  fg(color: string, text: string) {
    return `\x1b[${COLOR_CODES[color] ?? "37"}m${text}\x1b[0m`;
  },
  bold(text: string) {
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
  vi.useRealTimers();
  vi.restoreAllMocks();
  getSharedPromptSuggestionCache().clear();
  getSharedInlineDraftCompletionCache().clear();
  getSharedRecentPromptHistoryStore().clear();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function typeText(editor: TeaPromptEditor, text: string): void {
  for (const ch of text) {
    vi.advanceTimersByTime(25);
    editor.handleInput(ch);
  }
}

function createHarness(env: NodeJS.ProcessEnv, thinkingLevel = "medium") {
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const commands = new Map<
    string,
    {
      handler: (args: string, ctx: ExtensionContext) => Promise<void> | void;
      getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string; description?: string }> | null;
    }
  >();
  const usageRecords: unknown[] = [];

  const pi = {
    on(event: string, handler: (e: unknown, ctx: ExtensionContext) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerCommand(
      name: string,
      def: {
        handler: (args: string, ctx: ExtensionContext) => Promise<void> | void;
        getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string; description?: string }> | null;
      },
    ) {
      commands.set(name, def);
    },
    getCommands() {
      return [];
    },
    getThinkingLevel() {
      return thinkingLevel;
    },
    appendUsage(record: unknown) {
      usageRecords.push(record);
    },
  } as unknown as ExtensionAPI;

  registerPromptEditorExtension(pi, env);

  return {
    emit(event: string, payload: Record<string, unknown>, ctx: ExtensionContext) {
      for (const handler of handlers.get(event) ?? []) {
        handler(payload, ctx);
      }
    },
    async runCommand(name: string, args: string, ctx: ExtensionContext) {
      const cmd = commands.get(name);
      if (!cmd) throw new Error(`Command not registered: ${name}`);
      await cmd.handler(args, ctx);
    },
    getCompletions(name: string, prefix: string) {
      return commands.get(name)?.getArgumentCompletions?.(prefix) ?? null;
    },
    usageRecords,
  };
}

class MockModelRegistry {
  private readonly available: Array<{ provider: string; id: string; reasoning?: boolean }>;
  private readonly streamFn: (
    model: unknown,
    context: unknown,
    options: { signal?: AbortSignal; maxTokens?: number; reasoning?: unknown },
  ) => { result(): Promise<unknown> };

  constructor(
    available: Array<{ provider: string; id: string; reasoning?: boolean }>,
    streamFn: (
      model: unknown,
      context: unknown,
      options: { signal?: AbortSignal; maxTokens?: number; reasoning?: unknown },
    ) => { result(): Promise<unknown> },
  ) {
    this.available = available;
    this.streamFn = streamFn;
  }

  getAll() {
    if (!(this instanceof MockModelRegistry)) throw new Error("detached receiver");
    return this.available;
  }

  hasConfiguredAuth() {
    if (!(this instanceof MockModelRegistry)) throw new Error("detached receiver");
    return true;
  }

  streamSimple(
    model: unknown,
    context: unknown,
    options: { signal?: AbortSignal; maxTokens?: number; reasoning?: unknown },
  ) {
    if (!(this instanceof MockModelRegistry)) throw new Error("detached receiver");
    return this.streamFn(model, context, options);
  }
}

function makeMockCtx(opts: {
  cwd: string;
  entries?: unknown[];
  model?: { provider: string; id: string; reasoning?: boolean };
  availableModels?: Array<{ provider: string; id: string; reasoning?: boolean }>;
  streamSimple?: (
    model: unknown,
    context: unknown,
    options: { signal?: AbortSignal; maxTokens?: number; reasoning?: unknown },
  ) => { result(): Promise<unknown> };
}) {
  const notifications: Array<{ message: string; level: string }> = [];
  let editorComponent: TeaPromptEditor | undefined;
  let leafId = "leaf-1";
  const sessionModel = opts.model ?? { provider: "openai", id: "gpt-4o-mini", reasoning: false };
  const available = opts.availableModels ?? [sessionModel];

  const fakeTui = { terminal: { rows: 30, columns: 100 }, requestRender: vi.fn() };
  const fakeTheme = {
    borderColor: (s: string) => s,
    selectList: {
      selectedPrefix: (s: string) => s,
      selectedText: (s: string) => s,
      description: (s: string) => s,
      scrollInfo: (s: string) => s,
      noMatch: (s: string) => s,
    },
  };

  const ctx = {
    mode: "tui",
    hasUI: true,
    cwd: opts.cwd,
    model: sessionModel,
    isIdle: () => true,
    hasPendingMessages: () => false,
    sessionManager: {
      getSessionId: () => "sess-inline-1",
      getLeafId: () => leafId,
      getBranch: () =>
        opts.entries ?? [
          { type: "message", id: "u1", message: { role: "user", content: "检查登录校验逻辑并补充单元测试" } },
          {
            type: "message",
            id: "a1",
            message: {
              role: "assistant",
              stopReason: "toolUse",
              content: [
                { type: "toolCall", id: "tc1", name: "edit", arguments: { path: "src/core/suggestion/prompt-suggestion.ts" } },
              ],
            },
          },
          {
            type: "message",
            id: "tr1",
            message: { role: "toolResult", toolCallId: "tc1", toolName: "edit", content: [{ type: "text", text: "ok" }] },
          },
          {
            type: "message",
            id: "a2",
            message: {
              role: "assistant",
              stopReason: "stop",
              content: [
                { type: "text", text: "Updated `PromptSuggestionController` and `src/core/suggestion/prompt-suggestion.ts`." },
              ],
            },
          },
        ],
      getEntries: () => [],
    },
    modelRegistry: new MockModelRegistry(
      available,
      opts.streamSimple ??
        (() => ({
          result: async () => ({
            role: "assistant",
            stopReason: "stop",
            content: [{ type: "text", text: "刚才改动的单元测试" }],
            usage: { input: 50, output: 12, totalTokens: 62 },
          }),
        })),
    ),
    ui: {
      theme: ANSI_THEME,
      notify(message: string, level: string) {
        notifications.push({ message, level });
      },
      setWidget: vi.fn(),
      setEditorComponent(factory: ((tui: unknown, theme: unknown, kb: unknown) => TeaPromptEditor) | undefined) {
        if (!factory) {
          editorComponent = undefined;
          return;
        }
        editorComponent = factory(fakeTui, fakeTheme, getKeybindings());
        editorComponent.focused = true;
      },
      getEditorComponent: () => editorComponent,
    },
  } as unknown as ExtensionContext;

  return {
    ctx,
    notifications,
    getEditor: () => editorComponent,
    setLeafId: (next: string) => {
      leafId = next;
    },
  };
}

describe("TeaPromptEditor mid-typing inline completion (Tier 0 -> Tier 1 -> Tier 2)", () => {
  it("prioritizes Tier 0 > Tier 1 (0ms local) > Tier 2 (debounced AI), accepts via Tab/Right without re-triggering, and renders cleanly at 60 & 120 cols", async () => {
    vi.useFakeTimers();
    const teaHome = makeTempDir("tea-inline-tui-home-");
    const cwd = makeTempDir("tea-inline-tui-cwd-");
    const env = { TEA_HOME: teaHome };

    const streamSpy = vi.fn().mockImplementation((_model, context) => {
      const prompt = String((context as { messages?: Array<{ content?: string }> }).messages?.[0]?.content ?? "");
      if (prompt.includes("<draft_prefix>")) {
        return {
          result: async () => ({
            role: "assistant",
            stopReason: "stop",
            content: [{ type: "text", text: "刚才改动的单元测试" }],
            usage: { input: 40, output: 10, totalTokens: 50 },
          }),
        };
      }
      return {
        result: async () => ({
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: "检查全部回归用例" }],
          usage: { input: 80, output: 12, totalTokens: 92 },
        }),
      };
    });

    const mock = makeMockCtx({ cwd, streamSimple: streamSpy });
    const harness = createHarness(env);
    harness.emit("session_start", {}, mock.ctx);
    harness.emit("before_agent_start", { messageType: "user", prompt: "检查登录校验逻辑并补充单元测试" }, mock.ctx);
    harness.emit("agent_settled", { aborted: false }, mock.ctx);
    await vi.advanceTimersByTimeAsync(10);
    expect(streamSpy).toHaveBeenCalledTimes(1); // post-turn Tier 0

    const editor = mock.getEditor()!;

    // Tier 0 beats Tier 1 history when both start with "检查"
    typeText(editor, "检查");
    expect(editor.render(100).map(stripTerminalSequences).join("\n")).toContain("检查全部回归用例");
    await vi.advanceTimersByTimeAsync(INLINE_DRAFT_DEBOUNCE_MS + 100);
    expect(streamSpy).toHaveBeenCalledTimes(1); // Tier 0 hit suppressed Tier 2 AI

    // Diverge from Tier 0 into Tier 1 local history ("检查登录") -> instant 0ms match, zero AI calls
    typeText(editor, "登录");
    expect(editor.render(100).map(stripTerminalSequences).join("\n")).toContain("检查登录校验逻辑并补充单元测试");
    await vi.advanceTimersByTimeAsync(INLINE_DRAFT_DEBOUNCE_MS + 100);
    expect(streamSpy).toHaveBeenCalledTimes(1);

    // Tier 1 local path completion ("看看 src/core/sug") -> instant 0ms match, zero AI calls
    editor.setText("");
    typeText(editor, "看看 src/core/sug");
    expect(editor.render(120).map(stripTerminalSequences).join("\n")).toContain(
      "看看 src/core/suggestion/prompt-suggestion.ts",
    );
    await vi.advanceTimersByTimeAsync(INLINE_DRAFT_DEBOUNCE_MS + 100);
    expect(streamSpy).toHaveBeenCalledTimes(1);

    // Accept Tier 1 path completion with RightArrow -> fills editor, does not submit, does not call AI
    const onSubmit = vi.fn();
    editor.onSubmit = onSubmit;
    editor.handleInput("\x1b[C");
    expect(editor.getText()).toBe("看看 src/core/suggestion/prompt-suggestion.ts");
    expect(onSubmit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(INLINE_DRAFT_DEBOUNCE_MS + 100);
    expect(streamSpy).toHaveBeenCalledTimes(1);

    // Diverge to fresh Chinese prefix ("帮我看看") -> Tier 2 debounced AI fires after 600ms
    editor.setText("");
    typeText(editor, "帮我看看");
    await vi.advanceTimersByTimeAsync(INLINE_DRAFT_DEBOUNCE_MS - 50);
    expect(streamSpy).toHaveBeenCalledTimes(1); // not fired before 600ms
    await vi.advanceTimersByTimeAsync(60);
    expect(streamSpy).toHaveBeenCalledTimes(2);
    expect(harness.usageRecords.length).toBeGreaterThanOrEqual(2);

    // Virtual terminal rendering at 60 & 120 cols: zero wrapped rows, no post-turn badges
    vi.useRealTimers();
    for (const cols of [60, 120]) {
      const lines = editor.render(cols).map((line) => line.replace(/\x1b_[^\x07]*\x07/g, ""));
      const rendered = await renderInVirtualTerminal(lines, { cols });
      expect(rendered.wrappedRows).toEqual([]);
      expect(rendered.rows.join("\n")).toContain("帮我看看刚才改动的单元测试");
      expect(rendered.rows.join("\n")).not.toContain("/suggestions off");
    }
    vi.useFakeTimers();

    // Typing forward along the cached AI completion ("刚") keeps suffix at 0ms without re-calling AI
    typeText(editor, "刚");
    expect(editor.render(100).map(stripTerminalSequences).join("\n")).toContain("帮我看看刚才改动的单元测试");
    await vi.advanceTimersByTimeAsync(INLINE_DRAFT_DEBOUNCE_MS + 100);
    expect(streamSpy).toHaveBeenCalledTimes(2);

    // Pressing Tab accepts full completion without submitting and without triggering a new AI call
    editor.handleInput("\t");
    expect(editor.getText()).toBe("帮我看看刚才改动的单元测试");
    expect(onSubmit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(INLINE_DRAFT_DEBOUNCE_MS + 100);
    expect(streamSpy).toHaveBeenCalledTimes(2);
  });

  it("dismisses inline completion on Esc without erasing draft or tripping 2x Esc post-turn snooze", async () => {
    vi.useFakeTimers();
    const teaHome = makeTempDir("tea-inline-esc-home-");
    const cwd = makeTempDir("tea-inline-esc-cwd-");
    const env = { TEA_HOME: teaHome };

    const streamSpy = vi.fn().mockImplementation(() => ({
      result: async () => ({
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "接下来的边界情况" }],
      }),
    }));

    const mock = makeMockCtx({ cwd, streamSimple: streamSpy });
    const harness = createHarness(env);
    harness.emit("session_start", {}, mock.ctx);
    const editor = mock.getEditor()!;

    // Trigger inline AI completion #1 and dismiss with Esc
    typeText(editor, "帮我分析");
    await vi.advanceTimersByTimeAsync(INLINE_DRAFT_DEBOUNCE_MS + 20);
    expect(editor.render(100).map(stripTerminalSequences).join("\n")).toContain("帮我分析接下来的边界情况");
    editor.handleInput("\x1b");
    expect(editor.getText()).toBe("帮我分析");
    expect(editor.render(100).map(stripTerminalSequences).join("\n")).not.toContain("接下来的边界情况");

    // Trigger inline AI completion #2 and dismiss with Esc again
    editor.setText("");
    typeText(editor, "顺便排查");
    await vi.advanceTimersByTimeAsync(INLINE_DRAFT_DEBOUNCE_MS + 20);
    editor.handleInput("\x1b");
    expect(editor.getText()).toBe("顺便排查");

    // Neither Esc should have triggered post-turn auto-suggestion snooze
    expect(mock.notifications.some((n) => n.message.includes("paused for this session"))).toBe(false);
    await harness.runCommand("suggestions", "status", mock.ctx);
    expect(mock.notifications.at(-1)?.message).not.toContain("paused for this session");
  });

  it("cancels on backspace, paste, secret draft, lifecycle events, and enforces per-draft cap", async () => {
    vi.useFakeTimers();
    const teaHome = makeTempDir("tea-inline-cancel-home-");
    const cwd = makeTempDir("tea-inline-cancel-cwd-");
    const env = { TEA_HOME: teaHome };

    const abortedSignals: boolean[] = [];
    const streamSpy = vi.fn().mockImplementation((_model, _context, options: { signal?: AbortSignal }) => {
      let resolveResult!: (v: unknown) => void;
      const promise = new Promise((resolve) => {
        resolveResult = resolve;
      });
      options.signal?.addEventListener("abort", () => {
        abortedSignals.push(true);
        resolveResult({ role: "assistant", stopReason: "aborted", content: [] });
      });
      return {
        result: async () => promise,
      };
    });

    const mock = makeMockCtx({ cwd, streamSimple: streamSpy });
    const harness = createHarness(env);
    harness.emit("session_start", {}, mock.ctx);
    const editor = mock.getEditor()!;

    // Backspace cancels pending debounce and does NOT schedule a new call
    typeText(editor, "帮我看看");
    editor.handleInput("\x7f");
    await vi.advanceTimersByTimeAsync(INLINE_DRAFT_DEBOUNCE_MS + 100);
    expect(streamSpy).toHaveBeenCalledTimes(0);

    // Bracketed paste does NOT schedule AI completion
    editor.setText("");
    editor.handleInput("\x1b[200~帮我检查刚才改动的文件\x1b[201~");
    await vi.advanceTimersByTimeAsync(INLINE_DRAFT_DEBOUNCE_MS + 100);
    expect(streamSpy).toHaveBeenCalledTimes(0);

    // Non-bracketed rapid paste burst (>= 8 chars at 0ms interval) does NOT schedule AI completion
    editor.setText("");
    for (const ch of "帮我检查刚才改动的所有单元测试文件") {
      editor.handleInput(ch);
    }
    await vi.advanceTimersByTimeAsync(INLINE_DRAFT_DEBOUNCE_MS + 100);
    expect(streamSpy).toHaveBeenCalledTimes(0);

    // High-confidence secret in live draft skips AI completely
    editor.setText("");
    typeText(editor, `export KEY=sk-${"K".repeat(36)}`);
    await vi.advanceTimersByTimeAsync(INLINE_DRAFT_DEBOUNCE_MS + 100);
    expect(streamSpy).toHaveBeenCalledTimes(0);

    // In-flight request aborts cleanly on ui_prompt_start / session_compact / session_tree / session_shutdown
    editor.setText("");
    typeText(editor, "帮我整理");
    await vi.advanceTimersByTimeAsync(INLINE_DRAFT_DEBOUNCE_MS + 10);
    expect(streamSpy).toHaveBeenCalledTimes(1);
    harness.emit("ui_prompt_start", {}, mock.ctx);
    expect(abortedSignals.length).toBe(1);
    harness.emit("ui_prompt_end", {}, mock.ctx);

    // Per-draft call cap stops further calls after INLINE_DRAFT_MAX_CALLS_PER_DRAFT
    const fastStreamSpy = vi.fn().mockImplementation(() => ({
      result: async () => ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "NONE" }] }),
    }));
    const capMock = makeMockCtx({ cwd, streamSimple: fastStreamSpy });
    const capHarness = createHarness(env);
    capHarness.emit("session_start", {}, capMock.ctx);
    const capEditor = capMock.getEditor()!;
    typeText(capEditor, "帮我分析");
    for (let i = 0; i < INLINE_DRAFT_MAX_CALLS_PER_DRAFT + 2; i += 1) {
      typeText(capEditor, `${i}`);
      await vi.advanceTimersByTimeAsync(INLINE_DRAFT_DEBOUNCE_MS + 20);
    }
    expect(fastStreamSpy).toHaveBeenCalledTimes(INLINE_DRAFT_MAX_CALLS_PER_DRAFT);

    // Shutdown disposes timers cleanly
    capEditor.setText("");
    typeText(capEditor, "重新检查");
    capHarness.emit("session_shutdown", {}, capMock.ctx);
    await vi.advanceTimersByTimeAsync(INLINE_DRAFT_DEBOUNCE_MS + 100);
    expect(fastStreamSpy).toHaveBeenCalledTimes(INLINE_DRAFT_MAX_CALLS_PER_DRAFT);
  });

  it("gates heavy reasoning session models to local-only unless team.fast is set, and supports /suggestions inline commands", async () => {
    vi.useFakeTimers();
    const teaHome = makeTempDir("tea-inline-gate-home-");
    const cwd = makeTempDir("tea-inline-gate-cwd-");
    const env = { TEA_HOME: teaHome };

    const reasoningModel = { provider: "anthropic", id: "claude-opus-4-6", reasoning: true };
    const fastModel = { provider: "anthropic", id: "claude-haiku-4-5", reasoning: false };
    const streamSpy = vi.fn().mockImplementation(() => ({
      result: async () => ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "的异常分支" }] }),
    }));

    const mock = makeMockCtx({
      cwd,
      model: reasoningModel,
      availableModels: [reasoningModel, fastModel],
      streamSimple: streamSpy,
    });
    const harness = createHarness(env, "high");
    harness.emit("session_start", {}, mock.ctx);
    const editor = mock.getEditor()!;

    // Status explains local-only gate for reasoning model without team.fast
    await harness.runCommand("suggestions", "status", mock.ctx);
    expect(mock.notifications.at(-1)?.message).toContain("set team.fast or /suggestions model");

    // Typing pause does NOT call AI for reasoning session model, while local 0ms still works
    typeText(editor, "帮我看看");
    await vi.advanceTimersByTimeAsync(INLINE_DRAFT_DEBOUNCE_MS + 100);
    expect(streamSpy).toHaveBeenCalledTimes(0);

    editor.setText("");
    typeText(editor, "check PromptSug");
    expect(editor.render(100).map(stripTerminalSequences).join("\n")).toContain("check PromptSuggestionController");

    // Configure team.fast -> AI inline completion activates using fastModel
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({ team: { fast: "anthropic/claude-haiku-4-5" } }),
    );
    await harness.runCommand("suggestions", "status", mock.ctx);
    expect(mock.notifications.at(-1)?.message).toContain("inline: auto (local + AI)");

    editor.setText("");
    typeText(editor, "帮我看看");
    await vi.advanceTimersByTimeAsync(INLINE_DRAFT_DEBOUNCE_MS + 20);
    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect(streamSpy.mock.calls[0]?.[0]).toEqual(fastModel);

    // /suggestions inline completions + live toggling persisted to tea.local.json
    const inlineCompletions = harness.getCompletions("suggestions", "inline ");
    expect(inlineCompletions?.map((c) => c.value)).toEqual(["inline auto", "inline local", "inline off"]);

    await harness.runCommand("suggestions", "inline local", mock.ctx);
    expect(JSON.parse(readFileSync(join(teaHome, "tea.local.json"), "utf8")).promptSuggestion.inline).toBe("local");
    editor.setText("");
    typeText(editor, "顺便检查");
    await vi.advanceTimersByTimeAsync(INLINE_DRAFT_DEBOUNCE_MS + 50);
    expect(streamSpy).toHaveBeenCalledTimes(1); // zero AI calls in inline=local

    // Local 0ms still works in inline=local and in /suggestions manual
    editor.setText("");
    typeText(editor, "check PromptSug");
    expect(editor.render(100).map(stripTerminalSequences).join("\n")).toContain("check PromptSuggestionController");

    await harness.runCommand("suggestions", "inline off", mock.ctx);
    editor.setText("");
    typeText(editor, "check PromptSug");
    expect(editor.render(100).map(stripTerminalSequences).join("\n")).not.toContain("PromptSuggestionController");

    await harness.runCommand("suggestions", "inline auto", mock.ctx);
    await harness.runCommand("suggestions", "manual", mock.ctx);
    // Manual mode keeps Tier 1 local 0ms active, keeps Tier 2 AI off
    editor.setText("");
    typeText(editor, "check PromptSug");
    expect(editor.render(100).map(stripTerminalSequences).join("\n")).toContain("check PromptSuggestionController");
    editor.setText("");
    typeText(editor, "再次核对");
    await vi.advanceTimersByTimeAsync(INLINE_DRAFT_DEBOUNCE_MS + 50);
    expect(streamSpy).toHaveBeenCalledTimes(1);

    // /suggestions off disables ALL tiers including Tier 1 local
    await harness.runCommand("suggestions", "off", mock.ctx);
    editor.setText("");
    typeText(editor, "check PromptSug");
    expect(editor.render(100).map(stripTerminalSequences).join("\n")).not.toContain("PromptSuggestionController");
  });

  it("keeps multi-candidate Tab cycling isolated from Tier 1/2 on Right/Esc, suppresses narrow wrapped drafts, and stays idempotent across /reload and stale git refresh", async () => {
    vi.useFakeTimers();
    const teaHome = makeTempDir("tea-inline-edge-home-");
    const cwd = makeTempDir("tea-inline-edge-cwd-");
    const env = { TEA_HOME: teaHome };

    const streamSpy = vi.fn().mockImplementation((_model, context) => {
      const prompt = String((context as { messages?: Array<{ content?: string }> }).messages?.[0]?.content ?? "");
      if (prompt.includes("<draft_prefix>")) {
        return {
          result: async () => ({
            role: "assistant",
            stopReason: "stop",
            content: [{ type: "text", text: " and verify all edge cases" }],
          }),
        };
      }
      return {
        result: async () => ({
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: "Run tests\nRun lint" }],
        }),
      };
    });

    const mock = makeMockCtx({
      cwd,
      entries: [
        { type: "message", id: "u0", message: { role: "user", content: "Run lint and build everything" } },
        { type: "message", id: "a0", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Done." }] } },
      ],
      streamSimple: streamSpy,
    });
    const harness = createHarness(env);
    harness.emit("session_start", {}, mock.ctx);
    harness.emit("before_agent_start", { messageType: "user", prompt: "Run lint and build everything" }, mock.ctx);
    harness.emit("agent_settled", { aborted: false }, mock.ctx);
    await vi.advanceTimersByTimeAsync(10);
    expect(streamSpy).toHaveBeenCalledTimes(1);

    const editor = mock.getEditor()!;

    // Accept candidate #1 ("Run tests"), cycle with Tab to candidate #2 ("Run lint")
    editor.handleInput("\t");
    expect(editor.getText()).toBe("Run tests");
    editor.handleInput("\t");
    expect(editor.getText()).toBe("Run lint");
    expect(editor.render(100).map(stripTerminalSequences).join("\n")).toContain("Tab 1 more");

    // Pressing RightArrow while Tab N more is shown MUST NOT accept unrendered history "Run lint and build everything"
    editor.handleInput("\x1b[C");
    expect(editor.getText()).toBe("Run lint");

    // Pressing Esc exits cycling cleanly without popping up Tier 1 history completion on "Run lint"
    editor.handleInput("\x1b");
    expect(editor.getText()).toBe("Run lint");
    expect(editor.render(100).map(stripTerminalSequences).join("\n")).not.toContain("and build everything");

    // Narrow pane (40 cols): typing a draft that fills/wraps the single-line width suppresses ghost & AI & Tab accept
    editor.setText("");
    editor.render(40);
    typeText(editor, "please check every single detail in prompt-suggestion");
    await vi.advanceTimersByTimeAsync(INLINE_DRAFT_DEBOUNCE_MS + 50);
    expect(streamSpy).toHaveBeenCalledTimes(1); // zero Tier 2 AI call on wrapped narrow line
    const beforeNarrowTab = editor.getText();
    editor.handleInput("\t");
    expect(editor.getText()).toBe(beforeNarrowTab);

    // /reload idempotency: shutdown + fresh extension instance on same cwd/teaHome keeps zero leaked listeners/timers
    harness.emit("session_shutdown", {}, mock.ctx);
    const mock2 = makeMockCtx({ cwd, streamSimple: streamSpy });
    const harness2 = createHarness(env);
    harness2.emit("session_start", {}, mock2.ctx);
    const editor2 = mock2.getEditor()!;
    typeText(editor2, "帮我检查");
    await vi.advanceTimersByTimeAsync(INLINE_DRAFT_DEBOUNCE_MS + 20);
    expect(streamSpy).toHaveBeenCalledTimes(2); // exactly 1 call from new instance, 0 from old instance
    harness2.emit("session_shutdown", {}, mock2.ctx);

    // Stale async collectWorkspacePaths promise is ignored after non-TUI onSessionStart
    let resolveStalePaths!: (paths: string[]) => void;
    const stalePromise = new Promise<string[]>((resolve) => {
      resolveStalePaths = resolve;
    });
    const piStub = { getCommands: () => [], getThinkingLevel: () => "off" } as unknown as ExtensionAPI;
    const ctrl = new InlineCompletionController(
      piStub,
      env,
      () => {},
      () => true,
      () => "open src/stale/fil",
      () => false,
      { collectWorkspacePaths: () => stalePromise },
    );
    ctrl.onSessionStart(mock2.ctx);
    // Reset to non-TUI session before stale git promise resolves
    ctrl.onSessionStart({ ...mock2.ctx, mode: "print", hasUI: false } as unknown as ExtensionContext);
    resolveStalePaths(["src/stale/file.ts"]);
    await Promise.resolve();
    // Restore active TUI ctx without clearing workspacePaths: stale promise must NOT have polluted workspacePaths
    ctrl.onSessionTree(mock2.ctx);
    expect(ctrl.matchDraft("open src/stale/fil")).toBeUndefined();
    ctrl.onSessionShutdown();
  });
});
