import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import * as btw from "../../src/core/btw/side-session.js";
import { resolveSlashCommandSyntaxHint } from "../../src/core/tui/terminal-ux.js";
import { BTW_USAGE } from "../../src/extensions/btw/commands.js";
import { registerBtwExtension } from "../../src/extensions/btw/index.js";
import { extractInsertableText } from "../../src/extensions/btw/overlay-format.js";
import { type BtwOverlayTheme, TeaBtwOverlay } from "../../src/extensions/btw/overlay.js";
import { stripAnsi } from "../../src/core/tui-footer.js";

interface Reply {
  text: string;
  error?: string;
  stopReason?: "length" | "aborted";
  wait?: Promise<void>;
}

const cleanup: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const fn of cleanup.splice(0).reverse()) fn();
});

async function setup(...replies: Reply[]) {
  const dir = mkdtempSync(join(tmpdir(), "tea-btw-ui-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  const model = runtime.getModels()[0]!;
  await runtime.setRuntimeApiKey(model.provider, "offline");
  const stream = vi.fn(() => {
    const reply = replies.shift();
    if (!reply) throw new Error("Unexpected provider call");
    const stopReason = reply.error ? "error" : reply.stopReason ?? "stop";
    const output = stopReason === "length" ? model.maxTokens : 1;
    const message = {
      role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
      usage: { input: 1, output, cacheRead: 0, cacheWrite: 0, totalTokens: output + 1, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      content: [{ type: "text", text: reply.text }], errorMessage: reply.error, stopReason,
    };
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: "start", partial: { ...message, content: [] } };
        await reply.wait;
        if (stopReason === "error" || stopReason === "aborted") {
          yield { type: "text_delta", contentIndex: 0, delta: reply.text, partial: message };
          yield { type: "error", reason: stopReason, error: message };
        } else yield { type: "done", reason: stopReason, message };
      },
      result: async () => message,
    };
  });
  const create = btw.createBtwSideSession;
  const events: btw.BtwStreamEvent[] = [];
  let side: btw.BtwSideSession;
  vi.spyOn(btw, "createBtwSideSession").mockImplementation(async (options) => {
    side = await create({
      ...options, model, modelRuntime: runtime, streamFn: stream,
      onEvent(event) { events.push(event); options.onEvent?.(event); },
    });
    cleanup.push(side.dispose);
    return side;
  });
  return { ...setupUi(dir), stream, events, side: () => side };
}

function setupUi(dir: string, extra?: {
  mode?: "tui" | "print";
  model?: unknown;
  modelRegistry?: unknown;
  appendUsage?: (record: unknown) => void;
  getBranch?: () => unknown[];
  getLeafId?: () => string | null;
  getSessionId?: () => string;
}) {
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const commands = new Map<string, {
    handler(args: string, ctx: ExtensionContext): Promise<void>;
    getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string; description?: string }> | null;
  }>();
  const shortcuts = new Map<string, { handler(ctx: ExtensionContext): void }>();
  const send = vi.fn();
  const notify = vi.fn();
  const appendUsage = extra?.appendUsage ?? vi.fn();
  const pi = {
    on(event: string, fn: (e: unknown, ctx: ExtensionContext) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    registerCommand: commands.set.bind(commands),
    registerShortcut: shortcuts.set.bind(shortcuts),
    sendUserMessage: send,
    appendUsage,
  };
  registerBtwExtension(pi as unknown as ExtensionAPI, { TEA_HOME: dir });
  let view: TeaBtwOverlay;
  let visible = false;
  let customOptions: unknown;
  let customCalls = 0;
  const widgets = new Map<string, { placement?: string; render(width: number): string[] }>();
  const mode = extra?.mode ?? "tui";
  const ctx = {
    mode,
    hasUI: mode === "tui",
    cwd: dir,
    model: extra?.model,
    modelRegistry: extra?.modelRegistry,
    sessionManager: {
      getEntries: () => extra?.getBranch?.() ?? [],
      getBranch: () => extra?.getBranch?.() ?? [],
      getLeafId: () => extra?.getLeafId?.() ?? "leaf-1",
      getSessionId: () => extra?.getSessionId?.() ?? "sess-1",
    },
    ui: {
      notify,
      setWidget: (key: string, content: Function | undefined, options?: { placement?: string }) => {
        if (!content) { widgets.delete(key); return; }
        const comp = content({ requestRender() {} }, { fg: (_: string, s: string) => s, bold: (s: string) => s });
        widgets.set(key, { placement: options?.placement, render: (w: number) => comp.render(w) });
      },
      custom: (factory: Function, options?: unknown) => new Promise<void>((resolve) => {
        customCalls += 1;
        customOptions = options;
        let closed = false;
        visible = true;
        view = factory({ terminal: { rows: 30 }, requestRender() {} }, { fg: (_: string, s: string) => s, bold: (s: string) => s }, {}, () => {
          if (closed) return;
          visible = false;
          closed = true;
          view.dispose();
          resolve();
        });
        cleanup.push(() => view.dispose());
        view.focused = true;
      }),
    },
  } as unknown as ExtensionContext;
  return {
    ctx,
    send,
    notify,
    appendUsage,
    emit: (event: string, payload: Record<string, unknown> = {}) => {
      for (const fn of handlers.get(event) ?? []) fn(payload, ctx);
    },
    customCalls: () => customCalls,
    command: (name: string, question = "") => commands.get(name)!.handler(question, ctx),
    completions: (name: string, prefix = "") => commands.get(name)?.getArgumentCompletions?.(prefix) ?? null,
    input: (key: string) => view.handleInput(key),
    screen: () => stripAnsi(view.render(76).join("\n")),
    lines: () => view.render(76).map(stripAnsi),
    visible: () => visible,
    toggle: () => shortcuts.get("ctrl+`")!.handler(ctx),
    toggleAlias: () => shortcuts.get("alt+/")!.handler(ctx),
    customOptions: () => customOptions,
    dockBar: () => {
      const w = widgets.get("tea-btw-dock");
      return w ? { placement: w.placement, text: stripAnsi(w.render(76).join("\n")) } : undefined;
    },
  };
}

