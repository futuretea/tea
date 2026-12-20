import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import * as btw from "../../src/core/btw/side-session.js";
import { registerBtwExtension } from "../../src/extensions/btw/index.js";
import { TeaBtwOverlay } from "../../src/extensions/btw/overlay.js";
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

function setupUi(dir: string) {
  const commands = new Map<string, { handler(args: string, ctx: ExtensionContext): Promise<void> }>();
  const shortcuts = new Map<string, { handler(ctx: ExtensionContext): void }>();
  const send = vi.fn();
  const notify = vi.fn();
  const pi = { on() {}, registerCommand: commands.set.bind(commands), registerShortcut: shortcuts.set.bind(shortcuts), sendUserMessage: send };
  registerBtwExtension(pi as unknown as ExtensionAPI, { TEA_HOME: dir });
  let view: TeaBtwOverlay;
  let visible = false;
  let customOptions: unknown;
  const widgets = new Map<string, { placement?: string; render(width: number): string[] }>();
  const ctx = {
    hasUI: true, cwd: dir, sessionManager: { getEntries: () => [] },
    ui: {
      notify,
      setWidget: (key: string, content: Function | undefined, options?: { placement?: string }) => {
        if (!content) { widgets.delete(key); return; }
        const comp = content({ requestRender() {} }, { fg: (_: string, s: string) => s, bold: (s: string) => s });
        widgets.set(key, { placement: options?.placement, render: (w: number) => comp.render(w) });
      },
      custom: (factory: Function, options?: unknown) => new Promise<void>((resolve) => {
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
      }),
    },
  } as unknown as ExtensionContext;
  return {
    send, notify, command: (name: string, question = "") => commands.get(name)!.handler(question, ctx),
    input: (key: string) => view.handleInput(key), screen: () => stripAnsi(view.render(76).join("\n")),
    lines: () => view.render(76).map(stripAnsi),
    visible: () => visible, toggle: () => shortcuts.get("ctrl+`")!.handler(ctx),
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
  const ui = setupUi(process.cwd());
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
  const ui = await setup({ text: "old reply" }, { text: "new reply" });
  await ui.command("btw", "first question");
  await vi.waitFor(() => expect(ui.screen()).toContain("old reply"));
  ui.input("\x1b");
  expect(ui.visible()).toBe(false);
  await ui.command("side");
  expect.soft(ui.screen()).toContain("> first question");
  expect.soft(ui.screen()).toContain("old reply");
  ui.input("\x1bw");
  await Promise.resolve();
  ui.input("\x1b/");
  ui.toggle();
  expect.soft(ui.screen().match(/old reply/g)).toHaveLength(1);
  expect(ui.stream).toHaveBeenCalledOnce();
  await ui.command("btw:inject");
  expect(ui.send).toHaveBeenCalledExactlyOnceWith("[BTW side conversation handoff]\n\nUser: first question\nAssistant: old reply", { deliverAs: "followUp" });
  ui.toggle();
  await Promise.resolve();
  expect.soft(ui.screen()).toContain("old reply");
  await ui.command("btw:new", "second question");
  await vi.waitFor(() => expect(ui.screen()).toContain("new reply"));
  expect(ui.screen()).not.toContain("old reply");
  await ui.command("btw:clear");
  await ui.command("btw");
  expect(ui.screen()).toContain("Enter sends a side question");
  expect(ui.screen()).not.toContain("new reply");
  expect(ui.stream).toHaveBeenCalledTimes(2);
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
    for (const command of ["btw", "side", "btw:ask"]) {
      if (ui.visible()) ui.input("\x1b/");
      expect.soft(ui.dockBar()?.text).toContain("working...");
      ui.notify.mockClear();
      await ui.command(command, "B");
      expect.soft(ui.notify).toHaveBeenCalledWith(expect.stringMatching(/wait|retry/i), "warning");
      expect.soft(ui.screen()).not.toContain("read-only");
    }
  } finally {
    gate.resolve();
  }
  await vi.waitFor(() => expect(ui.screen()).toContain("First answer"));
  expect.soft(ui.dockBar()?.text).toContain("1 turn");
  await ui.command("btw:ask", "B");
  expect.soft(ui.dockBar()).toBeUndefined();
  await vi.waitFor(() => expect(ui.screen()).toContain("Second answer"));
  expect(ui.screen()).toContain("read-only");
  expect(ui.stream).toHaveBeenCalledTimes(2);
});

