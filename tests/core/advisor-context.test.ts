import { describe, expect, it } from "vitest";
import {
  type AdvisorContextEntryLike,
  buildAdvisorSystemPrompt,
  buildAdvisorUserPrompt,
  computeEffectiveAdvisorBudget,
  packAdvisorContext,
} from "../../src/core/config/advisor/context.js";

function makeTurnEntries(index: number, opts?: { toolOutput?: string; isError?: boolean; userText?: string }): AdvisorContextEntryLike[] {
  return [
    {
      id: `u-${index}`,
      type: "message",
      message: {
        role: "user",
        content: opts?.userText ?? `Turn ${index}: implement feature slice ${index} and verify invariants`,
      },
    },
    {
      id: `a-${index}`,
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: `Working on slice ${index} now.` },
          {
            type: "toolCall",
            id: `tc-${index}`,
            name: opts?.isError ? "bash" : "edit",
            arguments: opts?.isError
              ? { command: `pnpm test -- slice-${index}` }
              : { path: `src/slice-${index}.ts` },
          },
        ],
      },
    },
    {
      id: `tr-${index}`,
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: `tc-${index}`,
        toolName: opts?.isError ? "bash" : "edit",
        isError: Boolean(opts?.isError),
        content: opts?.toolOutput ?? `Tool result for slice ${index}`,
      },
    },
  ];
}