it.each([
  ["\x1b[96;5u", "\x1b[Z"], ["\x1b[27;5;96~", "\x1b[9;2u"],
  ["\x1b/", "\x1bw"], ["\x1b[47;3u", "\x1b[119;3u"], ["\x1b[27;3;47~", "\x1b[27;3;119~"],
  ["\x1b[47;67u", "\x1b[119;131u"], ["\x1b[47:63;195u", "\x1b[119:87;67:1u"],
])("restores focus, height toggle, and draft for shortcut %j", async (focus, size) => {
  const dir = mkdtempSync(join(tmpdir(), "tea-btw-shortcut-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const ui = setupUi(dir);
  ui.toggle();
  await Promise.resolve();
  expect.soft(ui.customOptions()).toBeUndefined();
  const compactHeight = ui.lines().length;
  ui.input("draft");
  ui.input(size);
  await Promise.resolve();
  expect.soft(ui.lines().length).toBeGreaterThan(compactHeight);
  expect.soft(ui.screen()).not.toContain("╭");
  expect.soft(ui.screen()).toContain("Shift+Tab compact");
  ui.input(focus);
  expect.soft(ui.visible()).toBe(false);
  expect.soft(ui.dockBar()).toEqual(expect.objectContaining({ placement: "belowEditor" }));
  expect.soft(ui.dockBar()?.text).toContain("draft");
  expect.soft(ui.dockBar()?.text).toContain("╶─");
  ui.toggleAlias();
  expect(ui.visible()).toBe(true);
  expect.soft(ui.dockBar()).toBeUndefined();
  expect(ui.screen()).toContain("> draft");
  ui.input("\x1b");
  expect(ui.visible()).toBe(false);
  expect(ui.dockBar()).toBeUndefined();
});

it.each(["compact", "expanded"] as const)("keeps the %s BTW composer visible while the terminal shrinks and grows", (mode) => {
  const tui = { terminal: { rows: 28 }, requestRender() {} };
  const view = new TeaBtwOverlay(tui, { fg: (_, s) => s, bold: (s) => s }, "readonly", {
    onSubmit() {}, onAbortOrClose() {}, onUnfocus() {}, onToggleSize() {},
    getSizeMode: () => mode, getMetaLabel: () => "", isBusy: () => false,
  });
  view.focused = true;
  view.pushStreamEvent({ kind: "user", text: "question" });
  view.pushStreamEvent({ kind: "text_delta", text: "line\n".repeat(15) + "answer tail" });
  view.handleInput("draft");
  for (const [width, height] of [[100, 28], [46, 12], [100, 14], [46, 5], [100, 28]] as const) {
    tui.terminal.rows = height;
    const rows = view.render(width);
    const maxDocked = height - (height >= 16 ? (mode === "expanded" ? 4 : 6) : height >= 8 ? (mode === "expanded" ? 2 : 3) : 1);
    expect.soft(rows.length).toBeLessThanOrEqual(maxDocked);
    const visible = rows.join("\n");
    expect.soft(visible).toContain("> draft\x1b_pi:c\x07");
    if (height >= 12) {
      expect.soft(visible).toContain("Esc close");
      expect.soft(visible).toContain("answer tail");
    }
  }
  view.dispose();
});

it("reopens completed exchanges without replaying turns or reviving a cleared thread", async () => {
  const ui = await setup({ text: "old reply" }, { text: "new reply" }, { text: "help reply" }, { text: "ro reply" });
  await ui.command("btw", "first question");
  await vi.waitFor(() => expect(ui.screen()).toContain("old reply"));
  ui.input("\x1b");
  expect(ui.visible()).toBe(false);
  // Esc on an active thread keeps the minimized dock bar visible
  expect.soft(ui.dockBar()?.text).toContain("1 turn");
  await ui.command("btw");
  expect.soft(ui.screen()).toContain("┃ first question");
  expect.soft(ui.screen()).toContain("old reply");
  ui.input("\x1bw");
  await Promise.resolve();
  ui.input("\x1b/");
  ui.toggle();
  expect.soft(ui.screen().match(/old reply/g)).toHaveLength(1);
  expect(ui.stream).toHaveBeenCalledOnce();
  await ui.command("btw", "inject");
  expect(ui.send).toHaveBeenCalledExactlyOnceWith("[BTW side conversation handoff]\n\nUser: first question\nAssistant: old reply", { deliverAs: "followUp" });
  ui.toggle();
  await Promise.resolve();
  expect.soft(ui.screen()).toContain("old reply");
  await ui.command("btw", "new second question");
  await vi.waitFor(() => expect(ui.screen()).toContain("new reply"));
  expect(ui.screen()).not.toContain("old reply");
  // In-drawer /clear starts a fresh BTW session while keeping the drawer open (without sending to the model)
  const prevSide = ui.side();
  ui.input("/clear");
  ui.input("\r");
  expect(ui.visible()).toBe(true);
  expect(ui.screen()).toContain("Enter sends a side question");
  expect(ui.screen()).not.toContain("new reply");
  await vi.waitFor(() => expect(ui.side()).not.toBe(prevSide));
  expect(ui.stream).toHaveBeenCalledTimes(2);
  // In-drawer /exit closes the drawer and disposes the session
  ui.input("/exit");
  ui.input("\r");
  expect(ui.visible()).toBe(false);
  expect(ui.dockBar()).toBeUndefined();
  await ui.command("btw");
  expect(ui.screen()).toContain("Enter sends a side question");
  expect(ui.screen()).not.toContain("new reply");
  expect(ui.stream).toHaveBeenCalledTimes(2);
  // Ctrl+C closes an idle empty drawer cleanly
  ui.input("\x03");
  expect(ui.visible()).toBe(false);
  // Natural-language "/btw help <question>" submits as a question rather than printing usage,
  // and multiline "/btw ask\n..." splits on any whitespace.
  await ui.command("btw", "help me understand this");
  await vi.waitFor(() => expect(ui.screen()).toContain("help reply"));
  expect(ui.stream).toHaveBeenCalledTimes(3);
  await ui.command("btw", "ask\nmultiline readonly check");
  await vi.waitFor(() => expect(ui.screen()).toContain("ro reply"));
  expect(ui.screen()).toContain("read-only");
});

it("reserves an accepted question before initialization and lets Esc cancel without losing a new draft", async () => {
  const ui = await setup({ text: "Only answer" });
  await ui.command("btw", "first");
  expect.soft(ui.screen()).toContain("Esc stop");
  ui.input("second");
  ui.input("\r");
  expect.soft(ui.screen()).toContain("> second");
  ui.input("\x1b");
  expect.soft(ui.visible()).toBe(true);
  await vi.waitFor(() => expect(ui.side()).toBeDefined());
  expect(ui.stream).not.toHaveBeenCalled();
  ui.input("\r");
  await vi.waitFor(() => expect(ui.side().getExchanges()).toEqual([{ user: "second", assistant: "Only answer" }]));
});

it("rejects busy inline commands before relabeling the active turn and accepts a later retry", async () => {
  const gate = Promise.withResolvers<void>();
  const ui = await setup({ text: "First answer", wait: gate.promise }, { text: "Second answer" });
  await ui.command("btw", "A");
  await vi.waitFor(() => expect(ui.stream).toHaveBeenCalledOnce());
  try {
    for (const args of ["B", "ask B"]) {
      if (ui.visible()) ui.input("\x1b/");
      expect.soft(ui.dockBar()?.text).toContain("working...");
      ui.notify.mockClear();
      await ui.command("btw", args);
      expect.soft(ui.notify).toHaveBeenCalledWith(expect.stringMatching(/wait|retry/i), "warning");
      expect.soft(ui.screen()).not.toContain("read-only");
    }
  } finally {
    gate.resolve();
  }
  await vi.waitFor(() => expect(ui.screen()).toContain("First answer"));
  expect.soft(ui.dockBar()?.text).toContain("1 turn");
  await ui.command("btw", "ask B");
  expect.soft(ui.dockBar()).toBeUndefined();
  await vi.waitFor(() => expect(ui.screen()).toContain("Second answer"));
  expect(ui.screen()).toContain("read-only");
  expect(ui.stream).toHaveBeenCalledTimes(2);
});

it("marks output-limited replies as incomplete and excludes them from handoff and replay", async () => {
  const ui = await setup({ text: "unfinished reply", stopReason: "length" }, { text: "complete reply" });
  await ui.command("btw", "ask first");
  await vi.waitFor(() => expect(ui.events.at(-1)?.kind).toBe("agent_end"));
  expect.soft(ui.screen()).toContain("unfinished reply");
  expect.soft(ui.screen()).toMatch(/truncated|output limit/i);
  expect.soft(ui.events.at(-1)?.outcome).not.toBe("completed");
  expect.soft(ui.side().getExchanges()).toEqual([]);
  await ui.command("btw", "inject");
  expect.soft(ui.send).not.toHaveBeenCalled();
  await ui.command("btw", "ask second");
  await vi.waitFor(() => expect(ui.screen()).toContain("complete reply"));
  expect(ui.side().getExchanges()).toEqual([{ user: "second", assistant: "complete reply" }]);
  ui.input("\x1b");
  await ui.command("btw", "ask");
  expect(ui.screen()).toContain("complete reply");
  await ui.command("btw", "inject");
  expect(ui.send).toHaveBeenCalledExactlyOnceWith("[BTW side conversation handoff]\n\nUser: second\nAssistant: complete reply", { deliverAs: "followUp" });
});

it("does not send failed, aborted or truncated summaries and keeps the thread available for a successful retry", async () => {
  const ui = await setup(
    { text: "original" }, { text: "failed", error: "Model unavailable" }, { text: "partial", stopReason: "aborted" },
    { text: "incomplete summary", stopReason: "length" }, { text: "summary" },
  );
  await ui.command("btw", "ask question");
  await vi.waitFor(() => expect(ui.side().getExchanges()).toHaveLength(1));
  const count = ui.events.length;
  for (const expected of [/Model unavailable/i, /cancel|abort/i, /truncated|output limit/i]) {
    await ui.command("btw", "summarize");
    expect.soft(ui.send).not.toHaveBeenCalled();
    expect.soft(ui.notify).toHaveBeenLastCalledWith(expect.stringMatching(expected), expect.stringMatching(/warning|error/));
    expect.soft(ui.visible()).toBe(true);
  }
  await ui.command("btw", "summarize");
  expect(ui.events).toHaveLength(count);
  expect(ui.send).toHaveBeenCalledExactlyOnceWith("[BTW side conversation handoff]\n\nsummary", { deliverAs: "followUp" });
  await ui.command("btw", "inject");
  expect(ui.send).toHaveBeenLastCalledWith("[BTW side conversation handoff]\n\nUser: question\nAssistant: original", { deliverAs: "followUp" });
});

it.each([true, false])("keeps a failed attempt out of the accepted reply (cancel: %s)", async (cancel) => {
  const ui = await setup({ text: "Use A", error: "stream was interrupted" }, { text: "Use B" });
  await ui.command("btw", "ask choose");
  await vi.waitFor(() => expect(ui.events.some((e) => e.kind === "turn_end")).toBe(true));
  if (cancel) {
    ui.input("\x1b");
    await vi.waitFor(() => expect(ui.side().isBusy()).toBe(false));
    expect.soft(ui.events.at(-1)?.outcome).toBe("aborted");
    expect.soft(ui.side().getExchanges()).toEqual([]);
    await ui.command("btw", "inject");
    expect.soft(ui.send).not.toHaveBeenCalled();
    await ui.command("btw", "ask choose");
  }
  await vi.waitFor(() => expect(ui.stream).toHaveBeenCalledTimes(2), { timeout: 6000 });
  await vi.waitFor(() => expect(ui.side().isBusy()).toBe(false));
  expect(ui.screen()).not.toContain("Use A");
  expect(ui.screen().match(/Use B/g)).toHaveLength(1);
  expect(ui.side().getExchanges()).toEqual([{ user: "choose", assistant: "Use B" }]);
});

it("generates BTW next-message ghost suggestion after completed turn, accepts with Tab and RightArrow, keeps Shift+Tab for height, and respects config/abort", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tea-btw-sug-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  const model = { ...runtime.getModels()[0]!, reasoning: true };
  await runtime.setRuntimeApiKey(model.provider, "offline");

  const btwReplies = ["Check src/auth.ts for token checks.", "Verified token expiry handling."];
  const btwStream = vi.fn(() => {
    const text = btwReplies.shift() ?? "done";
    const message = {
      role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      content: [{ type: "text", text }], stopReason: "stop",
    };
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: "start", partial: { ...message, content: [] } };
        yield { type: "done", reason: "stop", message };
      },
      result: async () => message,
    };
  });

  const create = btw.createBtwSideSession;
  let activeSide: btw.BtwSideSession | undefined;
  vi.spyOn(btw, "createBtwSideSession").mockImplementation(async (options) => {
    const side = await create({ ...options, model, modelRuntime: runtime, streamFn: btwStream });
    activeSide = side;
    cleanup.push(side.dispose);
    return side;
  });

  const suggestionTexts = ["Verify token expiry handling next", "Check refresh token rotation", "Should never be used"];
  const streamSimple = vi.fn((_m: unknown, _ctx: unknown, opts: { signal?: AbortSignal; reasoning?: unknown }) => ({
    result: async () => {
      const text = suggestionTexts.shift() ?? "";
      return {
        role: "assistant",
        content: [{ type: "text", text }],
        stopReason: opts.signal?.aborted ? "aborted" : "stop",
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
    },
  }));
  const appendUsage = vi.fn();
  const ui = setupUi(dir, {
    model,
    appendUsage,
    modelRegistry: {
      getAll: () => [model],
      hasConfiguredAuth: () => true,
      streamSimple,
    },
  });

  await ui.command("btw", "ask Where is auth validated?");
  await vi.waitFor(() => expect(ui.screen()).toContain("Verify token expiry handling next"));
  expect.soft(ui.screen()).toContain("Tab/→ accept");
  expect.soft(streamSimple).toHaveBeenCalledTimes(1);
  expect.soft(streamSimple.mock.calls[0]?.[2]?.reasoning).toBe("minimal");
  expect.soft(appendUsage).toHaveBeenCalledWith(expect.objectContaining({ kind: "prompt-suggestion" }));

  // Verify BTW suggestion uses read-only BTW instruction (no main-session skill/command execution)
  const btwPrompt = (streamSimple.mock.calls[0]?.[1] as { messages?: Array<{ content?: string }> } | undefined)?.messages?.[0]?.content ?? "";
  expect.soft(btwPrompt).toContain("read-only follow-up question");
  expect.soft(btwPrompt).not.toContain("<available_skills>");

  // Shift+Tab toggles height without accepting suggestion
  const beforeRows = ui.lines().length;
  ui.input("\x1b[Z");
  expect.soft(ui.lines().length).toBeGreaterThan(beforeRows);
  expect.soft(ui.screen()).toContain("Verify token expiry handling next");

  // Tab accepts suggestion into draft and Enter submits it
  ui.input("\t");
  expect.soft(ui.screen()).not.toContain("Tab/→ accept");
  expect.soft(ui.screen()).toContain("> Verify token expiry handling next");

  // Submit Turn 2, then verify RightArrow (\x1b[C) also accepts suggestion on empty draft (and does not overwrite non-empty draft)
  ui.input("\r");
  await vi.waitFor(() => expect(ui.screen()).toContain("Verified token expiry handling."));
  await vi.waitFor(() => expect(ui.screen()).toContain("Check refresh token rotation"));
  expect.soft(streamSimple).toHaveBeenCalledTimes(2);
  ui.input("\x1b[C");
  expect.soft(ui.screen()).not.toContain("Tab/→ accept");
  expect.soft(ui.screen()).toContain("> Check refresh token rotation");
  ui.input("\x1b[C");
  expect.soft(ui.screen()).toContain("> Check refresh token rotation");

  // Disable promptSuggestion via Layer 3 tea.local.json -> next BTW turn skips suggestion
  writeFileSync(join(dir, "tea.local.json"), JSON.stringify({ promptSuggestion: { enabled: false } }), "utf8");
  ui.input("\r");
  await vi.waitFor(() => expect(activeSide?.isBusy()).toBe(false));
  await Promise.resolve();
  await Promise.resolve();
  expect(streamSimple).toHaveBeenCalledTimes(2);

  // Manual mode also disables BTW auto suggestions
  writeFileSync(join(dir, "tea.local.json"), JSON.stringify({ promptSuggestion: { enabled: false, mode: "manual" } }), "utf8");
  ui.input("Check manual mode");
  ui.input("\r");
  await vi.waitFor(() => expect(activeSide?.isBusy()).toBe(false));
  await Promise.resolve();
  await Promise.resolve();
  expect(streamSimple).toHaveBeenCalledTimes(2);
});

