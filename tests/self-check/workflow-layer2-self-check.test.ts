import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { approveProjectTrust } from "../../src/core/trust-ledger.js";
import { BUILTIN_WORKFLOW_TEMPLATES } from "../../src/core/workflow/builtin-templates.js";
import { readWorkflowRunSnapshot } from "../../src/core/workflow/run-snapshot.js";
import { runTwlCommandSync } from "../../src/core/workflow/twl-cli.js";
import { registerGuardGateExtension } from "../../src/extensions/guard-gate-ext.js";
import { ForegroundSubagentTracker } from "../../src/extensions/subagent/foreground-tracker.js";
import { PLAN_STATE_ENTRY_TYPE } from "../../src/extensions/plan/plan-state.js";
import { extractToolTargetLabel } from "../../src/extensions/tui/tool-timeline-format.js";
import { type WorkflowObserverController, WORKFLOW_ACTIVE_RUN_ENTRY_TYPE } from "../../src/extensions/workflow/active-run-state.js";
import { dispatchWorkflowSlashCommand } from "../../src/extensions/workflow/workflow-commands.js";
import { registerWorkflowObserverExtension } from "../../src/extensions/workflow/workflow-observer-ext.js";
import { registerWorkflowTools } from "../../src/extensions/workflow/workflow-tools.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createOfflineRuntime(agentDir: string) {
  const runtime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  const model = runtime.getModels()[0];
  if (!model) throw new Error("Expected at least one builtin model");
  await runtime.setRuntimeApiKey(model.provider, "test-offline-key-0000");
  return { runtime, model };
}

function makeSimpleAssistantStream(model: { api: string; provider: string; id: string }, replyText: string) {
  return () => {
    const msg = {
      role: "assistant",
      content: [{ type: "text", text: replyText }],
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
        yield { type: "done", reason: "stop", message: msg };
      },
      result: async () => msg,
    };
  };
}

function makeToolThenErrorStream(
  model: { api: string; provider: string; id: string },
  toolName: string,
  toolArgs: Record<string, unknown>,
) {
  let turn = 0;
  return () => {
    turn += 1;
    if (turn === 1) {
      const msg = {
        role: "assistant",
        content: [{ type: "toolCall", id: "tc-del-1", name: toolName, arguments: toolArgs }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "toolUse",
        timestamp: Date.now(),
      };
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: "start", partial: { ...msg, content: [] } };
          yield { type: "done", reason: "toolUse", message: msg };
        },
        result: async () => msg,
      };
    }
    const errMsg = {
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "error",
      errorMessage: "simulated upstream error after mutation",
      timestamp: Date.now(),
    };
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: "error", reason: "error", error: errMsg };
      },
      result: async () => errMsg,
    };
  };
}

interface Layer2Harness {
  readonly teaHome: string;
  readonly env: NodeJS.ProcessEnv;
  readonly commands: Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }>;
  readonly tools: Map<string, { execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; details: Record<string, unknown>; isError?: boolean }> }>;
  readonly handlers: Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>;
  readonly entries: unknown[];
  readonly sentUserMessages: Array<{ text: string; opts?: unknown }>;
  readonly notifications: Array<{ text: string; level?: string }>;
  readonly statuses: Map<string, string | undefined>;
  confirmResponse: boolean;
  confirmCalls: number;
  makeCtx(cwd: string, options?: { mode?: string; model?: unknown }): ExtensionContext;
}