it("marks output-limited replies as incomplete and excludes them from handoff and replay", async () => {
  const ui = await setup({ text: "unfinished reply", stopReason: "length" }, { text: "complete reply" });
  await ui.command("btw:ask", "first");
  await vi.waitFor(() => expect(ui.events.at(-1)?.kind).toBe("agent_end"));
  expect.soft(ui.screen()).toContain("unfinished reply");
  expect.soft(ui.screen()).toMatch(/truncated|output limit/i);
  expect.soft(ui.events.at(-1)?.outcome).not.toBe("completed");
  expect.soft(ui.side().getExchanges()).toEqual([]);
  await ui.command("btw:inject");
  expect.soft(ui.send).not.toHaveBeenCalled();
  await ui.command("btw:ask", "second");
  await vi.waitFor(() => expect(ui.screen()).toContain("complete reply"));
  ui.input("\x1b");
  await ui.command("btw:ask");
  expect(ui.screen()).not.toContain("unfinished reply");
  expect(ui.screen()).toContain("complete reply");
  await ui.command("btw:inject");
  expect(ui.send).toHaveBeenCalledExactlyOnceWith("[BTW side conversation handoff]\n\nUser: second\nAssistant: complete reply", { deliverAs: "followUp" });
});

it("does not send failed, aborted or truncated summaries and keeps the thread available for a successful retry", async () => {
  const ui = await setup(
    { text: "original" }, { text: "failed", error: "Model unavailable" }, { text: "partial", stopReason: "aborted" },
    { text: "incomplete summary", stopReason: "length" }, { text: "summary" },
  );
  await ui.command("btw:ask", "question");
  await vi.waitFor(() => expect(ui.side().getExchanges()).toHaveLength(1));
  const count = ui.events.length;
  for (const expected of [/Model unavailable/i, /cancel|abort/i, /truncated|output limit/i]) {
    await ui.command("btw:summarize");
    expect.soft(ui.send).not.toHaveBeenCalled();
    expect.soft(ui.notify).toHaveBeenLastCalledWith(expect.stringMatching(expected), expect.stringMatching(/warning|error/));
    expect.soft(ui.visible()).toBe(true);
  }
  await ui.command("btw:summarize");
  expect(ui.events).toHaveLength(count);
  expect(ui.send).toHaveBeenCalledExactlyOnceWith("[BTW side conversation handoff]\n\nsummary", { deliverAs: "followUp" });
  await ui.command("btw:inject");
  expect(ui.send).toHaveBeenLastCalledWith("[BTW side conversation handoff]\n\nUser: question\nAssistant: original", { deliverAs: "followUp" });
});

it.each([true, false])("keeps a failed attempt out of the accepted reply (cancel: %s)", async (cancel) => {
  const ui = await setup({ text: "Use A", error: "stream was interrupted" }, { text: "Use B" });
  await ui.command("btw:ask", "choose");
  await vi.waitFor(() => expect(ui.events.some((e) => e.kind === "turn_end")).toBe(true));
  if (cancel) {
    ui.input("\x1b");
    await vi.waitFor(() => expect(ui.side().isBusy()).toBe(false));
    expect.soft(ui.events.at(-1)?.outcome).toBe("aborted");
    expect.soft(ui.side().getExchanges()).toEqual([]);
    await ui.command("btw:inject");
    expect.soft(ui.send).not.toHaveBeenCalled();
    await ui.command("btw:ask", "choose");
  }
  await vi.waitFor(() => expect(ui.stream).toHaveBeenCalledTimes(2), { timeout: 6000 });
  await vi.waitFor(() => expect(ui.side().isBusy()).toBe(false));
  expect(ui.screen()).not.toContain("Use A");
  expect(ui.screen().match(/Use B/g)).toHaveLength(1);
  expect(ui.side().getExchanges()).toEqual([{ user: "choose", assistant: "Use B" }]);
});
