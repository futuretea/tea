import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_COMPACTION_SETTINGS,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { ACTIVE_WORK_HEADING, applyActiveWorkAnchor, extractBranchActiveWorkSnapshot, findMissingHardFactLines } from "../../src/core/config/compaction/active-work.js";
import { estimateSummaryTokens } from "../../src/core/config/compaction/budget-trim.js";
import { extractIdentifiersFromCompactionInput } from "../../src/core/config/compaction/identifiers.js";
import {
  MAX_SINGLE_PRESERVED_USER_CHARS,
  PRESERVED_USER_MESSAGES_TAG,
  computePreservedUserTokenBudget,
  extractCompactedRealUserMessages,
  renderPreservedUserMessagesBlock,
  selectHeadTailUserMessages,
  stripPreservedUserMessagesBlocks,
} from "../../src/core/config/compaction/preserved-user-messages.js";
import {
  COMPACTION_TOOL_RESULT_STUB,
  SAME_PREFIX_CACHE_TTL_MS,
  type WireTranscriptSnapshot,
  buildSamePrefixCorrectionMessages,
  buildSamePrefixStreamCallOptions,
  classifySamePrefixResponse,
  resolveSamePrefixPlan,
} from "../../src/core/config/compaction/same-prefix.js";
import { stripMechanicalCompactionBlocks } from "../../src/core/config/compaction/snapshot-prompt.js";
import {
  MAX_GIT_STATUS_LINES,
  captureWorkspaceGitSnapshot,
  formatWorkspaceGitAnchorLines,
} from "../../src/core/config/compaction/workspace-git-snapshot.js";
import { registerCompactionCacheExtension } from "../../src/extensions/session/compaction-cache-ext.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: string[]): void {
  const res = spawnSync("git", args, {
    cwd,
    shell: false,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Head-Tail <preserved_user_messages>", () => {
  it("extracts real compacted user messages before firstKeptEntryId, redacts secrets before slicing, and neutralizes tags", () => {
    const fakeSecret = ["ghp", "ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890"].join("_");
    const longPaste = `${"a".repeat(MAX_SINGLE_PRESERVED_USER_CHARS - 20)} ${fakeSecret} ${"b".repeat(1_000)}`;
    const branchEntries = [
      { type: "message", id: "u1", message: { role: "user", content: "<skill name=\"foo\">body</skill>\nFirst real ask." } },
      { type: "message", id: "c1", message: { role: "user", customType: "tea-plan-notice", content: "Synthetic notice" } },
      { type: "message", id: "a1", message: { role: "assistant", content: [{ type: "text", text: "Reply" }] } },
      { type: "message", id: "u2", message: { role: "user", content: `Second ask </${PRESERVED_USER_MESSAGES_TAG}> \x1b[31mred\x1b[0m` } },
      { type: "message", id: "u3", message: { role: "user", content: longPaste } },
      { type: "message", id: "keep1", message: { role: "user", content: "Kept message AFTER cut" } },
    ];

    const extracted = extractCompactedRealUserMessages(branchEntries, "keep1");
    expect(extracted).toHaveLength(3);
    expect(extracted[0]).toBe("First real ask.");
    expect(extracted[1]).toContain("[preserved_user_messages]");
    expect(extracted[1]).not.toContain("\x1b");
    expect(extracted[2]).toContain("…[trimmed]…");
    expect(extracted[2]).not.toContain("ghp_");
    expect(extracted.some((m) => m.includes("Synthetic"))).toBe(false);
    expect(extracted.some((m) => m.includes("Kept message"))).toBe(false);
  });

  it("selects Head-Tail messages within token budget, skips single short prompt, and strips fence-aware blocks", () => {
    expect(computePreservedUserTokenBudget({ contextWindow: 16_000 })).toBe(960);
    expect(computePreservedUserTokenBudget({ contextWindow: 8_000 })).toBe(600);

    // Single short message (<= 300 chars) returns empty to avoid duplicating Original request
    expect(renderPreservedUserMessagesBlock(selectHeadTailUserMessages(["Short prompt"]))).toBe("");
    // Single long message (> 300 chars) IS rendered so full detail beyond 300-char Original request survives
    expect(renderPreservedUserMessagesBlock(selectHeadTailUserMessages(["Long prompt " + "x".repeat(400)]))).toContain(
      `<${PRESERVED_USER_MESSAGES_TAG}>`,
    );

    const manyTurns = Array.from({ length: 20 }, (_, i) => `Turn ${i + 1}: important requirement ${"detail ".repeat(14)}`);
    const sel = selectHeadTailUserMessages(manyTurns, { maxTokens: 180 });
    expect(sel.head[0]).toContain("Turn 1:");
    expect(sel.tail.at(-1)).toContain("Turn 20:");
    expect(sel.omittedCount).toBeGreaterThan(0);

    const rendered = renderPreservedUserMessagesBlock(sel);
    expect(rendered).toContain("omitted; see summary and compaction archives");
    expect(rendered).toContain("Turn 1:");
    expect(rendered).toContain("Turn 20:");

    // Fence-aware stripping preserves fenced examples and strips real blocks from <previous-summary> and <identifiers>
    const combined = [
      "## Active Work",
      "- **Original request:** Turn 1",
      "",
      rendered,
      "",
      "## Goal",
      "```xml",
      `<${PRESERVED_USER_MESSAGES_TAG}>`,
      "1. Fenced example `src/in-fence.ts`",
      `</${PRESERVED_USER_MESSAGES_TAG}>`,
      "```",
      "Keep `src/active-body.ts`",
    ].join("\n");

    expect(stripPreservedUserMessagesBlocks(combined)).not.toContain("Turn 20:");
    expect(stripPreservedUserMessagesBlocks(combined)).toContain("src/in-fence.ts");
    expect(stripMechanicalCompactionBlocks(combined)).not.toContain("Turn 20:");
    expect(stripMechanicalCompactionBlocks(combined)).toContain("src/active-body.ts");

    const ids = extractIdentifiersFromCompactionInput({
      messagesToSummarize: [],
      turnPrefixMessages: [],
      previousSummary: combined.replace("Turn 20:", "Turn 20 `src/only-in-preserved.ts`:"),
    });
    expect(ids.some((i) => i.value === "src/only-in-preserved.ts")).toBe(false);
    expect(ids.some((i) => i.value === "src/active-body.ts")).toBe(true);

    // P1 #3: large CJK first turn on small 8k window fits headBudget without starving tail, and tiny maxTokens=32 stays bounded
    const largeCjkFirst = `首轮核心需求：${"需要严格保留多轮上下文关键信息并控制摘要长度。".repeat(52)}`;
    const cjkSel = selectHeadTailUserMessages(
      [
        largeCjkFirst,
        "第二轮补充要求：需要额外覆盖边界条件、回退路径与单测回归校验，避免遗漏旧分支约束。",
        "第三轮最新纠偏：保留测试",
      ],
      { contextWindow: 8_000 },
    );
    expect(cjkSel.head).toHaveLength(1);
    expect(estimateSummaryTokens(cjkSel.head[0]!)).toBeLessThanOrEqual(210);
    expect(cjkSel.tail.length).toBeGreaterThanOrEqual(1);
    expect(cjkSel.tail.at(-1)).toContain("第三轮最新纠偏");

    const tinySel = selectHeadTailUserMessages([largeCjkFirst], { maxTokens: 32 });
    expect(estimateSummaryTokens(tinySel.head[0]!)).toBeLessThanOrEqual(32);

    // P1 #4 + P2 #8: bullet-only summary body after <preserved_user_messages> is NOT swallowed into ## Active Work,
    // and "merged" inside <preserved_user_messages> does NOT falsely retire handles in Hard facts
    const bulletBodySummary = [
      "## Active Work",
      "- **Original request:** Keep auth fix",
      "- **Constraints:**",
      "  - Always run tests",
      "",
      `<${PRESERVED_USER_MESSAGES_TAG}>`,
      "1. Fix `src/auth.ts` after PR #10 was merged.",
      `</${PRESERVED_USER_MESSAGES_TAG}>`,
      "",
      "- Updated `src/billing/core.ts` handler",
      "- Verified `src/billing/tax.ts` edge cases",
    ].join("\n");

    const strippedBullets = stripMechanicalCompactionBlocks(bulletBodySummary);
    expect(strippedBullets).toContain("- Updated `src/billing/core.ts` handler");
    expect(strippedBullets).toContain("- Verified `src/billing/tax.ts` edge cases");

    const snapBullets = extractBranchActiveWorkSnapshot([], bulletBodySummary);
    expect(snapBullets.standingConstraints).toEqual(["Always run tests"]);
    expect(snapBullets.priorHardFacts).toEqual([]);

    const bodyIds = extractIdentifiersFromCompactionInput({
      messagesToSummarize: [],
      turnPrefixMessages: [],
      previousSummary: bulletBodySummary,
    });
    expect(bodyIds.some((i) => i.value === "src/billing/core.ts")).toBe(true);

    const missingFacts = findMissingHardFactLines({
      summaryBody: "## Goal\nContinue work.",
      previousSummary: bulletBodySummary,
      identifiers: [{ value: "src/auth.ts", line: "Fix `src/auth.ts`" }],
      priorHardFacts: [],
    });
    expect(missingFacts.some((l) => l.includes("src/auth.ts"))).toBe(true);
  });
});

