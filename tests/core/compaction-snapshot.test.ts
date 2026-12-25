import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_COMPACTION_SETTINGS,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { ACTIVE_WORK_HEADING } from "../../src/core/config/compaction/active-work.js";
import {
  COMPACTION_ARCHIVES_TAG,
  MAX_RENDERED_ARCHIVE_REFS,
  applyCompactionArchiveBlock,
  compactionArchiveRoot,
  parseArchiveRefs,
  stripArchiveBlocks,
} from "../../src/core/config/compaction/archive.js";
import { isHandleRetiredInSummary } from "../../src/core/config/compaction/constraints.js";
import { stripDoneSubsections } from "../../src/core/config/compaction/identifiers.js";
import {
  DEFAULT_MAX_COMPACTION_SUMMARY_TOKENS,
  computeCompactionSummaryTokenBudget,
  enforceCompactionSummaryBudget,
  estimateSummaryTokens,
} from "../../src/core/config/compaction/budget-trim.js";
import {
  isMalformedSummaryCompactionError,
  isTransientCompactionError,
  runCompactionWithProgressiveRetry,
  shrinkCompactionPreparation,
} from "../../src/core/config/compaction/retry-budget.js";
import {
  COMPACTION_NON_REASONING_MAX_TOKENS,
  MAX_COMPACTION_TOOL_ARG_CHARS,
  boundToolCallArgumentsForSerialization,
  buildSnapshotCompactionPrompt,
  parseSnapshotSummaryText,
  resolveCompactionCallOptions,
  stripMechanicalCompactionBlocks,
} from "../../src/core/config/compaction/snapshot-prompt.js";
import { registerCompactionCacheExtension } from "../../src/extensions/session/compaction-cache-ext.js";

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