it("fails closed when promptSuggestion.model is unresolved and aborts in-flight BTW suggestions on typing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tea-btw-sug-fc-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  const model = { ...runtime.getModels()[0]!, reasoning: false };
  await runtime.setRuntimeApiKey(model.provider, "offline");
  writeFileSync(join(dir, "tea.local.json"), JSON.stringify({ promptSuggestion: { enabled: true, model: "missing/nope" } }), "utf8");

  const btwStream = vi.fn(() => {
    const message = {
      role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      content: [{ type: "text", text: "Answer." }], stopReason: "stop",
    };
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: "start", partial: { ...message, content: [] } };
        yield { type: "done", reason: "stop", message };
      },
      result: async () => message,
    };
  });
  const create = btw.createBtwSideSession;
  let activeSide: btw.BtwSideSession | undefined;
  vi.spyOn(btw, "createBtwSideSession").mockImplementation(async (options) => {
    const side = await create({ ...options, model, modelRuntime: runtime, streamFn: btwStream });
    activeSide = side;
    cleanup.push(side.dispose);
    return side;
  });

  let capturedSignal: AbortSignal | undefined;
  let capturedReasoning: unknown = "unset";
  const gate = Promise.withResolvers<void>();
  const streamSimple = vi.fn((_m: unknown, _ctx: unknown, opts: { signal?: AbortSignal; reasoning?: unknown }) => {
    capturedSignal = opts.signal;
    capturedReasoning = opts.reasoning;
    return {
      result: async () => {
        await gate.promise;
        return {
          role: "assistant",
          content: [{ type: "text", text: "Late suggestion" }],
          stopReason: "stop",
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        };
      },
    };
  });
  const appendUsage = vi.fn();
  const ui = setupUi(dir, {
    model,
    appendUsage,
    modelRegistry: {
      getAll: () => [model],
      hasConfiguredAuth: () => true,
      streamSimple,
    },
  });

  // 1. Unresolved configured model must fail closed (zero streamSimple calls)
  await ui.command("btw", "ask First question");
  await vi.waitFor(() => expect(ui.screen()).toContain("Answer."));
  await vi.waitFor(() => expect(activeSide?.isBusy()).toBe(false));
  await Promise.resolve();
  await Promise.resolve();
  expect(streamSimple).not.toHaveBeenCalled();

  // 2. Remove override; typing while suggestion is in-flight aborts it and skips stale usage
  writeFileSync(join(dir, "tea.local.json"), JSON.stringify({ promptSuggestion: { enabled: true } }), "utf8");
  await ui.command("btw", "ask Second question");
  await vi.waitFor(() => expect(streamSimple).toHaveBeenCalledTimes(1));
  expect(capturedSignal?.aborted).toBe(false);
  expect(capturedReasoning).toBeUndefined();
  ui.input("x");
  expect(capturedSignal?.aborted).toBe(true);
  gate.resolve();
  await Promise.resolve();
  await Promise.resolve();
  expect(appendUsage).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "prompt-suggestion" }));
});

