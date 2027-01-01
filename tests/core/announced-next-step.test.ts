import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { resolveEffectiveConfig } from "../../src/core/config-layers.js";
import {
  ANNOUNCED_NEXT_STEP_MESSAGE_TYPE,
  MAX_ANNOUNCED_CONTINUES,
  isAnnouncedNextStepStop,
} from "../../src/core/guard/announced-next-step.js";
import { registerAnnouncedNextStepExtension } from "../../src/extensions/session/announced-next-step-ext.js";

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

function assistantMsg(text: string, opts?: { stopReason?: string; withToolCall?: boolean; thinkingOnly?: boolean }) {
  const content: Array<Record<string, unknown>> = opts?.thinkingOnly
    ? [{ type: "thinking", thinking: text }]
    : [{ type: "text", text }];
  if (opts?.withToolCall) {
    content.push({ type: "toolCall", id: "tc-1", name: "read", arguments: { path: "a.ts" } });
  }
  return {
    role: "assistant",
    stopReason: opts?.stopReason ?? "stop",
    content,
  };
}

describe("isAnnouncedNextStepStop heuristic", () => {
  it("detects CN/EN mid-task action announcements and trailing colons with zero tool calls", () => {
    expect(isAnnouncedNextStepStop(assistantMsg("同时我先排查 19 的 .bashrc 有没有拖慢启动的东西："))).toBe(true);
    expect(isAnnouncedNextStepStop(assistantMsg("好的，我这就去查日志。"))).toBe(true);
    expect(isAnnouncedNextStepStop(assistantMsg("好嘞，我这就去核对 V89 的切断点，同时读取画布节点。"))).toBe(true);
    expect(isAnnouncedNextStepStop(assistantMsg("OK, let me check the logs."))).toBe(true);
    expect(isAnnouncedNextStepStop(assistantMsg("Sure, I'll run the test suite first."))).toBe(true);
    expect(isAnnouncedNextStepStop(assistantMsg("Let's inspect the config loader:"))).toBe(true);
  });

  it("rejects questions, conditional/deferral offers, completed narration, user prompts, labels/code colons, sign-offs, tool calls, and non-stop turns", () => {
    expect(isAnnouncedNextStepStop(assistantMsg("要不要我顺便改一下测试？"))).toBe(false);
    expect(isAnnouncedNextStepStop(assistantMsg("Should I run the tests now?"))).toBe(false);
    expect(isAnnouncedNextStepStop(assistantMsg("如果需要，我来改一下文档。"))).toBe(false);
    expect(isAnnouncedNextStepStop(assistantMsg("If you want, I'll update the docs."))).toBe(false);
    expect(isAnnouncedNextStepStop(assistantMsg("Once you approve, I'll apply the changes."))).toBe(false);
    expect(isAnnouncedNextStepStop(assistantMsg("In the next PR, I'll add tests."))).toBe(false);
    expect(isAnnouncedNextStepStop(assistantMsg("今天先到这，有需要随时叫我。"))).toBe(false);
    expect(isAnnouncedNextStepStop(assistantMsg("Done. Let me know if you need anything else."))).toBe(false);
    expect(isAnnouncedNextStepStop(assistantMsg("已经把 subagent 放到后台了，正在继续运行。"))).toBe(false);
    expect(isAnnouncedNextStepStop(assistantMsg("服务已启动，正在 3000 端口监听。"))).toBe(false);
    expect(isAnnouncedNextStepStop(assistantMsg("这次排查中，我先看了日志，然后定位到根因并修复了。"))).toBe(false);
    expect(isAnnouncedNextStepStop(assistantMsg("刚才那个报错，让我发现了根本原因。"))).toBe(false);
    expect(isAnnouncedNextStepStop(assistantMsg("The regex matches `http:`"))).toBe(false);
    expect(isAnnouncedNextStepStop(assistantMsg("**Summary:**"))).toBe(false);
    expect(isAnnouncedNextStepStop(assistantMsg("**注意：**"))).toBe(false);
    expect(isAnnouncedNextStepStop(assistantMsg("请提供以下信息："))).toBe(false);
    expect(isAnnouncedNextStepStop(assistantMsg("Please share the following details:"))).toBe(false);
    expect(isAnnouncedNextStepStop(assistantMsg("Here is the snippet:\n```ts\nconst x = 1;\n```"))).toBe(false);
    expect(isAnnouncedNextStepStop(assistantMsg("### Summary:"))).toBe(false);
    expect(isAnnouncedNextStepStop(assistantMsg("Let me check the logs.", { withToolCall: true }))).toBe(false);
    expect(isAnnouncedNextStepStop(assistantMsg("Let me check the logs.", { stopReason: "aborted" }))).toBe(false);
    expect(isAnnouncedNextStepStop(assistantMsg("Let me check the logs.", { thinkingOnly: true }))).toBe(false);
  });
});

