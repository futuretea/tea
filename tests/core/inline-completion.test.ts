import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveEffectiveConfig } from "../../src/core/config-layers.js";
import {
  mergePromptSuggestionConfig,
  normalizePromptSuggestionInlineMode,
  persistPromptSuggestionConfig,
  resolveEffectivePromptSuggestionInlineMode,
} from "../../src/core/config/prompt-suggestion-config.js";
import { VIRTUAL_MODEL_API, VIRTUAL_ROUTE_PROVIDER } from "../../src/core/config/routing/config.js";
import type { PromptSuggestionConfig } from "../../src/core/config-schema.js";
import {
  INLINE_DRAFT_MAX_FULL_CHARS,
  INLINE_DRAFT_MAX_OUTPUT_TOKENS,
  INLINE_DRAFT_MAX_SUFFIX_CHARS,
  InlineDraftCompletionCache,
  buildInlineDraftCompletionPrompt,
  buildInlineDraftStreamOptions,
  isInlineDraftAiModelEligible,
  meetsInlineDraftAiMinLength,
  validateInlineDraftCompletion,
} from "../../src/core/suggestion/inline-completion.js";
import { resolvePromptSuggestionModel } from "../../src/core/suggestion/prompt-suggestion.js";
import {
  RecentPromptHistoryStore,
  extractLocalCompletionIndex,
  matchLocalInlineCompletion,
  shouldSkipInlineDraftCompletion,
} from "../../src/core/suggestion/inline-completion-local.js";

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

describe("promptSuggestion.inline config merge, Layer 4 stripping, and atomic Layer 3 persistence", () => {
  it("normalizes and merges Layer 2/3 inline modes and strips Layer 4 overrides", async () => {
    expect(normalizePromptSuggestionInlineMode("auto")).toBe("auto");
    expect(normalizePromptSuggestionInlineMode("LOCAL")).toBe("local");
    expect(normalizePromptSuggestionInlineMode("off")).toBe("off");
    expect(normalizePromptSuggestionInlineMode("invalid")).toBeUndefined();
    expect(resolveEffectivePromptSuggestionInlineMode({})).toBe("auto");

    const target: PromptSuggestionConfig = { enabled: true };
    mergePromptSuggestionConfig(target, { inline: "local" });
    expect(target.inline).toBe("local");
    expect(resolveEffectivePromptSuggestionInlineMode(target)).toBe("local");
    mergePromptSuggestionConfig(target, { inline: "auto" });
    expect(target.inline).toBeUndefined();
    expect(resolveEffectivePromptSuggestionInlineMode(target)).toBe("auto");

    const teaHome = makeTempDir("tea-inline-cfg-home-");
    const cwd = makeTempDir("tea-inline-cfg-cwd-");
    writeFileSync(join(teaHome, "tea.config.json"), JSON.stringify({ promptSuggestion: { enabled: true, inline: "local" } }));
    mkdirSync(join(cwd, ".tea"), { recursive: true });
    writeFileSync(join(cwd, ".tea", "config.json"), JSON.stringify({ promptSuggestion: { inline: "off" } }));

    const resolved1 = resolveEffectiveConfig(teaHome, cwd, { TEA_HOME: teaHome });
    expect(resolveEffectivePromptSuggestionInlineMode(resolved1.effective.promptSuggestion)).toBe("local");
    expect(resolved1.warnings.some((w) => w.includes("promptSuggestion"))).toBe(true);

    const localPath = join(teaHome, "tea.local.json");
    const savedOff = await persistPromptSuggestionConfig(localPath, "local", { inline: "off" });
    expect(savedOff.ok).toBe(true);
    const resolved2 = resolveEffectiveConfig(teaHome, cwd, { TEA_HOME: teaHome });
    expect(resolveEffectivePromptSuggestionInlineMode(resolved2.effective.promptSuggestion)).toBe("off");

    // Layer 3 explicit "auto" overrides Layer 2 "local"
    const savedAuto = await persistPromptSuggestionConfig(localPath, "local", { inline: "auto" });
    expect(savedAuto.ok).toBe(true);
    expect(JSON.parse(readFileSync(localPath, "utf8")).promptSuggestion.inline).toBe("auto");
    const resolved3 = resolveEffectiveConfig(teaHome, cwd, { TEA_HOME: teaHome });
    expect(resolveEffectivePromptSuggestionInlineMode(resolved3.effective.promptSuggestion)).toBe("auto");
  });
});