it("propagates Plan mode readLivePolicy, cleans up on session_tree/session_shutdown/superseded init, guards cross-branch usage, and handles non-TUI fallback", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tea-btw-lifecycle-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));

  // 1. readLivePolicy passes strict planMode when tea-plan-state is planning, and session_tree disposes + blocks stale onUsage & BtwSuggestionController usage
  let leafId = "leaf-branch-a";
  let capturedPolicy: btw.BtwGuardPolicy | undefined;
  let capturedOnUsage: ((rec: unknown) => void) | undefined;
  let disposedCount = 0;
  const initGate = Promise.withResolvers<void>();
  const sugGate = Promise.withResolvers<void>();
  const streamSimple = vi.fn((_m: unknown, _ctx: unknown, _opts: { signal?: AbortSignal }) => ({
    result: async () => {
      await sugGate.promise;
      return {
        role: "assistant",
        content: [{ type: "text", text: "Late branch suggestion" }],
        stopReason: "stop",
        usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
    },
  }));
  const fakeModel = { provider: "openai", id: "gpt-5", reasoning: false };
  const appendUsage = vi.fn();

  let callIdx = 0;
  vi.spyOn(btw, "createBtwSideSession").mockImplementation(async (options) => {
    callIdx += 1;
    capturedPolicy = options.resolvePolicy?.();
    capturedOnUsage = options.onUsage as ((rec: unknown) => void) | undefined;
    if (callIdx === 1) {
      await initGate.promise;
    }
    const handle: btw.BtwSideSession = {
      mode: options.mode,
      modelId: "gpt-5",
      thinkingLevel: "off",
      async ask(q: string) {
        options.onEvent?.({ kind: "user", text: q });
        options.onEvent?.({ kind: "text_delta", text: `Reply: ${q}` });
        options.onEvent?.({ kind: "agent_end", durationMs: 5, outcome: "completed" });
        return `Reply: ${q}`;
      },
      async abort() {},
      async summarize() { return "sum"; },
      getExchanges: () => [{ user: "q", assistant: "Reply: q" }],
      getActiveToolNames: () => ["read"],
      isBusy: () => false,
      dispose: () => { disposedCount += 1; },
    };
    return handle;
  });

  const ui = setupUi(dir, {
    model: fakeModel,
    appendUsage,
    getBranch: () => [{ type: "custom", customType: "tea-plan-state", data: { phase: "planning", planId: "20261222-plan", revision: 1 } }],
    getLeafId: () => leafId,
    modelRegistry: { getAll: () => [fakeModel], hasConfiguredAuth: () => true, streamSimple },
  });

  // Start init #1, then fire session_tree before init #1 resolves -> superseded session MUST be disposed cleanly
  await ui.command("btw", "slow init question");
  expect(capturedPolicy?.planMode).toEqual({ active: true, allowPlanFileWrite: false, teaHome: dir });
  ui.emit("session_tree");
  initGate.resolve();
  await vi.waitFor(() => expect(disposedCount).toBe(1));
  expect(ui.visible()).toBe(false);
  expect(ui.dockBar()).toBeUndefined();

  // Stale onUsage from superseded gen #1 is dropped
  capturedOnUsage?.({ kind: "btw", note: "stale" });
  expect(appendUsage).not.toHaveBeenCalled();

  // Turn #2 completes and starts BTW suggestion; leafId changes before suggestion resolves -> stale suggestion usage is dropped!
  await ui.command("btw", "second turn");
  await vi.waitFor(() => expect(streamSimple).toHaveBeenCalledTimes(1));
  leafId = "leaf-branch-b";
  sugGate.resolve();
  await Promise.resolve();
  await Promise.resolve();
  expect(appendUsage).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "prompt-suggestion" }));

  // session_shutdown disposes session and clears dock
  ui.input("\x1b/");
  expect(ui.dockBar()).toBeDefined();
  ui.emit("session_shutdown");
  expect(disposedCount).toBe(2);
  expect(ui.dockBar()).toBeUndefined();

  // 2. Non-TUI (/btw in print mode): empty warns, inline answers without mounting ui.custom
  const printUi = setupUi(dir, { mode: "print" });
  await printUi.command("btw", "");
  expect(printUi.notify).toHaveBeenLastCalledWith(expect.stringMatching(/inline/i), "warning");
  expect(printUi.customCalls()).toBe(0);

  await printUi.command("btw", "quick non-tui check");
  expect(printUi.notify).toHaveBeenLastCalledWith("Reply: quick non-tui check", "info");
  expect(printUi.customCalls()).toBe(0);
});

