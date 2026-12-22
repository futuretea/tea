import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it } from "vitest";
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
import { getWorkflowArgumentCompletions } from "../../src/extensions/workflow/workflow-commands.js";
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
    expect(wide[0]).toContain("✓write → ●review → ·gate");
    expect(wide[0]).toContain("/wf");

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
    expect(cardRendered.every((l) => !l.includes("\r") && measureVisibleWidth(l) <= 80)).toBe(true);
    expect(cardRendered.join("\n")).toContain("CARD:review-cycle");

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
    expect(getWorkflowArgumentCompletions("run review-cycle ", repo, env, cache)).toBeNull();
    expect(getWorkflowArgumentCompletions("run review-cycle scope=docs", repo, env, cache)).toBeNull();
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
});