describe("snapshot-prompt helpers", () => {
  it("resolves provider-safe thinking and maxTokens across sparse thinkingLevelMap and mandatory-reasoning models", () => {
    // Non-reasoning model gets runaway maxTokens fuse, no reasoning
    expect(resolveCompactionCallOptions({ reasoning: false, maxTokens: 32_000 }, "high")).toEqual({
      maxTokens: COMPACTION_NON_REASONING_MAX_TOKENS,
    });
    expect(resolveCompactionCallOptions({ reasoning: false, maxTokens: 4_096 }, "off")).toEqual({
      maxTokens: 4_096,
    });

    // Anthropic Claude 4.6 sparse map {"max":"max"}: supports off & low; omits maxTokens on all reasoning models
    const claude46 = { api: "anthropic-messages", reasoning: true, maxTokens: 64_000, thinkingLevelMap: { max: "max" } };
    expect(resolveCompactionCallOptions(claude46, "high")).toEqual({ reasoning: "low" });
    expect(resolveCompactionCallOptions(claude46, "max")).toEqual({ reasoning: "low" });
    expect(resolveCompactionCallOptions(claude46, "minimal")).toEqual({ reasoning: "minimal" });
    expect(resolveCompactionCallOptions(claude46, "off")).toEqual({});

    // Google gemini-2.5-pro (unmapped OR sparse thinkingLevelMap without explicit off): clamps off -> minimal
    const gemini25Pro = { id: "gemini-2.5-pro", api: "google-generative-ai", reasoning: true, maxTokens: 65_536 };
    expect(resolveCompactionCallOptions(gemini25Pro, "off")).toEqual({ reasoning: "minimal" });
    expect(resolveCompactionCallOptions(gemini25Pro, undefined)).toEqual({ reasoning: "minimal" });
    expect(resolveCompactionCallOptions(gemini25Pro, "high")).toEqual({ reasoning: "low" });

    const gemini25ProSparse = {
      id: "gemini-2.5-pro",
      api: "google-vertex",
      reasoning: true,
      maxTokens: 65_536,
      thinkingLevelMap: { low: "low", high: "high" },
    };
    expect(resolveCompactionCallOptions(gemini25ProSparse, "off")).toEqual({ reasoning: "minimal" });

    // ZAI glm-5.3 (off: null, minimal: null, low: "low"): off clamps up to low
    const glm53 = {
      api: "openai-completions",
      reasoning: true,
      maxTokens: 131_072,
      thinkingLevelMap: { off: null, minimal: null, low: "low", medium: null, high: "high", max: "max" },
    };
    expect(resolveCompactionCallOptions(glm53, "off")).toEqual({ reasoning: "low" });
    expect(resolveCompactionCallOptions(glm53, "minimal")).toEqual({ reasoning: "low" });
    expect(resolveCompactionCallOptions(glm53, "high")).toEqual({ reasoning: "low" });

    // OpenAI gpt-5-pro / DeepSeek v4-pro (only high supported among non-off): never forces invalid low
    const gpt5Pro = {
      api: "openai-responses",
      reasoning: true,
      maxTokens: 128_000,
      thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: "high" },
    };
    expect(resolveCompactionCallOptions(gpt5Pro, "high")).toEqual({ reasoning: "high" });
    expect(resolveCompactionCallOptions(gpt5Pro, "off")).toEqual({ reasoning: "high" });

    const deepseekV4Pro = {
      api: "openai-completions",
      reasoning: true,
      maxTokens: 64_000,
      thinkingLevelMap: { minimal: null, low: null, medium: null, high: "high", max: "max" },
    };
    expect(resolveCompactionCallOptions(deepseekV4Pro, "high")).toEqual({ reasoning: "high" });
    expect(resolveCompactionCallOptions(deepseekV4Pro, "off")).toEqual({});

    // Custom OpenAI-compatible reasoning proxy without thinkingLevelMap: omits maxTokens even when off
    const customProxy = { api: "openai-completions", reasoning: true, maxTokens: 32_000 };
    expect(resolveCompactionCallOptions(customProxy, "high")).toEqual({ reasoning: "low" });
    expect(resolveCompactionCallOptions(customProxy, "off")).toEqual({});
  });

  it("strips mechanical compaction blocks (fence-aware) and parses <summary> tags tolerantly", () => {
    const raw = [
      "## Active Work",
      "- **Original request:** Old goal",
      "- **Hard facts (verbatim):**",
      "  - `src/old.ts` — keep",
      "",
      "## Goal",
      "Keep fenced example:",
      "```xml",
      "<read-files>",
      "src/example-in-fence.ts",
      "</read-files>",
      "```",
      "",
      "---",
      "",
      "**Turn Context (split turn):**",
      "",
      "Active detail here.",
      "",
      "<read-files>",
      "src/leaked-read.ts",
      "</read-files>",
      "",
      "<modified-files>",
      "src/leaked-mod.ts",
      "</modified-files>",
      "",
      `<${COMPACTION_ARCHIVES_TAG}>`,
      "- `/tmp/a.md` (3 messages)",
      `</${COMPACTION_ARCHIVES_TAG}>`,
    ].join("\n");

    const cleaned = stripMechanicalCompactionBlocks(raw);
    expect(cleaned).not.toContain("## Active Work");
    expect(cleaned).not.toContain("src/leaked-read.ts");
    expect(cleaned).not.toContain("src/leaked-mod.ts");
    expect(cleaned).not.toContain("<compaction_archives>");
    expect(cleaned).not.toContain("**Turn Context (split turn):**");
    expect(cleaned).toContain("src/example-in-fence.ts");
    expect(cleaned).toContain("Active detail here.");

    // Tolerant <summary> parsing (multi-line, CRLF, single-line, preamble/postamble, plain text)
    expect(parseSnapshotSummaryText("<summary>\n## Goal\nShip it\n</summary>")).toEqual({
      ok: true,
      summary: "## Goal\nShip it",
    });
    expect(parseSnapshotSummaryText("<summary>## Goal: Ship it</summary>")).toEqual({
      ok: true,
      summary: "## Goal: Ship it",
    });
    const crlfLines = ["<summary>", "## Goal", "Line 1", "Line 2", "Line 3", "Line 4", "1. Run full verification suite.", "</summary>"];
    expect(parseSnapshotSummaryText(crlfLines.join("\r\n"))).toEqual({
      ok: true,
      summary: "## Goal\nLine 1\nLine 2\nLine 3\nLine 4\n1. Run full verification suite.",
    });
    expect(parseSnapshotSummaryText("Sure, here is the summary:\n<summary>\n## Goal\nShip it\n</summary>\nHope this helps!")).toEqual({
      ok: true,
      summary: "## Goal\nShip it",
    });
    expect(parseSnapshotSummaryText("## Goal\nPlain text without tags")).toEqual({
      ok: true,
      summary: "## Goal\nPlain text without tags",
    });
    expect(parseSnapshotSummaryText("   ")).toEqual({ ok: false, reason: "empty" });
    expect(parseSnapshotSummaryText("<summary>\n## Goal\nCut off mid-way")).toEqual({
      ok: false,
      reason: "malformed_summary",
    });
    expect(parseSnapshotSummaryText("```xml\n<summary>\nexample only\n```")).toEqual({
      ok: true,
      summary: "```xml\n<summary>\nexample only\n```",
    });
    // Unclosed <summary> whose body contains </summary> inside a code fence or HTML <details> must fail closed
    expect(
      parseSnapshotSummaryText("<summary>\n## Goal\n```html\n<details><summary>A</summary></details>\n```\nCut off"),
    ).toEqual({ ok: false, reason: "malformed_summary" });
    expect(
      parseSnapshotSummaryText("<summary>\n## Goal\nRendered `<details><summary>A</summary></details>`\nCut off"),
    ).toEqual({ ok: false, reason: "malformed_summary" });

    // Bilingual ### 已完成 parity in stripDoneSubsections & isHandleRetiredInSummary
    const cnSummary = "## 进展\n### 已完成\n- 移除了 `legacy/old-worker.ts`\n### 进行中\n- 保留 `src/active.ts`\n";
    expect(stripDoneSubsections(cnSummary)).not.toContain("legacy/old-worker.ts");
    expect(stripDoneSubsections(cnSummary)).toContain("src/active.ts");
    expect(isHandleRetiredInSummary(cnSummary, "legacy/old-worker.ts")).toBe(true);
    expect(isHandleRetiredInSummary(cnSummary, "src/active.ts")).toBe(false);
  });

  it("bounds nested array toolCall.arguments (e.g. edit.edits[]) with redact-before-slice and pre-trims bloated legacy previousSummary", () => {
    const fakeSecret = ["ghp", "ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890"].join("_");
    const straddlingContent = `${"a".repeat(MAX_COMPACTION_TOOL_ARG_CHARS - 9)} ${fakeSecret} ${"b".repeat(2_000)}`;
    const originalMessages = [
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "call-1",
            name: "write",
            arguments: { path: "src/huge.ts", content: straddlingContent },
          },
          {
            type: "toolCall",
            id: "call-2",
            name: "edit",
            arguments: {
              path: "src/edited.ts",
              edits: [{ oldText: straddlingContent, newText: "short replacement" }],
            },
          },
        ],
      },
    ];

    const bounded = boundToolCallArgumentsForSerialization(originalMessages);
    const writeArg = (bounded[0]!.content[0] as { arguments: { path: string; content: string } }).arguments;
    expect(writeArg.path).toBe("src/huge.ts");
    expect(writeArg.content).toContain("omitted from compaction prompt");
    expect(writeArg.content).not.toContain("ghp_");

    const editArg = (bounded[0]!.content[1] as { arguments: { edits: Array<{ oldText: string; newText: string }> } }).arguments;
    expect(editArg.edits[0]!.oldText).toContain("omitted from compaction prompt");
    expect(editArg.edits[0]!.oldText).not.toContain("ghp_");
    expect(editArg.edits[0]!.newText).toBe("short replacement");

    // Original messages stay untouched for archive integrity
    expect((originalMessages[0]!.content[0] as { arguments: { content: string } }).arguments.content).toBe(straddlingContent);
    expect((originalMessages[0]!.content[1] as { arguments: { edits: Array<{ oldText: string }> } }).arguments.edits[0]!.oldText).toBe(straddlingContent);

    // Pre-trim legacy oversized previousSummary (> 2x output budget) on first compaction after upgrade
    const hugeLegacy = [
      "## Goal\nMigrate compaction.",
      "## Critical Context\n" + "stale prose ".repeat(4_000),
      "## Next Steps\n1. Finish tests.",
    ].join("\n\n");
    const built = buildSnapshotCompactionPrompt({
      conversationText: "[User]: Continue",
      previousSummary: hugeLegacy,
      contextWindow: 32_000,
    });
    expect(built.userPrompt).toContain("<previous-summary>");
    expect(built.userPrompt).toContain("Migrate compaction.");
    expect(built.userPrompt).toContain("Finish tests.");
    expect(built.userPrompt).not.toContain("## Critical Context");
    expect(built.userPrompt.length).toBeLessThan(hugeLegacy.length);
  });
});

