import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import {
  type FooterThemeAdapter,
  type FooterThemeColor,
  stripAnsi,
} from "../../src/core/tui-footer.js";
import { PLAN_STATE_ENTRY_TYPE, buildPlanTransitionNotice } from "../../src/extensions/plan/plan-state.js";
import { registerTodoExtension } from "../../src/extensions/tui/todo/index.js";
import {
  TODO_NOTICE_MESSAGE_TYPE,
  TODO_STATE_ENTRY_TYPE,
  TODO_WIDGET_KEY,
  readSessionTodoState,
} from "../../src/extensions/tui/todo/todo-state.js";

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

type EventHandler = (event: unknown, ctx: ExtensionContext) => unknown;

interface RegisteredToolLike {
  name: string;
  renderShell?: string;
  renderCall?: (
    args: unknown,
    theme: FooterThemeAdapter,
    context: { outputPad?: number },
  ) => { render(width: number): string[] };
  renderResult?: (
    result: { content: Array<{ type: string; text?: string }>; details?: Record<string, unknown> },
    options: { expanded: boolean; isPartial: boolean },
    theme: FooterThemeAdapter,
    context: { outputPad?: number },
  ) => { render(width: number): string[]; handleMouse?: unknown };
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: ExtensionContext,
  ) => Promise<{ content: Array<{ type: string; text?: string }>; details?: Record<string, unknown>; isError?: boolean }>;
}

interface RegisteredCommandLike {
  handler: (args: string, ctx: ExtensionContext) => Promise<void> | void;
}

function createTodoHarness(options?: {
  cwd?: string;
  teaHome?: string;
  hasUI?: boolean;
  mode?: string;
  confirmResult?: boolean;
  inputResult?: string;
  customAction?: unknown;
}) {
  const cwd = options?.cwd ?? makeTempDir("tea-todo-cwd-");
  const teaHome = options?.teaHome ?? makeTempDir("tea-todo-home-");
  const env: NodeJS.ProcessEnv = { ...process.env, TEA_HOME: teaHome };

  const handlers = new Map<string, EventHandler[]>();
  const tools = new Map<string, RegisteredToolLike>();
  const commands = new Map<string, RegisteredCommandLike>();
  const notifications: Array<{ msg: string; level?: string }> = [];
  const widgets = new Map<string, { factory: unknown; options?: unknown }>();
  const branchEntries: Array<Record<string, unknown>> = [];
  let contextEntries: Array<Record<string, unknown>> = [];
  let lastMountedPanel: { capturesViewportInput?: boolean; render: (w: number) => string[]; handleInput: (d: string) => void } | null = null;
  let customOptionsSeen: unknown = undefined;

  const pi = {
    on(event: string, fn: EventHandler) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    registerTool(def: RegisteredToolLike) {
      tools.set(def.name, def);
    },
    registerCommand(name: string, def: RegisteredCommandLike) {
      commands.set(name, def);
    },
    appendEntry(customType: string, data: unknown) {
      const entry = { type: "custom", customType, data };
      branchEntries.push(entry);
      contextEntries.push(entry);
    },
  } as unknown as ExtensionAPI;

  registerTodoExtension(pi, env);

  const ctx = {
    cwd,
    hasUI: options?.hasUI ?? true,
    mode: options?.mode ?? "tui",
    sessionManager: {
      getBranch: () => branchEntries,
      getEntries: () => branchEntries,
      buildContextEntries: () => contextEntries,
    },
    ui: {
      notify(msg: string, level?: string) {
        notifications.push({ msg, level });
      },
      setWidget(key: string, factory: unknown, opts?: unknown) {
        if (!factory) widgets.delete(key);
        else widgets.set(key, { factory, options: opts });
      },
      async confirm() {
        return options?.confirmResult ?? true;
      },
      async input() {
        return options?.inputResult;
      },
      async custom(factory: (tui: unknown, theme: unknown, kb: unknown, done: (v: unknown) => void) => unknown, opts?: unknown) {
        customOptionsSeen = opts;
        let resolved: unknown = options?.customAction ?? { kind: "close" };
        let settled = false;
        const panel = factory(
          { requestRender() {}, terminal: { rows: 24 } },
          ANSI_THEME,
          {},
          (val) => {
            resolved = val;
            settled = true;
          },
        ) as { capturesViewportInput?: boolean; render: (w: number) => string[]; handleInput: (d: string) => void };
        lastMountedPanel = panel;
        if (!settled && options?.customAction === undefined) {
          panel.handleInput("q");
        }
        return resolved;
      },
    },
  } as unknown as ExtensionContext;

  const emit = async (eventName: string, payload: unknown = {}, opts?: { persistReturnedMessage?: boolean }) => {
    let last: unknown;
    for (const fn of handlers.get(eventName) ?? []) {
      last = await fn(payload, ctx);
      if (
        eventName === "before_agent_start" &&
        opts?.persistReturnedMessage !== false &&
        last &&
        typeof last === "object" &&
        "message" in last &&
        (last as { message?: Record<string, unknown> }).message
      ) {
        const msg = (last as { message: Record<string, unknown> }).message;
        const entry = {
          type: "custom_message",
          customType: msg.customType,
          content: msg.content,
          display: msg.display,
          details: msg.details,
        };
        branchEntries.push(entry);
        contextEntries.push(entry);
      }
    }
    return last;
  };

  return {
    cwd,
    teaHome,
    env,
    ctx,
    tools,
    commands,
    notifications,
    widgets,
    branchEntries,
    getContextEntries: () => contextEntries,
    setContextEntries: (next: Array<Record<string, unknown>>) => {
      contextEntries = next;
    },
    getLastMountedPanel: () => lastMountedPanel,
    getCustomOptionsSeen: () => customOptionsSeen,
    emit,
  };
}

