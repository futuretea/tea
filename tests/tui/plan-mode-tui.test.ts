import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  BeforeAgentStartEvent,
  ExtensionAPI,
  ExtensionContext,
  ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import {
  PlanReviewPanelState,
  renderPlanReviewPanel,
  renderPlanSubmitResultLines,
} from "../../src/core/tui/plan-panel.js";
import {
  type FooterThemeAdapter,
  type FooterThemeColor,
  measureVisibleWidth,
  stripAnsi,
} from "../../src/core/tui-footer.js";
import { registerTeaBuiltinExtensions } from "../../src/extensions/index.js";
import { TeaPlanReviewPanel } from "../../src/extensions/plan/plan-panel-host.js";
import {
  PLAN_NOTICE_MESSAGE_TYPE,
  PLAN_STATE_ENTRY_TYPE,
  PLAN_STATUS_KEY,
  isEffectiveSessionReadonly,
  readSessionPlanState,
} from "../../src/extensions/plan/plan-state.js";
import { loadSubagentRuntimeContext, prepareSubagentRequest } from "../../src/extensions/subagent/subagent-request.js";
import { renderInVirtualTerminal } from "./virtual-terminal.js";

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

describe("Plan review inline panel state & rendering", () => {
  it("renders scrollable review/view panels with zero wrapped rows at 60/80/120 cols and sanitizes ANSI/OSC/bidi", async () => {
    const body = [
      "# Implementation Plan",
      "",
      ...Array.from({ length: 24 }, (_, i) => `- Step ${i + 1}: verify module boundary & invariants cleanly`),
      "Dirty line \x1b]52;c;YWJj\x07\x1b[31mred\x1b[0m\u202espoof",
    ].join("\n");

    const state = new PlanReviewPanelState({
      title: "Plan Review",
      planPath: "/tmp/tea/plans/plan-1234/plan.md",
      content: body,
      mode: "review",
      revision: 2,
      summary: "Refactor auth boundary safely",
    });

    for (const cols of [60, 80, 120]) {
      const lines = renderPlanReviewPanel(state, cols, ANSI_THEME);
      expect(lines.length).toBeGreaterThan(4);
      expect(lines.every((l) => measureVisibleWidth(l) <= cols)).toBe(true);
      const vt = await renderInVirtualTerminal(lines, { cols, rows: lines.length + 2 });
      expect(vt.wrappedRows).toEqual([]);
      const plain = vt.rows.join("\n");
      expect(plain).toContain("Plan Review");
      expect(plain).toContain("rev 2");
      expect(plain).toContain("approve");
      expect(plain).toContain("revise");
      expect(plain).toContain("Esc");
      expect(plain).toContain("close");
      if (cols >= 80) expect(plain).toContain("Shift+Tab");
      expect(plain).not.toContain("YWJj");
    }

    // Scrolling updates viewport and clamps cleanly
    expect(state.snapshot.maxScroll).toBeGreaterThan(0);
    state.handleInput("\x1b[6~"); // PageDown
    expect(state.snapshot.scrollOffset).toBeGreaterThan(0);
    state.handleInput("G"); // End -> reaches Dirty line (sanitized)
    const bottomPlain = renderPlanReviewPanel(state, 90, ANSI_THEME).map(stripAnsi).join("\n");
    expect(bottomPlain).toContain("Dirty line");
    expect(bottomPlain).not.toContain("YWJj");
    expect(bottomPlain).not.toContain("\u202e");

    // Actions in review mode vs view mode
    expect(state.handleInput("y")).toEqual({ kind: "approve" });
    expect(state.handleInput("\r")).toEqual({ kind: "approve" });
    expect(state.handleInput("r")).toEqual({ kind: "revise" });
    expect(state.handleInput("e")).toEqual({ kind: "export" });
    expect(state.handleInput("\x1b")).toEqual({ kind: "close" });

    const viewState = new PlanReviewPanelState({
      title: "Approved Plan",
      planPath: "/tmp/tea/plans/plan-1234/plan.md",
      content: "# Done\n",
      mode: "view",
      revision: 2,
    });
    expect(viewState.handleInput("y")).toBeNull();
    expect(viewState.handleInput("r")).toBeNull();
    expect(viewState.handleInput("e")).toEqual({ kind: "export" });
    expect(viewState.handleInput("q")).toEqual({ kind: "close" });

    // plan_submit result card renders cleanly without overflow
    const card = renderPlanSubmitResultLines(
      { planId: "plan-1234", revision: 2, summary: "Refactor auth boundary", lineCount: 27 },
      "submitted",
      80,
      ANSI_THEME,
      1,
    );
    expect(card.every((l) => measureVisibleWidth(l) <= 80)).toBe(true);
    expect(card.map(stripAnsi).join("\n")).toContain("rev 2");
  });

  it("caches wrapped plan body lines across scrolling and invalidates on width change or TeaPlanReviewPanel.invalidate()", () => {
    const body = Array.from({ length: 120 }, (_, i) => `- Step ${i + 1}: verify cache invalidation across scroll events`).join("\n");
    let fgCalls = 0;
    const countingTheme: FooterThemeAdapter = {
      fg(color, text) {
        fgCalls += 1;
        return ANSI_THEME.fg(color, text);
      },
      bold: ANSI_THEME.bold,
    };
    const panel = new TeaPlanReviewPanel(
      {
        title: "Plan Review",
        planPath: "/tmp/tea/plans/p-cache/plan.md",
        content: body,
        mode: "review",
        revision: 1,
      },
      { requestRender() {}, terminal: { rows: 36 } },
      countingTheme,
      () => {},
    );

    const first = panel.render(80);
    const callsOnFirst = fgCalls;
    expect(callsOnFirst).toBeGreaterThan(100);

    // Scrolling reuses the cached wrapped body instead of re-wrapping & re-styling all 120 lines
    panel.handleInput("j");
    const callsBeforeScroll = fgCalls;
    const second = panel.render(80);
    const callsOnScroll = fgCalls - callsBeforeScroll;
    expect(callsOnScroll).toBeLessThan(40);
    expect(second.map(stripAnsi).join("\n")).toContain("Step 2:");

    // Explicit invalidate() and width change both rebuild the wrapped lines cleanly
    const callsBeforeInv = fgCalls;
    panel.invalidate();
    panel.render(80);
    expect(fgCalls - callsBeforeInv).toBeGreaterThan(100);

    const callsBeforeResize = fgCalls;
    const narrow = panel.render(52);
    expect(fgCalls - callsBeforeResize).toBeGreaterThan(100);
    expect(narrow.every((l) => measureVisibleWidth(l) <= 52)).toBe(true);
    expect(first.length).toBeGreaterThan(0);
  });

  it("scales viewport height with terminal rows, toggles compact/tall via Shift+Tab, and scales PageDown step", () => {
    const body = Array.from({ length: 120 }, (_, i) => `- Step ${i + 1}: verify adaptive viewport sizing`).join("\n");
    const panel = new TeaPlanReviewPanel(
      {
        title: "Plan Review",
        planPath: "/tmp/tea/plans/p-size/plan.md",
        content: body,
        mode: "review",
        revision: 1,
        summary: "Adaptive height plan",
      },
      { requestRender() {}, terminal: { rows: 56 } },
      ANSI_THEME,
      () => {},
    );

    // Tall terminal defaults to expanded viewport (well above the old 16-row cap, while leaving outer dock headroom)
    const expandedLines = panel.render(100);
    expect(expandedLines.length).toBe(48); // 56 - 8 reserved outer rows
    expect(expandedLines.map(stripAnsi).join("\n")).toContain("Shift+Tab");
    expect(expandedLines.map(stripAnsi).join("\n")).toContain("compact");
    expect(expandedLines.map(stripAnsi).join("\n")).toContain("Step 41:");

    // At 80 cols, hints adapt cleanly so Shift+Tab and Esc close are both preserved without mid-word clipping
    const plain80 = panel.render(80).map(stripAnsi).join("\n");
    expect(plain80).toContain("approve");
    expect(plain80).toContain("Shift+Tab");
    expect(plain80).toContain("compact");
    expect(plain80).toContain("Esc");
    expect(plain80).toContain("close");

    // PageDown steps by viewportRows - 1 (= 40), not hardcoded 8
    panel.handleInput("\x1b[6~");
    expect(panel.state.snapshot.scrollOffset).toBe(40);

    // Shift+Tab toggles to compact height, PageDown/PageUp step scales to compact viewport,
    // and scrolling to bottom in compact mode clamps cleanly when expanding back
    panel.handleInput("\x1b[Z");
    expect(panel.state.snapshot.sizeMode).toBe("compact");
    const compactLines = panel.render(100);
    expect(compactLines.length).toBeLessThan(expandedLines.length);
    expect(compactLines.map(stripAnsi).join("\n")).toContain("tall");

    panel.handleInput("g");
    panel.handleInput("\x1b[6~");
    expect(panel.state.snapshot.scrollOffset).toBe(17); // compact viewportRows (18) - 1
    panel.handleInput("G");
    const compactMaxScroll = panel.state.snapshot.maxScroll;
    expect(panel.state.snapshot.scrollOffset).toBe(compactMaxScroll);

    panel.handleInput("\x1b[Z");
    expect(panel.state.snapshot.sizeMode).toBe("expanded");
    expect(panel.render(100).length).toBe(48);
    expect(panel.state.snapshot.scrollOffset).toBe(panel.state.snapshot.maxScroll);
    expect(panel.state.snapshot.scrollOffset).toBeLessThan(compactMaxScroll);

    // Short & ultra-small terminals never overflow terminalRows and preserve approve + Esc hints
    for (const rows of [2, 6, 8, 10, 24]) {
      const tinyState = new PlanReviewPanelState({
        title: "Plan Review",
        planPath: "/tmp/tea/plans/p-small/plan.md",
        content: body,
        mode: "review",
        revision: 1,
        summary: "Tight terminal summary",
      });
      const tinyLines = renderPlanReviewPanel(tinyState, 80, ANSI_THEME, { terminalRows: rows });
      expect(tinyLines.length).toBeLessThanOrEqual(rows);
      expect(tinyLines.length).toBeGreaterThanOrEqual(1);
      const tinyPlain = tinyLines.map(stripAnsi).join("\n");
      expect(tinyPlain).toContain("approve");
      expect(tinyPlain).toContain("Esc");
    }

    // Invalid terminalRows values fall back safely, and tui.terminal.rows=0 falls through instead of overriding stdout
    for (const invalidRows of [0, -5, Number.NaN, undefined]) {
      const fallbackState = new PlanReviewPanelState({
        title: "Plan Review",
        planPath: "/tmp/tea/plans/p-fallback/plan.md",
        content: body,
        mode: "review",
        revision: 1,
      });
      const fallbackLines = renderPlanReviewPanel(fallbackState, 80, ANSI_THEME, { terminalRows: invalidRows });
      expect(fallbackLines.length).toBe(28); // DEFAULT_FALLBACK_TERMINAL_ROWS (36) - 8
    }

    const zeroTuiPanel = new TeaPlanReviewPanel(
      {
        title: "Plan Review",
        planPath: "/tmp/tea/plans/p-zero/plan.md",
        content: body,
        mode: "review",
        revision: 1,
      },
      { requestRender() {}, terminal: { rows: 0 } },
      ANSI_THEME,
      () => {},
    );
    const origStdoutRowsDesc = Object.getOwnPropertyDescriptor(process.stdout, "rows");
    Object.defineProperty(process.stdout, "rows", { value: 24, configurable: true, writable: true });
    try {
      expect(zeroTuiPanel.render(80).length).toBe(18);
    } finally {
      if (origStdoutRowsDesc) Object.defineProperty(process.stdout, "rows", origStdoutRowsDesc);
      else delete (process.stdout as { rows?: number }).rows;
    }

    // Short plan stays compact and omits resize/scroll hints
    const shortState = new PlanReviewPanelState({
      title: "Plan Review",
      planPath: "/tmp/tea/plans/p-short/plan.md",
      content: "# Short\n- One\n- Two",
      mode: "review",
      revision: 1,
    });
    const shortLines = renderPlanReviewPanel(shortState, 80, ANSI_THEME, { terminalRows: 56 });
    expect(shortLines.length).toBe(9);
    expect(shortLines.map(stripAnsi).join("\n")).not.toContain("Shift+Tab");
  });
});