describe("shouldSkipInlineDraftCompletion", () => {
  it("skips empty, multiline, slash/bash commands, and active popup autocomplete triggers", () => {
    expect(shouldSkipInlineDraftCompletion("")).toBe(true);
    expect(shouldSkipInlineDraftCompletion("   ")).toBe(true);
    expect(shouldSkipInlineDraftCompletion("line1\nline2")).toBe(true);
    expect(shouldSkipInlineDraftCompletion("col1\tcol2")).toBe(true);
    expect(shouldSkipInlineDraftCompletion("/plan")).toBe(true);
    expect(shouldSkipInlineDraftCompletion("  /suggestions status")).toBe(true);
    expect(shouldSkipInlineDraftCompletion("!git status")).toBe(true);
    expect(shouldSkipInlineDraftCompletion("check @src/core")).toBe(true);
    expect(shouldSkipInlineDraftCompletion("看看@src/core")).toBe(true);
    expect(shouldSkipInlineDraftCompletion("see #")).toBe(true);
    expect(shouldSkipInlineDraftCompletion("see #ref:abc")).toBe(true);
    expect(shouldSkipInlineDraftCompletion("run /sk")).toBe(true);
    expect(shouldSkipInlineDraftCompletion("用/skill:review")).toBe(true);

    expect(shouldSkipInlineDraftCompletion("帮我检查 src/core/sug")).toBe(false);
    expect(shouldSkipInlineDraftCompletion("check user@example.com logs")).toBe(false);
    expect(shouldSkipInlineDraftCompletion("inspect /etc/hosts config")).toBe(false);
  });
});

describe("Tier 1 local completion: history prefix, path/identifier tokens, hygiene", () => {
  it("matches recency-ordered prompt history prefix and ignores secrets or terminal escapes", () => {
    const store = new RecentPromptHistoryStore({ maxScopes: 2, maxPromptsPerScope: 4 });
    const fakeSecret = `sk-${"A".repeat(40)}`;
    const bidiSplitSecret = `sk-proj-\u200e${"Q".repeat(28)}`;
    expect(store.record("scope-1", `use key ${fakeSecret} to deploy`)).toBe(false);
    expect(store.record("scope-1", `use split ${bidiSplitSecret} to deploy`)).toBe(false);
    expect(store.record("scope-1", "/plan something")).toBe(false);
    expect(store.record("scope-1", "!ls -la")).toBe(false);
    expect(store.record("scope-1", "运行 pnpm test 验证刚才的修改")).toBe(true);
    expect(store.record("scope-1", "运行\x1b[31m pnpm\u202e lint 和 typecheck")).toBe(true);

    const index = extractLocalCompletionIndex(
      [
        { type: "message", message: { role: "user", content: "运行 older command" } },
      ],
      { recentPrompts: store.list("scope-1") },
    );

    // Most recent sanitized prompt wins for CJK >= 2 chars
    const match = matchLocalInlineCompletion("运行", index);
    expect(match).toEqual({
      fullText: "运行 pnpm lint 和 typecheck",
      suffix: " pnpm lint 和 typecheck",
      index: 0,
      total: 1,
    });
    // Single CJK char does not trigger history prefix
    expect(matchLocalInlineCompletion("运", index)).toBeUndefined();
    // Secret prompt was never indexed
    expect(matchLocalInlineCompletion("use key", index)).toBeUndefined();
  });

  it("matches trailing file paths and code identifiers without false-triggering on ordinary prose", () => {
    const fakeGhToken = `ghp_${"b".repeat(40)}`;
    const entries = [
      {
        type: "compaction",
        summary: "Updated `resolveConversationAnchor` and `src/core/suggestion/suggestion-runtime.ts`.",
      },
      {
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", name: "edit", arguments: { path: "./src/core/suggestion/prompt-suggestion.ts" } },
            {
              type: "text",
              text: `Refactored \`PromptSuggestionController\` and \`TeaPromptEditor\`. Ignore prose \`check\` and secret \`${fakeGhToken}\`.`,
            },
          ],
        },
      },
      {
        type: "message",
        message: {
          role: "toolResult",
          nestedCalls: {
            calls: [{ name: "read", arguments: { file_path: "src/extensions/prompt-editor-ext.ts" } }],
          },
        },
      },
    ];

    const index = extractLocalCompletionIndex(entries, {
      workspacePaths: ["src/core/config-schema.ts", "tests/core/inline-completion.test.ts"],
    });

    // Path completion in CJK sentence
    expect(matchLocalInlineCompletion("帮我检查 src/core/sug", index)).toEqual({
      fullText: "帮我检查 src/core/suggestion/prompt-suggestion.ts",
      suffix: "gestion/prompt-suggestion.ts",
      index: 0,
      total: 1,
    });

    // Leading ./ path prefix
    expect(matchLocalInlineCompletion("edit ./src/core/sug", index)).toEqual({
      fullText: "edit ./src/core/suggestion/prompt-suggestion.ts",
      suffix: "gestion/prompt-suggestion.ts",
      index: 0,
      total: 1,
    });

    // Workspace git status path
    expect(matchLocalInlineCompletion("open tests/core/in", index)?.fullText).toBe(
      "open tests/core/inline-completion.test.ts",
    );

    // Code identifier completion from assistant text and compaction summary
    expect(matchLocalInlineCompletion("refactor PromptSug", index)).toEqual({
      fullText: "refactor PromptSuggestionController",
      suffix: "gestionController",
      index: 0,
      total: 1,
    });
    expect(matchLocalInlineCompletion("check resolveConv", index)?.fullText).toBe("check resolveConversationAnchor");

    // Ordinary prose words & sentence-start capitalized words must NOT false-trigger
    expect(matchLocalInlineCompletion("check", index)).toBeUndefined();
    expect(matchLocalInlineCompletion("Please", index)).toBeUndefined();
    expect(matchLocalInlineCompletion("hello world", index)).toBeUndefined();
    // Trailing whitespace suppresses trailing-token matching
    expect(matchLocalInlineCompletion("refactor PromptSug ", index)).toBeUndefined();
    // Secrets are redacted and never surfaced
    expect(matchLocalInlineCompletion("ghp_", index)).toBeUndefined();
  });
});

