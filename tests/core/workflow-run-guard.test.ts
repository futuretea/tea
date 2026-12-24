import { existsSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { createBtwSideSession } from "../../src/core/btw/side-session.js";
import { resolveEffectiveConfig } from "../../src/core/config-layers.js";
import type { GuardrailsConfig } from "../../src/core/config-schema.js";
import { evaluateToolCallGuardrail } from "../../src/core/guardrails.js";
import { runSubagent } from "../../src/core/subagent-policy.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const defaultGuardrails: GuardrailsConfig = {
  readonly: false,
  gitWriteAuth: true,
  secretDrop: true,
  protectWorkflowState: true,
  protectedPaths: [],
};

const defaultState = { readonlyModeEnabled: false, gitWriteAuthorizedOnce: false };

function writeTwlRun(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const runPath = join(dir, "run.json");
  writeFileSync(
    runPath,
    JSON.stringify({
      schema_version: "twl.run.v1",
      workflow_id: "wf",
      run_id: "r1",
      status: "active",
      revision: 1,
      nodes: {},
    }),
    "utf8",
  );
  return runPath;
}

function makeToolCallStreamFn(
  model: { api: string; provider: string; id: string },
  toolName: string,
  toolArgs: Record<string, unknown>,
) {
  let turn = 0;
  return () => {
    turn += 1;
    const isFirst = turn === 1;
    const msg = isFirst
      ? {
          role: "assistant",
          content: [{ type: "toolCall", id: "tc-wf-1", name: toolName, arguments: toolArgs }],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "toolUse",
          timestamp: Date.now(),
        }
      : {
          role: "assistant",
          content: [{ type: "text", text: "done" }],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "stop",
          timestamp: Date.now(),
        };
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: "start", partial: { ...msg, content: [] } };
        yield { type: "done", reason: msg.stopReason, message: msg };
      },
      result: async () => msg,
    };
  };
}