it("sanitizes terminal escapes/BiDi, splits streaming thinking rows, redacts error secrets, and filters C1/BiDi paste in TeaBtwOverlay", () => {
  const secret = `sk-ant-api03-${"S".repeat(32)}`;
  const view = new TeaBtwOverlay(
    { terminal: { rows: 30 }, requestRender() {} },
    { fg: (_c, s) => s, bold: (s) => s },
    "contextual",
    {
      onSubmit() {},
      onAbortOrClose() {},
      onUnfocus() {},
      onToggleSize() {},
      getSizeMode: () => "expanded",
      getMetaLabel: () => "gpt-5\x1b]0;hdr\x07\u202e · high",
      isBusy: () => false,
    },
  );
  cleanup.push(() => view.dispose());

  // 1. Streaming multiline thinking splits into individual rows BEFORE text_delta settles it (zero embedded \n, strips OSC/BiDi)
  view.pushStreamEvent({ kind: "thinking_delta", text: "Step 1\x1b]52;c;YWJj\x07\nStep 2\u202e\nStep 3" });
  const streamingRows = view.render(80);
  expect(streamingRows.every((row) => !row.includes("\n") && !row.includes("\r"))).toBe(true);
  expect(streamingRows.some((row) => row.includes("○ Thinking"))).toBe(true);
  expect(streamingRows.some((row) => row.includes("│ Step 1"))).toBe(true);
  expect(streamingRows.some((row) => row.includes("│ Step 3"))).toBe(true);
  const streamingJoined = streamingRows.join("\n");
  expect(streamingJoined).not.toContain("\x1b]52;");
  expect(streamingJoined).not.toMatch(/[\u202a-\u202e]/);

  // 2. Assistant Markdown strips OSC 52, CSI, 8-bit C1 CSI (\x9b), and BiDi
  view.pushStreamEvent({ kind: "text_delta", text: "Reply \x1b]52;c;ZGF0YQ==\x07 \x1b[31mred\x1b[0m \x9b2J \u202eevil" });
  // 3. Error block redacts secrets and strips escape sequences
  view.pushStreamEvent({ kind: "error", text: `Auth failed ${secret}\x1b]0;err\x07\u200f` });

  const renderedRows = view.render(80);
  // Every rendered element must be a single terminal row (no embedded newlines!)
  expect(renderedRows.every((row) => !row.includes("\n") && !row.includes("\r"))).toBe(true);
  const joined = renderedRows.join("\n");
  expect(joined).not.toContain("\x1b]52;");
  expect(joined).not.toContain("\x1b]0;");
  expect(joined).not.toContain("\x9b2J");
  expect(joined).not.toMatch(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/);
  expect(joined).not.toContain(secret);
  expect(joined).toContain("[REDACTED:");

  // 4. Bracketed paste strips C1 controls (\x9b/\x9d) and BiDi marks/overrides
  expect(extractInsertableText("\x1b[200~hello\x9b2J\u202e\u061cworld\x1b[201~")).toBe("hello2Jworld");
});

it("caches rendered TeaBtwOverlay blocks across typing/scrolling and invalidates on stream deltas, width changes, invalidate(), and clearTranscript()", () => {
  let themeFgCalls = 0;
  const view = new TeaBtwOverlay(
    { terminal: { rows: 30 }, requestRender() {} },
    {
      fg: (_c, s) => {
        themeFgCalls += 1;
        return s;
      },
      bold: (s) => s,
    },
    "contextual",
    {
      onSubmit() {},
      onAbortOrClose() {},
      onUnfocus() {},
      onToggleSize() {},
      getSizeMode: () => "expanded",
      getMetaLabel: () => "gpt-5",
      isBusy: () => false,
    },
  );
  cleanup.push(() => view.dispose());

  view.pushStreamEvent({ kind: "user", text: "Explain cache invalidation" });
  view.pushStreamEvent({ kind: "thinking_delta", text: "Checking block cache" });
  view.pushStreamEvent({ kind: "tool", tool: { kind: "tool_start", toolCallId: "t-dup", toolName: "read", args: { path: "overlay.ts" } } });
  view.pushStreamEvent({ kind: "tool", tool: { kind: "tool_start", toolCallId: "t-dup", toolName: "read", args: { path: "overlay.ts" } } });
  view.pushStreamEvent({ kind: "tool", tool: { kind: "tool_end", toolCallId: "t-dup", toolName: "read", isError: false } });
  view.pushStreamEvent({ kind: "text_delta", text: "First settled paragraph.\n\n- item one\n- item two" });
  view.pushStreamEvent({ kind: "agent_end", durationMs: 320, outcome: "completed" });

  const initialRows = view.render(80);
  const initialScreen = initialRows.join("\n");
  expect(initialScreen).toContain("First settled paragraph.");
  // Duplicate tool_start with same toolCallId must be deduplicated
  expect(initialRows.filter((row) => row.includes("overlay.ts"))).toHaveLength(1);

  // Typing and scrolling at the same width reuses cached settled blocks (strictly fewer fg calls than a full uncached rebuild)
  const callsAfterFirst = themeFgCalls;
  view.handleInput("a");
  const afterTypeRows = view.render(80);
  const deltaOnCachedRender = themeFgCalls - callsAfterFirst;
  expect(afterTypeRows.join("\n")).toContain("First settled paragraph.");
  expect(afterTypeRows.join("\n")).toContain("> a");

  // Explicit invalidate() forces full block re-render (more fg calls than cached keystroke render)
  const callsBeforeInvalidate = themeFgCalls;
  view.invalidate();
  view.render(80);
  const deltaOnInvalidatedRender = themeFgCalls - callsBeforeInvalidate;
  expect(deltaOnInvalidatedRender).toBeGreaterThan(deltaOnCachedRender);

  // Width change and new streaming delta reflect fresh layout and content
  const narrowRows = view.render(48);
  expect(narrowRows.every((row) => !row.includes("\n"))).toBe(true);
  expect(narrowRows.join("\n")).toContain("First settled paragraph.");

  view.pushStreamEvent({ kind: "text_delta", text: " + streamed suffix" });
  expect(view.render(80).join("\n")).toContain("streamed suffix");

  view.clearTranscript();
  expect(view.render(80).join("\n")).not.toContain("First settled paragraph.");
});

