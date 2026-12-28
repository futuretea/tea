import { chmodSync, mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { buildDoctorReport } from "../../src/cli/doctor.js";
import { registerTeaBuiltinExtensions } from "../../src/extensions/index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface MockHarness {
  readonly teaHome: string;
  readonly env: NodeJS.ProcessEnv;
  readonly handlers: Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>;
  readonly commands: Map<string, { description?: string; handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }>;
  entries: unknown[];
  readonly notifications: Array<{ text: string; level?: string }>;
  readonly statuses: Map<string, string | undefined>;
  readonly widgets: Map<string, unknown>;
  makeCtx(cwd: string, mode?: string, options?: { hasUI?: boolean; includeSetWidget?: boolean }): ExtensionContext;
  emit(eventName: string, event: unknown, ctx: ExtensionContext): Promise<unknown[]>;
}

const PLAIN_THEME = { fg: (_c: string, text: string) => text, bold: (text: string) => text };

function renderWorkflowWidgetText(harness: MockHarness): string {
  const factory = harness.widgets.get("tea-workflow-active") as
    | ((tui: unknown, theme: typeof PLAIN_THEME) => { render(w: number): string[] })
    | undefined;
  if (typeof factory !== "function") return "";
  return factory({}, PLAIN_THEME).render(120).join("\n");
}

function createHarness(): MockHarness {
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const commands = new Map<string, { description?: string; handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }>();
  const notifications: Array<{ text: string; level?: string }> = [];
  const statuses = new Map<string, string | undefined>();
  const widgets = new Map<string, unknown>();

  const teaHome = makeTempDir("tea-wf-ext-home-");
  const env: NodeJS.ProcessEnv = { ...process.env, TEA_HOME: teaHome, TERM: "xterm-256color" };
  delete env.NO_COLOR;

  const harness: MockHarness = {
    teaHome,
    env,
    handlers,
    commands,
    entries: [],
    notifications,
    statuses,
    widgets,
    makeCtx(cwd: string, mode = "tui", options?: { hasUI?: boolean; includeSetWidget?: boolean }): ExtensionContext {
      return {
        cwd,
        hasUI: options?.hasUI ?? mode === "tui",
        mode,
        sessionManager: {
          getBranch: () => harness.entries,
          getEntries: () => harness.entries,
          getSessionId: () => "sess-1",
          getLeafId: () => null,
        },
        ui: {
          notify: (text: string, level?: string) => notifications.push({ text, level }),
          setStatus: (key: string, text: string | undefined) => statuses.set(key, text),
          ...(options?.includeSetWidget === false
            ? {}
            : {
                setWidget: (key: string, content: unknown) => {
                  if (content === undefined) widgets.delete(key);
                  else widgets.set(key, content);
                },
              }),
          setHeader: () => {},
          setFooter: () => {},
          setEditorComponent: () => {},
          setWorkingMessage: () => {},
          confirm: async () => false,
        },
      } as unknown as ExtensionContext;
    },
    async emit(eventName: string, event: unknown, ctx: ExtensionContext): Promise<unknown[]> {
      const out: unknown[] = [];
      for (const fn of handlers.get(eventName) ?? []) {
        out.push(await fn(event, ctx));
      }
      return out;
    },
  };

  const pi = {
    on(name: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
      const list = handlers.get(name) ?? [];
      list.push(fn);
      handlers.set(name, list);
    },
    registerCommand(name: string, def: { description?: string; handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }) {
      commands.set(name, def);
    },
    registerTool() {},
    registerMessageRenderer() {},
    registerMarkdownTransformer() {},
    registerToolRenderer() {},
    registerShortcut() {},
    appendEntry(customType: string, data: unknown) {
      harness.entries.push({ type: "custom", customType, data });
    },
    getAllTools: () => [],
  } as unknown as ExtensionAPI;

  registerTeaBuiltinExtensions(pi, env);
  return harness;
}