async function createOfflineRuntime(agentDir: string) {
  const runtime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  const model = runtime.getModels()[0];
  if (!model) throw new Error("Expected at least one builtin model in Pi ModelRuntime");
  await runtime.setRuntimeApiKey(model.provider, "test-offline-key-0000");
  return { runtime, model };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("TWL workflow state guard (run.json & .run.lock)", () => {
  it("blocks direct write/edit on default .tea-workflow/runs, custom twl.run.v1 files, sibling .run.lock, symlink aliases, multi-level parent symlinks, and dangling lock symlinks", () => {
    const repo = makeTempDir("tea-wf-guard-");
    const customRun = writeTwlRun(join(repo, "custom-runs", "wf", "r1"));
    const aliasLink = join(repo, "alias.json");
    symlinkSync(customRun, aliasLink);

    // Multi-level parent symlink pointing to .tea-workflow before subdirs exist
    mkdirSync(join(repo, ".tea-workflow"), { recursive: true });
    symlinkSync(join(repo, ".tea-workflow"), join(repo, "link-wf"), "dir");

    // Dangling symlink pointing to non-existent .run.lock beside verified custom run.json
    symlinkSync(join(repo, "custom-runs", "wf", "r1", ".run.lock"), join(repo, "evil.lock"));

    for (const target of [
      ".tea-workflow/runs/wf/r1/run.json",
      ".tea-workflow/runs/wf/r1/.run.lock",
      "link-wf/runs/wf/r1/run.json",
      "custom-runs/wf/r1/run.json",
      "custom-runs/wf/r1/.run.lock",
      "alias.json",
      "evil.lock",
    ]) {
      const writeDecision = evaluateToolCallGuardrail(
        { toolName: "write", input: { path: target, content: "{}" }, cwd: repo },
        defaultGuardrails,
        defaultState,
      );
      expect(writeDecision.action, `write ${target}`).toBe("block");
      if (writeDecision.action === "block") {
        expect(writeDecision.ruleId, `write ruleId ${target}`).toBe("guard-protected-paths");
        expect(writeDecision.reason, `write reason ${target}`).toContain("TWL workflow state");
      }

      const editDecision = evaluateToolCallGuardrail(
        { toolName: "edit", input: { path: target, oldText: "a", newText: "b" }, cwd: repo },
        defaultGuardrails,
        defaultState,
      );
      expect(editDecision.action, `edit ${target}`).toBe("block");
      if (editDecision.action === "block") {
        expect(editDecision.ruleId, `edit ruleId ${target}`).toBe("guard-protected-paths");
        expect(editDecision.reason, `edit reason ${target}`).toContain("TWL workflow state");
      }
    }

    // Unrelated non-TWL run.json fixture remains writable
    const fixturePath = join(repo, "fixtures", "run.json");
    mkdirSync(join(repo, "fixtures"), { recursive: true });
    writeFileSync(fixturePath, JSON.stringify({ test: true }), "utf8");
    const allowedFixture = evaluateToolCallGuardrail(
      { toolName: "write", input: { path: "fixtures/run.json", content: "{}" }, cwd: repo },
      defaultGuardrails,
      defaultState,
    );
    expect(allowedFixture.action).toBe("allow");
  });

  it("blocks explicit shell writes (dir rm/mv, globs, grouping, touch, find -delete, nested shells) while allowing tea-workflow CLI and reads", () => {
    const repo = makeTempDir("tea-wf-shell-");
    const spacedDir = join(repo, "my runs", "a[1]", "(app)");
    const spacedRun = writeTwlRun(spacedDir);
    writeTwlRun(join(repo, ".tea-workflow", "runs", "wf", "r1"));
    const aliasLink = join(repo, "alias.json");
    symlinkSync(spacedRun, aliasLink);

    const blockedCommands = [
      `rm "${spacedRun}"`,
      `echo '{}' > "${spacedRun}"`,
      `echo '{}' > "${aliasLink}"`,
      `sed -i '' 's/active/completed/' "${spacedRun}"`,
      `bash -c 'rm "${spacedRun}"'`,
      `bash -c 'echo x > "${aliasLink}"'`,
      `sh -c "sh -c 'sh -c \\"sh -c \\\\\\"sh -c echo\\\\\\"\\"'"`,
      `rm -rf .tea-workflow/runs/wf/r1`,
      `rm -rf .tea-workflow/runs`,
      `rm -rf .tea-workflow`,
      `mv .tea-workflow/runs/wf/r1 /tmp/bak`,
      `rm -rf "my runs/a[1]/(app)"`,
      `rm .tea-workflow/runs/wf/r1/run.j*`,
      `rm .tea-workflow/runs/wf/r1/*`,
      `(rm .tea-workflow/runs/wf/r1/run.json)`,
      `(echo '{}' > .tea-workflow/runs/wf/r1/run.json)`,
      `{ rm .tea-workflow/runs/wf/r1/run.json; }`,
      `! rm .tea-workflow/runs/wf/r1/run.json`,
      `touch .tea-workflow/runs/wf/r1/.run.lock`,
      `find .tea-workflow/runs -name run.json -delete`,
      `find .tea-workflow/runs -type f -exec rm {} +`,
      `echo $(( ((1) + 2) )) && rm .tea-workflow/runs/wf/r1/run.json`,
      `rm</dev/null .tea-workflow/runs/wf/r1/run.json`,
      `pwsh -c "rm .tea-workflow/runs/wf/r1/run.json" ";"`,
      `bash -O extglob -c "rm .tea-workflow/runs/wf/r1/run.json"`,
    ];

    for (const command of blockedCommands) {
      const res = evaluateToolCallGuardrail(
        { toolName: "bash", input: { command }, cwd: repo },
        defaultGuardrails,
        { ...defaultState, activeWorkflowRunPaths: [spacedRun] },
      );
      expect(res.action, `expected block for: ${command}`).toBe("block");
      if (res.action === "block") {
        expect(res.ruleId, `expected guard-protected-paths for: ${command}`).toBe("guard-protected-paths");
        expect(res.reason, `expected workflow state reason for: ${command}`).toMatch(/TWL workflow state|Nested shell depth limit/);
      }
    }

    // Nested shell depth limit must still be enforced by workflow state guard when gitWriteAuth is false
    const depthNoGitAuth = evaluateToolCallGuardrail(
      { toolName: "bash", input: { command: `sh -c "sh -c 'sh -c \\"sh -c \\\\\\"sh -c echo\\\\\\"\\"'"` }, cwd: repo },
      { ...defaultGuardrails, gitWriteAuth: false },
      { ...defaultState, activeWorkflowRunPaths: [spacedRun] },
    );
    expect(depthNoGitAuth.action).toBe("block");
    if (depthNoGitAuth.action === "block") {
      expect(depthNoGitAuth.ruleId).toBe("guard-protected-paths");
      expect(depthNoGitAuth.reason).toContain("Nested shell depth limit");
    }

    // Case-variant workflow state paths must be blocked without blocking legitimate non-TWL writes
    const caseGuardrails = { ...defaultGuardrails, gitWriteAuth: false };
    for (const caseTarget of [
      ".tea-workflow/runs/wf/r1/RUN.JSON",
      ".tea-workflow/runs/wf/r1/.RUN.LOCK",
      ".TEA-WORKFLOW/RUNS/wf/r1/Run.Json",
    ]) {
      const wRes = evaluateToolCallGuardrail(
        { toolName: "write", input: { path: caseTarget, content: "{}" }, cwd: repo },
        caseGuardrails,
        { ...defaultState, activeWorkflowRunPaths: [spacedRun] },
      );
      expect(wRes.action, `case write ${caseTarget}`).toBe("block");
      if (wRes.action === "block") expect(wRes.ruleId).toBe("guard-protected-paths");
    }
    for (const caseCmd of [
      `rm -rf .TEA-WORKFLOW`,
      `rm -rf .TEA-WORKFLOW/runs`,
      `echo '{}' > .tea-workflow/runs/wf/r1/RUN.JSON`,
      `touch .tea-workflow/runs/wf/r1/.RUN.LOCK`,
    ]) {
      const cRes = evaluateToolCallGuardrail(
        { toolName: "bash", input: { command: caseCmd }, cwd: repo },
        caseGuardrails,
        { ...defaultState, activeWorkflowRunPaths: [spacedRun] },
      );
      expect(cRes.action, `case bash ${caseCmd}`).toBe("block");
      if (cRes.action === "block") expect(cRes.ruleId).toBe("guard-protected-paths");
    }
    if (process.platform === "darwin" || process.platform === "win32") {
      const upperTracked = spacedRun.replace(/run\.json$/, "RUN.JSON");
      const customCase = evaluateToolCallGuardrail(
        { toolName: "write", input: { path: upperTracked, content: "{}" }, cwd: repo },
        caseGuardrails,
        { ...defaultState, activeWorkflowRunPaths: [spacedRun] },
      );
      expect(customCase.action).toBe("block");
      if (customCase.action === "block") expect(customCase.ruleId).toBe("guard-protected-paths");
    }
    const allowedArtifact = evaluateToolCallGuardrail(
      { toolName: "write", input: { path: ".tea-workflow/runs/wf/r1/report.md", content: "ok" }, cwd: repo },
      caseGuardrails,
      defaultState,
    );
    expect(allowedArtifact.action).toBe("allow");

    const allowedCommands = [
      `tea-workflow complete --run "${spacedRun}" --attempt a#1 --revision 1 --result '{"outcome":"ok"}' --json`,
      `tea workflow status --run "${spacedRun}" --json`,
      `cat "${spacedRun}"`,
      `jq .status "${spacedRun}"`,
      `tea-workflow init --workflow wf.twl --repo-root . --run-id r1 --json > /tmp/out.json`,
      `rm -rf dist/tmp-output`,
    ];

    for (const command of allowedCommands) {
      const res = evaluateToolCallGuardrail(
        { toolName: "bash", input: { command }, cwd: repo },
        defaultGuardrails,
        { ...defaultState, activeWorkflowRunPaths: [spacedRun] },
      );
      expect(res.action, `expected allow for: ${command}`).toBe("allow");
    }
  });

  it("resolves relative activeWorkflowRunPaths against call.cwd, enforces Layer 4 monotonicity, and honors Layer 2-3 overrides", () => {
    const teaHome = makeTempDir("tea-wf-cfg-home-");
    const repo = makeTempDir("tea-wf-cfg-repo-");
    mkdirSync(join(repo, ".tea"), { recursive: true });
    const relTracked = "dir[1]/(group)/run.json";

    const blocked = evaluateToolCallGuardrail(
      { toolName: "write", input: { path: relTracked, content: "{}" }, cwd: repo },
      defaultGuardrails,
      { ...defaultState, activeWorkflowRunPaths: [relTracked] },
    );
    expect(blocked.action).toBe("block");

    // Layer 4 cannot weaken guardrails.protectWorkflowState
    writeFileSync(
      join(repo, ".tea", "config.json"),
      JSON.stringify({ guardrails: { protectWorkflowState: false } }),
      "utf8",
    );
    const l4Res = resolveEffectiveConfig(teaHome, repo, { ...process.env, TEA_HOME: teaHome });
    expect(l4Res.effective.guardrails.protectWorkflowState).toBe(true);
    expect(l4Res.warnings.some((w) => w.includes("guardrails"))).toBe(true);

    // Layer 2-3 bundledExtensions.teaWorkflow: false + explicit guardrails.protectWorkflowState: true keeps protection ON
    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({
        bundledExtensions: { teaWorkflow: false },
        guardrails: { protectWorkflowState: true },
      }),
      "utf8",
    );
    const explicitKeep = resolveEffectiveConfig(teaHome, repo, { ...process.env, TEA_HOME: teaHome });
    expect(explicitKeep.effective.bundledExtensions.teaWorkflow).toBe(false);
    expect(explicitKeep.effective.guardrails.protectWorkflowState).toBe(true);
  });

  it("propagates activeWorkflowRunPaths protection into isolated write subagents and contextual /btw side sessions", async () => {
    const teaHome = makeTempDir("tea-wf-live-home-");
    const repo = makeTempDir("tea-wf-live-repo-");
    const preCreatedTracked = join(repo, "custom-tracked", "run.json");
    const { runtime, model } = await createOfflineRuntime(teaHome);

    // 1. Subagent write attempt to tracked custom run.json is blocked
    const subEvents: Array<{ kind: string; detail?: string }> = [];
    const subRes = await runSubagent({
      prompt: "overwrite tracked run.json",
      cwd: repo,
      agentDir: teaHome,
      capability: "write",
      guardrails: defaultGuardrails,
      activeWorkflowRunPaths: [preCreatedTracked],
      model,
      modelRuntime: runtime,
      streamFn: makeToolCallStreamFn(model, "write", { path: preCreatedTracked, content: "{}" }),
      onActivity: (ev) => {
        if (ev.kind === "tool_blocked") subEvents.push({ kind: ev.kind, detail: ev.detail });
      },
    });
    expect(subRes.status).toBe("completed");
    expect(subRes.mutated).toBe(false);
    expect(subEvents.some((e) => e.detail?.includes("TWL workflow state file"))).toBe(true);

    // 2. Contextual /btw write attempt to tracked custom run.json is blocked
    const btwToolEnds: Array<{ toolName: string; isError?: boolean }> = [];
    const btw = await createBtwSideSession({
      cwd: repo,
      agentDir: teaHome,
      mode: "contextual",
      guardrails: defaultGuardrails,
      readonlyModeEnabled: false,
      activeWorkflowRunPaths: [preCreatedTracked],
      model,
      modelRuntime: runtime,
      streamFn: makeToolCallStreamFn(model, "write", { path: preCreatedTracked, content: "{}" }),
      onEvent: (ev) => {
        if (ev.kind === "tool" && ev.tool?.kind === "tool_end") {
          btwToolEnds.push({ toolName: ev.tool.toolName, isError: ev.tool.isError });
        }
      },
    });
    try {
      await btw.ask("overwrite tracked run.json");
    } finally {
      btw.dispose();
    }
    expect(btwToolEnds.some((e) => e.toolName === "write" && e.isError === true)).toBe(true);
    expect(existsSync(preCreatedTracked)).toBe(false);
  });
});