it("registers Ctrl+\\ as primary /btw toggle, opens from minimized dock click, and handles header control clicks", () => {
  const shortcuts = new Map<string, { handler: (ctx: unknown) => void }>();
  const widgets = new Map<string, { render(w: number): string[]; handleMouse?(e: unknown): unknown }>();
  let mountedOverlay: TeaBtwOverlay | null = null;
  let closeMounted: (() => void) | null = null;

  const pi = {
    on: () => {},
    registerCommand: () => {},
    registerShortcut: (key: string, spec: { handler: (ctx: unknown) => void }) => {
      shortcuts.set(key, spec);
    },
    getThinkingLevel: () => "medium",
  } as unknown as ExtensionAPI;

  const ctx = {
    cwd: "/repo",
    mode: "tui",
    hasUI: true,
    model: { id: "gpt-5" },
    sessionManager: { getBranch: () => [], getEntries: () => [] },
    ui: {
      notify: () => {},
      setWidget: (key: string, factory: unknown) => {
        if (!factory) { widgets.delete(key); return; }
        widgets.set(
          key,
          (factory as (tui: { requestRender(): void }, theme: BtwOverlayTheme) => { render(w: number): string[]; handleMouse?(e: unknown): unknown })(
            { requestRender: () => {} },
            { fg: (_c, t) => t, bold: (t) => t },
          ),
        );
      },
      custom: (factory: (tui: unknown, theme: BtwOverlayTheme, kb: unknown, done: () => void) => TeaBtwOverlay) =>
        new Promise<void>((resolve) => {
          closeMounted = () => { mountedOverlay = null; resolve(); };
          mountedOverlay = factory(
            { requestRender: () => {}, terminal: { rows: 30 } },
            { fg: (_c, t) => t, bold: (t) => t },
            {},
            closeMounted,
          );
        }),
    },
  } as unknown as ExtensionContext;

  const dir = mkdtempSync(join(tmpdir(), "tea-btw-ctrlbs-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  registerBtwExtension(pi, { ...process.env, TEA_HOME: dir });
  expect(shortcuts.has("ctrl+\\")).toBe(true);
  expect(shortcuts.has("ctrl+`")).toBe(true);
  expect(shortcuts.has("alt+/")).toBe(true);

  // Open via primary Ctrl+\ shortcut
  shortcuts.get("ctrl+\\")!.handler(ctx);
  expect(mountedOverlay).not.toBeNull();
  const rendered = mountedOverlay!.render(90);
  expect(rendered[1]).toContain("Ctrl+\\ main");
  expect(rendered[1]).toContain("Shift+Tab tall");

  // Click Shift+Tab tall in header (row 1) -> switches to compact label
  const sizeX = rendered[1]!.indexOf("Shift+Tab");
  expect(sizeX).toBeGreaterThan(0);
  expect(mountedOverlay!.handleMouse({ type: "click", button: "left", x: sizeX + 2, y: 1 })).toEqual({ handled: true });
  expect(mountedOverlay!.render(90)[1]).toContain("Shift+Tab compact");

  // Click Ctrl+\ main in header (row 1) -> minimizes to dock showing Ctrl+\ open
  const mainX = rendered[1]!.indexOf("Ctrl+\\ main");
  expect(mainX).toBeGreaterThan(0);
  expect(mountedOverlay!.handleMouse({ type: "click", button: "left", x: mainX + 2, y: 1 })).toEqual({ handled: true });
  expect(mountedOverlay).toBeNull();
  const dock = widgets.get("tea-btw-dock");
  expect(dock).toBeDefined();
  expect(dock!.render(80)[0]).toContain("Ctrl+\\ open");

  // Left-click minimized dock row 0 -> re-opens drawer
  expect(dock!.handleMouse?.({ type: "click", button: "left", x: 4, y: 0 })).toEqual({ handled: true });
  expect(mountedOverlay).not.toBeNull();

  // Ctrl+\ raw ASCII 0x1c inside drawer minimizes it again
  mountedOverlay!.handleInput("\x1c");
  expect(mountedOverlay).toBeNull();

  // Ultra-short dialogHeight=1 clears headerHits so clicking row 1 does not trigger ghost header actions
  let unfocusCount = 0;
  const tiny = new TeaBtwOverlay(
    { requestRender: () => {}, terminal: { rows: 2 } },
    { fg: (_c, t) => t, bold: (t) => t },
    "contextual",
    {
      onSubmit: () => {},
      onAbortOrClose: () => {},
      onUnfocus: () => { unfocusCount += 1; },
      onToggleSize: () => {},
      getSizeMode: () => "compact",
      getMetaLabel: () => "",
      isBusy: () => false,
    },
  );
  // First render taller via bigger rows? Simulate directly at 1-row dialog height:
  expect(tiny.render(80)).toHaveLength(1);
  expect(tiny.handleMouse({ type: "click", button: "left", x: 60, y: 1 })).toBeUndefined();
  expect(unfocusCount).toBe(0);
  tiny.dispose();
});

it("syncs main-session progress and live running activity into an already-open BTW drawer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tea-btw-live-sync-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  const model = runtime.getModels()[0]!;
  await runtime.setRuntimeApiKey(model.provider, "offline");

  const entries: unknown[] = [
    {
      type: "message",
      id: "m1",
      parentId: null,
      timestamp: "2026-01-01T00:00:01.000Z",
      message: { role: "user", content: [{ type: "text", text: "Start refactor" }], timestamp: 1001 },
    },
    {
      type: "message",
      id: "m2",
      parentId: "m1",
      timestamp: "2026-01-01T00:00:02.000Z",
      message: {
        role: "assistant",
        api: model.api,
        provider: model.provider,
        model: model.id,
        timestamp: 1002,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        content: [{ type: "text", text: "Refactor step 1 done." }],
        stopReason: "stop",
      },
    },
  ];
  let leafId: string | null = "m2";

  const capturedContexts: string[] = [];
  const stream = vi.fn((_m: unknown, ctxArg: unknown) => {
    const msgs = (ctxArg as { messages?: Array<{ content?: unknown }> }).messages ?? [];
    const textDump = msgs
      .map((m) =>
        typeof m.content === "string"
          ? m.content
          : Array.isArray(m.content)
            ? m.content.map((p) => (p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string" ? (p as { text: string }).text : "")).join("")
            : "",
      )
      .join("\n");
    capturedContexts.push(textDump);
    const text = `Reply #${capturedContexts.length}`;
    const message = {
      role: "assistant",
      api: model.api,
      provider: model.provider,
      model: model.id,
      timestamp: Date.now(),
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      content: [{ type: "text", text }],
      stopReason: "stop",
    };
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: "start", partial: { ...message, content: [] } };
        yield { type: "done", reason: "stop", message };
      },
      result: async () => message,
    };
  });

  const create = btw.createBtwSideSession;
  vi.spyOn(btw, "createBtwSideSession").mockImplementation(async (options) => {
    const side = await create({ ...options, model, modelRuntime: runtime, streamFn: stream });
    cleanup.push(side.dispose);
    return side;
  });

  const ui = setupUi(dir, {
    model,
    getBranch: () => [...entries],
    getLeafId: () => leafId,
  });

  // Turn 1: open BTW on initial main state
  await ui.command("btw", "Check initial state");
  await vi.waitFor(() => expect(ui.screen()).toContain("Reply #1"));
  expect(capturedContexts[0]).toContain("Refactor step 1 done.");

  // Main session starts working, runs bash tool, streams partial text, and appends a new user message
  ui.emit("agent_start");
  entries.push({
    type: "message",
    id: "m3",
    parentId: "m2",
    timestamp: "2026-01-01T00:00:03.000Z",
    message: { role: "user", content: [{ type: "text", text: "Now run full tests" }], timestamp: 1003 },
  });
  leafId = "m3";
  ui.emit("tool_execution_start", { toolCallId: "tc-live", toolName: "bash", args: { command: "pnpm test" } });
  ui.emit("message_start", { message: { role: "assistant" } });
  ui.emit("message_update", { message: { role: "assistant" }, assistantMessageEvent: { type: "text_delta", delta: "Checking vitest output..." } });

  // Turn 2: ask inside the SAME BTW session while main is busy
  await ui.command("btw", "What is main doing now?");
  await vi.waitFor(() => expect(ui.screen()).toContain("Reply #2"));
  expect(capturedContexts[1]).toContain("Now run full tests");
  expect(capturedContexts[1]).toContain('bash("pnpm test")');
  expect(capturedContexts[1]).toContain("Checking vitest output...");

  // Main finishes tool & run
  ui.emit("tool_execution_end", { toolCallId: "tc-live", toolName: "bash", isError: false });
  ui.emit("message_end", { message: { role: "assistant" } });
  entries.push({
    type: "message",
    id: "m4",
    parentId: "m3",
    timestamp: "2026-01-01T00:00:04.000Z",
    message: {
      role: "assistant",
      api: model.api,
      provider: model.provider,
      model: model.id,
      timestamp: 1004,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      content: [{ type: "text", text: "Main tests passed completely." }],
      stopReason: "stop",
    },
  });
  leafId = "m4";
  ui.emit("agent_end");

  // Turn 3: ask again -> receives finished main reply and idle transition
  await ui.command("btw", "Summarize main result");
  await vi.waitFor(() => expect(ui.screen()).toContain("Reply #3"));
  expect(capturedContexts[2]).toContain("Main tests passed completely.");
  expect(capturedContexts[2]).toContain("Main session status: idle");
});

