import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it } from "vitest";
import { approveProjectTrust } from "../../src/core/trust-ledger.js";
import { type FooterThemeAdapter, measureVisibleWidth } from "../../src/core/tui-footer.js";
import { BUILTIN_WORKFLOW_TEMPLATES } from "../../src/core/workflow/builtin-templates.js";
import { discoverWorkflowCatalog } from "../../src/core/workflow/catalog.js";
import { renderWorkflowActiveWidgetLines } from "../../src/core/workflow/run-render.js";
import {
  type WorkflowRunSnapshot,
  discoverActiveWorkflowRuns,
  readWorkflowRunSnapshot,
} from "../../src/core/workflow/run-snapshot.js";
import type { WorkflowObserverController } from "../../src/extensions/workflow/active-run-state.js";
import {
  dispatchWorkflowSlashCommand,
  getWorkflowArgumentCompletions,
} from "../../src/extensions/workflow/workflow-commands.js";
import {
  checkWorkflowMutationGuard,
  handleWorkflowStartToolAction,
  launchWorkflowFromCommand,
} from "../../src/extensions/workflow/workflow-launch.js";
import {
  type WorkflowPanelAction,
  WorkflowDashboardOverlay,
  openWorkflowDashboardOverlay,
} from "../../src/extensions/workflow/workflow-panel.js";
import { handleWorkflowAmendSubcommand } from "../../src/extensions/workflow/workflow-run-commands.js";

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

const plainTheme: FooterThemeAdapter = {
  fg: (_color, text) => text,
  bold: (text) => text,
};

function writeSampleRun(dir: string, overrides?: Partial<Record<string, unknown>>): WorkflowRunSnapshot {
  const runDir = join(dir, ".tea-workflow", "runs", "review-cycle", "run-01");
  mkdirSync(runDir, { recursive: true });
  const runPath = join(runDir, "run.json");
  const payload = {
    schema_version: "twl.run.v1",
    workflow_id: "review-cycle",
    run_id: "run-01",
    run_ref: ".tea-workflow/runs/review-cycle/run-01/run.json",
    repo_root: dir,
    runs_dir: ".tea-workflow/runs",
    status: "active",
    revision: 4,
    finish_reached: false,
    budget: { used: 1, limit: 3 },
    nodes: {
      write: {
        status: "done",
        spec: { execution: "coordinator", skill: "write-plan", readonly: false, max_visits: 4 },
        attempts: [{ id: "write#1", status: "completed" }],
      },
      review: {
        status: "running",
        spec: { execution: "delegated", skill: "review-code", readonly: true, max_visits: 4 },
        attempts: [
          {
            id: "review#1",
            status: "bound",
            execution: { body: "tea-subagent:code-reviewer:openai/gpt-5" },
          },
        ],
      },
      gate: {
        status: "pending",
        spec: { execution: "coordinator", skill: "using-tea-stack", readonly: false, max_visits: 4 },
        attempts: [],
      },
    },
    decisions: {},
    updated_at: "2026-12-19T00:00:00Z",
    ...overrides,
  };
  writeFileSync(runPath, JSON.stringify(payload, null, 2), "utf8");
  return readWorkflowRunSnapshot(runPath)!;
}