interface PlanHarness {
  handlers: Map<string, Array<(e: unknown, ctx: ExtensionContext) => unknown>>;
  commands: Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>;
  tools: Map<string, { execute: (...args: unknown[]) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean; details?: unknown }> }>;
  branchEntries: Array<Record<string, unknown>>;
  sentUserMessages: Array<{ content: unknown; options?: unknown }>;
  notifications: Array<{ message: string; level?: string }>;
  statuses: Map<string, string>;
  customCalls: Array<{ panel: TeaPlanReviewPanel; options: unknown }>;
  makeCtx(
    cwd: string,
    opts?: {
      hasUI?: boolean;
      inputReply?: string | undefined;
      onCustom?: (panel: TeaPlanReviewPanel, options: unknown, done: (v: unknown) => void) => void;
    },
  ): ExtensionContext;
  emit(eventName: string, event: unknown, ctx: ExtensionContext): Promise<unknown[]>;
}

function createPlanHarness(env: NodeJS.ProcessEnv): PlanHarness {
  const handlers = new Map<string, Array<(e: unknown, ctx: ExtensionContext) => unknown>>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
  const tools = new Map<
    string,
    { execute: (...args: unknown[]) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean; details?: unknown }> }
  >();
  let branchEntries: Array<Record<string, unknown>> = [];
  const sentUserMessages: Array<{ content: unknown; options?: unknown }> = [];
  const notifications: Array<{ message: string; level?: string }> = [];
  const statuses = new Map<string, string>();
  const customCalls: Array<{ panel: TeaPlanReviewPanel; options: unknown }> = [];

  const pi = {
    on(event: string, handler: (e: unknown, ctx: ExtensionContext) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerCommand(name: string, spec: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
      commands.set(name, spec);
    },
    registerTool(tool: { name: string; execute: (...args: unknown[]) => Promise<never> }) {
      tools.set(tool.name, tool);
    },
    registerToolRenderer() {},
    registerMarkdownTransformer() {},
    registerEntryRenderer() {},
    registerMessageRenderer() {},
    registerShortcut() {},
    getAllTools: () => [],
    appendEntry(customType: string, data?: unknown) {
      branchEntries.push({ type: "custom", customType, data });
    },
    sendUserMessage(content: unknown, options?: unknown) {
      sentUserMessages.push({ content, options });
    },
  } as unknown as ExtensionAPI;

  registerTeaBuiltinExtensions(pi, env);

  const harness: PlanHarness = {
    handlers,
    commands,
    tools,
    get branchEntries() {
      return branchEntries;
    },
    set branchEntries(next) {
      branchEntries = next;
    },
    sentUserMessages,
    notifications,
    statuses,
    customCalls,
    makeCtx(cwd, opts = {}) {
      const hasUI = opts.hasUI ?? true;
      return {
        cwd,
        hasUI,
        mode: hasUI ? "tui" : "print",
        isIdle: () => true,
        hasPendingMessages: () => false,
        sessionManager: {
          getBranch: () => branchEntries,
          getEntries: () => branchEntries,
          buildContextEntries: () => branchEntries,
        },
        ui: {
          notify(message: string, level?: string) {
            notifications.push({ message, level });
          },
          setStatus(key: string, text: string | undefined) {
            if (text === undefined) statuses.delete(key);
            else statuses.set(key, text);
          },
          setWidget() {},
          setHeader() {},
          setFooter() {},
          setEditorComponent() {},
          setWorkingMessage() {},
          async input() {
            return opts.inputReply;
          },
          async custom(factory: (tui: unknown, theme: unknown, kb: unknown, done: (v: unknown) => void) => TeaPlanReviewPanel, options?: unknown) {
            return await new Promise((resolve) => {
              const panel = factory({ requestRender() {} }, ANSI_THEME, {}, resolve);
              customCalls.push({ panel, options });
              opts.onCustom?.(panel, options, resolve);
            });
          },
        },
      } as unknown as ExtensionContext;
    },
    async emit(eventName, event, ctx) {
      const out: unknown[] = [];
      for (const h of handlers.get(eventName) ?? []) {
        out.push(await h(event, ctx));
      }
      return out;
    },
  };
  return harness;
}

