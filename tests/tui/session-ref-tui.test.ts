import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderSessionRefPanel } from "../../src/core/tui/session-ref/panel-render.js";
import { SessionRefPanelState } from "../../src/core/tui/session-ref/panel-state.js";
import type { SessionListItem } from "../../src/core/tui/session-ref/service.js";
import { stripAnsi } from "../../src/core/tui-footer.js";
import { registerSessionRefExtension } from "../../src/extensions/session/session-ref-ext.js";
import { openSessionRefPanel } from "../../src/extensions/session/session-ref-panel-host.js";
import {
  READ_REFERENCED_SESSION_TOOL,
  SESSION_REF_DOCK_WIDGET_KEY,
  SESSION_REF_NOTICE_MESSAGE_TYPE,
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

function createExtensionHarness(
  teaHome: string,
  cwd: string,
  options?: { currentSessionId?: string; hasUI?: boolean; mode?: "tui" | "print"; onPanelRender?: (lines: string[]) => void },
) {
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
  let registeredTool: ToolDefinition | undefined;
  let activeTools: string[] = ["read", "bash"];
  let branchEntries: Array<Record<string, unknown>> = [];
  let compactedContextEntries: Array<Record<string, unknown>> | null = null;
  const notifications: Array<{ message: string; level: string }> = [];
  const widgets = new Map<string, unknown>();
  const sentUserMessages: Array<{ content: unknown; options?: unknown }> = [];
  let editorText = "";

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
    registerCommand(name: string, spec: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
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
      getEditorText: () => editorText,
      setEditorText: (next: string) => {
        editorText = next;
      },
      async custom(factory: (...args: unknown[]) => unknown) {
        return new Promise((resolveDone) => {
          const panel = factory({ requestRender() {}, terminal: { rows: 28 } }, plainTheme, {}, resolveDone) as {
            handleInput: (d: string) => void;
            render: (w: number) => string[];
          };
          const lines = panel.render(90);
          options?.onPanelRender?.(lines);
          panel.handleInput("\r");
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
  it("renders sanitized inline panel with scope switching, live filter, and sanitized IDs", () => {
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

    const state = new SessionRefPanelState({ currentItems: [currentItem], attachedRefs: [] });
    const plain = stripAnsi(
      renderSessionRefPanel(state, 90, plainTheme, { terminalRows: 26, nowMs: 1_700_000_120_000 }).join("\n"),
    );
    expect(plain).toContain("Current Project (1)");
    expect(plain).toContain("Fix ANSI BiDi title");
    expect(plain).not.toContain("\u202e");

    expect(state.handleInput("\t").needsAllLoad).toBe(true);
    // Before allItems loads, filtered list must be empty so loading indicator renders
    expect(state.snapshot.filtered).toHaveLength(0);
    state.setAllItems([currentItem, otherItem]);
    for (const ch of "cross") state.handleInput(ch);
    expect(state.snapshot.filtered.map((i) => i.id)).toEqual(["sess-other-2"]);
    const applyRes = state.handleInput("\r");
    expect(applyRes.outcome?.kind === "apply" && applyRes.outcome.selectedKeys[0] === "pi:sess-other-2").toBe(true);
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
    expect(panelRes.kind).toBe("cancel");

    const toolRes = await harness.getTool()!.execute(
      "tc-abort",
      { ref: "any", action: "outline" },
      ac.signal,
      undefined,
      harness.ctx as never,
    );
    expect((toolRes.details as { aborted?: boolean }).aborted).toBe(true);
  });

  it("re-emits notice after session_compact, resyncs on session_tree/reload/shutdown, and supports /ref <id> <prompt>, list, remove", async () => {
    const root = makeTempDir("tea-sref-lifecycle-");
    const teaHome = join(root, "tea-home");
    const projA = join(root, "proj-a");
    mkdirSync(projA, { recursive: true });
    writePiSessionFile(teaHome, projA, "sess-12345678", "Cache optimization notes", "Keep prompt prefix immutable.");

    const harness = createExtensionHarness(teaHome, projA);
    expect(harness.getTool()?.defaultActive).toBe(false);
    expect(harness.getActiveTools()).not.toContain(READ_REFERENCED_SESSION_TOOL);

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

  it("blocks text and image-only sends on broken source, writes stderr in print mode, and lets /ref panel detach unavailable refs", async () => {
    const root = makeTempDir("tea-sref-broken-");
    const teaHome = join(root, "tea-home");
    const projA = join(root, "proj-a");
    mkdirSync(projA, { recursive: true });
    const sourceFile = writePiSessionFile(teaHome, projA, "sess-deadbeef", "To be deleted", "Old content.");

    let renderedPanelText = "";
    const harness = createExtensionHarness(teaHome, projA, {
      onPanelRender: (lines) => {
        renderedPanelText = stripAnsi(lines.join("\n"));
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

    // Opening /ref surfaces the [unavailable] broken ref at top and Enter detaches it!
    await harness.runRef("");
    expect(renderedPanelText).toContain("[unavailable]");
    expect(harness.getActiveTools()).not.toContain(READ_REFERENCED_SESSION_TOOL);

    // Healthy cross-project attached ref must NOT be flagged [unavailable] on Current Project tab
    const projB = join(root, "proj-b");
    mkdirSync(projB, { recursive: true });
    writePiSessionFile(teaHome, projB, "sess-cross888", "Healthy cross-project ref", "Cross answer.");
    let crossPanelText = "";
    const crossHarness = createExtensionHarness(teaHome, projA, {
      onPanelRender: (lines) => {
        crossPanelText = stripAnsi(lines.join("\n"));
      },
    });
    await crossHarness.runRef("sess-cross888");
    await crossHarness.runRef("");
    expect(crossPanelText).not.toContain("[unavailable]");
    expect(crossPanelText).toContain("Attached: 1");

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
});
