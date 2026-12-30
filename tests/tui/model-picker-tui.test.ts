import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveEffectiveConfig } from "../../src/core/config-layers.js";
import { groupModels, matchesModelGroupPattern } from "../../src/core/config/model-groups.js";
import {
  EFFORT_LAUNCH_FRAME_MS,
  EFFORT_MAX_BLIP_MS,
  EFFORT_MAX_LAUNCH_MS,
  EFFORT_PULSE_DURATION_MS,
  EFFORT_SHIMMER_FRAME_MS,
  evaluateEffortKinematics,
  getEffortAnimationNextDelayMs,
  renderEffortPanelBottomRule,
  renderEffortPanelDivider,
  renderEffortSliderLine,
  renderEffortTelemetryStage,
  renderGroupedModelPicker,
} from "../../src/core/tui/model-picker-render.js";
import { GroupedModelPickerState, type PickerModelItem } from "../../src/core/tui/model-picker-state.js";
import {
  type FooterThemeAdapter,
  type FooterThemeColor,
  measureVisibleWidth,
  stripAnsi,
} from "../../src/core/tui-footer.js";
import { registerEffortExtension } from "../../src/extensions/effort-ext.js";
import { TeaPromptEditor } from "../../src/extensions/prompt-editor-ext.js";
import {
  EffortPickerState,
  openEffortPicker,
  renderEffortPickerPanel,
  resolvePickerEffectsMode,
} from "../../src/extensions/tui/effort-picker-host.js";
import {
  createModelRegistryRefresher,
  installModelCommandInterceptor,
  listAuthenticatedPickerModels,
  openGroupedModelPicker,
  parseModelSlashCommand,
} from "../../src/extensions/tui/model-picker-host.js";
import { pickSubagentModelWithEffortCascade } from "../../src/extensions/subagent/subagent-model-cascade.js";
import { parseModelSubcommand, runModelRefreshFlow, runModelSyncFlow } from "../../src/extensions/tui/model-sync-flow.js";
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

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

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
    expect(renderedFiltered).toContain("[google (1)]");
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

  it.each([60, 80, 100, 120, 160])("keeps provider, version and selection visible at %i columns", async (cols) => {
    const models = ["google", "google-vertex"].flatMap((provider) =>
      ["gemini-2.0-flash-lite", "gemini-2.5-flash-lite"].map((id) => ({ provider, id, ref: provider + "/" + id })),
    );
    const state = new GroupedModelPickerState({
      title: "Select Model", models, customGroups: [{ name: "Favorites", models: ["google/*", "google-vertex/*"] }],
      currentModelRef: models[3]!.ref, defaultModelRef: models[3]!.ref, canRefresh: true,
    });
    const frame = await renderInVirtualTerminal(renderGroupedModelPicker(state, cols, ANSI_THEME), { cols });
    expect(frame.wrappedRows).toEqual([]);
    for (const [i, model] of models.entries()) expect(frame.rows[4 + i]).toContain(model.ref);
    expect(frame.rows[7]).toMatch(/› ● .*current · default/);
    expect(frame.rows.at(-2)).toContain("Enter select · Esc cancel");
    state.handleInput("\x1b[A");
    expect(state.handleInput("\r")).toEqual({ kind: "select", item: models[2] });
  });

  it("keeps release dates before secondary names when resizing a split pane", async () => {
    const models = ["20250929", "20251220"].map((date) => {
      const id = "claude-sonnet-4-5-extended-context-with-tools-" + date;
      return { id, provider: "vendor", ref: "vendor/" + id, name: "聊天模型" };
    });
    const state = new GroupedModelPickerState({
      title: "Select Model", models, customGroups: [{ name: "Favorites", models: ["vendor/*"] }],
    });
    for (const cols of [120, 60, 80]) {
      const frame = await renderInVirtualTerminal(renderGroupedModelPicker(state, cols, ANSI_THEME), { cols });
      expect(frame.wrappedRows).toEqual([]);
      expect(frame.rows[4]).toMatch(/vendor\/claude.*20250929/);
      expect(frame.rows[5]).toMatch(/vendor\/claude.*20251220/);
      if (cols >= 80) expect(frame.rows[4]).toContain(models[0]!.ref + " (聊天模型)");
      else expect(frame.rows[4]).not.toContain("聊天模型");
    }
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

  it("suggests login for an empty main picker but reports registry failures separately", async () => {
    const pi = { on() {}, registerCommand() {} } as unknown as ExtensionAPI;
    const trigger = registerEffortExtension(pi, {});
    const notices: string[] = [];
    const registry = {
      error: "",
      getAll: () => SAMPLE_MODELS.map((m) => m.raw),
      hasConfiguredAuth: () => false,
      getError() { return this.error; },
    };
    const ctx = {
      mode: "tui", hasUI: true, modelRegistry: registry,
      ui: { notify: (msg: string) => notices.push(msg) },
    } as unknown as ExtensionContext;
    expect(trigger(ctx)).toBe(true);
    await waitFor(() => notices.length === 1);
    expect(notices[0]).toContain("/login");
    registry.error = "invalid models.json schema";
    expect(trigger(ctx)).toBe(true);
    await waitFor(() => notices.length === 2);
    expect(notices[1]).toContain(registry.error);
    expect(notices[1]).not.toContain("/login");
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

    // 1) Trigger main model flow (e.g. via TeaPromptEditor Ctrl+L): filter "sonnet" -> → adjusts effort medium -> high inline -> Enter -> Save ONCE
    customKeysToSend = [..."sonnet", "\x1b[C", "\r"];
    selectAnswers.push("Save to settings.json (default)");
    expect(triggerModelCmd(ctx)).toBe(true);
    await waitFor(() => notices.length > 0 && existsSync(join(teaHome, "settings.json")));
    expect((activeModel as { id: string }).id).toBe("claude-sonnet-4");
    expect(thinkingLevel).toBe("high");
    // Only 1 select: the single save prompt (effort was chosen inline inside the model picker; NO duplicate model_select prompt!)
    expect(selectPrompts.map((p) => p.title)).toEqual([
      "Save anthropic/claude-sonnet-4 (effort: high) to settings.json?",
    ]);
    expect(JSON.parse(readFileSync(join(teaHome, "settings.json"), "utf8"))).toEqual({
      defaultProvider: "anthropic",
      defaultModel: "claude-sonnet-4",
      defaultThinkingLevel: "high",
    });

    // 2) /model with query for non-reasoning model (openai/gpt-4o-mini) -> skips effort cascade -> session-only
    selectPrompts.length = 0;
    const noticesBeforeSecond = notices.length;
    customKeysToSend = ["\r"];
    selectAnswers.push("Current session only");
    expect(triggerModelCmd(ctx, "4o-mini")).toBe(true);
    await waitFor(() => notices.length > noticesBeforeSecond && (activeModel as { id: string }).id === "gpt-4o-mini");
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

    await commands.get("agents")!.handler("model @worker", ctx);
    expect(selectPrompts).toEqual([
      "Select model for @worker (openai/gpt-5 (inherit parent))",
      "Select effort for @worker (anthropic/claude-sonnet-4)",
      "Where should this change apply?",
    ]);
    const saved = JSON.parse(readFileSync(join(teaHome, "tea.local.json"), "utf8")) as {
      subagents?: { profiles?: Record<string, { model?: string; effort?: string }> };
    };
    expect(saved.subagents?.profiles?.worker).toEqual({
      model: "anthropic/claude-sonnet-4",
      effort: "high",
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
    await commands.get("agents")!.handler("model @worker", rpcCtx);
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

  it("refreshes grouped model picker in background on open and force-refreshes on Ctrl+R without wrapping", async () => {
    const refreshCalls: boolean[] = [];
    const refreshedModels: PickerModelItem[] = [
      ...SAMPLE_MODELS,
      {
        provider: "kimi-coding",
        id: "k3.2-flash",
        ref: "kimi-coding/k3.2-flash",
        name: "K3.2 Flash",
        reasoning: true,
        raw: { provider: "kimi-coding", id: "k3.2-flash", reasoning: true },
      },
    ];
    let currentAll = SAMPLE_MODELS.map((m) => m.raw);
    const registry = {
      getAll: () => currentAll,
      hasConfiguredAuth: () => true,
      async refresh(opts?: { force?: boolean }) {
        refreshCalls.push(Boolean(opts?.force));
        if (opts?.force) currentAll = refreshedModels.map((m) => m.raw);
        return { aborted: false, errors: new Map() };
      },
    };
    const refresher = createModelRegistryRefresher(registry, {});
    expect(refresher).toBeTypeOf("function");
    expect(createModelRegistryRefresher(registry, { PI_OFFLINE: "1" })).toBeUndefined();

    let renderedDuringForce: string[] = [];
    let autoRefreshDoneResolve: (() => void) | undefined;
    const autoRefreshDone = new Promise<void>((r) => { autoRefreshDoneResolve = r; });
    let forceRefreshDoneResolve: (() => void) | undefined;
    const forceRefreshDone = new Promise<void>((r) => { forceRefreshDoneResolve = r; });
    const latchedRegistry = {
      getAll: () => currentAll,
      hasConfiguredAuth: () => true,
      async refresh(opts?: { force?: boolean }) {
        refreshCalls.push(Boolean(opts?.force));
        if (opts?.force) currentAll = refreshedModels.map((m) => m.raw);
        if (opts?.force) queueMicrotask(() => forceRefreshDoneResolve?.());
        else queueMicrotask(() => autoRefreshDoneResolve?.());
        return { aborted: false, errors: new Map() };
      },
    };
    const latchedRefresher = createModelRegistryRefresher(latchedRegistry, {});
    const ctx = {
      mode: "tui",
      hasUI: true,
      modelRegistry: latchedRegistry,
      ui: {
        async custom<T>(
          factory: (
            tui: { requestRender(): void },
            theme: FooterThemeAdapter,
            kb: unknown,
            done: (v: T) => void,
          ) => { render(w: number): string[]; handleInput(data: string): void; dispose?: () => void },
        ): Promise<T> {
          return await new Promise<T>((resolve) => {
            let phase = 0;
            const comp = factory(
              {
                requestRender() {
                  if (phase === 1) {
                    const out = comp.render(80);
                    if (out.map(stripAnsi).join("\n").includes("Refreshed (")) {
                      phase = 2;
                      renderedDuringForce = out;
                      for (const ch of "k3.2") comp.handleInput(ch);
                      comp.handleInput("\r");
                    }
                  }
                },
              },
              ANSI_THEME,
              {},
              resolve,
            );
            void autoRefreshDone.then(() => {
              phase = 1;
              comp.handleInput("\x12"); // Ctrl+R triggers force refresh
              return forceRefreshDone;
            });
          });
        },
      },
    } as unknown as ExtensionContext;

    const picked = await openGroupedModelPicker({
      ctx,
      title: "Select Model",
      models: SAMPLE_MODELS,
      onRefresh: latchedRefresher,
    });
    expect(refreshCalls).toEqual([false, true]);
    expect(picked.kind).toBe("select");
    if (picked.kind === "select") expect(picked.item.ref).toBe("kimi-coding/k3.2-flash");
    const vt = await renderInVirtualTerminal(renderedDuringForce, { cols: 80, rows: renderedDuringForce.length + 2 });
    expect(vt.wrappedRows).toEqual([]);
    expect(vt.rows.join("\n")).toContain("Ctrl+R");
  });

  it("handles /model refresh and /model sync <provider> end-to-end with atomic models.json write and registry reload", async () => {
    expect(parseModelSubcommand(undefined)).toEqual({ kind: "picker" });
    expect(parseModelSubcommand("refresh")).toEqual({ kind: "refresh" });
    expect(parseModelSubcommand("sync")).toEqual({ kind: "sync" });
    expect(parseModelSubcommand("sync kimi-coding")).toEqual({ kind: "sync", provider: "kimi-coding" });
    expect(parseModelSubcommand("sonnet")).toEqual({ kind: "picker", query: "sonnet" });

    const teaHome = makeTempDir("tea-model-sync-e2e-");
    const notices: Array<{ msg: string; level: string }> = [];
    const refreshCalls: Array<{ force?: boolean; providers?: string[]; allowNetwork?: boolean }> = [];
    const kimiTemplate = {
      provider: "kimi-coding",
      id: "k3.1-pro",
      name: "Kimi K3.1 Pro",
      baseUrl: "https://api.kimi.com/coding/v1",
      api: "openai-completions",
      reasoning: true,
      contextWindow: 1048576,
      maxTokens: 1048576,
      input: ["text", "image"],
      compat: { supportsStrictMode: false, thinkingFormat: "openai" },
    };

    const ctx = {
      hasUI: true,
      mode: "tui",
      modelRegistry: {
        getAll: () => [kimiTemplate],
        hasConfiguredAuth: () => true,
        async getApiKeyAndHeaders() {
          return { ok: true, apiKey: "sk-kimi-live-secret" };
        },
        async refresh(opts?: { force?: boolean; providers?: string[]; allowNetwork?: boolean }) {
          refreshCalls.push(opts ?? {});
          return { aborted: false, errors: new Map() };
        },
      },
      ui: {
        notify(msg: string, level = "info") {
          notices.push({ msg, level });
        },
        async select(_title: string, options: string[]) {
          return options[0];
        },
      },
    } as unknown as ExtensionContext;

    const ac = new AbortController();
    await runModelRefreshFlow({ ctx, env: { TEA_HOME: teaHome }, signal: ac.signal });
    expect(refreshCalls[0]?.force).toBe(true);

    const mockFetch: typeof fetch = (async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: "k3.1-pro", display_name: "K3.1 Pro" },
            {
              id: "k3.2-flash",
              display_name: "K3.2 Flash",
              context_length: 1048576,
              supports_reasoning: true,
              think_efforts: { support: true, valid_efforts: ["low", "high", "max"] },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as typeof fetch;

    await runModelSyncFlow({
      ctx,
      env: { TEA_HOME: teaHome },
      providerArg: "kimi-coding",
      signal: ac.signal,
      fetchImpl: mockFetch,
    });

    const saved = JSON.parse(readFileSync(join(teaHome, "models.json"), "utf8")) as {
      providers: Record<string, { baseUrl?: string; apiKey?: string; models: Array<{ id: string; baseUrl?: string }> }>;
    };
    expect(saved.providers["kimi-coding"]?.baseUrl).toBeUndefined();
    expect(saved.providers["kimi-coding"]?.apiKey).toBeUndefined();
    expect(saved.providers["kimi-coding"]?.models.map((m) => m.id)).toEqual(["k3.2-flash"]);
    expect(saved.providers["kimi-coding"]?.models[0]?.baseUrl).toBe("https://api.kimi.com/coding/v1");
    expect(refreshCalls[1]).toMatchObject({ providers: ["kimi-coding"], allowNetwork: false });
    expect(notices.some((n) => n.msg.includes("k3.2-flash") && n.msg.includes("ready in /model"))).toBe(true);

    // Offline guard skips refresh and sync cleanly
    notices.length = 0;
    await runModelRefreshFlow({ ctx, env: { TEA_HOME: teaHome, PI_OFFLINE: "1" }, signal: ac.signal });
    await runModelSyncFlow({ ctx, env: { TEA_HOME: teaHome, PI_OFFLINE: "1" }, providerArg: "kimi-coding", signal: ac.signal });
    expect(notices.filter((n) => n.msg.includes("PI_OFFLINE"))).toHaveLength(2);

    // Reload failure (reg.getError() non-empty) warns instead of claiming ready in /model
    const brokenReloadHome = makeTempDir("tea-model-sync-reload-err-");
    notices.length = 0;
    const brokenCtx = {
      ...ctx,
      modelRegistry: {
        ...ctx.modelRegistry,
        getError: () => "invalid models.json schema",
      },
    } as unknown as ExtensionContext;
    await runModelSyncFlow({
      ctx: brokenCtx,
      env: { TEA_HOME: brokenReloadHome },
      providerArg: "kimi-coding",
      signal: ac.signal,
      fetchImpl: mockFetch,
    });
    expect(notices.some((n) => n.level === "warning" && n.msg.includes("invalid models.json schema"))).toBe(true);
    expect(notices.some((n) => n.msg.includes("ready in /model"))).toBe(false);
  });

  it("preserves clear-override selection and sanitizes status messages across background picker updates", () => {
    const state = new GroupedModelPickerState({
      title: "Select Subagent Model",
      models: SAMPLE_MODELS,
      currentModelRef: "openai/gpt-5",
      allowClear: true,
      canRefresh: true,
    });
    // Move selection onto the (clear override) row at index 0
    state.handleInput("\x1b[H"); // Home -> clear row
    expect(state.snapshot.rows[state.snapshot.selectedRowIndex]?.kind).toBe("clear");

    // Background model update must NOT jump cursor away from (clear override)
    state.updateModels([
      ...SAMPLE_MODELS,
      { provider: "kimi-coding", id: "k3.2-flash", ref: "kimi-coding/k3.2-flash" },
    ]);
    expect(state.snapshot.rows[state.snapshot.selectedRowIndex]?.kind).toBe("clear");

    // Pre-indexed search haystacks are rebuilt on updateModels so newly arrived models match immediately
    for (const ch of "k3.2") state.handleInput(ch);
    expect(state.snapshot.rows.some((r) => r.kind === "model" && r.item.ref === "kimi-coding/k3.2-flash")).toBe(true);
    state.handleInput("\x15"); // Ctrl+U clears query

    // Status message strips ANSI/control/newlines to keep single-line layout
    state.setStatusMessage("Refresh failed:\x1b[31m\nbad\u202eerror");
    expect(state.snapshot.statusMessage).toBe("Refresh failed: bad error");
  });

  it("aborts in-flight picker refresh on close and forwards injected PI_OFFLINE in subagent cascade", async () => {
    let seenSignal: AbortSignal | undefined;
    const cancelCtx = {
      mode: "tui",
      hasUI: true,
      modelRegistry: { getAll: () => SAMPLE_MODELS.map((m) => m.raw), hasConfiguredAuth: () => true },
      ui: {
        async custom<T>(
          factory: (tui: { requestRender(): void }, theme: unknown, kb: unknown, done: (v: T) => void) => {
            handleInput(data: string): void;
          },
        ): Promise<T> {
          return await new Promise<T>((resolve) => {
            const comp = factory({ requestRender() {} }, ANSI_THEME, {}, resolve);
            comp.handleInput("\x1b"); // Esc immediately closes picker while background refresh is in flight
          });
        },
      },
    } as unknown as ExtensionContext;

    const res = await openGroupedModelPicker({
      ctx: cancelCtx,
      title: "Select Model",
      models: SAMPLE_MODELS,
      onRefresh: async (opts) => {
        seenSignal = opts.signal;
        return await new Promise((resolve) => {
          opts.signal.addEventListener("abort", () => resolve({ models: SAMPLE_MODELS }), { once: true });
        });
      },
    });
    expect(res.kind).toBe("cancel");
    expect(seenSignal?.aborted).toBe(true);

    // pickSubagentModelWithEffortCascade respects injected env.PI_OFFLINE without calling refresh
    let subagentRefreshCalls = 0;
    const subagentCtx = {
      mode: "tui",
      hasUI: true,
      modelRegistry: {
        getAll: () => SAMPLE_MODELS.map((m) => m.raw),
        hasConfiguredAuth: () => true,
        async refresh() {
          subagentRefreshCalls += 1;
          return { aborted: false, errors: new Map() };
        },
      },
      ui: {
        async custom<T>(
          factory: (tui: { requestRender(): void }, theme: unknown, kb: unknown, done: (v: T) => void) => {
            handleInput(data: string): void;
          },
        ): Promise<T> {
          return await new Promise<T>((resolve) => {
            const comp = factory({ requestRender() {} }, ANSI_THEME, {}, resolve);
            comp.handleInput("\x12"); // Ctrl+R ignored when PI_OFFLINE is set
            comp.handleInput("\x1b");
          });
        },
      },
    } as unknown as ExtensionContext;
    const picked = await pickSubagentModelWithEffortCascade({
      ctx: subagentCtx,
      title: "Select Subagent Model",
      targetLabel: "@reviewer",
      customGroups: [],
      clearLabel: "(clear)",
      env: { PI_OFFLINE: "1" },
    });
    expect(picked.kind).toBe("cancel");
    expect(subagentRefreshCalls).toBe(0);
  });

  it("covers model-sync-flow error/secret-redaction, multi-model prompts, unknown/interactive provider, and mid-flight abort", async () => {
    const teaHome = makeTempDir("tea-sync-branches-");
    const secretKey = `sk-ant-api03-${"Z".repeat(32)}`;
    const kimiTemplate = {
      provider: "kimi-coding",
      id: "k3.1-pro",
      name: "Kimi K3.1 Pro",
      baseUrl: "https://api.kimi.com/coding/v1",
      api: "openai-completions",
      reasoning: true,
      contextWindow: 128000,
      maxTokens: 16384,
    };

    // 1) getApiKeyAndHeaders failure skips fetch and redacts/sanitizes error notification
    let fetchCalls = 0;
    const notices: Array<{ msg: string; level: string }> = [];
    const authFailCtx = {
      hasUI: true,
      mode: "tui",
      modelRegistry: {
        getAll: () => [kimiTemplate],
        hasConfiguredAuth: () => true,
        getApiKeyAndHeaders: async () => ({ ok: false, error: `bad key ${secretKey}\x1b]0;pwn\x07\u202e` }),
      },
      ui: { notify: (msg: string, level = "info") => notices.push({ msg, level }) },
    } as unknown as ExtensionContext;
    await runModelSyncFlow({
      ctx: authFailCtx,
      env: { TEA_HOME: teaHome },
      providerArg: "kimi-coding",
      signal: new AbortController().signal,
      fetchImpl: (async () => {
        fetchCalls += 1;
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
    });
    expect(fetchCalls).toBe(0);
    expect(notices[0]?.level).toBe("warning");
    expect(notices[0]?.msg).not.toContain(secretKey);
    expect(notices[0]?.msg).not.toContain("\x1b]");
    expect(notices[0]?.msg).not.toMatch(/[\u202a-\u202e]/);

    // 2) HTTP 401 failure does not write models.json and does not leak apiKey
    notices.length = 0;
    const okAuthCtx = {
      hasUI: true,
      mode: "tui",
      modelRegistry: {
        getAll: () => [kimiTemplate],
        hasConfiguredAuth: () => true,
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: secretKey }),
        refresh: async () => ({ aborted: false, errors: new Map() }),
      },
      ui: {
        notify: (msg: string, level = "info") => notices.push({ msg, level }),
        select: async (_title: string, options: string[]) => selectPick(options),
      },
    } as unknown as ExtensionContext;
    let selectPick = (options: string[]) => options[0];
    await runModelSyncFlow({
      ctx: okAuthCtx,
      env: { TEA_HOME: teaHome },
      providerArg: "kimi-coding",
      signal: new AbortController().signal,
      fetchImpl: (async () => new Response(`Unauthorized token ${secretKey}`, { status: 401 })) as typeof fetch,
    });
    expect(existsSync(join(teaHome, "models.json"))).toBe(false);
    expect(notices.every((n) => !n.msg.includes(secretKey))).toBe(true);

    // 3) Unknown providerArg warns with available list
    notices.length = 0;
    await runModelSyncFlow({
      ctx: okAuthCtx,
      env: { TEA_HOME: teaHome },
      providerArg: "unknown-prov",
      signal: new AbortController().signal,
    });
    expect(notices.some((n) => n.level === "warning" && n.msg.includes("kimi-coding"))).toBe(true);

    // 4) Multi-model promptModelsToPersist: Cancel -> single item -> Add all N (via interactive provider selection)
    const twoModelsFetch: typeof fetch = (async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: "k3.1-pro" },
            { id: "k3.2-alpha", display_name: "Alpha" },
            { id: "k3.2-beta", display_name: "Beta" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as typeof fetch;

    // 4a) Cancel
    selectPick = (opts) => (opts.includes("Cancel") ? "Cancel" : opts[0]);
    await runModelSyncFlow({ ctx: okAuthCtx, env: { TEA_HOME: teaHome }, signal: new AbortController().signal, fetchImpl: twoModelsFetch });
    expect(existsSync(join(teaHome, "models.json"))).toBe(false);

    // 4b) Single item
    const singleHome = makeTempDir("tea-sync-single-");
    selectPick = (opts) => opts.find((o) => o.includes("k3.2-beta")) ?? opts[0];
    await runModelSyncFlow({ ctx: okAuthCtx, env: { TEA_HOME: singleHome }, signal: new AbortController().signal, fetchImpl: twoModelsFetch });
    const singleSaved = JSON.parse(readFileSync(join(singleHome, "models.json"), "utf8")) as {
      providers: Record<string, { models: Array<{ id: string }> }>;
    };
    expect(singleSaved.providers["kimi-coding"]?.models.map((m) => m.id)).toEqual(["k3.2-beta"]);

    // 4c) Add all N
    const allHome = makeTempDir("tea-sync-all-");
    selectPick = (opts) => opts.find((o) => o.startsWith("Add all ")) ?? opts[0];
    await runModelSyncFlow({ ctx: okAuthCtx, env: { TEA_HOME: allHome }, providerArg: "kimi-coding", signal: new AbortController().signal, fetchImpl: twoModelsFetch });
    const allSaved = JSON.parse(readFileSync(join(allHome, "models.json"), "utf8")) as {
      providers: Record<string, { models: Array<{ id: string }> }>;
    };
    expect(allSaved.providers["kimi-coding"]?.models.map((m) => m.id)).toEqual(["k3.2-alpha", "k3.2-beta"]);

    // 5) Mid-flight AbortSignal stops cleanly without writing models.json
    const abortHome = makeTempDir("tea-sync-abort-");
    const ac = new AbortController();
    await runModelSyncFlow({
      ctx: okAuthCtx,
      env: { TEA_HOME: abortHome },
      providerArg: "kimi-coding",
      signal: ac.signal,
      fetchImpl: (async () => {
        ac.abort();
        return new Response(JSON.stringify({ data: [{ id: "k3.9-new" }] }), { status: 200 });
      }) as typeof fetch,
    });
    expect(existsSync(join(abortHome, "models.json"))).toBe(false);
  });

  it("filters/dedups listAuthenticatedPickerModels, handles AbortSignal and refresher error states, and sanitizes picker display text", async () => {
    // 1) listAuthenticatedPickerModels filters unauthenticated and deduplicates case-insensitively
    const items = listAuthenticatedPickerModels({
      getAll: () => [
        { provider: "OpenAI", id: "GPT-5", name: "GPT-5" },
        { provider: "openai", id: "gpt-5", name: "Duplicate" },
        { provider: "anthropic", id: "claude-4", unauth: true },
        { provider: "", id: "bad" },
      ],
      hasConfiguredAuth: (m: { unauth?: boolean }) => !m.unauth,
    });
    expect(items.map((m) => m.ref)).toEqual(["OpenAI/GPT-5"]);

    // 2) createModelRegistryRefresher aborted & errors reporting
    const abortedRefresher = createModelRegistryRefresher({
      getAll: () => [],
      refresh: async () => ({ aborted: true, errors: new Map() }),
    }, {})!;
    expect(await abortedRefresher({ force: false, signal: new AbortController().signal })).toEqual({ models: [] });
    expect(await abortedRefresher({ force: true, signal: new AbortController().signal })).toEqual({
      models: [],
      error: "Refresh timed out",
    });

    const errRefresher = createModelRegistryRefresher({
      getAll: () => [],
      refresh: async () => ({ aborted: false, errors: new Map([["prov\x1b]0;x\x07", new Error("boom")]]) }),
    }, {})!;
    const errRes = await errRefresher({ force: false, signal: new AbortController().signal });
    expect(errRes.error).toContain("Refresh warning (prov)");
    expect(errRes.error).not.toContain("\x1b]");

    // 3) Thrown refresher error is silent on auto-open and visible (secret-redacted) on Ctrl+R; external AbortSignal cancels picker
    const secret = `sk-ant-api03-${"Q".repeat(32)}`;
    const ac = new AbortController();
    let autoLine = "";
    let forceLine = "";
    const throwCtx = {
      mode: "tui",
      hasUI: true,
      ui: {
        async custom<T>(
          factory: (tui: { requestRender(): void }, theme: FooterThemeAdapter, kb: unknown, done: (v: T) => void) => {
            render(w: number): string[];
            handleInput(data: string): void;
          },
        ): Promise<T> {
          return await new Promise<T>((resolve) => {
            let phase = 0;
            let comp: { render(w: number): string[]; handleInput(data: string): void } | undefined;
            comp = factory(
              {
                requestRender() {
                  if (!comp) return;
                  const text = comp.render(100).map(stripAnsi).join("\n");
                  if (phase === 0 && !text.includes("Checking updates")) {
                    autoLine = text;
                    phase = 1;
                    comp.handleInput("\x12");
                  } else if (phase === 1 && text.includes("Refresh failed:")) {
                    forceLine = text;
                    phase = 2;
                    ac.abort();
                  }
                },
              },
              ANSI_THEME,
              {},
              resolve,
            );
          });
        },
      },
    } as unknown as ExtensionContext;
    const cancelRes = await openGroupedModelPicker({
      ctx: throwCtx,
      title: "Select\x1b]0;t\x07 Model",
      models: SAMPLE_MODELS,
      signal: ac.signal,
      onRefresh: async () => {
        throw new Error(`network fail ${secret}\x1b]52;c;YWJj\x07`);
      },
    });
    expect(cancelRes.kind).toBe("cancel");
    expect(autoLine).not.toContain("Refresh failed:");
    expect(forceLine).toContain("Refresh failed:");
    expect(forceLine).not.toContain(secret);
    expect(forceLine).not.toContain("\x1b]");

    // 4) Model picker rendering & fallback select sanitize ANSI/OSC/BiDi in model/group names
    const evilModel: PickerModelItem = {
      provider: "evil\x1b]0;p\x07",
      id: "m1\u202e\x1b[2J",
      ref: "evil\x1b]0;p\x07/m1\u202e\x1b[2J",
      name: "Name\x1b]52;c;YWJj\x07\u200f",
      raw: {},
    };
    const state = new GroupedModelPickerState({
      title: "Pick\x1b]0;x\x07",
      models: [evilModel],
      customGroups: [{ name: "Grp\x1b[31m\u202e", models: [evilModel.ref] }],
    });
    const rendered = renderGroupedModelPicker(state, 100, ANSI_THEME).join("\n");
    expect(rendered).not.toContain("\x1b]");
    expect(rendered).not.toContain("\x1b[2J");
    expect(rendered).not.toMatch(/[\u200f\u202a-\u202e]/);

    let fallbackOptions: string[] = [];
    const fallbackCtx = {
      mode: "rpc",
      hasUI: true,
      ui: {
        select: async (_title: string, options: string[]) => {
          fallbackOptions = options;
          return undefined;
        },
      },
    } as unknown as ExtensionContext;
    await openGroupedModelPicker({
      ctx: fallbackCtx,
      title: "Pick",
      models: [evilModel],
      customGroups: [{ name: "Grp\x1b]0;g\x07\u202e", models: [evilModel.ref] }],
    });
    expect(fallbackOptions[0]).toBe("[Grp] evil/m1");
  });

  it("scales model picker rows with terminal height, adapts PageDown step, and preserves Esc cancel at 60 cols", () => {
    const manyModels: PickerModelItem[] = Array.from({ length: 40 }, (_, i) => ({
      provider: "openai",
      id: `model-${String(i + 1).padStart(2, "0")}`,
      ref: `openai/model-${String(i + 1).padStart(2, "0")}`,
      reasoning: true,
    }));
    const state = new GroupedModelPickerState({
      title: "Select Model",
      models: manyModels,
      canRefresh: true,
      initialQuery: "model",
    });

    const tallLines = renderGroupedModelPicker(state, 80, ANSI_THEME, { terminalRows: 56 });
    const shortLines = renderGroupedModelPicker(state, 80, ANSI_THEME, { terminalRows: 14 });
    expect(tallLines.length).toBeGreaterThan(24);
    expect(shortLines.length).toBeLessThanOrEqual(12);

    // Dynamic PageDown steps by adaptive tall viewport rather than hardcoded 8
    renderGroupedModelPicker(state, 80, ANSI_THEME, { terminalRows: 56 });
    const startIdx = state.snapshot.selectedRowIndex;
    state.handleInput("\x1b[6~"); // PageDown
    expect(state.snapshot.selectedRowIndex - startIdx).toBeGreaterThan(15);

    // Narrow 60-col footer drops optional/secondary hints cleanly and preserves Esc cancel
    const narrowLines = renderGroupedModelPicker(state, 60, ANSI_THEME, { terminalRows: 24 });
    expect(narrowLines.every((l) => measureVisibleWidth(l) <= 60)).toBe(true);
    const footerPlain = stripAnsi(narrowLines.at(-2) ?? "");
    expect(footerPlain).toContain("Enter select");
    expect(footerPlain).toContain("Esc cancel");
  });

  it("invalidates model picker host render cache when terminal rows change at the same width", async () => {
    const manyModels: PickerModelItem[] = Array.from({ length: 30 }, (_, i) => ({
      provider: "openai",
      id: `model-${String(i + 1).padStart(2, "0")}`,
      ref: `openai/model-${String(i + 1).padStart(2, "0")}`,
      reasoning: true,
    }));
    const terminal = { rows: 14 };
    let shortHeight = 0;
    let tallHeight = 0;
    const ctx = {
      mode: "tui",
      hasUI: true,
      ui: {
        custom: async (factory: Function) =>
          await new Promise((resolve) => {
            const comp = factory({ requestRender: () => {}, terminal }, ANSI_THEME, {}, resolve) as {
              render(width: number): string[];
              handleInput(data: string): void;
            };
            shortHeight = comp.render(80).length;
            terminal.rows = 56;
            tallHeight = comp.render(80).length;
            comp.handleInput("\x1b");
          }),
      },
    } as unknown as ExtensionContext;

    const action = await openGroupedModelPicker({ ctx, title: "Select Model", models: manyModels });
    expect(action).toEqual({ kind: "cancel" });
    expect(shortHeight).toBeLessThanOrEqual(12);
    expect(tallHeight).toBeGreaterThan(24);
  });

  it("renders horizontal group tabs with overflow controls, click switching, and jitter-free hover cursor", async () => {
    const groupedModels: PickerModelItem[] = Array.from({ length: 8 }, (_, gIdx) =>
      Array.from({ length: 4 }, (_, mIdx) => ({
        provider: `prov${gIdx + 1}`,
        id: `model-${gIdx + 1}-${mIdx + 1}`,
        ref: `prov${gIdx + 1}/model-${gIdx + 1}-${mIdx + 1}`,
        reasoning: true,
      })),
    ).flat();
    // Test horizontal group tabs + overflow arrows + left/right switching + click switching
    const state = new GroupedModelPickerState({
      title: "Select Model",
      models: groupedModels,
      customGroups: [{ name: "Pinned", models: ["prov1/model-1-1", "prov2/model-2-1"] }],
      currentModelRef: "prov1/model-1-1",
    });
    expect(state.snapshot.groups.map((g) => g.name)[0]).toBe("Pinned");
    expect(state.snapshot.activeGroupIndex).toBe(0);
    // Only the active group's models are listed vertically
    expect(state.snapshot.rows.every((r) => r.kind === "model" && r.groupName === "Pinned")).toBe(true);

    // Narrow 50-col width clips tabs with › overflow arrow without overflowing width
    const narrowLines = renderGroupedModelPicker(state, 50, ANSI_THEME);
    expect(narrowLines.every((l) => measureVisibleWidth(l) <= 50)).toBe(true);
    expect(stripAnsi(narrowLines[2] ?? "")).toContain("[★ Pinned (2)]");
    expect(stripAnsi(narrowLines[2] ?? "")).toContain("›");

    // Right/Left arrows switch horizontal group tabs
    state.handleInput("\x1b[C"); // Right
    expect(state.snapshot.activeGroupIndex).toBe(1);
    expect(state.snapshot.groups[1]?.name).toBe("prov1");
    state.handleInput("\x1b[D"); // Left
    expect(state.snapshot.activeGroupIndex).toBe(0);

    // Host component: hover moves › cursor without scrolling window; hover tab highlights without switching; click tab switches
    const manyInGroup: PickerModelItem[] = [
      ...Array.from({ length: 18 }, (_, i) => ({
        provider: "anthropic",
        id: `claude-${String(i + 1).padStart(2, "0")}`,
        ref: `anthropic/claude-${String(i + 1).padStart(2, "0")}`,
      })),
      { provider: "openai", id: "gpt-5", ref: "openai/gpt-5" },
    ];
    let picked: unknown = null;
    const ctx = {
      mode: "tui",
      hasUI: true,
      ui: {
        custom: async (factory: Function) =>
          await new Promise((resolve) => {
            const comp = factory({ requestRender: () => {}, terminal: { rows: 24 } }, ANSI_THEME, {}, resolve) as {
              render(width: number): string[];
              handleMouse(event: unknown): unknown;
              handleInput(data: string): void;
            };
            const initial = comp.render(80).map(stripAnsi);
            expect(initial[2]).toContain("[anthropic (18)]");
            expect(initial[2]).toContain("openai (1)");
            const firstVisibleModel = initial.findIndex((l) => l.includes("claude-01"));
            const targetRow = initial.findIndex((l) => l.includes("claude-06"));
            expect(firstVisibleModel).toBeGreaterThan(0);
            expect(targetRow).toBeGreaterThan(firstVisibleModel);

            // Hovering claude-06 moves › cursor to claude-06 WITHOUT jumping the scroll window
            expect(comp.handleMouse({ type: "move", button: "none", x: 10, y: targetRow })).toEqual({
              handled: true,
              render: true,
            });
            const afterHover = comp.render(80).map(stripAnsi);
            expect(afterHover[firstVisibleModel]).toContain("claude-01");
            expect(afterHover[targetRow]).toContain("›");
            expect(afterHover[targetRow]).toContain("claude-06");
            // Hovering same row again avoids redundant re-render
            expect(comp.handleMouse({ type: "move", button: "none", x: 14, y: targetRow })).toEqual({
              handled: true,
              render: false,
            });

            // Hovering openai tab highlights without switching group; clicking openai tab switches group
            const openaiX = afterHover[2]!.indexOf("openai (1)");
            expect(openaiX).toBeGreaterThan(0);
            expect(comp.handleMouse({ type: "move", button: "none", x: openaiX + 2, y: 2 })).toEqual({
              handled: true,
              render: true,
            });
            expect(comp.render(80).map(stripAnsi)[2]).toContain("[anthropic (18)]");
            expect(comp.handleMouse({ type: "click", button: "left", x: openaiX + 2, y: 2 })).toEqual({
              handled: true,
            });
            const afterTabClick = comp.render(80).map(stripAnsi);
            expect(afterTabClick[2]).toContain("[openai (1)]");
            const gptRow = afterTabClick.findIndex((l) => l.includes("gpt-5"));
            expect(gptRow).toBeGreaterThan(0);
            expect(comp.handleMouse({ type: "click", button: "left", x: 8, y: gptRow })).toEqual({ handled: true });
          }),
      },
    } as unknown as ExtensionContext;

    picked = await openGroupedModelPicker({ ctx, title: "Select Model", models: manyInGroup });
    expect(picked).toMatchObject({ kind: "select", item: { ref: "openai/gpt-5" } });

    // Query-driven group switch resets sticky windowStart so clear-override row stays visible at top
    const queryResetCtx = {
      mode: "tui",
      hasUI: true,
      ui: {
        custom: async (factory: Function) =>
          await new Promise((resolve) => {
            const comp = factory({ requestRender: () => {}, terminal: { rows: 16 } }, ANSI_THEME, {}, resolve) as {
              render(width: number): string[];
              handleMouse(event: unknown): unknown;
              handleInput(data: string): void;
            };
            comp.render(80);
            comp.handleInput("\x1b[F"); // End in anthropic -> moves windowStart > 1
            comp.render(80);
            for (const ch of "gpt") comp.handleInput(ch); // switches active group at index 0 from anthropic -> openai
            const afterQuery = comp.render(80).map(stripAnsi).join("\n");
            expect(afterQuery).toContain("[openai (1)]");
            expect(afterQuery).toContain("gpt-5");
            expect(afterQuery).not.toContain("above");
            comp.handleInput("\x1b");
          }),
      },
    } as unknown as ExtensionContext;
    await openGroupedModelPicker({ ctx: queryResetCtx, title: "Select Model", models: manyInGroup, allowClear: true });
  });

  it("selects a model or clear-override row on left-click", async () => {
    let chosen: unknown = null;
    const ctx = {
      mode: "tui",
      hasUI: true,
      ui: {
        custom: async (factory: Function) =>
          await new Promise((resolve) => {
            const comp = factory({ requestRender: () => {}, terminal: { rows: 30 } }, ANSI_THEME, {}, resolve) as {
              render(width: number): string[];
              handleMouse(event: unknown): unknown;
            };
            const lines = comp.render(80).map(stripAnsi);
            const targetRow = lines.findIndex((l) => l.includes("claude-sonnet-4"));
            expect(targetRow).toBeGreaterThan(0);
            expect(comp.handleMouse({ type: "click", button: "left", x: 8, y: targetRow })).toEqual({ handled: true });
          }),
      },
    } as unknown as ExtensionContext;

    chosen = await openGroupedModelPicker({ ctx, title: "Select Model", models: SAMPLE_MODELS, allowClear: true });
    expect(chosen).toMatchObject({ kind: "select", item: { ref: "anthropic/claude-sonnet-4" } });
  });

  it("preserves `this` binding when calling class-based ModelRegistry.hasConfiguredAuth", () => {
    class ClassModelRegistry {
      private readonly runtime = {
        configured: new Set(["openai", "tea"]),
        models: [
          { provider: "openai", id: "gpt-5", name: "GPT-5", reasoning: true },
          { provider: "anthropic", id: "claude-sonnet-4", name: "Claude Sonnet 4", reasoning: true },
          { provider: "tea", id: "smart", name: "Smart Route", api: "pi-virtual", reasoning: false },
        ],
      };

      getAll() {
        return [...this.runtime.models];
      }

      hasConfiguredAuth(model: { provider: string }) {
        return this.runtime.configured.has(model.provider);
      }
    }

    const registry = new ClassModelRegistry();
    expect(listAuthenticatedPickerModels(registry).map((m) => m.ref)).toEqual(["openai/gpt-5", "tea/smart"]);
    expect(listAuthenticatedPickerModels(registry, { excludeVirtual: true }).map((m) => m.ref)).toEqual([
      "openai/gpt-5",
    ]);
  });

  it("integrates an inline effort slider into the model picker with ←→ adjustment, Tab grouping, per-model clamping, and optional mode", () => {
    const richModels: PickerModelItem[] = [
      {
        provider: "anthropic",
        id: "claude-opus-4-7",
        ref: "anthropic/claude-opus-4-7",
        reasoning: true,
        raw: { reasoning: true, thinkingLevelMap: { xhigh: "xhigh", max: "max" } },
      },
      {
        provider: "anthropic",
        id: "claude-sonnet-4",
        ref: "anthropic/claude-sonnet-4",
        reasoning: true,
        raw: { reasoning: true },
      },
      {
        provider: "openai",
        id: "gpt-4o-mini",
        ref: "openai/gpt-4o-mini",
        reasoning: false,
        raw: { reasoning: false },
      },
      {
        provider: "tea",
        id: "auto",
        ref: "tea/auto",
        reasoning: false,
        raw: { provider: "tea", id: "auto", api: "pi-virtual", reasoning: false },
      },
    ];
    const resolveEfforts = (item: PickerModelItem) => {
      const raw = item.raw as { api?: string; reasoning?: boolean; thinkingLevelMap?: Record<string, string> } | undefined;
      if (raw?.api === "pi-virtual" || !raw?.reasoning) return ["off"] as const;
      return raw.thinkingLevelMap?.max
        ? (["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const)
        : (["off", "minimal", "low", "medium", "high"] as const);
    };

    const state = new GroupedModelPickerState({
      title: "Select Model",
      models: richModels,
      customGroups: [{ name: "All", models: ["*"] }],
      currentModelRef: "anthropic/claude-opus-4-7",
      effort: {
        initialEffort: "high",
        resolveEfforts,
        fixedReason: (item) => ((item.raw as { api?: string } | undefined)?.api === "pi-virtual" ? "managed by route" : undefined),
      },
    });

    // Starts on Opus with initial effort = high
    expect(state.snapshot.effort?.selected).toBe("high");
    expect(state.snapshot.effort?.adjustable).toBe(true);

    // → advances high -> xhigh -> max (clamping at max)
    state.handleInput("\x1b[C", 1000);
    expect(state.snapshot.effort?.selected).toBe("xhigh");
    expect(state.snapshot.effort?.pulseStartedAtMs).toBe(1000);
    expect(state.snapshot.effort?.pulseDirection).toBe(1);
    state.handleInput("\x1b[C", 1100);
    expect(state.snapshot.effort?.selected).toBe("max");
    state.handleInput("\x1b[C", 1200); // stays clamped at max
    expect(state.snapshot.effort?.selected).toBe("max");

    // Moving ↓ to Sonnet clamps display to high without losing preferred "max"
    state.handleInput("\x1b[B");
    expect(state.snapshot.effort?.selected).toBe("high");
    // Moving ↓ to gpt-4o-mini shows non-adjustable fixed off
    state.handleInput("\x1b[B");
    expect(state.snapshot.effort?.adjustable).toBe(false);
    expect(state.snapshot.effort?.fixedLabel).toContain("off");
    // Moving ↓ to tea/auto shows managed by route
    state.handleInput("\x1b[B");
    expect(state.snapshot.effort?.adjustable).toBe(false);
    expect(state.snapshot.effort?.fixedLabel).toBe("managed by route");
    // Moving back up to Opus restores preferred "max"!
    state.handleInput("\x1b[H");
    expect(state.snapshot.effort?.selected).toBe("max");
    expect(state.handleInput("\r")).toEqual({
      kind: "select",
      item: richModels[0],
      effort: "max",
      effortHandled: true,
    });

    // Optional subagent mode: untouched keeps current (effort omitted), touching via ←/→ records explicit override
    const optState = new GroupedModelPickerState({
      title: "Select Subagent Model",
      models: richModels,
      effort: { initialEffort: "medium", optional: true, resolveEfforts },
    });
    expect(optState.snapshot.effort?.untouched).toBe(true);
    expect(optState.handleInput("\r")).toEqual({ kind: "select", item: richModels[0], effortHandled: true });
    optState.handleInput("\x1b[C", 2000);
    expect(optState.snapshot.effort?.untouched).toBe(false);
    expect(optState.snapshot.effort?.selected).toBe("high");
    expect(optState.handleInput("\r")).toEqual({
      kind: "select",
      item: richModels[0],
      effort: "high",
      effortHandled: true,
    });
  });

  it("renders Claude Code rainbow shimmer, pulse decay, light/dark truecolor, 16-color fallback, and /effects off & NO_COLOR muting", async () => {
    const DARK_TC_THEME: FooterThemeAdapter = {
      appearance: "dark",
      fg: (c, text) => `\x1b[38;2;${c === "accent" ? "99;214;182" : "224;233;235"}m${text}\x1b[0m`,
      bold: (text) => `\x1b[1m${text}\x1b[0m`,
      getFgAnsi: (c) => `\x1b[38;2;${c === "accent" ? "99;214;182" : "224;233;235"}m`,
    };
    const LIGHT_TC_THEME: FooterThemeAdapter = {
      appearance: "light",
      fg: (c, text) => `\x1b[38;2;${c === "accent" ? "0;122;100" : "41;47;49"}m${text}\x1b[0m`,
      bold: (text) => `\x1b[1m${text}\x1b[0m`,
      getFgAnsi: (c) => `\x1b[38;2;${c === "accent" ? "0;122;100" : "41;47;49"}m`,
    };
    const fullAvailable = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

    // 1) Truecolor dark & light rainbow shimmer animates across frames on high/xhigh/max
    for (const level of ["high", "xhigh", "max"] as const) {
      const snap = { available: fullAvailable, selected: level, adjustable: true, optional: false, untouched: false };
      expect(getEffortAnimationNextDelayMs(snap, "power", 1000)).toBe(EFFORT_SHIMMER_FRAME_MS);
      const darkT0 = renderEffortSliderLine({ effort: snap, width: 80, row: 6, theme: DARK_TC_THEME, effectsMode: "power", nowMs: 0 }).line;
      const darkT1 = renderEffortSliderLine({ effort: snap, width: 80, row: 6, theme: DARK_TC_THEME, effectsMode: "power", nowMs: 240 }).line;
      const lightT0 = renderEffortSliderLine({ effort: snap, width: 80, row: 6, theme: LIGHT_TC_THEME, effectsMode: "power", nowMs: 0 }).line;
      expect(darkT0).toContain("\x1b[38;2;");
      expect(lightT0).toContain("\x1b[38;2;");
      expect(darkT0).not.toBe(darkT1);
      expect(darkT0).not.toBe(lightT0);
      expect(stripAnsi(darkT0)).toContain(level);
      // 16-color fallback also animates across frames without raw truecolor codes
      const ansiT0 = renderEffortSliderLine({ effort: snap, width: 80, row: 6, theme: ANSI_THEME, effectsMode: "power", nowMs: 0 }).line;
      const ansiT1 = renderEffortSliderLine({ effort: snap, width: 80, row: 6, theme: ANSI_THEME, effectsMode: "power", nowMs: 300 }).line;
      expect(ansiT0).not.toContain("\x1b[38;2;");
      expect(ansiT0).not.toBe(ansiT1);
    }

    // 2) Low/medium tiers animate ONLY during the 320ms step pulse, then return null (zero idle timers)
    const pulseSnap = {
      available: fullAvailable,
      selected: "medium" as const,
      adjustable: true,
      optional: false,
      untouched: false,
      pulseStartedAtMs: 1000,
      pulseDirection: 1 as const,
    };
    expect(getEffortAnimationNextDelayMs(pulseSnap, "power", 1050)).toBe(EFFORT_SHIMMER_FRAME_MS);
    expect(getEffortAnimationNextDelayMs(pulseSnap, "power", 1000 + EFFORT_PULSE_DURATION_MS)).toBeNull();
    const pulsed = renderEffortSliderLine({ effort: pulseSnap, width: 80, row: 6, theme: DARK_TC_THEME, effectsMode: "power", nowMs: 1020 }).line;
    const settled = renderEffortSliderLine({ effort: pulseSnap, width: 80, row: 6, theme: DARK_TC_THEME, effectsMode: "power", nowMs: 1500 }).line;
    expect(pulsed).not.toBe(settled);

    // 3) /effects off, NO_COLOR, and TERM=dumb disable all timers and emit static semantic styling only
    const maxSnap = { available: fullAvailable, selected: "max" as const, adjustable: true, optional: false, untouched: false };
    expect(getEffortAnimationNextDelayMs(maxSnap, "off", 0)).toBeNull();
    const muted0 = renderEffortSliderLine({ effort: maxSnap, width: 80, row: 6, theme: ANSI_THEME, effectsMode: "off", nowMs: 0 }).line;
    const muted1 = renderEffortSliderLine({ effort: maxSnap, width: 80, row: 6, theme: ANSI_THEME, effectsMode: "off", nowMs: 600 }).line;
    expect(muted0).toBe(muted1);
    expect(muted0).not.toContain("\x1b[38;2;");
    expect(stripAnsi(muted0)).toContain("✦ max");

    const cfgHome = makeTempDir("tea-eff-mute-");
    writeFileSync(join(cfgHome, "tea.local.json"), JSON.stringify({ display: { effects: "off" } }), "utf8");
    expect(resolvePickerEffectsMode(cfgHome, { TEA_HOME: cfgHome })).toBe("off");
    expect(resolvePickerEffectsMode(cfgHome, { TEA_HOME: cfgHome, NO_COLOR: "1" })).toBe("off");
    expect(resolvePickerEffectsMode(cfgHome, { TEA_HOME: cfgHome, TERM: "dumb" })).toBe("off");

    // 4) Width-safe zero-wrap virtual terminal rendering at 40/60/80/100/120/160 cols & short terminal height
    const pickerState = new GroupedModelPickerState({
      title: "Select Model",
      models: SAMPLE_MODELS,
      customGroups: [{ name: "Favorites", models: ["anthropic/claude-sonnet-4", "openai/gpt-5"] }],
      currentModelRef: "anthropic/claude-sonnet-4",
      effort: { initialEffort: "max", resolveEfforts: () => fullAvailable },
    });
    const standaloneState = new EffortPickerState({
      title: "Main Session Effort (anthropic/claude-opus-4-7)",
      available: fullAvailable,
      currentEffort: "max",
      allowClear: true,
    });
    for (const cols of [40, 60, 80, 100, 120, 160]) {
      const modelLines = renderGroupedModelPicker(pickerState, cols, DARK_TC_THEME, {
        terminalRows: cols === 60 ? 14 : 30,
        effectsMode: "power",
        nowMs: 180,
      });
      expect(modelLines.every((l) => measureVisibleWidth(l) <= cols)).toBe(true);
      const vtModel = await renderInVirtualTerminal(modelLines, { cols, rows: modelLines.length + 2 });
      expect(vtModel.wrappedRows).toEqual([]);
      expect(vtModel.rows.join("\n")).toContain("Effort");
      expect(vtModel.rows.join("\n")).toContain("max");

      const effortLines = renderEffortPickerPanel(standaloneState, cols, DARK_TC_THEME, { effectsMode: "power", nowMs: 180 });
      expect(effortLines.every((l) => measureVisibleWidth(l) <= cols)).toBe(true);
      const vtEffort = await renderInVirtualTerminal(effortLines, { cols, rows: effortLines.length + 2 });
      expect(vtEffort.wrappedRows).toEqual([]);
      expect(vtEffort.rows.join("\n")).toContain("max");
    }
  });

  it("handles mouse clicks on effort slider stops/arrows, drives shimmer animation frames, and disposes timers cleanly", async () => {
    vi.useFakeTimers();
    try {
      let fakeNow = 0;
      const now = () => fakeNow;
      let renderRequests = 0;
      let capturedResult: unknown = null;

      // 1) Grouped model picker: clicking › and bar stops adjusts effort, shimmer ticks fire, and closing stops all timers
      const ctx = {
        mode: "tui",
        hasUI: true,
        ui: {
          custom: async <T,>(factory: (tui: { requestRender(): void }, theme: FooterThemeAdapter, kb: unknown, done: (v: T) => void) => {
            render(width: number): string[];
            handleInput(data: string): void;
            handleMouse(event: unknown): unknown;
            dispose?: () => void;
          }) =>
            await new Promise<T>((resolve) => {
              const comp = factory({ requestRender: () => { renderRequests += 1; } }, ANSI_THEME, {}, resolve);
              const initial = comp.render(80).map(stripAnsi);
              const effortRow = initial.findIndex((l) => l.trimStart().startsWith("Effort"));
              expect(effortRow).toBeGreaterThan(0);
              const nextCol = initial[effortRow]!.indexOf("›");
              expect(nextCol).toBeGreaterThan(0);

              // Initially at "medium" (no pulse) -> zero timers queued
              expect(vi.getTimerCount()).toBe(0);
              // Click › to step medium -> high (enters shimmer tier!)
              expect(comp.handleMouse({ type: "click", button: "left", x: nextCol, y: effortRow })).toEqual({ handled: true });
              expect(stripAnsi(comp.render(80)[effortRow] ?? "")).toContain("● high");
              expect(vi.getTimerCount()).toBe(1);

              // Advance shimmer timer -> triggers re-render
              const beforeTicks = renderRequests;
              fakeNow += EFFORT_SHIMMER_FRAME_MS;
              vi.advanceTimersByTime(EFFORT_SHIMMER_FRAME_MS);
              expect(renderRequests).toBeGreaterThan(beforeTicks);

              // Click directly on the "off" stop (first slot after "‹ ") -> steps to off, pulse runs then stops
              const prevCol = initial[effortRow]!.indexOf("‹");
              expect(comp.handleMouse({ type: "click", button: "left", x: prevCol + 2, y: effortRow })).toEqual({ handled: true });
              expect(stripAnsi(comp.render(80)[effortRow] ?? "")).toContain("· off");
              // Step back up to high via › then confirm with Enter
              comp.handleInput("\x1b[C"); // minimal
              comp.handleInput("\x1b[C"); // low
              comp.handleInput("\x1b[C"); // medium
              comp.handleInput("\x1b[C"); // high
              comp.handleInput("\r");
            }),
        },
      } as unknown as ExtensionContext;

      capturedResult = await openGroupedModelPicker({
        ctx,
        title: "Select Model",
        models: SAMPLE_MODELS,
        currentModelRef: "anthropic/claude-sonnet-4",
        effectsMode: "power",
        now,
        effort: {
          initialEffort: "medium",
          resolveEfforts: () => ["off", "minimal", "low", "medium", "high"],
        },
      });
      expect(capturedResult).toMatchObject({
        kind: "select",
        item: { ref: "anthropic/claude-sonnet-4" },
        effort: "high",
        effortHandled: true,
      });
      // Timer MUST be cleaned up after close!
      expect(vi.getTimerCount()).toBe(0);

      // 2) Standalone openEffortPicker supports keyboard, wheel, click, clear, AbortSignal, and RPC fallback
      const ac = new AbortController();
      const abortPromise = openEffortPicker({
        ctx: {
          mode: "tui",
          hasUI: true,
          ui: {
            custom: async <T,>(factory: (tui: { requestRender(): void }, theme: FooterThemeAdapter, kb: unknown, done: (v: T) => void) => {
              render(width: number): string[];
              handleInput(data: string): void;
              dispose?: () => void;
            }) =>
              await new Promise<T>((resolve) => {
                const comp = factory({ requestRender() {} }, ANSI_THEME, {}, resolve);
                comp.render(80);
                expect(vi.getTimerCount()).toBe(1); // started on "max" -> shimmer active
                ac.abort();
              }),
          },
        } as unknown as ExtensionContext,
        title: "Main Session Effort",
        available: ["low", "medium", "high", "max"],
        currentEffort: "max",
        signal: ac.signal,
        effectsMode: "power",
        now,
      });
      expect(await abortPromise).toEqual({ kind: "cancel" });
      expect(vi.getTimerCount()).toBe(0);

      // RPC fallback uses ui.select
      const rpcEffort = await openEffortPicker({
        ctx: {
          mode: "rpc",
          hasUI: true,
          ui: { select: async () => "high" },
        } as unknown as ExtensionContext,
        title: "Main Session Effort",
        available: ["low", "medium", "high"],
        currentEffort: "medium",
      });
      expect(rpcEffort).toEqual({ kind: "select", effort: "high" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("avoids forcing clamped 'off' when switching from non-reasoning/virtual models, aborts /agents effort on session_tree, and renders fixed-effort clear UX at 40 cols", async () => {
    // 1) Switching from non-reasoning model (clamped thinkingLevel="off") to reasoning model restores persisted/default effort instead of forcing "off"
    const teaHome = makeTempDir("tea-off-clamp-home-");
    const repo = makeTempDir("tea-off-clamp-repo-");
    writeFileSync(join(teaHome, "settings.json"), JSON.stringify({ defaultThinkingLevel: "high" }), "utf8");
    let activeModel: unknown = SAMPLE_MODELS[1]!.raw; // gpt-4o-mini (reasoning: false)
    let thinkingLevel = "off"; // Pi clamps non-reasoning model to "off"
    const notices: string[] = [];
    const pi = {
      on() {},
      registerCommand() {},
      async setModel(m: unknown) { activeModel = m; return true; },
      getThinkingLevel: () => thinkingLevel,
      setThinkingLevel: (lvl: string) => { thinkingLevel = lvl; },
      getSettings: () => ({}),
    } as unknown as ExtensionAPI;
    const triggerModelCmd = registerEffortExtension(pi, { ...process.env, TEA_HOME: teaHome });
    let nextKeys: string[] = [..."sonnet", "\r"];
    const ctx = {
      cwd: repo,
      hasUI: true,
      mode: "tui",
      get model() { return activeModel; },
      modelRegistry: { getAll: () => SAMPLE_MODELS.map((m) => m.raw), hasConfiguredAuth: () => true },
      ui: {
        notify: (m: string) => notices.push(m),
        select: async () => "Current session only",
        custom: async <T,>(factory: (tui: { requestRender(): void }, theme: FooterThemeAdapter, kb: unknown, done: (v: T) => void) => { handleInput(d: string): void }) =>
          await new Promise<T>((resolve) => {
            const comp = factory({ requestRender() {} }, ANSI_THEME, {}, resolve);
            for (const key of nextKeys) comp.handleInput(key);
          }),
      },
    } as unknown as ExtensionContext;
    expect(triggerModelCmd(ctx)).toBe(true);
    await waitFor(() => notices.length === 1);
    expect((activeModel as { id: string }).id).toBe("claude-sonnet-4");
    expect(thinkingLevel).toBe("high");

    // Intentional "off" on a reasoning model IS preserved when switching to another reasoning model
    thinkingLevel = "off";
    nextKeys = ["\r"];
    expect(triggerModelCmd(ctx, "gpt-5")).toBe(true);
    await waitFor(() => notices.length === 2);
    expect((activeModel as { id: string }).id).toBe("gpt-5");
    expect(thinkingLevel).toBe("off");

    // 2) Standalone /agents effort inline picker aborts cleanly on session_tree without mutating branch overrides
    const agHome = makeTempDir("tea-ag-tree-home-");
    const agRepo = makeTempDir("tea-ag-tree-repo-");
    const agHandlers = new Map<string, Array<(e: unknown, c: ExtensionContext) => unknown>>();
    const agCommands = new Map<string, { handler: (args: string, c: ExtensionContext) => Promise<void> }>();
    const agEntries: Array<{ customType: string; data: unknown }> = [];
    const agPi = {
      on(ev: string, fn: (e: unknown, c: ExtensionContext) => unknown) {
        const list = agHandlers.get(ev) ?? [];
        list.push(fn);
        agHandlers.set(ev, list);
      },
      registerCommand(name: string, spec: { handler: (args: string, c: ExtensionContext) => Promise<void> }) {
        agCommands.set(name, spec);
      },
      registerTool() {},
      registerShortcut() {},
      registerMessageRenderer() {},
      appendEntry(customType: string, data?: unknown) { agEntries.push({ customType, data }); },
      getThinkingLevel: () => "medium",
    } as unknown as ExtensionAPI;
    registerTeaBuiltinExtensions(agPi, { ...process.env, TEA_HOME: agHome, TEA_NO_AUTO_UPDATE: "1" });
    let capturedEffortComp: { handleInput(d: string): void } | null = null;
    let customResolved: unknown = null;
    const agCtx = {
      cwd: agRepo,
      hasUI: true,
      mode: "tui",
      model: SAMPLE_MODELS[0]!.raw,
      modelRegistry: { getAll: () => SAMPLE_MODELS.map((m) => m.raw), hasConfiguredAuth: () => true },
      sessionManager: { getEntries: () => [...agEntries], getBranch: () => [...agEntries] },
      ui: {
        notify() {}, setStatus() {}, setWidget() {}, setFooter() {},
        select: async () => "Current session only",
        custom: async <T,>(factory: (tui: { requestRender(): void }, theme: FooterThemeAdapter, kb: unknown, done: (v: T) => void) => { handleInput(d: string): void }) =>
          await new Promise<T>((resolve) => {
            capturedEffortComp = factory({ requestRender() {} }, ANSI_THEME, {}, (v) => {
              customResolved = v;
              resolve(v);
            });
          }),
      },
    } as unknown as ExtensionContext;
    const effortCmdPromise = agCommands.get("agents")!.handler("effort", agCtx);
    await waitFor(() => capturedEffortComp !== null);
    for (const fn of agHandlers.get("session_tree") ?? []) await fn({}, agCtx);
    await effortCmdPromise;
    expect(customResolved).toEqual({ kind: "cancel" });
    expect(agEntries).toHaveLength(0);

    // 3) Fixed single-level effort picker with allowClear renders "off (fixed)", skips redundant strip, and keeps "c clear" visible at 40 cols
    const fixedState = new EffortPickerState({
      title: "Select effort for @helper",
      available: ["off"],
      currentEffort: "off",
      allowClear: true,
    });
    const fixedLines = renderEffortPickerPanel(fixedState, 40, ANSI_THEME, { effectsMode: "power", nowMs: 0 });
    expect(fixedLines.every((l) => measureVisibleWidth(l) <= 40)).toBe(true);
    const fixedPlain = fixedLines.map(stripAnsi).join("\n");
    expect(fixedPlain).toContain("off (fixed)");
    expect(fixedPlain).not.toContain("[off]");
    expect(fixedPlain).not.toContain("←→ adjust");
    expect(fixedPlain).toContain("c clear");
  });

  it("drives progressive acceleration, shift-kick flash, visual roar, micro-shake, illuminated chrome, and 2-row /effort telemetry on max launch", async () => {
    const DARK_TC_THEME: FooterThemeAdapter = {
      appearance: "dark",
      fg: (c, text) => `\x1b[38;2;${c === "accent" ? "99;214;182" : "224;233;235"}m${text}\x1b[0m`,
      bold: (text) => `\x1b[1m${text}\x1b[0m`,
      getFgAnsi: (c) => `\x1b[38;2;${c === "accent" ? "99;214;182" : "224;233;235"}m`,
    };
    const LIGHT_TC_THEME: FooterThemeAdapter = {
      appearance: "light",
      fg: (c, text) => `\x1b[38;2;${c === "accent" ? "0;122;100" : "41;47;49"}m${text}\x1b[0m`,
      bold: (text) => `\x1b[1m${text}\x1b[0m`,
      getFgAnsi: (c) => `\x1b[38;2;${c === "accent" ? "0;122;100" : "41;47;49"}m`,
    };
    const fullAvailable = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

    // 1) Kinematic curve: spool -> sequential shift kick -> redline flash -> afterburner -> sustained overdrive
    const standalone = new EffortPickerState({
      title: "Main Session Effort (anthropic/claude-opus-4-7)",
      available: fullAvailable,
      currentEffort: "medium",
    });
    const calmHeight = renderEffortPickerPanel(standalone, 80, DARK_TC_THEME, { effectsMode: "power", nowMs: 1000 }).length;
    expect(standalone.selectLevel("max", 2000)).toBe(true);
    expect(standalone.effortSnapshot.pulseKind).toBe("launch");
    expect(standalone.effortSnapshot.pulseFrom).toBe("medium");

    const kStart = evaluateEffortKinematics(standalone.effortSnapshot, "power", 2000);
    const kMidSpool = evaluateEffortKinematics(standalone.effortSnapshot, "power", 2200);
    const kShift = evaluateEffortKinematics(standalone.effortSnapshot, "power", 2340);
    const kRedline = evaluateEffortKinematics(standalone.effortSnapshot, "power", 2660);
    const kOverdrive = evaluateEffortKinematics(standalone.effortSnapshot, "power", 2000 + EFFORT_MAX_LAUNCH_MS + 100);
    expect(kStart.phase).toBe("spool");
    expect(kMidSpool.rpm).toBeGreaterThan(kStart.rpm);
    expect(kShift.phase).toBe("shift_kick");
    expect(kShift.flash).toBeGreaterThan(0.5);
    expect(kRedline.phase).toBe("redline_flash");
    expect(kRedline.rpm).toBeGreaterThanOrEqual(0.99);
    expect(kRedline.roar).toBeGreaterThanOrEqual(0.95);
    expect(kRedline.thrust).toBeGreaterThanOrEqual(0.95);
    expect(kRedline.gForce).toBeGreaterThanOrEqual(2.0);
    expect(kRedline.shiftLights).toBe(5);
    expect(kOverdrive.phase).toBe("overdrive");
    expect(kOverdrive.shakeOffsetX).toBe(0);

    // 30fps launch cadence during active max launch, returning to 60ms steady shimmer after launch finishes
    expect(getEffortAnimationNextDelayMs(standalone.effortSnapshot, "power", 2660)).toBe(EFFORT_LAUNCH_FRAME_MS);
    expect(getEffortAnimationNextDelayMs(standalone.effortSnapshot, "power", 2000 + EFFORT_MAX_LAUNCH_MS)).toBe(EFFORT_SHIMMER_FRAME_MS);
    // Subtle mode keeps 60ms cadence and zero horizontal micro-shake across the entire launch
    const subtleShakes = Array.from({ length: 12 }, (_, i) =>
      evaluateEffortKinematics(standalone.effortSnapshot, "subtle", 2300 + i * 50).shakeOffsetX,
    );
    expect(subtleShakes.every((x) => x === 0)).toBe(true);
    // Power mode actually produces bounded ±1 horizontal micro-shake during peak launch
    const powerShakes = Array.from({ length: 12 }, (_, i) =>
      evaluateEffortKinematics(standalone.effortSnapshot, "power", 2340 + i * EFFORT_LAUNCH_FRAME_MS).shakeOffsetX,
    );
    expect(powerShakes.some((x) => x === 1)).toBe(true);
    expect(powerShakes.some((x) => x === -1)).toBe(true);
    expect(powerShakes.every((x) => x >= -1 && x <= 1)).toBe(true);

    // 2) Tapping → or clicking max while already on max triggers a ~480ms redline rev-blip
    expect(standalone.step(1, 5000)).toBe(true);
    expect(standalone.selectedEffort).toBe("max");
    expect(standalone.effortSnapshot.pulseKind).toBe("blip");
    expect(standalone.selectLevel("max", 5050)).toBe(true);
    expect(standalone.effortSnapshot.pulseKind).toBe("blip");
    expect(standalone.effortSnapshot.pulseStartedAtMs).toBe(5050);
    expect(getEffortAnimationNextDelayMs(standalone.effortSnapshot, "power", 5100)).toBe(EFFORT_LAUNCH_FRAME_MS);
    expect(getEffortAnimationNextDelayMs(standalone.effortSnapshot, "power", 5050 + EFFORT_MAX_BLIP_MS)).toBe(EFFORT_SHIMMER_FRAME_MS);

    // Rigid micro-shake keeps slider right-side telemetry invariant (no flicker) across shakeX ∈ {-1, 0, +1} at tight width 58
    const rigState = new EffortPickerState({ title: "Effort", available: fullAvailable, currentEffort: "xhigh" });
    rigState.step(1, 2000);
    const rigTimes = Array.from({ length: 10 }, (_, i) => 2620 + i * EFFORT_LAUNCH_FRAME_MS);
    const rigSamples = rigTimes.map((t) => ({
      kin: evaluateEffortKinematics(rigState.effortSnapshot, "power", t),
      plain: stripAnsi(renderEffortSliderLine({ effort: rigState.effortSnapshot, width: 58, row: 2, theme: DARK_TC_THEME, effectsMode: "power", nowMs: t }).line),
    }));
    expect(rigSamples.every((s) => s.kin.phase === "redline_flash" || s.kin.phase === "afterburner")).toBe(true);
    const redlineSamples = rigSamples.filter((s) => s.kin.phase === "redline_flash");
    expect(redlineSamples.some((s) => s.kin.shakeOffsetX === 1)).toBe(true);
    expect(redlineSamples.some((s) => s.kin.shakeOffsetX === -1)).toBe(true);
    expect(new Set(redlineSamples.map((s) => s.plain.includes("RPM"))).size).toBe(1);

    // 3) Standalone /effort keeps fixed height across off..max (no layout jump), omits 2-row stage on off / narrow / short rows
    const launchLines = renderEffortPickerPanel(standalone, 80, DARK_TC_THEME, { effectsMode: "power", nowMs: 5180 });
    expect(launchLines.length).toBe(calmHeight);
    expect(launchLines.join("\n")).toContain("\x1b[48;2;"); // truecolor radiant bg glow during peak flash
    const lightLaunch = renderEffortPickerPanel(standalone, 80, LIGHT_TC_THEME, { effectsMode: "power", nowMs: 5180 });
    expect(lightLaunch.join("\n")).toContain("\x1b[48;2;");
    expect(lightLaunch.join("\n")).not.toBe(launchLines.join("\n"));
    const ansiLaunch = renderEffortPickerPanel(standalone, 80, ANSI_THEME, { effectsMode: "power", nowMs: 5180 });
    expect(ansiLaunch.join("\n")).not.toContain("\x1b[38;2;");
    expect(ansiLaunch.join("\n")).not.toContain("\x1b[48;2;");
    expect(renderEffortTelemetryStage({ effort: standalone.effortSnapshot, width: 47, theme: DARK_TC_THEME, effectsMode: "power", nowMs: 5180 })).toEqual([]);
    expect(renderEffortTelemetryStage({ effort: standalone.effortSnapshot, width: 80, theme: DARK_TC_THEME, effectsMode: "off", nowMs: 5180 })).toEqual([]);
    expect(renderEffortTelemetryStage({ effort: standalone.effortSnapshot, width: 80, theme: DARK_TC_THEME, effectsMode: "power", nowMs: 5180, terminalRows: 10 })).toEqual([]);

    // 4) /model picker keeps zero extra rows on max launch while illuminating top/bottom chrome & slider, and clears pulse on row switch
    const modelState = new GroupedModelPickerState({
      title: "Select Model",
      models: SAMPLE_MODELS,
      currentModelRef: "anthropic/claude-sonnet-4",
      effort: { initialEffort: "xhigh", resolveEfforts: () => fullAvailable },
    });
    const calmModelLines = renderGroupedModelPicker(modelState, 80, DARK_TC_THEME, { effectsMode: "power", nowMs: 1000 });
    expect(modelState.stepEffort(1, 2000)).toBe(true);
    expect(modelState.snapshot.effort?.pulseKind).toBe("launch");
    const peakModelLines = renderGroupedModelPicker(modelState, 80, DARK_TC_THEME, { effectsMode: "power", nowMs: 2660 });
    expect(peakModelLines.length).toBe(calmModelLines.length);
    expect(peakModelLines[0]).toContain("\x1b[48;2;"); // illuminated top divider
    expect(peakModelLines.at(-1)).toContain("\x1b[48;2;"); // illuminated bottom rule
    expect(stripAnsi(peakModelLines.join("\n"))).toContain("REDLINE");
    // Tapping → or clicking max again rev-blips; moving ↓ to another model clears stale pulse
    expect(modelState.stepEffort(1, 4000)).toBe(true);
    expect(modelState.snapshot.effort?.pulseKind).toBe("blip");
    expect(modelState.setEffort("max", 4100)).toBe(true);
    expect(modelState.snapshot.effort?.pulseKind).toBe("blip");
    expect(modelState.snapshot.effort?.pulseStartedAtMs).toBe(4100);
    modelState.handleInput("\x1b[B");
    expect(modelState.snapshot.effort?.pulseStartedAtMs).toBeUndefined();

    // 5) Zero-wrap virtual terminal rendering during peak shake across 40/48/60/80/100/120/160 cols
    const shakeModelState = new GroupedModelPickerState({
      title: "Select Model",
      models: SAMPLE_MODELS,
      currentModelRef: "anthropic/claude-sonnet-4",
      effort: { initialEffort: "xhigh", resolveEfforts: () => fullAvailable },
    });
    shakeModelState.stepEffort(1, 2000);
    const shakeEffortState = new EffortPickerState({
      title: "Main Session Effort (anthropic/claude-opus-4-7)",
      available: fullAvailable,
      currentEffort: "xhigh",
    });
    shakeEffortState.step(1, 2000);
    for (const cols of [40, 48, 60, 80, 100, 120, 160]) {
      for (const sampleMs of [2340, 2520, 2660]) {
        const mLines = renderGroupedModelPicker(shakeModelState, cols, DARK_TC_THEME, { effectsMode: "power", nowMs: sampleMs });
        expect(mLines.every((l) => measureVisibleWidth(l) <= cols)).toBe(true);
        const vtM = await renderInVirtualTerminal(mLines, { cols, rows: mLines.length + 2 });
        expect(vtM.wrappedRows).toEqual([]);

        const eLines = renderEffortPickerPanel(shakeEffortState, cols, DARK_TC_THEME, { effectsMode: "power", nowMs: sampleMs });
        expect(eLines.every((l) => measureVisibleWidth(l) <= cols)).toBe(true);
        const vtE = await renderInVirtualTerminal(eLines, { cols, rows: eLines.length + 2 });
        expect(vtE.wrappedRows).toEqual([]);
      }
    }

    // Illuminated chrome helper fallback returns static rules when effectsMode === "off"
    const mutedDiv = renderEffortPanelDivider({ title: "Effort", width: 60, theme: ANSI_THEME, effort: shakeEffortState.effortSnapshot, effectsMode: "off", nowMs: 2660 });
    const mutedBot = renderEffortPanelBottomRule({ width: 60, theme: ANSI_THEME, effort: shakeEffortState.effortSnapshot, effectsMode: "off", nowMs: 2660 });
    expect(stripAnsi(mutedDiv)).not.toContain("✦");
    expect(stripAnsi(mutedBot)).not.toContain("✦");
  });

  it("reschedules EffortAnimationScheduler to 30fps on max launch and aligns slider click hitboxes during micro-shake", async () => {
    vi.useFakeTimers();
    try {
      let fakeNow = 0;
      const now = () => fakeNow;
      let renders = 0;
      let chosen: unknown = null;
      const ctx = {
        mode: "tui",
        hasUI: true,
        ui: {
          custom: async <T,>(factory: (tui: { requestRender(): void; terminal?: { rows?: number } }, theme: FooterThemeAdapter, kb: unknown, done: (v: T) => void) => {
            render(width: number): string[];
            handleInput(data: string): void;
            handleMouse(event: unknown): unknown;
          }) =>
            await new Promise<T>((resolve) => {
              const comp = factory({ requestRender: () => { renders += 1; }, terminal: { rows: 24 } }, ANSI_THEME, {}, resolve);
              // Start on xhigh -> 60ms steady timer queued
              comp.render(80);
              expect(vi.getTimerCount()).toBe(1);
              // Upshift to max -> reschedules immediately to 33ms (EFFORT_LAUNCH_FRAME_MS)
              comp.handleInput("\x1b[C");
              const before = renders;
              fakeNow += EFFORT_LAUNCH_FRAME_MS;
              vi.advanceTimersByTime(EFFORT_LAUNCH_FRAME_MS);
              expect(renders).toBeGreaterThan(before);

              // Jump to peak shake frame (660ms), render to refresh hitboxes, and verify ‹ click steps down cleanly
              fakeNow = 660;
              const peakPlain = comp.render(80).map(stripAnsi);
              const sliderRow = peakPlain.findIndex((l) => l.trimStart().startsWith("Effort"));
              const prevCol = peakPlain[sliderRow]!.indexOf("‹");
              expect(prevCol).toBeGreaterThan(0);
              expect(comp.handleMouse({ type: "click", button: "left", x: prevCol, y: sliderRow })).toEqual({ handled: true });
              expect(stripAnsi(comp.render(80)[sliderRow] ?? "")).toContain("◉ xhigh");
              comp.handleInput("\r");
            }),
        },
      } as unknown as ExtensionContext;

      chosen = await openEffortPicker({
        ctx,
        title: "Main Session Effort",
        available: ["low", "medium", "high", "xhigh", "max"],
        currentEffort: "xhigh",
        effectsMode: "power",
        now,
      });
      expect(chosen).toEqual({ kind: "select", effort: "xhigh" });
      expect(vi.getTimerCount()).toBe(0);

      // 2) Vertical resize cache invalidation on TeaEffortPickerComponent (terminal.rows 24 -> 10 hides 2-row stage and shifts strip hitboxes)
      const terminal = { rows: 24 };
      let tallRows = 0;
      let shortRows = 0;
      const resizedPick = await openEffortPicker({
        ctx: {
          mode: "tui",
          hasUI: true,
          ui: {
            custom: async <T,>(factory: (tui: { requestRender(): void; terminal?: { rows?: number } }, theme: FooterThemeAdapter, kb: unknown, done: (v: T) => void) => {
              render(width: number): string[];
              handleInput(data: string): void;
              handleMouse(event: unknown): unknown;
            }) =>
              await new Promise<T>((resolve) => {
                const comp = factory({ requestRender: () => {}, terminal }, ANSI_THEME, {}, resolve);
                tallRows = comp.render(80).length;
                terminal.rows = 10;
                const shortPlain = comp.render(80).map(stripAnsi);
                shortRows = shortPlain.length;
                const stripRow = shortPlain.findIndex((l) => l.includes("low · "));
                const lowCol = shortPlain[stripRow]!.indexOf("low");
                expect(comp.handleMouse({ type: "click", button: "left", x: lowCol, y: stripRow })).toEqual({ handled: true });
                comp.handleInput("\r");
              }),
          },
        } as unknown as ExtensionContext,
        title: "Main Session Effort",
        available: ["low", "medium", "high", "xhigh", "max"],
        currentEffort: "high",
        effectsMode: "power",
        now,
      });
      expect(tallRows - shortRows).toBe(2);
      expect(resizedPick).toEqual({ kind: "select", effort: "low" });
      expect(vi.getTimerCount()).toBe(0);

      // 3) Grouped model picker slider click alignment during peak max micro-shake
      fakeNow = 0;
      const shakenModelPick = await openGroupedModelPicker({
        ctx: {
          mode: "tui",
          hasUI: true,
          ui: {
            custom: async <T,>(factory: (tui: { requestRender(): void; terminal?: { rows?: number } }, theme: FooterThemeAdapter, kb: unknown, done: (v: T) => void) => {
              render(width: number): string[];
              handleInput(data: string): void;
              handleMouse(event: unknown): unknown;
            }) =>
              await new Promise<T>((resolve) => {
                const comp = factory({ requestRender: () => {}, terminal: { rows: 24 } }, ANSI_THEME, {}, resolve);
                comp.render(80);
                comp.handleInput("\x1b[C"); // xhigh -> max launch at t=0
                fakeNow = 660;
                const peak = comp.render(80).map(stripAnsi);
                const effortRow = peak.findIndex((l) => l.trimStart().startsWith("Effort"));
                const prevCol = peak[effortRow]!.indexOf("‹");
                expect(comp.handleMouse({ type: "click", button: "left", x: prevCol, y: effortRow })).toEqual({ handled: true });
                comp.handleInput("\r");
              }),
          },
        } as unknown as ExtensionContext,
        title: "Select Model",
        models: SAMPLE_MODELS,
        currentModelRef: "anthropic/claude-sonnet-4",
        effectsMode: "power",
        now,
        effort: {
          initialEffort: "xhigh",
          resolveEfforts: () => ["low", "medium", "high", "xhigh", "max"],
        },
      });
      expect(shakenModelPick).toMatchObject({ kind: "select", effort: "xhigh", effortHandled: true });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
