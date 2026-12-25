import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyActiveWorkAnchor,
  extractBranchActiveWorkSnapshot,
  findMissingHardFactLines,
} from "../../src/core/config/compaction/active-work.js";
import {
  buildPostCompactionResumeHint,
  computeHandleShape,
  extractStandingConstraints,
  isHandleRetiredInSummary,
} from "../../src/core/config/compaction/constraints.js";
import {
  isOutputLengthCutoffError,
  isPromptTooLongCompactionError,
  runCompactionWithProgressiveRetry,
  shrinkCompactionPreparation,
} from "../../src/core/config/compaction/retry-budget.js";
import { registerCompactionCacheExtension } from "../../src/extensions/session/compaction-cache-ext.js";

describe("compaction standing constraints, shape supersession, and resume hint", () => {
  it("extracts standing CN/EN rules, ignores questions, and redacts secrets before splitting", () => {
    const fakeSecret = ["ghp", "ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890"].join("_");
    const rules = extractStandingConstraints({
      messagesToSummarize: [
        {
          role: "user",
          content: [
            "Always run pnpm test before finishing.",
            "不要修改 third-party-projects 目录下的文件。",
            "Should we never touch legacy files?",
            `Always keep secret ${fakeSecret} safe.`,
          ].join("\n"),
        },
      ],
    });
    expect(rules).toContain("Always run pnpm test before finishing.");
    expect(rules).toContain("不要修改 third-party-projects 目录下的文件");
    expect(rules.some((r) => r.includes("Should we"))).toBe(false);
    expect(rules.some((r) => r.includes(fakeSecret) || r.includes("REDACTED"))).toBe(false);
  });

  it("supersedes stale prior hard facts by handle shape and drops Done-retired handles", () => {
    expect(computeHandleShape("v0.14.5")).toBe("v#.#.#");
    expect(computeHandleShape("PR#123")).toBe("PR##");
    expect(computeHandleShape("0f46965")).toBeUndefined(); // pure hex SHA must not collide

    expect(
      isHandleRetiredInSummary("### Done\n- Merged `feature/old-branch` and closed `PR#101`.\n", "feature/old-branch"),
    ).toBe(true);
    expect(
      isHandleRetiredInSummary("### Done\n- `PR#101` still pending review.\n", "PR#101"),
    ).toBe(false);

    const missing = findMissingHardFactLines({
      summaryBody: "Upgraded release to `v0.14.6`.\n",
      previousSummary: "### Done\n- Removed `legacy-worker`.\n",
      identifiers: [],
      priorHardFacts: [
        "- `v0.14.5` — old release tag",
        "- `legacy-worker` — old worker",
        "- `src/core/guardrails.ts` — still active file",
      ],
    });
    expect(missing).toEqual(["- `src/core/guardrails.ts` — still active file"]);
  });

  it("carries ## Constraints forward across compaction anchor rounds and builds resume hint", () => {
    const snap = extractBranchActiveWorkSnapshot(
      [
        {
          type: "custom",
          customType: "tea-todo-state",
          data: { tasks: [{ id: "t1", title: "Finish Slice C", status: "in_progress" }] },
        },
      ],
      undefined,
      {
        messagesToSummarize: [
          { role: "user", content: "Never patch upstream Pi packages." },
        ],
      },
    );
    const anchored = applyActiveWorkAnchor("Summary body.", { snapshot: snap, identifiers: [] });
    expect(anchored).toContain("- **Constraints:**");
    expect(anchored).toContain("Never patch upstream Pi packages.");

    // Re-extracting from prior anchored summary preserves constraints
    const nextSnap = extractBranchActiveWorkSnapshot([], anchored);
    expect(nextSnap.standingConstraints).toContain("Never patch upstream Pi packages.");

    const hint = buildPostCompactionResumeHint(snap);
    expect(hint).toContain("<system-reminder>");
    expect(hint).toContain("1 open todo(s)");
    expect(buildPostCompactionResumeHint({ openTodos: [] })).toBeUndefined();
  });
});

