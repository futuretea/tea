import { createEventBus, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import {
  formatAskUserModelResult,
  renderAskUserCallLines,
  renderAskUserResultLines,
} from "../../src/core/ask-user/format.js";
import { renderAskUserPanel } from "../../src/core/ask-user/panel-render.js";
import { AskUserPanelState } from "../../src/core/ask-user/panel-state.js";
import { ASK_USER_TOOL_NAME, normalizeAskUserRequest } from "../../src/core/ask-user/schema.js";
import {
  type FooterThemeAdapter,
  type FooterThemeColor,
  measureVisibleWidth,
} from "../../src/core/tui-footer.js";
import { TeaAskUserPanel, registerAskUserExtension } from "../../src/extensions/tui/ask-user-ext.js";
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

function makeFixtureState(): AskUserPanelState {
  const parsed = normalizeAskUserRequest({
    title: "Release Options",
    questions: [
      {
        id: "auth",
        header: "Auth",
        question: "Which authentication flow should be enabled by default for new CLI workspaces?",
        description: "You can still add secondary providers later.",
        options: [
          { id: "oauth", label: "OAuth2", description: "Standard browser login flow", recommended: true },
          { id: "key", label: "API Key", description: "Best for CI and headless scripts" },
        ],
      },
      {
        id: "extras",
        header: "Extras",
        question: "Select optional integrations to scaffold:",
        selectionMode: "multiple",
        options: [
          { id: "cache", label: "Prompt Cache", description: "Reduce repeat token cost" },
          { id: "audit", label: "Audit Trail", description: "Record gate bypass events" },
        ],
      },
    ],
  });
  if (!parsed.ok) throw new Error(parsed.error);
  return new AskUserPanelState(parsed.request);
}

describe("ask_user TUI panel and transcript virtual-terminal rendering", () => {
  it("renders single, multi, Other text, and confirm-cancel states with zero wrapped rows at 60/80/120 cols", async () => {
    const state = makeFixtureState();

    for (const cols of [60, 80, 120]) {
      const singleLines = renderAskUserPanel(state, cols, ANSI_THEME, true);
      expect(singleLines.every((l) => measureVisibleWidth(l) <= cols)).toBe(true);
      const singleVt = await renderInVirtualTerminal(singleLines, { cols, rows: singleLines.length + 2 });
      expect(singleVt.wrappedRows).toEqual([]);
      expect(singleVt.rows.join("\n")).toContain("OAuth2 (Recommended)");
      expect(singleVt.rows.join("\n")).toContain("[1 Auth]");
    }

    // Answer step 1 -> step 2 multi-select + check option 1 -> open Other text mode with CJK
    state.handleInput("\r");
    state.handleInput("1");
    for (const cols of [60, 80, 120]) {
      const multiLines = renderAskUserPanel(state, cols, ANSI_THEME, true);
      expect(multiLines.every((l) => measureVisibleWidth(l) <= cols)).toBe(true);
      const multiVt = await renderInVirtualTerminal(multiLines, { cols, rows: multiLines.length + 2 });
      expect(multiVt.wrappedRows).toEqual([]);
      expect(multiVt.rows.join("\n")).toContain("✓ 1 Auth");
      expect(multiVt.rows.join("\n")).toContain("●");
    }

    state.handleInput("o");
    state.handleInput("自定义集成方案");
    for (const cols of [60, 80, 120]) {
      const textLines = renderAskUserPanel(state, cols, ANSI_THEME, true);
      expect(textLines.every((l) => measureVisibleWidth(l) <= cols)).toBe(true);
      const textVt = await renderInVirtualTerminal(textLines, { cols, rows: textLines.length + 2 });
      expect(textVt.wrappedRows).toEqual([]);
      expect(textVt.rows.join("\n")).toContain("Selected: Prompt Cache");
      expect(textVt.rows.join("\n")).toContain("自定义集成方案");
    }

    // Esc back to options, then Esc again to enter confirmCancel
    state.handleInput("\x1b");
    state.handleInput("\x1b");
    const cancelLines = renderAskUserPanel(state, 60, ANSI_THEME, true);
    const cancelVt = await renderInVirtualTerminal(cancelLines, { cols: 60, rows: 10 });
    expect(cancelVt.wrappedRows).toEqual([]);
    expect(cancelVt.rows.join("\n")).toContain("Cancel questionnaire?");

    // Degenerate ultra-narrow width never overflows
    const tiny = renderAskUserPanel(state, 24, ANSI_THEME, true);
    expect(tiny.every((l) => measureVisibleWidth(l) <= 24)).toBe(true);
  });

  it("renders transcript call and result cards cleanly in compact and expanded modes", async () => {
    const req = makeFixtureState().request;
    const formatted = formatAskUserModelResult(req, {
      kind: "submitted",
      answers: [
        {
          questionId: "auth",
          header: "Auth",
          question: req.questions[0]!.question,
          selectedOptionIds: ["oauth"],
          selectedLabels: ["OAuth2"],
        },
        {
          questionId: "extras",
          header: "Extras",
          question: req.questions[1]!.question,
          selectedOptionIds: ["cache"],
          selectedLabels: ["Prompt Cache"],
          customText: "Custom Webhook",
        },
      ],
    });

    for (const cols of [60, 80, 120]) {
      const callLines = renderAskUserCallLines({ title: "Release Options" }, cols, ANSI_THEME, 1);
      const compactLines = renderAskUserResultLines(formatted.details, formatted.text, cols, ANSI_THEME, {
        expanded: false,
        isPartial: false,
        padX: 1,
      });
      const expandedLines = renderAskUserResultLines(formatted.details, formatted.text, cols, ANSI_THEME, {
        expanded: true,
        isPartial: false,
        padX: 1,
      });
      for (const lines of [callLines, compactLines, expandedLines]) {
        expect(lines.every((l) => measureVisibleWidth(l) <= cols)).toBe(true);
        const vt = await renderInVirtualTerminal(lines, { cols, rows: lines.length + 2 });
        expect(vt.wrappedRows).toEqual([]);
      }
      expect(compactLines.map(stripTerminalSequences).join("\n")).toContain("Prompt Cache, Custom Webhook");
    }
  });
});

describe("registerAskUserExtension runtime wiring", () => {
  function setupExtension() {
    let registeredTool: Record<string, unknown> | undefined;
    const handlers = new Map<string, Array<() => void>>();
    const pi = {
      on(event: string, fn: () => void) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      registerTool(def: Record<string, unknown>) {
        registeredTool = def;
      },
    } as unknown as ExtensionAPI;

    registerAskUserExtension(pi);
    expect(registeredTool).toBeDefined();
    return {
      tool: registeredTool as {
        name: string;
        executionMode: string;
        renderShell: string;
        execute: (
          id: string,
          params: unknown,
          signal: AbortSignal | undefined,
          onUpdate: unknown,
          ctx: ExtensionContext,
        ) => Promise<{ content: Array<{ type: string; text: string }>; details: { status: string; answers?: unknown[] } }>;
      },
      emit(event: string) {
        for (const fn of handlers.get(event) ?? []) fn();
      },
    };
  }

  it("registers sequential self-rendered ask_user and fails closed outside interactive TUI mode", async () => {
    const { tool } = setupExtension();
    expect(tool.name).toBe(ASK_USER_TOOL_NAME);
    expect(tool.executionMode).toBe("sequential");
    expect(tool.renderShell).toBe("self");

    // Suppresses pending call header once renderResult renders so Ask never stacks ○ Ask above ● Ask
    const renderer = tool as unknown as {
      renderCall: (args: unknown, theme: FooterThemeAdapter, ctx: { state: Record<string, unknown>; outputPad: number }) => { render(w: number): string[] };
      renderResult: (
        result: { content: Array<{ type: string; text: string }>; details: unknown },
        opts: { expanded: boolean; isPartial: boolean },
        theme: FooterThemeAdapter,
        ctx: { state: Record<string, unknown>; outputPad: number },
      ) => { render(w: number): string[] };
    };
    const sharedState: Record<string, unknown> = {};
    const pendingCall = renderer.renderCall({ questions: [{ question: "Proceed?" }] }, ANSI_THEME, { state: sharedState, outputPad: 1 });
    expect(pendingCall.render(80).map(stripTerminalSequences).join("\n")).toContain("○ Ask");

    const settledCall = renderer.renderCall({ questions: [{ question: "Proceed?" }] }, ANSI_THEME, { state: sharedState, outputPad: 1 });
    const settledResult = renderer.renderResult(
      {
        content: [{ type: "text", text: "ok" }],
        details: {
          status: "submitted",
          questionCount: 1,
          answers: [{ questionId: "q1", header: "Choice", question: "Proceed?", selectedOptionIds: ["yes"], selectedLabels: ["Yes"] }],
        },
      },
      { expanded: false, isPartial: false },
      ANSI_THEME,
      { state: sharedState, outputPad: 1 },
    );
    expect(settledCall.render(80)).toEqual([]);
    expect(pendingCall.render(80)).toEqual([]); // cached key invalidates when sharedState transitions
    const settledPlain = settledResult.render(80).map(stripTerminalSequences);
    expect(settledPlain[0]).toContain("● Ask");
    expect(settledPlain[0]).toContain("(ctrl+o to expand)");

    // Custom keyHint is forwarded and empty/ANSI-only expandHint omits stray trailing space
    const customHintResult = renderer.renderResult(
      {
        content: [{ type: "text", text: "ok" }],
        details: {
          status: "submitted",
          questionCount: 1,
          answers: [{ questionId: "q1", header: "Choice", question: "Proceed?", selectedOptionIds: ["yes"], selectedLabels: ["Yes"] }],
        },
      },
      { expanded: false, isPartial: false },
      ANSI_THEME,
      { state: sharedState, outputPad: 1, keyHint: () => "Alt+E to expand" } as unknown as { state: Record<string, unknown>; outputPad: number },
    );
    expect(stripTerminalSequences(customHintResult.render(80)[0] ?? "")).toContain("(alt+e to expand)");
    const blankHintResult = renderer.renderResult(
      {
        content: [{ type: "text", text: "ok" }],
        details: {
          status: "submitted",
          questionCount: 1,
          answers: [{ questionId: "q1", header: "Choice", question: "Proceed?", selectedOptionIds: ["yes"], selectedLabels: ["Yes"] }],
        },
      },
      { expanded: false, isPartial: false },
      ANSI_THEME,
      { state: sharedState, outputPad: 1, keyHint: () => " \x1b[2m \x1b[0m " } as unknown as { state: Record<string, unknown>; outputPad: number },
    );
    expect(stripTerminalSequences(blankHintResult.render(80)[0] ?? "")).toBe(" ● Ask · 1 answer");

    // Subsequent expand/collapse redraw cycle keeps call suppressed while toggling result
    const expandedCall = renderer.renderCall({ questions: [{ question: "Proceed?" }] }, ANSI_THEME, { state: sharedState, outputPad: 1 });
    const expandedResult = renderer.renderResult(
      {
        content: [{ type: "text", text: "ok" }],
        details: {
          status: "submitted",
          questionCount: 1,
          answers: [{ questionId: "q1", header: "Choice", question: "Proceed?", selectedOptionIds: ["yes"], selectedLabels: ["Yes"] }],
        },
      },
      { expanded: true, isPartial: false },
      ANSI_THEME,
      { state: sharedState, outputPad: 1 },
    );
    expect(expandedCall.render(80)).toEqual([]);
    expect(expandedResult.render(80).map(stripTerminalSequences).join("\n")).toContain("[Choice] Proceed?");

    let customCalled = false;
    const headlessCtx = {
      hasUI: false,
      mode: "print",
      ui: {
        custom: async () => {
          customCalled = true;
          return { kind: "cancelled" };
        },
      },
    } as unknown as ExtensionContext;

    const result = await tool.execute(
      "tc-1",
      { questions: [{ question: "Proceed?", options: [{ label: "Yes" }, { label: "No" }] }] },
      undefined,
      undefined,
      headlessCtx,
    );
    expect(customCalled).toBe(false);
    expect(result.details.status).toBe("ui_unavailable");
    expect(result.content[0]?.text).toContain("plain text");
  });

  it("mounts an inline panel with capturesViewportInput=true, submits answers, and handles AbortSignal / session_shutdown", async () => {
    const { tool, emit } = setupExtension();
    let capturedOptions: unknown = "unset";
    let capturedPanel: TeaAskUserPanel | undefined;

    const interactiveCtx = {
      hasUI: true,
      mode: "tui",
      ui: {
        custom: async (factory: (...args: unknown[]) => unknown, opts?: unknown) => {
          capturedOptions = opts;
          return await new Promise((resolve) => {
            const panel = factory({ requestRender: () => {} }, ANSI_THEME, {}, resolve) as TeaAskUserPanel;
            capturedPanel = panel;
            // User presses '2' to pick second option
            panel.handleInput("2");
          });
        },
      },
    } as unknown as ExtensionContext;

    const submitted = await tool.execute(
      "tc-2",
      {
        questions: [
          {
            id: "db",
            header: "DB",
            question: "Which database?",
            options: [{ label: "SQLite" }, { label: "Postgres" }],
          },
        ],
      },
      undefined,
      undefined,
      interactiveCtx,
    );
    expect(capturedOptions).toEqual({
      blocked: { kind: "question", message: "Which database?" },
    }); // inline editorContainer panel (no overlay: true) with OSC 7501 blocked question status
    expect(capturedPanel?.capturesViewportInput).toBe(true);
    expect(submitted.details.status).toBe("submitted");
    expect(submitted.content[0]?.text).toContain("Postgres");

    // Multi-question and explicit title blocked messages for OSC 7501 program-status reporting
    const cancelCtx = {
      hasUI: true,
      mode: "tui",
      ui: {
        custom: async (factory: (...args: unknown[]) => unknown, opts?: unknown) => {
          capturedOptions = opts;
          return await new Promise((resolve) => {
            const panel = factory({ requestRender: () => {} }, ANSI_THEME, {}, resolve) as TeaAskUserPanel;
            panel.handleInput("\x1b");
          });
        },
      },
    } as unknown as ExtensionContext;

    await tool.execute(
      "tc-2b",
      {
        title: "Release choices",
        questions: [
          { question: "Target?", options: [{ label: "npm" }, { label: "dry-run" }] },
          { question: "Tag?", options: [{ label: "latest" }, { label: "next" }] },
        ],
      },
      undefined,
      undefined,
      cancelCtx,
    );
    expect(capturedOptions).toEqual({
      blocked: { kind: "question", message: "Release choices" },
    });

    await tool.execute(
      "tc-2c",
      {
        questions: [
          { question: "Target?", options: [{ label: "npm" }, { label: "dry-run" }] },
          { question: "Tag?", options: [{ label: "latest" }, { label: "next" }] },
        ],
      },
      undefined,
      undefined,
      cancelCtx,
    );
    expect(capturedOptions).toEqual({
      blocked: { kind: "question", message: "Target? (+1 more)" },
    });

    // Mid-wait AbortSignal closes the panel cleanly
    const ac = new AbortController();
    const abortCtx = {
      hasUI: true,
      mode: "tui",
      ui: {
        custom: async (factory: (...args: unknown[]) => unknown) =>
          await new Promise((resolve) => {
            factory({ requestRender: () => {} }, ANSI_THEME, {}, resolve);
            ac.abort();
          }),
      },
    } as unknown as ExtensionContext;
    const aborted = await tool.execute(
      "tc-3",
      { questions: [{ question: "Wait?", options: [{ label: "A" }, { label: "B" }] }] },
      ac.signal,
      undefined,
      abortCtx,
    );
    expect(aborted.details.status).toBe("aborted");

    // Mid-wait session_shutdown closes the panel cleanly
    const shutdownCtx = {
      hasUI: true,
      mode: "tui",
      ui: {
        custom: async (factory: (...args: unknown[]) => unknown) =>
          await new Promise((resolve) => {
            factory({ requestRender: () => {} }, ANSI_THEME, {}, resolve);
            emit("session_shutdown");
          }),
      },
    } as unknown as ExtensionContext;
    const shutResult = await tool.execute(
      "tc-4",
      { questions: [{ question: "Wait?", options: [{ label: "A" }, { label: "B" }] }] },
      undefined,
      undefined,
      shutdownCtx,
    );
    expect(shutResult.details.status).toBe("aborted");

    // Mid-wait session_start and session_tree abort the active panel cleanly
    for (const lifecycleEvent of ["session_start", "session_tree"] as const) {
      const eventCtx = {
        hasUI: true,
        mode: "tui",
        ui: {
          custom: async (factory: (...args: unknown[]) => unknown) =>
            await new Promise((resolve) => {
              factory({ requestRender: () => {} }, ANSI_THEME, {}, resolve);
              emit(lifecycleEvent);
            }),
        },
      } as unknown as ExtensionContext;
      const res = await tool.execute(
        `tc-${lifecycleEvent}`,
        { questions: [{ question: "Wait?", options: [{ label: "A" }, { label: "B" }] }] },
        undefined,
        undefined,
        eventCtx,
      );
      expect(res.details.status).toBe("aborted");
    }

    // Stale-epoch submitted outcome (panel returns submitted after session_tree) is coerced to aborted
    const staleEpochCtx = {
      hasUI: true,
      mode: "tui",
      ui: {
        custom: async (factory: (...args: unknown[]) => unknown) => {
          factory({ requestRender: () => {} }, ANSI_THEME, {}, () => {});
          emit("session_tree");
          return {
            kind: "submitted",
            answers: [{ questionId: "q1", question: "Wait?", selectedOptionIds: ["opt1"], selectedLabels: ["A"] }],
          };
        },
      },
    } as unknown as ExtensionContext;
    const staleRes = await tool.execute(
      "tc-stale-epoch",
      { questions: [{ question: "Wait?", options: [{ label: "A" }, { label: "B" }] }] },
      undefined,
      undefined,
      staleEpochCtx,
    );
    expect(staleRes.details.status).toBe("aborted");

    // Pre-aborted AbortSignal skips ui.custom completely
    const preAborted = new AbortController();
    preAborted.abort();
    let customInvoked = false;
    const preAbortCtx = {
      hasUI: true,
      mode: "tui",
      ui: {
        custom: async () => {
          customInvoked = true;
          return { kind: "cancelled" };
        },
      },
    } as unknown as ExtensionContext;
    const preAbortRes = await tool.execute(
      "tc-pre-abort",
      { questions: [{ question: "Wait?", options: [{ label: "A" }, { label: "B" }] }] },
      preAborted.signal,
      undefined,
      preAbortCtx,
    );
    expect(customInvoked).toBe(false);
    expect(preAbortRes.details.status).toBe("aborted");
  });

  it("throws validation error on malformed tool arguments", async () => {
    const { tool } = setupExtension();
    const ctx = { hasUI: true, mode: "tui" } as unknown as ExtensionContext;
    await expect(tool.execute("tc-bad", { questions: [] }, undefined, undefined, ctx)).rejects.toThrow(
      /between 1 and 4 questions/i,
    );
  });
});

describe("ask_user blocked notification pairing", () => {
  const askParams = {
    title: "Pick DB",
    questions: [
      {
        id: "db",
        question: "Which database?",
        options: [{ label: "SQLite" }, { label: "Postgres" }],
      },
    ],
  };

  function setupNotifyExtension(emitImpl?: (channel: string, data: unknown) => void) {
    const bus = createEventBus();
    const received: Array<Record<string, unknown>> = [];
    bus.on("herdr:blocked", (data) => {
      received.push(data as Record<string, unknown>);
    });
    const emitSpy = vi.fn(emitImpl ?? ((channel: string, data: unknown) => bus.emit(channel, data)));

    let registeredTool: Record<string, unknown> | undefined;
    const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
    const pi = {
      events: { on: bus.on, emit: emitSpy },
      on(event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      registerTool(def: Record<string, unknown>) {
        registeredTool = def;
      },
    } as unknown as ExtensionAPI;

    registerAskUserExtension(pi);
    const tool = registeredTool as {
      execute: (
        id: string,
        params: unknown,
        signal: AbortSignal | undefined,
        onUpdate: unknown,
        ctx: ExtensionContext,
      ) => Promise<{ details: { status: string } }>;
    };

    const makeInteractiveCtx = (
      customImpl: (factory: (...args: unknown[]) => unknown, opts?: unknown) => unknown,
    ) =>
      ({
        hasUI: true,
        mode: "tui",
        ui: { custom: customImpl },
      }) as unknown as ExtensionContext;

    const emitLifecycle = async (event: string, ctx: ExtensionContext) => {
      for (const fn of handlers.get(event) ?? []) await fn({ reason: "reload" }, ctx);
    };

    return { bus, received, emitSpy, tool, makeInteractiveCtx, emitLifecycle };
  }

  it("emits one active true with label then active false on normal answer via shared event bus", async () => {
    const h = setupNotifyExtension();
    let capturedOpts: unknown;
    const ctx = h.makeInteractiveCtx((factory, opts) => {
      capturedOpts = opts;
      return new Promise((resolve) => {
        const panel = factory({ requestRender: () => {} }, ANSI_THEME, {}, resolve) as TeaAskUserPanel;
        panel.handleInput("2");
      });
    });

    const res = await h.tool.execute("nb-1", askParams, undefined, undefined, ctx);
    expect(res.details.status).toBe("submitted");
    expect(capturedOpts).toEqual({ blocked: { kind: "question", message: "Pick DB" } });
    expect(h.received).toHaveLength(2);
    expect(h.received[0]).toEqual({ active: true, label: "Pick DB" });
    expect(h.received[1]).toEqual({ active: false });
  });

  it("emits active false when custom rejects after open and nothing when factory never runs", async () => {
    const hOpen = setupNotifyExtension();
    const ctxOpen = hOpen.makeInteractiveCtx((factory) => {
      factory({ requestRender: () => {} }, ANSI_THEME, {}, () => {});
      return Promise.reject(new Error("ui crashed after open"));
    });
    await expect(hOpen.tool.execute("nb-2a", askParams, undefined, undefined, ctxOpen)).rejects.toThrow(
      "ui crashed after open",
    );
    expect(hOpen.received).toHaveLength(2);
    expect(hOpen.received[0]).toMatchObject({ active: true });
    expect(hOpen.received[1]).toEqual({ active: false });

    const hNever = setupNotifyExtension();
    const ctxNever = hNever.makeInteractiveCtx(() => Promise.reject(new Error("never mounted")));
    await expect(hNever.tool.execute("nb-2b", askParams, undefined, undefined, ctxNever)).rejects.toThrow(
      "never mounted",
    );
    expect(hNever.emitSpy).not.toHaveBeenCalled();
  });

  it("emits paired unblock on signal abort and on session_shutdown close", async () => {
    const hAbort = setupNotifyExtension();
    const controller = new AbortController();
    const ctxAbort = hAbort.makeInteractiveCtx((factory) => {
      return new Promise((resolve) => {
        factory({ requestRender: () => {} }, ANSI_THEME, {}, resolve);
      });
    });
    const pendingAbort = hAbort.tool.execute("nb-3a", askParams, controller.signal, undefined, ctxAbort);
    controller.abort();
    const resAbort = await pendingAbort;
    expect(resAbort.details.status).toBe("aborted");
    expect(hAbort.received).toHaveLength(2);
    expect(hAbort.received[0]).toMatchObject({ active: true });
    expect(hAbort.received[1]).toEqual({ active: false });

    const hShut = setupNotifyExtension();
    const ctxShut = hShut.makeInteractiveCtx((factory) => {
      return new Promise((resolve) => {
        factory({ requestRender: () => {} }, ANSI_THEME, {}, resolve);
      });
    });
    const pendingShut = hShut.tool.execute("nb-3b", askParams, undefined, undefined, ctxShut);
    await hShut.emitLifecycle("session_shutdown", ctxShut);
    const resShut = await pendingShut;
    expect(resShut.details.status).toBe("aborted");
    expect(hShut.received).toHaveLength(2);
    expect(hShut.received[0]).toMatchObject({ active: true });
    expect(hShut.received[1]).toEqual({ active: false });
  });

  it("preserves tool outcome and attempts unblocked release when bus emit throws", async () => {
    const h = setupNotifyExtension(() => {
      throw new Error("event bus down");
    });
    const ctx = h.makeInteractiveCtx((factory) => {
      return new Promise((resolve) => {
        const panel = factory({ requestRender: () => {} }, ANSI_THEME, {}, resolve) as TeaAskUserPanel;
        panel.handleInput("2");
      });
    });

    const res = await h.tool.execute("nb-4", askParams, undefined, undefined, ctx);
    expect(res.details.status).toBe("submitted");
    expect(h.emitSpy).toHaveBeenCalledTimes(2);
    expect(h.emitSpy.mock.calls[0]).toEqual(["herdr:blocked", expect.objectContaining({ active: true })]);
    expect(h.emitSpy.mock.calls[1]).toEqual(["herdr:blocked", { active: false }]);
  });

  it("emits no notifications outside interactive TUI or when signal is already aborted", async () => {
    const hHeadless = setupNotifyExtension();
    const headlessCtx = { hasUI: false, mode: "print", ui: {} } as unknown as ExtensionContext;
    const headlessRes = await hHeadless.tool.execute("nb-5a", askParams, undefined, undefined, headlessCtx);
    expect(headlessRes.details.status).toBe("ui_unavailable");
    expect(hHeadless.emitSpy).not.toHaveBeenCalled();

    const hPre = setupNotifyExtension();
    const c = new AbortController();
    c.abort();
    let customCalled = false;
    const ctxPre = hPre.makeInteractiveCtx(() => {
      customCalled = true;
      return Promise.resolve(null);
    });
    const preRes = await hPre.tool.execute("nb-5b", askParams, c.signal, undefined, ctxPre);
    expect(preRes.details.status).toBe("aborted");
    expect(customCalled).toBe(false);
    expect(hPre.emitSpy).not.toHaveBeenCalled();
  });

  it("fits footer action hints cleanly on narrow 52-col panes while preserving primary actions and Esc cancel", () => {
    const state = makeFixtureState();
    // Single-choice step
    const singleLines = renderAskUserPanel(state, 52, ANSI_THEME, true);
    expect(singleLines.every((l) => measureVisibleWidth(l) <= 52)).toBe(true);
    const singleFooter = stripTerminalSequences(singleLines.at(-2) ?? "");
    expect(singleFooter).toContain("Enter next");
    expect(singleFooter).toContain("Esc cancel");

    // Answer first question to advance to final multi-choice step
    state.handleInput("1");
    const multiLines = renderAskUserPanel(state, 52, ANSI_THEME, true);
    expect(multiLines.every((l) => measureVisibleWidth(l) <= 52)).toBe(true);
    const multiFooter = stripTerminalSequences(multiLines.at(-2) ?? "");
    expect(multiFooter).toContain("Space toggle");
    expect(multiFooter).toContain("Enter submit");
    expect(multiFooter).toContain("Esc cancel");
  });

  it("supports mouse wheel, question tab clicks, and left-click option/Other selection", () => {
    const req = makeFixtureState().request;
    let outcome: unknown = null;
    const panel = new TeaAskUserPanel(req, { requestRender: () => {} }, ANSI_THEME, (res) => {
      outcome = res;
    });

    const lines1 = panel.render(80).map(stripTerminalSequences);
    // Hovering option 2 moves › cursor immediately without activating; hovering tab 2 does not switch step
    const apiKeyRow1 = lines1.findIndex((l) => l.includes("API Key"));
    expect(apiKeyRow1).toBeGreaterThan(0);
    expect(panel.handleMouse({ type: "move", button: "none", x: 8, y: apiKeyRow1 })).toEqual({ handled: true, render: true });
    expect(panel.state.snapshot.cursorIndex).toBe(1);
    expect(panel.render(80).map(stripTerminalSequences)[apiKeyRow1]).toContain("›");
    const tab2XHover = lines1[1]!.indexOf("2 Extras");
    expect(panel.handleMouse({ type: "move", button: "none", x: tab2XHover + 1, y: 1 })).toEqual({ handled: true, render: true });
    expect(panel.state.snapshot.stepIndex).toBe(0);

    // Wheel moves cursor down from option 1 to option 2 ("Other…")
    expect(panel.handleMouse({ type: "wheel", wheelDelta: 1 })).toEqual({ handled: true });
    expect(panel.state.snapshot.cursorIndex).toBe(2);

    // Click tab 2 ("2 Extras") on row 1 to jump to multi-select question
    const tab2X = lines1[1]!.indexOf("2 Extras");
    expect(tab2X).toBeGreaterThan(0);
    expect(panel.handleMouse({ type: "click", button: "left", x: tab2X + 1, y: 1 })).toEqual({ handled: true });
    expect(panel.state.snapshot.stepIndex).toBe(1);

    // Click first multi-choice option ("Prompt Cache") -> toggles selection without closing
    const lines2 = panel.render(80).map(stripTerminalSequences);
    const cacheRow = lines2.findIndex((l) => l.includes("Prompt Cache"));
    expect(cacheRow).toBeGreaterThan(0);
    expect(panel.handleMouse({ type: "click", button: "left", x: 6, y: cacheRow })).toEqual({ handled: true });
    expect(panel.state.snapshot.multiSelected.has(0)).toBe(true);
    expect(outcome).toBeNull();

    // Click "Other…" row -> enters custom text input mode
    const otherRow = lines2.findIndex((l) => l.includes("Other…"));
    expect(otherRow).toBeGreaterThan(0);
    expect(panel.handleMouse({ type: "click", button: "left", x: 6, y: otherRow })).toEqual({ handled: true });
    expect(panel.state.snapshot.mode).toBe("text");

    // Click tab 1 ("1 Auth") -> switches back to single-select question; clicking "API Key" picks it
    const lines3 = panel.render(80).map(stripTerminalSequences);
    const tab1X = lines3[1]!.indexOf("1 Auth");
    expect(panel.handleMouse({ type: "click", button: "left", x: tab1X + 1, y: 1 })).toEqual({ handled: true });
    expect(panel.state.snapshot.stepIndex).toBe(0);
    const lines4 = panel.render(80).map(stripTerminalSequences);
    const apiKeyRow = lines4.findIndex((l) => l.includes("API Key"));
    expect(panel.handleMouse({ type: "click", button: "left", x: 6, y: apiKeyRow })).toEqual({ handled: true });
    expect(panel.state.snapshot.answers.get("auth")?.selectedLabels).toEqual(["API Key"]);
  });
});
