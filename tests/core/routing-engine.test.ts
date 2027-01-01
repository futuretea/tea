import { VIRTUAL_MODEL_STATE_ENTRY } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import type { RouteDefinitionConfig } from "../../src/core/config/routing/config.js";
import {
  buildClassifierInput,
  createPinnedRouteBranchState,
  evaluateRouteDecision,
  extractInvokedSkillsFromBranch,
  isTeaRouteBranchState,
  MAX_ROUTE_HISTORY,
  parseClassifierResponse,
  readLatestRouteBranchState,
  type RouteBranchEntryLike,
  type RouteDecisionRecord,
  type RouteMessageLike,
  stripSkillBlocksAndNoise,
  type TeaRouteBranchState,
} from "../../src/core/config/routing/engine.js";
import {
  computeRouteSessionStats,
  formatRouteExplainText,
  formatRouteStatusText,
} from "../../src/core/config/routing/stats.js";
import { RouteModelHealthTracker } from "../../src/core/config/routing/health.js";
import { registerRouterExtension } from "../../src/extensions/router/index.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CONTROL_CHAR_EXCEPT_NEWLINE_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

type TwoTierRoute = RouteDefinitionConfig & { economy: NonNullable<RouteDefinitionConfig["economy"]> };

function makeCrossModelRoute(overrides: Partial<RouteDefinitionConfig> = {}): TwoTierRoute {
  return {
    id: "auto",
    name: "Auto Router",
    economy: { model: "openai/gpt-4.1-mini", effort: "low" },
    primary: { model: "openai/gpt-4.1", effort: "high" },
    fallback: ["fb/m1", "fb/m2"],
    primarySkills: ["review-code", "review-security"],
    primaryPatterns: ["schema migration", "c++"],
    ...overrides,
  } as TwoTierRoute;
}

function makeDualEffortRoute(overrides: Partial<RouteDefinitionConfig> = {}): TwoTierRoute {
  return {
    id: "auto-effort",
    name: "Dual Effort Router",
    economy: { model: "anthropic/claude-sonnet-4-6", effort: "low" },
    primary: { model: "anthropic/claude-sonnet-4-6", effort: "high" },
    fallback: [],
    primarySkills: ["review-code"],
    primaryPatterns: [],
    ...overrides,
  } as TwoTierRoute;
}

function makeBranchState(overrides: Partial<TeaRouteBranchState> = {}): TeaRouteBranchState {
  return {
    tier: "economy",
    modelRef: "openai/gpt-4.1-mini",
    thinkingLevel: "low",
    pin: "auto",
    lastReason: "simple lookup",
    lastSource: "heuristic",
    history: [],
    ...overrides,
  };
}

function makeUserMessage(text: string): RouteMessageLike {
  return { role: "user", content: text };
}

function makeAssistantMessage(
  text: string,
  extra: Partial<RouteMessageLike> = {},
): RouteMessageLike {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    stopReason: "stop",
    ...extra,
  };
}

function makeMessageEntry(message: RouteMessageLike): RouteBranchEntryLike {
  return { type: "message", message };
}

function makeCustomMessageEntry(
  customType: string,
  content: unknown,
  details?: unknown,
): RouteBranchEntryLike {
  return {
    type: "custom_message",
    customType,
    content,
    details,
  } as RouteBranchEntryLike;
}

function makeAssistantUsageEntry(args: {
  provider: string;
  model: string;
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  costTotal: number;
}): RouteBranchEntryLike {
  const message = {
    role: "assistant",
    provider: args.provider,
    model: args.model,
    content: [{ type: "text", text: "ok" }],
    stopReason: "stop",
    usage: {
      input: args.input,
      output: args.output,
      cacheRead: args.cacheRead ?? 0,
      cacheWrite: args.cacheWrite ?? 0,
      cost: { total: args.costTotal },
    },
  } as RouteMessageLike;
  return { type: "message", message };
}

describe("routing engine continuation and direct semantics", () => {
  it("locks previous physical model and thinking level across repeated continuation turns without invoking classifier", async () => {
    const route = makeCrossModelRoute({
      classifier: { model: "openai/gpt-4.1-mini", timeoutMs: 2_000 },
    });
    const callClassifier = vi.fn(async () => ({
      ok: true as const,
      rawText: '{"tier":"primary","reason":"should never run"}',
    }));

    let state: TeaRouteBranchState | undefined = makeBranchState({
      tier: "economy",
      modelRef: route.economy.model,
      thinkingLevel: "low",
      pin: "auto",
    });

    for (let step = 0; step < 3; step += 1) {
      const result = await evaluateRouteDecision({
        route,
        reason: "continuation",
        previous: { modelRef: route.economy.model, thinkingLevel: "low" },
        branchState: state,
        messages: [
          makeUserMessage("解释一下 resolveTeaHome 的作用"),
          makeAssistantMessage("Let me read the file."),
          { role: "toolResult", content: [{ type: "text", text: `tool result #${step}` }] },
        ],
        now: 1_000 + step,
        callClassifier,
      });

      expect(result.tier).toBe("economy");
      expect(result.modelRef).toBe(route.economy.model);
      expect(result.thinkingLevel).toBe("low");
      expect(result.source).toBe("continuation");
      if (result.nextState) {
        expect(result.nextState.tier).toBe("economy");
        expect(result.nextState.modelRef).toBe(route.economy.model);
        expect(result.nextState.thinkingLevel).toBe("low");
        state = result.nextState;
      }
    }

    expect(callClassifier).not.toHaveBeenCalled();
  });

  it("conservatively falls back to primary when continuation has no previous response", async () => {
    const route = makeCrossModelRoute({
      classifier: { model: "openai/gpt-4.1-mini", timeoutMs: 2_000 },
    });
    const callClassifier = vi.fn(async () => ({
      ok: true as const,
      rawText: '{"tier":"economy","reason":"should not run"}',
    }));

    const result = await evaluateRouteDecision({
      route,
      reason: "continuation",
      previous: undefined,
      branchState: undefined,
      messages: [makeUserMessage("continue")],
      now: 2_000,
      callClassifier,
    });

    expect(result.tier).toBe("primary");
    expect(result.modelRef).toBe(route.primary.model);
    expect(result.thinkingLevel).toBe("high");
    expect(callClassifier).not.toHaveBeenCalled();
  });

  it("routes direct requests to economy without mutating branch state or calling classifier", async () => {
    const route = makeCrossModelRoute({
      classifier: { model: "openai/gpt-4.1-mini", timeoutMs: 2_000 },
    });
    const callClassifier = vi.fn(async () => ({
      ok: true as const,
      rawText: '{"tier":"primary","reason":"should not run"}',
    }));

    const result = await evaluateRouteDecision({
      route,
      reason: "direct",
      branchState: makeBranchState({
        tier: "primary",
        modelRef: route.primary.model,
        thinkingLevel: "high",
        pin: "primary",
      }),
      messages: [makeUserMessage("Summarize the session for compaction")],
      now: 3_000,
      callClassifier,
    });

    expect(result.tier).toBe("economy");
    expect(result.modelRef).toBe(route.economy.model);
    expect(result.thinkingLevel).toBe("low");
    expect(result.source).toBe("direct");
    expect(result.nextState).toBeUndefined();
    expect(callClassifier).not.toHaveBeenCalled();
  });
});