function writeRun(runPath: string, workflowId: string, status: string, revision: number): void {
  writeFileSync(
    runPath,
    JSON.stringify({
      schema_version: "twl.run.v1",
      workflow_id: workflowId,
      run_id: "r1",
      run_ref: runPath,
      repo_root: "",
      runs_dir: ".custom/runs",
      status,
      revision,
      finish_reached: status === "completed",
      budget: { used: 1, limit: 3 },
      nodes: {
        step1: { id: "step1", spec: { execution: "coordinator" }, status: status === "completed" ? "done" : "running", attempts: [] },
      },
      updated_at: "2026-12-19T10:00:00Z",
    }),
    "utf8",
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("workflow observer extension self-check", () => {
  it("observes custom-dir runs, guards run.json, handles !tea-workflow followed by !git status, and respects detach/non-TUI", async () => {
    const harness = createHarness();
    const repo = makeTempDir("tea-wf-ext-repo-");
    const runDir = join(repo, ".custom", "runs", "sample-flow", "r1");
    mkdirSync(runDir, { recursive: true });
    const runPath = join(runDir, "run.json");
    writeRun(runPath, "sample-flow", "active", 1);

    const ctx = harness.makeCtx(repo, "tui");
    await harness.emit("session_start", {}, ctx);
    expect(harness.statuses.get("tea-workflow")).toBeUndefined();
    expect(harness.widgets.has("tea-workflow-active")).toBe(false);

    // !tea-workflow init followed by !git status still observes the workflow run on reload/before_agent_start
    harness.entries.push(
      {
        type: "message",
        message: {
          role: "bashExecution",
          command: `tea-workflow init --workflow wf.twl --repo-root . --run-id r1 --json`,
          output: JSON.stringify({ run_ref: ".custom/runs/sample-flow/r1/run.json" }),
        },
      },
      {
        type: "message",
        message: {
          role: "bashExecution",
          command: "git status",
          output: "On branch main",
        },
      },
    );
    await harness.emit("session_start", {}, ctx);
    expect(harness.widgets.has("tea-workflow-active")).toBe(true);
    expect(renderWorkflowWidgetText(harness)).toContain("sample-flow  0/1");
    expect(harness.statuses.get("tea-workflow")).toBeUndefined();

    // Repeated /reload does not append duplicate pin entries
    const pinCountBefore = harness.entries.filter(
      (e) => Boolean(e && typeof e === "object" && (e as { customType?: unknown }).customType === "tea-workflow-active-run"),
    ).length;
    await harness.emit("session_start", {}, ctx);
    const pinCountAfter = harness.entries.filter(
      (e) => Boolean(e && typeof e === "object" && (e as { customType?: unknown }).customType === "tea-workflow-active-run"),
    ).length;
    expect(pinCountAfter).toBe(pinCountBefore);

    // Guard blocks direct edit on the tracked custom run.json
    const blockResults = await harness.emit(
      "tool_call",
      { toolCallId: "tc-1", toolName: "write", input: { path: ".custom/runs/sample-flow/r1/run.json", content: "{}" } },
      ctx,
    );
    expect(blockResults.some((r) => Boolean(r && typeof r === "object" && (r as { block?: boolean }).block))).toBe(true);

    // Transition to completed notifies once, plays completion celebration widget, and clears on reload without replaying
    writeRun(runPath, "sample-flow", "completed", 2);
    await harness.emit("agent_settled", { aborted: false }, ctx);
    expect(harness.statuses.get("tea-workflow")).toBeUndefined();
    expect(harness.widgets.has("tea-workflow-active")).toBe(true);
    expect(renderWorkflowWidgetText(harness)).toContain("Workflow complete");
    expect(harness.notifications.filter((n) => n.text.includes('Workflow "sample-flow"'))).toHaveLength(1);

    // Reloading onto completed run clears widget and does NOT duplicate completion notice or replay celebration
    await harness.emit("session_start", {}, ctx);
    expect(harness.widgets.has("tea-workflow-active")).toBe(false);
    expect(harness.notifications.filter((n) => n.text.includes('Workflow "sample-flow"'))).toHaveLength(1);

    // Explicit /workflow detach stays detached across before_agent_start (zero prompt clobbering)
    writeRun(runPath, "sample-flow", "active", 3);
    const wfCmd = harness.commands.get("workflow");
    expect(wfCmd).toBeDefined();
    await wfCmd!.handler("detach", ctx);
    const promptOpts = { contextFiles: [], skills: [], sections: {} as Record<string, string> };
    const beforeResults = await harness.emit("before_agent_start", { systemPromptOptions: promptOpts }, ctx);
    expect(beforeResults.every((r) => !(r && typeof r === "object" && "systemPrompt" in r))).toBe(true);
    expect(harness.statuses.get("tea-workflow")).toBeUndefined();
    expect(harness.widgets.has("tea-workflow-active")).toBe(false);

    // Non-TUI / RPC mode never mounts widget and retains footer status badge fallback
    const printCtx = harness.makeCtx(repo, "print");
    await wfCmd!.handler(`attach "${runPath}"`, printCtx);
    expect(harness.widgets.has("tea-workflow-active")).toBe(false);
    expect(harness.statuses.get("tea-workflow")).toBe("[WF:sample-flow 0/1]");

    const rpcCtx = harness.makeCtx(repo, "rpc", { hasUI: true, includeSetWidget: true });
    await harness.emit("session_start", {}, rpcCtx);
    expect(harness.widgets.has("tea-workflow-active")).toBe(false);
    expect(harness.statuses.get("tea-workflow")).toBe("[WF:sample-flow 0/1]");

    // Non-widget TUI host (missing setWidget) also falls back to footer status badge
    const noWidgetCtx = harness.makeCtx(repo, "tui", { hasUI: true, includeSetWidget: false });
    await harness.emit("session_start", {}, noWidgetCtx);
    expect(harness.widgets.has("tea-workflow-active")).toBe(false);
    expect(harness.statuses.get("tea-workflow")).toBe("[WF:sample-flow 0/1]");
  });

  it("supports session_tree branch switching, persists explicit attach on auto-discovered runs, respects teaWorkflow=false opt-out, and reports TEA_WORKFLOW_BIN in doctor", async () => {
    const harness = createHarness();
    const repo = makeTempDir("tea-wf-branch-repo-");
    const runADir = join(repo, ".tea-workflow", "runs", "flow-a", "r1");
    const runBDir = join(repo, ".custom", "runs", "flow-b", "r1");
    mkdirSync(runADir, { recursive: true });
    mkdirSync(runBDir, { recursive: true });
    const runA = join(runADir, "run.json");
    const runB = join(runBDir, "run.json");
    writeRun(runA, "flow-a", "active", 1);
    writeRun(runB, "flow-b", "active", 1);

    const ctx = harness.makeCtx(repo, "tui");
    const wfCmd = harness.commands.get("workflow")!;

    // Auto-discovers flow-a on startup, and explicit /workflow attach persists the pin entry
    await harness.emit("session_start", {}, ctx);
    expect(renderWorkflowWidgetText(harness)).toContain("flow-a  0/1");
    expect(harness.statuses.get("tea-workflow")).toBeUndefined();
    await wfCmd.handler(`attach "${runA}"`, ctx);
    const branchA = [...harness.entries];
    expect(
      branchA.some((e) => Boolean(e && typeof e === "object" && (e as { customType?: unknown }).customType === "tea-workflow-active-run")),
    ).toBe(true);

    // Switch session_tree to branch B pinned to flow-b
    harness.entries = [{ type: "custom", customType: "tea-workflow-active-run", data: { runPath: runB } }];
    await harness.emit("session_tree", {}, ctx);
    expect(renderWorkflowWidgetText(harness)).toContain("flow-b  0/1");
    expect(harness.statuses.get("tea-workflow")).toBeUndefined();

    // Switch session_tree to branch C explicitly detached
    harness.entries = [{ type: "custom", customType: "tea-workflow-active-run", data: { runPath: null } }];
    await harness.emit("session_tree", {}, ctx);
    expect(harness.statuses.get("tea-workflow")).toBeUndefined();
    expect(harness.widgets.has("tea-workflow-active")).toBe(false);

    // Disable bundledExtensions.teaWorkflow -> observer clears UI and warns on /workflow
    harness.entries = branchA;
    writeFileSync(
      join(harness.teaHome, "tea.local.json"),
      JSON.stringify({ bundledExtensions: { teaWorkflow: false } }),
      "utf8",
    );
    await harness.emit("session_start", {}, ctx);
    expect(harness.statuses.get("tea-workflow")).toBeUndefined();
    expect(harness.widgets.has("tea-workflow-active")).toBe(false);

    // TEA_WORKFLOW_BIN override reflected in doctor (valid and missing)
    const customWf = join(repo, "custom-wf.sh");
    writeFileSync(customWf, "#!/bin/sh\necho tea-workflow 0.3.1\n", "utf8");
    chmodSync(customWf, 0o755);
    const validDoc = buildDoctorReport(repo, { ...harness.env, TEA_WORKFLOW_BIN: customWf });
    expect(validDoc.bundledTools.teaWorkflow).toEqual({ available: true, source: "env" });

    const missingDoc = buildDoctorReport(repo, { ...harness.env, TEA_WORKFLOW_BIN: join(repo, "missing-wf") });
    expect(missingDoc.bundledTools.teaWorkflow.available).toBe(false);
  });

  it("sanitizes terminal escape sequences in /wf show --raw and observer terminal-transition notifications", async () => {
    const harness = createHarness();
    const repo = makeTempDir("tea-wf-ext-esc-repo-");
    mkdirSync(join(repo, ".tea", "workflows"), { recursive: true });

    const osc52 = "\x1b]52;c;cHdu\x07";
    const csi = "\x1b[2J\x1b[31m";
    const bidi = "\u202e";
    const c1 = "\x9b31m";

    writeFileSync(
      join(repo, ".tea", "workflows", "raw-esc.twl"),
      `workflow "raw-esc" {\n  runs_dir = ".tea-workflow/runs"\n  entry = a\n  node a {\n    execution = "coordinator"\n    goal = "Check${osc52}${csi}${bidi}${c1}"\n    on "ok" -> finish\n  }\n}\n`,
      "utf8",
    );

    const ctx = harness.makeCtx(repo, "tui");
    const wfCmd = harness.commands.get("wf")!;
    await wfCmd.handler("show raw-esc --raw", ctx);
    const rawNote = harness.notifications[harness.notifications.length - 1]?.text ?? "";
    expect(rawNote).toContain('workflow "raw-esc"');
    for (const bad of ["\x1b", "\x07", "\x9b", bidi]) {
      expect(rawNote).not.toContain(bad);
    }

    // Terminal-transition notification sanitizes workflowId and runId from run.json
    const runDir = join(repo, ".custom", "runs", "esc-flow", "r1");
    mkdirSync(runDir, { recursive: true });
    const runPath = join(runDir, "run.json");
    const writeCraftedRun = (status: string, revision: number) => {
      writeFileSync(
        runPath,
        JSON.stringify({
          schema_version: "twl.run.v1",
          workflow_id: `wf${osc52}${csi}${bidi}\nmal`,
          run_id: `r1${osc52}\nid`,
          run_ref: runPath,
          repo_root: repo,
          runs_dir: ".custom/runs",
          status,
          revision,
          finish_reached: status === "completed",
          budget: { used: 0, limit: 1 },
          nodes: {
            a: { id: "a", spec: { execution: "coordinator" }, status: status === "completed" ? "done" : "running", attempts: [] },
          },
          updated_at: "2026-12-22T00:00:00Z",
        }),
        "utf8",
      );
    };
    writeCraftedRun("active", 1);
    await wfCmd.handler(`attach "${runPath}"`, ctx);
    writeCraftedRun("completed", 2);
    await harness.emit("agent_settled", { aborted: false }, ctx);

    const termNote = harness.notifications[harness.notifications.length - 1]?.text ?? "";
    expect(termNote).toContain('Workflow "wf mal" (r1 id) completed.');
    for (const bad of ["\x1b", "\x07", "\x9b", bidi, "\n", "\r"]) {
      expect(termNote).not.toContain(bad);
    }
  });

  it("skips redundant setWidget calls on unchanged stat hits and caches rendered active workflow widget lines by width", async () => {
    const harness = createHarness();
    const repo = makeTempDir("tea-wf-widget-cache-");
    const runDir = join(repo, ".tea-workflow", "runs", "cache-flow", "r1");
    mkdirSync(runDir, { recursive: true });
    const runPath = join(runDir, "run.json");
    writeRun(runPath, "cache-flow", "active", 1);

    let setWidgetCalls = 0;
    let lastFactory: ((tui: unknown, theme: unknown) => { render(w: number): string[]; invalidate(): void }) | undefined;
    const baseCtx = harness.makeCtx(repo, "tui");
    const ctx = {
      ...baseCtx,
      ui: {
        ...baseCtx.ui,
        setWidget(key: string, content: unknown) {
          if (key === "tea-workflow-active" && typeof content === "function") {
            setWidgetCalls += 1;
            lastFactory = content as typeof lastFactory;
          }
          (baseCtx.ui as { setWidget: (k: string, c: unknown) => void }).setWidget(key, content);
        },
      },
    } as unknown as ExtensionContext;

    await harness.emit("session_start", {}, ctx);
    expect(setWidgetCalls).toBe(1);

    // Unchanged run.json across before_agent_start / tool_result / agent_settled must NOT recreate the widget
    await harness.emit("before_agent_start", { systemPromptOptions: { contextFiles: [], skills: [], sections: {} } }, ctx);
    await harness.emit("tool_result", { toolName: "bash", isError: false, input: { command: "echo hi" }, content: "hi" }, ctx);
    await harness.emit("agent_settled", { aborted: false }, ctx);
    expect(setWidgetCalls).toBe(1);

    // Mounted widget component caches lines at identical width and invalidates on width change or invalidate()
    const comp = lastFactory!(undefined, { fg: (_c: string, s: string) => s, bold: (s: string) => s });
    const l80a = comp.render(80);
    expect(comp.render(80)).toBe(l80a);
    const l60 = comp.render(60);
    expect(l60).not.toBe(l80a);
    comp.invalidate();
    expect(comp.render(60)).not.toBe(l60);

    // Passing a distinct ctx.ui instance on an unchanged stat hit must re-sync the widget
    let altSetWidgetCalls = 0;
    const altCtx = {
      ...baseCtx,
      ui: {
        ...baseCtx.ui,
        setWidget(key: string, content: unknown) {
          if (key === "tea-workflow-active" && typeof content === "function") altSetWidgetCalls += 1;
          (baseCtx.ui as { setWidget: (k: string, c: unknown) => void }).setWidget(key, content);
        },
      },
    } as unknown as ExtensionContext;
    await harness.emit("agent_settled", { aborted: false }, altCtx);
    expect(altSetWidgetCalls).toBe(1);

    // Modifying run.json deterministically invalidates statKey (even on coarse-mtime FS) and updates widget output
    writeRun(runPath, "cache-flow", "blocked", 10);
    const future = new Date(Date.now() + 5_000);
    utimesSync(runPath, future, future);
    await harness.emit("agent_settled", { aborted: false }, ctx);
    expect(setWidgetCalls).toBe(2);
    const updatedComp = lastFactory!(undefined, { fg: (_c: string, s: string) => s, bold: (s: string) => s });
    expect(updatedComp.render(80).join("\n")).toContain("blocked");
  });

  it("auto-pins runs on successful bash/powershell tool_result, skips pinning on isError=true while refreshing tracked run, and clears UI/state on session_shutdown", async () => {
    const harness = createHarness();
    const repo = makeTempDir("tea-wf-toolres-shutdown-");
    const runDir1 = join(repo, ".tea-workflow", "runs", "pin-flow", "r1");
    const runDir2 = join(repo, ".tea-workflow", "runs", "pin-flow", "r2");
    mkdirSync(runDir1, { recursive: true });
    mkdirSync(runDir2, { recursive: true });
    const runPath1 = join(runDir1, "run.json");
    const runPath2 = join(runDir2, "run.json");
    writeRun(runPath1, "pin-flow", "active", 1);
    writeRun(runPath2, "pin-flow", "active", 1);

    const ctx = harness.makeCtx(repo, "tui");

    // 1. Failed bash tool_result (isError: true) does NOT auto-pin an untracked run
    await harness.emit(
      "tool_result",
      {
        toolName: "bash",
        isError: true,
        input: { command: "tea-workflow init --workflow review-cycle --json" },
        content: JSON.stringify({ run_ref: ".tea-workflow/runs/pin-flow/r1/run.json" }),
      },
      ctx,
    );
    expect(harness.statuses.get("tea-workflow")).toBeUndefined();
    expect(harness.widgets.get("tea-workflow-active")).toBeUndefined();

    // 2. Successful bash tool_result auto-pins the run and updates status & widget
    await harness.emit(
      "tool_result",
      {
        toolName: "bash",
        isError: false,
        input: { command: "tea-workflow init --workflow review-cycle --json" },
        content: [{ type: "text", text: JSON.stringify({ run_ref: ".tea-workflow/runs/pin-flow/r1/run.json" }) }],
      },
      ctx,
    );
    expect(harness.widgets.get("tea-workflow-active")).toBeDefined();
    expect(renderWorkflowWidgetText(harness)).toContain("pin-flow");
    expect(harness.statuses.get("tea-workflow")).toBeUndefined();

    // 3. isError: true does NOT switch tracked run to r2, but still refreshes the already-tracked r1 snapshot
    writeRun(runPath1, "pin-flow", "blocked", 5);
    const future = new Date(Date.now() + 5_000);
    utimesSync(runPath1, future, future);
    await harness.emit(
      "tool_result",
      {
        toolName: "powershell",
        isError: true,
        input: { command: "tea-workflow init --workflow review-cycle --json" },
        content: JSON.stringify({ run_ref: ".tea-workflow/runs/pin-flow/r2/run.json" }),
      },
      ctx,
    );
    expect(renderWorkflowWidgetText(harness)).toContain("Blocked");
    expect(harness.statuses.get("tea-workflow")).toBeUndefined();

    // Verify RPC fallback surfaces BLOCKED in footer status badge when widget cannot mount
    const rpcCtx = harness.makeCtx(repo, "rpc", { hasUI: true, includeSetWidget: true });
    await harness.emit("before_agent_start", { systemPromptOptions: { contextFiles: [], skills: [], sections: {} } }, rpcCtx);
    expect(harness.statuses.get("tea-workflow")).toContain("BLOCKED");

    // 4. session_shutdown clears status, widget, and tracked run state
    await harness.emit("session_shutdown", {}, ctx);
    expect(harness.statuses.get("tea-workflow")).toBeUndefined();
    expect(harness.widgets.get("tea-workflow-active")).toBeUndefined();

    // Subsequent agent_settled with no active session does not resurrect cleared tracked run
    await harness.emit("agent_settled", { aborted: false }, ctx);
    expect(harness.statuses.get("tea-workflow")).toBeUndefined();
  });
});
