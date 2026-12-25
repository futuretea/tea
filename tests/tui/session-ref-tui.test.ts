import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { AutocompleteProvider } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderSessionRefPanel } from "../../src/core/tui/session-ref/panel-render.js";
import { SessionRefPanelState } from "../../src/core/tui/session-ref/panel-state.js";
import type { SessionListItem } from "../../src/core/tui/session-ref/service.js";
import { measureVisibleWidth, stripAnsi } from "../../src/core/tui-footer.js";
import { registerSessionRefExtension } from "../../src/extensions/session/session-ref-ext.js";
import { openSessionRefPanel, TeaSessionRefPanel } from "../../src/extensions/session/session-ref-panel-host.js";
import { wrapSessionRefAutocompleteProvider } from "../../src/extensions/session/session-ref-autocomplete.js";
import {
  READ_REFERENCED_SESSION_TOOL,
  SESSION_REF_DOCK_WIDGET_KEY,
  SESSION_REF_NOTICE_MESSAGE_TYPE,
  formatSessionRefDockLines,
} from "../../src/extensions/session/session-ref-state.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function encodePiDir(cwd: string): string {
  const resolved = resolve(cwd);
  return `--${resolved.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

function writePiSessionFile(teaHome: string, cwd: string, id: string, title: string, answer: string): string {
  const dir = join(teaHome, "sessions", encodePiDir(cwd));
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, `${id}.jsonl`);
  const entries = [
    { type: "session", version: 3, id, timestamp: "2026-12-20T10:00:00.000Z", cwd },
    { type: "session_info", id: "si1", parentId: null, timestamp: "2026-12-20T10:00:01.000Z", name: title },
    { type: "message", id: "u1", parentId: "si1", timestamp: "2026-12-20T10:00:02.000Z", message: { role: "user", content: title } },
    { type: "message", id: "a1", parentId: "u1", timestamp: "2026-12-20T10:00:03.000Z", message: { role: "assistant", content: [{ type: "text", text: answer }] } },
  ];
  writeFileSync(filePath, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
  return filePath;
}

const plainTheme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

interface PanelLike {
  handleInput: (d: string) => void;
  render: (w: number) => string[];
}

function createExtensionHarness(
  teaHome: string,
  cwd: string,
  options?: {
    currentSessionId?: string;
    hasUI?: boolean;
    mode?: "tui" | "print";
    onPanelOpen?: (panel: PanelLike) => void | Promise<void>;
  },
) {
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const commands = new Map<
    string,
    {
      handler: (args: string, ctx: ExtensionContext) => Promise<void>;
      getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string; description?: string }> | null;
    }
  >();
  let registeredTool: ToolDefinition | undefined;
  let activeTools: string[] = ["read", "bash"];
  let branchEntries: Array<Record<string, unknown>> = [];
  let compactedContextEntries: Array<Record<string, unknown>> | null = null;
  const notifications: Array<{ message: string; level: string }> = [];
  const widgets = new Map<string, unknown>();
  const sentUserMessages: Array<{ content: unknown; options?: unknown }> = [];
  let editorText = "";
  let autocompleteProvider: AutocompleteProvider = {
    triggerCharacters: ["@"],
    async getSuggestions() {
      return null;
    },
    applyCompletion(lines, cursorLine, cursorCol) {
      return { lines, cursorLine, cursorCol };
    },
  };

  const pi = {
    on(event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerTool(tool: ToolDefinition) {
      registeredTool = tool;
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
    appendEntry(customType: string, data?: unknown) {
      branchEntries.push({ type: "custom", customType, data });
    },
    getActiveTools: () => [...activeTools],
    setActiveTools: (next: string[]) => {
      activeTools = [...next];
    },
    sendUserMessage: (content: unknown, opts?: unknown) => {
      sentUserMessages.push({ content, options: opts });
    },
  } as unknown as ExtensionAPI;

  registerSessionRefExtension(pi, { TEA_HOME: teaHome });

  const ctx = {
    cwd,
    mode: options?.mode ?? "tui",
    hasUI: options?.hasUI ?? true,
    sessionManager: {
      getSessionId: () => options?.currentSessionId ?? "current-sess-0000",
      getBranch: () => branchEntries,
      getEntries: () => branchEntries,
      buildContextEntries: () => compactedContextEntries ?? branchEntries,
    },
    ui: {
      notify(message: string, level = "info") {
        notifications.push({ message, level });
      },
      setWidget(key: string, content: unknown) {
        if (content === undefined) widgets.delete(key);
        else widgets.set(key, content);
      },
      addAutocompleteProvider(factory: (base: AutocompleteProvider) => AutocompleteProvider) {
        autocompleteProvider = factory(autocompleteProvider);
      },
      getEditorText: () => editorText,
      setEditorText: (next: string) => {
        editorText = next;
      },
      async custom(factory: (...args: unknown[]) => unknown) {
        return new Promise((resolveDone) => {
          const panel = factory({ requestRender() {}, terminal: { rows: 28 } }, plainTheme, {}, resolveDone) as PanelLike;
          void Promise.resolve(options?.onPanelOpen?.(panel)).then(() => {
            panel.handleInput("\x03");
          });
        });
      },
    },
  } as unknown as ExtensionContext;

  const emit = async (name: string, event: unknown): Promise<unknown[]> => {
    const out: unknown[] = [];
    for (const fn of handlers.get(name) ?? []) out.push(await fn(event, ctx));
    return out;
  };

  return {
    pi,
    ctx,
    getTool: () => registeredTool,
    getActiveTools: () => [...activeTools],
    getAutocompleteProvider: () => autocompleteProvider,
    getRefCompletions: (prefix: string) => commands.get("ref")?.getArgumentCompletions?.(prefix) ?? null,
    setBranchEntries: (next: Array<Record<string, unknown>>) => {
      branchEntries = next;
    },
    pushNoticeToBranch: (notice: { customType: string; content: string; display: boolean; details?: unknown }) => {
      branchEntries.push({ type: "custom_message", ...notice });
    },
    simulateCompactionDroppingNotices: () => {
      compactedContextEntries = branchEntries.filter(
        (e) => !(e.type === "custom_message" && e.customType === SESSION_REF_NOTICE_MESSAGE_TYPE),
      );
    },
    notifications,
    widgets,
    sentUserMessages,
    getEditorText: () => editorText,
    setEditorText: (v: string) => {
      editorText = v;
    },
    runRef: async (args: string) => {
      await commands.get("ref")!.handler(args, ctx);
    },
    emit,
  };
}

describe("tui/session-ref", () => {
  it("supports Attached tab, pinned attached items, multi-word + paste search while multi-selecting, Ctrl+P preview, Ctrl+X clear, and Esc hierarchy", () => {
    const currentItem: SessionListItem = {
      refKey: "pi:sess-cur-1",
      source: "pi",
      id: "sess-\u001b[31m\u202ecur-1",
      locator: "/tmp/s1.jsonl",
      cwd: "/repo/project-a",
      title: "Fix \x1b[31mANSI\x1b[0m \u202eBiDi\u202c title",
      createdAtMs: 1_700_000_000_000,
      updatedAtMs: 1_700_000_060_000,
      sourceMtimeMs: 1_700_000_060_000,
      sourceSizeBytes: 512,
      turnCount: 3,
      messageCount: 6,
      filesTouched: ["src/app.ts"],
      recentTopics: ["Investigate startup race"],
      isCurrentProject: true,
    };
    const otherItem: SessionListItem = {
      ...currentItem,
      refKey: "pi:sess-other-2",
      id: "sess-other-2",
      cwd: "/repo/project-b",
      title: "Cross-project API design",
      isCurrentProject: false,
    };

    const state = new SessionRefPanelState({
      currentItems: [currentItem],
      attachedRefs: [
        {
          refKey: otherItem.refKey,
          source: "pi",
          id: otherItem.id,
          locator: otherItem.locator,
          cwd: otherItem.cwd,
          title: otherItem.title,
          attachedAtMs: 1_700_000_070_000,
        },
      ],
    });

    // Cross-project attached item is pinned at row 0 even on Current tab!
    expect(state.snapshot.filtered.map((i) => i.refKey)).toEqual(["pi:sess-other-2", "pi:sess-cur-1"]);
    const plain = stripAnsi(
      renderSessionRefPanel(state, 90, plainTheme, { terminalRows: 26, nowMs: 1_700_000_120_000 }).join("\n"),
    );
    expect(plain).toContain("Current (1)");
    expect(plain).toContain("Attached (1)");
    expect(plain).toContain("Fix ANSI BiDi title");
    expect(plain).not.toContain("\u202e");

    // Unchecking pinned item keeps it in place (does not vanish) and stays open for multi-select
    const detachRes = state.handleInput("\r");
    expect(detachRes.outcome).toBeUndefined();
    expect(detachRes.toggled?.nextAttached).toBe(false);
    expect(state.snapshot.attachedCount).toBe(0);
    expect(state.snapshot.filtered[0]?.refKey).toBe("pi:sess-other-2");

    // Switch to All Projects (Tab), load items, paste multi-word query, toggle with Enter while searching
    expect(state.handleInput("\t").needsAllLoad).toBe(true);
    expect(state.snapshot.filtered).toHaveLength(0);
    state.setAllItems([currentItem, otherItem]);
    state.handleInput("\x1b[200~project-b api\x1b[201~");
    expect(state.snapshot.filtered.map((i) => i.id)).toEqual(["sess-other-2"]);
    const attachWhileSearch = state.handleInput("\r");
    expect(attachWhileSearch.toggled?.nextAttached).toBe(true);
    expect(attachWhileSearch.outcome).toBeUndefined();

    // Ctrl+P opens preview, first Esc closes preview, second Esc clears filter, third Esc closes panel
    const previewOpen = state.handleInput("\x10");
    expect(previewOpen.previewItem?.refKey).toBe("pi:sess-other-2");
    state.setOutlinePreview("pi:sess-other-2", { ok: true, lines: ["#1 U: API design", "    A: Use REST."] });
    expect(stripAnsi(renderSessionRefPanel(state, 90, plainTheme).join("\n"))).toContain("Use REST.");

    // Tab while previewOpen emits previewItem for newly focused tab item
    expect(state.handleInput("\t").previewItem?.refKey).toBe("pi:sess-other-2");
    state.handleInput("\x1b[Z"); // Shift+Tab back to all

    expect(state.handleInput("\x1b").outcome).toBeUndefined(); // closes preview
    expect(state.snapshot.previewOpen).toBe(false);
    expect(state.handleInput("\x1b").outcome).toBeUndefined(); // clears filter
    expect(state.snapshot.query).toBe("");

    // Tab to Attached tab -> Ctrl+X clears all
    state.handleInput("\t");
    expect(state.snapshot.tab).toBe("attached");
    expect(state.handleInput("\x18").clearedAll).toBe(true);
    expect(state.snapshot.attachedCount).toBe(0);

    // Final Esc closes cleanly
    expect(state.handleInput("\x1b").outcome?.kind).toBe("close");
  });

  it("wires # inline autocomplete and resolves multiple #ref:... mentions on send fail-closed", async () => {
    const root = makeTempDir("tea-sref-inline-");
    const teaHome = join(root, "tea-home");
    const projA = join(root, "proj-a");
    const projB = join(root, "proj-b");
    mkdirSync(projA, { recursive: true });
    mkdirSync(projB, { recursive: true });
    writePiSessionFile(teaHome, projA, "sess-1111aaaa", "缓存优化讨论", "Keep prefix immutable.");
    writePiSessionFile(teaHome, projB, "sess-2222bbbb", "路由设计评审", "Fail closed on virtual models.");

    const harness = createExtensionHarness(teaHome, projA);
    await harness.emit("session_start", { reason: "startup" });

    // # autocomplete triggers and lists both current + cross-project sessions,
    // and aborting the first keystroke's signal does NOT kill the second keystroke's suggestions
    const provider = harness.getAutocompleteProvider();
    expect(provider.triggerCharacters).toContain("#");
    const ac1 = new AbortController();
    const firstReq = provider.getSuggestions(["看下 #"], 0, 4, { signal: ac1.signal });
    ac1.abort();
    const secondReq = provider.getSuggestions(["看下 #缓存"], 0, 6, { signal: new AbortController().signal });
    await firstReq;
    const suggestions = await secondReq;
    expect(suggestions?.prefix).toBe("#缓存");
    expect(suggestions?.items).toHaveLength(1);
    expect(suggestions?.items[0]!.value).toBe("#ref:缓存优化讨论:sess-111");

    const applied = provider.applyCompletion(["看下 #缓存"], 0, 6, suggestions!.items[0]!, suggestions!.prefix);
    expect(applied.lines[0]).toBe("看下 #ref:缓存优化讨论:sess-111 ");

    // Sending a prompt with two #ref:... mentions attaches both and activates read_referenced_session
    const okInput = (await harness.emit("input", {
      text: "看下 #ref:缓存优化讨论:sess-1111 和 #ref:路由设计评审:sess-2222，对比一下",
    }))[0] as { action: string };
    expect(okInput.action).toBe("continue");
    expect(harness.getActiveTools()).toContain(READ_REFERENCED_SESSION_TOOL);

    // /ref remove Tab completion emits full IDs (avoiding 8-char prefix collisions)
    const removeCompletions = harness.getRefCompletions("remove ");
    expect(removeCompletions?.map((c) => c.value)).toEqual(["remove sess-1111aaaa", "remove sess-2222bbbb"]);

    // Pre-aborted ctx.signal on input with #ref:... fails closed instead of rejecting
    const abortedAc = new AbortController();
    abortedAc.abort();
    (harness.ctx as { signal?: AbortSignal }).signal = abortedAc.signal;
    const abortedInput = (await harness.emit("input", { text: "看下 #ref:sess-1111" }))[0] as { action: string };
    expect(abortedInput.action).toBe("handled");
    (harness.ctx as { signal?: AbortSignal }).signal = undefined;

    // Sending a prompt with an invalid #ref:... fails closed without attaching partially and restores draft
    harness.setEditorText("");
    const badInput = (await harness.emit("input", {
      text: "看下 #ref:不存在:missing999",
    }))[0] as { action: string };
    expect(badInput.action).toBe("handled");
    expect(harness.getEditorText()).toBe("看下 #ref:不存在:missing999");

    // Dock truncates CJK titles cleanly within width budget
    const dockLines = formatSessionRefDockLines(
      [
        {
          refKey: "pi:s1",
          source: "pi",
          id: "sess-cjk1",
          locator: "/tmp/s1.jsonl",
          cwd: projA,
          title: "这是一个非常非常长的中文会话标题用来测试列宽截断是否正确",
          attachedAtMs: Date.now(),
        },
      ],
      60,
      plainTheme,
    );
    expect(measureVisibleWidth(dockLines[0]!)).toBeLessThanOrEqual(60);
  });

  it("handles pre-aborted AbortSignal in panel host and tool execute without hanging", async () => {
    const root = makeTempDir("tea-sref-abort-");
    const teaHome = join(root, "tea-home");
    const proj = join(root, "proj");
    mkdirSync(proj, { recursive: true });
    const harness = createExtensionHarness(teaHome, proj);

    const ac = new AbortController();
    ac.abort();
    const panelRes = await openSessionRefPanel({
      ctx: harness.ctx,
      currentItems: [],
      attachedRefs: [],
      loadAllSessions: async () => [],
      signal: ac.signal,
      getEpoch: () => 1,
      setActiveCloser: () => {},
      clearActiveCloser: () => {},
    });
    expect(panelRes).toBeUndefined();

    const toolRes = await harness.getTool()!.execute(
      "tc-abort",
      { ref: "any", action: "outline" },
      ac.signal,
      undefined,
      harness.ctx as never,
    );
    expect((toolRes.details as { aborted?: boolean }).aborted).toBe(true);
  });

  it("opens pre-filtered panel on /ref <keyword>, re-emits notice after compaction, and supports /ref <id> <prompt>, list, remove", async () => {
    const root = makeTempDir("tea-sref-lifecycle-");
    const teaHome = join(root, "tea-home");
    const projA = join(root, "proj-a");
    mkdirSync(projA, { recursive: true });
    writePiSessionFile(teaHome, projA, "sess-12345678", "Cache optimization notes", "Keep prompt prefix immutable.");

    let capturedFilterLine = "";
    const harness = createExtensionHarness(teaHome, projA, {
      onPanelOpen: (panel) => {
        capturedFilterLine = stripAnsi(panel.render(90).join("\n"));
      },
    });
    expect(harness.getTool()?.defaultActive).toBe(false);
    expect(harness.getActiveTools()).not.toContain(READ_REFERENCED_SESSION_TOOL);

    // /ref <non-id keyword> opens panel pre-filtered with the keyword (matching /model <query>)
    await harness.runRef("cache");
    expect(capturedFilterLine).toContain("Filter: cache");

    // Direct attach with follow-up prompt
    await harness.runRef("sess-1234 summarize cache decisions");
    expect(harness.getActiveTools()).toContain(READ_REFERENCED_SESSION_TOOL);
    expect(harness.sentUserMessages).toHaveLength(1);
    expect(harness.sentUserMessages[0]!.content).toBe("summarize cache decisions");

    // Turn 1 returns display:false notice. If turn aborts BEFORE persistence, next turn MUST retry!
    const abortedAttempt = (await harness.emit("before_agent_start", { prompt: "aborted" }))[0] as {
      message?: { customType: string; display: boolean; content: string; details?: unknown };
      systemPrompt?: unknown;
    };
    expect(abortedAttempt?.message?.customType).toBe(SESSION_REF_NOTICE_MESSAGE_TYPE);

    const firstTurn = (await harness.emit("before_agent_start", { prompt: "summarize" }))[0] as {
      message?: { customType: string; display: boolean; content: string; details?: unknown };
      systemPrompt?: unknown;
    };
    expect(firstTurn?.systemPrompt).toBeUndefined();
    expect(firstTurn?.message?.customType).toBe(SESSION_REF_NOTICE_MESSAGE_TYPE);
    expect(firstTurn?.message?.display).toBe(false);
    harness.pushNoticeToBranch(firstTurn.message!);

    expect((await harness.emit("before_agent_start", { prompt: "follow up" }))[0]).toBeUndefined();

    // /reload (session_start) while notice is still in context -> idempotent, does NOT re-emit
    await harness.emit("session_start", { reason: "reload" });
    expect(harness.getActiveTools()).toContain(READ_REFERENCED_SESSION_TOOL);
    expect((await harness.emit("before_agent_start", { prompt: "after reload" }))[0]).toBeUndefined();

    // Boundary-draft compaction drops old notice from buildContextEntries() WITHOUT firing session_compact -> MUST re-emit!
    harness.simulateCompactionDroppingNotices();
    const afterBoundaryCompact = (await harness.emit("before_agent_start", { prompt: "after boundary compact" }))[0] as {
      message?: { customType: string; content: string };
    };
    expect(afterBoundaryCompact?.message?.customType).toBe(SESSION_REF_NOTICE_MESSAGE_TYPE);
    expect(afterBoundaryCompact?.message?.content).toContain("sess-12345678");

    // Explicit session_compact also re-emits when notice is evicted
    await harness.emit("session_compact", {});
    const afterCompact = (await harness.emit("before_agent_start", { prompt: "after compact" }))[0] as {
      message?: { customType: string; content: string };
    };
    expect(afterCompact?.message?.customType).toBe(SESSION_REF_NOTICE_MESSAGE_TYPE);
    expect(afterCompact?.message?.content).toContain("sess-12345678");

    // /ref list & /ref remove
    await harness.runRef("list");
    expect(harness.notifications.some((n) => n.message.includes("Referenced sessions (1)"))).toBe(true);
    await harness.runRef("remove sess-1234");
    expect(harness.getActiveTools()).not.toContain(READ_REFERENCED_SESSION_TOOL);

    // session_tree switch to empty branch deactivates tool; session_shutdown clears widget
    await harness.runRef("sess-1234");
    expect(harness.widgets.has(SESSION_REF_DOCK_WIDGET_KEY)).toBe(true);
    harness.setBranchEntries([]);
    await harness.emit("session_tree", {});
    expect(harness.getActiveTools()).not.toContain(READ_REFERENCED_SESSION_TOOL);
    expect(harness.widgets.has(SESSION_REF_DOCK_WIDGET_KEY)).toBe(false);

    await harness.emit("session_shutdown", {});
    expect(harness.widgets.has(SESSION_REF_DOCK_WIDGET_KEY)).toBe(false);
  });

  it("blocks text and image-only sends on broken source, writes stderr in print mode, and lets /ref panel detach unavailable or cross-project refs", async () => {
    const root = makeTempDir("tea-sref-broken-");
    const teaHome = join(root, "tea-home");
    const projA = join(root, "proj-a");
    mkdirSync(projA, { recursive: true });
    const sourceFile = writePiSessionFile(teaHome, projA, "sess-deadbeef", "To be deleted", "Old content.");

    let renderedPanelText = "";
    const harness = createExtensionHarness(teaHome, projA, {
      onPanelOpen: (panel) => {
        renderedPanelText = stripAnsi(panel.render(90).join("\n"));
        panel.handleInput("\r"); // live-detach row 0
      },
    });
    await harness.runRef("sess-deadbeef");
    rmSync(sourceFile, { force: true });

    // Image-only prompt MUST still be blocked fail-closed!
    const blockedImage = (await harness.emit("input", { text: "", images: [{ type: "image", data: "abc", mimeType: "image/png" }] }))[0] as {
      action: string;
    };
    expect(blockedImage.action).toBe("handled");

    // Text prompt blocked and draft restored
    harness.setEditorText("");
    const blockedText = (await harness.emit("input", { text: "continue please" }))[0] as { action: string };
    expect(blockedText.action).toBe("handled");
    expect(harness.getEditorText()).toBe("continue please");

    // Opening /ref surfaces the [unavailable] broken ref at top and Enter live-detaches it!
    await harness.runRef("");
    expect(renderedPanelText).toContain("[unavailable]");
    expect(harness.getActiveTools()).not.toContain(READ_REFERENCED_SESSION_TOOL);

    // Healthy cross-project attached ref IS pinned at top (NOT marked [unavailable]) and Enter detaches it immediately!
    const projB = join(root, "proj-b");
    mkdirSync(projB, { recursive: true });
    writePiSessionFile(teaHome, projB, "sess-cross888", "Healthy cross-project ref", "Cross answer.");
    let crossPanelText = "";
    const crossHarness = createExtensionHarness(teaHome, projA, {
      onPanelOpen: (panel) => {
        crossPanelText = stripAnsi(panel.render(90).join("\n"));
        panel.handleInput("\r");
      },
    });
    await crossHarness.runRef("sess-cross888");
    await crossHarness.runRef("");
    expect(crossPanelText).not.toContain("[unavailable]");
    expect(crossPanelText).toContain("Healthy cross-project ref");
    expect(crossPanelText).toContain("Attached (1)");
    expect(crossHarness.getActiveTools()).not.toContain(READ_REFERENCED_SESSION_TOOL);

    // Non-UI print mode writes error to stderr when blocking
    const sourceFile2 = writePiSessionFile(teaHome, projA, "sess-print999", "Print ref", "Answer.");
    const printHarness = createExtensionHarness(teaHome, projA, { hasUI: false, mode: "print" });
    await printHarness.runRef("sess-print999");
    rmSync(sourceFile2, { force: true });
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const res = (await printHarness.emit("input", { text: "run headless" }))[0] as { action: string };
      expect(res.action).toBe("handled");
      expect(stderrSpy).toHaveBeenCalled();
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("disambiguates colliding UUIDv7 prefixes in # autocomplete, loads preview on row click, and keeps provider wrapping idempotent under outer wrappers", async () => {
    const root = makeTempDir("tea-sref-uuidv7-");
    const teaHome = join(root, "tea-home");
    const proj = join(root, "proj");
    mkdirSync(proj, { recursive: true });
    writePiSessionFile(teaHome, proj, "0194abcd-1111-7000-8000-aaaaaaaaaaaa", "First auth pass", "Answer A.");
    writePiSessionFile(teaHome, proj, "0194abcd-2222-7000-8000-bbbbbbbbbbbb", "Second auth pass", "Answer B.");

    const harness = createExtensionHarness(teaHome, proj);
    await harness.emit("session_start", { reason: "startup" });

    const provider = harness.getAutocompleteProvider();
    const res = await provider.getSuggestions(["看看 #auth"], 0, 8, { signal: new AbortController().signal });
    expect(res?.items).toHaveLength(2);
    const values = res!.items.map((i) => i.value);
    expect(values.some((v) => v.endsWith(":0194abcd-1111"))).toBe(true);
    expect(values.some((v) => v.endsWith(":0194abcd-2222"))).toBe(true);

    // Selecting either suggestion resolves unambiguously on send
    const sendRes = (await harness.emit("input", { text: `对比 ${values[0]}` }))[0] as { action: string };
    expect(sendRes.action).toBe("continue");
    expect(harness.getActiveTools()).toContain(READ_REFERENCED_SESSION_TOOL);

    // Outer wrapper carrying tea.autocompleteWrappedBase preserves idempotency
    const outerWrapper: AutocompleteProvider & { [key: symbol]: unknown } = {
      [Symbol.for("tea.autocompleteWrappedBase")]: provider,
      triggerCharacters: provider.triggerCharacters,
      getSuggestions: provider.getSuggestions.bind(provider),
      applyCompletion: provider.applyCompletion.bind(provider),
    };
    const rewrapped = wrapSessionRefAutocompleteProvider(outerWrapper, {
      service: {} as never,
      getProbe: () => undefined,
      getAttachedRefs: () => [],
    });
    expect(rewrapped).toBe(outerWrapper);

    // Clicking a row while previewOpen is true loads its outline preview
    const loadOutlineSpy = vi.fn(() => ({ ok: true as const, lines: ["#1 U: Click target"] }));
    const itemA: SessionListItem = {
      refKey: "pi:a",
      source: "pi",
      id: "sess-aaaa1111",
      locator: "/tmp/a.jsonl",
      cwd: proj,
      title: "Row A",
      createdAtMs: 100,
      updatedAtMs: 200,
      sourceMtimeMs: 200,
      sourceSizeBytes: 512,
      turnCount: 2,
      messageCount: 4,
      filesTouched: [],
      recentTopics: [],
      isCurrentProject: true,
    };
    const itemB: SessionListItem = { ...itemA, refKey: "pi:b", id: "sess-bbbb2222", title: "Row B", updatedAtMs: 100 };
    const panel = new TeaSessionRefPanel(
      {
        currentItems: [itemA, itemB],
        attachedRefs: [],
        loadAllSessions: async () => [itemA, itemB],
        onToggle: () => ({ ok: true }),
        loadOutline: loadOutlineSpy,
      },
      { requestRender: vi.fn(), terminal: { rows: 30 } },
      plainTheme,
      vi.fn(),
    );
    panel.handleInput("\x10"); // Ctrl+P opens preview (loads itemA)
    const lines = panel.render(90);
    const rowBY = lines.findIndex((l) => stripAnsi(l).includes("Row B"));
    expect(rowBY).toBeGreaterThanOrEqual(0);
    panel.handleMouse({ type: "click", button: "left", x: 4, y: rowBY });
    expect(loadOutlineSpy).toHaveBeenCalledWith(expect.objectContaining({ refKey: "pi:b" }));
  });
});