describe("20ms read-only live Git workspace snapshot", () => {
  it("returns undefined outside git repos and captures branch, HEAD SHA, dirty files, and truncation cap in real git repos", () => {
    const nonGit = makeTempDir("tea-nongit-");
    expect(captureWorkspaceGitSnapshot(nonGit)).toBeUndefined();

    const repo = makeTempDir("tea-git-snap-");
    runGit(repo, ["init", "-b", "main"]);
    // Unborn HEAD (no commits yet) with 1 untracked file
    writeFileSync(join(repo, "README.md"), "hello\n", "utf8");
    const unbornSnap = captureWorkspaceGitSnapshot(repo);
    expect(unbornSnap).toBeDefined();
    expect(unbornSnap!.branch).toBe("main");
    expect(unbornSnap!.headSha).toBeUndefined();
    expect(unbornSnap!.totalDirtyCount).toBe(1);

    // Clean commit
    runGit(repo, ["add", "README.md"]);
    runGit(repo, ["commit", "-m", "init"]);
    const cleanSnap = captureWorkspaceGitSnapshot(repo);
    expect(cleanSnap).toBeDefined();
    expect(cleanSnap!.branch).toBe("main");
    expect(cleanSnap!.headSha).toMatch(/^[0-9a-f]{4,}$/i);
    expect(cleanSnap!.totalDirtyCount).toBe(0);
    expect(formatWorkspaceGitAnchorLines(cleanSnap!)[0]).toContain("clean");

    // 25 dirty files -> caps at MAX_GIT_STATUS_LINES (20) with (+5 more)
    writeFileSync(join(repo, "README.md"), "modified\n", "utf8");
    for (let i = 1; i <= 24; i += 1) {
      writeFileSync(join(repo, `file-${String(i).padStart(2, "0")}.txt`), `${i}\n`, "utf8");
    }
    const dirtySnap = captureWorkspaceGitSnapshot(repo);
    expect(dirtySnap).toBeDefined();
    expect(dirtySnap!.totalDirtyCount).toBe(25);
    expect(dirtySnap!.dirtyLines).toHaveLength(MAX_GIT_STATUS_LINES);
    const formatted = formatWorkspaceGitAnchorLines(dirtySnap!).join("\n");
    expect(formatted).toContain("25 modified/untracked:");
    expect(formatted).toContain("(+5 more)");

    // Anchored cleanly into ## Active Work alongside <preserved_user_messages>
    const snap = extractBranchActiveWorkSnapshot([], undefined, { workspaceGit: dirtySnap });
    const anchored = applyActiveWorkAnchor("## Goal\nShip v2.", {
      snapshot: snap,
      identifiers: [],
      preservedUserMessagesBlock: `<${PRESERVED_USER_MESSAGES_TAG}>\n1. Keep me\n</${PRESERVED_USER_MESSAGES_TAG}>`,
    });
    expect(anchored.startsWith(ACTIVE_WORK_HEADING)).toBe(true);
    expect(anchored).toContain("- **Workspace git:** branch `main`");
    expect(anchored.indexOf("## Active Work")).toBeLessThan(anchored.indexOf(`<${PRESERVED_USER_MESSAGES_TAG}>`));
    expect(anchored.indexOf(`<${PRESERVED_USER_MESSAGES_TAG}>`)).toBeLessThan(anchored.indexOf("## Goal"));

    // Detached HEAD & read-only index (no stale .git/index.lock created) + secret-like filename redaction
    const fakeToken = ["ghp", "ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890"].join("_");
    writeFileSync(join(repo, `secret-${fakeToken}.txt`), "x\n", "utf8");
    runGit(repo, ["checkout", "--detach", "HEAD"]);
    const detachedSnap = captureWorkspaceGitSnapshot(repo);
    expect(detachedSnap).toBeDefined();
    expect(detachedSnap!.branch).toMatch(/^detached@[0-9a-f]{4,}$/i);
    expect(detachedSnap!.dirtyLines.some((l) => l.includes("ghp_"))).toBe(false);
  });
});

