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

      const editDecision = evaluateToolCallGuardrail(
        { toolName: "edit", input: { path: target, oldText: "a", newText: "b" }, cwd: repo },
        defaultGuardrails,
        defaultState,
      );
      expect(editDecision.action, `edit ${target}`).toBe("block");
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

  it("blocks shell bypasses (cd, env -C, dir rm/mv, globs, grouping, touch, find -delete, spaced inline scripts, nested shells) while allowing tea-workflow CLI and reads", () => {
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
      `python3 -c 'open("my runs/a[1]/(app)/run.json","w").write("{}")'`,
      `node -e 'require("fs").writeFileSync("alias.json", "{}")'`,
      `bash -c 'rm "${spacedRun}"'`,
      `bash -c 'echo x > "${aliasLink}"'`,
      `sh -c "sh -c 'sh -c \\"sh -c \\\\\\"sh -c echo\\\\\\"\\"'"`,
      `cd .tea-workflow/runs/wf/r1 && echo '{}' > run.json`,
      `cd "my runs/a[1]/(app)" && rm run.json`,
      `env -C .tea-workflow/runs/wf/r1 rm run.json`,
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
      `env -u FOO -C .tea-workflow/runs/wf/r1 cp /tmp/x run.json`,
      `cd .tea-workflow/runs/wf/r1 && pushd /tmp && popd && rm run.json`,
      `bash -O extglob -c "rm .tea-workflow/runs/wf/r1/run.json"`,
      `cd .tea-workflow/runs/wf/r1 && env -C /tmp echo {} > run.json`,
      `cd .tea-workflow/runs/wf/r1 && sudo -D /tmp echo {} > run.json`,
      `cd .tea-workflow/runs/wf/r1 && rm -f env -C /tmp run.json`,
      `cd .tea-workflow/runs/wf/r1 && env cd /tmp && rm run.json`,
      `echo '{}' > $'.tea-workflow/runs/wf/r1/run.json'`,
      `rm $'.tea-workflow/runs/wf/r1/\\x72un.json'`,
      `{fd}>/dev/null rm .tea-workflow/runs/wf/r1/run.json`,
      `python3 -W ignore -c 'open(".tea-workflow/runs/wf/r1/run.json","w").write("{}")'`,
      `python3.11 -c 'open(".tea-workflow/runs/wf/r1/run.json","w").write("{}")'`,
      `sed '1w.tea-workflow/runs/wf/r1/run.json' README.md`,
      `sed 's/foo/[bar/w .tea-workflow/runs/wf/r1/run.json' README.md`,
      `sed $'1e rm .tea-workflow/runs/wf/r1/run\\x2ejson' README.md`,
      `sed 's|^|rm .tea-workflow/runs/wf/r1/run.json|e' README.md`,
      `sed 's/a/echo ok/ew.tea-workflow/runs/wf/r1/run.json' README.md`,
      `sed -i '' '1w.tea-workflow/runs/wf/r1/run.json' README.md`,
    ];

    for (const command of blockedCommands) {
      const res = evaluateToolCallGuardrail(
        { toolName: "bash", input: { command }, cwd: repo },
        defaultGuardrails,
        { ...defaultState, activeWorkflowRunPaths: [spacedRun] },
      );
      expect(res.action, `expected block for: ${command}`).toBe("block");
    }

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
