import { describe, expect, it } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  alignRowWithDroppableHint,
  formatRelativeAge,
  formatSubagentDuration,
  formatSubagentStatusMeta,
  makeCachedLinesComponent,
  makeLinesComponent,
  renderActiveSubagentsWidgetLines,
  renderParallelCallLines,
  renderParallelResultLines,
  renderSubagentCallLines,
  renderSubagentResultLines,
  runSubagent,
} from "../../src/index.js";
import {
  clipRedactedPreview,
  clipRedactedTailPreview,
  resolveSubagentSegmentOutcome,
  sanitizeRedactedMultilineText,
} from "../../src/core/subagent-activity.js";
import type { FooterThemeAdapter } from "../../src/core/tui-footer.js";
import {
  BG_SUBAGENT_RESULT_MESSAGE_TYPE,
  registerBackgroundSubagentRenderer,
} from "../../src/extensions/subagent/background-manager.js";

const PLAIN_THEME: FooterThemeAdapter = {
  fg: (_color, text) => text,
  bold: (text) => text,
};

describe("S1 subagent public facade and shared primitive characterization", () => {
  it("preserves public root package exports for subagent renderers and compatibility helpers", () => {
    expect(alignRowWithDroppableHint("left", "hint", 20)).toBe("left            hint");
    expect(alignRowWithDroppableHint("very-long-left-text", "hint", 10)).toHaveLength(10);
    expect(formatSubagentDuration(1250)).toBe("1.3s");
    expect(formatRelativeAge(1000, 12_000)).toBe("11s ago");
    expect(formatSubagentStatusMeta("completed")).toEqual({ label: "done", color: "success" });

    expect(renderSubagentCallLines({ agent: "review", prompt: "audit" }, 60, PLAIN_THEME)[0]).toContain("Running @review");
    expect(
      renderSubagentResultLines(
        { content: [{ type: "text", text: "fallback text" }] },
        { expanded: false, isPartial: false },
        60,
        PLAIN_THEME,
      )[0],
    ).toContain("fallback text");
    expect(renderParallelCallLines({ tasks: [{ id: "a" }] }, 60, PLAIN_THEME)[0]).toContain("Running 1 agent");
    expect(
      renderParallelResultLines(
        { content: [{ type: "text", text: "parallel fallback" }] },
        { expanded: false, isPartial: false },
        60,
        PLAIN_THEME,
      )[0],
    ).toContain("parallel fallback");
    expect(
      renderActiveSubagentsWidgetLines(
        [{ id: "r1", role: "review", detail: "reading", startedAt: 1000 }],
        60,
        PLAIN_THEME,
        () => 3000,
      )[0],
    ).toContain("Agent(review)");
  });

  it("locks makeLinesComponent and makeCachedLinesComponent caching and invalidation behavior", () => {
    let rawCalls = 0;
    const plain = makeLinesComponent((w) => {
      rawCalls += 1;
      return [`w=${w}`];
    });
    expect(plain.render(40)).toEqual(["w=40"]);
    expect(plain.render(40)).toEqual(["w=40"]);
    expect(rawCalls).toBe(2);

    let cachedCalls = 0;
    let key = "v1";
    let invalidated = 0;
    const cached = makeCachedLinesComponent(
      (w) => {
        cachedCalls += 1;
        return [`w=${w}:${key}`];
      },
      () => key,
      () => {
        invalidated += 1;
      },
    );
    expect(cached.render(50)).toEqual(["w=50:v1"]);
    expect(cached.render(50)).toEqual(["w=50:v1"]);
    expect(cachedCalls).toBe(1);

    // Width change invalidates cache
    expect(cached.render(60)).toEqual(["w=60:v1"]);
    expect(cachedCalls).toBe(2);

    // Key change invalidates cache
    key = "v2";
    expect(cached.render(60)).toEqual(["w=60:v2"]);
    expect(cachedCalls).toBe(3);

    // Explicit invalidate clears cache and fires callback
    cached.invalidate();
    expect(invalidated).toBe(1);
    expect(cached.render(60)).toEqual(["w=60:v2"]);
    expect(cachedCalls).toBe(4);
  });

  it("locks clipRedactedPreview, clipRedactedTailPreview, and sanitizeRedactedMultilineText edge cases", () => {
    const fakeSecret = ["ghp_", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"].join("");
    expect(clipRedactedPreview("  hello\n\tworld  ", 20)).toBe("hello world");
    expect(clipRedactedPreview("abcdefghijklmno", 10)).toBe("abcdefg...");
    expect(clipRedactedPreview(`token=${fakeSecret}`, 80)).toBe("[redacted secret]");
    // Must scan/redact BEFORE truncating when a secret straddles or exceeds maxChars (REVIEW.md Pitfall #10)
    expect(clipRedactedPreview(`prefix token=${fakeSecret} suffix`, 20)).toBe("[redacted secret]");
    expect(clipRedactedPreview("\x1b]52;c;YWJj\x07\u202eclean", 40)).toBe("clean");

    expect(clipRedactedTailPreview("abcdefghijklmno", 10)).toBe("...ijklmno");
    expect(clipRedactedTailPreview(`token=${fakeSecret}`, 80)).toBe("[redacted secret]");
    expect(clipRedactedTailPreview(`prefix token=${fakeSecret} suffix`, 20)).toBe("[redacted secret]");
    expect(clipRedactedTailPreview("   ", 10)).toBe("");

    const multiline = sanitizeRedactedMultilineText(`line1\tcol\nsecret=${fakeSecret}\n\x1b[31mred\x1b[0m`);
    expect(multiline).toContain("line1 col");
    expect(multiline).not.toContain(fakeSecret);
    expect(multiline).not.toContain("\x1b[31m");
  });

  it("locks resolveSubagentSegmentOutcome across missing messages, assistant error downgrade, and seeded slice", () => {
    expect(
      resolveSubagentSegmentOutcome({
        rawStatus: "error",
        sessionMessages: undefined,
        seededMessageCount: 0,
        err: new Error("boom"),
      }),
    ).toEqual({ status: "error", summary: "", error: "boom" });

    const seededMessages = [
      { role: "user", content: "old prompt" },
      { role: "assistant", content: [{ type: "text", text: "old summary" }], stopReason: "stop" },
      { role: "user", content: "new prompt" },
      { role: "assistant", content: [], stopReason: "error", errorMessage: "rate limited" },
    ];
    const downgraded = resolveSubagentSegmentOutcome({
      rawStatus: "completed",
      sessionMessages: seededMessages,
      seededMessageCount: 2,
      err: undefined,
    });
    expect(downgraded.status).toBe("error");
    expect(downgraded.summary).toBe("");
    expect(downgraded.error).toBe("rate limited");
    expect(downgraded.messages).toHaveLength(2);
  });

  it("locks S8 pre-aborted runSubagent fast path and batched background subagent message renderer", async () => {
    const controller = new AbortController();
    controller.abort();
    const aborted = await runSubagent({
      prompt: "noop",
      cwd: process.cwd(),
      agentDir: process.cwd(),
      signal: controller.signal,
    });
    expect(aborted.status).toBe("aborted");
    expect(aborted.turnsUsed).toBe(0);
    expect(aborted.mutated).toBe(false);

    let registeredType: string | undefined;
    let rendererFn:
      | ((msg: { content: string; details?: unknown }, opts: { expanded: boolean }, theme: FooterThemeAdapter) => {
          render(width: number): string[];
        })
      | undefined;
    const pi = {
      registerMessageRenderer(type: string, fn: typeof rendererFn) {
        registeredType = type;
        rendererFn = fn;
      },
    } as unknown as ExtensionAPI;

    registerBackgroundSubagentRenderer(pi);
    expect(registeredType).toBe(BG_SUBAGENT_RESULT_MESSAGE_TYPE);
    expect(rendererFn).toBeTypeOf("function");

    const singleComp = rendererFn!(
      { content: "single bg summary", details: { status: "completed", agent: "reviewer" } },
      { expanded: false },
      PLAIN_THEME,
    );
    expect(singleComp.render(80).join("\n")).toContain("single bg summary");

    const batchComp = rendererFn!(
      {
        content: "combined",
        details: {
          batch: true,
          count: 2,
          items: [
            { bgId: "sa-1", content: "first bg done", result: { status: "completed", agent: "a1" } },
            { bgId: "sa-2", content: "second bg done", result: { status: "completed", agent: "a2" } },
          ],
        },
      },
      { expanded: false },
      PLAIN_THEME,
    );
    const renderedBatch = batchComp.render(80).join("\n");
    expect(renderedBatch).toContain("first bg done");
    expect(renderedBatch).toContain("second bg done");
  });
});