it("forwards parent sessionId with receiver-bound getSessionId() for seeded /btw cache affinity without sharing child lifecycle ID", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tea-btw-cache-key-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  const model = runtime.getModels()[0]!;
  await runtime.setRuntimeApiKey(model.provider, "offline");

  const capturedOptions: Array<{ sessionId?: string; disableContinuation?: boolean; cacheRetention?: string } | undefined> = [];
  const stream = vi.fn((_m: unknown, _ctxArg: unknown, optsArg?: { sessionId?: string; disableContinuation?: boolean; cacheRetention?: string }) => {
    capturedOptions.push(optsArg);
    const message = {
      role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
      usage: { input: 1, output: 1, cacheRead: 10, cacheWrite: 0, totalTokens: 12, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      content: [{ type: "text", text: "Cache-aligned reply" }], stopReason: "stop",
    };
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: "start", partial: { ...message, content: [] } };
        yield { type: "done", reason: "stop", message };
      },
      result: async () => message,
    };
  });

  const realInMemory = SessionManager.inMemory.bind(SessionManager);
  const childSessionIds: string[] = [];
  vi.spyOn(SessionManager, "inMemory").mockImplementation((cwdArg, optsArg, entriesArg) => {
    expect(optsArg).toBeUndefined();
    const sm = realInMemory(cwdArg, optsArg, entriesArg);
    childSessionIds.push(sm.getSessionId());
    return sm;
  });

  const realCreate = btw.createBtwSideSession;
  let passedParentSessionId: string | undefined;
  let createdSide: btw.BtwSideSession | undefined;
  vi.spyOn(btw, "createBtwSideSession").mockImplementation(async (options) => {
    passedParentSessionId = options.parentSessionId;
    const side = await realCreate({ ...options, model, modelRuntime: runtime, streamFn: stream });
    createdSide = side;
    cleanup.push(side.dispose);
    return side;
  });

  class PrototypeSessionManager {
    private readonly id = "main-proto-session-42";
    private readonly branch = [
      {
        type: "message",
        id: "m0",
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
        message: {
          role: "system",
          content: "",
          sections: { preamble: "MAIN_SYS" },
          toolsAdded: [{ name: "read", description: "read", parameters: { type: "object", properties: {} } }],
          timestamp: 1000,
        },
      },
      {
        type: "message",
        id: "m1",
        parentId: "m0",
        timestamp: "2026-01-01T00:00:01.000Z",
        message: { role: "user", content: [{ type: "text", text: "Hello" }], timestamp: 1001 },
      },
      {
        type: "message",
        id: "m2",
        parentId: "m1",
        timestamp: "2026-01-01T00:00:02.000Z",
        message: {
          role: "assistant",
          api: model.api,
          provider: model.provider,
          model: model.id,
          timestamp: 1002,
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          content: [{ type: "text", text: "Hi there" }],
          stopReason: "stop",
        },
      },
    ];
    getEntries() { return this.branch; }
    getBranch() { return this.branch; }
    getLeafId() { return "m2"; }
    getSessionId() { return this.id; }
  }

  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const commands = new Map<string, {
    handler(args: string, ctx: ExtensionContext): Promise<void>;
    getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string; description?: string }> | null;
  }>();
  const pi = {
    on(event: string, fn: (e: unknown, ctx: ExtensionContext) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    registerCommand: commands.set.bind(commands),
    registerShortcut() {},
    sendUserMessage: vi.fn(),
    appendUsage: vi.fn(),
  };
  registerBtwExtension(pi as unknown as ExtensionAPI, { TEA_HOME: dir });

  const notify = vi.fn();
  const ctx = {
    mode: "print",
    hasUI: false,
    cwd: dir,
    model,
    sessionManager: new PrototypeSessionManager(),
    ui: { notify, setWidget() {}, custom: vi.fn() },
  } as unknown as ExtensionContext;

  await commands.get("btw")!.handler("ask Check cache key", ctx);
  expect(passedParentSessionId).toBe("main-proto-session-42");
  expect(childSessionIds).toHaveLength(1);
  expect(childSessionIds[0]).toBeTruthy();
  expect(childSessionIds[0]).not.toBe("main-proto-session-42");
  expect(notify).toHaveBeenCalledWith("Cache-aligned reply", "info");
  expect(capturedOptions).toHaveLength(1);
  expect(capturedOptions[0]).toMatchObject({
    sessionId: "main-proto-session-42",
    disableContinuation: true,
    cacheRetention: "short",
  });
  createdSide?.dispose();
});

it("treats /clear and /new as fresh BTW session aliases preserving mode and closes only on /exit", async () => {
  const ui = await setup(
    { text: "ro reply 1" },
    { text: "ro reply 2" },
    { text: "ro reply 3" },
    { text: "exit question reply" },
  );

  // Start in read-only mode (/btw ask)
  await ui.command("btw", "ask first readonly question");
  await vi.waitFor(() => expect(ui.screen()).toContain("ro reply 1"));
  const side1 = ui.side();
  expect(side1.mode).toBe("readonly");
  expect(ui.screen()).toContain("BTW · read-only");

  // In-drawer /clear starts a new readonly session and keeps the drawer open
  ui.notify.mockClear();
  ui.input("/clear");
  ui.input("\r");
  expect(ui.visible()).toBe(true);
  expect(ui.screen()).toContain("BTW · read-only");
  expect(ui.screen()).toContain("Here: /clear (/new) · /exit");
  expect(ui.screen()).not.toContain("ro reply 1");
  await vi.waitFor(() => expect(ui.side()).not.toBe(side1));
  const side2 = ui.side();
  expect(side2.mode).toBe("readonly");
  await vi.waitFor(() => expect(ui.notify).toHaveBeenCalledWith("Started a new BTW session.", "info"));
  expect(ui.stream).toHaveBeenCalledTimes(1);

  // In-drawer /new <question> is an alias for /clear and asks in a fresh session preserving mode
  ui.input("\x1b[200~/new follow up check\x1b[201~");
  ui.input("\r");
  await vi.waitFor(() => expect(ui.screen()).toContain("ro reply 2"));
  const side3 = ui.side();
  expect(side3).not.toBe(side2);
  expect(side3.mode).toBe("readonly");
  expect(side3.getExchanges()).toEqual([{ user: "follow up check", assistant: "ro reply 2" }]);
  expect(ui.stream).toHaveBeenCalledTimes(2);

  // In-drawer /clear <question> also starts a fresh session preserving mode
  ui.input("\x1b[200~/clear check again\x1b[201~");
  ui.input("\r");
  await vi.waitFor(() => expect(ui.screen()).toContain("ro reply 3"));
  const side3b = ui.side();
  expect(side3b).not.toBe(side3);
  expect(side3b.mode).toBe("readonly");
  expect(side3b.getExchanges()).toEqual([{ user: "check again", assistant: "ro reply 3" }]);
  expect(ui.stream).toHaveBeenCalledTimes(3);

  // Bare in-drawer /new resets to a fresh session without closing the drawer
  ui.notify.mockClear();
  ui.input("/new");
  ui.input("\r");
  expect(ui.visible()).toBe(true);
  expect(ui.screen()).toContain("BTW · read-only");
  expect(ui.screen()).not.toContain("ro reply 3");
  await vi.waitFor(() => expect(ui.side()).not.toBe(side3b));
  const side4 = ui.side();
  expect(side4.mode).toBe("readonly");
  expect(side4.getExchanges()).toEqual([]);
  await vi.waitFor(() => expect(ui.notify).toHaveBeenCalledWith("Started a new BTW session.", "info"));

  // Minimize with a draft -> dock bar advertises /btw exit; main /btw clear reopens fresh and drops old draft
  ui.input("stale draft");
  ui.input("\x1c");
  expect(ui.visible()).toBe(false);
  expect(ui.dockBar()?.text).toContain("/btw exit");
  await ui.command("btw", "clear");
  expect(ui.visible()).toBe(true);
  expect(ui.screen()).toContain("BTW · read-only");
  expect(ui.screen()).not.toContain("stale draft");
  await vi.waitFor(() => expect(ui.side()).not.toBe(side4));
  const side5 = ui.side();
  expect(side5.mode).toBe("readonly");

  // In-drawer /exit closes drawer, removes dock, disposes session, and resets mode back to default contextual
  ui.notify.mockClear();
  ui.input("/exit");
  ui.input("\r");
  expect(ui.visible()).toBe(false);
  expect(ui.dockBar()).toBeUndefined();
  expect(ui.notify).toHaveBeenCalledWith("Closed BTW side session.", "info");

  // Reopening via toggle starts in default contextual mode
  ui.toggle();
  expect(ui.visible()).toBe(true);
  expect(ui.screen()).not.toContain("BTW · read-only");
  ui.input("\x1c");
  expect(ui.dockBar()).toBeDefined();

  // Main-session /btw exit closes minimized dock cleanly
  ui.notify.mockClear();
  await ui.command("btw", "exit");
  expect(ui.visible()).toBe(false);
  expect(ui.dockBar()).toBeUndefined();
  expect(ui.notify).toHaveBeenCalledWith("Closed BTW side session.", "info");

  // Natural-language "/btw exit <words>" still submits as a question instead of closing
  await ui.command("btw", "exit code of bash?");
  await vi.waitFor(() => expect(ui.screen()).toContain("exit question reply"));
  expect(ui.visible()).toBe(true);

  // Non-TUI /btw clear, /btw new, and /btw exit reset/close cleanly without requiring an inline question
  const printDir = mkdtempSync(join(tmpdir(), "tea-btw-print-cmd-"));
  cleanup.push(() => rmSync(printDir, { recursive: true, force: true }));
  const printUi = setupUi(printDir, { mode: "print" });
  await printUi.command("btw", "clear");
  expect(printUi.notify).toHaveBeenLastCalledWith("Started a new BTW session.", "info");
  await printUi.command("btw", "new");
  expect(printUi.notify).toHaveBeenLastCalledWith("Started a new BTW session.", "info");
  await printUi.command("btw", "exit");
  expect(printUi.notify).toHaveBeenLastCalledWith("Closed BTW side session.", "info");
});

