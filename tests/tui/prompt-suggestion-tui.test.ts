import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, getKeybindings, stripTerminalSequences } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as autoUpdateCore from "../../src/core/config/auto-update.js";
import { PROMPT_SUGGESTION_TIMEOUT_MS } from "../../src/core/suggestion/prompt-suggestion.js";
import { registerEffortExtension } from "../../src/extensions/effort-ext.js";
import { TeaPromptEditor, registerPromptEditorExtension } from "../../src/extensions/prompt-editor-ext.js";
import { registerAutoUpdateExtension } from "../../src/extensions/session/auto-update-ext.js";
import { formatSkillBulletLines } from "../../src/extensions/session/skill-invocation.js";
import { renderTeaStartupHeaderLines } from "../../src/extensions/startup-header-ext.js";
import { ComposerHintController, formatComposerHintLines } from "../../src/extensions/tui/composer-hints.js";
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
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createFakeEditor(
  suggestion: () => string | undefined,
  onDraftChange?: (text: string) => void,
) {
  let renderRequests = 0;
  const fakeTui = {
    terminal: { rows: 30, columns: 80 },
    requestRender: () => { renderRequests += 1; },
  };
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
  const editor = new TeaPromptEditor(
    fakeTui as never,
    fakeTheme as never,
    getKeybindings() as never,
    () => ANSI_THEME,
    onDraftChange,
    { getVisibleSuggestion: suggestion },
  );
  editor.focused = true;
  return { editor, getRenderRequests: () => renderRequests };
}

describe("TeaPromptEditor ghost text, Tab acceptance, and ComposerHintController", () => {
  it("renders dimmed ghost suggestion on empty editor without above-editor hint or wrapping and accepts on Tab", async () => {
    const hints = new ComposerHintController();
    let currentSuggestion: string | undefined =
      "运行 pnpm test 和 tea-guard check 验证刚才的改动并检查所有边界用例与回归情况";
    const { editor } = createFakeEditor(() => currentSuggestion, (text) => hints.onDraftChange(text));

    for (const cols of [60, 120]) {
      const editorLines = editor.render(cols);
      const hintLines = formatComposerHintLines(hints.getSnapshot(), cols, ANSI_THEME);
      expect(hintLines).toEqual([]);
      expect(editorLines[1]).toContain(CURSOR_MARKER);
      const cleanLines = [...hintLines, ...editorLines].map((line) => line.replace(/\x1b_[^\x07]*\x07/g, ""));
      const rendered = await renderInVirtualTerminal(cleanLines, { cols });
      expect(rendered.wrappedRows).toEqual([]);
      const allText = rendered.rows.join("\n");
      expect(allText).not.toContain("Suggested next message");
      expect(allText).not.toContain("Tab/→ accept");
      if (cols === 120) {
        expect(rendered.rows[1]).toContain(currentSuggestion);
      } else {
        expect(rendered.rows[1]).toContain("…");
      }
    }

    // Pressing Tab on empty editor fills text without submitting and updates intent to prompt
    const onSubmit = vi.fn();
    editor.onSubmit = onSubmit;
    editor.handleInput("\t");
    expect(editor.getText()).toBe(currentSuggestion);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(hints.getSnapshot().intent).toBe("prompt");

    // Pressing RightArrow (\x1b[C) on empty editor also fills text without submitting
    editor.setText("");
    editor.handleInput("\x1b[C");
    expect(editor.getText()).toBe(currentSuggestion);
    expect(onSubmit).not.toHaveBeenCalled();

    // Pressing Tab or RightArrow when non-empty does not overwrite user draft
    editor.setText("custom draft");
    currentSuggestion = "different suggestion";
    editor.handleInput("\t");
    editor.handleInput("\x1b[C");
    expect(editor.getText()).toBe("custom draft");

    // Clearing draft restores ghost suggestion until superseded
    editor.setText("");
    expect(hints.getSnapshot().intent).toBe("empty");
    expect(formatComposerHintLines(hints.getSnapshot(), 80, ANSI_THEME)).toEqual([]);
    const restoredLine = stripTerminalSequences(editor.render(80)[1] ?? "");
    expect(restoredLine).toContain("different suggestion");

    // Whitespace-only draft hides ghost suggestion while keeping neutral chrome
    editor.setText(" ");
    expect(hints.getSnapshot().intent).toBe("empty");
    const spaceLine = stripTerminalSequences(editor.render(80)[1] ?? "");
    expect(spaceLine).not.toContain("different suggestion");

    // Bracketed paste chunk containing Tab or RightArrow does not accept suggestion
    editor.setText("");
    editor.handleInput("\x1b[200~");
    editor.handleInput("\t");
    editor.handleInput("\x1b[C");
    editor.handleInput("\x1b[201~");
    expect(editor.getText()).not.toBe("different suggestion");
  });
});

interface MockExtensionHarness {
  emit(event: string, payload: Record<string, unknown>, ctx: ExtensionContext): void;
  runCommand(name: string, args: string, ctx: ExtensionContext): Promise<void>;
  usageRecords: unknown[];
}

function createExtensionHarness(
  env: NodeJS.ProcessEnv,
  onAppendUsage?: () => void,
  availableCommands: Array<{ name: string; description?: string; source: "extension" | "prompt" | "skill"; sourceInfo?: { path?: string } }> = [],
  onGetCommands?: () => void,
): MockExtensionHarness {
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }>();
  const usageRecords: unknown[] = [];

  const pi = {
    on(event: string, handler: (e: unknown, ctx: ExtensionContext) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerCommand(name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }) {
      commands.set(name, def);
    },
    getCommands() {
      onGetCommands?.();
      return availableCommands;
    },
    appendUsage(record: unknown) {
      usageRecords.push(record);
      onAppendUsage?.();
    },
  } as unknown as ExtensionAPI;

  registerPromptEditorExtension(pi, env);

  return {
    emit(event, payload, ctx) {
      for (const handler of handlers.get(event) ?? []) {
        handler(payload, ctx);
      }
    },
    async runCommand(name, args, ctx) {
      const cmd = commands.get(name);
      if (!cmd) throw new Error(`Command not registered: ${name}`);
      await cmd.handler(args, ctx);
    },
    usageRecords,
  };
}

function makeMockCtx(opts: {
  cwd: string;
  mode?: "tui" | "print";
  hasPendingMessages?: boolean;
  isIdle?: boolean;
  preExistingEditor?: unknown;
  streamSimple?: (model: unknown, context: unknown, options: { signal?: AbortSignal; reasoning?: unknown; maxRetries?: number }) => { result(): Promise<unknown> };
  entries?: unknown[];
  model?: { provider: string; id: string; reasoning?: boolean };
  availableModels?: Array<{ provider: string; id: string; reasoning?: boolean }>;
  authedProviders?: Set<string>;
}) {
  const notifications: Array<{ message: string; level: string }> = [];
  let editorComponent: TeaPromptEditor | undefined;
  let existingEditor = opts.preExistingEditor;
  let idle = opts.isIdle ?? true;
  let pending = opts.hasPendingMessages ?? false;
  let leafSeq = 1;
  let leafId = "leaf-1";

  const sessionModel = opts.model ?? { provider: "openai", id: "gpt-5" };
  const available = opts.availableModels ?? [sessionModel];
  const authed = opts.authedProviders ?? new Set([sessionModel.provider]);

  const fakeTui = { terminal: { rows: 30, columns: 80 }, requestRender: vi.fn() };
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
    mode: opts.mode ?? "tui",
    hasUI: (opts.mode ?? "tui") === "tui",
    cwd: opts.cwd,
    model: sessionModel,
    isIdle: () => idle,
    hasPendingMessages: () => pending,
    sessionManager: {
      getSessionId: () => "sess-1",
      getLeafId: () => leafId,
      getBranch: () => opts.entries ?? [
        { type: "message", message: { role: "user", content: "Fix the failing config test" } },
        { type: "message", message: { role: "assistant", content: [{ type: "text", text: "Fixed the test." }], stopReason: "stop" } },
      ],
    },
    modelRegistry: {
      getAll: () => available,
      hasConfiguredAuth: (m: { provider: string }) => authed.has(m.provider),
      streamSimple: opts.streamSimple ?? vi.fn(),
    },
    ui: {
      theme: ANSI_THEME,
      notify: (message: string, level = "info") => notifications.push({ message, level }),
      setWidget: vi.fn(),
      getEditorComponent: () => existingEditor ?? editorComponent,
      setEditorComponent: (factory: ((...args: unknown[]) => TeaPromptEditor) | undefined) => {
        editorComponent = factory ? factory(fakeTui, fakeTheme, getKeybindings()) : undefined;
      },
    },
  } as unknown as ExtensionContext;

  return {
    ctx,
    notifications,
    getEditor: () => editorComponent,
    setIdle: (v: boolean) => { idle = v; },
    setPending: (v: boolean) => { pending = v; },
    setLeafId: (id: string) => { leafId = id; },
    advanceLeafId: () => {
      leafSeq += 1;
      leafId = `leaf-${leafSeq}`;
    },
  };
}

