import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { resolveEffectiveConfig } from "../../src/core/config-layers.js";
import { groupModels, matchesModelGroupPattern } from "../../src/core/config/model-groups.js";
import { renderGroupedModelPicker } from "../../src/core/tui/model-picker-render.js";
import { GroupedModelPickerState, type PickerModelItem } from "../../src/core/tui/model-picker-state.js";
import {
  type FooterThemeAdapter,
  type FooterThemeColor,
  measureVisibleWidth,
  stripAnsi,
} from "../../src/core/tui-footer.js";
import { registerEffortExtension } from "../../src/extensions/effort-ext.js";
import { TeaPromptEditor } from "../../src/extensions/prompt-editor-ext.js";
import { installModelCommandInterceptor, parseModelSlashCommand } from "../../src/extensions/tui/model-picker-host.js";
import { registerTeaBuiltinExtensions } from "../../src/extensions/index.js";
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

const SAMPLE_MODELS: PickerModelItem[] = [
  { provider: "openai", id: "gpt-5", ref: "openai/gpt-5", reasoning: true, raw: { provider: "openai", id: "gpt-5", reasoning: true } },
  { provider: "openai", id: "gpt-4o-mini", ref: "openai/gpt-4o-mini", reasoning: false, raw: { provider: "openai", id: "gpt-4o-mini", reasoning: false } },
  { provider: "anthropic", id: "claude-sonnet-4", ref: "anthropic/claude-sonnet-4", reasoning: true, raw: { provider: "anthropic", id: "claude-sonnet-4", reasoning: true } },
  { provider: "anthropic", id: "claude-haiku-3.5", ref: "anthropic/claude-haiku-3.5", reasoning: false, raw: { provider: "anthropic", id: "claude-haiku-3.5", reasoning: false } },
  { provider: "google", id: "gemini-2.5-pro", ref: "google/gemini-2.5-pro", reasoning: true, raw: { provider: "google", id: "gemini-2.5-pro", reasoning: true } },
];