describe("Tea built-in /plan lifecycle, inline review panel, and prompt-cache stability", () => {
  it("runs full planning -> submit -> revise -> submit -> approve -> executing flow without mutating systemPrompt", async () => {
    const teaHome = makeTempDir("tea-plan-life-home-");
    const repo = makeTempDir("tea-plan-life-repo-");
    const env = { ...process.env, TEA_HOME: teaHome };
    const h = createPlanHarness(env);

    let panelAction: "r" | "y" = "r";
    const ctx = h.makeCtx(repo, {
      hasUI: true,
      inputReply: "Add rollback steps",
      onCustom: (panel) => {
        panel.handleInput(panelAction);
      },
    });
    await h.emit("session_start", { type: "session_start" }, ctx);

    // 1. Enter Plan Mode via /plan <prompt>
    await h.commands.get("plan")!.handler("design auth boundary", ctx);
    const planningState = readSessionPlanState(ctx);
    expect(planningState.phase).toBe("planning");
    expect(planningState.planId).toBeTruthy();
    expect(h.statuses.get(PLAN_STATUS_KEY)).toBe("[PLAN]");
    expect(h.sentUserMessages.at(-1)?.content).toBe("design auth boundary");

    // 2. before_agent_start emits append-only tail notice once and NEVER returns systemPrompt
    const makeBas = (messageType: "user" | "custom", prompt: string) =>
      ({
        type: "before_agent_start",
        messageType,
        prompt,
        systemPrompt: "BASE",
        systemPromptOptions: { cwd: repo, contextFiles: [], skills: [] },
      }) as unknown as BeforeAgentStartEvent;

    const bas1 = (await h.emit("before_agent_start", makeBas("user", "design auth boundary"), ctx)).filter(Boolean) as Array<{
      systemPrompt?: unknown;
      message?: { customType?: string; display?: boolean; content?: string; details?: unknown };
    }>;
    expect(bas1.every((r) => r.systemPrompt === undefined)).toBe(true);
    const planMsg1 = bas1.find((r) => r.message?.customType === PLAN_NOTICE_MESSAGE_TYPE)?.message;
    expect(planMsg1?.display).toBe(false);
    expect(planMsg1?.content).toContain(planningState.planId!);
    expect(planMsg1?.content).toContain("single deliverable slice");
    expect(planMsg1?.content).toContain("read-only subagent");
    h.branchEntries.push({ type: "custom_message", customType: PLAN_NOTICE_MESSAGE_TYPE, details: planMsg1?.details });

    // Consecutive turn in same planning phase does not duplicate notice
    const bas2 = (await h.emit("before_agent_start", makeBas("user", "continue"), ctx)).filter(Boolean) as Array<{
      message?: { customType?: string };
    }>;
    expect(bas2.some((r) => r.message?.customType === PLAN_NOTICE_MESSAGE_TYPE)).toBe(false);

    // 3. Repo write is blocked; managed plan.md write is allowed
    const repoBlock = (await h.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "w-repo", toolName: "write", input: { path: "src/auth.ts", content: "x" } } as ToolCallEvent,
      ctx,
    )).find(Boolean) as { block?: boolean; terminate?: boolean; reason?: string };
    expect(repoBlock?.block).toBe(true);
    expect(repoBlock?.terminate).toBe(true);
    expect(repoBlock?.reason).toContain("[guard-plan-readonly]");

    const planPath = join(teaHome, "plans", planningState.planId!, "plan.md");
    const planAllow = (await h.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "w-plan", toolName: "write", input: { path: planPath, content: "# Plan v1\n" } } as ToolCallEvent,
      ctx,
    )).find(Boolean);
    expect(planAllow).toBeUndefined();
    writeFileSync(planPath, "# Auth Plan v1\n\n- Step 1\n", "utf8");

    // 4. plan_submit transitions to reviewing; messageType="custom" does NOT revert reviewing->planning
    const planSubmitTool = h.tools.get("plan_submit")! as unknown as {
      execute: (...args: unknown[]) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean; details?: unknown }>;
      renderCall: (args: unknown, theme: FooterThemeAdapter, ctx: { state: Record<string, unknown>; outputPad: number }) => { render(w: number): string[] };
      renderResult: (
        result: { content: Array<{ type: string; text: string }>; details?: unknown },
        opts: { expanded: boolean; isPartial: boolean },
        theme: FooterThemeAdapter,
        ctx: { state: Record<string, unknown>; outputPad: number },
      ) => { render(w: number): string[] };
    };
    const sub1 = await planSubmitTool.execute("call-1", { summary: "Auth v1" }, undefined, undefined, ctx);
    expect(sub1.isError).toBeUndefined();
    expect(readSessionPlanState(ctx).phase).toBe("reviewing");
    expect(h.statuses.get(PLAN_STATUS_KEY)).toBe("[PLAN:REVIEW]");

    // plan_submit suppresses pending call header once renderResult renders (no duplicate Submitting/Plan ready stack)
    const submitRenderState: Record<string, unknown> = {};
    const pendingSubmit = planSubmitTool.renderCall({ summary: "Auth v1" }, ANSI_THEME, { state: submitRenderState, outputPad: 1 });
    expect(pendingSubmit.render(80).map(stripAnsi).join("\n")).toContain("Submitting plan");
    const settledSubmitCall = planSubmitTool.renderCall({ summary: "Auth v1" }, ANSI_THEME, { state: submitRenderState, outputPad: 1 });
    const settledSubmitRes = planSubmitTool.renderResult(sub1, { expanded: false, isPartial: false }, ANSI_THEME, { state: submitRenderState, outputPad: 1 });
    expect(settledSubmitCall.render(80)).toEqual([]);
    expect(pendingSubmit.render(80)).toEqual([]); // cache key updates when shared state flips
    expect(settledSubmitRes.render(80).map(stripAnsi).join("\n")).toContain("Plan ready · rev 1");

    await h.emit("before_agent_start", makeBas("custom", "bg subagent finished"), ctx);
    expect(readSessionPlanState(ctx).phase).toBe("reviewing");

    // In reviewing phase even plan.md write is blocked
    const reviewingBlock = (await h.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "w-plan-rev", toolName: "write", input: { path: planPath, content: "x" } } as ToolCallEvent,
      ctx,
    )).find(Boolean) as { block?: boolean; reason?: string };
    expect(reviewingBlock?.block).toBe(true);
    expect(reviewingBlock?.reason).toContain("[guard-plan-readonly]");

    // 5. agent_settled opens inline TeaPlanReviewPanel -> press 'r' -> revises back to planning
    panelAction = "r";
    await h.emit("agent_settled", { type: "agent_settled", aborted: false }, ctx);
    expect(h.customCalls).toHaveLength(1);
    expect(h.customCalls[0]!.panel).toBeInstanceOf(TeaPlanReviewPanel);
    expect(h.customCalls[0]!.panel.capturesViewportInput).toBe(true);
    expect((h.customCalls[0]!.options as { overlay?: unknown; blocked?: { kind?: string } })?.overlay).toBeUndefined();
    expect((h.customCalls[0]!.options as { blocked?: { kind?: string } })?.blocked?.kind).toBe("question");
    expect(readSessionPlanState(ctx).phase).toBe("planning");
    expect(h.sentUserMessages.at(-1)?.content).toBe("Add rollback steps");

    // 6. Submit v2 and approve via 'y' -> executing unlocks repo writes & injects approved plan snapshot
    writeFileSync(planPath, "# Auth Plan v2\n\n- Step 1\n- Rollback step\n", "utf8");
    await h.tools.get("plan_submit")!.execute("call-2", { summary: "Auth v2" }, undefined, undefined, ctx);
    panelAction = "y";
    await h.emit("agent_settled", { type: "agent_settled", aborted: false }, ctx);
    expect(readSessionPlanState(ctx).phase).toBe("executing");
    expect(h.statuses.get(PLAN_STATUS_KEY)).toBeUndefined();

    const basExec = (await h.emit("before_agent_start", makeBas("user", "proceed"), ctx)).filter(Boolean) as Array<{
      message?: { customType?: string; content?: string };
    }>;
    const execNotice = basExec.find((r) => r.message?.customType === PLAN_NOTICE_MESSAGE_TYPE)?.message;
    expect(execNotice?.content).toContain("Rollback step");
    expect(execNotice?.content).toContain("review/verification steps");

    const repoUnlock = (await h.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "w-repo-ok", toolName: "write", input: { path: "src/auth.ts", content: "ok" } } as ToolCallEvent,
      ctx,
    )).find(Boolean);
    expect(repoUnlock).toBeUndefined();
  });

  it("restores branch phase on session_tree, honors bundledExtensions.plan=false, enforces export guardrails, and cancels stale panels", async () => {
    const teaHome = makeTempDir("tea-plan-edge-home-");
    const repo = makeTempDir("tea-plan-edge-repo-");
    const env = { ...process.env, TEA_HOME: teaHome };
    const h = createPlanHarness(env);

    // 1. Branch switch restores exact phase
    const pendingDoneRef: { current: ((v: unknown) => void) | null } = { current: null };
    const ctx = h.makeCtx(repo, {
      hasUI: true,
      inputReply: "docs/exported-plan.md",
      onCustom: (_panel, _opts, done) => {
        pendingDoneRef.current = done;
      },
    });
    await h.emit("session_start", { type: "session_start" }, ctx);
    await h.commands.get("plan")!.handler("start", ctx);
    const planBranch = [...h.branchEntries];
    const planId = readSessionPlanState(ctx).planId!;
    const planPath = join(teaHome, "plans", planId, "plan.md");
    writeFileSync(planPath, "# Exportable Plan\n", "utf8");

    // Switch to idle branch -> writes unlocked
    h.branchEntries = [];
    await h.emit("session_tree", { type: "session_tree" }, ctx);
    expect(readSessionPlanState(ctx).phase).toBe("idle");
    expect(isEffectiveSessionReadonly(ctx, env)).toBe(false);

    // Switch back to planning branch -> read-only restored
    h.branchEntries = [...planBranch];
    await h.emit("session_tree", { type: "session_tree" }, ctx);
    expect(readSessionPlanState(ctx).phase).toBe("planning");
    expect(isEffectiveSessionReadonly(ctx, env)).toBe(true);

    // 2. /plan export enforces /readonly, protectedPaths, symlink refusal, and atomic write
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({ guardrails: { protectedPaths: [".env"] } }),
      "utf8",
    );
    await h.commands.get("readonly")!.handler("on", ctx);
    await h.commands.get("plan")!.handler("export docs/plan.md", ctx);
    expect(h.notifications.at(-1)?.message).toContain("[guard-readonly]");
    await h.commands.get("readonly")!.handler("off", ctx);

    await h.commands.get("plan")!.handler("export .env", ctx);
    expect(existsSync(join(repo, ".env"))).toBe(false);
    expect(h.notifications.at(-1)?.level).toBe("warning");
    expect(h.notifications.at(-1)?.message).toMatch(/protected/i);

    // /plan export refuses to overwrite workflow state files (run.json)
    const wfRunDir = join(repo, ".tea-workflow", "runs", "r1");
    mkdirSync(wfRunDir, { recursive: true });
    const wfRunJson = join(wfRunDir, "run.json");
    writeFileSync(wfRunJson, JSON.stringify({ schema: "twl.run.v1", run_id: "r1" }), "utf8");
    await h.commands.get("plan")!.handler("export .tea-workflow/runs/r1/run.json", ctx);
    expect(h.notifications.at(-1)?.level).toBe("warning");
    expect(h.notifications.at(-1)?.message).toMatch(/workflow/i);
    expect(JSON.parse(readFileSync(wfRunJson, "utf8")).run_id).toBe("r1");

    const linkDest = join(repo, "plan-link.md");
    symlinkSync(join(repo, "target.md"), linkDest);
    await h.commands.get("plan")!.handler(`export ${linkDest}`, ctx);
    expect(h.notifications.at(-1)?.message).toContain("symlink");

    // Prompted export (no explicit path) succeeds
    await h.commands.get("plan")!.handler("export", ctx);
    expect(readFileSync(join(repo, "docs/exported-plan.md"), "utf8")).toBe("# Exportable Plan\n");

    // 3. Stale panel epoch cancellation: session_tree while panel open ignores late approve
    await h.tools.get("plan_submit")!.execute("call-stale", { summary: "Stale test" }, undefined, undefined, ctx);
    const reviewEntries = [...h.branchEntries];
    const settledPromise = h.emit("agent_settled", { type: "agent_settled", aborted: false }, ctx);
    for (let i = 0; i < 8 && !pendingDoneRef.current; i += 1) {
      await Promise.resolve();
    }
    expect(pendingDoneRef.current).not.toBeNull();
    // Simulate branch switch while panel is open -> forces close & increments sessionEpoch
    h.branchEntries = [...reviewEntries];
    await h.emit("session_tree", { type: "session_tree" }, ctx);
    pendingDoneRef.current?.({ kind: "approve" });
    await settledPromise;
    expect(readSessionPlanState(ctx).phase).toBe("reviewing");

    // 4. prepareSubagentRequest propagates strict planMode (allowPlanFileWrite: false) while planning/reviewing
    const runtimeCtx = loadSubagentRuntimeContext(repo, env);
    const subReq = prepareSubagentRequest({
      task: { prompt: "audit code" },
      mode: "configured",
      teaHome: runtimeCtx.teaHome,
      effective: runtimeCtx.effective,
      mounted: runtimeCtx.mounted,
      readonlyModeEnabled: true,
      ctx,
    });
    expect(subReq.ok).toBe(true);
    if (subReq.ok) {
      expect(subReq.request.planMode).toEqual({ active: true, allowPlanFileWrite: false, teaHome });
    }

    // 5. /plan start <prompt> strips leading 'start'; extra args on zero-arg subcommand warn without starting a plan
    await h.commands.get("plan")!.handler("exit extra", ctx);
    expect(readSessionPlanState(ctx).phase).toBe("reviewing");
    expect(h.notifications.at(-1)?.message).toContain("Usage: /plan exit");

    await h.commands.get("plan")!.handler("start design api", ctx);
    expect(readSessionPlanState(ctx).phase).toBe("planning");
    expect(h.sentUserMessages.at(-1)).toEqual({ content: "design api", options: { deliverAs: "followUp" } });

    // /plan /skill:<name> enables expandPromptTemplates so Pi's input guard + skill expansion run;
    // other slash-prefixed text does NOT dispatch arbitrary commands.
    await h.commands.get("plan")!.handler("/skill:plan-mode design api", ctx);
    expect(h.sentUserMessages.at(-1)).toEqual({
      content: "/skill:plan-mode design api",
      options: { deliverAs: "followUp", expandPromptTemplates: true },
    });
    await h.commands.get("plan")!.handler("/readonly off", ctx);
    expect(h.sentUserMessages.at(-1)).toEqual({
      content: "/readonly off",
      options: { deliverAs: "followUp" },
    });

    // 5b. User message during reviewing transitions reviewing -> planning and clears armed pendingReview;
    //     session_compact with emptied context causes next before_agent_start to re-emit tea-plan-notice
    h.branchEntries = [...planBranch];
    await h.emit("session_tree", { type: "session_tree" }, ctx);
    expect(readSessionPlanState(ctx).phase).toBe("planning");
    const armedSub = await h.tools.get("plan_submit")!.execute("call-rev-check", { summary: "Rev check" }, undefined, undefined, ctx);
    expect(armedSub.isError).toBeUndefined();
    expect(readSessionPlanState(ctx).phase).toBe("reviewing");
    const customCountBeforeUserRevise = h.customCalls.length;
    const makeEdgeBas = (prompt: string) =>
      ({
        type: "before_agent_start",
        messageType: "user",
        prompt,
        systemPrompt: "BASE",
        systemPromptOptions: { cwd: repo, contextFiles: [], skills: [] },
      }) as unknown as BeforeAgentStartEvent;
    const basUserRevise = (await h.emit("before_agent_start", makeEdgeBas("Please revise section 2"), ctx)).filter(Boolean) as Array<{
      message?: { customType?: string; details?: unknown };
    }>;
    expect(readSessionPlanState(ctx).phase).toBe("planning");
    const reviseNotice = basUserRevise.find((r) => r.message?.customType === PLAN_NOTICE_MESSAGE_TYPE)?.message;
    expect(reviseNotice).toBeDefined();
    await h.emit("agent_settled", { type: "agent_settled", aborted: false }, ctx);
    expect(h.customCalls.length).toBe(customCountBeforeUserRevise);

    // Compacting away prior tea-plan-notice entries re-emits notice on next before_agent_start
    const planStateOnly = h.branchEntries.filter((e) => e.customType !== PLAN_NOTICE_MESSAGE_TYPE);
    h.branchEntries = planStateOnly;
    await h.emit("session_compact", { type: "session_compact" }, ctx);
    const basAfterCompact = (await h.emit("before_agent_start", makeEdgeBas("continue after compact"), ctx)).filter(Boolean) as Array<{
      message?: { customType?: string };
    }>;
    expect(basAfterCompact.some((r) => r.message?.customType === PLAN_NOTICE_MESSAGE_TYPE)).toBe(true);

    // 6. bundledExtensions.plan: false disables /plan, plan_submit, and plan readonly even on a branch with tea-plan-state
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({ bundledExtensions: { plan: false } }),
      "utf8",
    );
    const disabledSubmit = await h.tools.get("plan_submit")!.execute("call-dis", {}, undefined, undefined, ctx);
    expect(disabledSubmit.isError).toBe(true);
    expect(isEffectiveSessionReadonly(ctx, env)).toBe(false);
    const disabledWrite = (await h.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "w-dis", toolName: "write", input: { path: "src/ok.ts", content: "ok" } } as ToolCallEvent,
      ctx,
    )).find(Boolean);
    expect(disabledWrite).toBeUndefined();
    expect(h.branchEntries.some((e) => e.customType === PLAN_STATE_ENTRY_TYPE)).toBe(true);
  });

  it("toggles plan panel height between expanded and compact on header or footer Shift+Tab click", () => {
    const content = Array.from({ length: 80 }, (_, i) => `Line ${i + 1}: plan detail`).join("\n");
    const panel = new TeaPlanReviewPanel(
      { title: "Implementation Plan", planPath: "/tmp/plan.md", content, mode: "review", revision: 1 },
      { requestRender: () => {}, terminal: { rows: 56 } },
      ANSI_THEME,
      () => {},
    );

    const expandedLines = panel.render(90).map(stripAnsi);
    expect(panel.state.snapshot.sizeMode).toBe("expanded");
    const footerIdx = expandedLines.length - 2;
    const toggleX = expandedLines[footerIdx]!.indexOf("Shift+Tab");
    expect(toggleX).toBeGreaterThan(0);

    // Click footer Shift+Tab compact -> collapses to compact
    expect(panel.handleMouse({ type: "click", button: "left", x: toggleX + 2, y: footerIdx })).toEqual({ handled: true });
    expect(panel.state.snapshot.sizeMode).toBe("compact");
    const compactLines = panel.render(90).map(stripAnsi);
    expect(compactLines.length).toBeLessThan(expandedLines.length);

    // Click header divider (row 0) -> expands back to tall
    expect(panel.handleMouse({ type: "click", button: "left", x: 10, y: 0 })).toEqual({ handled: true });
    expect(panel.state.snapshot.sizeMode).toBe("expanded");
  });

  it("treats /plan help, -h, and --help as read-only usage inquiries without mutating active plan state or sending LLM turns", async () => {
    const root = makeTempDir("tea-plan-help-");
    const teaHome = join(root, "tea-home");
    const cwd = join(root, "repo");
    mkdirSync(teaHome, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    const env = { TEA_HOME: teaHome };
    const h = createPlanHarness(env);
    const ctx = h.makeCtx(cwd);

    // 1. Idle state: help/-h/--help notify usage without creating state or sending user messages
    for (const token of ["help", "-h", "--help", "HELP"]) {
      await h.commands.get("plan")!.handler(token, ctx);
    }
    expect(h.branchEntries.filter((e) => e.customType === PLAN_STATE_ENTRY_TYPE)).toHaveLength(0);
    expect(h.sentUserMessages).toHaveLength(0);
    expect(h.notifications.filter((n) => n.level === "info" && n.message.includes("Usage: /plan"))).toHaveLength(4);

    // 2. Active reviewing & executing states: help tokens preserve planId, phase, and revision
    await h.commands.get("plan")!.handler("start", ctx);
    const planStateBefore = h.branchEntries.filter((e) => e.customType === PLAN_STATE_ENTRY_TYPE).at(-1)!.data as {
      phase: string;
      planId: string;
      revision: number;
    };
    const planPath = join(teaHome, "plans", planStateBefore.planId, "plan.md");
    writeFileSync(planPath, "# Plan\n1. Step one\n", "utf8");
    await h.tools.get("plan_submit")!.execute("call-submit", { summary: "Step one" }, undefined, undefined, ctx);
    const reviewingBefore = h.branchEntries.filter((e) => e.customType === PLAN_STATE_ENTRY_TYPE).at(-1)!.data;
    const countBefore = h.branchEntries.length;

    await h.commands.get("plan")!.handler("help", ctx);
    await h.commands.get("plan")!.handler("--help", ctx);
    await h.commands.get("plan")!.handler("-h", ctx);
    expect(h.branchEntries.length).toBe(countBefore);
    expect(h.branchEntries.filter((e) => e.customType === PLAN_STATE_ENTRY_TYPE).at(-1)!.data).toEqual(reviewingBefore);
    expect(h.sentUserMessages).toHaveLength(0);

    await h.commands.get("plan")!.handler("approve", ctx);
    const executingBefore = h.branchEntries.filter((e) => e.customType === PLAN_STATE_ENTRY_TYPE).at(-1)!.data;
    const execCountBefore = h.branchEntries.length;
    const msgsAfterApprove = h.sentUserMessages.length;

    await h.commands.get("plan")!.handler("help", ctx);
    expect(h.branchEntries.length).toBe(execCountBefore);
    expect(h.branchEntries.filter((e) => e.customType === PLAN_STATE_ENTRY_TYPE).at(-1)!.data).toEqual(executingBefore);
    expect(h.sentUserMessages).toHaveLength(msgsAfterApprove);
  });
});
