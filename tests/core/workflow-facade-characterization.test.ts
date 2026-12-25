import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sanitizeCardText as sanitizeCardTextFromLeaf } from "../../src/core/guard/terminal-sanitize.js";
import { sanitizeCardText } from "../../src/core/tui/tool-codeblock-render.js";
import type { WorkflowRunSnapshot } from "../../src/core/workflow/run-snapshot.js";
import type { WorkflowObserverController } from "../../src/extensions/workflow/active-run-state.js";
import { openWorkflowDashboardOverlay } from "../../src/extensions/workflow/workflow-panel.js";
import {
  assembleWorkflowPanelFrame,
  clampWorkflowPanelRow,
  resolveWorkflowDialogLayout,
  workflowLiveStateFingerprint,
} from "../../src/extensions/workflow/workflow-panel-layout.js";
import { registerWorkflowTools } from "../../src/extensions/workflow/workflow-tools.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createFakeObserver(opts?: { enabled?: boolean; trackedPath?: string | null }): WorkflowObserverController {
  return {
    isEnabled: () => opts?.enabled ?? true,
    getTrackedPath: () => opts?.trackedPath ?? null,
    trackRun: vi.fn(),
    untrackRun: vi.fn(),
    refreshRun: vi.fn(() => null),
    getActiveRun: () => null,
    getDiscoveredRuns: () => [],
    refreshDiscovery: vi.fn(),
  } as unknown as WorkflowObserverController;
}

function createFakeCtx(cwd: string): ExtensionContext {
  return {
    mode: "print",
    hasUI: false,
    cwd,
    sessionManager: {
      getBranch: () => [],
      getEntries: () => [],
      getLeafId: () => null,
    },
    ui: {
      notify: vi.fn(),
    },
  } as unknown as ExtensionContext;
}