describe("todo extension lifecycle & compaction resilience", () => {
  it("persists tasks to branch, mounts aboveEditor widget, and survives session_compact without losing tasks or duplicating notices", async () => {
    const h = createTodoHarness();
    const todoWrite = h.tools.get("todo_write")!;
    expect(todoWrite).toBeDefined();

    const res = await todoWrite.execute(
      "tc-1",
      {
        tasks: [
          { id: "1", title: "Inspect repo", status: "done" },
          { id: "2", title: "Implement todo graph", status: "in_progress", blockedBy: ["1"] },
          { id: "3", title: "Verify tests", status: "pending", blockedBy: ["2"] },
        ],
      },
      undefined,
      undefined,
      h.ctx,
    );
    expect(res.isError).toBeUndefined();
    expect(h.widgets.has(TODO_WIDGET_KEY)).toBe(true);
    expect((h.widgets.get(TODO_WIDGET_KEY)?.options as { placement?: string })?.placement).toBe("aboveEditor");

    // Record toolResult in context window as Pi does in normal turns.
    h.getContextEntries().push({
      type: "message",
      message: { role: "toolResult", toolName: "todo_write", details: res.details },
    });

    // Before compaction: model already sees latest todo_write result -> zero redundant notice.
    const beforeCompact = await h.emit("before_agent_start", {});
    expect(beforeCompact).toBeUndefined();

    // Simulate Pi compaction dropping all earlier tool results from buildContextEntries(),
    // while full branchEntries still retains tea-todo-state.
    h.setContextEntries([{ type: "compaction", id: "cmp-1", summary: "Compacted conversation." }]);
    await h.emit("session_compact", {});

    // Branch state and UI widget remain intact immediately after compaction.
    expect(readSessionTodoState(h.ctx).tasks.length).toBe(3);
    expect(h.widgets.has(TODO_WIDGET_KEY)).toBe(true);

    // Next before_agent_start automatically injects a hidden display:false resume notice.
    const afterCompact = (await h.emit("before_agent_start", {})) as
      | { message?: { customType: string; content: string; display: boolean; details: { revision: number; kind: string } } }
      | undefined;
    expect(afterCompact?.message?.customType).toBe(TODO_NOTICE_MESSAGE_TYPE);
    expect(afterCompact?.message?.display).toBe(false);
    expect(afterCompact?.message?.details).toEqual({ revision: 1, kind: "resume" });
    expect(afterCompact?.message?.content).toContain("Implement todo graph");
    expect(afterCompact?.message?.content).toContain("[waiting] 3: Verify tests [blockedBy: 2]");

    // Subsequent turn without another compaction does NOT re-inject the notice.
    const nextTurn = await h.emit("before_agent_start", {});
    expect(nextTurn).toBeUndefined();

    // If a returned notice was NOT persisted (e.g. run aborted before message_end),
    // the next turn re-checks buildContextEntries() and retries cleanly.
    h.setContextEntries([{ type: "compaction", id: "cmp-2" }]);
    const abortedAttempt = (await h.emit("before_agent_start", {}, { persistReturnedMessage: false })) as
      | { message?: { customType: string } }
      | undefined;
    expect(abortedAttempt?.message?.customType).toBe(TODO_NOTICE_MESSAGE_TYPE);
    const retryAfterAbort = (await h.emit("before_agent_start", {})) as
      | { message?: { customType: string } }
      | undefined;
    expect(retryAfterAbort?.message?.customType).toBe(TODO_NOTICE_MESSAGE_TYPE);

    // Simulate session reload / resume after compaction where buildContextEntries lacks the notice.
    h.setContextEntries([{ type: "compaction", id: "cmp-3" }]);
    await h.emit("session_start", {});
    const afterReload = (await h.emit("before_agent_start", {})) as { message?: { customType: string } } | undefined;
    expect(afterReload?.message?.customType).toBe(TODO_NOTICE_MESSAGE_TYPE);
  });

  it("restores active tasks immediately via context hook after mid-run auto-compaction", async () => {
    const h = createTodoHarness();
    await h.tools.get("todo_write")!.execute(
      "tc-1",
      {
        tasks: [
          { id: "1", title: "Step one", status: "done" },
          { id: "2", title: "Step two", status: "in_progress", blockedBy: ["1"] },
        ],
      },
      undefined,
      undefined,
      h.ctx,
    );

    // Mid-run compaction evicts prior toolResult from buildContextEntries and emits session_compact
    // WITHOUT firing before_agent_start before the next LLM call.
    h.setContextEntries([{ type: "compaction", id: "cmp-mid" }]);
    await h.emit("session_compact", { reason: "threshold", willRetry: false });

    // Next LLM call fires `context`: active task graph is appended as a hidden custom message.
    const ctxResult = (await h.emit("context", {
      messages: [{ role: "compactionSummary", summary: "Compacted mid-run" }],
    })) as { messages?: Array<{ role: string; customType?: string; content?: string }> } | undefined;
    expect(ctxResult?.messages?.length).toBe(2);
    expect(ctxResult?.messages?.[1]?.role).toBe("custom");
    expect(ctxResult?.messages?.[1]?.customType).toBe(TODO_NOTICE_MESSAGE_TYPE);
    expect(ctxResult?.messages?.[1]?.content).toContain("Step two");

    // Never inject between an assistant toolCall and its toolResult.
    const unsafeResult = await h.emit("context", {
      messages: [{ role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "read" }] }],
    });
    expect(unsafeResult).toBeUndefined();

    // Once todo_write runs again, mid-run recovery flag resets and `context` stops injecting.
    await h.tools.get("todo_write")!.execute(
      "tc-2",
      { tasks: [{ id: "1", title: "Step one", status: "done" }, { id: "2", title: "Step two", status: "done" }] },
      undefined,
      undefined,
      h.ctx,
    );
    expect(await h.emit("context", { messages: [{ role: "user", content: "next" }] })).toBeUndefined();
  });

  it("handles malformed persisted tea-todo-state entries safely without crashing", () => {
    const h = createTodoHarness();
    h.branchEntries.push({
      type: "custom",
      customType: TODO_STATE_ENTRY_TYPE,
      data: { revision: 3, tasks: [null, { id: "bad" }] },
    });
    expect(readSessionTodoState(h.ctx)).toEqual({ revision: 3, tasks: [] });
  });

  it("recovers tasks on boundary-draft compaction without session_compact event and notifies once on manual /todo clear", async () => {
    const h = createTodoHarness();
    const todoWrite = h.tools.get("todo_write")!;
    await todoWrite.execute(
      "tc-1",
      { tasks: [{ id: "a", title: "Step A", status: "in_progress" }] },
      undefined,
      undefined,
      h.ctx,
    );

    // Boundary draft replaces buildContextEntries with a new compaction entry without emitting session_compact.
    h.setContextEntries([{ type: "compaction", id: "cmp-boundary" }]);
    const recovered = (await h.emit("before_agent_start", {})) as { message?: { customType: string; details: { kind: string } } } | undefined;
    expect(recovered?.message?.customType).toBe(TODO_NOTICE_MESSAGE_TYPE);
    expect(recovered?.message?.details.kind).toBe("resume");

    // Manual /todo clear clears widget and delivers a one-shot cleared notice to the model.
    await h.commands.get("todo")!.handler("clear", h.ctx);
    expect(h.widgets.has(TODO_WIDGET_KEY)).toBe(false);

    const clearedNotice = (await h.emit("before_agent_start", {})) as { message?: { customType: string; details: { kind: string } } } | undefined;
    expect(clearedNotice?.message?.customType).toBe(TODO_NOTICE_MESSAGE_TYPE);
    expect(clearedNotice?.message?.details.kind).toBe("cleared");
    expect(await h.emit("before_agent_start", {})).toBeUndefined();
  });

  it("rolls back task state cleanly on session_tree (/rewind) and attaches Plan rev ref during /plan executing", async () => {
    const h = createTodoHarness();
    h.branchEntries.push({
      type: "custom",
      customType: PLAN_STATE_ENTRY_TYPE,
      data: { phase: "executing", planId: "plan-xyz", revision: 2, approvedRevision: 2 },
    });

    const todoWrite = h.tools.get("todo_write")!;
    await todoWrite.execute(
      "tc-1",
      { tasks: [{ id: "1", title: "From plan", status: "in_progress" }] },
      undefined,
      undefined,
      h.ctx,
    );
    expect(readSessionTodoState(h.ctx).planRef).toEqual({ planId: "plan-xyz", revision: 2 });

    // Rewind branch to before todo_write.
    h.branchEntries.pop();
    h.setContextEntries([...h.branchEntries]);
    await h.emit("session_tree", {});
    expect(readSessionTodoState(h.ctx).tasks).toEqual([]);
    expect(h.widgets.has(TODO_WIDGET_KEY)).toBe(false);

    // Verify /plan executing transition notice guides agent to initialize todo_write.
    const planNotice = buildPlanTransitionNotice(
      { phase: "executing", planId: "plan-xyz", revision: 2, approvedRevision: 2 },
      h.teaHome,
      null,
    );
    expect(planNotice.message?.content).toContain("todo_write");
  });
});

