import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BtwMainSyncTracker } from "../../src/core/btw/main-sync.js";
import { compactionArchiveRoot } from "../../src/core/config/compaction/archive.js";
import { evaluateShakeCacheImpact } from "../../src/core/guard/shake/cache-impact.js";
import { planProgressiveShake, scoreShakeRegion } from "../../src/core/guard/shake/planner.js";
import {
  applyShakeDeltasToMessages,
  buildShakeDeltaFromPlan,
  buildShakeUndoDelta,
  readActiveShakeDeltas,
  readActiveShakeDeltasForBranch,
} from "../../src/core/guard/shake/project.js";
import { scanShakeRegions } from "../../src/core/guard/shake/scan.js";
import {
  SHAKE_IMAGE_PLACEHOLDER,
  compactToolOutputSemantic,
  shakeBlockRanges,
} from "../../src/core/guard/shake/text-compact.js";
import {
  DEAD_ONLY_SHAKE_CONFIG,
  MANUAL_SHAKE_CONFIG,
  RESCUE_SHAKE_CONFIG,
  TEA_SHAKE_DELTA_ENTRY_TYPE,
} from "../../src/core/guard/shake/types.js";
import { planNeedsRecoveryArchive, writeShakeRecoveryArchive } from "../../src/extensions/session/shake/archive.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function repeatLines(prefix: string, count: number): string {
  return Array.from({ length: count }, (_, i) => `${prefix} line ${i + 1}: payload text for token weight ${"x".repeat(40)}`).join("\n");
}

function makeAssistantCall(
  id: string,
  name: string,
  args: Record<string, unknown>,
  extra: { thinking?: string; text?: string; timestamp?: number } = {},
) {
  const content: Array<Record<string, unknown>> = [];
  if (extra.thinking) content.push({ type: "thinking", thinking: extra.thinking, signature: "sig-abc" });
  if (extra.text) content.push({ type: "text", text: extra.text });
  content.push({ type: "toolCall", id, name, arguments: args, thoughtSignature: "tsig-1", rawBlock: { raw: true } });
  return { role: "assistant", content, timestamp: extra.timestamp ?? 1000 };
}

