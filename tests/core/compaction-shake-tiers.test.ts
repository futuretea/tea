import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VIRTUAL_MODEL_STATE_ENTRY } from "@earendil-works/pi-coding-agent";
import {
  adjustContextUsageForShake,
  applyShakeTokenAdjustment,
  computePostAnchorShakeNetFreedTokens,
} from "../../src/core/guard/shake/context-usage.js";
import { readActiveShakeDeltas } from "../../src/core/guard/shake/project.js";
import { TEA_SHAKE_DELTA_ENTRY_TYPE } from "../../src/core/guard/shake/types.js";
import { registerCompactionCacheExtension } from "../../src/extensions/session/compaction-cache-ext.js";
import { registerShakeExtension } from "../../src/extensions/session/shake/index.js";
import { registerWireSnapshotHub } from "../../src/extensions/session/wire-snapshot-hub.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function repeatBlock(prefix: string, chars: number): string {
  const line = `${prefix}: ${"x".repeat(80)}\n`;
  return line.repeat(Math.max(1, Math.ceil(chars / line.length)));
}

function buildBloatedBranchEntries(lastAssistantTsMs: number): Array<Record<string, unknown>> {
  const entries: Array<Record<string, unknown>> = [];
  let prev: string | null = null;
  const push = (id: string, message: Record<string, unknown>) => {
    entries.push({ type: "message", id, parentId: prev, timestamp: new Date(lastAssistantTsMs - 60_000).toISOString(), message });
    prev = id;
  };
  push("u0", { role: "user", content: "Analyze codebase" });
  for (let i = 0; i < 6; i += 1) {
    push(`a${i}`, {
      role: "assistant",
      provider: "anthropic",
      model: "claude-sonnet-4",
      timestamp: lastAssistantTsMs - (10 - i) * 5_000,
      content: [
        { type: "thinking", thinking: repeatBlock(`thought ${i}`, 12_000) },
        { type: "toolCall", id: `tc-${i}`, name: "read", arguments: { path: "src/big.ts" } },
      ],
      usage: { input: 2_000, cacheRead: 20_000, cacheWrite: 0, output: 300 },
    });
    push(`r${i}`, {
      role: "toolResult",
      toolCallId: `tc-${i}`,
      toolName: "read",
      content: [{ type: "text", text: repeatBlock(`file dump ${i}`, 28_000) }],
      isError: false,
    });
  }
  push("u-last", { role: "user", content: "Continue" });
  push("a-last", {
    role: "assistant",
    provider: "anthropic",
    model: "claude-sonnet-4",
    timestamp: lastAssistantTsMs,
    content: [{ type: "text", text: "Ready to proceed." }],
    usage: { input: 1_000, cacheRead: 50_000, cacheWrite: 0, output: 200 },
  });
  return entries;
}

function createSessionHarness(teaHome: string, repo: string, contextWindow = 100_000) {
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const bus = new Map<string, Array<(payload: unknown) => void>>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void>; getArgumentCompletions?: (p: string) => unknown }>();
  const branchEntries: Array<Record<string, unknown>> = [];
  const notify = vi.fn();

  const pi = {
    on: (name: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) => {
      const list = handlers.get(name) ?? [];
      list.push(fn);
      handlers.set(name, list);
    },
    events: {
      on: (name: string, fn: (payload: unknown) => void) => {
        const list = bus.get(name) ?? [];
        list.push(fn);
        bus.set(name, list);
        return () => {};
      },
      emit: (name: string, payload: unknown) => {
        for (const fn of bus.get(name) ?? []) fn(payload);
      },
    },
    appendEntry: (customType: string, data: unknown) => {
      const prev = branchEntries.at(-1)?.id as string | undefined;
      branchEntries.push({
        type: "custom",
        id: `entry-${branchEntries.length + 1}`,
        parentId: prev ?? null,
        timestamp: new Date().toISOString(),
        customType,
        data,
      });
    },
    registerCommand: (name: string, spec: { handler: (args: string, ctx: ExtensionContext) => Promise<void>; getArgumentCompletions?: (p: string) => unknown }) => {
      commands.set(name, spec);
    },
    getSettings: () => ({ compaction: { enabled: true, reserveTokens: 10_000, keepRecentTokens: 10_000 } }),
    getThinkingLevel: () => "off",
  } as unknown as ExtensionAPI;

  const env: NodeJS.ProcessEnv = { ...process.env, TEA_HOME: teaHome };
  const wireReader = registerWireSnapshotHub(pi);
  registerCompactionCacheExtension(pi, env, wireReader);
  registerShakeExtension(pi, env);

  const ctx = {
    cwd: repo,
    hasUI: true,
    mode: "tui",
    model: { provider: "anthropic", id: "claude-sonnet-4", contextWindow },
    modelRegistry: { find: () => ({ provider: "anthropic", id: "claude-sonnet-4", contextWindow }) },
    sessionManager: {
      getSessionId: () => "sess-tier-test",
      getBranch: () => branchEntries,
      getEntries: () => branchEntries,
      getLeafId: () => (branchEntries.at(-1)?.id as string | undefined) ?? null,
    },
    getContextUsage: () => ({ tokens: 80_000, contextWindow, percent: 80 }),
    ui: { notify },
  } as unknown as ExtensionContext;

  const emitAsync = async (eventName: string, event: unknown) => {
    let last: unknown;
    for (const fn of handlers.get(eventName) ?? []) {
      const res = await fn(event, ctx);
      if (res !== undefined) last = res;
    }
    return last;
  };

  return { pi, ctx, env, branchEntries, commands, notify, wireReader, emitAsync };
}