async function flushMicroAndMacroTasks(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
  await Promise.resolve();
  await Promise.resolve();
}

describe("PromptSuggestionController lifecycle and /suggestions command", () => {
  it("generates suggestion on settled user turn with thinking off, records usage, and supports Tab accept", async () => {
    vi.useFakeTimers();
    const teaHome = makeTempDir("tea-sug-ext-home-");
    const cwd = makeTempDir("tea-sug-ext-cwd-");
    const env = { TEA_HOME: teaHome };
    const streamCalls: Array<{ model: unknown; options: { reasoning?: unknown; maxRetries?: number; signal?: AbortSignal } }> = [];

    const mock = makeMockCtx({
      cwd,
      streamSimple: (model, _context, options) => {
        streamCalls.push({ model, options });
        return {
          result: async () => ({
            role: "assistant",
            stopReason: "stop",
            content: [{ type: "text", text: "Run pnpm test to verify the fix" }],
            usage: { input: 220, output: 14, cacheRead: 0, cacheWrite: 0, totalTokens: 234, cost: { total: 0.0005 } },
          }),
        };
      },
    });

    // Simulate real Pi SessionManager.appendUsage advancing leafId on every usage record.
    const harness = createExtensionHarness(env, () => mock.advanceLeafId());
    harness.emit("session_start", {}, mock.ctx);
    harness.emit("before_agent_start", { messageType: "user", prompt: "Fix the failing config test" }, mock.ctx);
    harness.emit("agent_start", {}, mock.ctx);
    harness.emit("agent_end", {}, mock.ctx);
    harness.emit("agent_settled", { aborted: false }, mock.ctx);

    await flushMicroAndMacroTasks();

    expect(streamCalls).toHaveLength(1);
    expect(streamCalls[0]?.options.reasoning).toBeUndefined();
    expect(streamCalls[0]?.options.maxRetries).toBe(0);
    expect(harness.usageRecords).toHaveLength(1);

    const editor = mock.getEditor();
    expect(editor).toBeDefined();
    editor?.handleInput("\t");
    expect(editor?.getText()).toBe("Run pnpm test to verify the fix");

    // ui_prompt_start hides visible suggestion; ui_prompt_end restores it
    editor?.setText("");
    harness.emit("ui_prompt_start", {}, mock.ctx);
    editor?.handleInput("\t");
    expect(editor?.getText()).toBe("");
    harness.emit("ui_prompt_end", {}, mock.ctx);
    editor?.handleInput("\t");
    expect(editor?.getText()).toBe("Run pnpm test to verify the fix");
  });

  it("skips non-user turns, aborted turns, pending messages, and aborts in-flight generation on new input", async () => {
    vi.useFakeTimers();
    const teaHome = makeTempDir("tea-sug-skip-home-");
    const cwd = makeTempDir("tea-sug-skip-cwd-");
    const env = { TEA_HOME: teaHome };
    let capturedSignal: AbortSignal | undefined;
    let resolvePending!: (value: unknown) => void;
    const streamSpy = vi.fn((_model, _context, options: { signal?: AbortSignal }) => {
      capturedSignal = options.signal;
      return {
        result: () => new Promise((resolve) => { resolvePending = resolve; }),
      };
    });

    const mock = makeMockCtx({ cwd, streamSimple: streamSpy });
    const getCommandsSpy = vi.fn();
    // Simulate real Pi SessionManager.appendUsage advancing leafId on every usage record.
    const harness = createExtensionHarness(env, () => mock.advanceLeafId(), [], getCommandsSpy);
    harness.emit("session_start", {}, mock.ctx);

    // Custom message turn (e.g. /goal autonomous continuation) is skipped
    harness.emit("before_agent_start", { messageType: "custom", prompt: "" }, mock.ctx);
    harness.emit("agent_settled", { aborted: false }, mock.ctx);
    await flushMicroAndMacroTasks();
    expect(streamSpy).not.toHaveBeenCalled();

    // Aborted user turn is skipped
    harness.emit("before_agent_start", { messageType: "user", prompt: "Fix test" }, mock.ctx);
    harness.emit("agent_settled", { aborted: true }, mock.ctx);
    await flushMicroAndMacroTasks();
    expect(streamSpy).not.toHaveBeenCalled();

    // Pending messages at agent_settled skip generation
    mock.setPending(true);
    harness.emit("before_agent_start", { messageType: "user", prompt: "Fix test" }, mock.ctx);
    harness.emit("agent_settled", { aborted: false }, mock.ctx);
    await flushMicroAndMacroTasks();
    expect(streamSpy).not.toHaveBeenCalled();

    // Pending messages enqueued by a later agent_settled listener during the 0ms defer window skip generation
    // AND must skip deferred skill/command/session-state collection (zero getCommands calls)
    mock.setPending(false);
    harness.emit("before_agent_start", { messageType: "user", prompt: "Fix test" }, mock.ctx);
    harness.emit("agent_settled", { aborted: false }, mock.ctx);
    expect(getCommandsSpy).not.toHaveBeenCalled();
    mock.setPending(true);
    await flushMicroAndMacroTasks();
    expect(streamSpy).not.toHaveBeenCalled();
    expect(getCommandsSpy).not.toHaveBeenCalled();
    mock.setPending(false);

    // Start valid generation, then cancel mid-flight via input
    harness.emit("before_agent_start", { messageType: "user", prompt: "Fix test" }, mock.ctx);
    harness.emit("agent_settled", { aborted: false }, mock.ctx);
    await flushMicroAndMacroTasks();
    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect(capturedSignal?.aborted).toBe(false);

    harness.emit("input", { text: "next prompt" }, mock.ctx);
    expect(capturedSignal?.aborted).toBe(true);
    resolvePending({
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "stale suggestion" }],
    });
    await flushMicroAndMacroTasks();

    const editor = mock.getEditor();
    editor?.handleInput("\t");
    expect(editor?.getText()).toBe("");
  });

  it("persists /suggestions off and on to tea.local.json and fails closed on unresolved configured model", async () => {
    vi.useFakeTimers();
    const teaHome = makeTempDir("tea-sug-cmd-home-");
    const cwd = makeTempDir("tea-sug-cmd-cwd-");
    const env = { TEA_HOME: teaHome };
    const streamSpy = vi.fn();

    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({ promptSuggestion: { enabled: true, model: "openai/missing-fast-model" } }),
      "utf8",
    );

    const mock = makeMockCtx({ cwd, streamSimple: streamSpy });
    // Simulate real Pi SessionManager.appendUsage advancing leafId on every usage record.
    const harness = createExtensionHarness(env, () => mock.advanceLeafId());
    harness.emit("session_start", {}, mock.ctx);

    // Fail-closed: unresolved configured model does NOT fall back to session model
    harness.emit("before_agent_start", { messageType: "user", prompt: "Check build" }, mock.ctx);
    harness.emit("agent_settled", { aborted: false }, mock.ctx);
    await flushMicroAndMacroTasks();
    expect(streamSpy).not.toHaveBeenCalled();

    await harness.runCommand("suggestions", "status", mock.ctx);
    expect(mock.notifications.at(-1)?.level).toBe("warning");
    expect(mock.notifications.at(-1)?.message).toContain("promptSuggestion.model");

    // Toggle off persists to tea.local.json
    await harness.runCommand("suggestions", "off", mock.ctx);
    expect(JSON.parse(readFileSync(join(teaHome, "tea.local.json"), "utf8"))).toEqual({
      promptSuggestion: { enabled: false },
    });

    await harness.runCommand("suggestions", "on", mock.ctx);
    expect(JSON.parse(readFileSync(join(teaHome, "tea.local.json"), "utf8"))).toEqual({
      promptSuggestion: { enabled: true },
    });
  });

  it("skips non-TUI, unmounted editor, and ui_prompt_start, and prevents stale usage writes on session_tree/shutdown", async () => {
    vi.useFakeTimers();
    const teaHome = makeTempDir("tea-sug-guard-home-");
    const cwd = makeTempDir("tea-sug-guard-cwd-");
    const env = { TEA_HOME: teaHome };

    // Non-TUI mode skips LLM calls
    const printSpy = vi.fn();
    const printMock = makeMockCtx({ cwd, mode: "print", streamSimple: printSpy });
    const printHarness = createExtensionHarness(env);
    printHarness.emit("session_start", {}, printMock.ctx);
    printHarness.emit("before_agent_start", { messageType: "user", prompt: "Fix test" }, printMock.ctx);
    printHarness.emit("agent_settled", { aborted: false }, printMock.ctx);
    await flushMicroAndMacroTasks();
    expect(printSpy).not.toHaveBeenCalled();

    // Another extension owning the editor skips LLM calls
    const occupiedSpy = vi.fn();
    const occupiedMock = makeMockCtx({ cwd, preExistingEditor: {}, streamSimple: occupiedSpy });
    const occupiedHarness = createExtensionHarness(env);
    occupiedHarness.emit("session_start", {}, occupiedMock.ctx);
    occupiedHarness.emit("before_agent_start", { messageType: "user", prompt: "Fix test" }, occupiedMock.ctx);
    occupiedHarness.emit("agent_settled", { aborted: false }, occupiedMock.ctx);
    await flushMicroAndMacroTasks();
    expect(occupiedSpy).not.toHaveBeenCalled();

    // Active UI prompt before agent_settled skips LLM calls
    const promptSpy = vi.fn();
    const promptMock = makeMockCtx({ cwd, streamSimple: promptSpy });
    const promptHarness = createExtensionHarness(env);
    promptHarness.emit("session_start", {}, promptMock.ctx);
    promptHarness.emit("ui_prompt_start", {}, promptMock.ctx);
    promptHarness.emit("before_agent_start", { messageType: "user", prompt: "Fix test" }, promptMock.ctx);
    promptHarness.emit("agent_settled", { aborted: false }, promptMock.ctx);
    await flushMicroAndMacroTasks();
    expect(promptSpy).not.toHaveBeenCalled();
    promptHarness.emit("ui_prompt_end", {}, promptMock.ctx);

    // Mid-flight session_tree aborts and does NOT append stale usage
    let resolveLate!: (value: unknown) => void;
    let capturedSignal: AbortSignal | undefined;
    const treeMock = makeMockCtx({
      cwd,
      streamSimple: (_model, _context, options) => {
        capturedSignal = options.signal;
        return { result: () => new Promise((resolve) => { resolveLate = resolve; }) };
      },
    });
    const treeHarness = createExtensionHarness(env, () => treeMock.advanceLeafId());
    treeHarness.emit("session_start", {}, treeMock.ctx);
    treeHarness.emit("before_agent_start", { messageType: "user", prompt: "Fix test" }, treeMock.ctx);
    treeHarness.emit("agent_settled", { aborted: false }, treeMock.ctx);
    await flushMicroAndMacroTasks();

    treeMock.setLeafId("other-branch-leaf");
    treeHarness.emit("session_tree", {}, treeMock.ctx);
    expect(capturedSignal?.aborted).toBe(true);
    resolveLate({
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Stale branch suggestion" }],
      usage: { input: 100, output: 10, totalTokens: 110, cost: { total: 0.001 } },
    });
    await flushMicroAndMacroTasks();
    expect(treeHarness.usageRecords).toHaveLength(0);

    // session_shutdown clears state cleanly for /reload
    treeHarness.emit("session_shutdown", {}, treeMock.ctx);
    const editor = treeMock.getEditor();
    editor?.handleInput("\t");
    expect(editor?.getText()).toBe("");
  });

  it("passes non-disabled session skills to main-session prompt suggestions, rejects disabled/unlisted /skill: outputs, and accepts valid /skill: via Tab", async () => {
    vi.useFakeTimers();
    const teaHome = makeTempDir("tea-sug-skills-home-");
    const cwd = makeTempDir("tea-sug-skills-cwd-");
    const env = { TEA_HOME: teaHome };
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({ mounts: { skillTiers: [{ match: { nameGlob: "secret-skill" }, tier: "disabled" }] } }),
      "utf8",
    );

    const capturedPrompts: string[] = [];
    const capturedOptions: Array<{ reasoning?: unknown }> = [];
    const replies = ["/skill:secret-skill run it", "/skill:review-code check auth.ts"];
    const mock = makeMockCtx({
      cwd,
      entries: [
        { type: "message", message: { role: "user", content: "Ready to review the auth changes" } },
        { type: "message", message: { role: "assistant", content: [{ type: "text", text: "Auth edits are complete." }], stopReason: "stop" } },
      ],
      model: { provider: "openai", id: "gpt-5", reasoning: true },
      streamSimple: (_model, context, options) => {
        const msg = (context as { messages?: Array<{ content?: string }> }).messages?.[0]?.content ?? "";
        capturedPrompts.push(msg);
        capturedOptions.push(options);
        const text = replies.shift() ?? "";
        return {
          result: async () => ({
            role: "assistant",
            stopReason: "stop",
            content: [{ type: "text", text }],
            usage: { input: 20, output: 6, totalTokens: 26, cost: { total: 0.0001 } },
          }),
        };
      },
    });
    const harness = createExtensionHarness(env, () => mock.advanceLeafId(), [
      { name: "skill:review-code", description: "Review code changes", source: "skill", sourceInfo: { path: "review-code/SKILL.md" } },
      { name: "skill:secret-skill", description: "Disabled skill", source: "skill", sourceInfo: { path: "secret-skill/SKILL.md" } },
      { name: "btw", description: "Not a skill", source: "extension" },
    ]);

    harness.emit("session_start", {}, mock.ctx);

    // 1. Disabled skill is omitted from prompt and rejected even if hallucinated by model
    harness.emit("before_agent_start", { messageType: "user", prompt: "Finished implementing auth" }, mock.ctx);
    harness.emit("agent_settled", { aborted: false }, mock.ctx);
    await flushMicroAndMacroTasks();
    expect(capturedPrompts[0]).toContain("- /skill:review-code: Review code changes");
    expect(capturedPrompts[0]).not.toContain("secret-skill");
    expect(capturedOptions[0]?.reasoning).toBe("minimal");
    const editor = mock.getEditor()!;
    editor.handleInput("\t");
    expect(editor.getText()).toBe("");

    // 2. Allowed skill suggestion is accepted via Tab cleanly
    harness.emit("before_agent_start", { messageType: "user", prompt: "Ready for review" }, mock.ctx);
    harness.emit("agent_settled", { aborted: false }, mock.ctx);
    await flushMicroAndMacroTasks();
    editor.handleInput("\t");
    expect(editor.getText()).toBe("/skill:review-code check auth.ts");
  });

  it("redacts/sanitizes streamSimple errors in /suggestions status and aborts hung requests on PROMPT_SUGGESTION_TIMEOUT_MS", async () => {
    vi.useFakeTimers();
    const teaHome = makeTempDir("tea-sug-err-home-");
    const cwd = makeTempDir("tea-sug-err-cwd-");
    const env = { TEA_HOME: teaHome };
    const secret = `sk-ant-api03-${"E".repeat(32)}`;

    // 1. Non-abort streamSimple error is sanitized & secret-redacted in /suggestions status
    const errMock = makeMockCtx({
      cwd,
      streamSimple: () => ({
        result: async () => {
          throw new Error(`upstream fail ${secret}\x1b]0;pwn\x07\u202e`);
        },
      }),
    });
    const errHarness = createExtensionHarness(env);
    errHarness.emit("session_start", {}, errMock.ctx);
    errHarness.emit("before_agent_start", { messageType: "user", prompt: "Check build" }, errMock.ctx);
    errHarness.emit("agent_settled", { aborted: false }, errMock.ctx);
    await flushMicroAndMacroTasks();
    await errHarness.runCommand("suggestions", "status", errMock.ctx);
    const statusNote = errMock.notifications.at(-1)!;
    expect(statusNote.level).toBe("warning");
    expect(statusNote.message).not.toContain(secret);
    expect(statusNote.message).toContain("[REDACTED:");
    expect(statusNote.message).not.toContain("\x1b]");
    expect(statusNote.message).not.toMatch(/[\u202a-\u202e]/);

    // 2. Hung streamSimple aborts after PROMPT_SUGGESTION_TIMEOUT_MS
    let timeoutSignal: AbortSignal | undefined;
    const hungMock = makeMockCtx({
      cwd,
      streamSimple: (_m, _ctx, opts) => {
        timeoutSignal = opts.signal;
        return {
          result: () =>
            new Promise((_res, rej) => {
              opts.signal?.addEventListener("abort", () => rej(new Error("aborted")), { once: true });
            }),
        };
      },
    });
    const hungHarness = createExtensionHarness(env);
    hungHarness.emit("session_start", {}, hungMock.ctx);
    hungHarness.emit("before_agent_start", { messageType: "user", prompt: "Check build" }, hungMock.ctx);
    hungHarness.emit("agent_settled", { aborted: false }, hungMock.ctx);
    await flushMicroAndMacroTasks();
    expect(timeoutSignal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(PROMPT_SUGGESTION_TIMEOUT_MS);
    expect(timeoutSignal?.aborted).toBe(true);
  });

  it("skips scheduling when draft is non-empty, aborts in-flight generation on typing, forwards session state & command allowlist, and supports /suggestions model", async () => {
    vi.useFakeTimers();
    const teaHome = makeTempDir("tea-sug-smart-home-");
    const cwd = makeTempDir("tea-sug-smart-cwd-");
    const env = { TEA_HOME: teaHome };
    const capturedPrompts: string[] = [];
    let activeSignal: AbortSignal | undefined;
    let resolveInFlight!: (val: unknown) => void;
    let mode: "hang" | "reply" = "reply";

    const fastModel = { provider: "openai", id: "gpt-4o-mini" };
    const entries = [
      { type: "custom", customType: "tea-turn-header", data: { text: "older", skillName: "stale-skill" } },
      { type: "custom", customType: "tea-plan-state", data: { phase: "reviewing", planId: "20261222-test-plan", revision: 1 } },
      { type: "custom", customType: "tea-turn-header", data: { text: "review", skillName: "write-plan" } },
      { type: "message", message: { role: "user", content: "Prepare plan" } },
      { type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Plan ready for review." }] } },
      { type: "custom_message", customType: "tea-gate-blocked", content: "gate failed", display: true },
    ];

    const streamSpy = vi.fn((_m: unknown, context: { messages: Array<{ content: string }> }, opts: { signal?: AbortSignal }) => {
      capturedPrompts.push(context.messages[0]?.content ?? "");
      activeSignal = opts.signal;
      if (mode === "hang") {
        return { result: () => new Promise((resolve) => { resolveInFlight = resolve; }) };
      }
      return {
        result: async () => ({
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: "/plan approve" }],
          usage: { input: 20, output: 4, totalTokens: 24, cost: { total: 0.0001 } },
        }),
      };
    });

    const mock = makeMockCtx({
      cwd,
      entries,
      availableModels: [{ provider: "openai", id: "gpt-5" }, fastModel],
      authedProviders: new Set(["openai"]),
      streamSimple: streamSpy as never,
    });
    const harness = createExtensionHarness(env, () => mock.advanceLeafId(), [
      { name: "plan", description: "Plan mode", source: "extension" },
      { name: "clear", description: "Clear session", source: "extension" },
    ]);
    harness.emit("session_start", {}, mock.ctx);
    const editor = mock.getEditor()!;

    // 1. Non-empty draft at agent_settled skips background generation completely
    editor.setText("already typing");
    harness.emit("before_agent_start", { messageType: "user", prompt: "Prepare plan" }, mock.ctx);
    harness.emit("agent_settled", { aborted: false }, mock.ctx);
    await flushMicroAndMacroTasks();
    expect(streamSpy).not.toHaveBeenCalled();

    // 2. Empty draft generates suggestion with <session_state> and allows whitelisted /plan approve
    editor.setText("");
    harness.emit("before_agent_start", { messageType: "user", prompt: "Prepare plan" }, mock.ctx);
    harness.emit("agent_settled", { aborted: false }, mock.ctx);
    await flushMicroAndMacroTasks();
    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect(capturedPrompts[0]).toContain("plan_phase: reviewing");
    expect(capturedPrompts[0]).toContain("last_skill: write-plan");
    expect(capturedPrompts[0]).not.toContain("stale-skill");
    expect(capturedPrompts[0]).toContain("last_gate: blocked");
    expect(capturedPrompts[0]).toContain("/plan");
    expect(capturedPrompts[0]).not.toContain("/clear");
    editor.handleInput("\x1b[C");
    expect(editor.getText()).toBe("/plan approve");

    // 3. Typing mid-flight aborts pending streamSimple and prevents stale usage
    mode = "hang";
    editor.setText("");
    harness.emit("before_agent_start", { messageType: "user", prompt: "Prepare plan" }, mock.ctx);
    harness.emit("agent_settled", { aborted: false }, mock.ctx);
    await flushMicroAndMacroTasks();
    expect(streamSpy).toHaveBeenCalledTimes(2);
    expect(activeSignal?.aborted).toBe(false);
    const usageCountBefore = harness.usageRecords.length;
    editor.handleInput("a");
    expect(activeSignal?.aborted).toBe(true);
    resolveInFlight({
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Late suggestion" }],
      usage: { input: 20, output: 4, totalTokens: 24, cost: { total: 0.0001 } },
    });
    await flushMicroAndMacroTasks();
    expect(harness.usageRecords.length).toBe(usageCountBefore);

    // 4. /suggestions model sets valid model, rejects unknown model fail-closed, and resets Layer 2 inherited model
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({ promptSuggestion: { enabled: true, model: "openai/missing-layer2-model" } }),
      "utf8",
    );
    await harness.runCommand("suggestions", "model openai/unknown-model", mock.ctx);
    expect(mock.notifications.at(-1)?.level).toBe("error");

    await harness.runCommand("suggestions", "model openai/gpt-4o-mini", mock.ctx);
    expect(mock.notifications.at(-1)?.level).toBe("info");
    expect(JSON.parse(readFileSync(join(teaHome, "tea.local.json"), "utf8"))).toEqual({
      promptSuggestion: { model: "openai/gpt-4o-mini" },
    });

    await harness.runCommand("suggestions", "model reset", mock.ctx);
    expect(mock.notifications.at(-1)?.level).toBe("info");
    expect(JSON.parse(readFileSync(join(teaHome, "tea.local.json"), "utf8"))).toEqual({
      promptSuggestion: { model: null },
    });
    // Effective config now clears Layer 2's broken model and falls back to current session model
    await harness.runCommand("suggestions", "status", mock.ctx);
    expect(mock.notifications.at(-1)?.level).toBe("info");
    expect(mock.notifications.at(-1)?.message).toContain("current session model");
    expect(mock.notifications.at(-1)?.message).not.toContain("missing-layer2-model");
  });

  it("supports three-state /suggestions on|manual|off, TEA_PROMPT_SUGGESTIONS env override, double-Tab manual trigger, and consecutive Esc snooze", async () => {
    vi.useFakeTimers();
    const teaHome = makeTempDir("tea-sug-dtab-home-");
    const cwd = makeTempDir("tea-sug-dtab-cwd-");
    const env = { TEA_HOME: teaHome };
    let resolveManual!: (val: unknown) => void;
    let activeSignal: AbortSignal | undefined;
    let replyText = "Run pnpm test";
    let deferStream = true;

    const streamSpy = vi.fn((_m: unknown, _ctx: unknown, opts: { signal?: AbortSignal }) => {
      activeSignal = opts.signal;
      if (deferStream) {
        return { result: () => new Promise((resolve) => { resolveManual = resolve; }) };
      }
      return {
        result: async () => ({
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: replyText }],
          usage: { input: 30, output: 6, totalTokens: 36, cost: { total: 0.0002 } },
        }),
      };
    });

    const mock = makeMockCtx({ cwd, streamSimple: streamSpy });
    const harness = createExtensionHarness(env, () => mock.advanceLeafId());
    harness.emit("session_start", {}, mock.ctx);
    const editor = mock.getEditor()!;
    const onSubmit = vi.fn();
    editor.onSubmit = onSubmit;

    // 1. /suggestions off completely disables BOTH auto and double-Tab manual trigger
    await harness.runCommand("suggestions", "off", mock.ctx);
    harness.emit("before_agent_start", { messageType: "user", prompt: "Fix test" }, mock.ctx);
    harness.emit("agent_settled", { aborted: false }, mock.ctx);
    await flushMicroAndMacroTasks();
    expect(streamSpy).not.toHaveBeenCalled();

    editor.handleInput("\t");
    await vi.advanceTimersByTimeAsync(150);
    editor.handleInput("\t");
    expect(streamSpy).not.toHaveBeenCalled();
    expect(stripTerminalSequences(editor.render(80)[2] ?? "")).not.toContain("Suggesting…");

    // 1b. /suggestions manual disables auto but enables empty-editor double-Tab trigger
    await harness.runCommand("suggestions", "manual", mock.ctx);
    expect(JSON.parse(readFileSync(join(teaHome, "tea.local.json"), "utf8"))).toEqual({
      promptSuggestion: { enabled: false, mode: "manual" },
    });
    harness.emit("before_agent_start", { messageType: "user", prompt: "Fix test" }, mock.ctx);
    harness.emit("agent_settled", { aborted: false }, mock.ctx);
    await flushMicroAndMacroTasks();
    expect(streamSpy).not.toHaveBeenCalled();

    await harness.runCommand("suggestions", "status", mock.ctx);
    expect(mock.notifications.at(-1)?.message).toContain("manual");
    expect(mock.notifications.at(-1)?.message).toContain("Tab×2");

    // 2. Single Tab or slow Tabs (>= 500ms) or Tab->Esc->Tab do NOT trigger manual suggestion or /rewind
    await vi.advanceTimersByTimeAsync(600);
    editor.handleInput("\t");
    expect(streamSpy).not.toHaveBeenCalled();
    expect(editor.getText()).toBe("");
    await vi.advanceTimersByTimeAsync(600);
    editor.handleInput("\t");
    expect(streamSpy).not.toHaveBeenCalled();
    editor.handleInput("\x1b"); // Esc cancels Tab window
    editor.handleInput("\t");
    expect(streamSpy).not.toHaveBeenCalled();
    // Esc -> Tab -> Esc must NOT fire /rewind
    editor.handleInput("\x1b");
    editor.handleInput("\t");
    editor.handleInput("\x1b");
    expect(onSubmit).not.toHaveBeenCalled();

    // 3. Double Tab within 500ms triggers manual suggestion in manual mode,
    //    displays dimmed "Suggesting…" without accepting it on Tab/RightArrow, then accepts real suggestion on Tab
    await vi.advanceTimersByTimeAsync(600);
    editor.handleInput("\t");
    await vi.advanceTimersByTimeAsync(150);
    editor.handleInput("\t");
    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect(stripTerminalSequences(editor.render(80)[2] ?? "")).toContain("Suggesting…");
    editor.handleInput("\t");
    editor.handleInput("\x1b[C");
    expect(editor.getText()).toBe("");
    expect(streamSpy).toHaveBeenCalledTimes(1); // no duplicate request while loading

    resolveManual({
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Run pnpm test" }],
      usage: { input: 40, output: 5, totalTokens: 45, cost: { total: 0.0002 } },
    });
    await flushMicroAndMacroTasks();
    expect(stripTerminalSequences(editor.render(80)[2] ?? "")).toContain("Run pnpm test");
    expect(harness.usageRecords).toHaveLength(1);
    editor.handleInput("\t");
    expect(editor.getText()).toBe("Run pnpm test");
    expect(onSubmit).not.toHaveBeenCalled();

    // 4. Dismissing a visible suggestion with Esc, then double-Tab regenerates; pressing Esc while "Suggesting…" cancels without firing /rewind
    editor.setText("");
    editor.handleInput("\x1b"); // dismiss previous visible suggestion
    await vi.advanceTimersByTimeAsync(600);
    editor.handleInput("\t");
    await vi.advanceTimersByTimeAsync(100);
    editor.handleInput("\t");
    expect(streamSpy).toHaveBeenCalledTimes(2);
    expect(activeSignal?.aborted).toBe(false);
    editor.handleInput("\x1b");
    expect(activeSignal?.aborted).toBe(true);
    expect(stripTerminalSequences(editor.render(80)[2] ?? "")).not.toContain("Suggesting…");
    expect(onSubmit).not.toHaveBeenCalled();

    // 5. Typing while "Suggesting…" is in-flight aborts generation and clears placeholder
    await vi.advanceTimersByTimeAsync(600);
    editor.handleInput("\t");
    await vi.advanceTimersByTimeAsync(100);
    editor.handleInput("\t");
    expect(streamSpy).toHaveBeenCalledTimes(3);
    expect(activeSignal?.aborted).toBe(false);
    editor.handleInput("x");
    expect(activeSignal?.aborted).toBe(true);
    expect(editor.getText()).toBe("x");

    // 6. Double-Tab promotes an already in-flight auto generation instead of issuing a duplicate call
    editor.setText("");
    await harness.runCommand("suggestions", "on", mock.ctx);
    harness.emit("before_agent_start", { messageType: "user", prompt: "Fix test" }, mock.ctx);
    harness.emit("agent_settled", { aborted: false }, mock.ctx);
    await flushMicroAndMacroTasks();
    expect(streamSpy).toHaveBeenCalledTimes(4);
    expect(stripTerminalSequences(editor.render(80)[2] ?? "")).not.toContain("Suggesting…");
    await vi.advanceTimersByTimeAsync(600);
    editor.handleInput("\t");
    await vi.advanceTimersByTimeAsync(100);
    editor.handleInput("\t");
    expect(streamSpy).toHaveBeenCalledTimes(4);
    expect(stripTerminalSequences(editor.render(80)[2] ?? "")).toContain("Suggesting…");
    resolveManual({
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "NONE" }],
    });
    await flushMicroAndMacroTasks();
    expect(stripTerminalSequences(editor.render(80)[2] ?? "")).not.toContain("Suggesting…");
    expect(mock.notifications.at(-1)?.message).toContain("No next-step suggestion");

    // 7. Manual double-Tab with empty conversation notifies cleanly without calling model
    deferStream = false;
    replyText = "Should not run";
    const emptyMock = makeMockCtx({ cwd, entries: [], streamSimple: streamSpy });
    const emptyHarness = createExtensionHarness(env);
    emptyHarness.emit("session_start", {}, emptyMock.ctx);
    const emptyEditor = emptyMock.getEditor()!;
    emptyEditor.handleInput("\t");
    await vi.advanceTimersByTimeAsync(100);
    emptyEditor.handleInput("\t");
    expect(streamSpy).toHaveBeenCalledTimes(4);
    expect(emptyMock.notifications.at(-1)?.message).toContain("No conversation context yet");

    // 8. Manual double-Tab fails closed on broken configured model in manual mode
    await harness.runCommand("suggestions", "manual", mock.ctx);
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({ promptSuggestion: { enabled: false, mode: "manual", model: "openai/missing-manual-model" } }),
      "utf8",
    );
    await vi.advanceTimersByTimeAsync(600);
    editor.handleInput("\t");
    await vi.advanceTimersByTimeAsync(100);
    editor.handleInput("\t");
    expect(streamSpy).toHaveBeenCalledTimes(4);
    expect(mock.notifications.at(-1)?.level).toBe("warning");
    expect(mock.notifications.at(-1)?.message).toContain("promptSuggestion.model");
    await harness.runCommand("suggestions", "status", mock.ctx);
    expect(mock.notifications.at(-1)?.level).toBe("warning");
    expect(mock.notifications.at(-1)?.message).toContain("promptSuggestion.model");

    // 9. Consecutive Esc dismissals (2x) pause auto suggestions for the session and /suggestions on resumes
    const snoozeHome = makeTempDir("tea-sug-snooze-home-");
    const snoozeSpy = vi.fn(() => ({
      result: async () => ({
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Verify token refresh edge case" }],
      }),
    }));
    const snoozeMock = makeMockCtx({ cwd, streamSimple: snoozeSpy });
    const snoozeHarness = createExtensionHarness({ TEA_HOME: snoozeHome }, () => snoozeMock.advanceLeafId());
    snoozeHarness.emit("session_start", {}, snoozeMock.ctx);
    const snoozeEditor = snoozeMock.getEditor()!;

    // Turn 1: visible suggestion shows first-turn /suggestions off hint on wide terminal -> dismiss #1
    snoozeHarness.emit("before_agent_start", { messageType: "user", prompt: "Fix auth" }, snoozeMock.ctx);
    snoozeHarness.emit("agent_settled", { aborted: false }, snoozeMock.ctx);
    await flushMicroAndMacroTasks();
    expect(snoozeSpy).toHaveBeenCalledTimes(1);
    expect(stripTerminalSequences(snoozeEditor.render(120)[2] ?? "")).toContain("/suggestions off");
    snoozeEditor.handleInput("\x1b");

    // Turn 1b: non-consecutive Esc check — submitting own input without Esc resets the streak
    snoozeHarness.emit("before_agent_start", { messageType: "user", prompt: "Fix auth mid" }, snoozeMock.ctx);
    snoozeHarness.emit("agent_settled", { aborted: false }, snoozeMock.ctx);
    await flushMicroAndMacroTasks();
    expect(snoozeSpy).toHaveBeenCalledTimes(2);
    expect(stripTerminalSequences(snoozeEditor.render(120)[2] ?? "")).not.toContain("/suggestions off");
    snoozeHarness.emit("input", { text: "my own prompt" }, snoozeMock.ctx); // did NOT press Esc -> streak resets to 0

    // Turn 2a: dismiss #1 of new consecutive streak -> NOT paused yet
    snoozeHarness.emit("before_agent_start", { messageType: "user", prompt: "Fix auth 2a" }, snoozeMock.ctx);
    snoozeHarness.emit("agent_settled", { aborted: false }, snoozeMock.ctx);
    await flushMicroAndMacroTasks();
    expect(snoozeSpy).toHaveBeenCalledTimes(3);
    snoozeEditor.handleInput("\x1b");
    expect(snoozeMock.notifications.at(-1)?.message ?? "").not.toContain("paused for this session");

    // Turn 2b: dismiss #2 consecutively -> triggers session snooze toast + surfaced in /suggestions status
    snoozeHarness.emit("before_agent_start", { messageType: "user", prompt: "Fix auth 2b" }, snoozeMock.ctx);
    snoozeHarness.emit("agent_settled", { aborted: false }, snoozeMock.ctx);
    await flushMicroAndMacroTasks();
    expect(snoozeSpy).toHaveBeenCalledTimes(4);
    snoozeEditor.handleInput("\x1b");
    expect(snoozeMock.notifications.at(-1)?.message).toContain("paused for this session");
    await snoozeHarness.runCommand("suggestions", "status", snoozeMock.ctx);
    expect(snoozeMock.notifications.at(-1)?.message).toContain("paused for this session");

    // Turn 3: auto suggestion is paused
    snoozeHarness.emit("before_agent_start", { messageType: "user", prompt: "Fix auth 3" }, snoozeMock.ctx);
    snoozeHarness.emit("agent_settled", { aborted: false }, snoozeMock.ctx);
    await flushMicroAndMacroTasks();
    expect(snoozeSpy).toHaveBeenCalledTimes(4);

    // /suggestions on clears session snooze and resumes auto generation
    await snoozeHarness.runCommand("suggestions", "on", snoozeMock.ctx);
    snoozeHarness.emit("before_agent_start", { messageType: "user", prompt: "Fix auth 4" }, snoozeMock.ctx);
    snoozeHarness.emit("agent_settled", { aborted: false }, snoozeMock.ctx);
    await flushMicroAndMacroTasks();
    expect(snoozeSpy).toHaveBeenCalledTimes(5);

    // 10. TEA_PROMPT_SUGGESTIONS=off env override disables both auto and double-Tab regardless of config,
    //     and TEA_PROMPT_SUGGESTIONS=on suppresses misleading inline "/suggestions off" hint
    const envOffSpy = vi.fn();
    const envOffMock = makeMockCtx({ cwd, streamSimple: envOffSpy });
    const envOffHarness = createExtensionHarness({ TEA_HOME: snoozeHome, TEA_PROMPT_SUGGESTIONS: "off" });
    envOffHarness.emit("session_start", {}, envOffMock.ctx);
    const envOffEditor = envOffMock.getEditor()!;
    envOffHarness.emit("before_agent_start", { messageType: "user", prompt: "Fix auth" }, envOffMock.ctx);
    envOffHarness.emit("agent_settled", { aborted: false }, envOffMock.ctx);
    await flushMicroAndMacroTasks();
    envOffEditor.handleInput("\t");
    await vi.advanceTimersByTimeAsync(100);
    envOffEditor.handleInput("\t");
    expect(envOffSpy).not.toHaveBeenCalled();
    await envOffHarness.runCommand("suggestions", "status", envOffMock.ctx);
    expect(envOffMock.notifications.at(-1)?.message).toContain("TEA_PROMPT_SUGGESTIONS=off");

    const envOnHome = makeTempDir("tea-sug-envon-home-");
    const envOnMock = makeMockCtx({ cwd, streamSimple: snoozeSpy });
    const envOnHarness = createExtensionHarness({ TEA_HOME: envOnHome, TEA_PROMPT_SUGGESTIONS: "on" });
    envOnHarness.emit("session_start", {}, envOnMock.ctx);
    envOnHarness.emit("before_agent_start", { messageType: "user", prompt: "Fix auth" }, envOnMock.ctx);
    envOnHarness.emit("agent_settled", { aborted: false }, envOnMock.ctx);
    await flushMicroAndMacroTasks();
    expect(stripTerminalSequences(envOnMock.getEditor()!.render(120)[2] ?? "")).not.toContain("/suggestions off");
  });

  it("supports prefix-preserving inline ghost text, 1..3 multi-candidate Tab cycling, zero-cost /reload & session_tree restore, and Mode A cache-miss bypass", async () => {
    const teaHome = makeTempDir("tea-sug-v2-home-");
    const cwd = makeTempDir("tea-sug-v2-cwd-");
    const env = { TEA_HOME: teaHome };
    const entries = [
      { type: "message", id: "u1", message: { role: "user", content: "Fix auth validation" } },
      { type: "message", id: "a1", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Fixed auth validation." }] } },
    ];

    const streamSpy = vi.fn(() => ({
      result: async () => ({
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "运行 pnpm test\n提交这次改动\n继续排查边界用例" }],
        usage: { input: 50, output: 18, totalTokens: 68, cost: { total: 0.0003 } },
      }),
    }));

    const mock = makeMockCtx({ cwd, entries, streamSimple: streamSpy });
    const harness = createExtensionHarness(env, () => mock.advanceLeafId());
    harness.emit("session_start", {}, mock.ctx);
    harness.emit("before_agent_start", { messageType: "user", prompt: "Fix auth validation" }, mock.ctx);
    harness.emit("agent_settled", { aborted: false }, mock.ctx);
    await new Promise((r) => setTimeout(r, 30));
    expect(streamSpy).toHaveBeenCalledTimes(1);

    const editor = mock.getEditor()!;

    // 1. Empty editor shows candidate #1 with multi-candidate badge (· 1/3) and zero wrapping at cols 60 & 120
    for (const cols of [60, 120]) {
      const rendered = await renderInVirtualTerminal(
        editor.render(cols).map((line) => line.replace(/\x1b_[^\x07]*\x07/g, "")),
        { cols },
      );
      expect(rendered.wrappedRows).toEqual([]);
      expect(rendered.rows[2]).toContain("运行 pnpm test");
      if (cols === 120) expect(rendered.rows[2]).toContain("· 1/3");
    }

    // 2. Typing prefix of candidate #2 ("提交") switches live ghost to candidate #2's suffix ("这次改动")
    editor.setText("提交");
    for (const cols of [60, 120]) {
      const rendered = await renderInVirtualTerminal(
        editor.render(cols).map((line) => line.replace(/\x1b_[^\x07]*\x07/g, "")),
        { cols },
      );
      expect(rendered.wrappedRows).toEqual([]);
      expect(rendered.rows[2]).toContain("提交这次改动");
    }
    editor.handleInput("\t");
    expect(editor.getText()).toBe("提交这次改动");

    // 3. Just-accepted multi-candidate shows "Tab 2 more" and re-pressing Tab cycles #2 -> #3 -> #1 -> #2
    expect(stripTerminalSequences(editor.render(100)[2] ?? "")).toContain("Tab 2 more");
    editor.handleInput("\t");
    expect(editor.getText()).toBe("继续排查边界用例");
    editor.handleInput("\t");
    expect(editor.getText()).toBe("运行 pnpm test");
    editor.handleInput("\t");
    expect(editor.getText()).toBe("提交这次改动");

    // 4. Editing the accepted draft exits cycling immediately
    editor.handleInput("!");
    expect(editor.getText()).toBe("提交这次改动!");
    expect(stripTerminalSequences(editor.render(100)[2] ?? "")).not.toContain("Tab 2 more");

    // 5. Clearing back to "" restores ghost; Esc while typing a matching prefix dismisses ghost without erasing typed text
    editor.setText("");
    expect(stripTerminalSequences(editor.render(100)[2] ?? "")).toContain("运行 pnpm test");

    // 6. /reload (new extension instance on same teaHome+cwd+sessionId+anchor) restores cached suggestions at ZERO LLM cost
    const reloadMock = makeMockCtx({ cwd, entries, streamSimple: streamSpy });
    const reloadHarness = createExtensionHarness(env);
    reloadHarness.emit("session_start", {}, reloadMock.ctx);
    expect(streamSpy).toHaveBeenCalledTimes(1);
    const reloadedEditor = reloadMock.getEditor()!;
    expect(stripTerminalSequences(reloadedEditor.render(100)[2] ?? "")).toContain("运行 pnpm test");

    // 6b. Turning /suggestions off prevents /reload and session_tree from auto-resurrecting cached suggestions
    await reloadHarness.runCommand("suggestions", "off", reloadMock.ctx);
    const offReloadMock = makeMockCtx({ cwd, entries, streamSimple: streamSpy });
    const offReloadHarness = createExtensionHarness(env);
    offReloadHarness.emit("session_start", {}, offReloadMock.ctx);
    const offEditor = offReloadMock.getEditor()!;
    expect(stripTerminalSequences(offEditor.render(100)[2] ?? "")).not.toContain("运行 pnpm test");
    offReloadHarness.emit("session_tree", {}, offReloadMock.ctx);
    expect(stripTerminalSequences(offEditor.render(100)[2] ?? "")).not.toContain("运行 pnpm test");
    await reloadHarness.runCommand("suggestions", "on", reloadMock.ctx);
    reloadHarness.emit("session_tree", {}, reloadMock.ctx);
    expect(stripTerminalSequences(reloadedEditor.render(100)[2] ?? "")).toContain("运行 pnpm test");

    // 7. Typing matching prefix then pressing Esc dismisses ghost while keeping typed text AND retires cache
    reloadedEditor.setText("运行");
    reloadedEditor.handleInput("\x1b");
    expect(reloadedEditor.getText()).toBe("运行");
    expect(stripTerminalSequences(reloadedEditor.render(100)[2] ?? "")).not.toContain("pnpm test");

    // Subsequent session_tree revisit on retired anchor does NOT resurrect dismissed suggestions
    reloadHarness.emit("session_tree", {}, reloadMock.ctx);
    reloadedEditor.setText("");
    expect(stripTerminalSequences(reloadedEditor.render(100)[2] ?? "")).not.toContain("运行 pnpm test");
  });

  it("supports double-Tab and auto suggestions after compaction and compacted-session resume, and clears stale suggestions on session_compact", async () => {
    vi.useFakeTimers();
    const teaHome = makeTempDir("tea-sug-compact-home-");
    const cwd = makeTempDir("tea-sug-compact-cwd-");
    const env = { TEA_HOME: teaHome };
    const capturedPrompts: string[] = [];

    let liveEntries: unknown[] = [
      { type: "message", id: "u1", message: { role: "user", content: "Fix auth validation" } },
      { type: "message", id: "a1", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Fixed auth validation." }] } },
    ];
    let replyText = "Pre-compaction suggestion";
    let leafId = "a1";
    let leafSeq = 1;
    let editorComponent: TeaPromptEditor | undefined;
    const notifications: Array<{ message: string; level: string }> = [];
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
    const model = { provider: "openai", id: "gpt-5" };
    const streamSpy = vi.fn((_m: unknown, context: { messages: Array<{ content: string }> }) => {
      capturedPrompts.push(context.messages[0]?.content ?? "");
      const text = replyText;
      return {
        result: async () => ({
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text }],
          usage: { input: 60, output: 10, totalTokens: 70, cost: { total: 0.0002 } },
        }),
      };
    });

    const ctx = {
      mode: "tui",
      hasUI: true,
      cwd,
      model,
      isIdle: () => true,
      hasPendingMessages: () => false,
      sessionManager: {
        getSessionId: () => "sess-compact-1",
        getLeafId: () => leafId,
        buildContextEntries: () => liveEntries,
        getBranch: () => liveEntries,
      },
      modelRegistry: {
        getAll: () => [model],
        hasConfiguredAuth: () => true,
        streamSimple: streamSpy,
      },
      ui: {
        theme: ANSI_THEME,
        notify: (message: string, level = "info") => notifications.push({ message, level }),
        setWidget: vi.fn(),
        getEditorComponent: () => editorComponent,
        setEditorComponent: (factory: ((...args: unknown[]) => TeaPromptEditor) | undefined) => {
          editorComponent = factory ? factory(fakeTui, fakeTheme, getKeybindings()) : undefined;
        },
      },
    } as unknown as ExtensionContext;

    const advanceLeaf = () => {
      leafSeq += 1;
      leafId = `leaf-${leafSeq}`;
    };
    const harness = createExtensionHarness(env, advanceLeaf);
    harness.emit("session_start", { reason: "startup" }, ctx);

    // 1. Pre-compaction turn generates visible suggestion; manual session_compact clears it cleanly
    harness.emit("before_agent_start", { messageType: "user", prompt: "Fix auth validation" }, ctx);
    harness.emit("agent_settled", { aborted: false }, ctx);
    await flushMicroAndMacroTasks();
    expect(stripTerminalSequences(editorComponent!.render(100)[2] ?? "")).toContain("Pre-compaction suggestion");

    liveEntries = [{ type: "compaction", id: "c1", summary: "## Goal\nFix auth validation\n## Progress\nDone. Next: run integration tests." }];
    leafId = "c1";
    harness.emit("session_compact", {}, ctx);
    expect(stripTerminalSequences(editorComponent!.render(100)[2] ?? "")).not.toContain("Pre-compaction suggestion");

    // 2. Double-Tab after full compaction ([compaction]) succeeds even when appendUsage advances leafId
    replyText = "Run integration tests";
    editorComponent!.handleInput("\t");
    await vi.advanceTimersByTimeAsync(100);
    editorComponent!.handleInput("\t");
    await flushMicroAndMacroTasks();
    expect(streamSpy).toHaveBeenCalledTimes(2);
    expect(capturedPrompts.at(-1)).toContain("<session_summary>");
    expect(capturedPrompts.at(-1)).toContain("Fix auth validation");
    expect(stripTerminalSequences(editorComponent!.render(100)[2] ?? "")).toContain("Run integration tests");

    // 3. Resuming a split-turn compacted session ([compaction, assistant]) in a fresh extension instance supports double-Tab
    editorComponent = undefined;
    liveEntries = [
      { type: "compaction", id: "c2", summary: "## Goal\nRefactor parser" },
      { type: "message", id: "a2", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Parser refactored." }] } },
    ];
    leafId = "c2";
    replyText = "Verify parser edge cases";
    const resumedHarness = createExtensionHarness(env, advanceLeaf);
    resumedHarness.emit("session_start", { reason: "resume" }, ctx);
    editorComponent!.handleInput("\t");
    await vi.advanceTimersByTimeAsync(100);
    editorComponent!.handleInput("\t");
    await flushMicroAndMacroTasks();
    expect(streamSpy).toHaveBeenCalledTimes(3);
    expect(capturedPrompts.at(-1)).toContain("<session_summary>");
    expect(capturedPrompts.at(-1)).toContain("<assistant>Parser refactored.</assistant>");
    expect(stripTerminalSequences(editorComponent!.render(100)[2] ?? "")).toContain("Verify parser edge cases");

    // 4. Mid-settle threshold auto-compaction preserves lastRunWasUserDriven so auto suggestion still runs on agent_settled
    replyText = "Add regression test for parser";
    resumedHarness.emit("before_agent_start", { messageType: "user", prompt: "Refactor parser" }, ctx);
    resumedHarness.emit("agent_start", {}, ctx);
    resumedHarness.emit("agent_end", {}, ctx);
    liveEntries = [
      { type: "compaction", id: "c3", summary: "## Goal\nRefactor parser" },
      { type: "message", id: "a3", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Finished refactor." }] } },
    ];
    leafId = "c3";
    resumedHarness.emit("session_compact", {}, ctx);
    resumedHarness.emit("agent_settled", { aborted: false }, ctx);
    await flushMicroAndMacroTasks();
    expect(streamSpy).toHaveBeenCalledTimes(4);
    expect(stripTerminalSequences(editorComponent!.render(100)[2] ?? "")).toContain("Add regression test for parser");
    expect(notifications.some((n) => n.message.includes("No conversation context yet"))).toBe(false);
  });
});

