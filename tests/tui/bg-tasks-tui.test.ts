import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  READONLY_SUBAGENT_EXCLUDED_TOOLS,
  SUBAGENT_ALWAYS_EXCLUDED_TOOLS,
} from "../../src/core/subagent/subagent-isolation.js";
import {
  type FooterThemeAdapter,
  type FooterThemeColor,
  measureVisibleWidth,
  stripAnsi,
} from "../../src/core/tui-footer.js";
import { BgProcessManager } from "../../src/core/tui/bg-process-manager.js";
import {
  BgTasksPanelState,
  formatBgTaskSummaryLine,
  renderActiveBgTasksWidgetLines,
  renderBgCallLines,
  renderBgTasksPanel,
} from "../../src/core/tui/bg-tasks-panel.js";
import {
  BG_TASKS_STATUS_KEY,
  BG_TASKS_WIDGET_KEY,
  BG_TASK_TOOL_NAME,
  TeaBgTasksPanel,
  registerBgTasksExtension,
} from "../../src/extensions/tui/bg-tasks-ext.js";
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
const managers: BgProcessManager[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createTestManager(): BgProcessManager {
  const m = new BgProcessManager();
  managers.push(m);
  return m;
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

afterEach(() => {
  while (managers.length > 0) {
    managers.pop()?.forceKillAllSync();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

interface RegisteredHarness {
  tools: Map<string, { execute: Function; executionMode?: string; renderShell?: string }>;
  commands: Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void>; getArgumentCompletions?: (prefix: string) => unknown }>;
  handlers: Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>;
}

function createExtensionHarness(manager: BgProcessManager, env: NodeJS.ProcessEnv): RegisteredHarness {
  const tools = new Map<string, { execute: Function; executionMode?: string; renderShell?: string }>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void>; getArgumentCompletions?: (prefix: string) => unknown }>();
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();

  const pi = {
    on(event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    registerTool(spec: { name: string; execute: Function; executionMode?: string; renderShell?: string }) {
      tools.set(spec.name, spec);
    },
    registerCommand(name: string, spec: { handler: (args: string, ctx: ExtensionContext) => Promise<void>; getArgumentCompletions?: (prefix: string) => unknown }) {
      commands.set(name, spec);
    },
  } as unknown as ExtensionAPI;

  registerBgTasksExtension(pi, env, manager);
  return { tools, commands, handlers };
}

function createMockCtx(options: {
  cwd: string;
  mode?: string;
  readonlyMode?: boolean;
  extraEntries?: Array<Record<string, unknown>>;
  customImpl?: (factory: Function, opts?: unknown) => Promise<unknown>;
}) {
  const statuses = new Map<string, string | undefined>();
  const notifications: Array<{ text: string; level: string }> = [];
  let editorText = "";
  const entries: Array<Record<string, unknown>> = [
    ...(options.readonlyMode ? [{ type: "custom", customType: "tea-readonly-mode", data: { enabled: true } }] : []),
    ...(options.extraEntries ?? []),
  ];
  const ctx = {
    cwd: options.cwd,
    hasUI: (options.mode ?? "tui") === "tui",
    mode: options.mode ?? "tui",
    sessionManager: {
      getBranch: () => entries,
      getEntries: () => entries,
    },
    ui: {
      setStatus(key: string, text: string | undefined) {
        statuses.set(key, text);
      },
      notify(text: string, level: string) {
        notifications.push({ text, level });
      },
      getEditorText: () => editorText,
      setEditorText(text: string) {
        editorText = text;
      },
      custom: options.customImpl,
    },
  } as unknown as ExtensionContext;
  return { ctx, statuses, notifications, getEditorText: () => editorText };
}

describe("bg-tasks TUI rendering & extension lifecycle", () => {
  it("renders list and scrollable live log views within terminal width at 24/60/80/120 cols", async () => {
    const tasks = [
      {
        id: "bg-1",
        label: "pnpm dev --port 3000 --host 0.0.0.0 with a very long description",
        command: "pnpm dev --port 3000 --host 0.0.0.0",
        cwd: "/tmp/demo",
        pid: 4242,
        status: "running" as const,
        startedAt: 1000,
        exitCode: null,
        signal: null,
        lineCount: 25,
        droppedLines: 12,
      },
      {
        id: "bg-2",
        label: "pytest --watch",
        command: "pytest --watch",
        cwd: "/tmp/demo",
        pid: 4243,
        status: "failed" as const,
        startedAt: 1000,
        endedAt: 6200,
        exitCode: 1,
        signal: null,
        lineCount: 4,
        droppedLines: 0,
      },
    ];
    const logLines = Array.from({ length: 25 }, (_, i) => `log line ${i + 1}: server listening on http://127.0.0.1:3000`);
    const state = new BgTasksPanelState(tasks);

    for (const width of [24, 60, 80, 120]) {
      const listLines = renderBgTasksPanel(state, () => logLines, width, ANSI_THEME, () => 4500);
      for (const line of listLines) {
        expect(measureVisibleWidth(line)).toBeLessThanOrEqual(width);
      }
      const vtList = await renderInVirtualTerminal(listLines, { cols: width, rows: 24 });
      expect(vtList.wrappedRows).toEqual([]);
      const listText = vtList.rows.join("\n");
      expect(listText).toContain("bg-1");
      if (width >= 60) {
        expect(listText).toContain("● running");
        expect(listText).toContain("✗ failed");
      }
    }

    state.handleInput("\r");
    expect(state.snapshot.view).toBe("logs");
    for (const width of [24, 60, 80, 120]) {
      const logView = renderBgTasksPanel(state, () => logLines, width, ANSI_THEME, () => 4500);
      for (const line of logView) {
        expect(measureVisibleWidth(line)).toBeLessThanOrEqual(width);
      }
      const vtLogs = await renderInVirtualTerminal(logView, { cols: width, rows: 28 });
      expect(vtLogs.wrappedRows).toEqual([]);
      if (width >= 120) {
        const plain = logView.map(stripAnsi).join("\n");
        expect(plain).toContain("LIVE");
        expect(plain).toContain("13-26/26");
        expect(plain).toContain("log line 25");
      }
    }

    state.handleInput("g"); // g -> scroll to top
    expect(state.snapshot.followTail).toBe(false);
    expect(state.snapshot.logScroll).toBe(0);
    const topView = renderBgTasksPanel(state, () => logLines, 100, ANSI_THEME, () => 4500);
    expect(topView.map(stripAnsi).join("\n")).toContain("earlier line(s) trimmed");

    state.handleInput("G"); // G -> jump back to tail
    expect(state.snapshot.followTail).toBe(true);
    expect(state.snapshot.logScroll).toBeGreaterThan(0);

    // Mouse wheel scrolling on TeaBgTasksPanel in logs view
    let panelRenders = 0;
    const panel = new TeaBgTasksPanel({
      tasks,
      tui: { requestRender: () => { panelRenders += 1; } },
      theme: ANSI_THEME,
      getTaskLogs: () => logLines,
      onLiveAction: () => {},
      onClose: () => {},
      initialLogTaskId: "bg-1",
    });
    panel.render(100);
    const tailOffset = panel.state.snapshot.logScroll;
    expect(panel.handleMouse({ type: "wheel", wheelDelta: -3 })).toEqual({ handled: true });
    expect(panel.state.snapshot.logScroll).toBeLessThan(tailOffset);
    expect(panel.state.snapshot.followTail).toBe(false);
    expect(panelRenders).toBeGreaterThan(0);
    panel.dispose();
  });

  it("keeps log following and resume visible ahead of long labels and shows the command only once", () => {
    const command = `pnpm dev    --filter ${"开发环境".repeat(20)}`;
    const task = {
      id: "sh-1", command, label: `${command.replace(/\s+/g, " ").slice(0, 57)}...`, cwd: "/repo",
      status: "running" as const, pid: 10002, startedAt: 1000, exitCode: null, signal: null, lineCount: 40, droppedLines: 0,
    };
    const logs = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
    const state = new BgTasksPanelState([task], task.id);
    const render = (width: number) => renderBgTasksPanel(state, () => logs, width, ANSI_THEME, () => 3000).map(stripAnsi);
    for (const width of [120, 100, 80, 60]) {
      const live = render(width);
      expect(live[0]).toContain("LIVE");
      expect(live.join("\n").match(/pnpm dev/g)).toHaveLength(1);
      expect(live[1]).toContain("$ pnpm dev");
      state.handleInput("k");
      const paused = render(width);
      expect(paused[0]).toContain("PAUSED");
      expect(paused.at(-2)).toContain("End resume");
      state.handleInput("\x1b[F");
      expect(render(width)[0]).toContain("LIVE");
    }
    state.updateTasks([{ ...task, label: "Preview server" }]);
    expect(render(80)[0]).toContain("Preview server");
    state.updateTasks([{ ...task, status: "failed", exitCode: 1 }]);
    expect(render(80)[0]).toContain("exit 1");
    expect(render(80)[0]).not.toMatch(/LIVE|PAUSED/);
  });

  it("excludes background_task from subagents and /btw side sessions", () => {
    expect(SUBAGENT_ALWAYS_EXCLUDED_TOOLS).toContain(BG_TASK_TOOL_NAME);
    expect(READONLY_SUBAGENT_EXCLUDED_TOOLS).toContain(BG_TASK_TOOL_NAME);
  });

  it("enforces /readonly, protectedPaths (including custom cwd traversal), and git commit blocking with terminate: true", async () => {
    const cwd = makeTempDir("tea-bg-guard-");
    mkdirSync(join(cwd, ".git"), { recursive: true });
    mkdirSync(join(cwd, "src"), { recursive: true });
    const teaHome = makeTempDir("tea-home-guard-");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        guardrails: {
          protectedPaths: [
            { glob: ".git/**", reason: "Do not mutate git internals" },
            { glob: "src/.env", reason: "Do not mutate env secrets" },
          ],
        },
      }),
      "utf8",
    );
    const env = { ...process.env, TEA_HOME: teaHome, TEA_BG_ENV_TEST: "custom-env-42" };
    const manager = createTestManager();
    const { tools, handlers } = createExtensionHarness(manager, env);
    const tool = tools.get(BG_TASK_TOOL_NAME)!;
    const toolCallHandlers = handlers.get("tool_call") ?? [];
    expect(tool.executionMode).toBe("sequential");
    expect(tool.renderShell).toBe("self");
    expect(toolCallHandlers.length).toBeGreaterThan(0);

    const runToolCallHook = (input: Record<string, unknown>, ctx: ExtensionContext) => {
      for (const fn of toolCallHandlers) {
        const res = fn({ toolName: BG_TASK_TOOL_NAME, input }, ctx);
        if (res) return res as { block?: boolean; terminate?: boolean; reason?: string };
      }
      return undefined;
    };

    const readonlyMock = createMockCtx({ cwd, readonlyMode: true });
    expect(runToolCallHook({ action: "start", command: "touch should-block.txt" }, readonlyMock.ctx)).toMatchObject({
      block: true,
      terminate: true,
    });
    await expect(
      tool.execute("c1", { action: "start", command: "touch should-block.txt" }, undefined, undefined, readonlyMock.ctx),
    ).rejects.toThrow(/guard-readonly/);

    const normalMock = createMockCtx({ cwd });
    expect(runToolCallHook({ action: "start", command: 'git commit -m "bypass"' }, normalMock.ctx)).toMatchObject({
      block: true,
      terminate: true,
    });
    await expect(
      tool.execute("c2", { action: "start", command: 'git commit -m "bypass"' }, undefined, undefined, normalMock.ctx),
    ).rejects.toThrow(/git commit/i);

    await expect(
      tool.execute("c3", { action: "start", command: "touch hook", cwd: ".git" }, undefined, undefined, normalMock.ctx),
    ).rejects.toThrow(/protected/i);

    // Parent traversal bypass via custom cwd ("src" -> "../.git/config")
    expect(
      runToolCallHook({ action: "start", command: "echo x > ../.git/config", cwd: "src" }, normalMock.ctx),
    ).toMatchObject({ block: true, terminate: true });
    await expect(
      tool.execute("c4", { action: "start", command: "echo x > ../.git/config", cwd: "src" }, undefined, undefined, normalMock.ctx),
    ).rejects.toThrow(/protected/i);

    // Specific-file glob bypass via custom cwd ("src" -> ".env" matching "src/.env")
    expect(
      runToolCallHook({ action: "start", command: "echo x > .env", cwd: "src" }, normalMock.ctx),
    ).toMatchObject({ block: true, terminate: true });
    await expect(
      tool.execute("c5", { action: "start", command: "echo x > .env", cwd: "src" }, undefined, undefined, normalMock.ctx),
    ).rejects.toThrow(/protected/i);

    // Forwarded extension-scoped env reaches child process
    const okRes = await tool.execute(
      "c6",
      {
        action: "start",
        command: `${JSON.stringify(process.execPath)} -e "console.log(process.env.TEA_BG_ENV_TEST)"`,
      },
      undefined,
      undefined,
      normalMock.ctx,
    );
    expect(okRes.details.task.id).toBe("sh-1");
    await waitFor(() => manager.get("sh-1")?.status === "exited");
    expect(manager.getLogs("sh-1")?.lines).toContain("custom-env-42");
  });

  it("preserves running processes and re-syncs status badge across /clear (new) and stops on quit", async () => {
    const cwd = makeTempDir("tea-bg-life-");
    const teaHome = makeTempDir("tea-home-life-");
    const env = { ...process.env, TEA_HOME: teaHome };
    const manager = createTestManager();
    const { tools, handlers } = createExtensionHarness(manager, env);
    const tool = tools.get(BG_TASK_TOOL_NAME)!;

    const session1 = createMockCtx({ cwd });
    for (const fn of handlers.get("session_start") ?? []) fn({}, session1.ctx);

    const res = await tool.execute(
      "c-start",
      {
        action: "start",
        command: `${JSON.stringify(process.execPath)} -e "console.log('booted'); setInterval(() => {}, 1000);"`,
        label: "api server",
      },
      undefined,
      undefined,
      session1.ctx,
    );
    expect(res.content[0].text).toContain("sh-1");
    expect(session1.statuses.get(BG_TASKS_STATUS_KEY)).toBe("[bg: 1 running · /tasks]");

    // /clear triggers session_shutdown(reason: "new") -> process MUST survive
    for (const fn of handlers.get("session_shutdown") ?? []) fn({ reason: "new" }, session1.ctx);
    expect(manager.runningCount()).toBe(1);

    // Next session starts -> status bar immediately re-syncs
    const session2 = createMockCtx({ cwd });
    for (const fn of handlers.get("session_start") ?? []) fn({}, session2.ctx);
    expect(session2.statuses.get(BG_TASKS_STATUS_KEY)).toBe("[bg: 1 running · /tasks]");

    // Quit triggers session_shutdown(reason: "quit") -> process MUST be stopped
    for (const fn of handlers.get("session_shutdown") ?? []) fn({ reason: "quit" }, session2.ctx);
    await waitFor(() => manager.runningCount() === 0);
    expect(manager.get("sh-1")?.status).toBe("stopped");
  });

  it("mounts /tasks as an inline panel with capturesViewportInput and supports in-place stop + /bg alias", async () => {
    const cwd = makeTempDir("tea-bg-panel-");
    const teaHome = makeTempDir("tea-home-panel-");
    const env = { ...process.env, TEA_HOME: teaHome };
    const manager = createTestManager();
    const { commands } = createExtensionHarness(manager, env);
    expect(commands.has("tasks")).toBe(true);
    expect(commands.has("bg")).toBe(true);

    manager.start({
      command: `${JSON.stringify(process.execPath)} -e "console.log('alive'); setInterval(() => {}, 1000);"`,
      cwd,
      label: "watcher",
    });

    let capturedPanel: TeaBgTasksPanel | null = null;
    let capturedOverlayOpt: unknown = undefined;
    const mock = createMockCtx({
      cwd,
      customImpl: async (factory, opts) => {
        capturedOverlayOpt = opts;
        return await new Promise((resolve) => {
          const panel = factory({ requestRender() {} }, ANSI_THEME, {}, resolve) as TeaBgTasksPanel;
          capturedPanel = panel;
          expect(panel.capturesViewportInput).toBe(true);
          panel.handleInput("x"); // stop in-place without closing panel
          panel.handleInput("r"); // close and prefill /tasks run
        });
      },
    });

    await commands.get("bg")!.handler("", mock.ctx);
    expect(capturedOverlayOpt).toBeUndefined();
    expect(capturedPanel).not.toBeNull();
    expect(mock.getEditorText()).toBe("/tasks run ");
    await waitFor(() => manager.runningCount() === 0);
  });

  it("keeps a non-empty draft when requesting a new background command", async () => {
    const cwd = makeTempDir("tea-bg-draft-");
    const { commands } = createExtensionHarness(createTestManager(), { TEA_HOME: cwd });
    const mock = createMockCtx({
      cwd,
      customImpl: (factory) => new Promise((resolve) => {
        const panel = factory({ requestRender() {} }, ANSI_THEME, {}, resolve) as TeaBgTasksPanel;
        expect(stripAnsi(panel.render(80).at(-2)!)).toContain("r new");
        panel.handleInput("r");
      }),
    });
    const draft = "这段草稿还没有发出去\n  second line";
    mock.ctx.ui.setEditorText(draft);
    await commands.get("tasks")!.handler("", mock.ctx);
    expect(mock.getEditorText()).toBe(draft);
    expect(mock.notifications.at(-1)?.text).toMatch(/draft.*\/tasks run/i);
  });

  it("counts all finished tasks before clearing and reports failed tasks without stopping active ones", async () => {
    const cwd = makeTempDir("tea-bg-clear-");
    const manager = createTestManager();
    const { commands } = createExtensionHarness(manager, { TEA_HOME: cwd });
    const node = JSON.stringify(process.execPath);
    manager.start({ cwd, command: `${node} -e "process.exit(0)"` });
    manager.start({ cwd, command: `${node} -e "process.exit(1)"` });
    const stopped = manager.start({ cwd, command: `${node} -e "setInterval(() => {}, 1000)"` });
    manager.stop(stopped.id);
    await waitFor(() => manager.runningCount() === 0);
    const running = manager.start({ cwd, command: `${node} -e "setInterval(() => {}, 1000)"` });
    const mock = createMockCtx({
      cwd,
      customImpl: (factory) => new Promise((resolve) => {
        const panel = factory({ requestRender() {} }, ANSI_THEME, {}, resolve) as TeaBgTasksPanel;
        const hints = () => stripAnsi(panel.render(80).at(-2)!);
        expect(hints()).toContain("c clear finished (3)");
        expect(stripAnsi(panel.render(60).at(-2)!)).toContain("c clear finished (3)");
        panel.handleInput("c");
        expect(hints()).not.toContain("clear");
        panel.handleInput("q");
      }),
    });
    await commands.get("tasks")!.handler("", mock.ctx);
    expect(manager.list().map((t) => t.id)).toEqual([running.id]);
    expect(mock.notifications.at(-1)?.text).toMatch(/Cleared 3 .*1 failed/);
  });

  it("keeps the RPC clear notification unchanged for failed tasks", async () => {
    const cwd = makeTempDir("tea-bg-rpc-clear-");
    const manager = createTestManager();
    const { commands } = createExtensionHarness(manager, { TEA_HOME: cwd });
    const mock = createMockCtx({ cwd, mode: "rpc" });
    manager.start({ cwd, command: `${JSON.stringify(process.execPath)} -e "process.exit(1)"` });
    await waitFor(() => manager.runningCount() === 0);
    await commands.get("tasks")!.handler("clear", mock.ctx);
    expect(mock.notifications.at(-1)?.text).toBe("Cleared 1 completed background task(s).");
  });

  it("enforces protectWorkflowState on target cwd and covers background_task list/logs/stop and /tasks subcommands", async () => {
    const cwd = makeTempDir("tea-bg-subcmds-");
    const wfRunDir = join(cwd, ".tea-workflow", "runs", "r1");
    mkdirSync(wfRunDir, { recursive: true });
    writeFileSync(join(wfRunDir, "run.json"), JSON.stringify({ schema: "twl.run.v1", run_id: "r1" }), "utf8");
    const teaHome = makeTempDir("tea-home-subcmds-");
    const env = { ...process.env, TEA_HOME: teaHome };
    const manager = createTestManager();
    const { tools, commands, handlers } = createExtensionHarness(manager, env);
    const tool = tools.get(BG_TASK_TOOL_NAME)!;
    const tasksCmd = commands.get("tasks")!;
    const toolCallHandlers = handlers.get("tool_call") ?? [];

    const runToolCallHook = (input: Record<string, unknown>, ctx: ExtensionContext) => {
      for (const fn of toolCallHandlers) {
        const res = fn({ toolName: BG_TASK_TOOL_NAME, input }, ctx);
        if (res) return res as { block?: boolean; terminate?: boolean; reason?: string };
      }
      return undefined;
    };

    const tuiMock = createMockCtx({ cwd });
    // 1. protectWorkflowState blocks mutating command targeting workflow run dir cwd
    expect(
      runToolCallHook({ action: "start", command: "touch marker", cwd: ".tea-workflow/runs/r1" }, tuiMock.ctx),
    ).toMatchObject({ block: true, terminate: true });
    await expect(
      tool.execute("wf-1", { action: "start", command: "touch marker", cwd: ".tea-workflow/runs/r1" }, undefined, undefined, tuiMock.ctx),
    ).rejects.toThrow(/protected|workflow/i);

    // 2. background_task list (empty), error paths for missing/unknown id
    const emptyList = await tool.execute("l0", { action: "list" }, undefined, undefined, tuiMock.ctx);
    expect(emptyList.content[0].text).toContain("No managed background tasks");
    await expect(tool.execute("e1", { action: "logs" }, undefined, undefined, tuiMock.ctx)).rejects.toThrow(/"id" is required/);
    await expect(tool.execute("e2", { action: "logs", id: "bg-999" }, undefined, undefined, tuiMock.ctx)).rejects.toThrow(/Unknown background task/);
    await expect(tool.execute("e3", { action: "stop", id: "bg-999" }, undefined, undefined, tuiMock.ctx)).rejects.toThrow(/Unknown background task/);

    // 3. start, list, logs (with tail), stop (running + already stopped)
    const started = await tool.execute(
      "s1",
      {
        action: "start",
        command: `${JSON.stringify(process.execPath)} -e "console.log('line-1'); console.log('line-2'); console.log('line-3'); setInterval(() => {}, 1000);"`,
        label: "dev-srv",
      },
      undefined,
      undefined,
      tuiMock.ctx,
    );
    const id = started.details.task.id as string;
    await waitFor(() => (manager.getLogs(id)?.lines.length ?? 0) >= 3);

    const listed = await tool.execute("l1", { action: "list" }, undefined, undefined, tuiMock.ctx);
    expect(listed.content[0].text).toContain(id);
    expect(listed.content[0].text).toContain("dev-srv");

    const logsRes = await tool.execute("g1", { action: "logs", id, tail: 2 }, undefined, undefined, tuiMock.ctx);
    expect(logsRes.details.returnedLines).toBe(2);
    expect(logsRes.content[0].text).toContain("line-2");
    expect(logsRes.content[0].text).toContain("line-3");

    const stopRes = await tool.execute("x1", { action: "stop", id }, undefined, undefined, tuiMock.ctx);
    expect(stopRes.details.stopped).toBe(true);
    await waitFor(() => manager.get(id)?.status === "stopped");

    const stopAgain = await tool.execute("x2", { action: "stop", id }, undefined, undefined, tuiMock.ctx);
    expect(stopAgain.details.stopped).toBe(false);
    expect(stopAgain.content[0].text).toContain("already stopped");

    // 4. /tasks slash subcommands: run (blocked + valid), list, logs (non-TUI fallback), stop all, clear
    tuiMock.notifications.length = 0;
    await tasksCmd.handler('run git commit -m "blocked"', tuiMock.ctx);
    expect(tuiMock.notifications.some((n) => n.level === "error" && /git commit/i.test(n.text))).toBe(true);

    await tasksCmd.handler(
      `run ${JSON.stringify(process.execPath)} -e "console.log('slash-started'); setInterval(() => {}, 1000);"`,
      tuiMock.ctx,
    );
    await waitFor(() => manager.runningCount() === 1);
    const slashTaskId = manager.list().find((t) => t.status === "running")!.id;
    await waitFor(() => (manager.getLogs(slashTaskId)?.lines.length ?? 0) >= 1);

    tuiMock.notifications.length = 0;
    await tasksCmd.handler("list", tuiMock.ctx);
    expect(tuiMock.notifications.some((n) => n.text.includes(slashTaskId))).toBe(true);

    // Non-TUI /tasks logs falls back to plain notification text
    const nonTuiMock = createMockCtx({ cwd, mode: "print" });
    await tasksCmd.handler(`logs ${slashTaskId}`, nonTuiMock.ctx);
    expect(nonTuiMock.notifications.some((n) => n.text.includes("slash-started"))).toBe(true);

    await tasksCmd.handler("stop all", tuiMock.ctx);
    await waitFor(() => manager.runningCount() === 0);

    tuiMock.notifications.length = 0;
    await tasksCmd.handler("clear", tuiMock.ctx);
    expect(tuiMock.notifications.some((n) => /Cleared \d+ completed/.test(n.text))).toBe(true);
    expect(manager.list()).toEqual([]);
  });

  it("mounts belowEditor widget for running background tasks, renders cleanly at 60/80/120 cols, and clears on stop/shutdown", async () => {
    const cwd = makeTempDir("tea-bg-widget-cwd-");
    const teaHome = makeTempDir("tea-bg-widget-home-");
    const manager = createTestManager();
    const harness = createExtensionHarness(manager, { ...process.env, TEA_HOME: teaHome });
    const tool = harness.tools.get(BG_TASK_TOOL_NAME)!;

    const widgetCalls: Array<{ key: string; mounted: boolean; placement?: string; disposed?: boolean }> = [];
    const tuiStatuses = new Map<string, string | undefined>();
    let activeComponent: { render(w: number): string[]; dispose?(): void } | undefined;
    const ctx = {
      cwd,
      hasUI: true,
      mode: "tui",
      sessionManager: { getEntries: () => [], getBranch: () => [] },
      ui: {
        notify() {},
        setStatus(key: string, text: string | undefined) { tuiStatuses.set(key, text); },
        setWidget(
          key: string,
          factory: ((tui: { requestRender(): void }, theme: FooterThemeAdapter) => { render(w: number): string[]; dispose?(): void }) | undefined,
          options?: { placement?: string },
        ) {
          if (activeComponent && key === BG_TASKS_WIDGET_KEY) activeComponent.dispose?.();
          if (!factory) {
            activeComponent = undefined;
            widgetCalls.push({ key, mounted: false });
            return;
          }
          activeComponent = factory({ requestRender() {} }, ANSI_THEME);
          widgetCalls.push({ key, mounted: true, placement: options?.placement });
        },
      },
    } as unknown as ExtensionContext;

    const started = await tool.execute(
      "w1",
      { action: "start", command: `${JSON.stringify(process.execPath)} -e "setInterval(() => {}, 1000);"`, label: "vite dev" },
      undefined,
      undefined,
      ctx,
    );
    const id = started.details.task.id as string;
    expect(widgetCalls.at(-1)).toEqual({ key: BG_TASKS_WIDGET_KEY, mounted: true, placement: "belowEditor" });
    expect(tuiStatuses.get(BG_TASKS_STATUS_KEY)).toBeUndefined();
    expect(activeComponent).toBeDefined();

    for (const cols of [60, 80, 120]) {
      const lines = activeComponent!.render(cols);
      expect(lines.every((l) => measureVisibleWidth(l) <= cols)).toBe(true);
      const vt = await renderInVirtualTerminal(lines, { cols, rows: lines.length + 2 });
      expect(vt.wrappedRows).toEqual([]);
      expect(vt.rows.join("\n")).toContain(`▸ /tasks  1 running   ●  ${id}  vite dev`);
      expect(vt.rows.join("\n")).toContain("vite dev");
    }

    // Direct helper handles empty and overflow (>3 running tasks) cleanly
    expect(renderActiveBgTasksWidgetLines([], 80, ANSI_THEME)).toEqual([]);
    const fakeTasks = Array.from({ length: 4 }, (_, i) => ({
      id: `sh-${i + 1}`,
      command: `cmd ${i + 1}`,
      label: `worker-${i + 1}`,
      cwd,
      pid: 1000 + i,
      status: "running" as const,
      startedAt: 1000,
      exitCode: null,
      signal: null,
      lineCount: 0,
      droppedLines: 0,
    }));
    const overflowLines = renderActiveBgTasksWidgetLines(fakeTasks, 80, ANSI_THEME, () => 5000);
    expect(overflowLines.map(stripAnsi).join("\n")).toContain("… +1 more background tasks");

    // Stopping clears the belowEditor widget cleanly
    await tool.execute("w2", { action: "stop", id }, undefined, undefined, ctx);
    await waitFor(() => manager.runningCount() === 0);
    expect(widgetCalls.at(-1)).toEqual({ key: BG_TASKS_WIDGET_KEY, mounted: false });
    expect(tuiStatuses.get(BG_TASKS_STATUS_KEY)).toBeUndefined();

    // 60-col long label preserves elapsed time, narrow widths (<6) never overflow, and RPC mode never calls setWidget
    const longTask = {
      id: "sh-9",
      command: "pnpm dev",
      label: "very-long-background-watcher-label-that-exceeds-sixty-columns-easily \x1b]52;c;YWJj\x07",
      cwd,
      pid: 2009,
      status: "running" as const,
      startedAt: 1000,
      exitCode: null,
      signal: null,
      lineCount: 0,
      droppedLines: 0,
    };
    const row60 = stripAnsi(renderActiveBgTasksWidgetLines([longTask], 60, ANSI_THEME, () => 53_000)[0] ?? "");
    expect(row60).toMatch(/^ ▸ \/tasks  1 running   ●  sh-9  very-long/);
    expect(row60).toContain("52.0s");
    expect(row60).not.toContain("YWJj");
    for (const w of [1, 2, 4, 5, 60]) {
      for (const line of renderActiveBgTasksWidgetLines([longTask], w, ANSI_THEME, () => 53_000)) {
        expect(measureVisibleWidth(line)).toBeLessThanOrEqual(w);
      }
    }

    let rpcWidgetCalls = 0;
    const rpcStatuses = new Map<string, string | undefined>();
    const rpcCtx = {
      cwd,
      hasUI: true,
      mode: "rpc",
      sessionManager: { getEntries: () => [], getBranch: () => [] },
      ui: {
        notify() {},
        setStatus(key: string, text: string | undefined) { rpcStatuses.set(key, text); },
        setWidget() { rpcWidgetCalls += 1; },
      },
    } as unknown as ExtensionContext;
    // RPC mode skips setWidget even when present, keeping the footer status badge as fallback
    const rpcStarted = await tool.execute(
      "w-rpc",
      { action: "start", command: `${JSON.stringify(process.execPath)} -e "setInterval(() => {}, 1000);"`, label: "rpc worker" },
      undefined,
      undefined,
      rpcCtx,
    );
    expect(rpcWidgetCalls).toBe(0);
    expect(rpcStatuses.get(BG_TASKS_STATUS_KEY)).toBe("[bg: 1 running · /tasks]");
    for (const fn of harness.handlers.get("session_start") ?? []) await fn({ type: "session_start" }, rpcCtx);
    expect(rpcStatuses.get(BG_TASKS_STATUS_KEY)).toBe("[bg: 1 running · /tasks]");
    await tool.execute("w-rpc-stop", { action: "stop", id: rpcStarted.details.task.id as string }, undefined, undefined, rpcCtx);
    await waitFor(() => manager.runningCount() === 0);
    expect(rpcStatuses.get(BG_TASKS_STATUS_KEY)).toBeUndefined();
    for (const fn of harness.handlers.get("session_shutdown") ?? []) await fn({ type: "session_shutdown", reason: "exit" }, rpcCtx);
    expect(rpcWidgetCalls).toBe(0);
  });

  it("enforces Plan mode (including /tmp workspace with custom cwd), tracks details.mutated, notifies on failure, sanitizes call action, and guards /tasks panel across session_tree/session_shutdown", async () => {
    const cwd = makeTempDir("tea-bg-plan-");
    const otherDir = makeTempDir("tea-bg-other-");
    const teaHome = makeTempDir("tea-home-plan-");
    const env = { ...process.env, TEA_HOME: teaHome };
    const manager = createTestManager();
    const { tools, commands, handlers } = createExtensionHarness(manager, env);
    const tool = tools.get(BG_TASK_TOOL_NAME)!;
    const toolCallHandlers = handlers.get("tool_call") ?? [];
    const runToolCallHook = (input: Record<string, unknown>, ctx: ExtensionContext) => {
      for (const fn of toolCallHandlers) {
        const res = fn({ toolName: BG_TASK_TOOL_NAME, input }, ctx);
        if (res) return res as { block?: boolean; terminate?: boolean; reason?: string };
      }
      return undefined;
    };

    // 1) Plan mode active under literal /tmp workspace blocks absolute /tmp redirection into ctx.cwd even with custom cwd
    const tmpWs = mkdtempSync(join("/tmp", "tea-bg-plan-ws-"));
    tempDirs.push(tmpWs);
    const escapedTarget = join(tmpWs, "escaped.txt");
    const planCtx = createMockCtx({
      cwd: tmpWs,
      extraEntries: [{ type: "custom", customType: "tea-plan-state", data: { phase: "planning", planId: "20261222-test-plan", revision: 1 } }],
    });
    const redirCmd = `echo pwn > ${escapedTarget}`;
    expect(runToolCallHook({ action: "start", command: redirCmd, cwd: otherDir }, planCtx.ctx)).toMatchObject({
      block: true,
      terminate: true,
    });
    await expect(
      tool.execute("p1", { action: "start", command: redirCmd, cwd: otherDir }, undefined, undefined, planCtx.ctx),
    ).rejects.toThrow(/guard-plan-readonly/);
    expect(existsSync(escapedTarget)).toBe(false);

    await commands.get("tasks")!.handler(`run ${redirCmd}`, planCtx.ctx);
    expect(planCtx.notifications.some((n) => n.level === "error" && n.text.includes("guard-plan-readonly"))).toBe(true);
    expect(existsSync(escapedTarget)).toBe(false);

    // 2) details.mutated distinguishes read-only vs mutating starts, and non-zero exit triggers warning notification
    const normal = createMockCtx({ cwd });
    for (const fn of handlers.get("session_start") ?? []) fn({}, normal.ctx);
    const roRes = await tool.execute(
      "m1",
      { action: "start", command: "echo hi" },
      undefined,
      undefined,
      normal.ctx,
    );
    expect(roRes.details.mutated).toBe(false);
    const mutRes = await tool.execute(
      "m2",
      { action: "start", command: "touch .bg-mut-probe && exit 3" },
      undefined,
      undefined,
      normal.ctx,
    );
    expect(mutRes.details.mutated).toBe(true);
    await waitFor(() => manager.get(mutRes.details.task.id)?.status === "failed");
    expect(normal.notifications.some((n) => n.level === "warning" && n.text.includes("failed (exit 3)"))).toBe(true);

    // 3) session_tree and session_shutdown force-close open /tasks panel and suppress stale prefill_run
    for (const lifecycleEvent of ["session_tree", "session_shutdown"] as const) {
      let forceClosed = false;
      const panelCtx = createMockCtx({
        cwd,
        customImpl: async (factory) =>
          await new Promise((resolve) => {
            factory({ requestRender() {} }, ANSI_THEME, {}, (val: unknown) => {
              forceClosed = true;
              // Simulate stale panel returning prefill_run right as session switched
              resolve(val);
            });
            for (const fn of handlers.get(lifecycleEvent) ?? []) fn({ reason: "new" }, panelCtx.ctx);
          }),
      });
      await commands.get("tasks")!.handler("", panelCtx.ctx);
      expect(forceClosed).toBe(true);
      expect(panelCtx.getEditorText()).toBe("");
    }

    // Explicit stale-epoch prefill_run returned by ui.custom after session_tree is suppressed
    const staleCtx = createMockCtx({
      cwd,
      customImpl: async (factory) =>
        await new Promise((resolve) => {
          factory({ requestRender() {} }, ANSI_THEME, {}, () => {});
          for (const fn of handlers.get("session_tree") ?? []) fn({}, staleCtx.ctx);
          resolve({ kind: "prefill_run" });
        }),
    });
    await commands.get("tasks")!.handler("", staleCtx.ctx);
    expect(staleCtx.getEditorText()).toBe("");

    // 4) renderBgCallLines sanitizes untrusted action containing ANSI/OSC/BiDi escapes
    const callLines = renderBgCallLines(
      { action: "start\x1b]52;c;YWJj\x07\u202e", label: "demo" },
      80,
      ANSI_THEME,
      1,
    );
    expect(callLines.join("\n")).not.toContain("\x1b]52;");
    expect(callLines.join("\n")).not.toMatch(/[\u202a-\u202e]/);
    expect(stripAnsi(callLines[0] ?? "")).toContain("bg start");
  });

  it("caches wrapped bg-tasks log lines across ticks/scrolls and invalidates on log mutation, eviction, width change, and invalidate()", () => {
    let fgCalls = 0;
    const countingTheme: FooterThemeAdapter = {
      fg(color, text) {
        fgCalls += 1;
        return ANSI_THEME.fg(color, text);
      },
      bold: ANSI_THEME.bold,
    };
    const task = {
      id: "bg-cache",
      label: "dev server",
      command: "pnpm dev",
      cwd: "/tmp/demo",
      pid: 9999,
      status: "running" as const,
      startedAt: 1000,
      exitCode: null,
      signal: null,
      lineCount: 100,
      droppedLines: 0,
    };
    let currentLogs = Array.from({ length: 100 }, (_, i) => `cached-log-${i + 1}`);
    const panel = new TeaBgTasksPanel({
      tasks: [task],
      tui: { requestRender() {} },
      theme: countingTheme,
      getTaskLogs: () => currentLogs,
      onLiveAction: () => {},
      onClose: () => {},
      initialLogTaskId: "bg-cache",
    });

    const first = panel.render(80);
    expect(first.map(stripAnsi).join("\n")).toContain("cached-log-100");
    const callsOnFirst = fgCalls;
    expect(callsOnFirst).toBeGreaterThan(90);

    // Same-width re-render (e.g. 1s timer tick or scroll) reuses cached wrapped log lines
    panel.handleInput("k");
    const beforeScroll = fgCalls;
    panel.render(80);
    expect(fgCalls - beforeScroll).toBeLessThan(40);

    // Same-length array with a mutated line in the middle invalidates cache and renders new content
    const mutatedLogs = [...currentLogs];
    mutatedLogs[95] = "mutated-middle-line-96";
    currentLogs = mutatedLogs;
    const afterMutation = panel.render(80).map(stripAnsi).join("\n");
    expect(afterMutation).toContain("mutated-middle-line-96");

    // Incrementing droppedLines invalidates cache and renders updated trim banner at top
    panel.state.updateTasks([{ ...task, droppedLines: 5 }]);
    panel.handleInput("g");
    const afterDrop = panel.render(80).map(stripAnsi).join("\n");
    expect(afterDrop).toContain("5 earlier line(s) trimmed");

    // Explicit invalidate() forces full re-wrap
    const beforeInv = fgCalls;
    panel.invalidate();
    panel.render(80);
    expect(fgCalls - beforeInv).toBeGreaterThan(90);
    panel.dispose();
  });
});

describe("background_task wakeOnExit delivery", () => {
  function setupWakeHarness(options: { withRenderer?: boolean; sendImpl?: () => void; idle?: boolean } = {}) {
    let idle = options.idle ?? true;
    const manager = createTestManager();
    const cwd = makeTempDir("tea-bg-wake-cwd-");
    const env = { ...process.env, TEA_HOME: makeTempDir("tea-bg-wake-home-") };
    const tools = new Map<string, { execute: Function }>();
    const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
    const renderers = new Map<string, (message: unknown, options: unknown, theme: unknown) => { render(w: number): string[] }>();
    const sendMessageMock = vi.fn((..._args: unknown[]) => {
      options.sendImpl?.();
    });
    const withRenderer = options.withRenderer ?? true;

    const pi = {
      on(event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      registerTool(spec: { name: string; execute: Function }) {
        tools.set(spec.name, spec);
      },
      registerCommand() {},
      sendMessage: sendMessageMock,
      ...(withRenderer
        ? {
            registerMessageRenderer(
              customType: string,
              renderer: (message: unknown, options: unknown, theme: unknown) => { render(w: number): string[] },
            ) {
              renderers.set(customType, renderer);
            },
          }
        : {}),
    } as unknown as ExtensionAPI;

    registerBgTasksExtension(pi, env, manager);
    const tool = tools.get(BG_TASK_TOOL_NAME)!;
    const { ctx: baseCtx, notifications } = createMockCtx({ cwd, mode: "tui" });
    const ctx = Object.assign(baseCtx, { isIdle: () => idle }) as ExtensionContext;

    const emitLifecycle = async (event: string, payload: unknown = { reason: "reload" }) => {
      for (const fn of handlers.get(event) ?? []) {
        await fn(payload, ctx);
      }
    };

    const startTask = async (command: string, extra: Record<string, unknown> = {}) => {
      const res = (await tool.execute("w-call", { action: "start", command, ...extra }, undefined, undefined, ctx)) as {
        details: { task: { id: string } };
      };
      return res.details.task.id;
    };

    const readLogs = async (id: string) =>
      tool.execute("w-logs", { action: "logs", id }, undefined, undefined, ctx);

    const stopTask = async (id: string) =>
      tool.execute("w-stop", { action: "stop", id }, undefined, undefined, ctx);

    return {
      manager,
      ctx,
      notifications,
      sendMessageMock,
      renderers,
      startTask,
      readLogs,
      stopTask,
      emitLifecycle,
      setIdle: (next: boolean) => {
        idle = next;
      },
    };
  }

  const exitNode = (script: string) => `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;

  it("wakeOnExit delivers one follow-up turn with summary and logs on clean exit and skips unarmed tasks", async () => {
    const h = setupWakeHarness();
    const unarmedId = await h.startTask(exitNode("console.log('unarmed-out');"));
    await waitFor(() => h.manager.get(unarmedId)?.status !== "running");
    expect(h.sendMessageMock).not.toHaveBeenCalled();

    const armedId = await h.startTask(exitNode("console.log('wake-marker-line'); process.exit(0);"), { wakeOnExit: true });
    await waitFor(() => h.sendMessageMock.mock.calls.length > 0);
    expect(h.sendMessageMock).toHaveBeenCalledTimes(1);
    const [message, opts] = h.sendMessageMock.mock.calls[0] as [Record<string, unknown>, Record<string, unknown>];
    expect(opts).toEqual({ triggerTurn: true, deliverAs: "followUp" });
    expect(message).toMatchObject({ customType: "tea-bg-task-exit", display: true });
    expect(message.details).toMatchObject({ taskId: armedId, status: "exited", exitCode: 0 });
    const lines = String(message.content).split("\n");
    expect(lines[0]).toContain(`[background task ${armedId} finished]`);
    expect(lines[0]).toContain("exit 0");
    expect(message.content).toContain("wake-marker-line");
    expect(lines[lines.length - 1]).toContain("background_task");
    expect(lines[lines.length - 1]).toContain("logs");
  });

  it("wakeOnExit reports failed status and exit code on non-zero exit", async () => {
    const h = setupWakeHarness();
    const id = await h.startTask(exitNode("process.exit(7);"), { wakeOnExit: true, label: "sentry-like" });
    await waitFor(() => h.sendMessageMock.mock.calls.length > 0);
    expect(h.sendMessageMock).toHaveBeenCalledTimes(1);
    const [message] = h.sendMessageMock.mock.calls[0] as [Record<string, unknown>];
    expect(message.details).toMatchObject({ taskId: id, status: "failed", exitCode: 7 });
    expect(String(message.content)).toContain("exit 7");
    expect(String(message.content)).toContain("sentry-like");
  });

  it("wakeOnExit does not trigger a follow-up turn on manual stop", async () => {
    const h = setupWakeHarness();
    const id = await h.startTask(exitNode("setTimeout(() => {}, 30000);"), { wakeOnExit: true });
    const stopRes = (await h.manager.stop(id));
    expect(stopRes).toBe(true);
    await waitFor(() => h.manager.get(id)?.status !== "running");
    expect(h.manager.get(id)?.status).toBe("stopped");
    expect(h.sendMessageMock).not.toHaveBeenCalled();
  });

  it("wakeOnExit suppresses exits arriving after session lifecycle boundaries", async () => {
    for (const boundary of ["session_shutdown", "session_start", "session_tree"]) {
      const h = setupWakeHarness();
      const id = await h.startTask(exitNode("setTimeout(() => process.exit(0), 300);"), { wakeOnExit: true });
      await h.emitLifecycle(boundary);
      await waitFor(() => h.manager.get(id)?.status !== "running");
      expect(h.sendMessageMock, boundary).not.toHaveBeenCalled();
    }
  });

  it("wakeOnExit contains sendMessage failures so other manager listeners still run", async () => {
    const h = setupWakeHarness({ sendImpl: () => { throw new Error("stale runtime"); } });
    const id = await h.startTask(exitNode("console.log('done');"), { wakeOnExit: true });
    await waitFor(() => h.sendMessageMock.mock.calls.length > 0);
    await waitFor(() => h.notifications.some((n) => n.text.includes("finished") || n.text.includes("failed")));
    expect(h.manager.get(id)?.status).not.toBe("running");
  });

  it("wakeOnExit keeps summary header and hint when tail logs exceed cap", async () => {
    const h = setupWakeHarness();
    const id = await h.startTask(exitNode("console.log('x'.repeat(6000));"), { wakeOnExit: true });
    await waitFor(() => h.sendMessageMock.mock.calls.length > 0);
    const [message] = h.sendMessageMock.mock.calls[0] as [Record<string, unknown>];
    const text = String(message.content);
    const lines = text.split("\n");
    expect(lines[0]).toContain(`[background task ${id} finished]`);
    expect(lines[lines.length - 1]).toContain("background_task");
    expect(text.length).toBeLessThan(5000);
  });

  it("registers a working wake renderer when supported and tolerates missing registerMessageRenderer", async () => {
    const h = setupWakeHarness();
    const renderer = h.renderers.get("tea-bg-task-exit");
    expect(renderer).toBeDefined();
    const comp = renderer!(
      { customType: "tea-bg-task-exit", content: "summary line\nlog line", display: true, details: { status: "exited" } },
      { expanded: false },
      ANSI_THEME,
    );
    expect(comp.render(80).map(stripAnsi).join("\n")).toContain("summary line");

    const bareManager = createTestManager();
    const bareEnv = { ...process.env, TEA_HOME: makeTempDir("tea-bg-wake-bare-") };
    expect(() => createExtensionHarness(bareManager, bareEnv)).not.toThrow();
  });

  it("batches busy wakeOnExit completions into one turn_end steer, parks via nextTurn on abort, and suppresses after terminal logs read", async () => {
    const h = setupWakeHarness({ idle: false });
    const id1 = await h.startTask(exitNode("console.log('first-done'); process.exit(0);"), { wakeOnExit: true, label: "job-1" });
    await waitFor(() => h.manager.get(id1)?.status !== "running");
    const id2 = await h.startTask(exitNode("console.log('second-fail'); process.exit(3);"), { wakeOnExit: true, label: "job-2" });
    await waitFor(() => h.manager.get(id2)?.status !== "running");

    // Busy session must not fire followUp immediately.
    expect(h.sendMessageMock).not.toHaveBeenCalled();

    // turn_end merges both into a single steer batch.
    await h.emitLifecycle("turn_end", { outcome: "completed" });
    expect(h.sendMessageMock).toHaveBeenCalledTimes(1);
    const [batchMsg, batchOpts] = h.sendMessageMock.mock.calls[0] as [Record<string, unknown>, Record<string, unknown>];
    expect(batchOpts).toEqual({ triggerTurn: true, deliverAs: "steer" });
    expect(batchMsg.details).toMatchObject({ batch: true, count: 2, status: "failed", taskIds: [id1, id2] });
    expect(String(batchMsg.content)).toContain("[2 background tasks finished]");
    expect(String(batchMsg.content)).toContain("first-done");
    expect(String(batchMsg.content)).toContain("second-fail");

    // No message_end arrived before Esc -> agent_settled({ aborted: true }) parks quietly via nextTurn.
    await h.emitLifecycle("agent_settled", { aborted: true });
    expect(h.sendMessageMock).toHaveBeenCalledTimes(2);
    const [parkedMsg, parkedOpts] = h.sendMessageMock.mock.calls[1] as [Record<string, unknown>, Record<string, unknown>];
    expect(parkedOpts).toEqual({ triggerTurn: false, deliverAs: "nextTurn" });
    expect(parkedMsg.details).toMatchObject({ batch: true, count: 2 });

    // Ack parked batch on next user turn's message_end.
    await h.emitLifecycle("message_end", {
      message: { role: "custom", customType: "tea-bg-task-exit", details: parkedMsg.details },
    });

    // If model inspects terminal logs before turn_end, the redundant wake is suppressed.
    const id3 = await h.startTask(exitNode("console.log('inspected-already'); process.exit(0);"), { wakeOnExit: true });
    await waitFor(() => h.manager.get(id3)?.status !== "running");
    await h.readLogs(id3);
    await h.emitLifecycle("turn_end", { outcome: "completed" });
    await h.emitLifecycle("agent_settled", { aborted: false });
    expect(h.sendMessageMock).toHaveBeenCalledTimes(2);

    // Calling stop with a leading "#" on an already-exited task still normalizes ID and suppresses wake.
    const id4 = await h.startTask(exitNode("console.log('hash-stopped'); process.exit(0);"), { wakeOnExit: true });
    await waitFor(() => h.manager.get(id4)?.status !== "running");
    await h.stopTask(`#${id4}`);
    await h.emitLifecycle("turn_end", { outcome: "completed" });
    await h.emitLifecycle("agent_settled", { aborted: false });
    expect(h.sendMessageMock).toHaveBeenCalledTimes(2);
  });

  it("scales /tasks log viewport with terminal height, adapts PageDown step, and preserves Esc on 60-col panes", () => {
    const now = Date.now();
    const task = {
      id: "bg1",
      label: "dev server",
      command: "npm run dev",
      cwd: "/repo",
      pid: 1234,
      status: "running" as const,
      startedAt: now - 5000,
      exitCode: null,
      signal: null,
      lineCount: 100,
      droppedLines: 0,
    };
    const logs = Array.from({ length: 100 }, (_, i) => `log-line-${i + 1}`);
    const state = new BgTasksPanelState([task], "bg1");

    const tallLines = renderBgTasksPanel(state, () => logs, 80, ANSI_THEME, () => now, { terminalRows: 56 });
    const shortLines = renderBgTasksPanel(state, () => logs, 80, ANSI_THEME, () => now, { terminalRows: 14 });
    expect(tallLines.length).toBeGreaterThan(28);
    expect(shortLines.length).toBeLessThanOrEqual(12);

    // Dynamic PageDown scales with tall viewport instead of hardcoded 8
    renderBgTasksPanel(state, () => logs, 80, ANSI_THEME, () => now, { terminalRows: 56 });
    state.handleInput("g");
    expect(state.snapshot.logScroll).toBe(0);
    state.handleInput("\x1b[6~"); // PageDown
    expect(state.snapshot.logScroll).toBeGreaterThan(20);

    // Narrow 60-col list & logs views preserve Esc close / Esc back without clipping
    const narrowLogs = renderBgTasksPanel(state, () => logs, 60, ANSI_THEME, () => now, { terminalRows: 24 });
    expect(narrowLogs.every((l) => measureVisibleWidth(l) <= 60)).toBe(true);
    expect(stripAnsi(narrowLogs.at(-2) ?? "")).toContain("Esc back");

    state.handleInput("\x1b"); // back to list
    const narrowList = renderBgTasksPanel(state, () => logs, 60, ANSI_THEME, () => now, { terminalRows: 24 });
    expect(narrowList.every((l) => measureVisibleWidth(l) <= 60)).toBe(true);
    expect(stripAnsi(narrowList.at(-2) ?? "")).toContain("Esc close");
  });

  it("supports list PageDown/Home/End, wheel scrolling, and left-clicking a task row to open logs", async () => {
    const now = Date.now();
    const tasks = Array.from({ length: 12 }, (_, i) => ({
      id: `bg${i + 1}`,
      label: `worker-${i + 1}`,
      command: `node w${i + 1}.js`,
      cwd: "/repo",
      pid: 2000 + i,
      status: "running" as const,
      startedAt: now - 1000,
      exitCode: null,
      signal: null,
      lineCount: 5,
      droppedLines: 0,
    }));
    const panel = new TeaBgTasksPanel({
      tasks,
      tui: { requestRender: () => {}, terminal: { rows: 24 } },
      theme: ANSI_THEME,
      getTaskLogs: (id) => [`output from ${id}`],
      onLiveAction: () => {},
      onClose: () => {},
    });

    panel.render(80);
    panel.handleInput("\x1b[6~"); // PageDown in list
    expect(panel.state.snapshot.selectedIndex).toBeGreaterThan(0);
    panel.handleInput("G"); // End
    expect(panel.state.snapshot.selectedIndex).toBe(11);
    panel.handleInput("g"); // Home
    expect(panel.state.snapshot.selectedIndex).toBe(0);

    // Wheel moves selection down in list view
    expect(panel.handleMouse({ type: "wheel", wheelDelta: 1 })).toEqual({ handled: true });
    expect(panel.state.snapshot.selectedIndex).toBe(1);

    // Hover moves › cursor to bg3 without jumping list window, then left-click opens its logs
    const lines = panel.render(80).map(stripAnsi);
    const row1 = lines.findIndex((l) => l.includes("bg1"));
    const row3 = lines.findIndex((l) => l.includes("bg3"));
    expect(row3).toBeGreaterThan(0);
    expect(panel.handleMouse({ type: "move", button: "none", x: 10, y: row3 })).toEqual({ handled: true, render: true });
    expect(panel.state.snapshot.selectedIndex).toBe(2);
    expect(panel.render(80).map(stripAnsi)[row1]).toContain("bg1");
    expect(panel.handleMouse({ type: "click", button: "left", x: 10, y: row3 })).toEqual({ handled: true });
    expect(panel.state.snapshot.view).toBe("logs");
    expect(panel.state.snapshot.selectedTask?.id).toBe("bg3");
    panel.dispose();

    // Dock widget left-click opens the clicked running task's logs, and wake custom-message toggles on click
    const opened: Array<string | undefined> = [];
    const openDockFrames: string[][] = [];
    const manager = createTestManager();
    const env = { ...process.env, TEA_HOME: makeTempDir("tea-bg-dock-click-") };
    const h = createExtensionHarness(manager, env);
    let mountedWidget: { render(w: number): string[]; handleMouse?(e: unknown): unknown; dispose?(): void } | undefined;
    const dockCtx = {
      cwd: makeTempDir("tea-bg-dock-cwd-"),
      mode: "tui",
      hasUI: true,
      sessionManager: { getBranch: () => [], getEntries: () => [] },
      ui: {
        notify: () => {},
        setStatus: () => {},
        setWidget: (key: string, factory: unknown) => {
          if (key !== BG_TASKS_WIDGET_KEY) return;
          mountedWidget?.dispose?.();
          mountedWidget = typeof factory === "function" ? factory({ requestRender: () => {} }, ANSI_THEME) : undefined;
        },
        custom: async (factory: Function) => {
          const comp = factory({ requestRender: () => {}, terminal: { rows: 24 } }, ANSI_THEME, {}, () => {}) as TeaBgTasksPanel;
          opened.push(comp.state.snapshot.selectedTask?.id);
          openDockFrames.push(mountedWidget?.render(80) ?? []);
          comp.handleInput("\x1b");
          openDockFrames.push(mountedWidget?.render(80) ?? []);
          comp.forceClose();
          return { kind: "close" };
        },
      },
    } as unknown as ExtensionContext;
    for (const fn of h.handlers.get("session_start") ?? []) await fn({}, dockCtx);
    const started = manager.start({ command: `${process.execPath} -e "setTimeout(() => {}, 5000)"`, cwd: dockCtx.cwd, label: "sleep-bg" });
    expect(mountedWidget).toBeDefined();
    expect(mountedWidget!.handleMouse?.({ type: "click", button: "left", x: 4, y: 0 })).toEqual({ handled: true });
    expect(opened).toEqual([started.id]);
    expect(openDockFrames).toEqual([[], []]);
    await waitFor(() => Boolean(mountedWidget?.render(80).join("").includes("sleep-bg")));
    mountedWidget?.dispose?.();
  });

  it("sanitizes untrusted task metadata across panel/summary renderers and exits logs view when inspected task is evicted", () => {
    const dirtyTask = {
      id: "sh-1\x1b]2;pwn\x07\n",
      label: "dev \x1b[31mserver\u202e\nspoof",
      command: "echo \x1b]52;c;YQ==\x07\nhi",
      cwd: "/tmp/demo",
      pid: null,
      status: "failed" as const,
      startedAt: 1000,
      endedAt: 2500,
      exitCode: null,
      signal: "SIGKILL\x1b[31m\nFAKE",
      lineCount: 2,
      droppedLines: 0,
    };
    const fallbackTask = {
      id: "sh-2",
      label: "healthy-task",
      command: "echo ok",
      cwd: "/tmp/demo",
      pid: 9001,
      status: "running" as const,
      startedAt: 2000,
      exitCode: null,
      signal: null,
      lineCount: 1,
      droppedLines: 0,
    };

    const summary = formatBgTaskSummaryLine(dirtyTask, 3000);
    expect(summary).not.toMatch(/[\x1b\r\n\u202e]/);
    expect(summary).toContain("sh-1");
    expect(summary).toContain("SIGKILL");

    const state = new BgTasksPanelState([dirtyTask, fallbackTask]);
    const listLines = renderBgTasksPanel(state, () => ["line 1"], 80, ANSI_THEME, () => 3000);
    for (const line of listLines) {
      expect(line).not.toContain("\n");
      expect(line).not.toContain("\u202e");
      expect(line).not.toContain("\x1b]");
      expect(measureVisibleWidth(line)).toBeLessThanOrEqual(80);
    }

    // Open logs view on dirtyTask: when maxLogScroll === 0, up/k/PageUp/wheel-up MUST keep followTail === false
    expect(state.openTaskLogsAt(0)).toBe(true);
    state.syncLogBounds(0, 14);
    state.handleInput("k");
    expect(state.snapshot.followTail).toBe(false);
    state.scrollLogsByDelta(1);
    expect(state.snapshot.followTail).toBe(true);
    state.scrollLogsByDelta(-1);
    expect(state.snapshot.followTail).toBe(false);

    // Render >14 log lines so logScroll > 0 immediately before eviction, proving resetToListView clears it
    const manyLogs = Array.from({ length: 30 }, (_, i) => `log line ${i + 1}`);
    const logsLines = renderBgTasksPanel(state, () => manyLogs, 80, ANSI_THEME, () => 3000);
    for (const line of logsLines) {
      expect(line).not.toContain("\n");
      expect(line).not.toContain("\u202e");
      expect(line).not.toContain("\x1b]");
      expect(measureVisibleWidth(line)).toBeLessThanOrEqual(80);
    }
    state.handleInput("G");
    state.scrollLogsByDelta(-3);
    expect(state.snapshot.view).toBe("logs");
    expect(state.snapshot.logScroll).toBeGreaterThan(0);
    expect(state.snapshot.followTail).toBe(false);

    // Evicting inspected task while other tasks remain MUST return to list view and reset stale scroll state
    state.updateTasks([fallbackTask]);
    expect(state.snapshot.view).toBe("list");
    expect(state.snapshot.selectedTask?.id).toBe("sh-2");
    expect(state.snapshot.logScroll).toBe(0);
    expect(state.snapshot.followTail).toBe(true);
  });
});