function makeToolResult(
  toolCallId: string,
  toolName: string,
  text: string,
  opts: { isError?: boolean; withImage?: boolean } = {},
) {
  const content: Array<Record<string, unknown>> = [{ type: "text", text }];
  if (opts.withImage) content.push({ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" });
  return {
    role: "toolResult",
    toolCallId,
    toolName,
    content,
    isError: opts.isError ?? false,
    timestamp: 1001,
  };
}

describe("shake core scanner, dead-weight & protection guards", () => {
  it("detects superseded reads, resolved errors, and redundant listings while protecting contracts, skills, and recovery archives", () => {
    const messages = [
      { role: "user", content: "Fix the bug in src/app.ts" },
      // Superseded read of src/app.ts
      makeAssistantCall("c-read-old", "read", { path: "src/app.ts" }),
      makeToolResult("c-read-old", "read", repeatLines("old app.ts", 40)),
      // Protected contract read (REVIEW.md)
      makeAssistantCall("c-review", "read", { path: "src/REVIEW.md" }),
      makeToolResult("c-review", "read", repeatLines("review rule", 40)),
      // Protected tool (skill)
      makeAssistantCall("c-skill", "skill", { name: "tdd" }),
      makeToolResult("c-skill", "skill", repeatLines("skill instructions", 40)),
      // Protected recovery archive read (loop guard)
      makeAssistantCall("c-archive", "read", { path: "/tmp/home/compaction-archive/sess-1/shake-001.md" }),
      makeToolResult("c-archive", "read", repeatLines("recovered region", 40)),
      // Failing bash command later resolved by same command succeeding
      makeAssistantCall("c-test-fail", "bash", { command: "pnpm test" }),
      makeToolResult("c-test-fail", "bash", repeatLines("FAIL src/app.test.ts", 40), { isError: true }),
      // Redundant ls listing
      makeAssistantCall("c-ls-1", "ls", { path: "src" }),
      makeToolResult("c-ls-1", "ls", repeatLines("src/file", 40)),
      // Later edit + fresh test pass + newer ls
      makeAssistantCall("c-edit", "edit", { path: "src/app.ts", oldText: "a", newText: "b" }),
      makeToolResult("c-edit", "edit", "Edited src/app.ts"),
      makeAssistantCall("c-test-ok", "bash", { command: "pnpm test" }),
      makeToolResult("c-test-ok", "bash", "PASS 10/10"),
      makeAssistantCall("c-ls-2", "ls", { path: "src" }),
      makeToolResult("c-ls-2", "ls", "src/app.ts"),
      { role: "assistant", content: [{ type: "text", text: "All tests pass now." }] },
    ];

    const scan = scanShakeRegions(messages, DEAD_ONLY_SHAKE_CONFIG);
    const byId = new Map(scan.regions.map((r) => [r.id, r]));

    expect(byId.get("toolResult:c-read-old")?.deadWeightReason).toBe("superseded-read");
    expect(byId.get("toolResult:c-test-fail")?.deadWeightReason).toBe("resolved-error");
    expect(byId.get("toolResult:c-ls-1")?.deadWeightReason).toBe("redundant-listing");

    expect(byId.get("toolResult:c-review")?.protectedReason).toContain("review.md");
    expect(byId.get("toolResult:c-skill")?.protectedReason).toContain("skill");
    expect(byId.get("toolResult:c-archive")?.protectedReason).toContain("loop guard");

    const deadPlan = planProgressiveShake(messages, DEAD_ONLY_SHAKE_CONFIG, { mode: "dead" });
    const ids = deadPlan.items.map((i) => i.region.id);
    expect(ids).toEqual(expect.arrayContaining(["toolResult:c-read-old", "toolResult:c-test-fail", "toolResult:c-ls-1"]));
    expect(ids).not.toContain("toolResult:c-review");
    expect(ids).not.toContain("toolResult:c-skill");
    expect(ids).not.toContain("toolResult:c-archive");
  });

  it("excludes protected control XML tags from shakeBlockRanges while finding normal code/XML blocks", () => {
    const text = [
      "<system-reminder>\n" + "Keep this intact\n".repeat(40) + "</system-reminder>",
      "<compaction_archives>\n- `/tmp/a.md` (10 messages)\n</compaction_archives>",
      "```ts\n" + "export const x = 1;\n".repeat(30) + "```",
      "<payload>\n" + "big xml blob\n".repeat(30) + "</payload>",
    ].join("\n\n");

    const ranges = shakeBlockRanges(text);
    expect(ranges).toHaveLength(2);
    expect(text.slice(ranges[0]!.start, ranges[0]!.end)).toMatch(/^```ts/);
    expect(text.slice(ranges[1]!.start, ranges[1]!.end)).toMatch(/^<payload>/);
  });

  it("boosts working-set files and respects optional externalScores plugin hook", () => {
    const messages = [
      { role: "user", content: "Inspect modules" },
      makeAssistantCall("c-1", "read", { path: "src/unrelated.ts" }),
      makeToolResult("c-1", "read", repeatLines("unrelated", 40)),
      makeAssistantCall("c-2", "read", { path: "src/active-feature.ts" }),
      makeToolResult("c-2", "read", repeatLines("active feature", 40)),
      { role: "assistant", content: [{ type: "text", text: "Done." }] },
    ];

    const scan = scanShakeRegions(messages, MANUAL_SHAKE_CONFIG, {
      activeFiles: new Set(["src/active-feature.ts"]),
    });
    const rUnrelated = scan.regions.find((r) => r.id === "toolResult:c-1")!;
    const rActive = scan.regions.find((r) => r.id === "toolResult:c-2")!;

    expect(rActive.workingSetHit).toBe(true);
    expect(rUnrelated.workingSetHit).toBe(false);
    expect(scoreShakeRegion(rActive, messages.length)).toBeGreaterThan(scoreShakeRegion(rUnrelated, messages.length));

    const custom = scoreShakeRegion(rUnrelated, messages.length, new Map([[rUnrelated.id, 0.99]]));
    expect(custom).toBeCloseTo(0.99, 5);
  });
});

describe("tool-semantic compaction, stub-pair exchange collapse & branch-scoped undo", () => {
  it("applies tool-aware structural digests for read, bash, and grep outputs", () => {
    const readText = [
      "// header",
      ...Array.from({ length: 30 }, (_, i) => `  const filler${i} = ${i};`),
      "export function criticalEntry(input: string): boolean {",
      ...Array.from({ length: 30 }, (_, i) => `  const body${i} = ${i};`),
      "}",
    ].join("\n");
    const readCompact = compactToolOutputSemantic("read", readText, { footer: (n) => `[… ${n} compacted]` });
    expect(readCompact).toBeDefined();
    expect(readCompact).toContain("export function criticalEntry");

    const bashText = [
      "Running suite...",
      ...Array.from({ length: 40 }, (_, i) => `ok test #${i}`),
      "AssertionError: expected 200 to equal 500",
      ...Array.from({ length: 20 }, (_, i) => `log ${i}`),
      "Summary: 1 failed",
    ].join("\n");
    const bashCompact = compactToolOutputSemantic("bash", bashText, { footer: (n) => `[… ${n} compacted]` });
    expect(bashCompact).toContain("AssertionError");
    expect(bashCompact).toContain("Summary: 1 failed");

    const grepText = Array.from({ length: 40 }, (_, i) => `src/mod${i % 4}.ts:${i + 1}: match foo`).join("\n");
    const grepCompact = compactToolOutputSemantic("grep", grepText, { footer: (n) => `[… ${n} compacted]` });
    expect(grepCompact).toContain("[search digest: 40 lines across 4 paths]");
  });

  it("collapses bloated toolExchange as a stub pair, strips thoughtSignature/thinking, preserves non-text media on toolResult compaction, and unwinds losslessly via LIFO undo", () => {
    const bigFileBody = repeatLines("export const line = ", 80);
    const messages = [
      { role: "user", content: "Write generated file and capture screenshot" },
      makeAssistantCall(
        "c-write",
        "write",
        { path: "src/gen.ts", content: bigFileBody },
        { thinking: "Deep reasoning before writing file ".repeat(30), timestamp: 2000 },
      ),
      makeToolResult("c-write", "write", repeatLines("wrote src/gen.ts", 20)),
      makeAssistantCall("c-media", "read", { path: "src/chart.ts" }, { timestamp: 2005 }),
      makeToolResult("c-media", "read", repeatLines("chart metadata", 50), { withImage: true }),
      { role: "user", content: "Keep latest turn intact" },
      { role: "assistant", content: [{ type: "text", text: "Latest reply stays untouched." }] },
    ];

    const plan = planProgressiveShake(messages, { ...RESCUE_SHAKE_CONFIG, targetTokens: 200 }, { mode: "auto" });
    expect(plan.exchangesCollapsed).toBeGreaterThanOrEqual(1);
    const delta = buildShakeDeltaFromPlan(plan, "manual", "/tmp/shake-archive.md", 5_000)!;
    expect(delta).not.toBeNull();

    const { messages: projected, appliedCount } = applyShakeDeltasToMessages(messages, [delta]);
    expect(appliedCount).toBeGreaterThan(0);

    // Input messages remain untouched (non-destructive)
    const origAssistant = messages[1] as { content: Array<Record<string, unknown>> };
    expect(origAssistant.content.some((p) => p.type === "thinking")).toBe(true);
    expect((origAssistant.content.find((p) => p.type === "toolCall") as { arguments: Record<string, unknown> }).arguments.content).toBe(bigFileBody);

    // Projected assistant has stubbed toolCall (arguments: {}, no rawBlock/thoughtSignature) and stripped signed thinking
    const projAssistant = projected[1] as { content: Array<Record<string, unknown>> };
    expect(projAssistant.content.some((p) => p.type === "thinking")).toBe(false);
    const stubCall = projAssistant.content.find((p) => p.type === "toolCall")!;
    expect(stubCall.arguments).toEqual({});
    expect(stubCall.rawBlock).toBeUndefined();
    expect(stubCall.thoughtSignature).toBeUndefined();

    // Projected toolResult carries collapsed harness note (never assistant text)
    const projWriteResult = projected[2] as { content: Array<{ type: string; text?: string }> };
    expect(projWriteResult.content[0]!.text).toContain("[collapsed 1 tool call (write");

    // Image mode strips image to placeholder, whereas toolResult text compaction alone preserves non-text image
    const toolOnlyPlan = planProgressiveShake(messages, { ...MANUAL_SHAKE_CONFIG, protectTokens: 0 }, {
      mode: "tools",
      selectedRegionIds: new Set(["toolResult:c-media"]),
    });
    const toolOnlyDelta = buildShakeDeltaFromPlan(toolOnlyPlan, "manual")!;
    const mediaPreserved = applyShakeDeltasToMessages(messages, [toolOnlyDelta]).messages[4] as {
      content: Array<{ type: string; text?: string }>;
    };
    expect(mediaPreserved.content.some((p) => p.type === "image")).toBe(true);

    const imgPlan = planProgressiveShake(messages, { ...MANUAL_SHAKE_CONFIG, protectTokens: 0 }, { mode: "images" });
    const imgDelta = buildShakeDeltaFromPlan(imgPlan, "manual")!;
    const imgStripped = applyShakeDeltasToMessages(messages, [imgDelta]).messages[4] as {
      content: Array<{ type: string; text?: string }>;
    };
    expect(imgStripped.content.some((p) => p.type === "text" && p.text === SHAKE_IMAGE_PLACEHOLDER)).toBe(true);

    // LIFO undo stack + tree branch isolation
    const entries = [
      { id: "e1", parentId: null, type: "custom", customType: TEA_SHAKE_DELTA_ENTRY_TYPE, data: delta },
      { id: "e2", parentId: "e1", type: "custom", customType: TEA_SHAKE_DELTA_ENTRY_TYPE, data: buildShakeUndoDelta(delta.deltaId, 6_000) },
      { id: "e3-alt", parentId: "e1", type: "message", message: { role: "user", content: "alt branch" } },
    ];
    expect(readActiveShakeDeltas(entries.slice(0, 2))).toHaveLength(0);
    expect(readActiveShakeDeltasForBranch(entries, "e2")).toHaveLength(0);
    expect(readActiveShakeDeltasForBranch(entries, "e3-alt")).toHaveLength(1);
  });

  it("matches thinking ops stably across array index shifts (index-independent anchor fingerprint)", () => {
    const assistant = {
      role: "assistant",
      timestamp: 9999,
      content: [
        { type: "thinking", thinking: "Internal reasoning steps ".repeat(40) },
        { type: "toolCall", id: "call-anchor-1", name: "read", arguments: { path: "a.ts" } },
      ],
    };
    const original = [
      { role: "user", content: "start", timestamp: 9998 },
      assistant,
      { role: "user", content: "next", timestamp: 10000 },
      { role: "assistant", content: [{ type: "text", text: "Latest reply" }], timestamp: 10001 },
    ];
    const plan = planProgressiveShake(original, { ...MANUAL_SHAKE_CONFIG, protectTokens: 0 }, { mode: "thinking" });
    const delta = buildShakeDeltaFromPlan(plan, "manual")!;

    // Shift array by prepending two new messages (e.g., system + summary)
    const shifted = [
      { role: "system", content: "sys" },
      { role: "user", content: "prepended" },
      ...original,
    ];
    const replayed = applyShakeDeltasToMessages(shifted, [delta]);
    expect(replayed.appliedCount).toBe(1);
    const shiftedAssistant = replayed.messages[3] as { content: Array<{ type: string }> };
    expect(shiftedAssistant.content.some((p) => p.type === "thinking")).toBe(false);
  });
});

describe("cache-aware break-even economics, redacted 0600 archive & /btw prefix sync", () => {
  it("distinguishes free-cold, cache-expensive warm, and worthwhile warm shakes accurately", () => {
    const messages = [
      { role: "user", content: "turn 1" },
      makeAssistantCall("c1", "read", { path: "a.ts" }),
      makeToolResult("c1", "read", repeatLines("small savings", 30)),
      ...Array.from({ length: 12 }, (_, i) => ({
        role: i % 2 === 0 ? "user" : "assistant",
        content: repeatLines(`kept turn ${i}`, 25),
      })),
    ];
    const plan = planProgressiveShake(messages, MANUAL_SHAKE_CONFIG, {
      mode: "tools",
      selectedRegionIds: new Set(["toolResult:c1"]),
    });
    expect(plan.tokensFreed).toBeGreaterThan(0);

    // Cold after idle >= 5m TTL
    const cold = evaluateShakeCacheImpact(plan, messages, {
      lastTurnAtMs: 1_000,
      nowMs: 1_000 + 6 * 60_000,
      hasCacheActivity: true,
    });
    expect(cold.prefixWarm).toBe(false);
    expect(cold.recommendation).toBe("free-cold");
    expect(cold.breakEvenTurns).toBe(0);

    // Warm within TTL with tiny savings relative to large invalidated suffix -> cache-expensive
    const warmExpensive = evaluateShakeCacheImpact(plan, messages, {
      lastTurnAtMs: 1_000,
      nowMs: 1_000 + 30_000,
      hasCacheActivity: true,
    });
    expect(warmExpensive.prefixWarm).toBe(true);
    expect(warmExpensive.recommendation).toBe("cache-expensive");
    expect(warmExpensive.breakEvenTurns).toBeGreaterThan(5);

    // Near threshold elevates warm shake to worthwhile
    const warmThreshold = evaluateShakeCacheImpact(plan, messages, {
      lastTurnAtMs: 1_000,
      nowMs: 1_000 + 30_000,
      hasCacheActivity: true,
      nearThreshold: true,
    });
    expect(warmThreshold.recommendation).toBe("worthwhile");
  });

  it("writes secret-redacted 0600 recovery archives, refuses symlinks, and skips disk write for thinking-only shakes", () => {
    const teaHome = makeTempDir("tea-shake-arch-");
    const secretToken = ["ghp", "1234567890abcdef1234567890abcdef1234"].join("_");
    const messages = [
      { role: "user", content: "Inspect secret log" },
      makeAssistantCall("c-sec", "bash", { command: "cat log" }, { thinking: "Thinking ".repeat(40) }),
      makeToolResult("c-sec", "bash", `${repeatLines("log entry", 30)}\ntoken=${secretToken}\n`),
      { role: "user", content: "Latest" },
      { role: "assistant", content: [{ type: "text", text: "Ok" }] },
    ];

    // Thinking-only plan does not require recovery archive
    const thinkPlan = planProgressiveShake(messages, { ...MANUAL_SHAKE_CONFIG, protectTokens: 0 }, { mode: "thinking" });
    expect(planNeedsRecoveryArchive(thinkPlan)).toBe(false);
    expect(writeShakeRecoveryArchive({ teaHome, sessionId: "s1", plan: thinkPlan })).toBeNull();

    // Tool shake writes 0600 redacted archive under shared compaction-archive store
    const toolPlan = planProgressiveShake(messages, { ...MANUAL_SHAKE_CONFIG, protectTokens: 0 }, { mode: "tools" });
    const archived = writeShakeRecoveryArchive({ teaHome, sessionId: "s1", plan: toolPlan });
    expect(archived).not.toBeNull();
    expect(archived!.path.startsWith(compactionArchiveRoot(teaHome))).toBe(true);
    expect(statSync(archived!.path).mode & 0o777).toBe(0o600);
    const body = readFileSync(archived!.path, "utf8");
    expect(body).toContain("## Region #1");
    expect(body).not.toContain(secretToken);

    // Symlinked compaction-archive dir is refused
    const symlinkHome = makeTempDir("tea-shake-sym-");
    const decoyDir = makeTempDir("tea-shake-decoy-");
    symlinkSync(decoyDir, compactionArchiveRoot(symlinkHome));
    expect(writeShakeRecoveryArchive({ teaHome: symlinkHome, sessionId: "s1", plan: toolPlan })).toBeNull();
  });

  it("seeds active branch tea-shake-delta projections into /btw sessions for prefix alignment", () => {
    const rawText = repeatLines("old file output", 50);
    const messages = [
      { role: "user", content: "Read old file" },
      makeAssistantCall("c-old", "read", { path: "src/old.ts" }),
      makeToolResult("c-old", "read", rawText),
      makeAssistantCall("c-new", "read", { path: "src/old.ts" }),
      makeToolResult("c-new", "read", "updated small content"),
    ];
    const plan = planProgressiveShake(messages, DEAD_ONLY_SHAKE_CONFIG, { mode: "dead" });
    const delta = buildShakeDeltaFromPlan(plan, "manual")!;

    const entries = [
      { type: "message", id: "m1", parentId: null, timestamp: "2026-01-01T00:00:00Z", message: messages[0] },
      { type: "message", id: "m2", parentId: "m1", timestamp: "2026-01-01T00:00:01Z", message: messages[1] },
      { type: "message", id: "m3", parentId: "m2", timestamp: "2026-01-01T00:00:02Z", message: messages[2] },
      { type: "message", id: "m4", parentId: "m3", timestamp: "2026-01-01T00:00:03Z", message: messages[3] },
      { type: "message", id: "m5", parentId: "m4", timestamp: "2026-01-01T00:00:04Z", message: messages[4] },
      { type: "custom", id: "s1", parentId: "m5", timestamp: "2026-01-01T00:00:05Z", customType: TEA_SHAKE_DELTA_ENTRY_TYPE, data: delta },
    ];

    const tracker = new BtwMainSyncTracker(true, true);
    const seeded = tracker.seedSession("/tmp", { entries, leafId: "s1" });
    const seededMsgs = seeded.sessionManager.buildSessionContext().messages;
    const oldResult = seededMsgs.find((m) => (m as { toolCallId?: string }).toolCallId === "c-old") as
      | { content: Array<{ text?: string }> }
      | undefined;
    expect(oldResult?.content[0]?.text).toMatch(/^\[shaken /);
  });

  it("protects codemode from toolExchange collapse, unpairs OpenAI Responses |fc_* + textSignature when stripping thinking, and guards active-turn thinking & paginated/errored reads", () => {
    const bigCode = repeatLines("const step = ", 60);
    const messages = [
      { role: "user", content: "Turn 1", timestamp: 100 },
      // Grammar-constrained codemode call with huge code arg -> MUST NOT emit toolExchange
      makeAssistantCall("cm-1", "codemode", { code: bigCode }, { timestamp: 101 }),
      makeToolResult("cm-1", "codemode", repeatLines("codemode out", 40)),
      // OpenAI Responses turn with thinking + |fc_* toolCall + textSignature
      {
        role: "assistant",
        timestamp: 200,
        content: [
          { type: "thinking", thinking: "", thinkingSignature: "rs_encrypted_payload_".repeat(40) },
          { type: "text", text: "Running check", textSignature: "msg_123" },
          { type: "toolCall", id: "call_resp_1|fc_999", name: "read", arguments: { path: "src/chunk.ts", offset: 1, limit: 200 } },
        ],
      },
      makeToolResult("call_resp_1|fc_999", "read", repeatLines("chunk1", 40)),
      // Non-overlapping chunk read [201..400] MUST NOT supersede chunk [1..200]
      makeAssistantCall("c-chunk-2", "read", { path: "src/chunk.ts", offset: 201, limit: 200 }, { timestamp: 205 }),
      makeToolResult("c-chunk-2", "read", repeatLines("chunk2", 40)),
      // Failed edit MUST NOT supersede earlier valid reads
      makeAssistantCall("c-edit-fail", "edit", { path: "src/chunk.ts" }, { timestamp: 210 }),
      makeToolResult("c-edit-fail", "edit", "Error: oldText not found", { isError: true }),
      // Grep on compaction-archive MUST be loop-guard protected
      makeAssistantCall("c-grep-arch", "grep", { path: "/tmp/home/compaction-archive/s1", pattern: "foo" }, { timestamp: 215 }),
      makeToolResult("c-grep-arch", "grep", repeatLines("archive hit", 40)),
      // Same-message text block + image on older turn with identical text as latest turn
      {
        role: "user",
        timestamp: 300,
        content: [
          { type: "text", text: "Continue\n```ts\n" + "export const value = 12345;\n".repeat(90) + "```" },
          { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
        ],
      },
      // Active latest turn: user + assistant thinking + toolResult + assistant reply -> thinking MUST stay protected
      {
        role: "user",
        timestamp: 900,
        content: [
          { type: "text", text: "Continue\n```ts\n" + "export const value = 12345;\n".repeat(90) + "```" },
          { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
        ],
      },
      {
        role: "assistant",
        timestamp: 901,
        content: [
          { type: "thinking", thinking: "Active turn reasoning ".repeat(50) },
          { type: "text", text: "```ts\n" + "export const activeStep = 1;\n".repeat(90) + "```" },
          { type: "toolCall", id: "c-active", name: "write", arguments: { path: "src/live.ts", content: bigCode } },
        ],
      },
      makeToolResult("c-active", "write", repeatLines("live file", 80)),
      { role: "assistant", timestamp: 902, content: [{ type: "text", text: "Active reply" }] },
    ];

    const scan = scanShakeRegions(messages, { ...RESCUE_SHAKE_CONFIG, protectTokens: 0 });
    expect(scan.regions.some((r) => r.kind === "toolExchange" && r.toolName === "codemode")).toBe(false);
    expect(scan.regions.some((r) => r.kind === "toolExchange" && r.toolCallId === "c-active")).toBe(false);
    expect(scan.regions.find((r) => r.kind === "block" && r.msgIndex === 13)?.protectedReason).toBe("latest user/assistant turn");
    expect(scan.regions.some((r) => r.kind === "toolResult" && r.toolName === "codemode")).toBe(true);
    expect(scan.regions.find((r) => r.id === "toolResult:call_resp_1|fc_999")?.deadWeightReason).toBeUndefined();
    expect(scan.regions.find((r) => r.id === "toolResult:c-grep-arch")?.protectedReason).toContain("loop guard");
    expect(scan.regions.find((r) => r.kind === "thinking" && r.msgIndex === 13)?.protectedReason).toBe("active turn thinking");
    // Encrypted thinkingSignature counts positive tokens even with empty thinking body
    expect(scan.regions.find((r) => r.kind === "thinking" && r.msgIndex === 3)!.tokens).toBeGreaterThan(0);

    // Stripping thinking unpairs |fc_999 on BOTH assistant toolCall.id and matching toolResult.toolCallId + strips textSignature
    const thinkPlan = planProgressiveShake(messages, { ...MANUAL_SHAKE_CONFIG, protectTokens: 0 }, { mode: "thinking" });
    expect(thinkPlan.items.some((i) => i.region.msgIndex === 13)).toBe(false);
    const thinkDelta = buildShakeDeltaFromPlan(thinkPlan, "manual")!;
    const afterThink = applyShakeDeltasToMessages(messages, [thinkDelta]).messages;
    const respAssistant = afterThink[3] as { content: Array<Record<string, unknown>> };
    expect(respAssistant.content.some((p) => p.type === "thinking")).toBe(false);
    expect(respAssistant.content.find((p) => p.type === "text")?.textSignature).toBeUndefined();
    expect(respAssistant.content.find((p) => p.type === "toolCall")?.id).toBe("call_resp_1");
    expect((afterThink[4] as { toolCallId?: string }).toolCallId).toBe("call_resp_1");

    // Same-delta block + image on turn timestamp=300 strips BOTH on turn 300 while leaving identical latest turn timestamp=900 intact
    const olderBlock = scan.regions.find((r) => r.kind === "block" && r.msgIndex === 11)!;
    const olderImg = scan.regions.find((r) => r.kind === "image" && r.msgIndex === 11)!;
    const bothPlan = planProgressiveShake(messages, { ...MANUAL_SHAKE_CONFIG, protectTokens: 0 }, {
      selectedRegionIds: new Set([olderBlock.id, olderImg.id]),
    });
    const bothDelta = buildShakeDeltaFromPlan(bothPlan, "manual")!;
    const afterBoth = applyShakeDeltasToMessages(messages, [bothDelta]).messages;
    const olderUser = afterBoth[11] as unknown as { content: Array<{ type: string; text?: string }> };
    const latestUser = afterBoth[12] as unknown as { content: Array<{ type: string; text?: string }> };
    expect(olderUser.content.some((p) => p.type === "image")).toBe(false);
    expect(olderUser.content[0]!.text).toContain("[");
    expect(latestUser.content.some((p) => p.type === "image")).toBe(true);
    expect(latestUser.content[0]!.text).toContain("export const value = 12345;");
  });

  it("applies block/prose splices alongside same-delta toolExchange on thinking-bearing assistant messages without index shift", () => {
    const bigCodeBlock = `Intro\n\`\`\`ts\n${"export const blockItem = 42;\n".repeat(90)}\`\`\``;
    const bigProse = Array.from({ length: 12 }, (_, i) => `Detailed paragraph ${i}: ${"analysis ".repeat(24)}`).join("\n\n");
    const bigWriteContent = repeatLines("written payload line", 120);

    const messages = [
      { role: "user", content: "Old task", timestamp: 100 },
      {
        role: "assistant",
        timestamp: 101,
        content: [
          { type: "thinking", thinking: "Reasoning step ".repeat(40) },
          { type: "text", text: bigCodeBlock, textSignature: "msg_sig_1" },
          { type: "text", text: bigProse, textSignature: "msg_sig_2" },
          { type: "toolCall", id: "call_combo_1|fc_77", name: "write", arguments: { path: "src/out.ts", content: bigWriteContent } },
        ],
      },
      makeToolResult("call_combo_1|fc_77", "write", "Wrote 120 lines to src/out.ts"),
      { role: "user", content: "Follow-up", timestamp: 200 },
      { role: "assistant", timestamp: 201, content: [{ type: "text", text: "Done" }] },
      { role: "user", content: "Latest", timestamp: 300 },
      { role: "assistant", timestamp: 301, content: [{ type: "text", text: "Ready" }] },
    ];

    const plan = planProgressiveShake(
      messages,
      { ...MANUAL_SHAKE_CONFIG, protectTokens: 0, minSavings: 0, targetTokens: 200 },
      { mode: "auto" },
    );
    expect(plan.items.some((i) => i.region.kind === "toolExchange" && i.region.toolCallId === "call_combo_1|fc_77")).toBe(true);
    expect(plan.items.some((i) => i.region.kind === "block" && i.region.msgIndex === 1)).toBe(true);
    expect(plan.items.some((i) => i.region.kind === "prose" && i.region.msgIndex === 1)).toBe(true);

    const delta = buildShakeDeltaFromPlan(plan, "manual")!;
    const projected = applyShakeDeltasToMessages(messages, [delta]).messages;
    const projectedAssistant = projected[1] as { content: Array<Record<string, unknown>> };
    const textParts = projectedAssistant.content.filter((p) => p.type === "text");
    expect(projectedAssistant.content.some((p) => p.type === "thinking")).toBe(false);
    expect(textParts).toHaveLength(2);
    expect(String(textParts[0]!.text)).not.toContain("export const blockItem = 42;\n".repeat(20));
    expect(String(textParts[0]!.text)).toMatch(/\[shaken ~\d+ tok from assistant code\/xml block\]/);
    expect(String(textParts[1]!.text)).not.toContain("Detailed paragraph 6:");
    expect(String(textParts[1]!.text)).toMatch(/\[… \d+ lines? compacted \(~\d+ tok\)\]/);
    expect(textParts[0]!.textSignature).toBeUndefined();
    expect(textParts[1]!.textSignature).toBeUndefined();
    expect(projectedAssistant.content.find((p) => p.type === "toolCall")?.id).toBe("call_combo_1");
    expect((projected[2] as { toolCallId?: string }).toolCallId).toBe("call_combo_1");
  });

  it("preserves non-selected inline images on toolExchange collapse under /shake tools and strips them only when an image op is present", () => {
    const bigScript = repeatLines("await page.evaluate(() => document.title);", 90);
    const messages = [
      { role: "user", content: "Capture screenshot", timestamp: 100 },
      makeAssistantCall("mcp_img_1", "mcp_browser_eval", { script: bigScript }, { timestamp: 101 }),
      {
        role: "toolResult",
        toolCallId: "mcp_img_1",
        toolName: "mcp_browser_eval",
        isError: false,
        content: [
          { type: "text", text: "Captured page screenshot" },
          { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUg==" },
        ],
      },
      { role: "user", content: "Follow-up", timestamp: 200 },
      { role: "assistant", timestamp: 201, content: [{ type: "text", text: "Checked" }] },
      { role: "user", content: "Latest", timestamp: 300 },
      { role: "assistant", timestamp: 301, content: [{ type: "text", text: "Done" }] },
    ];

    // 1. /shake tools collapses toolExchange while excluding image regions -> inline image MUST survive
    const toolsPlan = planProgressiveShake(
      messages,
      { ...MANUAL_SHAKE_CONFIG, protectTokens: 0, minSavings: 0 },
      { mode: "tools" },
    );
    expect(toolsPlan.items.some((i) => i.region.kind === "toolExchange" && i.region.toolCallId === "mcp_img_1")).toBe(true);
    expect(toolsPlan.items.some((i) => i.region.kind === "image")).toBe(false);
    expect(toolsPlan.imagesDropped).toBe(0);

    const toolsDelta = buildShakeDeltaFromPlan(toolsPlan, "manual")!;
    const afterTools = applyShakeDeltasToMessages(messages, [toolsDelta]).messages[2] as {
      content: Array<{ type: string; text?: string; mimeType?: string; data?: string }>;
    };
    expect(afterTools.content.some((p) => p.type === "text" && p.text?.includes("collapsed"))).toBe(true);
    expect(afterTools.content.some((p) => p.type === "image" && p.data === "iVBORw0KGgoAAAANSUhEUg==")).toBe(true);

    // 2. Combined toolExchange + explicit image op strips the image to SHAKE_IMAGE_PLACEHOLDER
    const autoPlan = planProgressiveShake(
      messages,
      { ...MANUAL_SHAKE_CONFIG, protectTokens: 0, minSavings: 0, targetTokens: 200 },
      { mode: "auto" },
    );
    expect(autoPlan.items.some((i) => i.region.kind === "toolExchange" && i.region.toolCallId === "mcp_img_1")).toBe(true);
    expect(autoPlan.items.some((i) => i.region.kind === "image" && i.region.toolCallId === "mcp_img_1")).toBe(true);

    const autoDelta = buildShakeDeltaFromPlan(autoPlan, "manual")!;
    const afterAuto = applyShakeDeltasToMessages(messages, [autoDelta]).messages[2] as {
      content: Array<{ type: string; text?: string }>;
    };
    expect(afterAuto.content.some((p) => p.type === "image")).toBe(false);
    expect(afterAuto.content.some((p) => p.type === "text" && p.text === SHAKE_IMAGE_PLACEHOLDER)).toBe(true);
  });
});