describe("registerAnnouncedNextStepExtension lifecycle & config", () => {
  it("defaults announcedNextStepNudge to true, honors Layer 2-3 false, and strips Layer 4", () => {
    const teaHome = makeTempDir("tea-ans-cfg-home-");
    const repo = makeTempDir("tea-ans-cfg-repo-");
    mkdirSync(join(repo, ".tea"), { recursive: true });

    expect(resolveEffectiveConfig(teaHome, repo).effective.guardrails.announcedNextStepNudge).toBe(true);

    writeFileSync(join(teaHome, "tea.config.json"), JSON.stringify({ guardrails: { announcedNextStepNudge: false } }), "utf8");
    writeFileSync(join(repo, ".tea", "config.json"), JSON.stringify({ guardrails: { announcedNextStepNudge: true } }), "utf8");
    const resolved = resolveEffectiveConfig(teaHome, repo);
    expect(resolved.effective.guardrails.announcedNextStepNudge).toBe(false);
    expect(resolved.warnings.some((w) => w.includes('disallowed project config top-level key "guardrails"'))).toBe(true);
  });

  it("nudges up to MAX_ANNOUNCED_CONTINUES times, skips when event.continue=true or /plan reviewing, and resets on before_agent_start", () => {
    const teaHome = makeTempDir("tea-ans-ext-home-");
    const repo = makeTempDir("tea-ans-ext-repo-");
    const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
    const branchEntries: Array<Record<string, unknown>> = [];

    const pi = {
      on(event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
    } as unknown as ExtensionAPI;

    registerAnnouncedNextStepExtension(pi, { ...process.env, TEA_HOME: teaHome });

    const ctx = {
      cwd: repo,
      hasUI: true,
      sessionManager: { getBranch: () => branchEntries, getEntries: () => branchEntries },
    } as unknown as ExtensionContext;

    const emit = (name: string, payload: unknown) => {
      let last: unknown;
      for (const fn of handlers.get(name) ?? []) last = fn(payload, ctx);
      return last;
    };

    // Realistic Pi 1.9.1 agent_before_settle shape: canContinue is FALSE on normal assistant stop!
    const makeSettleEvent = (
      text: string,
      overrides?: Partial<{
        continue: boolean;
        outcome: string;
        canContinue: boolean;
        pendingMessages: unknown[];
        entries: unknown[];
        trailingMessages: unknown[];
      }>,
    ) => ({
      type: "agent_before_settle",
      outcome: overrides?.outcome ?? "completed",
      continue: overrides?.continue ?? false,
      entries: overrides?.entries ?? [],
      context: {
        canContinue: overrides?.canContinue ?? false,
        pendingMessages: overrides?.pendingMessages ?? [],
        contextMessages: [assistantMsg(text), ...(overrides?.trailingMessages ?? [])],
      },
    });

    // 1. Skips when another handler already set continue=true OR appended a hard block (e.g. tea-gate-blocked with continue=false!)
    expect(emit("agent_before_settle", makeSettleEvent("Let me check the logs.", { continue: true }))).toBeUndefined();
    expect(
      emit(
        "agent_before_settle",
        makeSettleEvent("Let me check the logs.", {
          continue: false,
          canContinue: true,
          entries: [{ type: "custom_message", customType: "tea-gate-blocked", content: "Gate blocked", display: true }],
        }),
      ),
    ).toBeUndefined();

    // 1b. Skips when the final message in contextMessages is NOT an assistant message
    expect(
      emit(
        "agent_before_settle",
        makeSettleEvent("Let me check the logs.", {
          trailingMessages: [{ role: "custom", customType: "tea-gate-blocked", content: "blocked" }],
        }),
      ),
    ).toBeUndefined();

    // 2. Skips when /plan is in reviewing phase
    branchEntries.push({ type: "custom", id: "p1", customType: "tea-plan-state", data: { phase: "reviewing", planId: "plan-1234", revision: 1 } });
    expect(emit("agent_before_settle", makeSettleEvent("Let me check the logs."))).toBeUndefined();
    branchEntries.length = 0;

    // 3. Nudges up to MAX_ANNOUNCED_CONTINUES (2) on distinct announcements, then stops at cap
    const distinctAnnouncements = [
      "好的，我这就去排查 src/extensions/router/index.ts 的路由逻辑并确认问题。",
      "我先检查 tests/core/routing-engine.test.ts 中的边界断言并运行单测验证。",
    ];
    for (let i = 0; i < MAX_ANNOUNCED_CONTINUES; i += 1) {
      const res = emit("agent_before_settle", makeSettleEvent(distinctAnnouncements[i]!)) as { continue?: boolean; entries?: Array<{ customType?: string; display?: boolean }> } | undefined;
      expect(res?.continue).toBe(true);
      expect(res?.entries?.[0]?.customType).toBe(ANNOUNCED_NEXT_STEP_MESSAGE_TYPE);
      expect(res?.entries?.[0]?.display).toBe(false);
    }
    expect(emit("agent_before_settle", makeSettleEvent("我再去读取 src/core/fs-atomic.ts 确认锁写语义。"))).toBeUndefined();

    // 4. before_agent_start resets per-run budget and lastNudgedReplyText; immediate near-duplicate >=40 chars is suppressed BEFORE hitting the cap
    emit("before_agent_start", {});
    const longAnnounce1 = "我先检查 src/extensions/guard-gate-ext.ts 的实现逻辑，然后补充完整的单元测试用例并运行验证。";
    const longAnnounceNearDup = "我先检查 src/extensions/guard-gate-ext.ts 的实现逻辑，然后补充完整的单元测试并运行验证。";
    const firstNudge = emit("agent_before_settle", makeSettleEvent(longAnnounce1)) as { continue?: boolean } | undefined;
    expect(firstNudge?.continue).toBe(true);
    // Near-duplicate immediate retry MUST be suppressed even though continuesUsed (1) < MAX_ANNOUNCED_CONTINUES (2)
    expect(emit("agent_before_settle", makeSettleEvent(longAnnounceNearDup))).toBeUndefined();
    // A genuinely distinct announcement still nudges cleanly up to the cap
    const distinctSecond = emit(
      "agent_before_settle",
      makeSettleEvent("让我先查看 src/core/subagent/persistence/store.ts 的检查点恢复路径和隔离逻辑。"),
    ) as { continue?: boolean } | undefined;
    expect(distinctSecond?.continue).toBe(true);

    // Next fresh user run resets lastNudgedReplyText so the same announcement can nudge again
    emit("before_agent_start", {});
    const freshTurnNudge = emit("agent_before_settle", makeSettleEvent(longAnnounce1)) as { continue?: boolean } | undefined;
    expect(freshTurnNudge?.continue).toBe(true);
  });
});