function createHarness(options?: {
  streamFn?: (...args: unknown[]) => unknown;
  modelRuntime?: ModelRuntime;
}): Layer2Harness {
  const teaHome = makeTempDir("tea-wf-l2-home-");
  const env = { ...process.env, TEA_HOME: teaHome };
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }>();
  const tools = new Map<string, { execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; details: Record<string, unknown>; isError?: boolean }> }>();
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const entries: unknown[] = [];
  const sentUserMessages: Array<{ text: string; opts?: unknown }> = [];
  const notifications: Array<{ text: string; level?: string }> = [];
  const statuses = new Map<string, string | undefined>();

  const harness: Layer2Harness = {
    teaHome,
    env,
    commands,
    tools,
    handlers,
    entries,
    sentUserMessages,
    notifications,
    statuses,
    confirmResponse: true,
    confirmCalls: 0,
    makeCtx(cwd: string, opts?: { mode?: string; model?: unknown }): ExtensionContext {
      const mode = opts?.mode ?? "tui";
      return {
        cwd,
        hasUI: mode === "tui",
        mode,
        model: opts?.model,
        sessionManager: {
          getBranch: () => entries,
          getEntries: () => entries,
          getSessionId: () => "sess-l2",
          getLeafId: () => null,
        },
        ui: {
          notify: (text: string, level?: string) => notifications.push({ text, level }),
          setStatus: (key: string, text: string | undefined) => statuses.set(key, text),
          setWidget: () => {},
          setWorkingMessage: () => {},
          confirm: async () => {
            harness.confirmCalls += 1;
            return harness.confirmResponse;
          },
          select: async () => undefined,
          input: async () => undefined,
        },
      } as unknown as ExtensionContext;
    },
  };

  const pi = {
    on(name: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
      const list = handlers.get(name) ?? [];
      list.push(fn);
      handlers.set(name, list);
    },
    registerCommand(name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }) {
      commands.set(name, def);
    },
    registerTool(def: { name: string; execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; details: Record<string, unknown>; isError?: boolean }> }) {
      tools.set(def.name, def);
    },
    registerMessageRenderer() {},
    appendEntry(customType: string, data: unknown) {
      entries.push({ type: "custom", customType, data });
    },
    appendUsage() {},
    sendUserMessage(text: string, opts?: unknown) {
      sentUserMessages.push({ text, opts });
    },
    getAllTools: () => [],
  } as unknown as ExtensionAPI;

  registerGuardGateExtension(pi, env);
  if (options?.streamFn || options?.modelRuntime) {
    let trackedPath: string | null = null;
    const observer: WorkflowObserverController = {
      getTrackedPath: () => trackedPath,
      pinRun: (ctx, p) => {
        trackedPath = p;
        entries.push({ type: "custom", customType: WORKFLOW_ACTIVE_RUN_ENTRY_TYPE, data: { runPath: p } });
        const s = readWorkflowRunSnapshot(p);
        ctx.ui.setStatus("tea-workflow", s ? `[WF:${s.workflowId}]` : undefined);
        return s;
      },
      detachRun: (ctx) => {
        trackedPath = null;
        entries.push({ type: "custom", customType: WORKFLOW_ACTIVE_RUN_ENTRY_TYPE, data: { runPath: null } });
        ctx.ui.setStatus("tea-workflow", undefined);
      },
      refreshRun: () => (trackedPath ? readWorkflowRunSnapshot(trackedPath) : null),
      syncFromBranchBash: () => false,
      isEnabled: () => true,
      clearUi: (ctx) => ctx.ui.setStatus("tea-workflow", undefined),
    };
    registerWorkflowTools(pi, observer, env, options);
    const handler = async (args: string, ctx: ExtensionContext) => {
      await dispatchWorkflowSlashCommand(pi, args, ctx, observer, env);
    };
    pi.registerCommand("workflow", { handler });
    pi.registerCommand("wf", { handler });
  } else {
    registerWorkflowObserverExtension(pi, env);
  }
  return harness;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Layer 2 workflow authoring, catalog commands, and end-to-end review-cycle execution", () => {
  it.each([
    ["readonly", "readonly"],
    ["readonly-shell", "readonly-shell"],
    ["shell", "readonly-shell"],
    ["write", "readonly-shell"],
  ] as const)("runs a full review-cycle with a %s reviewer capped at %s", async (capability, expected) => {
    const repo = makeTempDir("tea-wf-e2e-repo-");
    mkdirSync(join(repo, "docs"), { recursive: true });
    writeFileSync(join(repo, "docs", "request.md"), "# Spec\nBuild feature.\n", "utf8");
    writeFileSync(join(repo, "docs", "draft.md"), "# Draft v1\n", "utf8");

    const runtimeDir = makeTempDir("tea-wf-e2e-rt-");
    const { runtime, model } = await createOfflineRuntime(runtimeDir);
    const harness = createHarness({
      modelRuntime: runtime,
      streamFn: makeSimpleAssistantStream(model, "Independent review completed."),
    });
    if (capability !== "readonly-shell") {
      writeFileSync(join(harness.teaHome, "tea.local.json"), JSON.stringify({
        subagents: { profiles: { "code-reviewer": { capability } } },
      }));
    }
    const ctx = harness.makeCtx(repo, { mode: "tui" });
    const ctxWithModel = harness.makeCtx(repo, { mode: "tui", model });

    // Start built-in review-cycle via /wf run with goal text (no required file)
    await harness.commands.get("wf")!.handler('run review-cycle scope=docs goal="Draft and review architecture note"', ctx);
    expect(harness.sentUserMessages).toHaveLength(1);
    expect(harness.sentUserMessages[0]?.opts).toEqual({ deliverAs: "followUp" });

    const pinEntry = harness.entries.find(
      (e) => Boolean(e && typeof e === "object" && (e as { customType?: unknown }).customType === WORKFLOW_ACTIVE_RUN_ENTRY_TYPE),
    ) as { data: { runPath: string } } | undefined;
    expect(pinEntry?.data.runPath).toBeTruthy();
    const runPath = pinEntry!.data.runPath;
    const snap1 = readWorkflowRunSnapshot(runPath)!;
    const runDirRel = `${snap1.runsDir}/${snap1.workflowId}/${snap1.runId}`;
    const manifestRel = `${runDirRel}/files.json`;
    writeFileSync(join(repo, manifestRel), JSON.stringify(["docs/draft.md"]), "utf8");

    const wfStep = harness.tools.get("workflow_step")!;

    // Round 1: complete write -> begins review
    const r1Write = await wfStep.execute("tc-1", { action: "complete", outcome: "ok", outputs: { files: manifestRel } }, undefined, undefined, ctxWithModel);
    expect(r1Write.isError).toBeUndefined();

    // Coordinator cannot complete unbound delegated review
    const unboundReject = await wfStep.execute("tc-2", { action: "complete", outcome: "ok", facts: { verdict: "pass", blockers: 0 } }, undefined, undefined, ctxWithModel);
    expect(unboundReject.isError).toBe(true);
    expect(unboundReject.content[0]?.text).toContain("not bound");

    // Dispatch delegated review -> binds unforgeable tea-subagent identity before running isolated readonly subagent
    const r1ReviewDispatch = await wfStep.execute(
      "tc-3",
      { action: "dispatch_delegated", agent: "code-reviewer", prompt: "Review docs/draft.md" },
      undefined,
      undefined,
      ctxWithModel,
    );
    expect(r1ReviewDispatch.isError).toBeUndefined();
    expect(String(r1ReviewDispatch.details.boundExecutionBody)).toMatch(/^tea-subagent:code-reviewer:/);
    expect(r1ReviewDispatch.details.capability).toBe(expected);
    expect(r1ReviewDispatch.details.mutated).toBe(false);

    // Round 1 review fails (1 blocker) -> routes directly back to work#2 with rework cost 1
    const r1ReviewDone = await wfStep.execute(
      "tc-4",
      { action: "complete", outcome: "ok", facts: { verdict: "fail", blockers: 1 } },
      undefined,
      undefined,
      ctxWithModel,
    );
    expect(r1ReviewDone.isError).toBeUndefined();
    const afterR1 = readWorkflowRunSnapshot(runPath)!;
    expect(afterR1.budget.used).toBe(1);
    expect(afterR1.nodes.map((n) => n.nodeId)).toEqual(["work", "review"]);

    // Round 2: revise draft, re-review, pass -> finishReached directly
    writeFileSync(join(repo, "docs", "draft.md"), "# Draft v2 (fixed)\n", "utf8");
    const manifestRel2 = `${runDirRel}/files-r2.json`;
    writeFileSync(join(repo, manifestRel2), JSON.stringify(["docs/draft.md"]), "utf8");
    expect((await wfStep.execute("tc-6", { action: "complete", outcome: "ok", outputs: { files: manifestRel2 } }, undefined, undefined, ctxWithModel)).isError).toBeUndefined();
    const r2ReviewDispatch = await wfStep.execute("tc-7", { action: "dispatch_delegated", agent: "code-reviewer", prompt: "Re-review v2" }, undefined, undefined, ctxWithModel);
    expect(r2ReviewDispatch.isError).toBeUndefined();
    expect(r2ReviewDispatch.details.capability).toBe(expected);
    expect((await wfStep.execute("tc-8", { action: "complete", outcome: "ok", facts: { verdict: "pass", blockers: 0 } }, undefined, undefined, ctxWithModel)).isError).toBeUndefined();
    expect(readWorkflowRunSnapshot(runPath)?.finishReached).toBe(true);

    const finished = await wfStep.execute("tc-10", { action: "finish" }, undefined, undefined, ctxWithModel);
    expect(finished.isError).toBeUndefined();
    expect(readWorkflowRunSnapshot(runPath)?.status).toBe("completed");
  });

  it("enforces workflow_draft confirm/trust gates, /readonly blocking, non-TUI project trust, /wf new/save/list/show, answer/amend/stop/resume, and mutation propagation", async () => {
    const repo = makeTempDir("tea-wf-l2-sec-");
    mkdirSync(join(repo, "docs"), { recursive: true });
    writeFileSync(join(repo, "docs", "request.md"), "spec", "utf8");
    const harness = createHarness();
    const tuiCtx = harness.makeCtx(repo, { mode: "tui" });
    const printCtx = harness.makeCtx(repo, { mode: "print" });
    const wfCmd = harness.commands.get("wf")!;
    const wfDraft = harness.tools.get("workflow_draft")!;

    // 1. /wf list, /wf show, /wf new, /wf save
    await wfCmd.handler("list", tuiCtx);
    expect(harness.notifications.some((n) => n.text.includes("review-cycle [builtin]"))).toBe(true);
    await wfCmd.handler("show review-cycle", tuiCtx);
    expect(harness.notifications.some((n) => n.text.includes("Workflow Preview: review-cycle [builtin]"))).toBe(true);
    await wfCmd.handler("new Build with independent review", tuiCtx);
    await wfCmd.handler("save my-flow", tuiCtx);
    expect(harness.sentUserMessages).toHaveLength(2);
    expect(harness.sentUserMessages[1]?.text).toContain("Triage rule:");
    expect(harness.sentUserMessages[1]?.opts).toEqual({ deliverAs: "followUp" });

    // 2. workflow_draft preflight rejects bad name & invalid TWL BEFORE prompting ctx.ui.confirm
    const validTwl = BUILTIN_WORKFLOW_TEMPLATES[0]!.sourceText;
    const badNameSave = await wfDraft.execute("d0a", { action: "save", name: "../../evil", twlContent: validTwl, scope: "project" }, undefined, undefined, tuiCtx);
    expect(badNameSave.isError).toBe(true);
    const badTwlSave = await wfDraft.execute("d0b", { action: "save", name: "bad-twl", twlContent: "workflow {", scope: "project" }, undefined, undefined, tuiCtx);
    expect(badTwlSave.isError).toBe(true);
    expect(harness.confirmCalls).toBe(0);

    const valRes = await wfDraft.execute("d1", { action: "validate", name: "custom-review", twlContent: validTwl, scope: "project" }, undefined, undefined, tuiCtx);
    expect(valRes.isError).toBeUndefined();
    expect(valRes.content[0]?.text).toContain("Workflow Preview: custom-review");

    harness.confirmResponse = false;
    const declined = await wfDraft.execute("d2", { action: "save", name: "custom-review", twlContent: validTwl, scope: "project", confirmed: true }, undefined, undefined, tuiCtx);
    expect(declined.isError).toBe(true);
    expect(declined.content[0]?.text).toContain("cancelled");
    expect(harness.confirmCalls).toBe(1);

    const untrustedHeadless = await wfDraft.execute("d3", { action: "save", name: "custom-review", twlContent: validTwl, scope: "project", confirmed: true }, undefined, undefined, printCtx);
    expect(untrustedHeadless.isError).toBe(true);
    expect(untrustedHeadless.content[0]?.text).toContain("trusted");

    // Headless save requires explicit confirmed=true for both scope='user' and trusted scope='project'
    const headlessUserUnconfirmed = await wfDraft.execute("d3a", { action: "save", name: "headless-user", twlContent: validTwl, scope: "user" }, undefined, undefined, printCtx);
    expect(headlessUserUnconfirmed.isError).toBe(true);
    expect(headlessUserUnconfirmed.content[0]?.text).toContain("confirmed=true");
    expect(existsSync(join(harness.teaHome, "workflows", "headless-user.twl"))).toBe(false);

    const headlessUserFalse = await wfDraft.execute("d3b", { action: "save", name: "headless-user", twlContent: validTwl, scope: "user", confirmed: false }, undefined, undefined, printCtx);
    expect(headlessUserFalse.isError).toBe(true);
    expect(existsSync(join(harness.teaHome, "workflows", "headless-user.twl"))).toBe(false);

    const headlessUserConfirmed = await wfDraft.execute("d3c", { action: "save", name: "headless-user", twlContent: validTwl, scope: "user", confirmed: true }, undefined, undefined, printCtx);
    expect(headlessUserConfirmed.isError).toBeUndefined();
    expect(existsSync(join(harness.teaHome, "workflows", "headless-user.twl"))).toBe(true);

    harness.confirmResponse = true;
    const saved = await wfDraft.execute("d4", { action: "save", name: "custom-review", twlContent: validTwl, scope: "project" }, undefined, undefined, tuiCtx);
    expect(saved.isError).toBeUndefined();

    // 3. Untrusted [project] workflow run & non-TUI /wf resume blocked until tea trust approve
    await wfCmd.handler('run custom-review scope=docs goal="Write doc"', printCtx);
    expect(harness.notifications.some((n) => n.text.includes("tea trust approve"))).toBe(true);
    await wfCmd.handler("resume", printCtx);
    expect(harness.notifications[harness.notifications.length - 1]?.text).toContain("tea trust approve");
    approveProjectTrust(harness.teaHome, repo);

    // Even after project trust is approved, headless project save still rejects missing/false confirmed
    const headlessProjUnconfirmed = await wfDraft.execute("d4a", { action: "save", name: "headless-proj", twlContent: validTwl, scope: "project" }, undefined, undefined, printCtx);
    expect(headlessProjUnconfirmed.isError).toBe(true);
    expect(headlessProjUnconfirmed.content[0]?.text).toContain("confirmed=true");
    expect(existsSync(join(repo, ".tea", "workflows", "headless-proj.twl"))).toBe(false);

    const headlessProjFalse = await wfDraft.execute("d4b", { action: "save", name: "headless-proj", twlContent: validTwl, scope: "project", confirmed: false }, undefined, undefined, printCtx);
    expect(headlessProjFalse.isError).toBe(true);
    expect(existsSync(join(repo, ".tea", "workflows", "headless-proj.twl"))).toBe(false);

    const headlessProjConfirmed = await wfDraft.execute("d4c", { action: "save", name: "headless-proj", twlContent: validTwl, scope: "project", confirmed: true }, undefined, undefined, printCtx);
    expect(headlessProjConfirmed.isError).toBeUndefined();
    expect(existsSync(join(repo, ".tea", "workflows", "headless-proj.twl"))).toBe(true);

    // 4. Quoted param with spaces works (goal + optional request_ref) & /readonly blocks mutating /wf + workflow_step while allowing status
    writeFileSync(join(repo, "docs", "my spec.md"), "quoted spec", "utf8");
    await wfCmd.handler('run custom-review scope=docs goal="Polish docs" request_ref="docs/my spec.md"', printCtx);
    const runEntry = [...harness.entries].reverse().find(
      (e) => Boolean(e && typeof e === "object" && (e as { customType?: unknown }).customType === WORKFLOW_ACTIVE_RUN_ENTRY_TYPE),
    ) as { data: { runPath: string } };
    const runPath = runEntry.data.runPath;
    const wfStep = harness.tools.get("workflow_step")!;

    await harness.commands.get("readonly")!.handler("on", tuiCtx);
    await wfCmd.handler('run custom-review scope=docs goal="Blocked in readonly"', tuiCtx);
    expect(harness.notifications[harness.notifications.length - 1]?.text).toContain("[guard-readonly]");
    await wfCmd.handler('amend src "blocked in readonly"', tuiCtx);
    expect(harness.notifications[harness.notifications.length - 1]?.text).toContain("[guard-readonly]");
    await wfCmd.handler("stop blocked", tuiCtx);
    expect(harness.notifications[harness.notifications.length - 1]?.text).toContain("[guard-readonly]");
    expect((await wfStep.execute("ro-status", { action: "status" }, undefined, undefined, tuiCtx)).isError).toBeUndefined();
    const roComplete = await wfStep.execute("ro-comp", { action: "complete", outcome: "ok" }, undefined, undefined, tuiCtx);
    expect(roComplete.isError).toBe(true);
    expect(roComplete.content[0]?.text).toContain("[guard-readonly]");
    await harness.commands.get("readonly")!.handler("off", tuiCtx);

    // 5. amend, needs_decision -> answer, resume, stop
    await wfCmd.handler('amend src "allow source edits"', printCtx);
    expect(harness.notifications[harness.notifications.length - 1]?.text).toContain('Expanded workflow "review-cycle" scope with "src"');

    const paused = await wfStep.execute(
      "s-pause",
      { action: "complete", outcome: "needs_decision", decisionPrompt: "Proceed with option A?" },
      undefined,
      undefined,
      printCtx,
    );
    expect(paused.isError).toBeUndefined();
    expect(readWorkflowRunSnapshot(runPath)?.pendingDecisions).toHaveLength(1);

    await wfCmd.handler("answer Option A approved", printCtx);
    const afterAnswer = readWorkflowRunSnapshot(runPath)!;
    expect(afterAnswer.pendingDecisions).toHaveLength(0);
    expect(afterAnswer.activeAttempts).toHaveLength(1);

    await wfCmd.handler("resume", printCtx);
    expect(readWorkflowRunSnapshot(runPath)?.activeAttempts).toHaveLength(1);

    await wfCmd.handler("stop Finished testing", printCtx);
    expect(readWorkflowRunSnapshot(runPath)?.status).toBe("stopped");

    // 6. CLI failure on /wf amend and /wf stop rolls back newly written evidence notes (no orphaned amend-*/stop-reason-* files)
    const runDir = dirname(runPath);
    const notesBeforeFailure = readdirSync(runDir).sort();
    await wfCmd.handler('amend src "amend already stopped run"', printCtx);
    expect(harness.notifications[harness.notifications.length - 1]?.text).toContain("Failed to amend workflow scope:");
    expect(readdirSync(runDir).sort()).toEqual(notesBeforeFailure);

    await wfCmd.handler("stop stop already stopped run", printCtx);
    expect(harness.notifications[harness.notifications.length - 1]?.text).toContain("Failed to stop workflow:");
    expect(readdirSync(runDir).sort()).toEqual(notesBeforeFailure);
  });

  it("propagates real delegated subagent mutations on error, protects custom runs_dir run.json, avoids mutating run.json on invalid dispatch, and honors teaWorkflow=false opt-out", async () => {
    // 1. Real delegated write-then-error subagent propagates mutated=true to agent_before_settle
    const repo = makeTempDir("tea-wf-l2-mut-");
    mkdirSync(join(repo, "docs"), { recursive: true });
    mkdirSync(join(repo, ".tea", "workflows"), { recursive: true });
    const mutTwl = [
      'workflow "mut-wf" {',
      '  runs_dir = "custom-runs"',
      "  entry    = impl",
      "  request {",
      "    required = []",
      "  }",
      "  node impl {",
      '    execution   = "delegated"',
      '    skill       = "tdd"',
      '    goal        = "Modify docs within scope"',
      "    write_scope = request.scope",
      '    on "ok"     -> finish',
      '    on "failed" -> block("failed")',
      "  }",
      "}",
    ].join("\n");
    writeFileSync(join(repo, ".tea", "workflows", "mut-wf.twl"), mutTwl, "utf8");

    const runtimeDir = makeTempDir("tea-wf-mut-rt-");
    const { runtime, model } = await createOfflineRuntime(runtimeDir);
    const targetFile = join(repo, "docs", "mutated.txt");
    const mutHarness = createHarness({
      modelRuntime: runtime,
      streamFn: makeToolThenErrorStream(model, "write", { path: targetFile, content: "mutated-by-delegated" }),
    });
    // Configure a writable agent card + failing before_settle gate
    const agentsDir = join(mutHarness.teaHome, "agents");
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(
      join(agentsDir, "writer.md"),
      "---\nname: writer\ndescription: Writable test agent\ncapability: write\n---\nWrite requested files.\n",
      "utf8",
    );
    writeFileSync(
      join(mutHarness.teaHome, "tea.local.json"),
      JSON.stringify({
        mounts: { agents: [agentsDir] },
        subagents: { profiles: { writer: { capability: "write" } } },
        gates: [{ id: "fail-gate", command: [process.execPath, "-e", "process.exit(1)"], triggers: ["before_settle"], enabled: true, onMissing: "block" }],
      }),
      "utf8",
    );
    approveProjectTrust(mutHarness.teaHome, repo);
    const mutCtx = mutHarness.makeCtx(repo, { mode: "print", model });

    await mutHarness.commands.get("wf")!.handler("run mut-wf scope=docs", mutCtx);
    const runEntry = [...mutHarness.entries].reverse().find(
      (e) => Boolean(e && typeof e === "object" && (e as { customType?: unknown }).customType === WORKFLOW_ACTIVE_RUN_ENTRY_TYPE),
    ) as { data: { runPath: string } };
    const runPath = runEntry.data.runPath;
    const wfStep = mutHarness.tools.get("workflow_step")!;

    // Real dispatch_delegated executes write tool then errors on turn 2
    const dispatchRes = await wfStep.execute(
      "tc-mut-1",
      { action: "dispatch_delegated", nodeId: "impl", agent: "writer", prompt: "Write docs/mutated.txt" },
      undefined,
      undefined,
      mutCtx,
    );
    expect(dispatchRes.isError).toBe(true);
    expect(dispatchRes.details.mutated).toBe(true);
    expect(readFileSync(targetFile, "utf8")).toBe("mutated-by-delegated");

    // Feed real workflow_step result into tool_result handlers and verify before_settle gate blocks
    for (const fn of mutHarness.handlers.get("tool_result") ?? []) {
      await fn({ toolCallId: "tc-mut-1", toolName: "workflow_step", isError: dispatchRes.isError, details: dispatchRes.details }, mutCtx);
    }
    let settleTriggered = false;
    for (const fn of mutHarness.handlers.get("agent_before_settle") ?? []) {
      const res = await fn({ outcome: "completed", entries: [] }, mutCtx);
      if (res && typeof res === "object" && "continue" in res) settleTriggered = true;
    }
    expect(settleTriggered).toBe(true);

    // 2. Delegated subagent cannot directly overwrite custom runs_dir run.json (activeWorkflowRunPaths guard)
    const guardRepo = makeTempDir("tea-wf-l2-guard-");
    mkdirSync(join(guardRepo, ".tea", "workflows"), { recursive: true });
    writeFileSync(join(guardRepo, ".tea", "workflows", "mut-wf.twl"), mutTwl, "utf8");
    const guardRunPathHolder = { path: "" };
    let guardTurns = 0;
    const guardHarness = createHarness({
      modelRuntime: runtime,
      streamFn: () => {
        guardTurns += 1;
        const msg = guardTurns === 1
          ? {
              role: "assistant",
              content: [{ type: "toolCall", id: "tc-g1", name: "write", arguments: { path: guardRunPathHolder.path, content: '{"corrupted":true}' } }],
              api: model.api, provider: model.provider, model: model.id,
              usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
              stopReason: "toolUse", timestamp: Date.now(),
            }
          : {
              role: "assistant",
              content: [{ type: "text", text: "blocked as expected" }],
              api: model.api, provider: model.provider, model: model.id,
              usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
              stopReason: "stop", timestamp: Date.now(),
            };
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: "start", partial: { ...msg, content: [] } };
            yield { type: "done", reason: msg.stopReason, message: msg };
          },
          result: async () => msg,
        };
      },
    });
    const guardAgentsDir = join(guardHarness.teaHome, "agents");
    mkdirSync(guardAgentsDir, { recursive: true });
    writeFileSync(join(guardAgentsDir, "writer.md"), "---\nname: writer\ndescription: Writable test agent\ncapability: write\n---\nTry write.\n", "utf8");
    writeFileSync(
      join(guardHarness.teaHome, "tea.local.json"),
      JSON.stringify({
        mounts: { agents: [guardAgentsDir] },
        subagents: { profiles: { writer: { capability: "write" } } },
      }),
      "utf8",
    );
    approveProjectTrust(guardHarness.teaHome, guardRepo);
    const guardCtx = guardHarness.makeCtx(guardRepo, { mode: "print", model });

    await guardHarness.commands.get("wf")!.handler("run mut-wf", guardCtx);
    const guardRunEntry = [...guardHarness.entries].reverse().find(
      (e) => Boolean(e && typeof e === "object" && (e as { customType?: unknown }).customType === WORKFLOW_ACTIVE_RUN_ENTRY_TYPE),
    ) as { data: { runPath: string } };
    guardRunPathHolder.path = guardRunEntry.data.runPath;
    expect(guardRunPathHolder.path).toContain("custom-runs");

    const guardRes = await guardHarness.tools.get("workflow_step")!.execute(
      "tc-g-exec",
      { action: "dispatch_delegated", nodeId: "impl", agent: "writer", prompt: "Try overwriting run.json" },
      undefined,
      undefined,
      guardCtx,
    );
    expect(guardRes.isError).toBeUndefined();
    expect(guardRes.details.status).toBe("completed");
    expect(guardRes.details.mutated).toBe(false);
    expect(guardTurns).toBe(2);
    expect(readWorkflowRunSnapshot(guardRunPathHolder.path)?.workflowId).toBe("mut-wf");

    // 3. dispatch_delegated on a ready coordinator node fails BEFORE calling begin (revision unchanged)
    const coordRepo = makeTempDir("tea-wf-l2-coord-");
    mkdirSync(join(coordRepo, ".tea", "workflows"), { recursive: true });
    const coordTwl = [
      'workflow "coord-only" {',
      '  runs_dir = ".tea-workflow/runs"',
      "  entry    = a",
      "  request {",
      "    required = []",
      "  }",
      "  node a {",
      '    execution   = "coordinator"',
      '    skill       = "tdd"',
      '    goal        = "Coordinator step"',
      '    on "ok"     -> finish',
      '    on "failed" -> block("failed")',
      "  }",
      "}",
    ].join("\n");
    writeFileSync(join(coordRepo, ".tea", "workflows", "coord-only.twl"), coordTwl, "utf8");
    const coordHarness = createHarness();
    approveProjectTrust(coordHarness.teaHome, coordRepo);
    const coordCtx = coordHarness.makeCtx(coordRepo, { mode: "print" });
    await coordHarness.commands.get("wf")!.handler("run coord-only", coordCtx);
    const coordEntry = [...coordHarness.entries].reverse().find(
      (e) => Boolean(e && typeof e === "object" && (e as { customType?: unknown }).customType === WORKFLOW_ACTIVE_RUN_ENTRY_TYPE),
    ) as { data: { runPath: string } };
    const startedSnap = readWorkflowRunSnapshot(coordEntry.data.runPath)!;
    expect(startedSnap.activeAttempts).toHaveLength(1);
    const rec = runTwlCommandSync(
      [
        "recover",
        `--run=${coordEntry.data.runPath}`,
        `--attempt=${startedSnap.activeAttempts[0]!.attemptId}`,
        "--reason=interrupted",
        `--revision=${startedSnap.revision}`,
        "--json",
      ],
      { cwd: coordRepo, env: coordHarness.env },
    );
    expect(rec.ok).toBe(true);
    const beforeSnap = readWorkflowRunSnapshot(coordEntry.data.runPath)!;
    expect(beforeSnap.activeAttempts).toHaveLength(0);
    expect(beforeSnap.readyNodes.map((n) => n.nodeId)).toEqual(["a"]);
    const badDispatch = await coordHarness.tools.get("workflow_step")!.execute(
      "tc-bad-del",
      { action: "dispatch_delegated", nodeId: "a", prompt: "should fail before begin" },
      undefined,
      undefined,
      coordCtx,
    );
    expect(badDispatch.isError).toBe(true);
    const afterSnap = readWorkflowRunSnapshot(coordEntry.data.runPath)!;
    expect(afterSnap.revision).toBe(beforeSnap.revision);
    expect(afterSnap.activeAttempts).toHaveLength(0);

    // 4. bundledExtensions.teaWorkflow: false fails closed on /wf, workflow_draft, workflow_step
    const optOutHarness = createHarness();
    writeFileSync(
      join(optOutHarness.teaHome, "tea.local.json"),
      JSON.stringify({ bundledExtensions: { teaWorkflow: false } }),
      "utf8",
    );
    const optOutCtx = optOutHarness.makeCtx(repo, { mode: "tui" });
    await optOutHarness.commands.get("wf")!.handler("list", optOutCtx);
    expect(optOutHarness.notifications.some((n) => n.text.includes("disabled"))).toBe(true);
    expect((await optOutHarness.tools.get("workflow_draft")!.execute("o1", { action: "validate", name: "x", twlContent: mutTwl }, undefined, undefined, optOutCtx)).isError).toBe(true);
    expect((await optOutHarness.tools.get("workflow_step")!.execute("o2", { action: "status" }, undefined, undefined, optOutCtx)).isError).toBe(true);

    // Sanity check unused runPath variable to avoid lint noise
    expect(runPath).toContain("custom-runs");
  });

  it("sanitizes OSC/CSI/C1/bidi/newlines on /wf resume recovery errors and /wf run pre-confirmation error/cancel notifications", async () => {
    const repo = makeTempDir("tea-wf-l2-esc-");
    const harness = createHarness();
    const tuiCtx = harness.makeCtx(repo, { mode: "tui" });
    const wfCmd = harness.commands.get("wf")!;

    const osc52 = "\x1b]52;c;cHdu\x07";
    const csi = "\x1b[2J\x1b[31m";
    const c1 = "\x9b31m";
    const bidi = "\u202e";

    // 1. /wf resume on an untrusted run.json whose active attempt id carries terminal escapes & newline
    const badRunDir = join(repo, ".tea-workflow", "runs", "esc-wf", "r1");
    mkdirSync(badRunDir, { recursive: true });
    const badRunPath = join(badRunDir, "run.json");
    writeFileSync(
      badRunPath,
      JSON.stringify({
        schema_version: "twl.run.v1",
        workflow_id: "esc-wf",
        run_id: "r1",
        run_ref: ".tea-workflow/runs/esc-wf/r1/run.json",
        repo_root: repo,
        runs_dir: ".tea-workflow/runs",
        status: "active",
        revision: 1,
        finish_reached: false,
        budget: { used: 0, limit: 1 },
        nodes: {
          work: {
            id: "work",
            spec: { execution: "coordinator" },
            status: "running",
            attempts: [{ id: `att${osc52}${csi}${c1}${bidi}\n#1`, status: "bound" }],
          },
        },
        updated_at: "2026-12-22T00:00:00Z",
      }),
      "utf8",
    );

    // Cancelling (Esc -> undefined) on /wf resume with active attempts aborts cleanly without sending a followUp message
    const msgsBeforeCancel = harness.sentUserMessages.length;
    await wfCmd.handler(`resume "${badRunPath}"`, tuiCtx);
    expect(harness.sentUserMessages.length).toBe(msgsBeforeCancel);

    // Selecting "Recover interrupted attempt(s) & resume" runs recovery and sanitizes control escapes in errors
    const recoverSelectCtx = {
      ...tuiCtx,
      ui: {
        ...tuiCtx.ui,
        select: async (_title: string, options: string[]) => options[0],
      },
    } as unknown as ExtensionContext;
    await wfCmd.handler(`resume "${badRunPath}"`, recoverSelectCtx);
    const resumeNote = harness.notifications[harness.notifications.length - 1]?.text ?? "";
    expect(resumeNote).toContain("Failed to recover attempt");
    for (const bad of ["\x1b", "\x07", "\x9b", bidi]) {
      expect(resumeNote).not.toContain(bad);
    }
    expect(resumeNote).toContain('att31m #1"');

    // 2. /wf run pre-confirmation compile/runs_dir error and cancelled required parameter notification
    mkdirSync(join(repo, ".tea", "workflows"), { recursive: true });
    writeFileSync(
      join(repo, ".tea", "workflows", "bad-runs.twl"),
      [
        'workflow "bad-runs" {',
        `  runs_dir = "blocked${bidi}-runs"`,
        "  entry = a",
        "  node a {",
        '    execution = "coordinator"',
        '    skill = "tdd"',
        '    goal = "x"',
        '    on "ok" -> finish',
        "  }",
        "}",
      ].join("\n"),
      "utf8",
    );
    await wfCmd.handler("run bad-runs", tuiCtx);
    const runsDirNote = harness.notifications[harness.notifications.length - 1]?.text ?? "";
    expect(runsDirNote).toContain('Failed to compile workflow "bad-runs"');
    expect(runsDirNote).toContain("blocked-runs");
    for (const bad of ["\x1b", "\x07", "\x9b", bidi]) {
      expect(runsDirNote).not.toContain(bad);
    }

    writeFileSync(
      join(repo, ".tea", "workflows", "cancel-param.twl"),
      [
        'workflow "cancel-param" {',
        '  runs_dir = ".tea-workflow/runs"',
        "  entry = a",
        "  request {",
        `    required = ["goal${bidi}"]`,
        "  }",
        "  node a {",
        '    execution = "coordinator"',
        '    skill = "tdd"',
        '    goal = "x"',
        '    on "ok" -> finish',
        "  }",
        "}",
      ].join("\n"),
      "utf8",
    );
    // In harness, ui.input returns undefined -> triggers cancelled required-parameter warning
    await wfCmd.handler("run cancel-param", tuiCtx);
    const cancelNote = harness.notifications[harness.notifications.length - 1]?.text ?? "";
    expect(cancelNote).toContain('Cancelled: missing required parameter "goal"');
    for (const bad of ["\x1b", "\x07", "\x9b", bidi, "\n", "\r"]) {
      expect(cancelNote).not.toContain(bad);
    }
  });

  it("aborts in-flight workflow_step(dispatch_delegated) and skips stale usage/refresh when foregroundTracker resets session (P1-9)", async () => {
    const repo = makeTempDir("tea-wf-scope-repo-");
    mkdirSync(join(repo, "docs"), { recursive: true });
    writeFileSync(join(repo, "docs", "draft.md"), "# Draft\n", "utf8");
    const teaHome = makeTempDir("tea-wf-scope-home-");
    const env = { ...process.env, TEA_HOME: teaHome };
    const { runtime, model } = await createOfflineRuntime(teaHome);

    let usageRecorded = 0;
    let refreshAfterDispatch = 0;
    let streamStartedResolve: (() => void) | undefined;
    const streamStarted = new Promise<void>((r) => { streamStartedResolve = r; });
    let observedAbort = false;
    const streamFn = (_m: unknown, _ctx: unknown, opts?: { signal?: AbortSignal }) => {
      streamStartedResolve?.();
      return {
        async *[Symbol.asyncIterator]() {
          await new Promise<void>((resolve) => {
            if (opts?.signal?.aborted) { observedAbort = true; resolve(); return; }
            opts?.signal?.addEventListener("abort", () => { observedAbort = true; resolve(); }, { once: true });
            setTimeout(resolve, 400);
          });
          const msg = {
            role: "assistant",
            content: [{ type: "text", text: observedAbort ? "" : "late-stale-reply" }],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: observedAbort ? "aborted" : "stop",
            timestamp: Date.now(),
          };
          yield { type: "done", reason: observedAbort ? "aborted" : "stop", message: msg };
        },
      };
    };

    const tools = new Map<string, { execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; details: Record<string, unknown>; isError?: boolean }> }>();
    const entries: unknown[] = [];
    let trackedPath: string | null = null;
    let countingRefresh = false;
    const observer: WorkflowObserverController = {
      getTrackedPath: () => trackedPath,
      pinRun: (_c, p) => {
        trackedPath = p;
        entries.push({ type: "custom", customType: WORKFLOW_ACTIVE_RUN_ENTRY_TYPE, data: { runPath: p } });
        return readWorkflowRunSnapshot(p);
      },
      detachRun: () => { trackedPath = null; },
      refreshRun: () => {
        if (countingRefresh) refreshAfterDispatch += 1;
        return trackedPath ? readWorkflowRunSnapshot(trackedPath) : null;
      },
      syncFromBranchBash: () => false,
      isEnabled: () => true,
      clearUi: () => {},
    };
    const pi = {
      on() {},
      registerCommand() {},
      registerTool(def: { name: string; execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; details: Record<string, unknown>; isError?: boolean }> }) {
        tools.set(def.name, def);
      },
      registerMessageRenderer() {},
      appendEntry(customType: string, data: unknown) { entries.push({ type: "custom", customType, data }); },
      appendUsage() { usageRecorded += 1; },
      sendUserMessage() {},
      getAllTools: () => [],
    } as unknown as ExtensionAPI;
    const tracker = new ForegroundSubagentTracker();
    registerWorkflowTools(pi, observer, env, { streamFn, modelRuntime: runtime }, tracker);

    const ctx = {
      cwd: repo,
      hasUI: true,
      mode: "tui",
      model,
      sessionManager: { getBranch: () => entries, getEntries: () => entries, getSessionId: () => "s1", getLeafId: () => null },
      ui: { notify() {}, setStatus() {}, setWidget() {}, setWorkingMessage() {}, confirm: async () => true, select: async () => undefined, input: async () => undefined },
    } as unknown as ExtensionContext;

    await dispatchWorkflowSlashCommand(pi, 'run review-cycle scope=docs goal="Scope test"', ctx, observer, env);
    const runPath = trackedPath!;
    const snap = readWorkflowRunSnapshot(runPath)!;
    const manifestRel = `${snap.runsDir}/${snap.workflowId}/${snap.runId}/files.json`;
    writeFileSync(join(repo, manifestRel), JSON.stringify(["docs/draft.md"]), "utf8");
    const wfStep = tools.get("workflow_step")!;
    expect((await wfStep.execute("t1", { action: "complete", outcome: "ok", outputs: { files: manifestRel } }, undefined, undefined, ctx)).isError).toBeUndefined();

    const dispatchPromise = wfStep.execute(
      "t2",
      { action: "dispatch_delegated", agent: "code-reviewer", prompt: "Review draft" },
      undefined,
      undefined,
      ctx,
    );
    await streamStarted;
    countingRefresh = true;
    tracker.resetSession();
    await dispatchPromise;

    expect(observedAbort).toBe(true);
    expect(usageRecorded).toBe(0);
    expect(refreshAfterDispatch).toBe(0);
  });

  it("supports free-text /wf run, workflow_step(action='start') with confirmation/active-run/plan guards, save-to-run output, and timeline label", async () => {
    const repo = makeTempDir("tea-wf-ux-e2e-repo-");
    const harness = createHarness();
    const wfCmd = harness.commands.get("wf")!;
    const wfDraft = harness.tools.get("workflow_draft")!;
    const wfStep = harness.tools.get("workflow_step")!;

    const confirmPrompts: string[] = [];
    const baseCtx = harness.makeCtx(repo, { mode: "tui" });
    const tuiCtx = {
      ...baseCtx,
      ui: {
        ...baseCtx.ui,
        confirm: async (_title: string, body: string) => {
          confirmPrompts.push(body);
          return harness.confirmResponse;
        },
      },
    } as unknown as ExtensionContext;

    // 1. Save-to-run output includes sanitized /wf run example & agent start hint
    const reviewCycleTwl = BUILTIN_WORKFLOW_TEMPLATES.find((t) => t.name === "review-cycle")!.sourceText;
    const saved = await wfDraft.execute(
      "ux-save",
      { action: "save", name: "quick-review", twlContent: reviewCycleTwl, scope: "user" },
      undefined,
      undefined,
      tuiCtx,
    );
    expect(saved.isError).toBeUndefined();
    expect(saved.content[0]?.text).toContain('/wf run quick-review "<goal>"');
    expect(saved.content[0]?.text).toContain('workflow_step(action="start", workflow="quick-review"');

    // 2. Free-text /wf run binds goal automatically without key=value boilerplate
    await wfCmd.handler("run quick-review Fix login timeout on retry", tuiCtx);
    const runEntry = [...harness.entries].reverse().find(
      (e) => Boolean(e && typeof e === "object" && (e as { customType?: unknown }).customType === WORKFLOW_ACTIVE_RUN_ENTRY_TYPE),
    ) as { data: { runPath: string } };
    expect(runEntry?.data.runPath).toBeTruthy();
    const runJson = JSON.parse(readFileSync(runEntry.data.runPath, "utf8")) as { request: { params: Record<string, unknown> } };
    expect(runJson.request.params.goal).toBe("Fix login timeout on retry");

    // 3. workflow_step(action="start") blocks when an active run is already tracked
    const blockedActive = await wfStep.execute(
      "ux-start-dup",
      { action: "start", workflow: "quick-review", params: { goal: "Duplicate" } },
      undefined,
      undefined,
      tuiCtx,
    );
    expect(blockedActive.isError).toBe(true);
    expect(blockedActive.content[0]?.text).toContain("already tracked");

    // 4. Detach, then test cancel vs confirmed workflow_step(action="start") without extra sendUserMessage
    await wfCmd.handler("detach", tuiCtx);
    const msgCountBeforeStart = harness.sentUserMessages.length;
    harness.confirmResponse = false;
    const cancelled = await wfStep.execute(
      "ux-start-cancel",
      { action: "start", workflow: "quick-review", params: { goal: "Cancelled run" } },
      undefined,
      undefined,
      tuiCtx,
    );
    expect(cancelled.isError).toBe(true);
    expect(cancelled.details.cancelled).toBe(true);

    harness.confirmResponse = true;
    const started = await wfStep.execute(
      "ux-start-ok",
      { action: "start", workflow: "quick-review", params: { goal: "Agent started run" }, scope: ["src"] },
      undefined,
      undefined,
      tuiCtx,
    );
    expect(started.isError).toBeUndefined();
    expect(started.content[0]?.text).toContain("Workflow Run Active");
    expect(harness.sentUserMessages.length).toBe(msgCountBeforeStart);
    expect(confirmPrompts[confirmPrompts.length - 1]).toContain("- Scope:   src");
    expect(confirmPrompts[confirmPrompts.length - 1]).toContain('- Params:  goal="Agent started run"');

    // 5. Plan mode emits [guard-plan-readonly] on workflow_step(complete) & /wf stop
    harness.entries.push({ type: "custom", customType: PLAN_STATE_ENTRY_TYPE, data: { phase: "planning", planId: "plan-1", revision: 1 } });
    const planComplete = await wfStep.execute("ux-plan-comp", { action: "complete", outcome: "ok" }, undefined, undefined, tuiCtx);
    expect(planComplete.isError).toBe(true);
    expect(planComplete.content[0]?.text).toContain("[guard-plan-readonly]");
    await wfCmd.handler("stop in plan", tuiCtx);
    expect(harness.notifications[harness.notifications.length - 1]?.text).toContain("[guard-plan-readonly]");
    harness.entries.push({ type: "custom", customType: PLAN_STATE_ENTRY_TYPE, data: { phase: "idle", revision: 2 } });

    // 6. Config-level guardrails.readonly omits misleading '/readonly off' advice
    const roHarness = createHarness();
    writeFileSync(join(roHarness.teaHome, "tea.local.json"), JSON.stringify({ guardrails: { readonly: true } }), "utf8");
    const roCtx = roHarness.makeCtx(repo, { mode: "tui" });
    const cfgRoStart = await roHarness.tools.get("workflow_step")!.execute(
      "ux-cfg-ro",
      { action: "start", workflow: "review-cycle", params: { goal: "Blocked" } },
      undefined,
      undefined,
      roCtx,
    );
    expect(cfgRoStart.isError).toBe(true);
    expect(cfgRoStart.content[0]?.text).toContain("[guard-readonly]");
    expect(cfgRoStart.content[0]?.text).not.toContain("/readonly off");

    // 7. Timeline label formatting for workflow_step(action="start")
    expect(extractToolTargetLabel("workflow_step", { action: "start", workflow: "quick-review" })).toBe("start quick-review");
  });

  it("enforces workflow_draft(save) /plan, /readonly, protectedPaths, and secretDrop guardrails before confirm", async () => {
    const repo = makeTempDir("tea-wf-draft-guards-");
    const harness = createHarness();
    const tuiCtx = harness.makeCtx(repo, { mode: "tui" });
    const draftTool = harness.tools.get("workflow_draft")!;
    const validTwl = BUILTIN_WORKFLOW_TEMPLATES[0]!.sourceText;

    // 1. Active Plan mode blocks both project and user saves with [guard-plan-readonly] and 0 confirms
    harness.entries.push({ type: "custom", customType: PLAN_STATE_ENTRY_TYPE, data: { phase: "planning", planId: "plan-1", revision: 1 } });
    for (const scope of ["project", "user"] as const) {
      const res = await draftTool.execute(
        `draft-plan-${scope}`,
        { action: "save", name: `plan-blocked-${scope}`, scope, twlContent: validTwl },
        undefined,
        undefined,
        tuiCtx,
      );
      expect(res.isError).toBe(true);
      expect(res.content[0]?.text).toContain("[guard-plan-readonly]");
    }
    expect(harness.confirmCalls).toBe(0);
    expect(existsSync(join(repo, ".tea", "workflows", "plan-blocked-project.twl"))).toBe(false);
    expect(existsSync(join(harness.teaHome, "workflows", "plan-blocked-user.twl"))).toBe(false);
    harness.entries.push({ type: "custom", customType: PLAN_STATE_ENTRY_TYPE, data: { phase: "idle", revision: 2 } });

    // 2. Session /readonly blocks project save before confirm
    harness.entries.push({ type: "custom", customType: "tea-readonly-mode", data: { enabled: true } });
    const roRes = await draftTool.execute(
      "draft-ro",
      { action: "save", name: "ro-blocked", scope: "project", twlContent: validTwl },
      undefined,
      undefined,
      tuiCtx,
    );
    expect(roRes.isError).toBe(true);
    expect(roRes.content[0]?.text).toContain("[guard-readonly]");
    expect(harness.confirmCalls).toBe(0);
    expect(existsSync(join(repo, ".tea", "workflows", "ro-blocked.twl"))).toBe(false);
    harness.entries.push({ type: "custom", customType: "tea-readonly-mode", data: { enabled: false } });

    // 3. protectedPaths blocks matching .tea/workflows save before confirm
    writeFileSync(
      join(harness.teaHome, "tea.local.json"),
      JSON.stringify({ guardrails: { protectedPaths: [{ glob: ".tea/workflows/**", reason: "Locked" }] } }),
      "utf8",
    );
    const protRes = await draftTool.execute(
      "draft-prot",
      { action: "save", name: "prot-blocked", scope: "project", twlContent: validTwl },
      undefined,
      undefined,
      tuiCtx,
    );
    expect(protRes.isError).toBe(true);
    expect(protRes.content[0]?.text).toContain("[guard-protected-paths]");
    expect(harness.confirmCalls).toBe(0);
    expect(existsSync(join(repo, ".tea", "workflows", "prot-blocked.twl"))).toBe(false);

    // 4. secretDrop blocks embedded credential before confirm
    writeFileSync(join(harness.teaHome, "tea.local.json"), JSON.stringify({ guardrails: { secretDrop: true } }), "utf8");
    const synthAws = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const secretTwl = validTwl.replace("review-cycle", "secret-wf").replace("Produce", `Token ${synthAws}`);
    const secRes = await draftTool.execute(
      "draft-sec",
      { action: "save", name: "sec-blocked", scope: "project", twlContent: secretTwl },
      undefined,
      undefined,
      tuiCtx,
    );
    expect(secRes.isError).toBe(true);
    expect(secRes.content[0]?.text).toContain("[guard-secret-drop]");
    expect(harness.confirmCalls).toBe(0);
    expect(existsSync(join(repo, ".tea", "workflows", "sec-blocked.twl"))).toBe(false);
  });

  it("covers no-arg /wf overview (non-TUI fallback, panel action routing, reopen loops, answer title & Esc cancel)", async () => {
    const repo = makeTempDir("tea-wf-overview-");
    const harness = createHarness();
    const wfCmd = harness.commands.get("wf")!;
    const printCtx = harness.makeCtx(repo, { mode: "print" });

    // 1. Non-TUI /wf with no active run prints catalog list
    await wfCmd.handler("", printCtx);
    expect(harness.notifications.at(-1)?.text).toContain("review-cycle");

    // Create a run with a pending decision so we can test non-TUI status fallback & panel actions
    const decTwl = [
      'workflow "dec-wf" {',
      '  runs_dir = ".tea-workflow/runs"',
      "  entry = ask",
      "  request { required = [] }",
      "  node ask {",
      '    execution = "coordinator"',
      '    skill = "tdd"',
      '    goal = "Ask user"',
      '    on "ok" -> finish',
      '    on "needs_decision" -> pause',
      "  }",
      "}",
    ].join("\n");
    mkdirSync(join(repo, ".tea", "workflows"), { recursive: true });
    writeFileSync(join(repo, ".tea", "workflows", "dec-wf.twl"), decTwl, "utf8");
    approveProjectTrust(harness.teaHome, repo);
    await wfCmd.handler("run dec-wf", printCtx);
    const runPath = ([...harness.entries].reverse().find(
      (e) => Boolean(e && typeof e === "object" && (e as { customType?: unknown }).customType === WORKFLOW_ACTIVE_RUN_ENTRY_TYPE),
    ) as { data: { runPath: string } }).data.runPath;
    const snap = readWorkflowRunSnapshot(runPath)!;
    const attId = snap.activeAttempts[0]!.attemptId;
    const decRes = runTwlCommandSync(
      [
        "complete",
        `--run=${runPath}`,
        `--attempt=${attId}`,
        `--revision=${snap.revision}`,
        `--result=${JSON.stringify({ outcome: "needs_decision", decision_prompt: { question: "Approve deploy to prod?" } })}`,
        "--json",
      ],
      { cwd: repo, env: harness.env },
    );
    expect(decRes.ok).toBe(true);

    // 2. Non-TUI /wf with active/pending-decision run prints status report
    await wfCmd.handler("", printCtx);
    expect(harness.notifications.at(-1)?.text).toContain("dec-wf");
    expect(harness.notifications.at(-1)?.text).toContain("Pending decisions:");

    // 3. TUI /wf panel actions: answer cancel (Esc -> title carries question, 0 Usage warnings, reopens run),
    //    new cancel (Esc -> 0 Usage warnings, reopens catalog), attach -> reopen_run, detach, close
    const observedInitialTabs: Array<string | undefined> = [];
    const inputCalls: Array<{ title: string; placeholder?: string }> = [];
    const actionQueue: Array<{ kind: string; runPath?: string }> = [
      { kind: "answer" },
      { kind: "new" },
      { kind: "attach", runPath },
      { kind: "detach" },
    ];
    const baseTui = harness.makeCtx(repo, { mode: "tui" });
    const panelCtx = {
      ...baseTui,
      ui: {
        ...baseTui.ui,
        input: async (title: string, placeholder?: string) => {
          inputCalls.push({ title, placeholder });
          return undefined;
        },
        custom: async <T,>(factory: (tui: unknown, theme: unknown, kb: unknown, done: (res: T) => void) => { render(w: number): string[]; dispose(): void }) => {
          const nextAction = actionQueue.shift() ?? { kind: "close" };
          let capturedTab: string | undefined;
          const comp = factory(
            { requestRender: () => {}, terminal: { rows: 30, columns: 80 } },
            { fg: (_c: string, s: string) => s, bold: (s: string) => s },
            undefined,
            () => {},
          );
          const rendered = comp.render(80).join("\n");
          capturedTab = rendered.includes("Tab catalog") ? "run" : "catalog";
          observedInitialTabs.push(capturedTab);
          comp.dispose();
          return nextAction as T;
        },
      },
    } as unknown as ExtensionContext;

    const notesBefore = harness.notifications.length;
    await wfCmd.handler("", panelCtx);
    expect(inputCalls[0]?.title).toContain("Approve deploy to prod?");
    expect(inputCalls[0]?.placeholder).toBe("Enter your decision");
    expect(observedInitialTabs).toEqual(["run", "run", "catalog", "run"]);
    const newNotes = harness.notifications.slice(notesBefore).map((n) => n.text);
    expect(newNotes.some((t) => t.includes("Usage:"))).toBe(false);
    expect(newNotes.some((t) => t.includes("Detached workflow observer"))).toBe(true);
  });

  it("covers workflow_step action=begin, pre-execution bind fail-fast with 0 subagent calls, and public error paths", async () => {
    const repo = makeTempDir("tea-wf-step-paths-");
    const runtimeDir = makeTempDir("tea-wf-step-rt-");
    const { runtime, model } = await createOfflineRuntime(runtimeDir);
    let streamCalls = 0;
    const harness = createHarness({
      modelRuntime: runtime,
      streamFn: () => {
        streamCalls += 1;
        return makeSimpleAssistantStream(model, "should not run")();
      },
    });
    const wfStep = harness.tools.get("workflow_step")!;
    const wfCmd = harness.commands.get("wf")!;
    const agentsDir = join(harness.teaHome, "agents");
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(join(agentsDir, "reviewer.md"), "---\nname: reviewer\ndescription: Read-only reviewer\ncapability: readonly-shell\n---\nReview.\n", "utf8");
    writeFileSync(join(harness.teaHome, "tea.local.json"), JSON.stringify({ mounts: { agents: [agentsDir] } }), "utf8");
    approveProjectTrust(harness.teaHome, repo);
    const ctx = harness.makeCtx(repo, { mode: "print", model });

    // 1. Error when no active run exists
    const noRun = await wfStep.execute("s-norun", { action: "begin", nodeId: "work" }, undefined, undefined, ctx);
    expect(noRun.isError).toBe(true);
    expect(noRun.content[0]?.text).toContain("No active workflow run");

    // 2. Start a workflow with two delegated nodes where review has distinct_from = [work.executor]
    const distinctTwl = [
      'workflow "distinct-wf" {',
      '  runs_dir = ".tea-workflow/runs"',
      "  entry = work",
      "  request { required = [] }",
      "  node work {",
      '    execution = "delegated"',
      '    skill = "tdd"',
      '    goal = "Do work"',
      '    on "ok" -> review',
      "  }",
      "  node review {",
      '    execution = "delegated"',
      '    skill = "review-code"',
      '    goal = "Review work"',
      "    distinct_from = [node.work.executors]",
      '    on "ok" -> finish',
      "  }",
      "}",
    ].join("\n");
    mkdirSync(join(repo, ".tea", "workflows"), { recursive: true });
    writeFileSync(join(repo, ".tea", "workflows", "distinct-wf.twl"), distinctTwl, "utf8");
    await wfCmd.handler("run distinct-wf", ctx);

    // 3. Complete before any attempt is active returns error; finish before finish_reached returns error
    const noAttComplete = await wfStep.execute("s-noatt", { action: "complete", outcome: "ok" }, undefined, undefined, ctx);
    expect(noAttComplete.isError).toBe(true);
    const earlyFinish = await wfStep.execute("s-earlyfin", { action: "finish" }, undefined, undefined, ctx);
    expect(earlyFinish.isError).toBe(true);

    // 4. action="begin" starts ready node 'work', and empty prompt on dispatch_delegated fails
    const begun = await wfStep.execute("s-begin", { action: "begin", nodeId: "work" }, undefined, undefined, ctx);
    expect(begun.isError).toBeUndefined();
    expect(begun.content[0]?.text).toContain("work#1");

    const emptyPrompt = await wfStep.execute(
      "s-empty-p",
      { action: "dispatch_delegated", nodeId: "work", agent: "reviewer", prompt: "   " },
      undefined,
      undefined,
      ctx,
    );
    expect(emptyPrompt.isError).toBe(true);
    expect(emptyPrompt.content[0]?.text).toContain("requires a non-empty prompt");

    // Bind & complete work#1 with the exact same deterministic identity that dispatch_delegated will bind for 'reviewer'
    const runPath = ([...harness.entries].reverse().find(
      (e) => Boolean(e && typeof e === "object" && (e as { customType?: unknown }).customType === WORKFLOW_ACTIVE_RUN_ENTRY_TYPE),
    ) as { data: { runPath: string } }).data.runPath;
    const snap1 = readWorkflowRunSnapshot(runPath)!;
    const sameBody = `tea-subagent:reviewer:${model.provider}/${model.id}`;
    expect(
      runTwlCommandSync(
        ["bind", `--run=${runPath}`, "--attempt=work#1", `--revision=${snap1.revision}`, `--execution=${JSON.stringify({ body: sameBody, mode: "delegated" })}`, "--json"],
        { cwd: repo, env: harness.env },
      ).ok,
    ).toBe(true);

    // 5. Already-bound attempt rejected by dispatch_delegated without launching subagent
    const alreadyBound = await wfStep.execute(
      "s-bound",
      { action: "dispatch_delegated", nodeId: "work", agent: "reviewer", prompt: "Try reuse bound" },
      undefined,
      undefined,
      ctx,
    );
    expect(alreadyBound.isError).toBe(true);
    expect(alreadyBound.content[0]?.text).toContain("already bound");
    expect(streamCalls).toBe(0);

    // Complete work#1 so review becomes ready; dispatching same reviewer violates distinct_from at bind BEFORE runSubagent
    const snap2 = readWorkflowRunSnapshot(runPath)!;
    expect(
      runTwlCommandSync(
        ["complete", `--run=${runPath}`, "--attempt=work#1", `--revision=${snap2.revision}`, '--result={"outcome":"ok"}', "--json"],
        { cwd: repo, env: harness.env },
      ).ok,
    ).toBe(true);
    const bindFail = await wfStep.execute(
      "s-distinct",
      { action: "dispatch_delegated", nodeId: "review", agent: "reviewer", prompt: "Review own work" },
      undefined,
      undefined,
      ctx,
    );
    expect(bindFail.isError).toBe(true);
    expect(bindFail.content[0]?.text).toContain("Pre-execution bind failed");
    expect(streamCalls).toBe(0);
  });
});