describe("Workflow TUI panel, live node rail widget, and slash completions", () => {
  it("renders compact node rail in live widget and respects narrow widths", () => {
    const repo = makeTempDir("tea-wf-rail-");
    const snap = writeSampleRun(repo);
    expect(snap.nodes.map((n) => `${n.nodeId}:${n.status}:${n.visits}`)).toEqual([
      "write:done:1",
      "review:running:1",
      "gate:pending:0",
    ]);

    const wide = renderWorkflowActiveWidgetLines(snap, 140, plainTheme);
    expect(wide).toHaveLength(1);
    expect(wide[0]).toContain("▸ /wf  review-cycle  1/3   ●  review (@tea-subagent:code-reviewer:openai/gpt-5)");
    expect(wide[0]).toContain("✓ write  →  ● review  →  · gate");
    expect(wide[0]).toContain("/wf");

    const regular = renderWorkflowActiveWidgetLines(snap, 80, plainTheme);
    expect(regular).toHaveLength(1);
    expect(measureVisibleWidth(regular[0]!)).toBeLessThanOrEqual(80);
    expect(regular[0]).toContain("▸ /wf  review-cycle  1/3   ●  review");

    const narrow = renderWorkflowActiveWidgetLines(snap, 48, plainTheme);
    expect(narrow).toHaveLength(1);
    expect(measureVisibleWidth(narrow[0]!)).toBeLessThanOrEqual(48);
  });

  it("drives Run tab and Catalog tab hotkeys idempotently, supports CRLF & short viewports, and honors ctx.signal abort", async () => {
    const repo = makeTempDir("tea-wf-panel-");
    const teaHome = makeTempDir("tea-wf-panel-home-");
    const activeRun = writeSampleRun(repo, {
      decisions: {
        "dec-1": { id: "dec-1", node_id: "write", status: "pending", prompt: "Ship v1 or split PR?" },
      },
    });
    const catalog = discoverWorkflowCatalog({ cwd: repo, teaHome });

    // Run tab hotkey matrix (fresh instance per terminal action) + double-done idempotency
    for (const [key, expected] of [
      ["a", "answer"],
      ["m", "amend"],
      ["r", "resume"],
      ["x", "stop"],
      ["d", "detach"],
    ] as const) {
      let renders = 0;
      const emitted: WorkflowPanelAction[] = [];
      const ov = new WorkflowDashboardOverlay(
        { requestRender: () => { renders += 1; }, terminal: { rows: 24, columns: 90 } },
        plainTheme,
        { activeRun, discoveredRuns: [activeRun], catalog, loadPreview: async () => "CARD" },
        (a) => emitted.push(a),
      );
      if (key === "a") {
        expect(ov.capturesViewportInput).toBe(true);
        const lines = ov.render(90).map(stripTerminalSequences);
        expect(lines.every((l) => measureVisibleWidth(l) <= 90)).toBe(true);
        const text = lines.join("\n");
        expect(lines[0]).toMatch(/^ ╌ Workflows /);
        expect(lines[2]).toBe("");
        expect(lines.at(-3)).toBe("");
        expect(lines.at(-2)).toMatch(/^  /);
        expect(lines.at(-1)).toMatch(/^ ╌+/);
        expect(text).not.toContain("╭");
        expect(text).toContain("[Active Run]");
        expect(text).toContain("DECISION");
        expect(text).toContain("✓ write");
        expect(text).toContain("● review");
        expect(text).toContain("Ship v1 or split PR?");
      }
      const rendersBefore = renders;
      ov.handleInput(key);
      ov.handleInput("q"); // ignored after closed
      expect(emitted.map((a) => a.kind)).toEqual([expected]);
      expect(renders).toBe(rendersBefore);
    }

    // Catalog tab preview toggle ('v'), CRLF sanitization, short viewport height, and hotkeys
    const previewCalls: string[] = [];
    const catActions: WorkflowPanelAction[] = [];
    const catOverlay = new WorkflowDashboardOverlay(
      { requestRender: () => {}, terminal: { rows: 12, columns: 80 } },
      plainTheme,
      {
        activeRun: null,
        discoveredRuns: [],
        catalog,
        loadPreview: async (entry, mode) => {
          previewCalls.push(`${entry.name}:${mode}`);
          return mode === "raw" ? `RAW:${entry.name}\r\nline2\tcol` : `CARD:${entry.name}\r\nline2`;
        },
      },
      (a) => catActions.push(a),
    );
    await new Promise((r) => setTimeout(r, 10));
    const cardRendered = catOverlay.render(80).map(stripTerminalSequences);
    expect(cardRendered.length).toBeLessThanOrEqual(9); // 12 - 3 reserved outer rows (compact chrome)
    expect(cardRendered.every((l) => !l.includes("\r") && measureVisibleWidth(l) <= 80)).toBe(true);
    expect(cardRendered.join("\n")).toContain("CARD:review-cycle");
    expect(cardRendered.at(-1)).toContain("Esc close");

    // Ultra-short terminals (8..10 rows) stay strictly inside terminalRows and keep footer hints visible
    for (const shortRows of [2, 8, 10]) {
      const tinyOv = new WorkflowDashboardOverlay(
        { requestRender: () => {}, terminal: { rows: shortRows, columns: 80 } },
        plainTheme,
        { activeRun, discoveredRuns: [activeRun], catalog, loadPreview: async () => "CARD" },
        () => {},
      );
      const tinyLines = tinyOv.render(80).map(stripTerminalSequences);
      expect(tinyLines.length).toBeLessThanOrEqual(shortRows);
      expect(tinyLines.at(-1)).toContain("Esc close");
      tinyOv.dispose();
    }

    catOverlay.handleInput("v");
    await new Promise((r) => setTimeout(r, 10));
    const rawRendered = catOverlay.render(80).map(stripTerminalSequences).join("\n");
    expect(rawRendered).toContain("RAW:review-cycle");
    expect(rawRendered).not.toContain("\r");
    expect(previewCalls).toEqual(["review-cycle:card", "review-cycle:raw"]);

    catOverlay.handleInput("\r");
    expect(catActions).toEqual([{ kind: "run", name: "review-cycle" }]);

    // Shift+Tab switches tabs and Ctrl+C closes inline panel cleanly
    const keyActions: WorkflowPanelAction[] = [];
    const keyOv = new WorkflowDashboardOverlay(
      { requestRender: () => {}, terminal: { rows: 20, columns: 80 } },
      plainTheme,
      { activeRun, discoveredRuns: [activeRun], catalog, loadPreview: async () => "CARD" },
      (a) => keyActions.push(a),
    );
    // Run tab supports PageDown/End/G/Home/g and mouse wheel scrolling + scroll indicator
    const runFirst = keyOv.render(80).map(stripTerminalSequences).join("\n");
    expect(runFirst).toContain("(1-");
    expect(keyOv.handleMouse({ type: "wheel", wheelDelta: 3 })).toEqual({ handled: true });
    keyOv.handleInput("G");
    expect(keyOv.render(80).map(stripTerminalSequences).join("\n")).toContain("Run file:");
    keyOv.handleInput("g");
    keyOv.handleInput("\x1b[Z"); // Shift+Tab -> Catalog
    const catText = keyOv.render(80).map(stripTerminalSequences).join("\n");
    expect(catText).toContain(`[Catalog (${catalog.length})]`);
    expect(catText).toContain("Tab run");
    keyOv.handleInput("\x03"); // Ctrl+C -> close
    expect(keyActions).toEqual([{ kind: "close" }]);
    keyOv.dispose();

    // discoverActiveWorkflowRuns({ includeBlocked: true }) surfaces blocked runs for /wf dashboard
    const blockedRepo = makeTempDir("tea-wf-blocked-");
    writeSampleRun(blockedRepo, { status: "blocked", block_reason: "needs review" });
    expect(discoverActiveWorkflowRuns(blockedRepo)).toHaveLength(0);
    expect(discoverActiveWorkflowRuns(blockedRepo, { includeBlocked: true })).toHaveLength(1);

    // openWorkflowDashboardOverlay mounts inline (no overlay: true)
    let capturedOpts: unknown = "unset";
    const inlineCtx = {
      hasUI: true,
      mode: "tui",
      ui: {
        custom: async (_factory: unknown, opts?: unknown) => {
          capturedOpts = opts;
          return { kind: "close" as const };
        },
      },
    } as unknown as ExtensionContext;
    await openWorkflowDashboardOverlay(inlineCtx, {
      activeRun: null,
      discoveredRuns: [],
      catalog,
      loadPreview: async () => "",
    });
    expect(capturedOpts).toBeUndefined();

    // AbortSignal dismisses live overlay cleanly and blocks pre-aborted openWorkflowDashboardOverlay
    const ac = new AbortController();
    const abortActions: WorkflowPanelAction[] = [];
    const abortOv = new WorkflowDashboardOverlay(
      { requestRender: () => {}, terminal: { rows: 20, columns: 80 } },
      plainTheme,
      { activeRun: null, discoveredRuns: [], catalog, loadPreview: async () => "ok", signal: ac.signal },
      (a) => abortActions.push(a),
    );
    ac.abort();
    expect(abortActions).toEqual([{ kind: "close" }]);
    abortOv.dispose();

    const abortedTuiCtx = {
      hasUI: true,
      mode: "tui",
      signal: ac.signal,
      ui: { custom: async () => ({ kind: "run", name: "review-cycle" }) },
    } as unknown as ExtensionContext;
    expect(
      await openWorkflowDashboardOverlay(abortedTuiCtx, {
        activeRun: null,
        discoveredRuns: [],
        catalog,
        loadPreview: async () => "",
      }),
    ).toBeNull();

    // Pre-aborted input.signal (with ctx.signal unset) returns null without mounting ui.custom
    let customMounted = false;
    const noSignalCtx = {
      hasUI: true,
      mode: "tui",
      ui: {
        custom: async () => {
          customMounted = true;
          return { kind: "run" as const, name: "review-cycle" };
        },
      },
    } as unknown as ExtensionContext;
    expect(
      await openWorkflowDashboardOverlay(noSignalCtx, {
        activeRun: null,
        discoveredRuns: [],
        catalog,
        loadPreview: async () => "",
        signal: ac.signal,
      }),
    ).toBeNull();
    expect(customMounted).toBe(false);

    // Direct construction with an already-aborted signal resolves done({ kind: "close" }) via microtask instead of hanging
    const preAbortedDone = await new Promise<WorkflowPanelAction>((resolveDone) => {
      const ov = new WorkflowDashboardOverlay(
        { requestRender: () => {}, terminal: { rows: 20, columns: 80 } },
        plainTheme,
        { activeRun: null, discoveredRuns: [], catalog, loadPreview: async () => "ok", signal: ac.signal },
        (a) => resolveDone(a),
      );
      ov.dispose();
    });
    expect(preAbortedDone).toEqual({ kind: "close" });
  });

  it("prevents stale preview races onto discovered_run/cached rows, aborts superseded loads, checks completions & teaWorkflow=false, and treats amend cancel cleanly", async () => {
    const repo = makeTempDir("tea-wf-comp-");
    const teaHome = makeTempDir("tea-wf-comp-home-");
    mkdirSync(join(repo, ".tea", "workflows"), { recursive: true });
    writeFileSync(join(repo, ".tea", "workflows", "alpha-flow.twl"), BUILTIN_WORKFLOW_TEMPLATES[0]!.sourceText, "utf8");
    const discovered = writeSampleRun(repo);
    const catalog = discoverWorkflowCatalog({ cwd: repo, teaHome });

    // Non-TUI guard: openWorkflowDashboardOverlay returns null outside interactive TUI mode
    const printCtx = { hasUI: false, mode: "print", ui: { custom: async () => ({ kind: "close" }) } } as unknown as ExtensionContext;
    expect(
      await openWorkflowDashboardOverlay(printCtx, {
        activeRun: null,
        discoveredRuns: [discovered],
        catalog,
        loadPreview: async () => "",
      }),
    ).toBeNull();

    // Stale async preview race onto discovered_run row + AbortSignal propagation
    let resolveSlow!: (v: string) => void;
    const slowPromise = new Promise<string>((resolve) => { resolveSlow = resolve; });
    const capturedSignals: AbortSignal[] = [];
    const picked: WorkflowPanelAction[] = [];
    const overlay = new WorkflowDashboardOverlay(
      { requestRender: () => {}, terminal: { rows: 24, columns: 90 } },
      plainTheme,
      {
        activeRun: null,
        discoveredRuns: [discovered],
        catalog,
        loadPreview: async (entry, _mode, signal) => {
          capturedSignals.push(signal);
          return entry.name === "alpha-flow" ? slowPromise : `FAST:${entry.name}`;
        },
      },
      (action) => picked.push(action),
    );
    // Move directly from alpha-flow (in-flight) -> review-cycle -> discovered_run row
    overlay.handleInput("j");
    overlay.handleInput("j");
    expect(capturedSignals[0]?.aborted).toBe(true);
    resolveSlow("STALE:alpha-flow");
    await new Promise((r) => setTimeout(r, 10));
    const onDiscovered = overlay.render(90).map(stripTerminalSequences).join("\n");
    expect(onDiscovered).toContain("Workflow: review-cycle (run: run-01)");
    expect(onDiscovered).not.toContain("STALE:alpha-flow");

    overlay.handleInput("\r");
    expect(picked).toEqual([{ kind: "attach", runPath: discovered.runPath }]);

    // Slash completions: subcommands, "show ", "run ", "--raw", post-name args, and teaWorkflow=false opt-out
    const env = { ...process.env, TEA_HOME: teaHome };
    const cache = { cwd: "", atMs: 0, entries: [] as never[] };
    expect(getWorkflowArgumentCompletions("re", repo, env, cache)?.map((h) => h.value)).toEqual(["resume"]);
    expect(getWorkflowArgumentCompletions("show ", repo, env, cache)?.map((h) => h.value)).toEqual([
      "show alpha-flow",
      "show review-cycle",
    ]);
    expect(getWorkflowArgumentCompletions("run ", repo, env, cache)?.map((h) => h.value)).toEqual([
      "run alpha-flow",
      "run review-cycle",
    ]);
    expect(getWorkflowArgumentCompletions("run review-cycle ", repo, env, cache)?.map((h) => h.value)).toEqual([
      "run review-cycle goal=",
      "run review-cycle request_ref=",
      "run review-cycle scope=",
    ]);
    expect(getWorkflowArgumentCompletions('run review-cycle goal="fix auth" ', repo, env, cache)?.map((h) => h.value)).toEqual([
      'run review-cycle goal="fix auth" request_ref=',
      'run review-cycle goal="fix auth" scope=',
    ]);
    expect(getWorkflowArgumentCompletions("run review-cycle sc", repo, env, cache)?.map((h) => h.value)).toEqual([
      "run review-cycle scope=",
    ]);
    expect(getWorkflowArgumentCompletions("run review-cycle scope=docs", repo, env, cache)).toBeNull();
    expect(getWorkflowArgumentCompletions('run review-cycle goal="open quote', repo, env, cache)).toBeNull();
    expect(getWorkflowArgumentCompletions("show alpha-flow --", repo, env, cache)?.map((h) => h.value)).toEqual([
      "show alpha-flow --raw",
    ]);
    expect(getWorkflowArgumentCompletions("show alpha-flow --raw ", repo, env, cache)).toBeNull();

    const optOutHome = makeTempDir("tea-wf-comp-off-");
    writeFileSync(join(optOutHome, "tea.local.json"), JSON.stringify({ bundledExtensions: { teaWorkflow: false } }), "utf8");
    expect(getWorkflowArgumentCompletions("run ", repo, { ...process.env, TEA_HOME: optOutHome })).toBeNull();

    // Interactive amend cancellation exits quietly without emitting a Usage warning
    const notifications: string[] = [];
    const amendCtx = {
      cwd: repo,
      hasUI: true,
      mode: "tui",
      sessionManager: { getBranch: () => [], getEntries: () => [], getLeafId: () => null },
      ui: { notify: (t: string) => notifications.push(t), input: async () => undefined },
    } as unknown as ExtensionContext;
    const observerStub = {
      getTrackedPath: () => discovered.runPath,
    } as unknown as WorkflowObserverController;
    await handleWorkflowAmendSubcommand("", amendCtx, observerStub, env);
    expect(notifications).toEqual([]);
  });

  it("drives Launch Sheet with enum/bool selects, in-place retry, Esc cancel safety, and preflight-before-confirm workflow_step(start)", async () => {
    const repo = makeTempDir("tea-wf-launch-repo-");
    const teaHome = makeTempDir("tea-wf-launch-home-");
    const env = { ...process.env, TEA_HOME: teaHome };
    mkdirSync(join(teaHome, "workflows"), { recursive: true });
    mkdirSync(join(repo, ".tea", "workflows"), { recursive: true });

    const multiTwl = [
      'workflow "deploy-check" {',
      '  runs_dir = ".tea-workflow/runs"',
      "  entry = work",
      "  request {",
      '    required = ["goal", "mode", "retries"]',
      "    defaults { dry_run = false }",
      "    types {",
      "      goal: string",
      '      mode: enum("fast", "strict")',
      "      retries: int",
      "      dry_run: bool",
      "    }",
      "  }",
      "  node work {",
      '    execution = "coordinator"',
      '    skill = "tdd"',
      '    goal = "Verify deploy"',
      "    write_scope = request.scope",
      '    on "ok" -> finish',
      "  }",
      "}",
    ].join("\n");
    writeFileSync(join(teaHome, "workflows", "deploy-check.twl"), multiTwl, "utf8");
    writeFileSync(join(repo, ".tea", "workflows", "proj-deploy.twl"), multiTwl, "utf8");

    let pinnedPath: string | null = null;
    const sentMessages: string[] = [];
    const piStub = {
      sendUserMessage: (text: string) => sentMessages.push(text),
    } as unknown as ExtensionAPI;
    const observerStub = {
      getTrackedPath: () => pinnedPath,
      pinRun: (_ctx: ExtensionContext, runPath: string) => {
        pinnedPath = runPath;
        return readWorkflowRunSnapshot(runPath);
      },
      isEnabled: () => true,
    } as unknown as WorkflowObserverController;

    // 1. Launch Sheet: Esc cancel leaves zero run.json files
    const cancelNotes: string[] = [];
    const cancelCtx = {
      cwd: repo,
      hasUI: true,
      mode: "tui",
      sessionManager: { getBranch: () => [], getEntries: () => [], getSessionId: () => "s1", getLeafId: () => null },
      ui: {
        notify: (t: string) => cancelNotes.push(t),
        select: async () => undefined,
        input: async () => undefined,
        confirm: async () => true,
      },
    } as unknown as ExtensionContext;
    await launchWorkflowFromCommand({ pi: piStub, rawRest: "deploy-check", ctx: cancelCtx, observer: observerStub, env });
    expect(discoverActiveWorkflowRuns(repo)).toHaveLength(0);
    expect(pinnedPath).toBeNull();

    // 2. Launch Sheet: edit goal, enum mode, invalid int retry ("abc" -> "3"), bool dry_run, scope, then Start
    const sheetNotifications: string[] = [];
    const selectScript: Array<(options: string[]) => string | undefined> = [
      (opts) => opts.find((o) => o.includes("goal")),
      (opts) => opts.find((o) => o.includes("mode")),
      (opts) => opts.find((o) => o === "strict"),
      (opts) => opts.find((o) => o.includes("retries")),
      (opts) => opts.find((o) => o.includes("retries")),
      (opts) => opts.find((o) => o.includes("dry_run")),
      (opts) => opts.find((o) => o === "true"),
      (opts) => opts.find((o) => o.startsWith("Scope:")),
      (opts) => opts[0], // All required filled -> "▶ Start workflow" is at index 0
    ];
    const inputQueue = ["Ship release", "abc", "3", "src/auth, tests"];
    const sheetCtx = {
      cwd: repo,
      hasUI: true,
      mode: "tui",
      sessionManager: { getBranch: () => [], getEntries: () => [], getSessionId: () => "s2", getLeafId: () => null },
      ui: {
        notify: (t: string) => sheetNotifications.push(t),
        select: async (_title: string, options: string[]) => selectScript.shift()?.(options),
        input: async () => inputQueue.shift(),
        confirm: async () => true,
      },
    } as unknown as ExtensionContext;
    await launchWorkflowFromCommand({
      pi: piStub,
      rawRest: "deploy-check",
      ctx: sheetCtx,
      observer: observerStub,
      env,
      preferLaunchSheet: true,
    });
    expect(sheetNotifications.some((n) => n.includes("expects int"))).toBe(true);
    expect(pinnedPath).not.toBeNull();
    expect(sentMessages).toHaveLength(1);
    const snapAfterSheet = readWorkflowRunSnapshot(pinnedPath!);
    expect(snapAfterSheet?.status).toBe("active");

    // 2b. /wf run on a [project] workflow in TUI mode gates via ctx.ui.confirm (decline & approve)
    const projConfirmRepo = makeTempDir("tea-wf-proj-confirm-");
    mkdirSync(join(projConfirmRepo, ".tea", "workflows"), { recursive: true });
    writeFileSync(join(projConfirmRepo, ".tea", "workflows", "proj-deploy.twl"), multiTwl, "utf8");
    pinnedPath = null;
    sentMessages.length = 0;
    const projNotes: string[] = [];
    const projConfirmCalls: Array<{ title: string; body: string; opts?: unknown }> = [];
    let projConfirmApprove = false;
    const projCmdCtx = {
      cwd: projConfirmRepo,
      hasUI: true,
      mode: "tui",
      sessionManager: { getBranch: () => [], getEntries: () => [], getSessionId: () => "s2b", getLeafId: () => null },
      ui: {
        notify: (t: string) => projNotes.push(t),
        confirm: async (title: string, body: string, opts?: unknown) => {
          projConfirmCalls.push({ title, body, opts });
          return projConfirmApprove;
        },
      },
    } as unknown as ExtensionContext;

    // Decline: creates no run.json, pins nothing, sends 0 followUp messages, and notifies cancelled
    await launchWorkflowFromCommand({
      pi: piStub,
      rawRest: 'proj-deploy scope=src/auth goal="Check auth" mode=strict retries=2',
      ctx: projCmdCtx,
      observer: observerStub,
      env,
    });
    expect(projConfirmCalls).toHaveLength(1);
    expect(projConfirmCalls[0]?.title).toBe("Run repository workflow?");
    expect(projConfirmCalls[0]?.body).toContain("Workflow Preview: proj-deploy [project]");
    expect(projConfirmCalls[0]?.body).toContain("Scope:   src/auth");
    expect(projConfirmCalls[0]?.body).toContain("Params:");
    expect(projConfirmCalls[0]?.body).toContain("Check auth");
    expect(discoverActiveWorkflowRuns(projConfirmRepo)).toHaveLength(0);
    expect(pinnedPath).toBeNull();
    expect(sentMessages).toHaveLength(0);
    expect(projNotes.some((n) => n.includes("cancelled"))).toBe(true);

    // Approve: initializes and pins run, and sends 1 kickoff followUp message
    projConfirmApprove = true;
    await launchWorkflowFromCommand({
      pi: piStub,
      rawRest: 'proj-deploy scope=src/auth goal="Check auth" mode=strict retries=2',
      ctx: projCmdCtx,
      observer: observerStub,
      env,
    });
    expect(projConfirmCalls).toHaveLength(2);
    expect(discoverActiveWorkflowRuns(projConfirmRepo)).toHaveLength(1);
    expect(pinnedPath).not.toBeNull();
    expect(sentMessages).toHaveLength(1);
    expect(readWorkflowRunSnapshot(pinnedPath!)?.status).toBe("active");

    // 3. handleWorkflowStartToolAction: active run guard blocks starting a second run
    const blockedActive = await handleWorkflowStartToolAction({
      params: { workflow: "deploy-check", params: { goal: "g", mode: "fast", retries: 1 } },
      ctx: sheetCtx,
      observer: observerStub,
      env,
    });
    expect(blockedActive.isError).toBe(true);
    expect(blockedActive.content[0]?.text).toMatch(/already/i);

    // Clear pinnedPath for start tool security & preflight-before-confirm tests
    pinnedPath = null;
    let confirmCount = 0;
    let lastConfirmBody = "";
    let confirmResult = false;
    const toolTuiCtx = {
      cwd: repo,
      hasUI: true,
      mode: "tui",
      sessionManager: { getBranch: () => [], getEntries: () => [], getSessionId: () => "s3", getLeafId: () => null },
      ui: {
        notify: () => {},
        confirm: async (_title: string, body: string) => {
          confirmCount += 1;
          lastConfirmBody = body;
          return confirmResult;
        },
      },
    } as unknown as ExtensionContext;

    // Invalid enum fails BEFORE confirm (confirmCount stays 0)
    const badEnum = await handleWorkflowStartToolAction({
      params: { workflow: "proj-deploy", params: { goal: "x", mode: "turbo", retries: 2 } },
      ctx: toolTuiCtx,
      observer: observerStub,
      env,
    });
    expect(badEnum.isError).toBe(true);
    expect(confirmCount).toBe(0);

    // Valid params -> TUI confirm shows full previewCard + scope + params; cancel leaves pinnedPath null
    const declined = await handleWorkflowStartToolAction({
      params: { workflow: "proj-deploy", params: { goal: "Check auth", mode: "strict", retries: 2 }, scope: ["src/auth"] },
      ctx: toolTuiCtx,
      observer: observerStub,
      env,
    });
    expect(declined.isError).toBe(true);
    expect(confirmCount).toBe(1);
    expect(lastConfirmBody).toContain("Workflow Preview: proj-deploy [project]");
    expect(lastConfirmBody).toContain("RunsDir: .tea-workflow/runs");
    expect(lastConfirmBody).toContain("Scope:   src/auth");
    expect(pinnedPath).toBeNull();

    // Non-TUI untrusted [project] fails closed on trust BEFORE missing-param check
    const printCtx = {
      cwd: repo,
      hasUI: false,
      mode: "print",
      sessionManager: { getBranch: () => [], getEntries: () => [], getSessionId: () => "s4", getLeafId: () => null },
      ui: { notify: () => {} },
    } as unknown as ExtensionContext;
    const untrustedStart = await handleWorkflowStartToolAction({
      params: { workflow: "proj-deploy", params: {}, confirmed: true },
      ctx: printCtx,
      observer: observerStub,
      env,
    });
    expect(untrustedStart.isError).toBe(true);
    expect(untrustedStart.content[0]?.text).toContain("tea trust approve");

    // Approved trust + confirmed=true succeeds in headless mode with JSON-typed params
    approveProjectTrust(teaHome, repo);
    const headlessUnconfirmed = await handleWorkflowStartToolAction({
      params: { workflow: "proj-deploy", params: { goal: "Ship", mode: "fast", retries: 1 } },
      ctx: printCtx,
      observer: observerStub,
      env,
    });
    expect(headlessUnconfirmed.isError).toBe(true);
    expect(headlessUnconfirmed.content[0]?.text).toContain("confirmed=true");

    const headlessOk = await handleWorkflowStartToolAction({
      params: { workflow: "proj-deploy", params: { goal: "Ship", mode: "fast", retries: 1, dry_run: true }, scope: ["src"], confirmed: true },
      ctx: printCtx,
      observer: observerStub,
      env,
    });
    expect(headlessOk.isError).toBeUndefined();
    expect(pinnedPath).not.toBeNull();
    expect(headlessOk.content[0]?.text).toContain("[Workflow Run Active:");

    // checkWorkflowMutationGuard separates [guard-plan-readonly] from config [guard-readonly] (no /readonly off)
    const planCtx = {
      ...printCtx,
      sessionManager: {
        getBranch: () => [{ type: "custom", customType: "tea-plan-state", data: { phase: "planning", planId: "plan-1234", revision: 1 } }],
        getEntries: () => [],
      },
    } as unknown as ExtensionContext;
    const planGuard = checkWorkflowMutationGuard("start a workflow run", planCtx, env);
    expect(planGuard).toMatchObject({ blocked: true, ruleId: "guard-plan-readonly" });
    if (planGuard.blocked) expect(planGuard.reason).not.toContain("/readonly off");

    const cfgHome = makeTempDir("tea-wf-cfgro-home-");
    writeFileSync(join(cfgHome, "tea.local.json"), JSON.stringify({ guardrails: { readonly: true } }), "utf8");
    const cfgGuard = checkWorkflowMutationGuard("start a workflow run", printCtx, { ...process.env, TEA_HOME: cfgHome });
    expect(cfgGuard).toMatchObject({ blocked: true, ruleId: "guard-readonly" });
    if (cfgGuard.blocked) expect(cfgGuard.reason).not.toContain("/readonly off");

    // 4. Standalone 1-missing-param invalid-then-valid retry outside Launch Sheet + blocked tracked run rejection
    pinnedPath = null;
    const retryInputs = ["not-a-number", "5"];
    const retryNotes: string[] = [];
    const retryCtx = {
      cwd: repo,
      hasUI: true,
      mode: "tui",
      sessionManager: { getBranch: () => [], getEntries: () => [], getSessionId: () => "s-retry", getLeafId: () => null },
      ui: {
        notify: (t: string) => retryNotes.push(t),
        input: async () => retryInputs.shift(),
        confirm: async () => true,
      },
    } as unknown as ExtensionContext;
    await launchWorkflowFromCommand({
      pi: piStub,
      rawRest: 'deploy-check goal="Retry single" mode=fast',
      ctx: retryCtx,
      observer: observerStub,
      env,
    });
    expect(retryNotes.some((n) => n.includes('Parameter "retries" expects int'))).toBe(true);
    expect(pinnedPath).not.toBeNull();
    const retrySnap = JSON.parse(readFileSync(pinnedPath!, "utf8")) as { status: string; request: { params: Record<string, unknown> } };
    expect(retrySnap.request.params.retries).toBe(5);

    // Simulate a blocked tracked run and verify workflow_step(action="start") refuses to overwrite it
    writeFileSync(pinnedPath!, JSON.stringify({ ...retrySnap, status: "blocked" }), "utf8");
    const blockedRes = await handleWorkflowStartToolAction({
      params: { workflow: "deploy-check", params: { goal: "X", mode: "fast", retries: 1 }, confirmed: true },
      ctx: printCtx,
      observer: observerStub,
      env,
    });
    expect(blockedRes.isError).toBe(true);
    expect(blockedRes.content[0]?.text).toContain("already tracked");
  });

  it("uses unified › cursor in catalog, preserves Esc close at 60 cols, and scales PageDown step to tall viewport", () => {
    const repo = makeTempDir("tea-wf-unified-");
    const longNodes: Record<string, unknown> = {};
    for (let i = 1; i <= 30; i += 1) {
      longNodes[`step_${String(i).padStart(2, "0")}`] = {
        status: i === 1 ? "running" : "pending",
        spec: { execution: "coordinator", readonly: false, max_visits: 2 },
        attempts: [],
      };
    }
    const activeRun = writeSampleRun(repo, { nodes: longNodes });
    const catalog = [
      ...BUILTIN_WORKFLOW_TEMPLATES.map((tpl) => ({
        name: tpl.name,
        description: tpl.description,
        source: "builtin" as const,
        readOnly: true,
        sourceText: tpl.sourceText,
      })),
      {
        name: "release-check",
        description: "Second catalog workflow for hover and click verification",
        source: "project" as const,
        readOnly: false,
        sourceText: BUILTIN_WORKFLOW_TEMPLATES[0]!.sourceText,
      },
    ];

    const overlay = new WorkflowDashboardOverlay(
      { requestRender: () => {}, terminal: { rows: 50, columns: 80 } },
      plainTheme,
      {
        activeRun,
        discoveredRuns: [],
        catalog,
        initialTab: "catalog",
        loadPreview: async () => Array.from({ length: 40 }, (_, i) => `preview-line-${i + 1}`).join("\n"),
      },
      () => {},
    );

    // Catalog uses › selection cursor and preserves Esc close even at 60 cols
    const catalogAt60 = overlay.render(60);
    expect(catalogAt60.some((line) => line.includes(" › "))).toBe(true);
    expect(catalogAt60.some((line) => line.includes(" ▸ "))).toBe(false);
    expect(catalogAt60.every((l) => measureVisibleWidth(l) <= 60)).toBe(true);
    expect(catalogAt60.at(-2) ?? "").toContain("Esc close");

    // Run tab dynamic PageDown step scales with body height (> hardcoded 6) on tall 50-row terminal
    overlay.handleInput("1"); // switch to Run tab
    const runLinesBefore = overlay.render(80);
    expect(runLinesBefore.join("\n")).toContain("step_01");
    overlay.handleInput("\x1b[6~"); // PageDown
    const runLinesAfter = overlay.render(80);
    expect(runLinesAfter[1]).toMatch(/\(1[0-9]-/);
    // Header must not duplicate footer "Tab switch · Esc close"
    expect(runLinesAfter[1]).not.toContain("Tab switch");
    expect(runLinesAfter[1]).not.toContain("Esc close");

    // Left-click Catalog tab on row 1 switches back to catalog
    const catTabX = runLinesAfter[1]!.indexOf("Catalog");
    expect(catTabX).toBeGreaterThan(0);
    expect(overlay.handleMouse({ type: "click", button: "left", x: catTabX + 1, y: 1 })).toEqual({ handled: true });
    const catLines = overlay.render(80);
    expect(catLines[1]).toContain("[Catalog");

    // Active Run tab without pending decisions does NOT silently trigger resume on Enter (only explicit 'r')
    const runActions: WorkflowPanelAction[] = [];
    const runOnlyOverlay = new WorkflowDashboardOverlay(
      { requestRender: () => {}, terminal: { rows: 30, columns: 80 } },
      plainTheme,
      { activeRun, discoveredRuns: [], catalog, initialTab: "run", loadPreview: async () => "" },
      (a) => runActions.push(a),
    );
    runOnlyOverlay.handleInput("\r");
    expect(runActions).toEqual([]);
    runOnlyOverlay.handleInput("r");
    expect(runActions).toEqual([{ kind: "resume", runPath: activeRun.runPath }]);
    runOnlyOverlay.dispose();

    // Hovering second catalog row moves › cursor before click (unconditionally executed on 2-entry catalog)
    const secondName = catalog[1]!.name;
    const secondRow = catLines.findIndex((l) => l.includes(secondName));
    expect(secondRow).toBeGreaterThan(0);
    expect(overlay.handleMouse({ type: "move", button: "none", x: 8, y: secondRow })).toEqual({ handled: true, render: true });
    expect(overlay.render(80)[secondRow]).toContain(" › ");
    expect(overlay.handleMouse({ type: "click", button: "left", x: 8, y: secondRow })).toEqual({ handled: true });
    const afterClick = overlay.render(80);
    expect(afterClick[secondRow]).toContain(" › ");

    // Ultra-short dialogHeight <= 2 clears tabHits so clicking footer row 1 does not switch tabs
    const tinyOverlay = new WorkflowDashboardOverlay(
      { requestRender: () => {}, terminal: { rows: 3, columns: 80 } },
      plainTheme,
      { activeRun, discoveredRuns: [], catalog, initialTab: "run", loadPreview: async () => "" },
      () => {},
    );
    const tinyLines = tinyOverlay.render(80);
    expect(tinyLines.length).toBeLessThanOrEqual(2);
    expect(tinyOverlay.handleMouse({ type: "click", button: "left", x: 16, y: 1 })).toBeUndefined();
    tinyOverlay.dispose();
    overlay.dispose();
  });

  it("closes idle /wf overlay, stops refresh timers, resets openingDashboard, and suppresses stale actions on session_tree and session_shutdown", async () => {
    const { registerWorkflowObserverExtension } = await import("../../src/extensions/workflow/workflow-observer-ext.js");
    const repo = makeTempDir("tea-wf-lifecycle-repo-");
    const teaHome = makeTempDir("tea-wf-lifecycle-home-");
    writeSampleRun(repo);

    const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
    const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }>();
    const sentMessages: string[] = [];
    const pi = {
      on(name: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
        const list = handlers.get(name) ?? [];
        list.push(fn);
        handlers.set(name, list);
      },
      registerCommand(name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }) {
        commands.set(name, def);
      },
      registerTool() {},
      appendEntry() {},
      appendUsage() {},
      sendUserMessage(msg: string) { sentMessages.push(msg); },
      getAllTools: () => [],
    } as unknown as ExtensionAPI;

    registerWorkflowObserverExtension(pi, { ...process.env, TEA_HOME: teaHome });
    const wfCmd = commands.get("wf")!;

    let customMounts = 0;
    let settledActions: WorkflowPanelAction[] = [];
    let pendingDone: ((res: WorkflowPanelAction) => void) | null = null;
    const makeIdleCtx = () =>
      ({
        cwd: repo,
        hasUI: true,
        mode: "tui",
        signal: undefined,
        sessionManager: { getBranch: () => [], getEntries: () => [], getSessionId: () => "s1", getLeafId: () => null },
        ui: {
          notify() {},
          setStatus() {},
          setWidget() {},
          custom: async <T,>(factory: (tui: unknown, theme: unknown, kb: unknown, done: (res: T) => void) => WorkflowDashboardOverlay) => {
            customMounts += 1;
            return await new Promise<T>((resolve) => {
              pendingDone = (action) => {
                settledActions.push(action);
                resolve(action as T);
              };
              factory({ requestRender: () => {}, terminal: { rows: 30, columns: 80 } }, plainTheme, undefined, pendingDone as (res: T) => void);
            });
          },
        },
      }) as unknown as ExtensionContext;

    const ctx = makeIdleCtx();
    for (const fn of handlers.get("session_start") ?? []) await fn({}, ctx);

    // 1. session_tree closes idle panel (ctx.signal === undefined) and clears openingDashboard so /wf can reopen
    const openPromise1 = Promise.resolve(wfCmd.handler("", ctx));
    await Promise.resolve();
    expect(customMounts).toBe(1);
    // Reentrant /wf call while open is suppressed
    await wfCmd.handler("", ctx);
    expect(customMounts).toBe(1);

    for (const fn of handlers.get("session_tree") ?? []) await fn({}, ctx);
    await openPromise1;
    expect(settledActions).toEqual([{ kind: "close" }]);
    expect(sentMessages).toEqual([]);

    // 2. /wf can reopen after session_tree, and session_shutdown force-closes it cleanly
    settledActions = [];
    const openPromise2 = Promise.resolve(wfCmd.handler("", ctx));
    await Promise.resolve();
    expect(customMounts).toBe(2);
    for (const fn of handlers.get("session_shutdown") ?? []) await fn({}, ctx);
    await openPromise2;
    expect(settledActions).toEqual([{ kind: "close" }]);
  });

  it("sanitizes terminal escape and BiDi sequences in /wf show, /wf attach, and unknown subcommand notifications", async () => {
    const repo = makeTempDir("tea-wf-san-repo-");
    const teaHome = makeTempDir("tea-wf-san-home-");
    const env = { ...process.env, TEA_HOME: teaHome };
    const notices: Array<{ msg: string; level: string }> = [];
    const ctx = {
      cwd: repo,
      hasUI: true,
      mode: "tui",
      sessionManager: { getBranch: () => [], getEntries: () => [], getSessionId: () => "s-san", getLeafId: () => null },
      ui: {
        notify: (msg: string, level: string) => notices.push({ msg, level }),
      },
    } as unknown as ExtensionContext;
    const observer = {
      isEnabled: () => true,
      clearUi() {},
      syncFromBranchBash() {},
      getTrackedPath: () => null,
      pinRun: () => null,
      detachRun() {},
      refreshRun: () => null,
    } as unknown as WorkflowObserverController;
    const pi = {} as unknown as ExtensionAPI;

    await dispatchWorkflowSlashCommand(pi, "show \x1b[31m\u202emissing-wf\x1b[0m", ctx, observer, env);
    await dispatchWorkflowSlashCommand(pi, "show --raw \x1b]0;title\x07nope", ctx, observer, env);
    await dispatchWorkflowSlashCommand(pi, "attach /tmp/\x1b[31m\u202efake.json", ctx, observer, env);
    await dispatchWorkflowSlashCommand(pi, "\x1b[31m\u202ebadcmd", ctx, observer, env);

    expect(notices).toHaveLength(4);
    for (const notice of notices) {
      expect(notice.msg).not.toContain("\x1b");
      expect(notice.msg).not.toContain("\u202e");
    }
    expect(notices[0]!.msg).toContain('Workflow "missing-wf" not found');
    expect(notices[1]!.msg).toContain('Workflow "nope" not found');
    expect(notices[2]!.msg).toContain("Unable to read valid twl.run.v1 file at:");
    expect(notices[3]!.msg).toContain('Unknown /workflow subcommand "badcmd"');
  });

  it("aborts launchWorkflowFromCommand and handleWorkflowStartToolAction immediately on pre-aborted AbortSignal", async () => {
    const repo = makeTempDir("tea-wf-abort-repo-");
    const teaHome = makeTempDir("tea-wf-abort-home-");
    const env = { ...process.env, TEA_HOME: teaHome };
    const ac = new AbortController();
    ac.abort();

    let confirmCalls = 0;
    let notifyCalls = 0;
    let sentCalls = 0;
    const ctx = {
      cwd: repo,
      hasUI: true,
      mode: "tui",
      signal: ac.signal,
      sessionManager: { getBranch: () => [], getEntries: () => [], getSessionId: () => "s-abort", getLeafId: () => null },
      ui: {
        notify: () => { notifyCalls += 1; },
        confirm: async () => { confirmCalls += 1; return true; },
      },
    } as unknown as ExtensionContext;
    const observer = {
      isEnabled: () => true,
      getTrackedPath: () => null,
      pinRun: () => null,
    } as unknown as WorkflowObserverController;
    const pi = {
      sendUserMessage: () => { sentCalls += 1; },
    } as unknown as ExtensionAPI;

    await launchWorkflowFromCommand({ pi, rawRest: "review-cycle goal=demo", ctx, observer, env });
    expect(notifyCalls).toBe(0);
    expect(confirmCalls).toBe(0);
    expect(sentCalls).toBe(0);

    const startRes = await handleWorkflowStartToolAction({
      params: { workflow: "review-cycle", params: { goal: "demo" } },
      ctx,
      observer,
      env,
      signal: ac.signal,
    });
    expect(startRes.isError).toBe(true);
    expect(startRes.details.cancelled).toBe(true);
    expect(confirmCalls).toBe(0);
  });
});