describe("S6a workflow facade, sanitization, and workflow_step tool characterization", () => {
  it("preserves sanitizeCardText compatibility export from tool-codeblock-render.ts", () => {
    expect(sanitizeCardText).toBe(sanitizeCardTextFromLeaf);
    const raw = "\x1b[31mred\x1b[0m\tcol\r\n\x1b]52;c;YWJj\x07\u202esafe\u009b31m!";
    expect(sanitizeCardText(raw)).toBe("red  col\nsafe31m!");
  });

  it("locks extracted workflow panel layout, framing, and live fingerprint helpers", () => {
    expect(resolveWorkflowDialogLayout(NaN)).toEqual({ dialogHeight: 21, compactChrome: false, bodyHeight: 15 });
    expect(resolveWorkflowDialogLayout(0)).toEqual({ dialogHeight: 21, compactChrome: false, bodyHeight: 15 });
    expect(resolveWorkflowDialogLayout(6)).toEqual({ dialogHeight: 4, compactChrome: true, bodyHeight: 1 });
    expect(resolveWorkflowDialogLayout(2)).toEqual({ dialogHeight: 1, compactChrome: true, bodyHeight: 0 });

    const plainTheme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
    expect(clampWorkflowPanelRow("hi", 5)).toBe("hi   ");
    expect(
      assembleWorkflowPanelFrame({
        dialogHeight: 1,
        compactChrome: true,
        innerWidth: 20,
        header: "H",
        body: ["B"],
        footer: "F",
        theme: plainTheme,
      }),
    ).toEqual(["F"]);
    expect(
      assembleWorkflowPanelFrame({
        dialogHeight: 2,
        compactChrome: true,
        innerWidth: 20,
        header: "H",
        body: ["B"],
        footer: "F",
        theme: plainTheme,
      }),
    ).toHaveLength(2);

    const baseSnap = {
      runPath: "/tmp/r.json",
      revision: 1,
      status: "active",
      updatedAt: "t1",
      pendingDecisions: [],
    } as unknown as WorkflowRunSnapshot;
    const fp1 = workflowLiveStateFingerprint(baseSnap, []);
    const fp2 = workflowLiveStateFingerprint({ ...baseSnap, revision: 2 }, []);
    expect(fp1).not.toBe(fp2);
    expect(workflowLiveStateFingerprint(null, [])).toBe("none|");
  });

  it("registers workflow_draft and workflow_step as model-only sequential tools and enforces basic preflight guards", async () => {
    const dir = makeTempDir("tea-s6a-wf-tools-");
    const tools = new Map<
      string,
      {
        exposure?: string;
        executionMode?: string;
        execute: (
          id: string,
          params: Record<string, unknown>,
          signal: AbortSignal | undefined,
          onUpdate: unknown,
          ctx: ExtensionContext,
        ) => Promise<{ content: Array<{ text: string }>; details: Record<string, unknown>; isError?: boolean }>;
      }
    >();
    const pi = {
      registerTool(def: { name: string; exposure?: string; executionMode?: string; execute: (...a: unknown[]) => unknown }) {
        tools.set(def.name, def as never);
      },
    } as unknown as ExtensionAPI;

    const disabledObserver = createFakeObserver({ enabled: false });
    const handle = registerWorkflowTools(pi, disabledObserver, { TEA_HOME: dir });
    expect(tools.get("workflow_draft")?.exposure).toBe("model-only");
    expect(tools.get("workflow_draft")?.executionMode).toBe("sequential");
    expect(tools.get("workflow_step")?.exposure).toBe("model-only");
    expect(tools.get("workflow_step")?.executionMode).toBe("sequential");

    const ctx = createFakeCtx(dir);
    const disabledDraft = await tools.get("workflow_draft")!.execute("c1", { action: "validate" }, undefined, undefined, ctx);
    expect(disabledDraft.isError).toBe(true);
    expect(disabledDraft.content[0]?.text).toContain("disabled");

    const disabledStep = await tools.get("workflow_step")!.execute("c2", { action: "status" }, undefined, undefined, ctx);
    expect(disabledStep.isError).toBe(true);
    expect(disabledStep.content[0]?.text).toContain("disabled");
    expect(() => handle.clearRuntimeCache()).not.toThrow();

    // Enabled observer with no active run returns explicit guidance
    tools.clear();
    registerWorkflowTools(pi, createFakeObserver({ enabled: true, trackedPath: null }), { TEA_HOME: dir });
    const noRun = await tools.get("workflow_step")!.execute("c3", { action: "status" }, undefined, undefined, ctx);
    expect(noRun.isError).toBe(true);
    expect(noRun.content[0]?.text).toContain("No active workflow run");

    // Empty prompt on dispatch_delegated fails closed before invoking subagent
    const runPath = join(dir, "run.json");
    writeFileSync(
      runPath,
      JSON.stringify({
        schema_version: "twl.run.v1",
        workflow_id: "wf-demo",
        run_id: "r-1",
        run_ref: ".tea-workflow/runs/wf-demo/r-1/run.json",
        repo_root: dir,
        runs_dir: ".tea-workflow/runs",
        status: "active",
        revision: 1,
        finish_reached: false,
        budget: { used: 0, limit: 4 },
        nodes: {
          review: {
            id: "review",
            spec: { execution: "delegated", skill: "code-reviewer", readonly: true },
            status: "running",
            attempts: [
              {
                id: "review#1",
                node_id: "review",
                status: "prepared",
              },
            ],
          },
        },
        pending_decisions: [],
      }),
      "utf8",
    );
    tools.clear();
    registerWorkflowTools(pi, createFakeObserver({ enabled: true, trackedPath: runPath }), { TEA_HOME: dir });

    const emptyPrompt = await tools
      .get("workflow_step")!
      .execute("c4", { action: "dispatch_delegated", nodeId: "review", prompt: "   " }, undefined, undefined, ctx);
    expect(emptyPrompt.isError).toBe(true);
    expect(emptyPrompt.content[0]?.text).toContain("non-empty prompt");
    expect(emptyPrompt.details.mutated).toBe(false);

    // Completing an unbound delegated attempt is rejected before invoking CLI
    const unboundComplete = await tools
      .get("workflow_step")!
      .execute("c5", { action: "complete", nodeId: "review", outcome: "ok" }, undefined, undefined, ctx);
    expect(unboundComplete.isError).toBe(true);
    expect(unboundComplete.content[0]?.text).toContain("not bound");
  });

  it("resolves openWorkflowDashboardOverlay immediately when signal is pre-aborted", async () => {
    const dir = makeTempDir("tea-s6a-wf-panel-");
    const abortController = new AbortController();
    abortController.abort();
    const customSpy = vi.fn();
    const ctx = {
      mode: "tui",
      hasUI: true,
      cwd: dir,
      ui: { custom: customSpy, notify: vi.fn() },
    } as unknown as ExtensionContext;

    const action = await openWorkflowDashboardOverlay(ctx, {
      activeRun: null,
      discoveredRuns: [],
      catalog: [],
      loadPreview: async () => "",
      signal: abortController.signal,
    });
    expect(action).toBeNull();
    expect(customSpy).not.toHaveBeenCalled();
  });
});
