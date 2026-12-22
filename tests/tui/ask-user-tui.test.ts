import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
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