describe("routing engine retry monotonic escalation", () => {
  it("escalates failed economy requests to primary even when pinned to economy", async () => {
    const route = makeCrossModelRoute();
    const callClassifier = vi.fn(async () => ({
      ok: true as const,
      rawText: '{"tier":"economy","reason":"should not run"}',
    }));

    const result = await evaluateRouteDecision({
      route,
      reason: "retry",
      branchState: makeBranchState({
        tier: "economy",
        modelRef: route.economy.model,
        thinkingLevel: "low",
        pin: "economy",
      }),
      failed: {
        modelRef: route.economy.model,
        thinkingLevel: "low",
        stopReason: "error",
        errorMessage: "429 rate limited",
      },
      now: 4_000,
      callClassifier,
    });

    expect(result.tier).toBe("primary");
    expect(result.modelRef).toBe(route.primary.model);
    expect(result.thinkingLevel).toBe("high");
    expect(result.source).toBe("retry");
    expect(result.nextState?.tier).toBe("primary");
    expect(result.nextState?.pin).toBe("economy");
    expect(callClassifier).not.toHaveBeenCalled();
  });

  it("escalates failed economy requests to primary on same-model dual-effort routes", async () => {
    const route = makeDualEffortRoute();

    const result = await evaluateRouteDecision({
      route,
      reason: "retry",
      branchState: makeBranchState({
        tier: "economy",
        modelRef: route.economy.model,
        thinkingLevel: "low",
        pin: "economy",
      }),
      failed: {
        modelRef: route.economy.model,
        thinkingLevel: "low",
        stopReason: "error",
        errorMessage: "transient failure",
      },
      now: 4_100,
    });

    expect(result.tier).toBe("primary");
    expect(result.modelRef).toBe(route.primary.model);
    expect(result.thinkingLevel).toBe("high");
    expect(result.source).toBe("retry");
  });

  it("advances through fallback chain on primary retries and holds the last fallback without looping or downgrading", async () => {
    const route = makeCrossModelRoute({ fallback: ["fb/m1", "fb/m2"] });

    const firstFallback = await evaluateRouteDecision({
      route,
      reason: "retry",
      branchState: makeBranchState({
        tier: "primary",
        modelRef: route.primary.model,
        thinkingLevel: "high",
      }),
      failed: {
        modelRef: route.primary.model,
        thinkingLevel: "high",
        stopReason: "error",
        errorMessage: "503 overloaded",
      },
      now: 4_200,
    });
    expect(firstFallback.tier).toBe("fallback");
    expect(firstFallback.fallbackIndex).toBe(0);
    expect(firstFallback.modelRef).toBe("fb/m1");
    expect(firstFallback.source).toBe("retry");

    const secondFallback = await evaluateRouteDecision({
      route,
      reason: "retry",
      branchState: firstFallback.nextState,
      failed: {
        modelRef: "fb/m1",
        thinkingLevel: firstFallback.thinkingLevel,
        stopReason: "error",
        errorMessage: "502 bad gateway",
      },
      now: 4_201,
    });
    expect(secondFallback.tier).toBe("fallback");
    expect(secondFallback.fallbackIndex).toBe(1);
    expect(secondFallback.modelRef).toBe("fb/m2");
    expect(secondFallback.source).toBe("retry");

    const heldLastFallback = await evaluateRouteDecision({
      route,
      reason: "retry",
      branchState: secondFallback.nextState,
      failed: {
        modelRef: "fb/m2",
        thinkingLevel: secondFallback.thinkingLevel,
        stopReason: "error",
        errorMessage: "context overflow compacted",
      },
      now: 4_202,
    });
    expect(heldLastFallback.tier).toBe("fallback");
    expect(heldLastFallback.fallbackIndex).toBe(1);
    expect(heldLastFallback.modelRef).toBe("fb/m2");
    expect(heldLastFallback.source).toBe("retry");
  });

  it("holds primary on retry when no fallback is configured instead of downgrading to economy", async () => {
    const route = makeDualEffortRoute({ fallback: [] });

    const result = await evaluateRouteDecision({
      route,
      reason: "retry",
      branchState: makeBranchState({
        tier: "primary",
        modelRef: route.primary.model,
        thinkingLevel: "high",
      }),
      failed: {
        modelRef: route.primary.model,
        thinkingLevel: "high",
        stopReason: "error",
        errorMessage: "context overflow",
      },
      now: 4_300,
    });

    expect(result.tier).toBe("primary");
    expect(result.fallbackIndex).toBeUndefined();
    expect(result.modelRef).toBe(route.primary.model);
    expect(result.thinkingLevel).toBe("high");
    expect(result.source).toBe("retry");
  });
});