describe("compaction progressive retry budget", () => {
  it("shrinks messagesToSummarize and previousSummary on prompt-too-long and retries once on length cutoff", async () => {
    expect(isPromptTooLongCompactionError(new Error("400 context_length_exceeded"))).toBe(true);
    expect(isOutputLengthCutoffError(new Error("finish_reason: length"))).toBe(true);
    expect(
      isOutputLengthCutoffError(new Error("Compaction failed: generation hit the token cap and the summary is incomplete")),
    ).toBe(true);

    // P2-4: single oversized message and turnPrefixMessages shrink properly
    const singleOversized = shrinkCompactionPreparation({
      messagesToSummarize: [{ role: "user", content: "z".repeat(20_000) }],
    });
    expect(singleOversized).toBeDefined();
    expect(((singleOversized?.messagesToSummarize?.[0] as { content: string }).content.length)).toBeLessThan(20_000);

    const largeMsgs = Array.from({ length: 10 }, (_, i) => ({ role: "user", content: `m${i}-${"x".repeat(2500)}` }));
    const shrunk1 = shrinkCompactionPreparation({ messagesToSummarize: largeMsgs, previousSummary: "p".repeat(5000) });
    expect(shrunk1).toBeDefined();
    expect((shrunk1?.messagesToSummarize?.length ?? 99)).toBeLessThan(largeMsgs.length);

    let calls = 0;
    const result = await runCompactionWithProgressiveRetry({
      prep: { messagesToSummarize: largeMsgs, previousSummary: "p".repeat(5000) },
      customInstructions: "base",
      invoke: async (prep, instructions) => {
        calls += 1;
        if (calls === 1) throw new Error("prompt is too long: exceeds maximum context length");
        if (calls === 2) throw new Error("output truncated: finish_reason=length");
        expect(prep.messagesToSummarize?.length).toBeLessThan(largeMsgs.length);
        expect(instructions).toContain("strictly concise");
        return { summary: "ok summary" };
      },
    });
    expect(result.summary).toBe("ok summary");
    expect(calls).toBe(3);
  });
});

describe("compaction-cache-ext PM-469 abort guard and one-shot resumeHint", () => {
  it("never trips anti-thrash on pre-aborted signal and emits one-shot resumeHint cleared after assistant turn", async () => {
    const handlers = new Map<string, Array<(e: unknown, c: unknown) => unknown>>();
    const pi = {
      on: (event: string, fn: (e: unknown, c: unknown) => unknown) => {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      appendEntry: vi.fn(),
      getSettings: () => ({}),
    };
    const tmp = mkdtempSync(join(tmpdir(), "tea-comp-res-"));
    try {
      registerCompactionCacheExtension(pi as never, { TEA_HOME: tmp });
      const branchEntries = [
        {
          type: "custom",
          customType: "tea-todo-state",
          data: { tasks: [{ id: "1", title: "Ship feature", status: "in_progress" }] },
        },
      ];
      const notify = vi.fn();
      const ctx = {
        cwd: tmp,
        hasUI: true,
        model: { provider: "openai", id: "gpt-5", contextWindow: 100_000 },
        modelRegistry: { find: () => ({ provider: "openai", id: "gpt-5", contextWindow: 100_000 }) },
        sessionManager: { getBranch: () => branchEntries, getSessionId: () => "s1" },
        ui: { notify },
      };

      const onCompact = handlers.get("session_compact")?.[0]!;
      const onBeforeCompact = handlers.get("session_before_compact")?.[0]!;
      const onContext = handlers.get("context")?.[0]!;
      const onTurnEnd = handlers.get("turn_end")?.[0]!;

      // Enter verify phase via threshold compaction -> also arms pendingResumeHint
      onCompact({ reason: "threshold", compactionEntry: { id: "c1" } }, ctx);

      // PM-469: aborted threshold compaction MUST cancel immediately without tripping anti-thrash notify
      const ac = new AbortController();
      ac.abort();
      const abortRes = await onBeforeCompact(
        { reason: "threshold", signal: ac.signal, preparation: { tokensBefore: 90_000 }, branchEntries },
        ctx,
      );
      expect(abortRes).toEqual({ cancel: true });
      expect(notify).not.toHaveBeenCalled();

      // Context hook attaches one-shot non-persisted resume hint
      const ctxRes1 = onContext({ messages: [{ role: "user", content: "continue" }] }, ctx) as {
        messages: Array<{ customType?: string }>;
      };
      expect(ctxRes1?.messages.at(-1)?.customType).toBe("tea-compaction-resume-hint");

      // After assistant responds, resume hint clears
      onTurnEnd({ message: { role: "assistant", stopReason: "stop" } }, ctx);
      const ctxRes2 = onContext({ messages: [{ role: "user", content: "next" }] }, ctx);
      expect(ctxRes2).toBeUndefined();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