describe("bilingual O(1) summary budget trimmer", () => {
  it("passes summaries within budget unchanged and trims EN/CN sections by priority", () => {
    expect(computeCompactionSummaryTokenBudget()).toBe(DEFAULT_MAX_COMPACTION_SUMMARY_TOKENS);
    expect(computeCompactionSummaryTokenBudget({ contextWindow: 16_000 })).toBe(1_920);
    expect(computeCompactionSummaryTokenBudget({ contextWindow: 8_000 })).toBe(1_200);

    const short = "## Goal\nKeep as-is.\n\n## Next Steps\n1. Ship.";
    expect(enforceCompactionSummaryBudget(short, { maxTokens: 200 })).toBe(short);

    const bloatedCn = [
      "## 目标",
      "完成有界压缩改造。",
      "",
      "## 上下文",
      "历史冗余背景信息。".repeat(80),
      "",
      "## 关键决策",
      ...Array.from({ length: 12 }, (_, i) => `- 决策 ${i + 1}：详细说明原因与背景细节。`),
      "",
      "### 已完成",
      ...Array.from({ length: 12 }, (_, i) => `- 完成项 ${i + 1}：详细记录产物与结果。`),
      "",
      "### 进行中",
      "- 正在补充单元测试。",
      "",
      "## 下一步",
      "1. 跑通全部门禁。",
    ].join("\n");

    const trimmedCn = enforceCompactionSummaryBudget(bloatedCn, { maxTokens: 320 });
    expect(estimateSummaryTokens(trimmedCn)).toBeLessThanOrEqual(320);
    expect(trimmedCn).toContain("## 目标");
    expect(trimmedCn).toContain("完成有界压缩改造。");
    expect(trimmedCn).toContain("### 进行中");
    expect(trimmedCn).toContain("## 下一步");
    expect(trimmedCn).not.toContain("## 上下文");
  });

  it("protects unrecognized headings and redacts secrets before fallback truncation", () => {
    const fakeSecret = `sk-ant-api03-${"K".repeat(42)}`;
    const unstructured = `Intro goal paragraph.\n${"x".repeat(600)} ${fakeSecret} ${"y".repeat(1_200)}\nFinal next step.`;
    const bounded = enforceCompactionSummaryBudget(unstructured, { maxTokens: 160 });
    expect(estimateSummaryTokens(bounded)).toBeLessThanOrEqual(160);
    expect(bounded).not.toContain("sk-ant-api03");
    expect(bounded).toContain("Intro goal");
    expect(bounded).toContain("Final next step.");

    const unrecognized = [
      "## Custom Opening",
      "Opening facts.",
      "",
      "## Custom Middle",
      "Middle noise ".repeat(100),
      "",
      "## Custom Ending",
      "Ending plan.",
    ].join("\n");
    const boundedUnrec = enforceCompactionSummaryBudget(unrecognized, { maxTokens: 120 });
    expect(estimateSummaryTokens(boundedUnrec)).toBeLessThanOrEqual(120);
    expect(boundedUnrec).toContain("Opening facts.");
    expect(boundedUnrec).toContain("Ending plan.");

    // Fallback head+tail truncation closes unclosed markdown code fences so appended <compaction_archives> remains parseable/strippable
    const fencedWall = `Intro\n\`\`\`ts\n${"const x = 1;\n".repeat(120)}\`\`\`\nTail line.`;
    const boundedFenced = enforceCompactionSummaryBudget(fencedWall, { maxTokens: 140 });
    const withArchive = applyCompactionArchiveBlock(boundedFenced, [
      { path: "/tmp/compaction-archive/s-1/0001.md", messageCount: 4 },
    ]);
    expect(parseArchiveRefs(withArchive)).toEqual([
      { path: "/tmp/compaction-archive/s-1/0001.md", messageCount: 4 },
    ]);
    expect(stripArchiveBlocks(withArchive)).not.toContain("/tmp/compaction-archive/s-1/0001.md");
  });
});