describe("routing engine user pin and conservative local heuristics", () => {
  it("honors pinned economy and primary modes directly without running heuristics or classifier", async () => {
    const route = makeCrossModelRoute({
      classifier: { model: "openai/gpt-4.1-mini", timeoutMs: 2_000 },
    });
    const callClassifier = vi.fn(async () => ({
      ok: true as const,
      rawText: '{"tier":"primary","reason":"should not run"}',
    }));

    const pinnedEconomy = await evaluateRouteDecision({
      route,
      reason: "user",
      branchState: makeBranchState({ pin: "economy" }),
      planPhase: "planning",
      invokedSkills: ["review-code"],
      messages: [makeUserMessage("重构整个配置系统并修复所有边界 bug")],
      now: 5_000,
      callClassifier,
    });
    expect(pinnedEconomy.tier).toBe("economy");
    expect(pinnedEconomy.modelRef).toBe(route.economy.model);
    expect(pinnedEconomy.thinkingLevel).toBe("low");
    expect(pinnedEconomy.source).toBe("pin");
    expect(pinnedEconomy.nextState?.pin).toBe("economy");

    const pinnedPrimary = await evaluateRouteDecision({
      route,
      reason: "user",
      branchState: makeBranchState({ pin: "primary" }),
      messages: [makeUserMessage("解释一下 resolveTeaHome 的作用")],
      now: 5_001,
      callClassifier,
    });
    expect(pinnedPrimary.tier).toBe("primary");
    expect(pinnedPrimary.modelRef).toBe(route.primary.model);
    expect(pinnedPrimary.thinkingLevel).toBe("high");
    expect(pinnedPrimary.source).toBe("pin");
    expect(pinnedPrimary.nextState?.pin).toBe("primary");

    expect(callClassifier).not.toHaveBeenCalled();
  });

  it("routes each strong primary signal directly to primary without invoking classifier", async () => {
    const route = makeCrossModelRoute({
      classifier: { model: "openai/gpt-4.1-mini", timeoutMs: 2_000 },
    });
    const callClassifier = vi.fn(async () => ({
      ok: true as const,
      rawText: '{"tier":"economy","reason":"should be skipped"}',
    }));

    const cases: Array<{ label: string; input: Partial<Parameters<typeof evaluateRouteDecision>[0]> }> = [
      {
        label: "plan planning phase",
        input: {
          planPhase: "planning",
          messages: [makeUserMessage("解释一下 resolveTeaHome 的作用")],
        },
      },
      {
        label: "plan reviewing phase",
        input: {
          planPhase: "reviewing",
          messages: [makeUserMessage("解释一下 resolveTeaHome 的作用")],
        },
      },
      {
        label: "invoked skill matching primarySkills",
        input: {
          invokedSkills: ["review-code"],
          messages: [makeUserMessage("解释一下 resolveTeaHome 的作用")],
        },
      },
      {
        label: "literal case-insensitive primaryPatterns with regex metacharacters",
        input: {
          messages: [makeUserMessage("Explain C++ value categories briefly")],
        },
      },
      {
        label: "literal case-insensitive multi-word primaryPatterns",
        input: {
          messages: [makeUserMessage("Summarize the SCHEMA MIGRATION checklist")],
        },
      },
      {
        label: "prior-turn assistant error",
        input: {
          messages: [
            makeUserMessage("解释一下 resolveTeaHome 的作用"),
            makeAssistantMessage("failed", { stopReason: "error", errorMessage: "tool failed" }),
            makeUserMessage("解释一下 resolveTeaHome 的作用"),
          ],
        },
      },
      {
        label: "prior-turn assistant abort",
        input: {
          messages: [
            makeUserMessage("解释一下 resolveTeaHome 的作用"),
            makeAssistantMessage("", { stopReason: "aborted" }),
            makeUserMessage("解释一下 resolveTeaHome 的作用"),
          ],
        },
      },
      {
        label: "image multimodal input",
        input: {
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "What does this screenshot show?" },
                { type: "image", data: "ZmFrZQ==", mimeType: "image/png" },
              ],
            },
          ],
        },
      },
      {
        label: "editing, debugging, or refactoring request",
        input: {
          messages: [makeUserMessage("帮我重构 src/core/config-layers.ts 并修复边界 bug")],
        },
      },
      {
        label: "short ambiguous prompt",
        input: {
          messages: [makeUserMessage("帮我改下这里")],
        },
      },
    ];

    for (const tc of cases) {
      const result = await evaluateRouteDecision({
        route,
        reason: "user",
        branchState: makeBranchState({ pin: "auto" }),
        now: 6_000,
        callClassifier,
        ...tc.input,
      });

      expect(result.tier, tc.label).toBe("primary");
      expect(result.modelRef, tc.label).toBe(route.primary.model);
      expect(result.thinkingLevel, tc.label).toBe("high");
      expect(result.source, tc.label).toBe("heuristic");
    }

    expect(callClassifier).not.toHaveBeenCalled();
  });

  it("routes clearly simple read-only explanation or lookup prompts to economy", async () => {
    const route = makeCrossModelRoute();

    const zhLookup = await evaluateRouteDecision({
      route,
      reason: "user",
      messages: [makeUserMessage("解释一下 resolveTeaHome 的作用")],
      now: 6_100,
    });
    expect(zhLookup.tier).toBe("economy");
    expect(zhLookup.modelRef).toBe(route.economy.model);
    expect(zhLookup.thinkingLevel).toBe("low");
    expect(zhLookup.source).toBe("heuristic");

    const enLookup = await evaluateRouteDecision({
      route,
      reason: "user",
      messages: [makeUserMessage("What does mergeRoutingConfig do in src/core/config/routing/config.ts?")],
      now: 6_101,
    });
    expect(enLookup.tier).toBe("economy");
    expect(enLookup.modelRef).toBe(route.economy.model);
    expect(enLookup.thinkingLevel).toBe("low");
    expect(enLookup.source).toBe("heuristic");
  });

  it("conservatively routes empty or unparseable user prompts to primary", async () => {
    const route = makeCrossModelRoute();

    const emptyText = await evaluateRouteDecision({
      route,
      reason: "user",
      messages: [makeUserMessage("   \n\t  ")],
      now: 6_200,
    });
    expect(emptyText.tier).toBe("primary");
    expect(emptyText.source).toBe("heuristic");

    const missingUser = await evaluateRouteDecision({
      route,
      reason: "user",
      messages: [],
      now: 6_201,
    });
    expect(missingUser.tier).toBe("primary");
    expect(missingUser.source).toBe("heuristic");

    const unparseableContent = await evaluateRouteDecision({
      route,
      reason: "user",
      messages: [{ role: "user", content: { unexpected: 123 } }],
      now: 6_202,
    });
    expect(unparseableContent.tier).toBe("primary");
    expect(unparseableContent.source).toBe("heuristic");
  });
});

