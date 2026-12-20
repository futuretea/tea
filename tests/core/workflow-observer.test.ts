import { mkdtempSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FooterThemeAdapter } from "../../src/core/tui-footer.js";
import {
  formatWorkflowFooterBadge,
  formatWorkflowStatusReport,
  renderWorkflowActiveWidgetLines,
} from "../../src/core/workflow/run-render.js";
import {
  discoverActiveWorkflowRuns,
  extractWorkflowRunHintsFromBash,
  readWorkflowRunSnapshot,
} from "../../src/core/workflow/run-snapshot.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const plainTheme: FooterThemeAdapter = {
  fg: (_color, text) => text,
  bold: (text) => text,
};

function makeRunJson(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: "twl.run.v1",
    workflow_id: "code-and-review",
    run_id: "run-01",
    run_ref: ".tea-workflow/runs/code-and-review/run-01/run.json",
    repo_root: "/tmp/repo",
    runs_dir: ".tea-workflow/runs",
    status: "active",
    revision: 4,
    finish_reached: false,
    budget: { used: 1, limit: 4 },
    nodes: {
      write: {
        id: "write",
        spec: { execution: "coordinator", skill: "coder", write_scope: ["src"], readonly: false },
        status: "done",
        attempts: [],
      },
      review: {
        id: "review",
        spec: { execution: "delegated", skill: "code-reviewer", readonly: true },
        status: "running",
        attempts: [
          {
            id: "review#1",
            node_id: "review",
            status: "bound",
            execution: { body: "code-reviewer-1", mode: "delegated" },
          },
        ],
      },
      gate: {
        id: "gate",
        spec: { execution: "coordinator" },
        status: "pending",
        attempts: [],
      },
    },
    updated_at: "2026-12-19T10:00:00Z",
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("workflow run snapshot, discovery, bash hint extraction, and rendering", () => {
  it("parses valid twl.run.v1 snapshots including optional budget.limit and object decision prompts", () => {
    const dir = makeTempDir("tea-wf-snap-");
    const runPath = join(dir, "run.json");
    writeFileSync(
      runPath,
      JSON.stringify(
        makeRunJson({
          budget: { used: 2 },
          decisions: {
            "dec-1": {
              id: "dec-1",
              node_id: "gate",
              status: "pending",
              prompt: { question: "Approve migration?", options: ["yes", "no"] },
            },
          },
        }),
      ),
      "utf8",
    );

    const snap = readWorkflowRunSnapshot(runPath);
    expect(snap).not.toBeNull();
    expect(snap?.workflowId).toBe("code-and-review");
    expect(snap?.budget).toEqual({ used: 2 });
    expect(snap?.nodeStats).toEqual({ total: 3, done: 1, running: 1, ready: 0, waitingDecision: 0, pending: 1 });
    expect(snap?.activeAttempts).toHaveLength(1);
    expect(snap?.activeAttempts[0]?.executor).toBe("code-reviewer-1");
    expect(snap?.pendingDecisions).toHaveLength(1);
    expect(snap?.pendingDecisions[0]?.promptPreview).toContain("Approve migration?");

    expect(formatWorkflowFooterBadge(snap)).toBe("[WF:code-and-review DECISION]");
    const widgetLines = renderWorkflowActiveWidgetLines(snap, 100, plainTheme);
    expect(widgetLines).toHaveLength(2);
    expect(widgetLines[0]).toContain("budget 2");
    expect(widgetLines[0]).not.toContain("undefined");
    expect(widgetLines[1]).toContain("Waiting decision (dec-1) on gate");

    const report = formatWorkflowStatusReport(snap!);
    expect(report).toContain("Workflow: code-and-review (run: run-01)");
    expect(report).toContain("Pending decisions:");
  });

  it("rejects leaf symlinks, parent directory symlinks inside rootBoundary, malformed JSON, oversized >4MiB files, and non-twl JSON", () => {
    const dir = makeTempDir("tea-wf-sym-");
    const realDir = join(dir, "real");
    mkdirSync(realDir, { recursive: true });
    const realRun = join(realDir, "run.json");
    writeFileSync(realRun, JSON.stringify(makeRunJson()), "utf8");

    const leafSym = join(dir, "leaf-run.json");
    symlinkSync(realRun, leafSym);
    expect(readWorkflowRunSnapshot(leafSym)).toBeNull();

    const dirSym = join(dir, "linked-dir");
    symlinkSync(realDir, dirSym, "dir");
    expect(readWorkflowRunSnapshot(join(dirSym, "run.json"), { rootBoundary: dir })).toBeNull();

    const malformed = join(dir, "bad.json");
    writeFileSync(malformed, "{not-valid-json", "utf8");
    expect(readWorkflowRunSnapshot(malformed)).toBeNull();

    const oversized = join(dir, "huge.json");
    writeFileSync(oversized, `${" ".repeat(4 * 1024 * 1024 + 16)}{}`, "utf8");
    expect(readWorkflowRunSnapshot(oversized)).toBeNull();

    const nonTwl = join(dir, "other-run.json");
    writeFileSync(nonTwl, JSON.stringify({ schema_version: "other.v1" }), "utf8");
    expect(readWorkflowRunSnapshot(nonTwl)).toBeNull();
  });

  it("discovers newest active runs even behind >50 older completed runs and skips symlink dirs", () => {
    const repo = makeTempDir("tea-wf-disc-");
    const baseTime = new Date("2026-01-01T00:00:00Z");
    for (let i = 0; i < 55; i += 1) {
      const id = `run-${String(i).padStart(3, "0")}`;
      const d = join(repo, ".tea-workflow", "runs", "wf-old", id);
      mkdirSync(d, { recursive: true });
      const p = join(d, "run.json");
      writeFileSync(p, JSON.stringify(makeRunJson({ workflow_id: "wf-old", run_id: id, status: "completed" })), "utf8");
      utimesSync(p, baseTime, baseTime);
    }

    const activeDir = join(repo, ".tea-workflow", "runs", "wf-z-active", "r999");
    mkdirSync(activeDir, { recursive: true });
    writeFileSync(
      join(activeDir, "run.json"),
      JSON.stringify(makeRunJson({ workflow_id: "wf-z-active", run_id: "r999", updated_at: "2026-12-19T11:00:00Z" })),
      "utf8",
    );

    const outsideDir = makeTempDir("tea-wf-outside-");
    writeFileSync(join(outsideDir, "run.json"), JSON.stringify(makeRunJson({ workflow_id: "wf-sym", run_id: "r4" })), "utf8");
    symlinkSync(outsideDir, join(repo, ".tea-workflow", "runs", "wf-z-active", "r-sym"), "dir");

    const found = discoverActiveWorkflowRuns(repo);
    expect(found.map((s) => `${s.workflowId}/${s.runId}`)).toEqual(["wf-z-active/r999"]);
  });

  it("extracts run hints from nested JSON with leading warnings, spaced plain-text run_ref, cd, nested bash -c, and TEA_WORKFLOW_BIN", () => {
    const repo = makeTempDir("tea-wf-hints-");
    const subDir = join(repo, "subpkg");
    const customDir = join(subDir, "my runs", "v1", "my-flow", "r9");
    mkdirSync(customDir, { recursive: true });
    const runPath = join(customDir, "run.json");
    writeFileSync(runPath, JSON.stringify(makeRunJson({ workflow_id: "my-flow", run_id: "r9" })), "utf8");

    // Leading warning line before nested multi-line JSON
    const nestedJsonWithWarning = `warning: notice\n${JSON.stringify(
      {
        run_ref: "my runs/v1/my-flow/r9/run.json",
        next_begun: { attempt: { id: "a#1" }, envelope: { scope: ["src"] } },
      },
      null,
      2,
    )}`;
    const fromNested = extractWorkflowRunHintsFromBash(
      `cd subpkg && tea-workflow init --workflow wf.twl --repo-root . --run-id r9 --json`,
      nestedJsonWithWarning,
      repo,
    );
    expect(fromNested).toHaveLength(1);

    // Plain-text run_ref containing spaces
    const fromPlainSpaced = extractWorkflowRunHintsFromBash(
      `tea workflow init --workflow wf.twl --repo-root subpkg --run-id r9`,
      "workflow_id: my-flow\nrun_ref: my runs/v1/my-flow/r9/run.json\nrevision: 1\n",
      repo,
    );
    expect(fromPlainSpaced).toHaveLength(1);

    // Nested bash -c and custom TEA_WORKFLOW_BIN basename
    const fromNestedShell = extractWorkflowRunHintsFromBash(
      `bash -c 'my-custom-wf status --run "${runPath}" --json'`,
      "{}",
      repo,
      { ...process.env, TEA_WORKFLOW_BIN: "/opt/bin/my-custom-wf" },
    );
    expect(fromNestedShell).toHaveLength(1);

    // Unrelated echo does not match
    expect(
      extractWorkflowRunHintsFromBash(
        `echo "run_ref: my runs/v1/my-flow/r9/run.json"`,
        "run_ref: my runs/v1/my-flow/r9/run.json",
        subDir,
      ),
    ).toEqual([]);
  });

  it("truncates long workflow IDs in footer badge and hides completed/stopped badges and widgets", () => {
    const dir = makeTempDir("tea-wf-render-");
    const longPath = join(dir, "long.json");
    writeFileSync(
      longPath,
      JSON.stringify(makeRunJson({ workflow_id: "very-long-enterprise-delivery-pipeline-name" })),
      "utf8",
    );
    const snap = readWorkflowRunSnapshot(longPath);
    expect(formatWorkflowFooterBadge(snap)).toBe("[WF:very-long-enterpr… 1/3]");

    const donePath = join(dir, "done.json");
    writeFileSync(donePath, JSON.stringify(makeRunJson({ status: "completed" })), "utf8");
    const doneSnap = readWorkflowRunSnapshot(donePath);
    expect(formatWorkflowFooterBadge(doneSnap)).toBeUndefined();
    expect(renderWorkflowActiveWidgetLines(doneSnap, 80, plainTheme)).toEqual([]);

    const blockedPath = join(dir, "blocked.json");
    writeFileSync(
      blockedPath,
      JSON.stringify(makeRunJson({ status: "blocked", block_reason: "rework_budget_exceeded" })),
      "utf8",
    );
    const blockedSnap = readWorkflowRunSnapshot(blockedPath);
    expect(formatWorkflowFooterBadge(blockedSnap)).toBe("[WF:code-and-review BLOCKED]");
    const blockedLines = renderWorkflowActiveWidgetLines(blockedSnap, 80, plainTheme);
    expect(blockedLines).toHaveLength(2);
    expect(blockedLines[1]).toContain("rework_budget_exceeded");
  });
});