describe("/todo inline panel, non-TUI fallback, and TWL export guardrails", () => {
  it("mounts inline ui.custom panel with capturesViewportInput=true, supports left-click row selection & widget click, and falls back to plain text in non-TUI mode", async () => {
    // Test live panel left-click row selection while mounted (before close).
    const hLive = createTodoHarness({ customAction: { kind: "close" } });
    await hLive.tools.get("todo_write")!.execute(
      "tc-1",
      {
        tasks: [
          { id: "1", title: "First item", status: "done" },
          { id: "2", title: "Review PR", status: "in_progress" },
        ],
      },
      undefined,
      undefined,
      hLive.ctx,
    );

    const factory = hLive.widgets.get(TODO_WIDGET_KEY)!.factory as (tui: unknown, theme: FooterThemeAdapter) => {
      render(width: number): string[];
      handleMouse(event: { type: string; button: string; y: number }): unknown;
    };
    const bar = factory({}, ANSI_THEME);
    expect(bar.render(80).map(stripAnsi).join("\n")).toContain("Review PR");
    const opening = hLive.commands.get("todo")!.handler("", hLive.ctx);
    expect(bar.render(80)).toEqual([]);
    expect(bar.handleMouse({ type: "click", button: "left", y: 0 })).toBeUndefined();
    await opening;
    expect(bar.render(80).map(stripAnsi).join("\n")).toContain("Review PR");
    const panel = hLive.getLastMountedPanel() as {
      capturesViewportInput?: boolean;
      state?: { snapshot: { selectedIndex: number } };
      render: (w: number) => string[];
      handleMouse?: (e: Record<string, unknown>) => unknown;
    } | null;
    expect(panel?.capturesViewportInput).toBe(true);
    expect(hLive.getCustomOptionsSeen()).toBeUndefined();
    const rendered = panel?.render(80) ?? [];
    expect(rendered.map(stripAnsi).join("\n")).toContain("Review PR");

    // Left-click selects row 0 (initially selected row is 1 because task "2" is in_progress).
    expect(panel?.state?.snapshot.selectedIndex).toBe(1);
    const firstRowY = rendered.findIndex((line) => stripAnsi(line).includes("First item"));
    expect(firstRowY).toBeGreaterThanOrEqual(0);
    const clickRes = panel?.handleMouse?.({ type: "click", button: "left", x: 4, y: firstRowY });
    expect(clickRes).toEqual({ handled: true, render: true });
    expect(panel?.state?.snapshot.selectedIndex).toBe(0);

    // Pre-aborted AbortSignal skips opening panel cleanly.
    const aborted = new AbortController();
    aborted.abort();
    (hLive.ctx as { signal?: AbortSignal }).signal = aborted.signal;
    await hLive.commands.get("todo")!.handler("", hLive.ctx);
    (hLive.ctx as { signal?: AbortSignal }).signal = undefined;
    expect(bar.handleMouse({ type: "click", button: "left", y: 0 })).toEqual({ handled: true });
    expect(hLive.getLastMountedPanel()).not.toBe(panel);
    expect(bar.render(80)).toEqual([]);

    // Non-TUI fallback
    const headless = createTodoHarness({ hasUI: true, mode: "print" });
    await headless.tools.get("todo_write")!.execute(
      "tc-2",
      { tasks: [{ id: "1", title: "Headless step", status: "pending" }] },
      undefined,
      undefined,
      headless.ctx,
    );
    await headless.commands.get("todo")!.handler("", headless.ctx);
    expect(headless.notifications.some((n) => n.msg.includes("Headless step"))).toBe(true);
  });

  it("enforces /plan read-only, /readonly, secretDrop, untrusted headless trust, ANSI sanitization, and confirm gate on /todo export", async () => {
    const h = createTodoHarness({ confirmResult: true });
    await h.tools.get("todo_write")!.execute(
      "tc-1",
      {
        tasks: [
          { id: "prep", title: "Inspect module", status: "done" },
          { id: "ship", title: "Apply patch", status: "in_progress", blockedBy: ["prep"] },
        ],
      },
      undefined,
      undefined,
      h.ctx,
    );

    // Unsanitized ANSI/OSC in bad workflow name is sanitized before ctx.ui.notify.
    await h.commands.get("todo")!.handler("export \x1b]52;c;YWJj\x07BAD!", h.ctx);
    const badMsg = h.notifications.at(-1)?.msg ?? "";
    expect(badMsg).toContain("Invalid workflow name");
    expect(badMsg).not.toContain("\x1b]");

    // Blocked while /plan planning read-only is active.
    h.branchEntries.push({
      type: "custom",
      customType: PLAN_STATE_ENTRY_TYPE,
      data: { phase: "planning", planId: "plan-ro", revision: 0 },
    });
    await h.commands.get("todo")!.handler("export my-flow", h.ctx);
    expect(h.notifications.at(-1)?.msg).toContain("[guard-plan-readonly]");
    expect(existsSync(join(h.cwd, ".tea", "workflows", "my-flow.twl"))).toBe(false);

    // Blocked while session /readonly mode is active.
    h.branchEntries.push({
      type: "custom",
      customType: PLAN_STATE_ENTRY_TYPE,
      data: { phase: "idle", revision: 0 },
    });
    h.branchEntries.push({
      type: "custom",
      customType: "tea-readonly-mode",
      data: { enabled: true },
    });
    await h.commands.get("todo")!.handler("export my-flow", h.ctx);
    expect(h.notifications.at(-1)?.msg).toContain("[guard-readonly]");

    // Exit readonly -> export succeeds with real tea-workflow validation & atomic write.
    h.branchEntries.push({
      type: "custom",
      customType: "tea-readonly-mode",
      data: { enabled: false },
    });
    await h.commands.get("todo")!.handler("export my-flow", h.ctx);
    const outPath = join(h.cwd, ".tea", "workflows", "my-flow.twl");
    expect(existsSync(outPath)).toBe(true);
    const written = readFileSync(outPath, "utf8");
    expect(written).toContain('workflow "my-flow"');
    expect(written).toContain("node prep");
    expect(written).toContain("node ship");

    // User scope export writes under TEA_HOME/workflows.
    await h.commands.get("todo")!.handler("export user-flow --scope user", h.ctx);
    expect(existsSync(join(h.teaHome, "workflows", "user-flow.twl"))).toBe(true);

    // Non-TUI project scope export requires verified project trust.
    const untrusted = createTodoHarness({ cwd: h.cwd, teaHome: h.teaHome, hasUI: false, mode: "print" });
    await untrusted.tools.get("todo_write")!.execute(
      "tc-3",
      { tasks: [{ id: "1", title: "Step", status: "pending" }] },
      undefined,
      undefined,
      untrusted.ctx,
    );
    await untrusted.commands.get("todo")!.handler("export untrusted-flow", untrusted.ctx);
    expect(untrusted.notifications.at(-1)?.msg).toContain("trusted");
    expect(existsSync(join(h.cwd, ".tea", "workflows", "untrusted-flow.twl"))).toBe(false);

    // Cancel on confirm writes nothing.
    const cancelled = createTodoHarness({ cwd: h.cwd, teaHome: h.teaHome, confirmResult: false });
    await cancelled.tools.get("todo_write")!.execute(
      "tc-2",
      { tasks: [{ id: "1", title: "One step", status: "pending" }] },
      undefined,
      undefined,
      cancelled.ctx,
    );
    await cancelled.commands.get("todo")!.handler("export cancelled-flow", cancelled.ctx);
    expect(existsSync(join(h.cwd, ".tea", "workflows", "cancelled-flow.twl"))).toBe(false);
  });

  it("suppresses inline todo_write call/collapsed-progress lines while retaining terminal, error, and expanded views", async () => {
    const h = createTodoHarness();
    const todoWrite = h.tools.get("todo_write")!;
    expect(todoWrite.renderShell).toBe("self");
    expect(todoWrite.renderCall?.({ tasks: [{ id: "1", title: "Work", status: "in_progress" }] }, ANSI_THEME, { outputPad: 1 }).render(80)).toEqual([]);

    // In-progress update: widget is mounted, collapsed transcript card is empty, expanded shows snapshot.
    const activeRes = await todoWrite.execute(
      "tc-active",
      {
        tasks: [
          { id: "1", title: "Inspect", status: "done" },
          { id: "2", title: "Implement", status: "in_progress" },
        ],
      },
      undefined,
      undefined,
      h.ctx,
    );
    expect(h.widgets.has(TODO_WIDGET_KEY)).toBe(true);
    const activeCollapsedComp = todoWrite.renderResult?.(activeRes, { expanded: false, isPartial: false }, ANSI_THEME, { outputPad: 1 });
    expect(activeCollapsedComp?.render(80)).toEqual([]);
    // Click-to-toggle delegates to Pi's ToolExecutionComponent MouseRegion (no shadowing handleMouse).
    expect(activeCollapsedComp?.handleMouse).toBeUndefined();
    const expandedComp = todoWrite.renderResult?.(activeRes, { expanded: true, isPartial: false }, ANSI_THEME, { outputPad: 1 });
    expect(expandedComp?.handleMouse).toBeUndefined();
    const expandedLines = expandedComp?.render(80) ?? [];
    expect(expandedLines.map(stripAnsi).join("\n")).toContain("Implement");
    expect(stripAnsi(expandedLines[0]!)).toContain("1/2 done");
    expect(expandedLines.map(stripAnsi).join("\n").match(/Implement/g)).toHaveLength(1);

    // All-done and all-skipped updates: widget auto-hides, collapsed transcript card renders terminal summary.
    const doneRes = await todoWrite.execute(
      "tc-done",
      {
        tasks: [
          { id: "1", title: "Inspect", status: "done" },
          { id: "2", title: "Implement", status: "done" },
        ],
      },
      undefined,
      undefined,
      h.ctx,
    );
    expect(h.widgets.has(TODO_WIDGET_KEY)).toBe(false);
    const doneLines = todoWrite.renderResult?.(doneRes, { expanded: false, isPartial: false }, ANSI_THEME, { outputPad: 1 }).render(80) ?? [];
    expect(doneLines).toHaveLength(1);
    expect(stripAnsi(doneLines[0] ?? "")).toContain("✓ Todo complete · 2/2 done");

    const skippedRes = await todoWrite.execute(
      "tc-skipped",
      { tasks: [{ id: "1", title: "Optional", status: "skipped" }] },
      undefined,
      undefined,
      h.ctx,
    );
    expect(h.widgets.has(TODO_WIDGET_KEY)).toBe(false);
    const skippedLines = todoWrite.renderResult?.(skippedRes, { expanded: false, isPartial: false }, ANSI_THEME, { outputPad: 1 }).render(80) ?? [];
    expect(skippedLines).toHaveLength(1);
    expect(stripAnsi(skippedLines[0] ?? "")).toContain("– Todo finished · 1 skipped");

    // Clear, validation error, missing details, and malformed persisted state all remain visible without throwing.
    const clearRes = await todoWrite.execute("tc-clear", { tasks: [] }, undefined, undefined, h.ctx);
    const clearLines = todoWrite.renderResult?.(clearRes, { expanded: false, isPartial: false }, ANSI_THEME, { outputPad: 1 }).render(80) ?? [];
    expect(stripAnsi(clearLines[0] ?? "")).toContain("Todo list cleared");

    const errRes = await todoWrite.execute(
      "tc-err",
      { tasks: [{ id: "1", title: "Bad", status: "pending", blockedBy: ["missing"] }] },
      undefined,
      undefined,
      h.ctx,
    );
    expect(errRes.isError).toBe(true);
    const errLines = todoWrite.renderResult?.(errRes, { expanded: false, isPartial: false }, ANSI_THEME, { outputPad: 1 }).render(80) ?? [];
    expect(stripAnsi(errLines[0] ?? "")).toContain("missing");

    const missingDetailsLines = todoWrite.renderResult?.(
      { content: [{ type: "text", text: "Tool aborted." }], details: undefined },
      { expanded: false, isPartial: false },
      ANSI_THEME,
      { outputPad: 1 },
    ).render(80) ?? [];
    expect(stripAnsi(missingDetailsLines[0] ?? "")).toContain("Tool aborted.");

    const malformedDetailsLines = todoWrite.renderResult?.(
      { content: [{ type: "text", text: "Corrupted snapshot" }], details: { state: {} } },
      { expanded: false, isPartial: false },
      ANSI_THEME,
      { outputPad: 1 },
    ).render(80) ?? [];
    expect(stripAnsi(malformedDetailsLines[0] ?? "")).toContain("Corrupted snapshot");
  });
});