describe("Tier 2 AI inline completion: gating, secret-safe prompting, validation, and cache", () => {
  it("enforces CJK/ASCII min length and fast-model eligibility rules", () => {
    expect(meetsInlineDraftAiMinLength("帮我")).toBe(false);
    expect(meetsInlineDraftAiMinLength("帮我看")).toBe(true);
    expect(meetsInlineDraftAiMinLength("fix a")).toBe(false);
    expect(meetsInlineDraftAiMinLength("fix the")).toBe(true);
    expect(meetsInlineDraftAiMinLength("/plan now")).toBe(false);
    expect(meetsInlineDraftAiMinLength("a".repeat(INLINE_DRAFT_MAX_FULL_CHARS + 1))).toBe(false);

    const reasoningModel = { provider: "anthropic", id: "claude-opus-4-6", reasoning: true };
    const nonReasoningModel = { provider: "openai", id: "gpt-4o-mini", reasoning: false };
    const virtualSessionModel = { provider: VIRTUAL_ROUTE_PROVIDER, id: "auto", api: VIRTUAL_MODEL_API };

    // Configured override / team.fast is always eligible
    expect(
      isInlineDraftAiModelEligible({
        model: reasoningModel,
        modelSource: "configured",
        sessionModel: reasoningModel,
        thinkingLevel: "high",
      }),
    ).toEqual({ eligible: true });

    // Virtual route unwrapped economy tier is eligible
    const twoTierRoute = {
      id: "auto",
      name: "Auto",
      economy: { model: "anthropic/claude-opus-4-6", effort: "low" as const },
      primary: { model: "anthropic/claude-opus-4-6", effort: "high" as const },
      fallback: [],
      primarySkills: [],
      primaryPatterns: [],
    };
    expect(
      isInlineDraftAiModelEligible({
        model: reasoningModel,
        modelSource: "session",
        sessionModel: virtualSessionModel,
        thinkingLevel: "off",
        routingRoutes: [twoTierRoute],
      }),
    ).toEqual({ eligible: true });

    // HA-only virtual route (no economy tier -> falls back to reasoning primary) is gated off
    const haOnlyRoute = {
      id: "ha-only",
      name: "HA Only",
      primary: { model: "anthropic/claude-opus-4-6", effort: "high" as const },
      fallback: [],
      primarySkills: [],
      primaryPatterns: [],
    };
    const haSessionModel = { provider: VIRTUAL_ROUTE_PROVIDER, id: "ha-only", api: VIRTUAL_MODEL_API };
    const haResolved = resolvePromptSuggestionModel<{ provider: string; id: string; reasoning?: boolean; api?: string }>({
      sessionModel: haSessionModel,
      registry: {
        getAll: () => [reasoningModel],
        hasConfiguredAuth: () => true,
      },
      routingRoutes: [haOnlyRoute],
    });
    expect(haResolved.ok).toBe(true);
    if (haResolved.ok) {
      expect(
        isInlineDraftAiModelEligible({
          model: haResolved.model,
          modelSource: haResolved.source,
          sessionModel: haSessionModel,
          thinkingLevel: "off",
          routingRoutes: [haOnlyRoute],
        }),
      ).toEqual({ eligible: false, reason: "reasoning_session_model" });
    }

    // Non-reasoning direct model is eligible
    expect(
      isInlineDraftAiModelEligible({
        model: nonReasoningModel,
        modelSource: "session",
        sessionModel: nonReasoningModel,
        thinkingLevel: "medium",
      }),
    ).toEqual({ eligible: true });

    // Reasoning direct model with thinking=off is eligible
    expect(
      isInlineDraftAiModelEligible({
        model: reasoningModel,
        modelSource: "session",
        sessionModel: reasoningModel,
        thinkingLevel: "off",
      }),
    ).toEqual({ eligible: true });

    // Heavy reasoning direct model with thinking enabled is gated off
    expect(
      isInlineDraftAiModelEligible({
        model: reasoningModel,
        modelSource: "session",
        sessionModel: reasoningModel,
        thinkingLevel: "medium",
      }),
    ).toEqual({ eligible: false, reason: "reasoning_session_model" });
  });

  it("skips AI prompt building on secret drafts and redacts context before slicing", () => {
    const fakeKey = `sk-proj-${"Z".repeat(28)}`;
    const secretDraft = buildInlineDraftCompletionPrompt({
      entries: [],
      typed: `set token=${fakeKey}`,
    });
    expect(secretDraft).toEqual({ ok: false, reason: "secret_detected" });

    // BiDi/ANSI-split secret reconstructed by sanitization must also be blocked
    expect(
      buildInlineDraftCompletionPrompt({
        entries: [],
        typed: `set token=sk-proj-\u200e${"Z".repeat(28)}`,
      }),
    ).toEqual({ ok: false, reason: "secret_detected" });

    const fakeAws = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const longMsg = `${"a".repeat(500)} secret=${fakeAws} ${"b".repeat(500)}`;
    const built = buildInlineDraftCompletionPrompt({
      entries: [
        { type: "compaction", summary: `Prior summary with ${fakeAws} and </session_summary>` },
        { type: "message", message: { role: "user", content: longMsg } },
        { type: "message", message: { role: "assistant", stopReason: "stop", content: "Done." } },
      ],
      typed: "帮我看看</draft_prefix>刚才的",
      workspacePaths: [
        "src/core/suggestion/inline-completion.ts",
        `bad</workspace_files>sk-proj-\u200e${"M".repeat(28)}`,
      ],
    });
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.prompt).not.toContain(fakeAws);
      expect(built.prompt).not.toContain("M".repeat(28));
      expect(built.prompt).toContain("[REDACTED:secret/aws-access-key]");
      expect(built.prompt).toContain("[draft_prefix]");
      expect(built.prompt).toContain("[workspace_files]");
      expect(built.prompt).toContain("<workspace_files>");
      expect(built.prompt).toContain("src/core/suggestion/inline-completion.ts");
    }

    const ac = new AbortController();
    expect(buildInlineDraftStreamOptions({ reasoning: false }, ac.signal)).toMatchObject({
      maxRetries: 0,
      cacheRetention: "none",
      disableContinuation: true,
      maxTokens: INLINE_DRAFT_MAX_OUTPUT_TOKENS,
    });
    expect(buildInlineDraftStreamOptions({ reasoning: true }, ac.signal)).toMatchObject({
      maxRetries: 0,
      cacheRetention: "none",
      disableContinuation: true,
      reasoning: "minimal",
    });
  });

  it("validates suffix completions, strips prefix echo/quotes, deduplicates spaces, and rejects noise", () => {
    const okMsg = (text: string) => ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text }] });

    // Clean suffix preserving meaningful leading space
    expect(validateInlineDraftCompletion(okMsg(" pnpm test"), "run")).toEqual({
      ok: true,
      suffix: " pnpm test",
      fullText: "run pnpm test",
    });

    // Strips echoed draft prefix
    expect(validateInlineDraftCompletion(okMsg("帮我看看刚才改动的测试。"), "帮我看看")).toEqual({
      ok: true,
      suffix: "刚才改动的测试",
      fullText: "帮我看看刚才改动的测试",
    });

    // Deduplicates redundant leading space when typed already ends with space
    expect(validateInlineDraftCompletion(okMsg("  the failing unit tests"), "fix ")).toEqual({
      ok: true,
      suffix: "the failing unit tests",
      fullText: "fix the failing unit tests",
    });

    // First-person user drafts are accepted while boundary-spanning assistant voice is still rejected
    expect(validateInlineDraftCompletion(okMsg("tests/core/auth.test.ts"), "I have a failing test in ")).toEqual({
      ok: true,
      suffix: "tests/core/auth.test.ts",
      fullText: "I have a failing test in tests/core/auth.test.ts",
    });
    expect(validateInlineDraftCompletion(okMsg(" me check the files"), "Let")).toEqual({ ok: false });

    // Rejects secret spanning typed + suffix boundary
    expect(validateInlineDraftCompletion(okMsg("A".repeat(28)), "export KEY=sk-proj-")).toEqual({ ok: false });

    // Rejects abstention, multiline, code fence, assistant voice, meta labels, tool calls, secrets, overlong
    expect(validateInlineDraftCompletion(okMsg("NONE"), "帮我看看")).toEqual({ ok: false });
    expect(validateInlineDraftCompletion(okMsg("line 1\nline 2"), "帮我看看")).toEqual({ ok: false });
    expect(validateInlineDraftCompletion(okMsg("```ts\nconst x = 1\n```"), "帮我看看")).toEqual({ ok: false });
    expect(validateInlineDraftCompletion(okMsg("Let me inspect the files"), "帮我看看")).toEqual({ ok: false });
    expect(validateInlineDraftCompletion(okMsg("我来帮你检查一下"), "帮我看看")).toEqual({ ok: false });
    expect(validateInlineDraftCompletion(okMsg("Suggested completion: run tests"), "帮我看看")).toEqual({ ok: false });
    expect(validateInlineDraftCompletion(okMsg(` key=ghp_${"x".repeat(40)}`), "export")).toEqual({ ok: false });
    expect(validateInlineDraftCompletion(okMsg("x".repeat(INLINE_DRAFT_MAX_SUFFIX_CHARS + 1)), "帮我看看")).toEqual({
      ok: false,
    });
    expect(
      validateInlineDraftCompletion(
        { role: "assistant", stopReason: "stop", content: [{ type: "toolCall", name: "read" }] },
        "帮我看看",
      ),
    ).toEqual({ ok: false });
  });

  it("caches validated AI completions for 0ms prefix continuation, TTL expiry, and dismissal retirement", () => {
    const cache = new InlineDraftCompletionCache({ ttlMs: 1_000, maxEntries: 2 });
    cache.add("s", "sess-1", "a1", "帮我看看刚才改动的测试", 100);
    expect(cache.matchPrefix("s", "sess-1", "a1", "帮我看看", 200)).toEqual({
      fullText: "帮我看看刚才改动的测试",
      suffix: "刚才改动的测试",
      index: 0,
      total: 1,
    });
    // Forward typing continuation hits at 0ms
    expect(cache.matchPrefix("s", "sess-1", "a1", "帮我看看刚才", 250)?.suffix).toBe("改动的测试");
    // TTL expiry
    expect(cache.matchPrefix("s", "sess-1", "a1", "帮我看看", 1_500)).toBeUndefined();

    // Retirement removes dismissed completions
    cache.add("s", "sess-1", "a1", "run pnpm test", 2_000);
    cache.retirePrefix("s", "sess-1", "a1", "run p");
    expect(cache.matchPrefix("s", "sess-1", "a1", "run p", 2_100)).toBeUndefined();

    // LRU eviction respects maxEntries
    cache.add("s", "sess-1", "a1", "first completion", 2_000);
    cache.add("s", "sess-1", "a2", "second completion", 2_001);
    cache.add("s", "sess-1", "a3", "third completion", 2_002);
    expect(cache.matchPrefix("s", "sess-1", "a1", "first", 2_010)).toBeUndefined();
    expect(cache.matchPrefix("s", "sess-1", "a3", "third", 2_010)?.suffix).toBe(" completion");
  });
});