describe("routing engine skill extraction and skill block stripping", () => {
  it("extracts invoked skills from TUI branch entries, non-TUI skill blocks, and raw /skill mentions", () => {
    const tuiHeaderEntries: RouteBranchEntryLike[] = [
      makeMessageEntry(makeUserMessage("old turn")),
      {
        type: "custom",
        customType: "tea-turn-header",
        data: { text: "old turn", skillName: "stale-skill", skillNames: ["stale-skill"] },
      },
      makeMessageEntry(makeAssistantMessage("done")),
      {
        type: "custom",
        customType: "tea-turn-header",
        data: {
          text: "check diff",
          displayText: "/skill:review-code check diff",
          skillName: "review-code",
          skillNames: ["review-code", "tdd"],
        },
      },
      makeMessageEntry(makeUserMessage("check diff")),
    ];
    const fromHeader = extractInvokedSkillsFromBranch(tuiHeaderEntries);
    expect(fromHeader).toContain("review-code");
    expect(fromHeader).toContain("tdd");
    expect(fromHeader).not.toContain("stale-skill");

    const tuiCustomMsgEntries: RouteBranchEntryLike[] = [
      makeMessageEntry(makeUserMessage("audit auth")),
      makeCustomMessageEntry(
        "tea-skill-invocation",
        '<skill name="review-security" location="/skills/review-security/SKILL.md">\nbody\n</skill>',
        { name: "review-security", names: ["review-security"], location: "/skills/review-security/SKILL.md" },
      ),
    ];
    expect(extractInvokedSkillsFromBranch(tuiCustomMsgEntries)).toContain("review-security");

    const nonTuiEntries: RouteBranchEntryLike[] = [
      makeMessageEntry(
        makeUserMessage(
          '<skill name="review-code" location="/skills/review-code/SKILL.md">\nLong skill manual\n</skill>\n\nReview src/core/config-layers.ts',
        ),
      ),
    ];
    expect(extractInvokedSkillsFromBranch(nonTuiEntries)).toContain("review-code");

    expect(extractInvokedSkillsFromBranch([], "/skill:review-code check this file")).toContain("review-code");
  });

  it("strips skill blocks and excludes custom_message bodies so SKILL.md text does not pollute heuristics or classifier input", async () => {
    const expanded = [
      '<skill name="simple-doc" location="/skills/simple-doc/SKILL.md">',
      "This manual mentions schema migration and refactor and C++ examples inside docs.",
      "</skill>",
      "",
      "解释一下 resolveTeaHome 的作用",
    ].join("\n");

    const stripped = stripSkillBlocksAndNoise(expanded);
    expect(stripped).toContain("解释一下 resolveTeaHome 的作用");
    expect(stripped).not.toContain("schema migration");
    expect(stripped).not.toContain("<skill");

    const route = makeCrossModelRoute({
      primarySkills: ["review-code"],
      primaryPatterns: ["schema migration"],
    });
    const branchEntries: RouteBranchEntryLike[] = [
      makeMessageEntry(makeUserMessage(expanded)),
      makeCustomMessageEntry(
        "tea-skill-invocation",
        '<skill name="simple-doc" location="/skills/simple-doc/SKILL.md">\nschema migration refactor debug\n</skill>',
        { name: "simple-doc", names: ["simple-doc"] },
      ),
    ];

    const decision = await evaluateRouteDecision({
      route,
      reason: "user",
      branchEntries,
      messages: [makeUserMessage(expanded)],
      now: 7_000,
    });
    expect(decision.tier).toBe("economy");
    expect(decision.source).toBe("heuristic");

    const classifierInput = buildClassifierInput(branchEntries, [makeUserMessage(expanded)]);
    expect(classifierInput.userPrompt).toContain("解释一下 resolveTeaHome 的作用");
    expect(classifierInput.userPrompt).not.toContain("schema migration");
    expect(classifierInput.userPrompt).not.toContain("C++ examples");
    expect(classifierInput.userPrompt).not.toContain("refactor debug");
  });

  it("matches primarySkills from both TUI branch entries and non-TUI skill blocks during route evaluation", async () => {
    const route = makeCrossModelRoute({ primarySkills: ["review-code"] });

    const tuiDecision = await evaluateRouteDecision({
      route,
      reason: "user",
      branchEntries: [
        {
          type: "custom",
          customType: "tea-turn-header",
          data: { text: "解释一下 resolveTeaHome 的作用", skillName: "review-code", skillNames: ["review-code"] },
        },
        makeMessageEntry(makeUserMessage("解释一下 resolveTeaHome 的作用")),
      ],
      messages: [makeUserMessage("解释一下 resolveTeaHome 的作用")],
      now: 7_100,
    });
    expect(tuiDecision.tier).toBe("primary");
    expect(tuiDecision.source).toBe("heuristic");

    const nonTuiPrompt =
      '<skill name="review-code" location="/skills/review-code/SKILL.md">\nReview checklist\n</skill>\n\n解释一下 resolveTeaHome 的作用';
    const nonTuiDecision = await evaluateRouteDecision({
      route,
      reason: "user",
      branchEntries: [makeMessageEntry(makeUserMessage(nonTuiPrompt))],
      messages: [makeUserMessage(nonTuiPrompt)],
      now: 7_101,
    });
    expect(nonTuiDecision.tier).toBe("primary");
    expect(nonTuiDecision.source).toBe("heuristic");
  });
});