it("keeps /btw completions, usage, syntax hint, tangent mode, and prefixed drawer commands aligned", async () => {
  const metaDir = mkdtempSync(join(tmpdir(), "tea-btw-meta-"));
  cleanup.push(() => rmSync(metaDir, { recursive: true, force: true }));
  const metaUi = setupUi(metaDir);
  const allSubs = (metaUi.completions("btw", "") ?? []).map((item) => item.value);
  expect(allSubs).toEqual(expect.arrayContaining(["ask", "clear", "new", "tangent", "inject", "summarize", "exit", "help"]));
  expect(BTW_USAGE).toContain("clear [question]");
  expect(BTW_USAGE).toContain("new [question]");
  expect(BTW_USAGE).toContain("exit");
  expect(resolveSlashCommandSyntaxHint("/btw ")).toBe("/btw [question|ask|clear|new|tangent|inject|summarize|exit]");

  // Tangent mode preserved across prefixed in-drawer /btw clear and /btw new; closed by /btw exit
  const tangentUi = await setup({ text: "tangent 1" }, { text: "tangent 2" });
  await tangentUi.command("btw", "tangent explore idea");
  await vi.waitFor(() => expect(tangentUi.screen()).toContain("tangent 1"));
  const tSide1 = tangentUi.side();
  expect(tSide1.mode).toBe("tangent");
  tangentUi.input("\x1b[200~/btw clear\x1b[201~");
  tangentUi.input("\r");
  expect(tangentUi.visible()).toBe(true);
  expect(tangentUi.screen()).toContain("BTW · tangent");
  await vi.waitFor(() => expect(tangentUi.side()).not.toBe(tSide1));
  expect(tangentUi.side().mode).toBe("tangent");
  tangentUi.input("\x1b[200~/btw new next idea\x1b[201~");
  tangentUi.input("\r");
  await vi.waitFor(() => expect(tangentUi.screen()).toContain("tangent 2"));
  expect(tangentUi.side().mode).toBe("tangent");
  tangentUi.input("\x1b[200~/btw exit\x1b[201~");
  tangentUi.input("\r");
  expect(tangentUi.visible()).toBe(false);
  expect(tangentUi.dockBar()).toBeUndefined();
});

it("interrupts busy BTW turns cleanly on /btw clear, /btw new, and /btw exit", async () => {
  const gate1 = Promise.withResolvers<void>();
  const gate2 = Promise.withResolvers<void>();
  const busyUi = await setup(
    { text: "slow 1", wait: gate1.promise },
    { text: "fresh after clear" },
    { text: "slow 2", wait: gate2.promise },
  );
  try {
    await busyUi.command("btw", "slow first");
    await vi.waitFor(() => expect(busyUi.stream).toHaveBeenCalledTimes(1));
    busyUi.input("\x1c");
    expect(busyUi.dockBar()?.text).toContain("working...");
    await busyUi.command("btw", "clear fresh after clear q");
    await vi.waitFor(() => expect(busyUi.screen()).toContain("fresh after clear"));
    expect(busyUi.screen()).not.toContain("slow 1");

    await busyUi.command("btw", "new slow second");
    await vi.waitFor(() => expect(busyUi.stream).toHaveBeenCalledTimes(3));
    busyUi.input("\x1c");
    await busyUi.command("btw", "exit");
    expect(busyUi.visible()).toBe(false);
    expect(busyUi.dockBar()).toBeUndefined();
  } finally {
    gate1.resolve();
    gate2.resolve();
  }
});

it("preserves non-TUI mode across /btw clear and isolates superseded or shared init rejections", async () => {
  // 1. Non-TUI preserves readonly mode across /btw ask -> /btw clear -> /btw new <q2>, and resets on /btw exit
  const printModes: btw.BtwThreadMode[] = [];
  vi.spyOn(btw, "createBtwSideSession").mockImplementation(async (options) => {
    printModes.push(options.mode);
    return {
      mode: options.mode,
      modelId: "gpt-5",
      thinkingLevel: "off",
      async ask(q: string) { return `${options.mode}:${q}`; },
      async abort() {},
      async summarize() { return ""; },
      getExchanges: () => [],
      getActiveToolNames: () => [],
      isBusy: () => false,
      dispose() {},
    };
  });
  const printDir = mkdtempSync(join(tmpdir(), "tea-btw-print-mode-"));
  cleanup.push(() => rmSync(printDir, { recursive: true, force: true }));
  const printUi = setupUi(printDir, { mode: "print" });
  await printUi.command("btw", "ask q1");
  await printUi.command("btw", "clear");
  await printUi.command("btw", "new q2");
  await printUi.command("btw", "exit");
  await printUi.command("btw", "new q3");
  expect(printModes).toEqual(["readonly", "readonly", "contextual"]);

  // 2. Superseded async init rejection never leaks stale errors into new overlay or stale ctx;
  //    shared pending-session rejection emits only a single error block.
  const firstFail = Promise.withResolvers<btw.BtwSideSession>();
  const secondOk = Promise.withResolvers<btw.BtwSideSession>();
  const thirdFail = Promise.withResolvers<btw.BtwSideSession>();
  const fourthFail = Promise.withResolvers<btw.BtwSideSession>();
  const initQueue = [firstFail.promise, secondOk.promise, thirdFail.promise, fourthFail.promise];
  vi.restoreAllMocks();
  vi.spyOn(btw, "createBtwSideSession").mockImplementation(() => initQueue.shift()!);

  const raceDir = mkdtempSync(join(tmpdir(), "tea-btw-race-"));
  cleanup.push(() => rmSync(raceDir, { recursive: true, force: true }));
  const raceUi = setupUi(raceDir);
  // 2a: /btw clear superseded by /btw new -> first rejection must NOT appear in new overlay
  await raceUi.command("btw", "clear");
  await raceUi.command("btw", "new");
  firstFail.reject(new Error("stale init failure"));
  secondOk.resolve({
    mode: "contextual",
    modelId: "gpt-5",
    thinkingLevel: "off",
    async ask() { return "ok"; },
    async abort() {},
    async summarize() { return ""; },
    getExchanges: () => [],
    getActiveToolNames: () => [],
    isBusy: () => false,
    dispose() {},
  });
  await vi.waitFor(() => expect(raceUi.notify).toHaveBeenCalledWith("Started a new BTW session.", "info"));
  expect(raceUi.screen()).not.toContain("stale init failure");

  // 2b: /btw clear superseded by /btw exit -> rejection must NOT notify on stale ctx
  raceUi.notify.mockClear();
  await raceUi.command("btw", "clear");
  await raceUi.command("btw", "exit");
  thirdFail.reject(new Error("post-exit failure"));
  await Promise.resolve();
  await Promise.resolve();
  expect(raceUi.notify).not.toHaveBeenCalledWith(expect.stringContaining("post-exit failure"), "error");

  // 2c: submitting a question while bare /clear init is in-flight reports a single error block on rejection
  await raceUi.command("btw", "clear");
  raceUi.input("hello");
  raceUi.input("\r");
  fourthFail.reject(new Error("shared init failure"));
  await vi.waitFor(() => expect(raceUi.screen()).toContain("shared init failure"));
  expect(raceUi.screen().match(/shared init failure/g)).toHaveLength(1);
});