describe("Grouped model picker, custom groups, and cascading effort selection", () => {
  it("groups models by custom pinned groups first then alphabetically by provider, supporting exact & glob patterns", () => {
    expect(matchesModelGroupPattern(SAMPLE_MODELS[2]!, "anthropic/claude-sonnet-*")).toBe(true);
    expect(matchesModelGroupPattern(SAMPLE_MODELS[1]!, "*mini*")).toBe(true);
    expect(matchesModelGroupPattern(SAMPLE_MODELS[0]!, "claude-*")).toBe(false);

    const groups = groupModels(SAMPLE_MODELS, [
      { name: "Favorites", models: ["anthropic/claude-sonnet-4", "openai/gpt-5"] },
      { name: "Fast", models: ["*-mini", "*haiku*"] },
      { name: "EmptyGroup", models: ["nonexistent/*"] },
    ]);
    expect(groups.map((g) => ({ name: g.name, isCustom: g.isCustom, refs: g.models.map((m) => m.ref) }))).toEqual([
      { name: "Favorites", isCustom: true, refs: ["anthropic/claude-sonnet-4", "openai/gpt-5"] },
      { name: "Fast", isCustom: true, refs: ["openai/gpt-4o-mini", "anthropic/claude-haiku-3.5"] },
      { name: "google", isCustom: false, refs: ["google/gemini-2.5-pro"] },
    ]);

    // Layer 2–3 config merge for models.groups
    const teaHome = makeTempDir("tea-mg-home-");
    const repo = makeTempDir("tea-mg-repo-");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({ models: { groups: [{ name: "Pinned", models: ["openai/gpt-5"] }] } }),
      "utf8",
    );
    const resolved = resolveEffectiveConfig(teaHome, repo, { TEA_HOME: teaHome });
    expect(resolved.effective.models.groups).toEqual([{ name: "Pinned", models: ["openai/gpt-5"] }]);
  });

  it("supports search filtering, Tab group jumping, clear row, and width-safe rendering at 60/80/120 cols", async () => {
    const state = new GroupedModelPickerState({
      title: "Select Model",
      models: SAMPLE_MODELS,
      customGroups: [{ name: "Favorites", models: ["anthropic/claude-sonnet-4", "openai/gpt-5"] }],
      currentModelRef: "openai/gpt-5",
      defaultModelRef: "anthropic/claude-sonnet-4",
    });

    for (const cols of [60, 80, 120]) {
      const lines = renderGroupedModelPicker(state, cols, ANSI_THEME);
      expect(lines.every((l) => measureVisibleWidth(l) <= cols)).toBe(true);
      const vt = await renderInVirtualTerminal(lines, { cols, rows: lines.length + 2 });
      expect(vt.wrappedRows).toEqual([]);
      const plain = vt.rows.join("\n");
      expect(plain).toContain("Favorites");
      expect(plain).toContain("anthropic/claude-sonnet-4");
    }

    // Degenerate narrow width never overflows
    const tiny = renderGroupedModelPicker(state, 24, ANSI_THEME);
    expect(tiny.every((l) => measureVisibleWidth(l) <= 24)).toBe(true);

    // Tab jumps to next group (from Favorites -> anthropic); PageUp at first model clamps without wrapping
    const selected = () => state.snapshot.rows[state.snapshot.selectedRowIndex];
    expect(selected()?.kind).toBe("model");
    const firstModelIdx = state.snapshot.rows.findIndex((r) => r.kind === "model");
    state.handleInput("\x1b[5~"); // PageUp clamps to first model row (no wrap to bottom)
    expect(state.snapshot.selectedRowIndex).toBe(firstModelIdx);
    state.handleInput("\t");
    const afterTab = selected();
    expect(afterTab?.kind === "model" && afterTab.groupName).toBe("anthropic");

    // Typing filters live; Enter selects matched model
    for (const ch of "gemini") state.handleInput(ch);
    const renderedFiltered = renderGroupedModelPicker(state, 80, ANSI_THEME).map(stripAnsi).join("\n");
    expect(renderedFiltered).toContain("▾ google (1)");
    expect(renderedFiltered).toContain("gemini-2.5-pro");
    expect(renderedFiltered).not.toContain("gpt-5");
    const chosen = state.handleInput("\r");
    expect(chosen).toEqual({ kind: "select", item: SAMPLE_MODELS[4] });

    // Esc cancels
    expect(state.handleInput("\x1b")).toEqual({ kind: "cancel" });

    // Bracketed paste (including multi-chunk), Ctrl+W, Home/End, scrollByDelta, searchable clear row, and fixed viewport height
    const manyModels: PickerModelItem[] = Array.from({ length: 18 }, (_, i) => ({
      provider: "openai",
      id: `very-long-model-identifier-for-alignment-check-${i + 1}`,
      ref: `openai/very-long-model-identifier-for-alignment-check-${i + 1}`,
      reasoning: true,
    }));
    const richState = new GroupedModelPickerState({
      title: "Select Model",
      models: manyModels,
      currentModelRef: manyModels[0]!.ref,
      defaultModelRef: manyModels[0]!.ref,
      allowClear: true,
    });
    const topHeight = renderGroupedModelPicker(richState, 70, ANSI_THEME).length;
    const topText = renderGroupedModelPicker(richState, 70, ANSI_THEME).map(stripAnsi).join("\n");
    expect(topText).toContain("current");
    expect(topText).toContain("default");
    richState.scrollByDelta(8);
    const midHeight = renderGroupedModelPicker(richState, 70, ANSI_THEME).length;
    richState.handleInput("\x1b[F"); // End
    const bottomHeight = renderGroupedModelPicker(richState, 70, ANSI_THEME).length;
    expect(midHeight).toBe(topHeight);
    expect(bottomHeight).toBe(topHeight);

    // Multi-chunk bracketed paste strips embedded CSI sequences and matches clear override row
    richState.handleInput("\x1b[200~\x1b[32mclear\x1b[0m ");
    richState.handleInput("override\x1b[201~");
    expect(richState.snapshot.query).toBe("clear override");
    expect(richState.snapshot.rows.some((r) => r.kind === "clear")).toBe(true);
    richState.handleInput("\x17"); // Ctrl+W deletes last word
    expect(richState.snapshot.query).toBe("clear");
    richState.handleInput("\x15"); // Ctrl+U clears query
    expect(richState.snapshot.query).toBe("");
  });

  it("intercepts /model and /model <query> on editor submit without blocking unrelated commands", () => {
    expect(parseModelSlashCommand("/model")).toEqual({ matched: true });
    expect(parseModelSlashCommand("/model  sonnet ")).toEqual({ matched: true, query: "sonnet" });
    expect(parseModelSlashCommand("/models")).toEqual({ matched: false });
    expect(parseModelSlashCommand("/rewind")).toEqual({ matched: false });

    const passthrough: string[] = [];
    const intercepted: Array<string | undefined> = [];
    const editor: { onSubmit?: (text: string) => void } = {};
    installModelCommandInterceptor(editor, (q) => {
      intercepted.push(q);
      return true;
    });
    editor.onSubmit = (text) => passthrough.push(text);
    editor.onSubmit("/model sonnet");
    editor.onSubmit("/rewind");
    editor.onSubmit("hello");
    expect(intercepted).toEqual(["sonnet"]);
    expect(passthrough).toEqual(["/rewind", "hello"]);
  });

  it("cascades model -> effort -> single save prompt for main session Ctrl+L / /model and skips effort for non-reasoning models", async () => {
    const teaHome = makeTempDir("tea-main-cascade-home-");
    const repo = makeTempDir("tea-main-cascade-repo-");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({ models: { groups: [{ name: "Favorites", models: ["anthropic/claude-sonnet-4", "openai/gpt-4o-mini"] }] } }),
      "utf8",
    );

    const shortcuts = new Map<string, (ctx: ExtensionContext) => Promise<void> | void>();
    const handlers = new Map<string, Array<(e: unknown, ctx: ExtensionContext) => Promise<void> | void>>();
    let activeModel: unknown = SAMPLE_MODELS[0]!.raw;
    let thinkingLevel = "medium";
    const notices: Array<{ msg: string; level: string }> = [];
    const selectPrompts: Array<{ title: string; options: string[] }> = [];
    const selectAnswers: Array<string | undefined> = [];

    const pi = {
      on(event: string, fn: (e: unknown, ctx: ExtensionContext) => Promise<void> | void) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      registerCommand() {},
      registerShortcut(key: string, opts: { handler: (ctx: ExtensionContext) => Promise<void> | void }) {
        shortcuts.set(key, opts.handler);
      },
      async setModel(model: unknown) {
        activeModel = model;
        // Simulate Pi emitting model_select synchronously inside setModel
        for (const h of handlers.get("model_select") ?? []) {
          await h({ type: "model_select", model, source: "set" }, ctx);
        }
        return true;
      },
      getThinkingLevel: () => thinkingLevel,
      setThinkingLevel: (lvl: string) => {
        thinkingLevel = lvl;
      },
      getSettings: () => ({}),
    } as unknown as ExtensionAPI;

    const triggerModelCmd = registerEffortExtension(pi, { ...process.env, TEA_HOME: teaHome });
    // Must NOT register conflicting "ctrl+l" extension shortcut (reserved by Pi's app.model.select)
    expect(shortcuts.has("ctrl+l")).toBe(false);

    // TeaPromptEditor intercepts app.model.select (Ctrl+L) before super.handleInput
    let editorIntercepted = 0;
    const fakeEditor = new TeaPromptEditor(
      { requestRender() {} } as never,
      { borderColor: (s: string) => s, selectList: {} } as never,
      { matches: (data: string, action: string) => data === "\x0c" && action === "app.model.select" } as never,
      () => undefined,
      undefined,
      undefined,
      { onModelCommand: () => { editorIntercepted += 1; return true; } },
    );
    fakeEditor.handleInput("\x0c");
    expect(editorIntercepted).toBe(1);

    let customKeysToSend: string[] = [];
    const ctx = {
      cwd: repo,
      hasUI: true,
      mode: "tui",
      get model() {
        return activeModel;
      },
      modelRegistry: {
        getAll: () => SAMPLE_MODELS.map((m) => m.raw),
        hasConfiguredAuth: () => true,
      },
      ui: {
        notify(msg: string, level = "info") {
          notices.push({ msg, level });
        },
        async select(title: string, options: string[]) {
          selectPrompts.push({ title, options });
          return selectAnswers.shift();
        },
        async custom<T>(factory: (tui: { requestRender(): void }, theme: unknown, kb: unknown, done: (v: T) => void) => {
          capturesViewportInput?: boolean;
          handleInput(data: string): void;
        }): Promise<T> {
          return await new Promise<T>((resolve) => {
            const comp = factory({ requestRender() {} }, ANSI_THEME, {}, resolve);
            expect(comp.capturesViewportInput).toBe(true);
            for (const key of customKeysToSend) comp.handleInput(key);
          });
        },
      },
    } as unknown as ExtensionContext;

    // 1) Trigger main model flow (e.g. via TeaPromptEditor Ctrl+L): filter "sonnet" -> pick anthropic/claude-sonnet-4 -> cascade effort "high" -> Save ONCE
    customKeysToSend = [..."sonnet", "\r"];
    selectAnswers.push("high", "Save to settings.json (default)");
    expect(triggerModelCmd(ctx)).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect((activeModel as { id: string }).id).toBe("claude-sonnet-4");
    expect(thinkingLevel).toBe("high");
    // Only 2 selects: effort + single save prompt (NO duplicate model_select prompt!)
    expect(selectPrompts.map((p) => p.title)).toEqual([
      "Select effort for anthropic/claude-sonnet-4",
      "Save anthropic/claude-sonnet-4 (effort: high) to settings.json?",
    ]);
    expect(JSON.parse(readFileSync(join(teaHome, "settings.json"), "utf8"))).toEqual({
      defaultProvider: "anthropic",
      defaultModel: "claude-sonnet-4",
      defaultThinkingLevel: "high",
    });

    // 2) /model with query for non-reasoning model (openai/gpt-4o-mini) -> skips effort cascade -> session-only
    selectPrompts.length = 0;
    customKeysToSend = ["\r"];
    selectAnswers.push("Current session only");
    expect(triggerModelCmd(ctx, "4o-mini")).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect((activeModel as { id: string }).id).toBe("gpt-4o-mini");
    expect(selectPrompts.map((p) => p.title)).toEqual([
      "Save openai/gpt-4o-mini to settings.json?",
    ]);
    // settings.json stays unchanged because user picked "Current session only"
    expect(JSON.parse(readFileSync(join(teaHome, "settings.json"), "utf8")).defaultModel).toBe("claude-sonnet-4");
  });

  it("cascades model -> effort -> single save to tea.local.json via /agents model", async () => {
    const teaHome = makeTempDir("tea-agents-cascade-home-");
    const repo = makeTempDir("tea-agents-cascade-repo-");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({ models: { groups: [{ name: "Pinned", models: ["anthropic/claude-sonnet-4"] }] } }),
      "utf8",
    );
    const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
    const entries: Array<{ type: "custom"; customType: string; data: unknown }> = [];
    const selectPrompts: string[] = [];
    const selectAnswers = [
      "[Pinned] anthropic/claude-sonnet-4",
      "high",
      "Save to tea.local.json (local override)",
    ];
    const pi = {
      on() {},
      registerCommand(name: string, spec: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
        commands.set(name, spec);
      },
      registerTool() {},
      registerShortcut() {},
      appendEntry(customType: string, data?: unknown) {
        entries.push({ type: "custom", customType, data });
      },
      getThinkingLevel: () => "medium",
    } as unknown as ExtensionAPI;

    registerTeaBuiltinExtensions(pi, { ...process.env, TEA_HOME: teaHome, TEA_NO_AUTO_UPDATE: "1" });
    expect(commands.has("agents")).toBe(true);
    expect(commands.has("subagent")).toBe(false);

    const ctx = {
      cwd: repo,
      hasUI: true,
      mode: "tui",
      model: SAMPLE_MODELS[0]!.raw,
      modelRegistry: {
        getAll: () => SAMPLE_MODELS.map((m) => m.raw),
        hasConfiguredAuth: () => true,
      },
      sessionManager: {
        getEntries: () => [...entries],
      },
      ui: {
        notify() {},
        setStatus() {},
        setWidget() {},
        setFooter() {},
        async select(title: string) {
          selectPrompts.push(title);
          return selectAnswers.shift();
        },
      },
    } as unknown as ExtensionContext;

    await commands.get("agents")!.handler("model", ctx);
    expect(selectPrompts).toEqual([
      "Select default subagent model (openai/gpt-5 (inherit parent))",
      "Select effort for default subagents (anthropic/claude-sonnet-4)",
      "Where should this change apply?",
    ]);
    const saved = JSON.parse(readFileSync(join(teaHome, "tea.local.json"), "utf8")) as {
      subagents?: { defaultModel?: string; defaultEffort?: string };
    };
    expect(saved.subagents).toEqual({
      defaultModel: "anthropic/claude-sonnet-4",
      defaultEffort: "high",
    });

    // RPC mode (mode: "rpc", hasUI: true, ui.select present without ui.custom) falls back cleanly to grouped ui.select
    const rpcPrompts: string[] = [];
    const rpcAnswers = ["[Pinned] anthropic/claude-sonnet-4", "low", "Current session only"];
    const rpcCtx = {
      ...ctx,
      mode: "rpc",
      ui: {
        ...ctx.ui,
        async select(title: string) {
          rpcPrompts.push(title);
          return rpcAnswers.shift();
        },
      },
    } as unknown as ExtensionContext;
    await commands.get("agents")!.handler("model", rpcCtx);
    expect(rpcPrompts).toHaveLength(3);

    // Unified Esc semantics: pressing Esc on effort step keeps selected model for current session (does not discard)
    const escAnswers: Array<string | undefined> = ["[Pinned] openai/gpt-5", undefined];
    const escEntriesBefore = entries.length;
    const escCtx = {
      ...ctx,
      mode: "rpc",
      ui: {
        ...ctx.ui,
        async select() {
          return escAnswers.shift();
        },
      },
    } as unknown as ExtensionContext;
    await commands.get("agents")!.handler("model", escCtx);
    expect(entries.length).toBeGreaterThan(escEntriesBefore);

    // /effort on a non-reasoning model notifies cleanly without opening a 1-option menu
    let effortSelectCalls = 0;
    const effortNotices: string[] = [];
    const nonReasoningCtx = {
      ...ctx,
      model: SAMPLE_MODELS[1]!.raw, // gpt-4o-mini (reasoning: false)
      ui: {
        ...ctx.ui,
        notify(msg: string) { effortNotices.push(msg); },
        async select() { effortSelectCalls += 1; return undefined; },
      },
    } as unknown as ExtensionContext;
    await commands.get("effort")!.handler("", nonReasoningCtx);
    expect(effortSelectCalls).toBe(0);
    expect(effortNotices.some((m) => m.includes("does not support adjustable effort"))).toBe(true);
  });
});