describe("routing engine classifier sanitization, parsing, and fault fallback", () => {
  it("builds classifier input from only the recent two text turns while stripping tools, skill blocks, and high-confidence secrets", () => {
    const fakeApiKey = `sk-ant-api03-${"K".repeat(32)}`;
    const fakePem = [
      ["-----BEGIN", "PRIVATE KEY-----"].join(" "),
      "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQDummyKeyMaterial",
      ["-----END", "PRIVATE KEY-----"].join(" "),
    ].join("\n");

    const messages: RouteMessageLike[] = [
      makeUserMessage("OLD_TURN_ONE_USER"),
      makeAssistantMessage("OLD_TURN_ONE_ASSISTANT"),
      makeUserMessage("OLD_TURN_TWO_USER"),
      makeAssistantMessage("OLD_TURN_TWO_ASSISTANT"),
      makeUserMessage("RECENT_TURN_THREE_USER"),
      {
        role: "assistant",
        content: [
          { type: "text", text: "RECENT_TURN_THREE_ASSISTANT" },
          {
            type: "toolCall",
            id: "tc-1",
            name: "read",
            arguments: { path: "TOOL_CALL_ARG_SENTINEL.ts" },
          },
        ],
        stopReason: "toolUse",
      },
      {
        role: "toolResult",
        content: [{ type: "text", text: "TOOL_RESULT_BODY_SENTINEL" }],
      },
      makeUserMessage(
        [
          '<skill name="helper" location="/skills/helper/SKILL.md">',
          "SKILL_BODY_SENTINEL",
          "</skill>",
          "",
          `RECENT_TURN_FOUR_USER with token=${fakeApiKey}`,
          fakePem,
        ].join("\n"),
      ),
    ];

    const branchEntries: RouteBranchEntryLike[] = [
      ...messages.map((m) => makeMessageEntry(m)),
      makeCustomMessageEntry("tea-skill-invocation", "CUSTOM_MSG_SENTINEL"),
    ];

    const input = buildClassifierInput(branchEntries, messages);
    expect(input.systemPrompt.length).toBeGreaterThan(0);
    expect(input.systemPrompt.toLowerCase()).toContain("economy");
    expect(input.systemPrompt.toLowerCase()).toContain("primary");

    expect(input.userPrompt).toContain("RECENT_TURN_THREE_USER");
    expect(input.userPrompt).toContain("RECENT_TURN_THREE_ASSISTANT");
    expect(input.userPrompt).toContain("RECENT_TURN_FOUR_USER");

    expect(input.userPrompt).not.toContain("OLD_TURN_ONE_USER");
    expect(input.userPrompt).not.toContain("OLD_TURN_ONE_ASSISTANT");
    expect(input.userPrompt).not.toContain("OLD_TURN_TWO_USER");
    expect(input.userPrompt).not.toContain("OLD_TURN_TWO_ASSISTANT");
    expect(input.userPrompt).not.toContain("TOOL_CALL_ARG_SENTINEL");
    expect(input.userPrompt).not.toContain("TOOL_RESULT_BODY_SENTINEL");
    expect(input.userPrompt).not.toContain("SKILL_BODY_SENTINEL");
    expect(input.userPrompt).not.toContain("CUSTOM_MSG_SENTINEL");
    expect(input.userPrompt).not.toContain(fakeApiKey);
    expect(input.userPrompt).not.toContain("MIIEvQIBADANBgkqhkiG9w0");
  });

  it("redacts high-confidence secrets that straddle the 1200-char classifier truncation boundary", () => {
    const fakeGhToken = ["ghp", "1234567890abcdefghijklmnopqrstuvwxyz"].join("_");
    const fakeAwsKey = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const fakeSkKey = ["sk", "1234567890abcdef1234567890abcdef1234"].join("-");

    const messages: RouteMessageLike[] = [
      makeUserMessage(`${"a".repeat(1164)} ${fakeGhToken} trailing`),
      makeAssistantMessage(`${"b".repeat(1189)} ${fakeAwsKey} trailing`),
      makeUserMessage(`${"c".repeat(1184)} ${fakeSkKey} trailing`),
    ];
    const branchEntries: RouteBranchEntryLike[] = messages.map((m) => makeMessageEntry(m));

    const input = buildClassifierInput(branchEntries, messages);
    expect(input.userPrompt).not.toContain(["ghp", "1234567890"].join("_"));
    expect(input.userPrompt).not.toContain(["AKIA", "IOSF"].join(""));
    expect(input.userPrompt).not.toContain(["sk", "1234567890"].join("-"));
    expect(input.userPrompt).toContain("[REDACTED:secret/github-token]");
  });

  it("parses valid classifier JSON responses and rejects truncated JSON or unknown tiers", () => {
    const eco = parseClassifierResponse('{"tier":"economy","reason":"simple lookup"}');
    expect(eco).toEqual({ ok: true, tier: "economy", reason: "simple lookup" });

    const pri = parseClassifierResponse('{"tier":"primary","reason":"requires architecture analysis"}');
    expect(pri).toEqual({ ok: true, tier: "primary", reason: "requires architecture analysis" });

    expect(parseClassifierResponse('{"tier":"econ').ok).toBe(false);
    expect(parseClassifierResponse("economy").ok).toBe(false);
    expect(parseClassifierResponse('{"tier":"ultra","reason":"invalid tier"}').ok).toBe(false);
  });

  it("uses valid classifier JSON and falls back safely to local heuristics on timeout, error, truncated JSON, or unknown tier", async () => {
    const route = makeCrossModelRoute({
      classifier: { model: "openai/gpt-4.1-mini", timeoutMs: 1_500 },
    });
    const simplePrompt = [makeUserMessage("解释一下 resolveTeaHome 的作用")];

    const validEconomy = await evaluateRouteDecision({
      route,
      reason: "user",
      messages: simplePrompt,
      now: 8_000,
      callClassifier: async () => ({
        ok: true,
        rawText: '{"tier":"economy","reason":"simple lookup"}',
      }),
    });
    expect(validEconomy.tier).toBe("economy");
    expect(validEconomy.source).toBe("classifier");
    expect(validEconomy.reasonText).toContain("simple lookup");

    const validPrimary = await evaluateRouteDecision({
      route,
      reason: "user",
      messages: simplePrompt,
      now: 8_001,
      callClassifier: async () => ({
        ok: true,
        rawText: '{"tier":"primary","reason":"needs deeper context"}',
      }),
    });
    expect(validPrimary.tier).toBe("primary");
    expect(validPrimary.source).toBe("classifier");

    const secretInError = `sk-ant-api03-${"E".repeat(32)}`;
    const faultCases: Array<{
      label: string;
      callClassifier: NonNullable<Parameters<typeof evaluateRouteDecision>[0]["callClassifier"]>;
    }> = [
      {
        label: "classifier timeout error",
        callClassifier: async () => ({ ok: false, error: `timeout auth=${secretInError}` }),
      },
      {
        label: "classifier thrown rejection",
        callClassifier: async () => {
          throw new Error(`HTTP 500 key=${secretInError}`);
        },
      },
      {
        label: "truncated non-JSON response",
        callClassifier: async () => ({ ok: true, rawText: '{"tier":"econ' }),
      },
      {
        label: "unknown tier value",
        callClassifier: async () => ({ ok: true, rawText: '{"tier":"super","reason":"unknown"}' }),
      },
    ];

    for (const tc of faultCases) {
      const result = await evaluateRouteDecision({
        route,
        reason: "user",
        messages: simplePrompt,
        now: 8_010,
        callClassifier: tc.callClassifier,
      });

      expect(result.source, tc.label).toBe("heuristic");
      expect(result.tier, tc.label).toBe("economy");
      expect(result.reasonText, tc.label).not.toContain(secretInError);
      expect(result.nextState?.lastReason ?? "", tc.label).not.toContain(secretInError);
    }
  });
});