describe("Subdomain 5 extension lifecycles and terminal sanitization", () => {
  it("runs auto-update-ext session_start read-only check once per teaHome in TUI, tracks active ctx, skips RPC/disabled, handles /autoupdate check, and redacts errors", async () => {
    const teaHome = makeTempDir("tea-au-ext-home-");
    const cachedHome = makeTempDir("tea-au-ext-cached-");
    const disabledHome = makeTempDir("tea-au-ext-dis-");
    const cwd = makeTempDir("tea-au-ext-cwd-");
    writeFileSync(join(disabledHome, "tea.config.json"), JSON.stringify({ autoUpdate: { enabled: false } }), "utf8");
    const secret = `sk-ant-api03-${"U".repeat(32)}`;

    const checkSpy = vi.spyOn(autoUpdateCore, "checkForTeaUpdate");
    let resolveFirstCheck!: (outcome: autoUpdateCore.UpdateCheckOutcome) => void;
    checkSpy.mockImplementationOnce(
      () =>
        new Promise<autoUpdateCore.UpdateCheckOutcome>((resolve) => {
          resolveFirstCheck = resolve;
        }),
    );

    const makeAuHarness = (env: NodeJS.ProcessEnv) => {
      const handlers = new Map<string, Array<(e: unknown, ctx: ExtensionContext) => unknown>>();
      const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
      const pi = {
        on(ev: string, fn: (e: unknown, ctx: ExtensionContext) => unknown) {
          const list = handlers.get(ev) ?? [];
          list.push(fn);
          handlers.set(ev, list);
        },
        registerCommand(name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
          commands.set(name, def);
        },
      } as unknown as ExtensionAPI;
      registerAutoUpdateExtension(pi, env);
      return { handlers, commands };
    };

    const makeAuCtx = (mode: "tui" | "rpc") => {
      const notices: Array<{ msg: string; level: string }> = [];
      const ctx = {
        cwd,
        mode,
        hasUI: true,
        ui: { notify: (msg: string, level = "info") => notices.push({ msg, level }) },
      } as unknown as ExtensionContext;
      return { ctx, notices };
    };

    const h1 = makeAuHarness({ TEA_HOME: teaHome });
    // 1. RPC mode skips without consuming the once-per-teaHome slot
    const rpc = makeAuCtx("rpc");
    for (const fn of h1.handlers.get("session_start") ?? []) fn({}, rpc.ctx);
    expect(checkSpy).not.toHaveBeenCalled();

    // 2. First TUI session_start triggers read-only check once; if session switches before resolve, notifies the new active ctx
    const tui1 = makeAuCtx("tui");
    const tui2 = makeAuCtx("tui");
    for (const fn of h1.handlers.get("session_start") ?? []) fn({}, tui1.ctx);
    for (const fn of h1.handlers.get("session_start") ?? []) fn({}, tui2.ctx);
    resolveFirstCheck({
      status: "update_available",
      currentVersion: "0.13.0",
      latestVersion: "0.13.1",
      installKind: "npm-global",
      manualCommand: "npm install -g @futuretea/tea@0.13.1",
    });
    await vi.waitFor(() =>
      expect(tui2.notices.some((n) => n.msg.includes("Update available") && n.msg.includes("tea update"))).toBe(true),
    );
    expect(tui1.notices).toHaveLength(0);
    expect(checkSpy).toHaveBeenCalledTimes(1);

    // 3. Re-registering (/reload) + session_start for same teaHome does NOT re-trigger
    const h2 = makeAuHarness({ TEA_HOME: teaHome });
    for (const fn of h2.handlers.get("session_start") ?? []) fn({}, tui2.ctx);
    expect(checkSpy).toHaveBeenCalledTimes(1);

    // 4. Throttled check with newer cached latestVersion still shows a gentle one-time reminder
    checkSpy.mockResolvedValueOnce({ status: "skipped_throttle", currentVersion: "0.13.0", latestVersion: "0.14.0" });
    const hCached = makeAuHarness({ TEA_HOME: cachedHome });
    const cachedTui = makeAuCtx("tui");
    for (const fn of hCached.handlers.get("session_start") ?? []) fn({}, cachedTui.ctx);
    await vi.waitFor(() =>
      expect(cachedTui.notices.some((n) => n.msg.includes("Update available") && n.msg.includes("0.14.0"))).toBe(true),
    );

    // 5. session_shutdown clears activeCtx so a late-resolving check emits zero notifications
    const shutdownHome = makeTempDir("tea-au-ext-shutdown-");
    let resolveLateCheck!: (outcome: autoUpdateCore.UpdateCheckOutcome) => void;
    checkSpy.mockImplementationOnce(
      () =>
        new Promise<autoUpdateCore.UpdateCheckOutcome>((resolve) => {
          resolveLateCheck = resolve;
        }),
    );
    const hShutdown = makeAuHarness({ TEA_HOME: shutdownHome });
    const shutTui = makeAuCtx("tui");
    for (const fn of hShutdown.handlers.get("session_start") ?? []) fn({}, shutTui.ctx);
    for (const fn of hShutdown.handlers.get("session_shutdown") ?? []) fn({}, shutTui.ctx);
    resolveLateCheck({
      status: "update_available",
      currentVersion: "0.13.0",
      latestVersion: "0.14.0",
      installKind: "npm-global",
      manualCommand: "npm install -g @futuretea/tea@0.14.0",
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(shutTui.notices).toHaveLength(0);

    // 6. autoUpdate.enabled: false skips background check
    const hDis = makeAuHarness({ TEA_HOME: disabledHome });
    for (const fn of hDis.handlers.get("session_start") ?? []) fn({}, tui2.ctx);
    expect(checkSpy).toHaveBeenCalledTimes(3);

    // 7. /autoupdate check calls with force: true and sanitizes/redacts error output; invalid subcommand warns
    checkSpy.mockResolvedValueOnce({ status: "error", currentVersion: "0.13.0", error: `npm err ${secret}\x1b]0;bad\x07\u202e` });
    await h1.commands.get("autoupdate")!.handler("check", tui2.ctx);
    expect(checkSpy).toHaveBeenLastCalledWith(expect.objectContaining({ force: true }));
    const errNote = tui2.notices.at(-1)!;
    expect(errNote.level).toBe("warning");
    expect(errNote.msg).not.toContain(secret);
    expect(errNote.msg).toContain("[REDACTED:");
    expect(errNote.msg).not.toContain("\x1b]");

    await h1.commands.get("autoupdate")!.handler("unknown-arg", tui2.ctx);
    expect(tui2.notices.at(-1)?.level).toBe("warning");
    expect(tui2.notices.at(-1)?.msg).toContain("Usage: /autoupdate");
  });

  it("sanitizes startup header, collapsed skill bullet badges, and effort-ext caught error notifications", async () => {
    // 1. startup-header-ext sanitizes cwd and version
    const headerLines = renderTeaStartupHeaderLines(
      {
        version: "0.10.1\x1b]0;ver\x07\u202e",
        cwd: "/work/dir\x1b]52;c;YWJj\x07\n\u200fproj",
        agentCount: 1,
        enabledGateCount: 1,
        frameIndex: 5,
      },
      100,
      ANSI_THEME as never,
    );
    expect(headerLines.every((l) => !l.includes("\n"))).toBe(true);
    expect(headerLines.join("\n")).not.toContain("\x1b]");
    expect(headerLines.join("\n")).not.toMatch(/[\u200f\u202a-\u202e]/);

    // 2. skill-invocation collapsed bullet sanitizes skill names
    const bulletLines = formatSkillBulletLines(
      ["review\x1b]52;c;YWJj\x07\u202e\ncode"],
      80,
      ANSI_THEME,
      { expanded: false },
    );
    expect(bulletLines.every((l) => !l.includes("\n"))).toBe(true);
    expect(bulletLines.join("\n")).not.toContain("\x1b]");
    expect(bulletLines.join("\n")).not.toMatch(/[\u202a-\u202e]/);

    // 3. effort-ext redacts secrets and sanitizes escapes on caught triggerMainModelFlow error
    const secret = `sk-ant-api03-${"M".repeat(32)}`;
    const notices: Array<{ msg: string; level: string }> = [];
    const pi = {
      on() {},
      registerCommand() {},
      getThinkingLevel: () => "medium",
      setThinkingLevel() {},
      setModel: async () => true,
    } as unknown as ExtensionAPI;
    const triggerModel = registerEffortExtension(pi, { TEA_HOME: makeTempDir("tea-effort-err-") });
    const ctx = {
      cwd: makeTempDir("tea-effort-cwd-"),
      mode: "tui",
      hasUI: true,
      modelRegistry: {
        getAll() {
          throw new Error(`registry boom ${secret}\x1b]0;m\x07\u202e`);
        },
      },
      ui: { notify: (msg: string, level = "info") => notices.push({ msg, level }) },
    } as unknown as ExtensionContext;
    expect(triggerModel(ctx)).toBe(true);
    await vi.waitFor(() => expect(notices.length).toBeGreaterThan(0));
    expect(notices[0]?.msg).not.toContain(secret);
    expect(notices[0]?.msg).toContain("[REDACTED:");
    expect(notices[0]?.msg).not.toContain("\x1b]");
    expect(notices[0]?.msg).not.toMatch(/[\u202a-\u202e]/);
  });
});