describe("3-tier automatic shake pipeline & /shake command", () => {
  it("Tier 1A: never auto-shakes warm cache, but shakes cold-resume sessions with >= 20% savings", async () => {
    const teaHome = makeTempDir("tea-tier1a-home-");
    const repo = makeTempDir("tea-tier1a-repo-");
    const { ctx, branchEntries, notify, emitAsync } = createSessionHarness(teaHome, repo, 100_000);

    // Warm cache (last turn 20s ago) -> before_agent_start must NOT shake
    const now = Date.now();
    branchEntries.push(...buildBloatedBranchEntries(now - 20_000));
    await emitAsync("session_start", { type: "session_start" });
    await emitAsync("before_agent_start", { type: "before_agent_start" });
    expect(readActiveShakeDeltas(branchEntries)).toHaveLength(0);

    // Cold cache (last turn 10 minutes ago) -> before_agent_start auto-shakes
    branchEntries.length = 0;
    branchEntries.push(...buildBloatedBranchEntries(now - 10 * 60_000));
    await emitAsync("session_start", { type: "session_start" });
    await emitAsync("before_agent_start", { type: "before_agent_start" });
    const deltas = readActiveShakeDeltas(branchEntries);
    expect(deltas).toHaveLength(1);
    expect(deltas[0]!.reason).toBe("cold-resume");
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("Shaken (cold cache)"), "info");

    // Subsequent context hook projects the shaken delta
    const rawMsgs = branchEntries.filter((e) => e.type === "message").map((e) => e.message);
    const projected = (await emitAsync("context", { type: "context", messages: rawMsgs })) as
      | { messages: Array<{ toolCallId?: string; content: Array<{ text?: string }> }> }
      | undefined;
    expect(projected).toBeDefined();
    const firstResult = projected!.messages.find((m) => m.toolCallId === "tc-0");
    expect(firstResult?.content[0]?.text).toMatch(/^\[shaken /);
    expect(ctx.cwd).toBe(repo);
  });

  it("Tier 1B: intercepts threshold compaction when mechanical shake drops below 90% threshold, and NEVER cancels manual or overflow compactions", async () => {
    const teaHome = makeTempDir("tea-tier1b-home-");
    const repo = makeTempDir("tea-tier1b-repo-");
    // Disable preserveActiveWork/archiveTranscript so Tier 2 returns undefined when falling through
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({ compactionCache: { preserveActiveWork: false, archiveTranscript: false, autoShake: true } }),
      "utf8",
    );
    const { branchEntries, notify, emitAsync } = createSessionHarness(teaHome, repo, 100_000);
    branchEntries.push(...buildBloatedBranchEntries(Date.now() - 10_000));
    await emitAsync("session_start", { type: "session_start" });

    // Manual compaction MUST NOT be intercepted/cancelled by Tier 1B
    const manualRes = await emitAsync("session_before_compact", {
      reason: "manual",
      preparation: { tokensBefore: 85_000 },
      branchEntries,
    });
    expect(manualRes).toBeUndefined();
    expect(readActiveShakeDeltas(branchEntries)).toHaveLength(0);

    // Overflow compaction MUST NOT be intercepted/cancelled by Tier 1B
    const overflowRes = await emitAsync("session_before_compact", {
      reason: "overflow",
      preparation: { tokensBefore: 98_000 },
      branchEntries,
    });
    expect(overflowRes).toBeUndefined();
    expect(readActiveShakeDeltas(branchEntries)).toHaveLength(0);

    // Threshold compaction IS intercepted and skips LLM compaction
    const thresholdRes = await emitAsync("session_before_compact", {
      reason: "threshold",
      preparation: { tokensBefore: 85_000 },
      branchEntries,
    });
    expect(thresholdRes).toEqual({ cancel: true });
    const deltas = readActiveShakeDeltas(branchEntries);
    expect(deltas).toHaveLength(1);
    expect(deltas[0]!.reason).toBe("threshold-tier1");
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("skipped LLM compaction"), "info");

    // Second immediate threshold trigger (Pi _prepareRun on Turn N+1 before fresh usage) defers compaction cleanly without re-shaking or re-notifying
    const notifyBeforeDefer = notify.mock.calls.length;
    const secondRes = await emitAsync("session_before_compact", {
      reason: "threshold",
      preparation: { tokensBefore: 85_000 },
      branchEntries,
    });
    expect(secondRes).toEqual({ cancel: true });
    expect(readActiveShakeDeltas(branchEntries)).toHaveLength(1);
    expect(notify.mock.calls.length).toBe(notifyBeforeDefer);

    // Once a post-shake assistant reply lands, a subsequent threshold trigger whose remaining bloat cannot clear the 90% ceiling falls through to Tier 2
    branchEntries.push({
      type: "message",
      id: "a-post-shake",
      parentId: branchEntries.at(-1)?.id,
      timestamp: new Date().toISOString(),
      message: {
        role: "assistant",
        provider: "anthropic",
        model: "claude-sonnet-4",
        stopReason: "stop",
        content: [{ type: "text", text: "Post-shake reply" }],
      },
    });
    const thirdRes = await emitAsync("session_before_compact", {
      reason: "threshold",
      preparation: { tokensBefore: 98_000 },
      branchEntries,
    });
    expect(thirdRes).toBeUndefined();
  });

  it("recognizes Tea virtual smart routes as warm within TTL (no warm-cache auto-shake) and cleans up TEA_SHAKE_CHANGED_EVENT listeners on session_shutdown", async () => {
    const teaHome = makeTempDir("tea-route-warm-home-");
    const repo = makeTempDir("tea-route-warm-repo-");
    const bus = new Map<string, Set<(payload: unknown) => void>>();
    const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
    const branchEntries: Array<Record<string, unknown>> = [];
    const notify = vi.fn();

    const pi = {
      on: (name: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) => {
        const list = handlers.get(name) ?? [];
        list.push(fn);
        handlers.set(name, list);
      },
      events: {
        on: (name: string, fn: (payload: unknown) => void) => {
          const set = bus.get(name) ?? new Set();
          set.add(fn);
          bus.set(name, set);
          return () => set.delete(fn);
        },
        emit: (name: string, payload: unknown) => {
          for (const fn of bus.get(name) ?? []) fn(payload);
        },
      },
      appendEntry: (customType: string, data: unknown) => {
        branchEntries.push({ type: "custom", id: `e-${branchEntries.length}`, parentId: branchEntries.at(-1)?.id ?? null, customType, data });
      },
      registerCommand: () => {},
      getSettings: () => ({}),
      getThinkingLevel: () => "off",
    } as unknown as ExtensionAPI;

    const env = { ...process.env, TEA_HOME: teaHome };
    const hub = registerWireSnapshotHub(pi);
    registerCompactionCacheExtension(pi, env, hub);

    const now = Date.now();
    branchEntries.push(
      ...buildBloatedBranchEntries(now - 15_000),
      {
        type: "custom",
        id: "route-state-1",
        parentId: "a-last",
        timestamp: new Date(now - 15_000).toISOString(),
        customType: VIRTUAL_MODEL_STATE_ENTRY,
        data: {
          provider: "tea",
          modelId: "auto",
          state: { tier: "primary", modelRef: "anthropic/claude-sonnet-4", thinkingLevel: "high", pin: "auto", history: [] },
        },
      },
    );

    const ctx = {
      cwd: repo,
      hasUI: true,
      mode: "tui",
      model: { provider: "tea", id: "auto", api: "pi-virtual", contextWindow: 0 },
      modelRegistry: { find: () => ({ provider: "anthropic", id: "claude-sonnet-4", contextWindow: 100_000 }) },
      sessionManager: {
        getSessionId: () => "sess-route-warm",
        getBranch: () => branchEntries,
        getEntries: () => branchEntries,
        getLeafId: () => branchEntries.at(-1)?.id as string,
      },
      ui: { notify },
    } as unknown as ExtensionContext;

    for (const fn of handlers.get("session_start") ?? []) await fn({}, ctx);
    for (const fn of handlers.get("before_agent_start") ?? []) await fn({}, ctx);
    // Warm Smart Route resolving to anthropic/claude-sonnet-4 must NOT be treated as modelChanged / cold!
    expect(readActiveShakeDeltas(branchEntries)).toHaveLength(0);

    // session_shutdown unsubscribes all TEA_SHAKE_CHANGED_EVENT listeners cleanly (/reload hygiene)
    expect(bus.get("tea:shake-changed")?.size).toBe(2);
    for (const fn of handlers.get("session_shutdown") ?? []) await fn({}, ctx);
    expect(bus.get("tea:shake-changed")?.size).toBe(0);
  });

  it("supports /shake preview, dead, status, undo, completions, and invalidates wireSnapshotHub", async () => {
    const teaHome = makeTempDir("tea-shake-cmd-home-");
    const repo = makeTempDir("tea-shake-cmd-repo-");
    const { ctx, branchEntries, commands, notify, wireReader, emitAsync } = createSessionHarness(teaHome, repo, 100_000);
    branchEntries.push(...buildBloatedBranchEntries(Date.now() - 10_000));
    await emitAsync("session_start", { type: "session_start" });

    // Seed wire snapshot hub so we can verify /shake clears it
    await emitAsync("context_with_system", { messages: [{ role: "system", content: "sys" }, { role: "user", content: "hi" }] });
    expect(wireReader.getSnapshot()).toBeDefined();

    const shakeCmd = commands.get("shake")!;
    expect(shakeCmd).toBeDefined();
    expect((shakeCmd.getArgumentCompletions?.("p") as Array<{ value: string }>)?.[0]?.value).toBe("preview");

    // Preview does not mutate branch entries
    await shakeCmd.handler("preview", ctx);
    expect(branchEntries.filter((e) => e.customType === TEA_SHAKE_DELTA_ENTRY_TYPE)).toHaveLength(0);
    expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Shake preview (auto)"), "info");

    // /shake dead drops superseded reads and invalidates wireSnapshotHub
    await shakeCmd.handler("dead", ctx);
    expect(readActiveShakeDeltas(branchEntries)).toHaveLength(1);
    expect(wireReader.getSnapshot()).toBeUndefined();
    expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Shaken (dead)"), "info");

    // /shake status reports active delta
    await shakeCmd.handler("status", ctx);
    expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("1 active delta(s)"), "info");

    // /shake undo restores losslessly
    await shakeCmd.handler("undo", ctx);
    expect(readActiveShakeDeltas(branchEntries)).toHaveLength(0);
    expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Undid shake"), "info");
  });

  it("adjusts Pi's anchored context usage for post-assistant shakes/undos and resets once fresh provider usage arrives", () => {
    const mkApply = (deltaId: string, tokensFreed: number) => ({
      type: "custom",
      customType: TEA_SHAKE_DELTA_ENTRY_TYPE,
      data: {
        kind: "apply",
        deltaId,
        at: 1000,
        mode: "auto",
        reason: "manual",
        ops: [{ kind: "thinking", fingerprint: `fp-${deltaId}` }],
        tokensBefore: 100_000,
        tokensAfter: Math.max(0, 100_000 - tokensFreed),
        tokensFreed,
      },
    });
    const mkUndo = (targetDeltaId: string) => ({
      type: "custom",
      customType: TEA_SHAKE_DELTA_ENTRY_TYPE,
      data: { kind: "undo", at: 2000, targetDeltaId },
    });
    const mkAssistant = (usage: Record<string, unknown>, stopReason = "stop") => ({
      type: "message",
      message: { role: "assistant", stopReason, content: [{ type: "text", text: "ok" }], usage },
    });

    const baseUsage = { tokens: 160_000, contextWindow: 200_000, percent: 80 };
    const branch: unknown[] = [
      { type: "message", message: { role: "user", content: "hi" } },
      mkAssistant({ input: 2_000, cacheRead: 157_500, output: 500 }),
    ];

    // No shake -> untouched reference
    expect(adjustContextUsageForShake(baseUsage, branch)).toBe(baseUsage);

    // Chained shakes accumulate deductions against the pre-shake provider anchor
    branch.push(mkApply("d1", 40_000));
    expect(adjustContextUsageForShake(baseUsage, branch)).toEqual({
      tokens: 120_000,
      contextWindow: 200_000,
      percent: 60,
    });
    branch.push(mkApply("d2", 20_000));
    expect(adjustContextUsageForShake(baseUsage, branch)).toEqual({
      tokens: 100_000,
      contextWindow: 200_000,
      percent: 50,
    });

    // Aborted / error / zero-usage assistant turns do NOT replace the usage anchor
    branch.push(mkAssistant({ input: 5_000, output: 10 }, "aborted"));
    branch.push(mkAssistant({ input: 5_000, output: 10 }, "error"));
    branch.push(mkAssistant({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }));
    expect(computePostAnchorShakeNetFreedTokens(branch)).toBe(60_000);

    // Undo d2 restores 20k immediately
    branch.push(mkUndo("d2"));
    expect(adjustContextUsageForShake(baseUsage, branch)).toEqual({
      tokens: 120_000,
      contextWindow: 200_000,
      percent: 60,
    });

    // Fresh answered assistant turn with positive usage resets net credit to 0 (exact provider usage)
    branch.push(mkAssistant({ input: 1_000, cacheRead: 121_000, output: 400 }));
    const freshUsage = { tokens: 122_400, contextWindow: 200_000, percent: 61.2 };
    expect(computePostAnchorShakeNetFreedTokens(branch)).toBe(0);
    expect(adjustContextUsageForShake(freshUsage, branch)).toBe(freshUsage);

    // Undoing d1 AFTER the post-shake assistant reply adds the restored 40k back
    branch.push(mkUndo("d1"));
    expect(computePostAnchorShakeNetFreedTokens(branch)).toBe(-40_000);
    expect(adjustContextUsageForShake(freshUsage, branch)).toEqual({
      tokens: 162_400,
      contextWindow: 200_000,
      percent: 81.2,
    });

    // context_edit invalidates earlier assistant usage -> Pi estimates all unshaken messages, so active shakes apply
    const afterEditBranch = [
      mkAssistant({ input: 80_000, output: 200 }),
      mkApply("d3", 15_000),
      mkAssistant({ input: 65_000, output: 200 }),
      { type: "context_edit", targetId: "x", replacement: null },
    ];
    expect(computePostAnchorShakeNetFreedTokens(afterEditBranch)).toBe(15_000);

    // Post-compaction null usage stays null, pre-compaction shakes do not bleed across compaction, and tokens floor at 0
    const postCompactNull = { tokens: null, contextWindow: 200_000, percent: null };
    expect(adjustContextUsageForShake(postCompactNull, [mkApply("d-old", 30_000), { type: "compaction" }])).toBe(postCompactNull);
    expect(computePostAnchorShakeNetFreedTokens([mkApply("d-old", 30_000), { type: "compaction" }, mkUndo("d-old")])).toBe(0);
    expect(applyShakeTokenAdjustment({ tokens: 10_000, contextWindow: 200_000, percent: 5 }, 25_000)).toEqual({
      tokens: 0,
      contextWindow: 200_000,
      percent: 0,
    });
  });
});