describe("routing branch state helpers and history cap", () => {
  it("reads the latest valid branch state for the matching provider and route id across branch replay", () => {
    const olderState = makeBranchState({
      tier: "economy",
      modelRef: "openai/gpt-4.1-mini",
      thinkingLevel: "low",
      pin: "auto",
      lastReason: "first decision",
    });
    const newerState = makeBranchState({
      tier: "primary",
      modelRef: "openai/gpt-4.1",
      thinkingLevel: "high",
      pin: "primary",
      lastReason: "pinned primary",
      lastSource: "pin",
    });
    const otherRouteState = makeBranchState({
      tier: "economy",
      modelRef: "anthropic/claude-sonnet-4-6",
      thinkingLevel: "low",
      pin: "economy",
      lastReason: "other route",
    });

    expect(isTeaRouteBranchState(newerState)).toBe(true);
    expect(isTeaRouteBranchState({ tier: "invalid", pin: "auto" })).toBe(false);
    expect(isTeaRouteBranchState(null)).toBe(false);

    const branchEntries: RouteBranchEntryLike[] = [
      { type: "custom", customType: "unrelated-entry", data: { foo: 1 } },
      {
        type: "custom",
        customType: VIRTUAL_MODEL_STATE_ENTRY,
        data: { provider: "tea", modelId: "auto", state: olderState },
      },
      {
        type: "custom",
        customType: VIRTUAL_MODEL_STATE_ENTRY,
        data: { provider: "tea", modelId: "other-route", state: otherRouteState },
      },
      {
        type: "custom",
        customType: VIRTUAL_MODEL_STATE_ENTRY,
        data: { provider: "tea", modelId: "auto", state: newerState },
      },
      {
        type: "custom",
        customType: VIRTUAL_MODEL_STATE_ENTRY,
        data: { provider: "tea", modelId: "auto", state: { broken: true } },
      },
    ];

    expect(readLatestRouteBranchState(branchEntries, "tea", "auto")).toEqual(newerState);
    expect(readLatestRouteBranchState(branchEntries.slice(0, 2), "tea", "auto")).toEqual(olderState);
    expect(readLatestRouteBranchState(branchEntries, "tea", "missing-route")).toBeUndefined();
  });

  it("updates pin state and preserves while capping history at MAX_ROUTE_HISTORY", () => {
    const route = makeCrossModelRoute();
    const initialHistory: RouteDecisionRecord[] = Array.from({ length: MAX_ROUTE_HISTORY + 5 }, (_, idx) => ({
      ts: 10_000 + idx,
      reason: "user",
      tier: idx % 2 === 0 ? "economy" : "primary",
      modelRef: idx % 2 === 0 ? route.economy.model : route.primary.model,
      thinkingLevel: idx % 2 === 0 ? "low" : "high",
      source: "heuristic",
      detail: `decision-${idx}`,
    }));

    const prev = makeBranchState({
      tier: "economy",
      modelRef: route.economy.model,
      thinkingLevel: "low",
      pin: "auto",
      history: initialHistory,
    });

    const pinned = createPinnedRouteBranchState(prev, "primary", route, 20_000);
    expect(pinned.pin).toBe("primary");
    expect(pinned.history.length).toBeLessThanOrEqual(MAX_ROUTE_HISTORY);
    expect(pinned.history.length).toBeGreaterThan(0);
    expect(pinned.history[pinned.history.length - 1]?.detail).not.toBe("decision-0");

    const freshPinned = createPinnedRouteBranchState(undefined, "economy", route, 20_001);
    expect(freshPinned.pin).toBe("economy");
    expect(freshPinned.tier).toBe("economy");
    expect(freshPinned.modelRef).toBe(route.economy.model);
    expect(freshPinned.thinkingLevel).toBe("low");
    expect(freshPinned.history.length).toBeLessThanOrEqual(MAX_ROUTE_HISTORY);
  });
});