describe("retry-budget toolCall shrink, malformed retry, and single transient retry", () => {
  it("shrinks single oversized nested edit.edits[] toolCall message and redacts secrets before slicing", () => {
    const fakeSecret = ["ghp", "1234567890ABCDEFGHIJKLMNOPQRSTUVWXYZ"].join("_");
    const hugeArg = `${"z".repeat(6_000)} ${fakeSecret} ${"w".repeat(6_000)}`;
    const shrunk = shrinkCompactionPreparation({
      messagesToSummarize: [
        {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "tc-1",
              name: "edit",
              arguments: { path: "a.ts", edits: [{ oldText: hugeArg, newText: "small" }] },
            },
          ],
        },
      ],
    });
    expect(shrunk).toBeDefined();
    const trimmedOldText = (
      (shrunk!.messagesToSummarize![0] as { content: Array<{ arguments: { edits: Array<{ oldText: string }> } }> }).content[0]!
        .arguments.edits[0]!.oldText
    );
    expect(trimmedOldText.length).toBeLessThan(hugeArg.length);
    expect(trimmedOldText).not.toContain("ghp_");
  });

  it("retries once on mid-stream transport drop (ignoring NaN delay) without multiplying HTTP 429/5xx SDK retries", async () => {
    expect(isMalformedSummaryCompactionError(new Error("Summarization returned malformed <summary> tags"))).toBe(true);
    expect(isTransientCompactionError(new Error("Summarization failed: terminated"))).toBe(true);
    expect(isTransientCompactionError(new Error("Summarization failed: 503 Service Unavailable"))).toBe(false);
    expect(isTransientCompactionError(new Error("Summarization failed: 429 Too Many Requests"))).toBe(false);
    expect(isTransientCompactionError(new Error("401 Unauthorized: invalid api key"))).toBe(false);

    let attempts = 0;
    const recovered = await runCompactionWithProgressiveRetry({
      prep: { messagesToSummarize: [{ role: "user", content: "hi" }] },
      customInstructions: undefined,
      allowTransientRetry: true,
      transientRetryDelayMs: Number.NaN,
      invoke: async (_prep, instructions) => {
        attempts += 1;
        if (attempts === 1) throw new Error("Summarization failed: terminated");
        if (attempts === 2) throw new Error("Summarization returned an empty summary");
        expect(instructions).toContain("Do NOT call any tools");
        return { summary: "## Goal\nRecovered." };
      },
    });
    expect(attempts).toBe(3);
    expect(recovered.summary).toBe("## Goal\nRecovered.");

    // Abort during transient backoff sleep exits immediately without a second attempt
    const abortCtrl = new AbortController();
    let sleepAttempts = 0;
    const sleepPromise = runCompactionWithProgressiveRetry({
      prep: { messagesToSummarize: [{ role: "user", content: "hi" }] },
      customInstructions: undefined,
      signal: abortCtrl.signal,
      allowTransientRetry: true,
      transientRetryDelayMs: 5_000,
      invoke: async () => {
        sleepAttempts += 1;
        setTimeout(() => abortCtrl.abort(), 15);
        throw new Error("Summarization failed: terminated");
      },
    });
    await expect(sleepPromise).rejects.toThrow("Compaction aborted");
    expect(sleepAttempts).toBe(1);

    let authAttempts = 0;
    await expect(
      runCompactionWithProgressiveRetry({
        prep: { messagesToSummarize: [{ role: "user", content: "hi" }] },
        customInstructions: undefined,
        allowTransientRetry: true,
        transientRetryDelayMs: 0,
        invoke: async () => {
          authAttempts += 1;
          throw new Error("401 Unauthorized");
        },
      }),
    ).rejects.toThrow("401 Unauthorized");
    expect(authAttempts).toBe(1);
  });
});