describe("same-prefix KV-cache planner & dual-mode integration", () => {
  it("validates snapshot freshness/matching, closes open trailing toolCalls, rejects trailing user/custom roles, and builds corrective retries", () => {
    const now = 1_000_000;
    const baseSnapshot: WireTranscriptSnapshot = {
      sessionId: "s-1",
      modelKey: "anthropic/claude-opus-4-6",
      thinkingLevel: "high",
      capturedAtMs: now - 10_000,
      messages: [
        { role: "system", content: "System prompt", toolsAdded: [{ name: "read" }] },
        { role: "user", content: "Inspect `src/a.ts`", timestamp: 100 },
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "src/a.ts" } }],
          timestamp: 101,
        },
        { role: "toolResult", toolCallId: "call-1", toolName: "read", content: [{ type: "text", text: "file body" }], timestamp: 102 },
        { role: "user", content: "Kept turn", timestamp: 200 },
      ],
    };

    // Valid cut at toolResult (index 3)
    const ok = resolveSamePrefixPlan({
      snapshot: baseSnapshot,
      sessionId: "s-1",
      modelKey: "anthropic/claude-opus-4-6",
      thinkingLevel: "high",
      contextWindow: 200_000,
      messagesToSummarize: [
        { role: "user", content: "Inspect `src/a.ts`", timestamp: 100 },
        { role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "read" }], timestamp: 101 },
        { role: "toolResult", toolCallId: "call-1", toolName: "read", content: [{ type: "text", text: "raw body" }], timestamp: 102 },
      ],
      turnPrefixMessages: [],
      nowMs: now,
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.cutIndex).toBe(3);
      expect(ok.prefixMessages).toHaveLength(4);
      expect((ok.prefixMessages[0] as { role: string }).role).toBe("system");
    }

    // Open trailing toolCall at cut index 2 gets closed with COMPACTION_TOOL_RESULT_STUB
    const withStub = resolveSamePrefixPlan({
      snapshot: baseSnapshot,
      sessionId: "s-1",
      modelKey: "anthropic/claude-opus-4-6",
      thinkingLevel: "high",
      contextWindow: 200_000,
      messagesToSummarize: [
        { role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "read" }], timestamp: 101 },
      ],
      turnPrefixMessages: [],
      nowMs: now,
    });
    expect(withStub.ok).toBe(true);
    if (withStub.ok) {
      const last = withStub.prefixMessages.at(-1) as { role: string; toolCallId: string; content: Array<{ text: string }> };
      expect(last.role).toBe("toolResult");
      expect(last.toolCallId).toBe("call-1");
      expect(last.content[0]!.text).toBe(COMPACTION_TOOL_RESULT_STUB);
    }

    // Fail-closed rejections: stale TTL, model mismatch, trailing user role, >85% contextWindow
    expect(
      resolveSamePrefixPlan({
        snapshot: { ...baseSnapshot, capturedAtMs: now - SAME_PREFIX_CACHE_TTL_MS - 1 },
        sessionId: "s-1",
        modelKey: "anthropic/claude-opus-4-6",
        thinkingLevel: "high",
        messagesToSummarize: [baseSnapshot.messages[3]],
        turnPrefixMessages: [],
        nowMs: now,
      }),
    ).toEqual({ ok: false, reason: "stale_wire_snapshot" });

    expect(
      resolveSamePrefixPlan({
        snapshot: baseSnapshot,
        sessionId: "s-1",
        modelKey: "anthropic/claude-sonnet-4-6",
        thinkingLevel: "high",
        messagesToSummarize: [baseSnapshot.messages[3]],
        turnPrefixMessages: [],
        nowMs: now,
      }),
    ).toEqual({ ok: false, reason: "model_mismatch" });

    expect(
      resolveSamePrefixPlan({
        snapshot: baseSnapshot,
        sessionId: "s-1",
        modelKey: "anthropic/claude-opus-4-6",
        thinkingLevel: "high",
        messagesToSummarize: [baseSnapshot.messages[1]],
        turnPrefixMessages: [],
        nowMs: now,
      }),
    ).toEqual({ ok: false, reason: "trailing_non_assistant_role" });

    expect(
      resolveSamePrefixPlan({
        snapshot: baseSnapshot,
        sessionId: "s-1",
        modelKey: "anthropic/claude-opus-4-6",
        thinkingLevel: "high",
        contextWindow: 100,
        messagesToSummarize: [baseSnapshot.messages[3]],
        turnPrefixMessages: [],
        nowMs: now,
      }),
    ).toEqual({ ok: false, reason: "exceeds_same_prefix_window_ratio" });

    // Corrective retry messages & options preserve cache prefix (omit cacheRetention:"none" & maxTokens)
    const toolCorr = buildSamePrefixCorrectionMessages(baseSnapshot.messages[2], "tool_calls", now);
    expect(toolCorr).toHaveLength(2);
    expect((toolCorr[1] as { isError: boolean; toolCallId: string }).isError).toBe(true);
    expect((toolCorr[1] as { toolCallId: string }).toolCallId).toBe("call-1");

    const opts1 = buildSamePrefixStreamCallOptions({
      model: { api: "anthropic-messages", reasoning: true, maxTokens: 64_000 },
      thinkingLevel: "high",
      signal: undefined,
      sessionId: "s-1",
      retryPolicy: { enabled: true, maxRetries: 2 },
      isCorrectiveRetry: false,
    });
    expect(opts1.reasoning).toBe("high");
    expect(opts1.cacheRetention).toBeUndefined();
    expect(opts1.maxTokens).toBeUndefined();
    expect(opts1.maxRetries).toBe(2);

    const opts2 = buildSamePrefixStreamCallOptions({
      model: { api: "anthropic-messages", reasoning: true, maxTokens: 64_000 },
      thinkingLevel: "high",
      signal: undefined,
      sessionId: "s-1",
      retryPolicy: { enabled: true, maxRetries: 2 },
      isCorrectiveRetry: true,
    });
    expect(opts2.maxRetries).toBe(0);

    // P0 #1 + P1 #6: classifySamePrefixResponse requires explicit <summary> tags and falls back directly on empty/thinking-only
    expect(
      classifySamePrefixResponse(
        { stopReason: "stop", content: [{ type: "text", text: "I cannot run tools right now." }] },
        undefined,
        200_000,
      ),
    ).toEqual({ kind: "correct", reason: "malformed_summary" });
    expect(
      classifySamePrefixResponse(
        { stopReason: "stop", content: [{ type: "thinking", thinking: "Internal only" }] },
        undefined,
        200_000,
      ),
    ).toEqual({ kind: "fallback" });
    expect(
      classifySamePrefixResponse(
        { stopReason: "length", content: [{ type: "text", text: "<summary>partial" }] },
        undefined,
        200_000,
      ),
    ).toEqual({ kind: "fallback" });
    expect(
      classifySamePrefixResponse({ stopReason: "aborted", content: [] }, undefined, 200_000),
    ).toEqual({ kind: "abort" });

    // P1 #6: Bedrock Converse / Google Gemini reject trailing toolResult or open toolCalls (strict alternation)
    expect(
      resolveSamePrefixPlan({
        snapshot: baseSnapshot,
        sessionId: "s-1",
        modelKey: "anthropic/claude-opus-4-6",
        modelApi: "bedrock-converse-stream",
        thinkingLevel: "high",
        contextWindow: 200_000,
        messagesToSummarize: [baseSnapshot.messages[3]],
        turnPrefixMessages: [],
        nowMs: now,
      }),
    ).toEqual({ ok: false, reason: "strict_alternation_requires_closed_assistant" });

    expect(
      resolveSamePrefixPlan({
        snapshot: baseSnapshot,
        sessionId: "s-1",
        modelKey: "anthropic/claude-opus-4-6",
        modelApi: "google-generative-ai",
        thinkingLevel: "high",
        contextWindow: 200_000,
        messagesToSummarize: [baseSnapshot.messages[2]],
        turnPrefixMessages: [],
        nowMs: now,
      }),
    ).toEqual({ ok: false, reason: "strict_alternation_requires_closed_assistant" });

    // P1 #5: messagesMatchAtCutPoint rejects toolCall-vs-text mismatch and missing timestamps
    const ambiguousSnap: WireTranscriptSnapshot = {
      sessionId: "s-1",
      modelKey: "anthropic/claude-opus-4-6",
      thinkingLevel: "high",
      capturedAtMs: now - 5_000,
      messages: [
        { role: "system", content: "Sys" },
        { role: "assistant", content: [{ type: "toolCall", id: "tc-1", name: "read" }], timestamp: 500 },
        { role: "assistant", content: [{ type: "text", text: "Done." }], timestamp: 600 },
      ],
    };
    expect(
      resolveSamePrefixPlan({
        snapshot: ambiguousSnap,
        sessionId: "s-1",
        modelKey: "anthropic/claude-opus-4-6",
        thinkingLevel: "high",
        messagesToSummarize: [{ role: "assistant", content: [{ type: "text", text: "Done." }], timestamp: 500 }],
        turnPrefixMessages: [],
        nowMs: now,
      }),
    ).toEqual({ ok: false, reason: "cut_point_unmatched" });
    expect(
      resolveSamePrefixPlan({
        snapshot: ambiguousSnap,
        sessionId: "s-1",
        modelKey: "anthropic/claude-opus-4-6",
        thinkingLevel: "high",
        messagesToSummarize: [{ role: "assistant", content: [{ type: "text", text: "Done." }] }],
        turnPrefixMessages: [],
        nowMs: now,
      }),
    ).toEqual({ ok: false, reason: "cut_point_unmatched" });

    // Split-turn & toolOutputClearing-cleared toolResult match accurately via toolCallId + timestamp
    const clearedSnap: WireTranscriptSnapshot = {
      sessionId: "s-1",
      modelKey: "anthropic/claude-opus-4-6",
      thinkingLevel: "high",
      capturedAtMs: now - 5_000,
      messages: [
        { role: "system", content: "Sys" },
        { role: "assistant", content: [{ type: "toolCall", id: "tc-cleared", name: "bash" }], timestamp: 700 },
        { role: "toolResult", toolCallId: "tc-cleared", toolName: "bash", content: [{ type: "text", text: "[Tool output cleared at compaction boundary]" }], timestamp: 701 },
      ],
    };
    const splitPlan = resolveSamePrefixPlan({
      snapshot: clearedSnap,
      sessionId: "s-1",
      modelKey: "anthropic/claude-opus-4-6",
      thinkingLevel: "high",
      messagesToSummarize: [],
      turnPrefixMessages: [
        { role: "toolResult", toolCallId: "tc-cleared", toolName: "bash", content: [{ type: "text", text: "huge original stdout" }], timestamp: 701 },
      ],
      isSplitTurn: true,
      nowMs: now,
    });
    expect(splitPlan.ok).toBe(true);
    if (splitPlan.ok) expect(splitPlan.cutIndex).toBe(2);
  });

  it("executes same-prefix KV-cache compaction with prefix-preserving toolCall retry, attaches Git + <preserved_user_messages>, falls back on error, and never falls back on abort", async () => {
    const teaHome = makeTempDir("tea-v2-home-");
    const repo = makeTempDir("tea-v2-repo-");
    runGit(repo, ["init", "-b", "feat/compact-v2"]);
    writeFileSync(join(repo, "app.ts"), "export const v = 1;\n", "utf8");
    runGit(repo, ["add", "app.ts"]);
    runGit(repo, ["commit", "-m", "initial"]);
    writeFileSync(join(repo, "app.ts"), "export const v = 2;\n", "utf8");

    const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
    const pi = {
      on(event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      appendEntry() {},
      getSettings() { return { compaction: { ...DEFAULT_COMPACTION_SETTINGS }, retry: { enabled: true, maxRetries: 2, baseDelayMs: 0 } }; },
      getThinkingLevel() { return "high"; },
    } as unknown as ExtensionAPI;

    registerCompactionCacheExtension(pi, { ...process.env, TEA_HOME: teaHome });

    const emit = async (name: string, payload: unknown, ctx: ExtensionContext) => {
      let last: unknown;
      for (const fn of handlers.get(name) ?? []) last = await fn(payload, ctx);
      return last;
    };

    const physicalModel = {
      provider: "anthropic",
      id: "claude-opus-4-6",
      api: "anthropic-messages",
      contextWindow: 200_000,
      maxTokens: 64_000,
      reasoning: true,
      thinkingLevelMap: { max: "max" },
    };

    const streamCalls: Array<{ context: { systemPrompt?: string; messages: unknown[] }; options: Record<string, unknown> }> = [];
    let replyQueue: Array<() => Promise<Record<string, unknown>>> = [];
    const notify = vi.fn();

    class DualModeRegistry {
      streamSimple(_m: unknown, context: { systemPrompt?: string; messages: unknown[] }, options: Record<string, unknown>) {
        streamCalls.push({ context, options });
        const fn = replyQueue.shift();
        return {
          result: fn ?? (async () => ({
            role: "assistant",
            content: [{ type: "text", text: "<summary>\n## Goal\nFinish compact v2.\n</summary>" }],
            stopReason: "stop",
            usage: { input: 100, output: 50, cacheRead: 90, cacheWrite: 0, totalTokens: 150 },
          })),
        };
      }
    }

    const branchEntries = [
      { type: "message", id: "u1", message: { role: "user", content: "First ask: build bounded compaction.", timestamp: 100 } },
      { type: "message", id: "a1", message: { role: "assistant", content: [{ type: "text", text: "On it." }], timestamp: 101 } },
      { type: "message", id: "u2", message: { role: "user", content: "Second ask: preserve exact user wording and git status.", timestamp: 102 } },
      { type: "message", id: "a2", message: { role: "assistant", content: [{ type: "text", text: "Done step 2." }], timestamp: 103 } },
      { type: "message", id: "keep1", message: { role: "user", content: "Latest kept turn.", timestamp: 200 } },
    ];

    const ctx = {
      cwd: repo,
      hasUI: true,
      model: physicalModel,
      modelRegistry: new DualModeRegistry(),
      ui: { notify },
      sessionManager: { getBranch: () => branchEntries, getEntries: () => branchEntries, getSessionId: () => "sess-v2" },
    } as unknown as ExtensionContext;

    const wireMessages = [
      { role: "system", content: "Base system prompt", toolsAdded: [{ name: "bash" }] },
      branchEntries[0]!.message,
      branchEntries[1]!.message,
      branchEntries[2]!.message,
    ];

    // Capture context_with_system (read-only: must return undefined) + turn_end tail
    const cwsRes = await emit("context_with_system", { type: "context_with_system", messages: wireMessages }, ctx);
    expect(cwsRes).toBeUndefined();
    await emit("turn_end", { type: "turn_end", message: branchEntries[3]!.message, toolResults: [] }, ctx);

    // 1. Direct physical model hits same-prefix path, retries once on toolCall preserving cached prefix, attaches Git + <preserved_user_messages>
    replyQueue = [
      async () => ({
        role: "assistant",
        content: [{ type: "toolCall", id: "bad-tc", name: "bash", arguments: { command: "git status" } }],
        stopReason: "toolUse",
      }),
      async () => ({
        role: "assistant",
        content: [{ type: "text", text: "<summary>\n## Goal\nCompacted via same-prefix.\n</summary>" }],
        stopReason: "stop",
        usage: { input: 100, output: 50, cacheRead: 95, cacheWrite: 0, totalTokens: 150 },
      }),
    ];

    const prep = {
      firstKeptEntryId: "keep1",
      messagesToSummarize: branchEntries.slice(0, 4).map((e) => e.message),
      turnPrefixMessages: [],
      isSplitTurn: false,
      tokensBefore: 80_000,
      fileOps: { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() },
      settings: { ...DEFAULT_COMPACTION_SETTINGS },
    };

    const res1 = (await emit("session_before_compact", { type: "session_before_compact", reason: "manual", preparation: prep, branchEntries }, ctx)) as {
      compaction?: { summary: string; usage?: { cacheRead?: number } };
    };
    expect(streamCalls).toHaveLength(2);
    // Attempt 1: exact system message preserved, no systemPrompt override, session thinkingLevel preserved, cacheRetention omitted
    expect(streamCalls[0]!.context.systemPrompt).toBeUndefined();
    expect((streamCalls[0]!.context.messages[0] as { role: string }).role).toBe("system");
    expect(streamCalls[0]!.options.reasoning).toBe("high");
    expect(streamCalls[0]!.options.cacheRetention).toBeUndefined();
    expect(streamCalls[0]!.options.sessionId).toBe("sess-v2");
    // Attempt 2: prefix-preserving error toolResult appended, maxRetries forced to 0
    expect(streamCalls[1]!.options.maxRetries).toBe(0);
    expect((streamCalls[1]!.context.messages.at(-1) as { role: string; isError: boolean }).role).toBe("toolResult");
    expect((streamCalls[1]!.context.messages.at(-1) as { isError: boolean }).isError).toBe(true);

    const summary1 = res1.compaction!.summary;
    expect(summary1).toContain("Compacted via same-prefix.");
    expect(summary1).toContain("- **Workspace git:** branch `feat/compact-v2`");
    expect(summary1).toContain("M app.ts");
    expect(summary1).toContain(`<${PRESERVED_USER_MESSAGES_TAG}>`);
    expect(summary1).toContain("First ask: build bounded compaction.");
    expect(summary1).toContain("Second ask: preserve exact user wording and git status.");
    expect(summary1).not.toContain("Latest kept turn.");

    // 2. Non-abort same-prefix error falls back seamlessly to standalone rolling snapshot (capped reasoning: "low", cacheRetention: "none")
    streamCalls.length = 0;
    await emit("context_with_system", { type: "context_with_system", messages: wireMessages }, ctx);
    await emit("turn_end", { type: "turn_end", message: branchEntries[3]!.message, toolResults: [] }, ctx);
    replyQueue = [
      async () => ({ role: "assistant", content: [], stopReason: "error", errorMessage: "context_length_exceeded" }),
      async () => ({ role: "assistant", content: [{ type: "text", text: "<summary>\n## Goal\nStandalone fallback ok.\n</summary>" }], stopReason: "stop" }),
    ];
    const res2 = (await emit("session_before_compact", { type: "session_before_compact", reason: "manual", preparation: prep, branchEntries }, ctx)) as {
      compaction?: { summary: string };
    };
    expect(streamCalls).toHaveLength(2);
    expect(streamCalls[0]!.options.cacheRetention).toBeUndefined();
    expect(streamCalls[1]!.options.cacheRetention).toBe("none");
    expect(streamCalls[1]!.options.reasoning).toBe("low");
    expect(res2.compaction!.summary).toContain("Standalone fallback ok.");

    // 3. model_select invalidates wire snapshot -> goes straight to standalone (1 call)
    streamCalls.length = 0;
    await emit("context_with_system", { type: "context_with_system", messages: wireMessages }, ctx);
    await emit("model_select", { type: "model_select", model: physicalModel, source: "set" }, ctx);
    replyQueue = [
      async () => ({ role: "assistant", content: [{ type: "text", text: "<summary>\n## Goal\nDirect standalone after model switch.\n</summary>" }], stopReason: "stop" }),
    ];
    const res3 = (await emit("session_before_compact", { type: "session_before_compact", reason: "manual", preparation: prep, branchEntries }, ctx)) as {
      compaction?: { summary: string };
    };
    expect(streamCalls).toHaveLength(1);
    expect(streamCalls[0]!.options.cacheRetention).toBe("none");
    expect(res3.compaction!.summary).toContain("Direct standalone after model switch.");

    // 4. Mid-flight AbortSignal during same-prefix cancels immediately with ZERO fallback to standalone
    streamCalls.length = 0;
    notify.mockClear();
    await emit("context_with_system", { type: "context_with_system", messages: wireMessages }, ctx);
    await emit("turn_end", { type: "turn_end", message: branchEntries[3]!.message, toolResults: [] }, ctx);
    const ac = new AbortController();
    replyQueue = [
      async () => {
        ac.abort();
        return { role: "assistant", content: [], stopReason: "aborted" };
      },
    ];
    const abortRes = await emit(
      "session_before_compact",
      { type: "session_before_compact", reason: "manual", signal: ac.signal, preparation: prep, branchEntries },
      ctx,
    );
    expect(abortRes).toEqual({ cancel: true });
    expect(streamCalls).toHaveLength(1);
    expect(notify).not.toHaveBeenCalled();

    // 5. P0 #1 + P2 #7: Untagged conversational reply in Mode A triggers corrective retry (never committed untagged),
    // and invalidation across thinking_level_select, session_tree, session_compact, session_start, session_shutdown, and malformed context_with_system
    streamCalls.length = 0;
    await emit("context_with_system", { type: "context_with_system", messages: wireMessages }, ctx);
    await emit("turn_end", { type: "turn_end", message: branchEntries[3]!.message, toolResults: [] }, ctx);
    replyQueue = [
      async () => ({ role: "assistant", content: [{ type: "text", text: "Sure, let me check that file for you." }], stopReason: "stop" }),
      async () => ({ role: "assistant", content: [{ type: "text", text: "<summary>\n## Goal\nTagged after retry.\n</summary>" }], stopReason: "stop" }),
    ];
    const untaggedRes = (await emit("session_before_compact", { type: "session_before_compact", reason: "manual", preparation: prep, branchEntries }, ctx)) as {
      compaction?: { summary: string };
    };
    expect(streamCalls).toHaveLength(2);
    expect(streamCalls[1]!.options.maxRetries).toBe(0);
    expect(untaggedRes.compaction!.summary).toContain("Tagged after retry.");
    expect(untaggedRes.compaction!.summary).not.toContain("Sure, let me check");

    for (const invalidatingEvent of [
      ["thinking_level_select", { type: "thinking_level_select", thinkingLevel: "low" }],
      ["session_tree", { type: "session_tree" }],
      ["session_compact", { type: "session_compact", reason: "manual" }],
      ["session_start", { type: "session_start" }],
      ["session_shutdown", { type: "session_shutdown" }],
      ["context_with_system", { type: "context_with_system", messages: [{ role: "user", content: "missing system" }] }],
    ] as const) {
      streamCalls.length = 0;
      await emit("context_with_system", { type: "context_with_system", messages: wireMessages }, ctx);
      await emit("turn_end", { type: "turn_end", message: branchEntries[3]!.message, toolResults: [] }, ctx);
      await emit(invalidatingEvent[0], invalidatingEvent[1], ctx);
      replyQueue = [
        async () => ({ role: "assistant", content: [{ type: "text", text: "<summary>\n## Goal\nStandalone after invalidation.\n</summary>" }], stopReason: "stop" }),
      ];
      await emit("session_before_compact", { type: "session_before_compact", reason: "manual", preparation: prep, branchEntries }, ctx);
      expect(streamCalls).toHaveLength(1);
      expect(streamCalls[0]!.options.cacheRetention).toBe("none");
    }

    // 6. Multi-round non-duplication: Round 2 strips Round 1's ## Active Work, Workspace git, and <preserved_user_messages>
    streamCalls.length = 0;
    replyQueue = [
      async () => ({ role: "assistant", content: [{ type: "text", text: "<summary>\n- Bullet-only round 2 body.\n</summary>" }], stopReason: "stop" }),
    ];
    const round2Res = (await emit(
      "session_before_compact",
      {
        type: "session_before_compact",
        reason: "manual",
        preparation: { ...prep, previousSummary: summary1 },
        branchEntries,
      },
      ctx,
    )) as { compaction?: { summary: string } };
    expect(round2Res.compaction!.summary.match(/## Active Work/g)).toHaveLength(1);
    expect(round2Res.compaction!.summary.match(new RegExp(`<${PRESERVED_USER_MESSAGES_TAG}>`, "g"))).toHaveLength(1);
    expect(round2Res.compaction!.summary).toContain("- Bullet-only round 2 body.");
  });
});