describe("routing session stats and explain formatting", () => {
  it("aggregates turns, tokens, and actual cost per physical model and computes estimated primary-only savings", () => {
    const route = makeCrossModelRoute();
    const entries: RouteBranchEntryLike[] = [
      makeMessageEntry(makeUserMessage("q1")),
      makeAssistantUsageEntry({
        provider: "openai",
        model: "gpt-4.1-mini",
        input: 100_000,
        output: 10_000,
        cacheRead: 50_000,
        cacheWrite: 0,
        costTotal: 0.05,
      }),
      makeMessageEntry(makeUserMessage("q2")),
      makeAssistantUsageEntry({
        provider: "openai",
        model: "gpt-4.1-mini",
        input: 50_000,
        output: 5_000,
        cacheRead: 0,
        cacheWrite: 0,
        costTotal: 0.02,
      }),
      makeMessageEntry(makeUserMessage("q3")),
      makeAssistantUsageEntry({
        provider: "openai",
        model: "gpt-4.1",
        input: 50_000,
        output: 10_000,
        cacheRead: 0,
        cacheWrite: 0,
        costTotal: 0.30,
      }),
    ];

    const branchState = makeBranchState({
      tier: "primary",
      modelRef: route.primary.model,
      thinkingLevel: "high",
      pin: "auto",
    });

    const stats = computeRouteSessionStats({
      entries,
      route,
      branchState,
      getModelCost: (modelRef) =>
        modelRef === route.primary.model
          ? { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }
          : { input: 0.4, output: 1.6, cacheRead: 0.1, cacheWrite: 0.4 },
    });

    // Primary-only cost:
    // total input = 200_000 * 3 / 1e6 = 0.60
    // total output = 25_000 * 15 / 1e6 = 0.375
    // total cacheRead = 50_000 * 0.3 / 1e6 = 0.015
    // estimatedPrimaryOnlyCost = 0.99, totalCost = 0.37, estimatedSavings = 0.62
    expect(stats.routeId).toBe("auto");
    expect(stats.totalTurns).toBe(3);
    expect(stats.totalCost).toBeCloseTo(0.37, 6);
    expect(stats.savingsStatus).toBe("estimated");
    expect(stats.estimatedPrimaryOnlyCost).toBeCloseTo(0.99, 6);
    expect(stats.estimatedSavings).toBeCloseTo(0.62, 6);
    expect(stats.pin).toBe("auto");
    expect(stats.currentTier).toBe("primary");
    expect(stats.currentModelRef).toBe(route.primary.model);
    expect(stats.currentThinkingLevel).toBe("high");

    const ecoBreakdown = stats.byModel.find((m) => m.modelRef === "openai/gpt-4.1-mini");
    expect(ecoBreakdown).toEqual({
      modelRef: "openai/gpt-4.1-mini",
      turns: 2,
      inputTokens: 150_000,
      outputTokens: 15_000,
      cacheReadTokens: 50_000,
      cacheWriteTokens: 0,
      cost: expect.closeTo(0.07, 6),
    });

    const priBreakdown = stats.byModel.find((m) => m.modelRef === "openai/gpt-4.1");
    expect(priBreakdown).toEqual({
      modelRef: "openai/gpt-4.1",
      turns: 1,
      inputTokens: 50_000,
      outputTokens: 10_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cost: expect.closeTo(0.30, 6),
    });
  });

  it("marks savingsStatus as unknown with null estimates when primary pricing is unavailable", () => {
    const route = makeCrossModelRoute();
    const entries: RouteBranchEntryLike[] = [
      makeAssistantUsageEntry({
        provider: "openai",
        model: "gpt-4.1-mini",
        input: 50_000,
        output: 5_000,
        costTotal: 0.03,
      }),
    ];

    const stats = computeRouteSessionStats({
      entries,
      route,
      branchState: makeBranchState(),
      getModelCost: () => undefined,
    });

    expect(stats.totalTurns).toBe(1);
    expect(stats.totalCost).toBeCloseTo(0.03, 6);
    expect(stats.savingsStatus).toBe("unknown");
    expect(stats.estimatedPrimaryOnlyCost).toBeNull();
    expect(stats.estimatedSavings).toBeNull();

    const rendered = formatRouteStatusText(stats, route);
    expect(rendered.toLowerCase()).toContain("unknown");
  });

  it("sanitizes terminal control characters in /route status and /route explain output", () => {
    const route = makeCrossModelRoute({
      name: "Auto\x1b[31mDanger\x1b[0m\x07",
    });
    const dirtyReason = "\x1b]8;;https://evil.example\x07click\x1b\\reason\r\x1b[31mred\x1b[0m";
    const branchState = makeBranchState({
      tier: "primary",
      modelRef: route.primary.model,
      thinkingLevel: "high",
      pin: "primary",
      lastReason: dirtyReason,
      lastSource: "classifier",
      history: [
        {
          ts: 30_000,
          reason: "user",
          tier: "primary",
          modelRef: route.primary.model,
          thinkingLevel: "high",
          source: "classifier",
          detail: dirtyReason,
        },
      ],
    });

    const stats = computeRouteSessionStats({
      entries: [
        makeAssistantUsageEntry({
          provider: "openai",
          model: "gpt-4.1",
          input: 10_000,
          output: 2_000,
          costTotal: 0.06,
        }),
      ],
      route,
      branchState,
      getModelCost: () => ({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }),
    });

    const statusText = formatRouteStatusText(stats, route);
    expect(statusText).toContain("auto");
    expect(statusText).toContain("openai/gpt-4.1");
    expect(statusText).toContain("primary");
    expect(CONTROL_CHAR_EXCEPT_NEWLINE_RE.test(statusText)).toBe(false);

    const explainText = formatRouteExplainText(route, branchState);
    expect(explainText).toContain("auto");
    expect(explainText).toContain("classifier");
    expect(explainText).toContain("openai/gpt-4.1");
    expect(CONTROL_CHAR_EXCEPT_NEWLINE_RE.test(explainText)).toBe(false);

    const emptyExplain = formatRouteExplainText(route, undefined);
    expect(emptyExplain.length).toBeGreaterThan(0);
    expect(CONTROL_CHAR_EXCEPT_NEWLINE_RE.test(emptyExplain)).toBe(false);
  });

  it("rethrows caller AbortError instead of falling back when signal aborts during classifier", async () => {
    const route = makeCrossModelRoute({
      classifier: { model: "openai/gpt-4.1-mini", timeoutMs: 2_000 },
    });
    const ac = new AbortController();
    const callClassifier = vi.fn(async () => {
      ac.abort();
      return { ok: false as const, error: "aborted" };
    });

    await expect(
      evaluateRouteDecision({
        route,
        reason: "user",
        messages: [makeUserMessage("Compare these two approaches for the helper")],
        signal: ac.signal,
        callClassifier,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(callClassifier).toHaveBeenCalledTimes(1);
  });

  it("canonicalizes bare model IDs and mixed-case provider/id refs across cooldown redirects, retry escalation, and /route status", async () => {
    const bareRoute: RouteDefinitionConfig = {
      id: "bare-ha",
      name: "Bare HA Route",
      economy: { model: "gpt-4.1-mini", effort: "low" },
      primary: { model: "Claude-Sonnet-4-6", effort: "high" },
      fallback: ["gpt-5", "Google/Gemini-2.5-Pro"],
      primarySkills: [],
      primaryPatterns: [],
    };
    const tracker = new RouteModelHealthTracker();
    const t0 = 100_000;

    // Runtime events always emit canonical provider/id
    tracker.recordFailure("anthropic/claude-sonnet-4-6", { stopReason: "error", errorMessage: "429 rate_limit_error" }, t0);
    tracker.recordFailure("openai/gpt-5", { stopReason: "error", errorMessage: "503 overloaded" }, t0);

    // 1. User request targeting cooling bare primary must redirect to healthy fallback[1]
    const redirected = await evaluateRouteDecision({
      route: bareRoute,
      reason: "user",
      messages: [makeUserMessage("Refactor the config parser module")],
      healthTracker: tracker,
      now: t0 + 1_000,
    });
    expect(redirected.tier).toBe("fallback");
    expect(redirected.fallbackIndex).toBe(1);
    expect(redirected.modelRef).toBe("Google/Gemini-2.5-Pro");

    // 2. Retry after fallback[0] (canonical openai/gpt-5) must advance to fallback[1], NOT loop on fallback[0]
    const retried = await evaluateRouteDecision({
      route: bareRoute,
      reason: "retry",
      failed: { modelRef: "openai/gpt-5", thinkingLevel: "high", stopReason: "error", errorMessage: "503 overloaded" },
      healthTracker: tracker,
      now: t0 + 2_000,
    });
    expect(retried.tier).toBe("fallback");
    expect(retried.fallbackIndex).toBe(1);
    expect(retried.modelRef).toBe("Google/Gemini-2.5-Pro");

    // 3. Case-mismatched recordSuccess clears cooldown
    tracker.recordFailure("google/gemini-2.5-pro", { stopReason: "error", errorMessage: "503 overloaded" }, t0 + 2_500);
    expect(tracker.isCooling("Google/Gemini-2.5-Pro", t0 + 2_600)).toBe(true);
    tracker.recordSuccess("Google/Gemini-2.5-Pro");
    expect(tracker.isCooling("google/gemini-2.5-pro", t0 + 2_600)).toBe(false);

    // 4. Stats attribution and Cooling: status line match canonical session messages against bare/mixed-case route targets
    const stats = computeRouteSessionStats({
      entries: [
        makeAssistantUsageEntry({ provider: "openai", model: "gpt-4.1-mini", input: 10_000, output: 2_000, costTotal: 0.01 }),
        makeAssistantUsageEntry({ provider: "anthropic", model: "claude-sonnet-4-6", input: 10_000, output: 2_000, costTotal: 0.06 }),
      ],
      route: bareRoute,
      getModelCost: () => ({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }),
    });
    expect(stats.attributableTurns).toBe(2);
    expect(stats.savingsStatus).toBe("estimated");
    const statusText = formatRouteStatusText(stats, bareRoute, tracker.listCooling(t0 + 2_600));
    expect(statusText).toContain("Cooling:");
    expect(statusText).toContain("anthropic/claude-sonnet-4-6");

    // 5. End-to-end router extension canonicalizes route targets via registry during route() and /route status
    const teaHome = mkdtempSync(join(tmpdir(), "tea-rt-canon-"));
    try {
      writeFileSync(
        join(teaHome, "tea.config.json"),
        JSON.stringify({ routing: { routes: [bareRoute] } }),
        "utf8",
      );
      const env = { ...process.env, TEA_HOME: teaHome };
      const registeredRoutes = new Map<string, { route: (req: unknown, ctx: unknown) => Promise<unknown> }>();
      const handlers = new Map<string, Array<(e: unknown, ctx: unknown) => unknown>>();
      let routeCmdHandler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
      const notifications: string[] = [];
      const models = [
        { provider: "openai", id: "gpt-4.1-mini", api: "openai-responses", reasoning: false, cost: { input: 0.5, output: 1.5, cacheRead: 0, cacheWrite: 0 } },
        { provider: "anthropic", id: "claude-sonnet-4-6", api: "anthropic-messages", reasoning: true, cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } },
        { provider: "openai", id: "gpt-5", api: "openai-responses", reasoning: true, cost: { input: 5, output: 15, cacheRead: 0, cacheWrite: 0 } },
        { provider: "google", id: "gemini-2.5-pro", api: "google-gemini", reasoning: true, cost: { input: 2, output: 10, cacheRead: 0, cacheWrite: 0 } },
      ];
      const pi = {
        registerVirtualModel(def: { id: string; route: (req: unknown, ctx: unknown) => Promise<unknown> }) {
          registeredRoutes.set(def.id, def);
        },
        unregisterVirtualModel() {},
        registerCommand(_name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) {
          routeCmdHandler = def.handler;
        },
        on(event: string, fn: (e: unknown, ctx: unknown) => unknown) {
          const list = handlers.get(event) ?? [];
          list.push(fn);
          handlers.set(event, list);
        },
        appendEntry() {},
        events: { emit() {} },
      };
      registerRouterExtension(pi as never, env);
      const virtualModel = { provider: "tea", id: "bare-ha", api: "pi-virtual", reasoning: false };
      const ctx = {
        cwd: teaHome,
        model: virtualModel,
        modelRegistry: {
          getAll: () => models,
          hasConfiguredAuth: () => true,
        },
        sessionManager: {
          getBranch: () => [
            makeAssistantUsageEntry({ provider: "openai", model: "gpt-4.1-mini", input: 10_000, output: 2_000, costTotal: 0.01 }),
          ],
          getEntries: () => [
            makeAssistantUsageEntry({ provider: "openai", model: "gpt-4.1-mini", input: 10_000, output: 2_000, costTotal: 0.01 }),
          ],
        },
        ui: { notify: (msg: string) => notifications.push(msg) },
      };
      // Simulate unretried 429 on canonical primary anthropic/claude-sonnet-4-6
      for (const fn of handlers.get("message_end") ?? []) {
        fn({ message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-4-6", stopReason: "error", errorMessage: "429 rate_limit_error" } }, ctx);
      }
      for (const fn of handlers.get("agent_settled") ?? []) fn({}, ctx);

      const routed = (await registeredRoutes.get("bare-ha")!.route(
        { reason: "user", messages: [makeUserMessage("Refactor the router module")] },
        ctx,
      )) as { model: { provider: string; id: string }; state?: { modelRef?: string; tier?: string } };
      expect(`${routed.model.provider}/${routed.model.id}`).toBe("openai/gpt-5");
      expect(routed.state?.tier).toBe("fallback");
      expect(routed.state?.modelRef).toBe("openai/gpt-5");

      await routeCmdHandler!("status", ctx);
      const lastNotice = notifications.at(-1) ?? "";
      expect(lastNotice).toContain("Cooling: anthropic/claude-sonnet-4-6");
      expect(lastNotice).toContain("1 attributable turn(s)");
    } finally {
      rmSync(teaHome, { recursive: true, force: true });
    }
  });
});