describe("multi-round compaction convergence & single-pass split-turn integration", () => {
  it("converges to O(1) across 5 repeated compactions, folds split turns in 1 call, and breaks zombie handle loops", async () => {
    const teaHome = makeTempDir("tea-snap-home-");
    const repo = makeTempDir("tea-snap-repo-");
    const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
    const branchEntries: Array<Record<string, unknown>> = [
      {
        type: "message",
        id: "u0",
        parentId: null,
        timestamp: "2026-01-01T00:00:00Z",
        message: { role: "user", content: "Always keep tests green. Redesign compaction for `COMP-77`." },
      },
      {
        type: "custom",
        id: "p0",
        parentId: "u0",
        timestamp: "2026-01-01T00:00:01Z",
        customType: "tea-plan-state",
        data: { phase: "executing", planId: "compact-v2", revision: 2 },
      },
      {
        type: "custom",
        id: "t0",
        parentId: "p0",
        timestamp: "2026-01-01T00:00:02Z",
        customType: "tea-todo-state",
        data: { tasks: [{ id: "1", title: "Ship bounded compaction", status: "in_progress" }] },
      },
    ];

    const model = {
      provider: "anthropic",
      id: "claude-sonnet-4-6",
      api: "anthropic-messages",
      contextWindow: 200_000,
      maxTokens: 64_000,
      reasoning: true,
      thinkingLevelMap: { max: "max" },
    };

    const recordedCalls: Array<{ prompt: string; options: Record<string, unknown> }> = [];
    let nextReplyOverride: (() => Record<string, unknown>) | undefined;

    class SnapshotFakeRegistry {
      streamSimple(_m: unknown, context: { messages: Array<{ content: Array<{ text?: string }> }> }, options: Record<string, unknown>) {
        const prompt = context.messages[0]?.content.map((b) => b.text ?? "").join("\n") ?? "";
        recordedCalls.push({ prompt, options });
        if (nextReplyOverride) {
          const override = nextReplyOverride;
          nextReplyOverride = undefined;
          return { result: async () => override() };
        }
        // Adversarial LLM that tries to echo <read-files>, pile up Done items, and wrap in <summary>
        const verboseDone = Array.from({ length: 45 }, (_, i) => `- Milestone ${i + 1}: ${"verbose historical notes ".repeat(16)}`).join("\n");
        const replyText = [
          "Here is your handoff summary:",
          "<summary>",
          "## Goal",
          "Redesign compaction for `COMP-77`.",
          "",
          "## Progress",
          "### Done",
          verboseDone,
          "",
          "### In Progress",
          "- Finalizing bounded snapshot runner.",
          "",
          "## Next Steps",
          "1. Run verification suite.",
          "",
          "<read-files>",
          "src/echoed-by-llm.ts",
          "</read-files>",
          "</summary>",
        ].join("\n");
        return {
          result: async () => ({
            role: "assistant",
            content: [{ type: "text", text: replyText }],
            stopReason: "stop",
            usage: { input: 200, output: 120, cacheRead: 0, cacheWrite: 0, totalTokens: 320 },
          }),
        };
      }
    }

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

    const ctx = {
      cwd: repo,
      hasUI: true,
      model,
      modelRegistry: new SnapshotFakeRegistry(),
      ui: { notify: vi.fn() },
      sessionManager: { getBranch: () => branchEntries, getEntries: () => branchEntries, getSessionId: () => "conv-5r" },
    } as unknown as ExtensionContext;

    const onBeforeCompact = (handlers.get("session_before_compact") ?? [])[0]!;

    // Start with a bloated legacy pre-upgrade summary containing mechanical tags + split-turn markers
    let prevSummary = [
      "## Active Work",
      "- **Original request:** Always keep tests green. Redesign compaction for `COMP-77`.",
      "- **Hard facts (verbatim):**",
      "  - `src/abandoned-dead-end.ts` — explored and discarded in round 0",
      "",
      "## Goal",
      "Legacy summary body.",
      "",
      "---",
      "",
      "**Turn Context (split turn):**",
      "",
      "Old split chunk.",
      "",
      "<read-files>",
      "src/legacy-read-1.ts",
      "</read-files>",
    ].join("\n");

    const summaryLengths: number[] = [];
    for (let round = 1; round <= 15; round += 1) {
      const res = (await onBeforeCompact(
        {
          type: "session_before_compact",
          reason: "manual",
          preparation: {
            firstKeptEntryId: `keep-${round}`,
            messagesToSummarize: [
              { role: "user", content: `Round ${round} update on \`src/round-${round}.ts\`. Always keep tests green.`, timestamp: round * 1000 },
              {
                role: "assistant",
                content: [
                  {
                    type: "toolCall",
                    id: `w-${round}`,
                    name: "write",
                    arguments: { path: `src/round-${round}.ts`, content: "line\n".repeat(1_000) },
                  },
                ],
                timestamp: round * 1000 + 1,
              },
            ],
            turnPrefixMessages: [],
            isSplitTurn: false,
            tokensBefore: 100_000,
            previousSummary: prevSummary,
            fileOps: {
              read: new Set<string>([`src/read-${round}.ts`]),
              written: new Set<string>([`src/round-${round}.ts`]),
              edited: new Set<string>(),
            },
            settings: { ...DEFAULT_COMPACTION_SETTINGS },
          },
          branchEntries,
        },
        ctx,
      )) as { compaction?: { summary: string; details?: { readFiles?: string[]; modifiedFiles?: string[] } } };

      expect(res.compaction).toBeDefined();
      const summary = res.compaction!.summary;
      summaryLengths.push(summary.length);

      // Verify <previous-summary> sent to LLM had mechanical blocks stripped, thinking capped to low, and no maxTokens on reasoning model
      const call = recordedCalls.at(-1)!;
      const prevBlockMatch = /<previous-summary>\n([\s\S]*?)\n<\/previous-summary>/.exec(call.prompt);
      const prevSentToLlm = prevBlockMatch?.[1] ?? "";
      expect(call.options.reasoning).toBe("low");
      expect(call.options.maxTokens).toBeUndefined();
      expect(call.options.cacheRetention).toBe("none");
      expect(call.options.disableContinuation).toBe(true);
      expect(prevSentToLlm).not.toContain("<read-files>");
      expect(prevSentToLlm).not.toContain("<modified-files>");
      expect(prevSentToLlm).not.toContain("## Active Work");
      expect(prevSentToLlm).not.toContain("**Turn Context (split turn):**");
      expect(call.prompt).not.toContain("src/legacy-read-1.ts");
      expect(call.prompt).not.toContain("src/abandoned-dead-end.ts");
      expect(call.prompt).toContain("omitted from compaction prompt");

      // Verify output has no preamble chatter, no echoed <read-files>, active work preserved, archive capped at <= 3
      expect(summary.startsWith(ACTIVE_WORK_HEADING)).toBe(true);
      expect(summary).not.toContain("Here is your handoff summary:");
      expect(summary).not.toContain("src/echoed-by-llm.ts");
      expect(summary).not.toContain("<read-files>");
      expect(summary).toContain("**Active plan:** `compact-v2` (phase: `executing`, rev 2)");
      expect(summary).toContain("Always keep tests green.");
      expect(summary).toContain("### In Progress");
      expect(summary).toContain("## Next Steps");

      const archiveRefs = parseArchiveRefs(summary, teaHome);
      expect(archiveRefs.length).toBeLessThanOrEqual(MAX_RENDERED_ARCHIVE_REFS);
      // Disk archive preserves full write payload (not prompt-truncated)
      const latestArchiveText = readFileSync(archiveRefs.at(-1)!.path, "utf8");
      expect(latestArchiveText).not.toContain("omitted from compaction prompt");
      expect(latestArchiveText.length).toBeGreaterThan(4_500);

      prevSummary = summary;
    }

    // Strict O(1) convergence across 15 repeated compactions: steady-state size plateaus with ~zero growth
    expect(summaryLengths[14]!).toBeLessThan(6_500);
    expect(Math.abs(summaryLengths[14]! - summaryLengths[12]!)).toBeLessThanOrEqual(40);

    // Split-turn with empty messagesToSummarize folds in a SINGLE streamSimple call without Turn Context concatenation
    const callsBeforeSplit = recordedCalls.length;
    const splitRes = (await onBeforeCompact(
      {
        type: "session_before_compact",
        reason: "manual",
        preparation: {
          firstKeptEntryId: "keep-split",
          messagesToSummarize: [],
          turnPrefixMessages: [{ role: "user", content: "In-flight split turn context", timestamp: 9000 }],
          isSplitTurn: true,
          tokensBefore: 110_000,
          previousSummary: prevSummary,
          fileOps: { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() },
          settings: { ...DEFAULT_COMPACTION_SETTINGS },
        },
        branchEntries,
      },
      ctx,
    )) as { compaction?: { summary: string } };
    expect(recordedCalls.length).toBe(callsBeforeSplit + 1);
    expect(recordedCalls.at(-1)!.prompt).toContain("<current-turn-prefix>");
    expect(recordedCalls.at(-1)!.prompt).toContain("In-flight split turn context");
    expect(splitRes.compaction?.summary).not.toContain("**Turn Context (split turn):**");

    // Thinking-only / empty text response triggers 1 corrective retry and succeeds cleanly
    const callsBeforeEmpty = recordedCalls.length;
    nextReplyOverride = () => ({
      role: "assistant",
      content: [{ type: "thinking", thinking: "Internal reasoning only" }],
      stopReason: "stop",
    });
    const emptyRecovered = (await onBeforeCompact(
      {
        type: "session_before_compact",
        reason: "manual",
        preparation: {
          firstKeptEntryId: "keep-empty",
          messagesToSummarize: [{ role: "user", content: "Recover empty response", timestamp: 9500 }],
          turnPrefixMessages: [],
          isSplitTurn: false,
          tokensBefore: 100_000,
          fileOps: { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() },
          settings: { ...DEFAULT_COMPACTION_SETTINGS },
        },
        branchEntries,
      },
      ctx,
    )) as { compaction?: { summary: string } };
    expect(recordedCalls.length).toBe(callsBeforeEmpty + 2);
    expect(emptyRecovered.compaction?.summary).toContain("Redesign compaction for `COMP-77`.");
    // Outer retry disables inner SDK maxRetries so attempts never multiply
    expect(recordedCalls.at(-1)!.options.maxRetries).toBe(0);
  });

  it("handles retry bounds, pre-bounded prompt-too-long shrinking, length/toolCall recovery, mid-flight abort, and pre-LLM fallthroughs", async () => {
    const teaHome = makeTempDir("tea-edge-home-");
    const repo = makeTempDir("tea-edge-repo-");
    const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
    let retrySettings: { enabled?: boolean; maxRetries?: number; baseDelayMs?: number } = {
      enabled: true,
      maxRetries: 2,
      baseDelayMs: 0,
    };

    const pi = {
      on(event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      appendEntry() {},
      getSettings() { return { compaction: { ...DEFAULT_COMPACTION_SETTINGS }, retry: retrySettings }; },
      getThinkingLevel() { return "off"; },
    } as unknown as ExtensionAPI;

    registerCompactionCacheExtension(pi, { ...process.env, TEA_HOME: teaHome });
    const onBeforeCompact = (handlers.get("session_before_compact") ?? [])[0]!;
    const model = { provider: "openai", id: "gpt-4o", api: "openai-responses", contextWindow: 128_000, maxTokens: 16_000, reasoning: false };

    const calls: Array<{ prompt: string; options: Record<string, unknown> }> = [];
    let replyQueue: Array<() => Promise<Record<string, unknown>>> = [];
    const notify = vi.fn();

    class EdgeRegistry {
      streamSimple(_m: unknown, context: { messages: Array<{ content: Array<{ text?: string }> }> }, options: Record<string, unknown>) {
        const prompt = context.messages[0]?.content.map((b) => b.text ?? "").join("\n") ?? "";
        calls.push({ prompt, options });
        const fn = replyQueue.shift();
        return {
          result: fn ?? (async () => ({
            role: "assistant",
            content: [{ type: "text", text: "<summary>\n## Goal\nRecovered cleanly.\n</summary>" }],
            stopReason: "stop",
          })),
        };
      }
    }

    const baseCtx = {
      cwd: repo,
      hasUI: true,
      model,
      modelRegistry: new EdgeRegistry(),
      ui: { notify },
      sessionManager: { getBranch: () => [], getEntries: () => [], getSessionId: () => "edge-sess" },
    } as unknown as ExtensionContext;

    // 1. Pre-invocation fallthroughs (zero LLM calls): third-party virtual, missing streamSimple, missing firstKeptEntryId, empty messages
    expect(
      await onBeforeCompact(
        {
          type: "session_before_compact",
          reason: "manual",
          preparation: {
            firstKeptEntryId: "k1",
            messagesToSummarize: [{ role: "user", content: "hi", timestamp: 1 }],
            turnPrefixMessages: [],
            isSplitTurn: false,
            tokensBefore: 1_000,
            fileOps: { read: new Set(), written: new Set(), edited: new Set() },
            settings: { ...DEFAULT_COMPACTION_SETTINGS },
          },
          branchEntries: [],
        },
        { ...baseCtx, model: { provider: "third-party", id: "custom-virtual", api: "pi-virtual" } } as unknown as ExtensionContext,
      ),
    ).toBeUndefined();

    expect(
      await onBeforeCompact(
        {
          type: "session_before_compact",
          reason: "manual",
          preparation: {
            firstKeptEntryId: "",
            messagesToSummarize: [{ role: "user", content: "hi", timestamp: 1 }],
            turnPrefixMessages: [],
            isSplitTurn: false,
            tokensBefore: 1_000,
            fileOps: { read: new Set(), written: new Set(), edited: new Set() },
            settings: { ...DEFAULT_COMPACTION_SETTINGS },
          },
          branchEntries: [],
        },
        baseCtx,
      ),
    ).toBeUndefined();

    expect(
      await onBeforeCompact(
        {
          type: "session_before_compact",
          reason: "manual",
          preparation: {
            firstKeptEntryId: "k1",
            messagesToSummarize: [{ role: "user", content: "", timestamp: 1 }],
            turnPrefixMessages: [],
            isSplitTurn: false,
            tokensBefore: 1_000,
            fileOps: { read: new Set(), written: new Set(), edited: new Set() },
            settings: { ...DEFAULT_COMPACTION_SETTINGS },
          },
          branchEntries: [],
        },
        baseCtx,
      ),
    ).toBeUndefined();

    expect(
      await onBeforeCompact(
        {
          type: "session_before_compact",
          reason: "manual",
          preparation: {
            firstKeptEntryId: "k1",
            messagesToSummarize: [{ role: "user", content: "hi", timestamp: 1 }],
            turnPrefixMessages: [],
            isSplitTurn: false,
            tokensBefore: 1_000,
            fileOps: { read: new Set(), written: new Set(), edited: new Set() },
            settings: { ...DEFAULT_COMPACTION_SETTINGS },
          },
          branchEntries: [],
        },
        { ...baseCtx, modelRegistry: {} } as unknown as ExtensionContext,
      ),
    ).toBeUndefined();
    expect(calls).toHaveLength(0);

    // 2. Pre-bounded promptPrep shrinks previousSummary on Round 1 instead of wasting retries halving a 200KB write call
    const hugeWrite = "x".repeat(200_000);
    const largePrev = `## Goal\nKeep goal.\n\n## Details\n${"p".repeat(6_000)}`;
    replyQueue = [
      async () => ({ role: "assistant", content: [], stopReason: "error", errorMessage: "context_length_exceeded" }),
      async () => ({ role: "assistant", content: [{ type: "text", text: "<summary>\n## Goal\nShrunk ok.\n</summary>" }], stopReason: "stop" }),
    ];
    const shrunkRes = (await onBeforeCompact(
      {
        type: "session_before_compact",
        reason: "manual",
        preparation: {
          firstKeptEntryId: "k-shrink",
          messagesToSummarize: [
            { role: "assistant", content: [{ type: "toolCall", id: "w1", name: "write", arguments: { path: "big.txt", content: hugeWrite } }], timestamp: 2 },
          ],
          turnPrefixMessages: [],
          isSplitTurn: false,
          tokensBefore: 50_000,
          previousSummary: largePrev,
          fileOps: { read: new Set(), written: new Set(["big.txt"]), edited: new Set() },
          settings: { ...DEFAULT_COMPACTION_SETTINGS },
        },
        branchEntries: [],
      },
      baseCtx,
    )) as { compaction?: { summary: string } };
    expect(shrunkRes.compaction?.summary).toContain("Shrunk ok.");
    expect(calls).toHaveLength(2);
    expect(calls[1]!.prompt.length).toBeLessThan(calls[0]!.prompt.length);
    // Raw 200KB write payload is still preserved intact in disk archive
    const refs = parseArchiveRefs(shrunkRes.compaction!.summary, teaHome);
    expect(readFileSync(refs[0]!.path, "utf8").length).toBeGreaterThan(190_000);

    // 3. stopReason: "length" and toolCall response each recover cleanly with 1 corrective retry (maxRetries: 0 on retry)
    calls.length = 0;
    replyQueue = [
      async () => ({ role: "assistant", content: [{ type: "text", text: "partial..." }], stopReason: "length" }),
      async () => ({ role: "assistant", content: [{ type: "toolCall", id: "tc", name: "bash", arguments: { command: "ls" } }], stopReason: "toolUse" }),
      async () => ({ role: "assistant", content: [{ type: "text", text: "<summary>\n## Goal\nRecovered both.\n</summary>" }], stopReason: "stop" }),
    ];
    const recoveredBoth = (await onBeforeCompact(
      {
        type: "session_before_compact",
        reason: "manual",
        preparation: {
          firstKeptEntryId: "k-rec",
          messagesToSummarize: [{ role: "user", content: "Do work", timestamp: 3 }],
          turnPrefixMessages: [],
          isSplitTurn: false,
          tokensBefore: 10_000,
          fileOps: { read: new Set(), written: new Set(), edited: new Set() },
          settings: { ...DEFAULT_COMPACTION_SETTINGS },
        },
        branchEntries: [],
      },
      baseCtx,
    )) as { compaction?: { summary: string } };
    expect(recoveredBoth.compaction?.summary).toContain("Recovered both.");
    expect(calls).toHaveLength(3);
    expect(calls[0]!.options.maxRetries).toBe(2);
    expect(calls[1]!.options.maxRetries).toBe(0);
    expect(calls[2]!.options.maxRetries).toBe(0);

    // 4. retry: { enabled: true, maxRetries: 0 } suppresses outer transient retry completely
    calls.length = 0;
    retrySettings = { enabled: true, maxRetries: 0, baseDelayMs: 0 };
    replyQueue = [
      async () => ({ role: "assistant", content: [], stopReason: "error", errorMessage: "terminated" }),
    ];
    const noOuterRetry = await onBeforeCompact(
      {
        type: "session_before_compact",
        reason: "manual",
        preparation: {
          firstKeptEntryId: "k-zero",
          messagesToSummarize: [{ role: "user", content: "Zero retries", timestamp: 4 }],
          turnPrefixMessages: [],
          isSplitTurn: false,
          tokensBefore: 10_000,
          fileOps: { read: new Set(), written: new Set(), edited: new Set() },
          settings: { ...DEFAULT_COMPACTION_SETTINGS },
        },
        branchEntries: [],
      },
      baseCtx,
    );
    expect(noOuterRetry).toEqual({ cancel: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.options.maxRetries).toBe(0);

    // 5. Mid-flight AbortSignal during stream.result() cancels silently with zero retries and zero archive writes
    const abortHome = makeTempDir("tea-abort-home-");
    const abortHandlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
    registerCompactionCacheExtension(
      {
        on(event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
          const list = abortHandlers.get(event) ?? [];
          list.push(fn);
          abortHandlers.set(event, list);
        },
        appendEntry() {},
        getSettings() { return { compaction: { ...DEFAULT_COMPACTION_SETTINGS }, retry: { enabled: true, maxRetries: 2, baseDelayMs: 0 } }; },
        getThinkingLevel() { return "off"; },
      } as unknown as ExtensionAPI,
      { ...process.env, TEA_HOME: abortHome },
    );
    const abortNotify = vi.fn();
    const ac = new AbortController();
    let abortCalls = 0;
    const abortRes = await (abortHandlers.get("session_before_compact") ?? [])[0]!(
      {
        type: "session_before_compact",
        reason: "manual",
        signal: ac.signal,
        preparation: {
          firstKeptEntryId: "k-ab",
          messagesToSummarize: [{ role: "user", content: "Abort me", timestamp: 5 }],
          turnPrefixMessages: [],
          isSplitTurn: false,
          tokensBefore: 10_000,
          fileOps: { read: new Set(), written: new Set(), edited: new Set() },
          settings: { ...DEFAULT_COMPACTION_SETTINGS },
        },
        branchEntries: [],
      },
      {
        ...baseCtx,
        ui: { notify: abortNotify },
        modelRegistry: {
          streamSimple: () => {
            abortCalls += 1;
            return {
              result: async () => {
                ac.abort();
                return { role: "assistant", content: [], stopReason: "aborted" };
              },
            };
          },
        },
      } as unknown as ExtensionContext,
    );
    expect(abortRes).toEqual({ cancel: true });
    expect(abortCalls).toBe(1);
    expect(abortNotify).not.toHaveBeenCalled();
    expect(existsSync(compactionArchiveRoot(abortHome))).toBe(false);
  });
});