describe("advisor context packing & secret hygiene", () => {
  it("clamps budget to advisor model contextWindow when smaller than configured budget", () => {
    expect(computeEffectiveAdvisorBudget(120_000, 16_000)).toBe(Math.floor(16_000 * 0.55 * 3.5));
    expect(computeEffectiveAdvisorBudget(48_000, 200_000)).toBe(48_000);
  });

  it("redacts high-confidence secrets BEFORE head+tail truncation so boundary prefixes never leak", () => {
    const secret = `sk-${"A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0"}`;
    const prefix = "x".repeat(580);
    const suffix = "y".repeat(2_000);
    const entries: AdvisorContextEntryLike[] = [
      ...makeTurnEntries(1, {
        toolOutput: `${prefix} ${secret} ${suffix}`,
      }),
    ];

    const packed = packAdvisorContext({
      entries,
      request: { question: "Check why auth failed", relevantContext: `token=${secret}` },
      maxContextChars: 12_000,
    });
    const prompt = buildAdvisorUserPrompt(packed);

    expect(packed.redactedSecretsCount).toBeGreaterThanOrEqual(2);
    expect(prompt).not.toContain(secret.slice(0, 14));
    expect(prompt).toContain("[REDACTED");
  });

  it("strips <skill> bodies, <tea-runaway-hint>, internal custom messages, and extracts prior advisor notes", () => {
    const entries: AdvisorContextEntryLike[] = [
      {
        id: "cm-1",
        type: "custom_message",
        customType: "tea-plan-notice",
        content: "INTERNAL_PLAN_CONTROL_NOISE",
      },
      {
        id: "cm-2",
        type: "custom_message",
        customType: "tea-advisor-manual",
        content: "Earlier manual advisor takeaway: avoid introducing a second lock primitive.",
      },
      {
        id: "u-1",
        type: "message",
        message: {
          role: "user",
          content:
            '<skill name="demo">HUGE_SKILL_BODY_SHOULD_NOT_APPEAR</skill>\nRefactor config merge safely\n<tea-runaway-hint>NOISE_HINT</tea-runaway-hint>',
        },
      },
      {
        id: "tr-adv",
        type: "message",
        message: {
          role: "toolResult",
          toolName: "advisor",
          isError: false,
          content: "Prior autonomous advisor note: keep Layer 4 monotonic.",
        },
      },
    ];

    const packed = packAdvisorContext({
      entries,
      request: { question: "Should we split merge helpers?", situation: "architecture" },
    });
    const prompt = buildAdvisorUserPrompt(packed);

    expect(prompt).not.toContain("INTERNAL_PLAN_CONTROL_NOISE");
    expect(prompt).not.toContain("HUGE_SKILL_BODY_SHOULD_NOT_APPEAR");
    expect(prompt).not.toContain("NOISE_HINT");
    expect(prompt).toContain("Refactor config merge safely");
    expect(prompt).toContain("<prior_advisor_notes>");
    expect(prompt).toContain("avoid introducing a second lock primitive");
    expect(prompt).toContain("keep Layer 4 monotonic");
    expect(buildAdvisorSystemPrompt("architecture")).toContain("module boundaries");
  });

  it("gives error toolResults higher retention weight than normal toolResults", () => {
    const normalPayload = `NORMAL_START_${"n".repeat(2_500)}_NORMAL_END`;
    const errorPayload = `ERROR_START_${"e".repeat(2_500)}_ERROR_END`;
    const entries: AdvisorContextEntryLike[] = [
      ...makeTurnEntries(1, { toolOutput: normalPayload, isError: false }),
      ...makeTurnEntries(2, { toolOutput: errorPayload, isError: true }),
    ];

    const packed = packAdvisorContext({
      entries,
      request: { question: "Why did slice 2 fail?", situation: "stuck" },
      maxContextChars: 16_000,
    });

    expect(packed.recentTranscript).toContain("ToolError[bash]");
    expect(packed.recentTranscript).toContain("ERROR_START_");
    expect(packed.recentTranscript).toContain("_ERROR_END");
    // Normal tool output is truncated at ~1200 chars while error output keeps up to ~3200 chars
    expect(packed.recentTranscript).toContain("...[truncated]...");
    expect(packed.recentTranscript).toContain(errorPayload);
  });

  it("builds deterministic earlier-turn digest and emits summaryRequest when history overflows budget", () => {
    const entries: AdvisorContextEntryLike[] = [];
    for (let i = 1; i <= 10; i += 1) {
      entries.push(
        ...makeTurnEntries(i, {
          userText: `Turn ${i}: investigate subsystem ${i} ${"detail ".repeat(80)}`,
          toolOutput: `Output ${i} ${"line ".repeat(180)}`,
          isError: i === 2,
        }),
      );
    }

    const packed = packAdvisorContext({
      entries,
      request: { question: "What architectural pattern fits best?", situation: "tradeoff" },
      sessionState: { cwd: "/repo", mainModelRef: "openai/gpt-5-mini", planPhase: "planning", readonlyMode: true },
      maxContextChars: 6_000,
    });

    expect(packed.earlierTurnCount).toBeGreaterThanOrEqual(2);
    expect(packed.recentTurnCount).toBeGreaterThanOrEqual(1);
    expect(packed.taskGoal).toContain("Turn 1:");
    expect(packed.earlierDigest).toContain("Turn 2:");
    expect(packed.earlierDigest).toContain("errors=[bash]");
    expect(packed.summaryRequest).toBeDefined();
    expect(packed.summaryRequest!.earlierTurnCount).toBe(packed.earlierTurnCount);

    const withOverride = buildAdvisorUserPrompt(packed, "- Earlier turns established a failing test in slice 2.");
    expect(withOverride).toContain("<earlier_context_summary");
    expect(withOverride).toContain("failing test in slice 2");
  });

  it("preserves redacted compaction and branch_summary entries and keeps minimum-budget packing bounded", () => {
    const secret = `sk-${"Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2H1g0"}`;
    const entries: AdvisorContextEntryLike[] = [
      {
        id: "cmp-1",
        type: "compaction",
        summary: `Earlier compacted work fixed lock races with token ${secret}.`,
      },
      {
        id: "bs-1",
        type: "branch_summary",
        summary: "Branched from experiment-A after reverting schema change.",
      },
      ...makeTurnEntries(1, { userText: "Continue after compaction" }),
    ];

    const packed = packAdvisorContext({
      entries,
      request: {
        question: `Review post-compaction plan ${"q".repeat(3_000)}`,
        relevantContext: `ctx ${"c".repeat(4_000)}`,
      },
      sessionState: {
        cwd: "/repo",
        lastInvokedSkills: [`skill-a\u001b[31m`, `tok=${secret}`],
      },
      maxContextChars: 4_000,
    });
    const prompt = buildAdvisorUserPrompt(packed);

    expect(prompt).toContain("<compacted_history>");
    expect(prompt).toContain("Earlier compacted work fixed lock races");
    expect(prompt).toContain("Branched from experiment-A");
    expect(prompt).not.toContain(secret.slice(0, 14));
    expect(prompt).not.toContain("\u001b[");
    expect(packed.packedChars).toBeLessThanOrEqual(4_800);
  });

  it("extracts codemode nestedCalls, preserves literal <skill> tags in user questions, and unwraps leading skill blocks", () => {
    const entries: AdvisorContextEntryLike[] = [
      {
        id: "u-skill",
        type: "message",
        message: {
          role: "user",
          content: '<skill name="review-code" location="/tmp/SKILL.md">\nBODY_SHOULD_BE_STRIPPED\nWith inner </skill> mention inside body\n</skill>\n\nAudit <skill> parser edge case',
        },
      },
      {
        id: "a-cm",
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "tc-cm", name: "codemode", arguments: { code: "runBatch()" } },
          ],
        },
      },
      {
        id: "tr-cm",
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "tc-cm",
          toolName: "codemode",
          isError: true,
          nestedCalls: {
            calls: [
              { id: "nc-1", name: "read", arguments: { path: "src/nested-alpha.ts" }, status: "done" },
              { id: "nc-2", name: "edit", arguments: { path: "src/nested-beta.ts" }, status: "error", error: "patch mismatch" },
            ],
          },
          content: "TypeError in edit",
        },
      },
    ];

    const packed = packAdvisorContext({
      entries,
      request: {
        question: "Why does <skill> parsing fail on nested <skill> examples?",
        relevantContext: "Sample: <skill name=\"x\">demo</skill>",
      },
      maxContextChars: 12_000,
    });
    const prompt = buildAdvisorUserPrompt(packed);

    expect(prompt).not.toContain("BODY_SHOULD_BE_STRIPPED");
    expect(prompt).not.toContain("With inner </skill> mention inside body");
    expect(prompt).toContain("Audit <skill> parser edge case");
    expect(prompt).toContain("Why does <skill> parsing fail on nested <skill> examples?");
    expect(prompt).toContain("Sample: <skill name=\"x\">demo</skill>");
    expect(prompt).toContain('ToolCall read(path="src/nested-alpha.ts")');
    expect(prompt).toContain('ToolCall edit(path="src/nested-beta.ts")');
    expect(prompt).toContain("ToolError[edit]:\npatch mismatch");
  });
});
